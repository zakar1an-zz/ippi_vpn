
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

  return { status: response.status, data };
}

async function getH1Client(name, token) {
  return h1Request(
    `/clients/${encodeURIComponent(name)}`,
    "GET",
    token
  );
}

// Создание, продление и проверка клиента H1
async function syncH1Client(name, expiryDate, plan, token) {
  const expirySeconds = Math.floor(expiryDate.getTime() / 1000);

  let existing = await getH1Client(name, token);

  if (existing.status === 404) {
    const created = await h1Request(
      "/create",
      "POST",
      token,
      {
        name,
        days: plan.days,
        expires_at: expirySeconds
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

  // Устанавливаем точную дату окончания
  const updated = await h1Request(
    `/clients/${encodeURIComponent(name)}`,
    "PATCH",
    token,
    { expires_at: expirySeconds }
  );

  if (
    updated.status < 200 ||
    updated.status >= 300 ||
    updated.data.ok === false
  ) {
    throw new Error("Could not renew H1 client");
  }

  // Повторно получаем клиента и проверяем подключения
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

    if (
      !token ||
      !supabaseUrl ||
      !dbKey ||
      !shopId ||
      !yooSecret ||
      !h1Token ||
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
      return res.status(200).json({ ok: true, ignored: true });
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
      return res.status(200).json({ ok: true, paid: false });
    }

    const base = supabaseUrl.replace(/\/+$/, "");
    const headers = dbHeaders(dbKey);
    const metadata = yooPayment.metadata || {};

    const paymentQuery = new URLSearchParams({
      external_payment_id: `eq.${externalId}`,
      select: "id,user_id,amount,currency,status,telegram_notified_at"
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
      return res.status(200).json({ ok: true, ignored: true });
    }

    if (
      payment.status !== "pending" &&
      payment.status !== "paid"
    ) {
      return res.status(200).json({ ok: true, ignored: true });
    }

    if (
      String(metadata.payment_id) !== String(payment.id) ||
      !metadata.telegram_id ||
      String(yooPayment.amount?.currency) !== "RUB" ||
      String(payment.currency) !== "RUB" ||
      Number(yooPayment.amount?.value) !== Number(payment.amount)
    ) {
      throw new Error("Payment data mismatch");
    }

    const subscriptionId = metadata.subscription_id;

    if (!subscriptionId) {
      throw new Error("Missing subscription ID");
    }

    const subQuery = new URLSearchParams({
      id: `eq.${subscriptionId}`,
      user_id: `eq.${payment.user_id}`,
      select: "id,user_id,plan_code,status,starts_at,expires_at,h1_client_name,h1_uuid,h1_subscription_url",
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

    if (!plan || Number(payment.amount) !== plan.price) {
      throw new Error("Invalid subscription plan or price");
    }

    const userQuery = new URLSearchParams({
      id: `eq.${payment.user_id}`,
      select: "telegram_id",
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

    let expiryDate;

    if (subscription.status === "pending") {
      const activeQuery = new URLSearchParams({
        user_id: `eq.${payment.user_id}`,
        status: "eq.active",
        expires_at: "not.is.null",
        select: "expires_at",
        order: "expires_at.desc",
        limit: "1"
      });

      const activeResponse = await fetch(
        `${base}/rest/v1/subscriptions?${activeQuery}`,
        { headers }
      );

      if (!activeResponse.ok) {
        throw new Error("Could not check active subscriptions");
      }

      const activeSubscriptions = await activeResponse.json();
      const now = new Date();

      const previousExpiry = activeSubscriptions[0]?.expires_at
        ? new Date(activeSubscriptions[0].expires_at)
        : now;

      const startDate = previousExpiry > now
        ? previousExpiry
        : now;

      expiryDate = new Date(
        startDate.getTime() +
        plan.days * 24 * 60 * 60 * 1000
      );

      const clientName = `tg_${user.telegram_id}`;

      const h1Client = await syncH1Client(
        clientName,
        expiryDate,
        plan,
        h1Token
      );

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

      const activateResponse = await fetch(
        `${base}/rest/v1/subscriptions?id=eq.${subscription.id}&status=eq.pending`,
        {
          method: "PATCH",
          headers: dbHeaders(dbKey, {
            Prefer: "return=representation"
          }),
          body: JSON.stringify({
            status: "active",
            starts_at: startDate.toISOString(),
            expires_at: expiryDate.toISOString()
          })
        }
      );

      if (!activateResponse.ok) {
        throw new Error("Could not activate subscription");
      }

      const activated = await activateResponse.json();

      if (!activated.length) {
        const check = await fetch(
          `${base}/rest/v1/subscriptions?id=eq.${subscription.id}&select=status`,
          { headers }
        );

        if (!check.ok) {
          throw new Error("Could not verify subscription");
        }

        const rows = await check.json();

        if (rows[0]?.status !== "active") {
          throw new Error("Subscription activation failed");
        }
      }
    } else if (subscription.status === "active") {
      expiryDate = new Date(subscription.expires_at);

      if (
        !subscription.expires_at ||
        Number.isNaN(expiryDate.getTime())
      ) {
        throw new Error("Active subscription has no valid expiry date");
      }

      if (!subscription.h1_subscription_url) {
        const clientName = `tg_${user.telegram_id}`;

        const h1Client = await syncH1Client(
          clientName,
          expiryDate,
          plan,
          h1Token
        );

        const saveResponse = await fetch(
          `${base}/rest/v1/subscriptions?id=eq.${subscription.id}`,
          {
            method: "PATCH",
            headers: dbHeaders(dbKey),
            body: JSON.stringify({
              h1_client_name: h1Client.name,
              h1_uuid: h1Client.uuid,
              h1_subscription_url: h1Client.subscriptionUrl,
              h1_created_at: new Date().toISOString()
            })
          }
        );

        if (!saveResponse.ok) {
          throw new Error("Could not save H1 client data");
        }
      }
    } else {
      return res.status(200).json({ ok: true, ignored: true });
    }

    if (payment.status === "pending") {
      const paidResponse = await fetch(
        `${base}/rest/v1/payments?id=eq.${payment.id}&status=eq.pending`,
        {
          method: "PATCH",
          headers: dbHeaders(dbKey, {
            Prefer: "return=representation"
          }),
          body: JSON.stringify({ status: "paid" })
        }
      );

      if (!paidResponse.ok) {
        throw new Error("Could not update payment");
      }

      const paidRows = await paidResponse.json();

      if (!paidRows.length) {
        const check = await fetch(
          `${base}/rest/v1/payments?id=eq.${payment.id}&select=status`,
          { headers }
        );

        if (!check.ok) {
          throw new Error("Could not verify payment status");
        }

        const rows = await check.json();

        if (rows[0]?.status !== "paid") {
          throw new Error("Payment status update failed");
        }
      }
    }

    if (!payment.telegram_notified_at) {
      const linkQuery = new URLSearchParams({
        id: `eq.${subscription.id}`,
        select: "h1_subscription_url",
        limit: "1"
      });

      const linkResponse = await fetch(
        `${base}/rest/v1/subscriptions?${linkQuery}`,
        { headers }
      );

      if (!linkResponse.ok) {
        throw new Error("Could not load H1 subscription link");
      }

      const linkRows = await linkResponse.json();
      const subscriptionUrl = linkRows[0]?.h1_subscription_url;

      if (!subscriptionUrl) {
        throw new Error("H1 subscription link is missing");
      }

      await sendTelegram(
        token,
        user.telegram_id,
        `Оплата успешно получена!\n\n` +
        `Подписка ippi VPN «${plan.title}» активирована.\n\n` +
        `Твоя персональная ссылка:\n${subscriptionUrl}\n\n` +
        `Добавь её в Happ или INCY.`
      );

      const notifyResponse = await fetch(
        `${base}/rest/v1/payments?id=eq.${payment.id}&telegram_notified_at=is.null`,
        {
          method: "PATCH",
          headers,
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

    return res.status(500).json({ ok: false });
  }
};
