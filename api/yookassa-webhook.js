
const crypto = require("crypto");

const TELEGRAM_API = "https://api.telegram.org";

const PLANS = {
  "1_month": { price: 160, days: 30, title: "1 месяц" },
  "3_months": { price: 449, days: 90, title: "3 месяца" },
  "6_months": { price: 849, days: 180, title: "6 месяцев" },
  "12_months": { price: 1599, days: 365, title: "12 месяцев" }
};

function dbHeaders(key, extra = {}) {
  return {
    apikey: key,
    Authorization: `Bearer ${key}`,
    "Content-Type": "application/json",
    ...extra
  };
}

async function createPortalUrl(base, headers, userId, linkSecret) {
  if (!linkSecret) {
    throw new Error("PORTAL_LINK_SECRET is missing");
  }

  const portalToken = crypto
    .createHmac("sha256", linkSecret)
    .update(`ippi-portal-link-v1:${userId}`)
    .digest("hex");

  const tokenHash = crypto
    .createHash("sha256")
    .update(portalToken)
    .digest("hex");

  const response = await fetch(
    `${base}/rest/v1/portal_access?on_conflict=user_id`,
    {
      method: "POST",
      headers: {
        ...headers,
        Prefer: "resolution=merge-duplicates,return=minimal"
      },
      body: JSON.stringify({
        user_id: userId,
        token_hash: tokenHash,
        revoked_at: null
      })
    }
  );

  if (!response.ok) {
    const details = await response.text();
    console.error("Portal access save failed:", details);
    throw new Error("Could not save portal access");
  }

  return `https://ippivpn.vercel.app/portal.html?token=${portalToken}`;
}

async function sendTelegram(token, chatId, message) {
  const response = await fetch(
    `${TELEGRAM_API}/bot${token}/sendMessage`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text: message
      })
    }
  );

  const result = await response.json();

  if (!response.ok || !result.ok) {
    throw new Error("Telegram notification failed");
  }
}

async function getYooPayment(shopId, secret, id) {
  const response = await fetch(
    `https://api.yookassa.ru/v3/payments/${encodeURIComponent(id)}`,
    {
      headers: {
        Authorization:
          "Basic " +
          Buffer.from(`${shopId}:${secret}`).toString("base64")
      }
    }
  );

  const data = await response.json();

  if (!response.ok) {
    throw new Error("Could not verify YooKassa payment");
  }

  return data;
}

async function h1Request(path, method, token, body) {
  const base = process.env.H1_PANEL_API_URL;

  if (!base || !token) {
    throw new Error("H1 API settings missing");
  }

  const response = await fetch(
    `${base.replace(/\/+$/, "")}${path}`,
    {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json"
      },
      ...(body ? { body: JSON.stringify(body) } : {})
    }
  );

  const text = await response.text();
  let data = {};

  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    throw new Error("Invalid H1 API response");
  }

  return {
    status: response.status,
    data
  };
}

async function getH1Client(name, token) {
  return h1Request(
    `/clients/${encodeURIComponent(name)}`,
    "GET",
    token
  );
}

async function syncH1Client(name, expiryDate, plan, token) {
  if (!plan || !Number.isInteger(plan.days) || plan.days <= 0) {
    throw new Error("Invalid H1 subscription plan");
  }

  const expirySeconds = Math.floor(
    expiryDate.getTime() / 1000
  );

  let existing = await getH1Client(name, token);

  if (existing.status === 404) {
    const created = await h1Request(
      "/create",
      "POST",
      token,
      {
        name,
        days: plan.days,
        expires_at: expirySeconds,
        device_limit: 2
      }
    );

    if (created.status === 409) {
      existing = await getH1Client(name, token);

      if (existing.status !== 200) {
        throw new Error("Could not find existing H1 client");
      }
    } else if (
      created.status < 200 ||
      created.status >= 300 ||
      created.data.ok === false
    ) {
      throw new Error("Could not create H1 client");
    }
  } else if (
    existing.status < 200 ||
    existing.status >= 300 ||
    existing.data.ok === false
  ) {
    throw new Error("Could not load H1 client");
  }

  const updated = await h1Request(
    `/clients/${encodeURIComponent(name)}`,
    "PATCH",
    token,
    {
      expires_at: expirySeconds,
      device_limit: 2
    }
  );

  if (
    updated.status < 200 ||
    updated.status >= 300 ||
    updated.data.ok === false
  ) {
    throw new Error("Could not update H1 client expiry");
  }

  const verified = await getH1Client(name, token);

  if (
    verified.status < 200 ||
    verified.status >= 300 ||
    verified.data.ok === false
  ) {
    throw new Error("Could not verify H1 client");
  }

  const client = verified.data.client || verified.data;

  const inboundLinks =
    client.inbound_links ??
    verified.data.inbound_links;

  let inboundCount = 0;

  if (Array.isArray(inboundLinks)) {
    inboundCount = inboundLinks.length;
  } else if (
    inboundLinks &&
    typeof inboundLinks === "object"
  ) {
    inboundCount = Object.keys(inboundLinks).length;
  } else if (typeof inboundLinks === "string") {
    inboundCount = inboundLinks.trim() ? 1 : 0;
  }

  if (inboundCount === 0) {
    throw new Error("H1 client has no inbound_links");
  }

  const subscriptionUrl =
    client.subscription_url ||
    client.sub_url ||
    verified.data.subscription_url ||
    verified.data.sub_url;

  if (!subscriptionUrl) {
    throw new Error("H1 subscription URL is missing");
  }

  return {
    name,
    uuid: client.uuid || null,
    subscriptionUrl
  };
}

async function getLatestActiveExpiry(base, headers, userId) {
  const query = new URLSearchParams({
    user_id: `eq.${userId}`,
    status: "eq.active",
    expires_at: "not.is.null",
    select: "expires_at",
    order: "expires_at.desc",
    limit: "1"
  });

  const response = await fetch(
    `${base}/rest/v1/subscriptions?${query}`,
    { headers }
  );

  if (!response.ok) {
    throw new Error("Could not load latest active subscription");
  }

  const rows = await response.json();

  if (!rows.length) {
    throw new Error("No active subscription found");
  }

  const expiry = new Date(rows[0].expires_at);

  if (Number.isNaN(expiry.getTime())) {
    throw new Error("Invalid active subscription expiry");
  }

  return expiry;
}

module.exports = async (req, res) => {
  if (req.method !== "POST") {
    return res.status(405).send("Method Not Allowed");
  }

  try {
    const token = process.env.BOT_TOKEN;
    const supabaseUrl = process.env.SUPABASE_URL;
    const dbKey = process.env.SUPABASE_SECRET_KEY;
    const shopId = process.env.YOOKASSA_SHOP_ID;
    const yooSecret = process.env.YOOKASSA_SECRET_KEY;
    const h1Token = process.env.PANEL_API_TOKEN;
    const portalLinkSecret = process.env.PORTAL_LINK_SECRET;

    if (
      !token ||
      !supabaseUrl ||
      !dbKey ||
      !shopId ||
      !yooSecret ||
      !h1Token ||
      !portalLinkSecret ||
      !process.env.H1_PANEL_API_URL
    ) {
      throw new Error("Server environment variables missing");
    }

    const notification = req.body || {};
    const notifiedPayment = notification.object || {};
    const externalId = notifiedPayment.id;

    if (
      notification.event !== "payment.succeeded" ||
      !externalId
    ) {
      return res.status(200).json({
        ok: true,
        ignored: true
      });
    }

    const yooPayment = await getYooPayment(
      shopId,
      yooSecret,
      externalId
    );

    if (
      yooPayment.status !== "succeeded" ||
      yooPayment.paid !== true
    ) {
      return res.status(200).json({
        ok: true,
        paid: false
      });
    }

    const base = supabaseUrl.replace(/\/+$/, "");
    const headers = dbHeaders(dbKey);
    const metadata = yooPayment.metadata || {};

    const paymentQuery = new URLSearchParams({
      external_payment_id: `eq.${externalId}`,
      select: "id,user_id,subscription_id,amount,currency,status,telegram_notified_at",
      limit: "1"
    });

    const paymentResponse = await fetch(
      `${base}/rest/v1/payments?${paymentQuery}`,
      { headers }
    );

    if (!paymentResponse.ok) {
      throw new Error("Could not load payment");
    }

    const payments = await paymentResponse.json();
    const payment = payments[0];

    if (!payment) {
      return res.status(200).json({
        ok: true,
        ignored: true
      });
    }

    if (
      payment.status !== "pending" &&
      payment.status !== "paid"
    ) {
      return res.status(200).json({
        ok: true,
        ignored: true
      });
    }

    if (
      String(metadata.payment_id) !== String(payment.id) ||
      String(metadata.subscription_id) !==
        String(payment.subscription_id) ||
      !metadata.telegram_id ||
      String(yooPayment.amount?.currency) !== "RUB" ||
      String(payment.currency) !== "RUB" ||
      Number(yooPayment.amount?.value) !==
        Number(payment.amount)
    ) {
      throw new Error("Payment data mismatch");
    }

    const userQuery = new URLSearchParams({
      id: `eq.${payment.user_id}`,
      select: "id,telegram_id",
      limit: "1"
    });

    const userResponse = await fetch(
      `${base}/rest/v1/users?${userQuery}`,
      { headers }
    );

    if (!userResponse.ok) {
      throw new Error("Could not load user");
    }

    const users = await userResponse.json();
    const user = users[0];

    if (
      !user ||
      String(user.telegram_id) !== String(metadata.telegram_id)
    ) {
      throw new Error("Telegram user mismatch");
    }

    const subQuery = new URLSearchParams({
      id: `eq.${payment.subscription_id}`,
      user_id: `eq.${payment.user_id}`,
      select: "id,plan_code",
      limit: "1"
    });

    const subResponse = await fetch(
      `${base}/rest/v1/subscriptions?${subQuery}`,
      { headers }
    );

    if (!subResponse.ok) {
      throw new Error("Could not load subscription");
    }

    const subscriptions = await subResponse.json();
    const subscription = subscriptions[0];

    if (!subscription) {
      throw new Error("Subscription not found");
    }

    const plan = PLANS[subscription.plan_code];

    if (
      !plan ||
      Number(payment.amount) !== plan.price
    ) {
      throw new Error("Invalid subscription plan or price");
    }

    const activationResponse = await fetch(
      `${base}/rest/v1/rpc/activate_paid_subscription`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          p_payment_id: payment.id,
          p_subscription_id: payment.subscription_id,
          p_external_payment_id: externalId
        })
      }
    );

    if (!activationResponse.ok) {
      const errorText = await activationResponse.text();
      console.error("Activation RPC error:", errorText);
      throw new Error("Could not activate subscription in database");
    }

    const activation = await activationResponse.json();

    if (
      !activation?.success ||
      String(activation.user_id) !== String(payment.user_id) ||
      String(activation.subscription_id) !==
        String(payment.subscription_id)
    ) {
      throw new Error("Invalid activation result");
    }

    const expiryDate = new Date(activation.expires_at);

    if (Number.isNaN(expiryDate.getTime())) {
      throw new Error("Invalid subscription expiry from database");
    }

    const clientName = `tg_${user.telegram_id}`;

    let h1Client = await syncH1Client(
      clientName,
      expiryDate,
      plan,
      h1Token
    );

    const latestExpiry = await getLatestActiveExpiry(
      base,
      headers,
      user.id
    );

    if (latestExpiry.getTime() !== expiryDate.getTime()) {
      h1Client = await syncH1Client(
        clientName,
        latestExpiry,
        plan,
        h1Token
      );
    }

    const saveH1Response = await fetch(
      `${base}/rest/v1/subscriptions?id=eq.${subscription.id}`,
      {
        method: "PATCH",
        headers: dbHeaders(dbKey, {
          Prefer: "return=representation"
        }),
        body: JSON.stringify({
          h1_client_name: h1Client.name,
          h1_uuid: h1Client.uuid,
          h1_subscription_url: h1Client.subscriptionUrl,
          h1_created_at: new Date().toISOString()
        })
      }
    );

    if (!saveH1Response.ok) {
      throw new Error("Could not save H1 client data");
    }

    const savedRows = await saveH1Response.json();

    if (!savedRows.length) {
      throw new Error("H1 client data save was not confirmed");
    }

    const portalUrl = await createPortalUrl(
      base,
      headers,
      user.id,
      portalLinkSecret
    );

    const notificationQuery = new URLSearchParams({
      id: `eq.${payment.id}`,
      select: "telegram_notified_at",
      limit: "1"
    });

    const notificationCheck = await fetch(
      `${base}/rest/v1/payments?${notificationQuery}`,
      { headers }
    );

    if (!notificationCheck.ok) {
      throw new Error("Could not check notification status");
    }

    const notificationRows = await notificationCheck.json();

    if (!notificationRows[0]) {
      throw new Error("Payment record disappeared");
    }

    if (!notificationRows[0].telegram_notified_at) {
      await sendTelegram(
        token,
        user.telegram_id,
        `Оплата успешно получена!\n\n` +
        `Подписка ippi VPN «${plan.title}» активирована.\n\n` +
        `🔑 Твоя персональная VPN-ссылка:\n${h1Client.subscriptionUrl}\n\n` +
        `Добавь её в Happ или INCY.\n\n` +
        `━━━━━━━━━━━━━━━━━━\n` +
        `🌐 ЛИЧНЫЙ КАБИНЕТ ippi VPN\n\n` +
        `Проверяй статус подписки, оставшиеся дни и продлевай её онлайн — даже без доступа к Telegram.\n\n` +
        `${portalUrl}\n\n` +
        `━━━━━━━━━━━━━━━━━━\n` +
        `💬 Поддержка: @ippi_support`
      );

      const notifyResponse = await fetch(
        `${base}/rest/v1/payments?id=eq.${payment.id}&telegram_notified_at=is.null`,
        {
          method: "PATCH",
          headers: dbHeaders(dbKey, {
            Prefer: "return=representation"
          }),
          body: JSON.stringify({
            telegram_notified_at: new Date().toISOString()
          })
        }
      );

      if (!notifyResponse.ok) {
        throw new Error("Could not save notification status");
      }
    }

    return res.status(200).json({
      ok: true,
      activated: true
    });

  } catch (error) {
    console.error("YooKassa webhook error:", error.message);

    return res.status(500).json({
      ok: false
    });
  }
};
