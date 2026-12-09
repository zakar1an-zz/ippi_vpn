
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

async function checkResponse(response, step) {
  if (!response.ok) {
    const details = await response.text();
    console.error(
      `[api/me] ${step} failed:`,
      response.status,
      details.slice(0, 1500)
    );
    throw new Error(`${step} failed (${response.status})`);
  }

  return response.json();
}

module.exports = async (req, res) => {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  try {
    const token = process.env.BOT_TOKEN;
    const url = process.env.SUPABASE_URL;
    const key = process.env.SUPABASE_SECRET_KEY;

    if (!token || !url || !key) {
      throw new Error("Server environment variables missing");
    }

    const initData = req.body?.initData;

    if (typeof initData !== "string" || !initData) {
      return res.status(401).json({ error: "Missing Telegram data" });
    }

    const telegramUser = verifyTelegram(initData, token);

    if (!telegramUser?.id) {
      return res.status(401).json({ error: "Invalid Telegram data" });
    }

    const headers = {
      apikey: key,
      Authorization: `Bearer ${key}`
    };

    const base = url.replace(/\/+$/, "");

    // Пользователь и VPN-ссылка
    const userResponse = await fetch(
      `${base}/rest/v1/users?telegram_id=eq.${telegramUser.id}&select=id,telegram_id,username,first_name,h1_subscription_url&limit=1`,
      { headers }
    );

    const users = await checkResponse(userResponse, "Load user");

    if (!users.length) {
      return res.status(404).json({
        error: "User not found. Send /start to the bot."
      });
    }

    const user = users[0];

    // Подписка
    const subResponse = await fetch(
      `${base}/rest/v1/subscriptions?user_id=eq.${user.id}&select=plan_code,status,starts_at,expires_at,created_at&order=created_at.desc&limit=1`,
      { headers }
    );

    const subscriptions = await checkResponse(
      subResponse,
      "Load subscription"
    );

    // Платежи
    const paymentResponse = await fetch(
      `${base}/rest/v1/payments?user_id=eq.${user.id}&select=id,amount,currency,status,created_at&order=created_at.desc&limit=10`,
      { headers }
    );

    const payments = await checkResponse(
      paymentResponse,
      "Load payments"
    );

    // Рефералы
    const referralResponse = await fetch(
      `${base}/rest/v1/referrals?inviter_id=eq.${user.id}&select=id`,
      {
        headers: {
          ...headers,
          Prefer: "count=exact"
        }
      }
    );

    const referralRows = await checkResponse(
      referralResponse,
      "Load referrals"
    );

    const contentRange = referralResponse.headers.get("content-range");
    const countMatch = contentRange?.match(/\/(\d+)$/);

    const referralCount = countMatch
      ? Number(countMatch[1])
      : referralRows.length;

    // Имя Telegram-бота
    const botResponse = await fetch(
      `https://api.telegram.org/bot${token}/getMe`
    );

    const botData = await checkResponse(
      botResponse,
      "Load bot information"
    );

    if (!botData.ok || !botData.result?.username) {
      throw new Error("Telegram bot username unavailable");
    }

    const referralLink =
      `https://t.me/${botData.result.username}?start=ref_${telegramUser.id}`;

    return res.status(200).json({
      user: {
        id: user.id,
        telegram_id: user.telegram_id,
        username: user.username,
        first_name: user.first_name
      },
      subscription: subscriptions[0] || null,
      vpn: {
        subscriptionUrl: user.h1_subscription_url || null
      },
      payments,
      referral: {
        link: referralLink,
        count: referralCount,
        rewardDays: 5,
        monthlyLimit: 15
      }
    });

  } catch (error) {
    console.error("[api/me] Account API error:", error.message);

    return res.status(500).json({
      error: "Internal server error"
    });
  }
};
