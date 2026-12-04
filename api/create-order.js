
const crypto = require("crypto");

function verifyTelegram(initData, token) {
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  const authDate = Number(params.get("auth_date"));

  if (!hash || !authDate) return null;
  if (Math.abs(Date.now() / 1000 - authDate) > 86400) return null;

  const entries = [...params.entries()]
    .filter(([key]) => key !== "hash")
    .sort(([a], [b]) => a.localeCompare(b));

  const dataCheckString = entries
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");

  const secretKey = crypto
    .createHmac("sha256", "WebAppData")
    .update(token)
    .digest();

  const calculatedHash = crypto
    .createHmac("sha256", secretKey)
    .update(dataCheckString)
    .digest("hex");

  const a = Buffer.from(hash, "hex");
  const b = Buffer.from(calculatedHash, "hex");

  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return null;
  }

  try {
    return JSON.parse(params.get("user") || "null");
  } catch {
    return null;
  }
}

const plans = {
  "1_month": { price: 160 },
  "3_months": { price: 449 },
  "6_months": { price: 849 },
  "12_months": { price: 1599 }
};

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function dbHeaders(key, extra = {}) {
  return {
    apikey: key,
    Authorization: `Bearer ${key}`,
    "Content-Type": "application/json",
    ...extra
  };
}

async function getYooPayment(id, auth) {
  const response = await fetch(
    `https://api.yookassa.ru/v3/payments/${encodeURIComponent(id)}`,
    {
      headers: {
        Authorization: auth
      }
    }
  );

  const data = await response.json();

  if (!response.ok) {
    console.error("YooKassa lookup error:", data);
    throw new Error("Could not retrieve YooKassa payment");
  }

  return data;
}

async function markPaymentCancelled(base, headers, payment) {
  const paymentUpdate = await fetch(
    `${base}/rest/v1/payments?id=eq.${payment.id}&status=eq.pending`,
    {
      method: "PATCH",
      headers,
      body: JSON.stringify({
        status: "failed"
      })
    }
  );

  if (!paymentUpdate.ok) {
    throw new Error("Could not update cancelled payment");
  }

  if (payment.subscription_id) {
    const subscriptionUpdate = await fetch(
      `${base}/rest/v1/subscriptions?id=eq.${payment.subscription_id}&status=eq.pending`,
      {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          status: "cancelled"
        })
      }
    );

    if (!subscriptionUpdate.ok) {
      throw new Error("Could not cancel pending subscription");
    }
  }
}

module.exports = async (req, res) => {
  if (req.method !== "POST") {
    return res.status(405).json({
      error: "Method not allowed"
    });
  }

  try {
    const token = process.env.BOT_TOKEN;
    const url = process.env.SUPABASE_URL;
    const dbKey = process.env.SUPABASE_SECRET_KEY;
    const shopId = process.env.YOOKASSA_SHOP_ID;
    const yooSecret = process.env.YOOKASSA_SECRET_KEY;

    if (!token || !url || !dbKey || !shopId || !yooSecret) {
      throw new Error("Server environment variables missing");
    }

    const {
      initData,
      planCode,
      requestKey
    } = req.body || {};

    if (typeof initData !== "string") {
      return res.status(401).json({
        error: "Missing Telegram data"
      });
    }

    if (
      typeof requestKey !== "string" ||
      !UUID_PATTERN.test(requestKey)
    ) {
      return res.status(400).json({
        error: "Invalid request key"
      });
    }

    const telegramUser = verifyTelegram(initData, token);

    if (!telegramUser?.id) {
      return res.status(401).json({
        error: "Invalid Telegram data"
      });
    }

    const plan = plans[planCode];

    if (!plan) {
      return res.status(400).json({
        error: "Invalid tariff"
      });
    }

    const base = url.replace(/\/+$/, "");
    const dbHeadersValue = dbHeaders(dbKey);

    const yooAuth =
      "Basic " +
      Buffer.from(`${shopId}:${yooSecret}`).toString("base64");

    // 1. Находим пользователя Telegram

    const userResponse = await fetch(
      `${base}/rest/v1/users?telegram_id=eq.${encodeURIComponent(
        String(telegramUser.id)
      )}&select=id&limit=1`,
      {
        headers: dbHeadersValue
      }
    );

    if (!userResponse.ok) {
      throw new Error("Could not load user");
    }

    const users = await userResponse.json();

    if (!users.length) {
      return res.status(404).json({
        error: "User not found. Send /start to the bot."
      });
    }

    const userId = users[0].id;

    // 2. Создаём заказ атомарно через SQL-функцию

    const orderResponse = await fetch(
      `${base}/rest/v1/rpc/create_payment_order`,
      {
        method: "POST",
        headers: dbHeadersValue,
        body: JSON.stringify({
          p_user_id: userId,
          p_plan_code: planCode,
          p_amount: plan.price,
          p_request_key: requestKey
        })
      }
    );

    if (!orderResponse.ok) {
      const errorText = await orderResponse.text();
      console.error("Order RPC error:", errorText);
      throw new Error("Could not create payment order");
    }

    const order = await orderResponse.json();

    const paymentId = order?.payment_id;
    const subscriptionId = order?.subscription_id;

    if (!paymentId || !subscriptionId) {
      throw new Error("Invalid order response");
    }

    // 3. Получаем существующую запись платежа

    const paymentResponse = await fetch(
      `${base}/rest/v1/payments?id=eq.${paymentId}&select=id,user_id,amount,status,external_payment_id,confirmation_url,subscription_id&limit=1`,
      {
        headers: dbHeadersValue
      }
    );

    if (!paymentResponse.ok) {
      throw new Error("Could not load payment");
    }

    const paymentRows = await paymentResponse.json();
    const payment = paymentRows[0];

    if (!payment) {
      throw new Error("Payment record not found");
    }

    if (
      String(payment.user_id) !== String(userId) ||
      Number(payment.amount) !== plan.price ||
      String(payment.subscription_id) !== String(subscriptionId)
    ) {
      throw new Error("Payment data mismatch");
    }

    if (payment.status === "paid") {
      return res.status(409).json({
        code: "PAYMENT_ALREADY_SUCCEEDED",
        error: "Этот платёж уже оплачен."
      });
    }

    if (payment.status !== "pending") {
      return res.status(409).json({
        code: "PAYMENT_NOT_PENDING",
        error: "Этот платёж больше нельзя использовать. Начни новую попытку."
      });
    }

    let yooPayment;

    // 4. Проверяем существующий платёж в YooKassa

    if (payment.external_payment_id) {
      yooPayment = await getYooPayment(
        payment.external_payment_id,
        yooAuth
      );

      if (yooPayment.status === "succeeded") {
        return res.status(409).json({
          code: "PAYMENT_ALREADY_SUCCEEDED",
          error: "Платёж уже прошёл. Обнови данные подписки."
        });
      }

      if (yooPayment.status === "canceled") {
        await markPaymentCancelled(
          base,
          dbHeadersValue,
          payment
        );

        return res.status(409).json({
          code: "PAYMENT_CANCELED",
          error: "Предыдущий платёж отменён. Нажми «Перейти к оплате» ещё раз, чтобы создать новый."
        });
      }

      if (yooPayment.status !== "pending") {
        throw new Error("Unexpected YooKassa payment status");
      }

    } else {
      // 5. Создаём платёж с постоянным ключом идемпотентности

      const yooResponse = await fetch(
        "https://api.yookassa.ru/v3/payments",
        {
          method: "POST",
          headers: {
            Authorization: yooAuth,
            "Idempotence-Key": requestKey,
            "Content-Type": "application/json"
          },
          body: JSON.stringify({
            amount: {
              value: plan.price.toFixed(2),
              currency: "RUB"
            },
            capture: true,
            confirmation: {
              type: "redirect",
              return_url: "https://ippivpn.vercel.app/"
            },
            description: `ippi VPN — тариф ${planCode}`,
            metadata: {
              subscription_id: String(subscriptionId),
              payment_id: String(paymentId),
              telegram_id: String(telegramUser.id)
            }
          })
        }
      );

      yooPayment = await yooResponse.json();

      if (!yooResponse.ok) {
        console.error("YooKassa error:", yooPayment);
        throw new Error("YooKassa payment creation failed");
      }
    }

    // 6. Проверяем ответ YooKassa

    if (yooPayment.status !== "pending") {
      throw new Error("YooKassa payment is not pending");
    }

    const confirmationUrl =
      yooPayment.confirmation?.confirmation_url ||
      payment.confirmation_url;

    if (!yooPayment.id || !confirmationUrl) {
      throw new Error("YooKassa did not return payment URL");
    }

    // 7. Сохраняем ID и ссылку оплаты в Supabase

    const updateResponse = await fetch(
      `${base}/rest/v1/payments?id=eq.${paymentId}`,
      {
        method: "PATCH",
        headers: {
          ...dbHeadersValue,
          Prefer: "return=representation"
        },
        body: JSON.stringify({
          external_payment_id: yooPayment.id,
          confirmation_url: confirmationUrl
        })
      }
    );

    if (!updateResponse.ok) {
      const errorText = await updateResponse.text();
      console.error("Payment save error:", errorText);
      throw new Error("Could not save YooKassa payment");
    }

    const updatedRows = await updateResponse.json();

    if (!updatedRows.length) {
      throw new Error("Payment update was not confirmed");
    }

    return res.status(200).json({
      success: true,
      subscriptionId,
      paymentId,
      amount: plan.price,
      currency: "RUB",
      confirmationUrl,
      existing: Boolean(payment.external_payment_id)
    });

  } catch (error) {
    console.error("Create order error:", error.message);

    return res.status(500).json({
      error: "Не удалось создать платёж. Попробуйте ещё раз."
    });
  }
};
