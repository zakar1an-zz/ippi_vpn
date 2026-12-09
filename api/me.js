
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

// Находит текущую подписку и объединяет следующие
// оплаченные периоды, если между ними нет разрыва.
function getSubscriptionChain(subscriptions, now) {
  const validSubscriptions = subscriptions
    .filter(sub => {
      if (sub.status !== "active" || !sub.expires_at) {
        return false;
      }

      const expiry = new Date(sub.expires_at).getTime();

      if (!Number.isFinite(expiry) || expiry <= now) {
        return false;
      }

      if (sub.starts_at) {
        const start = new Date(sub.starts_at).getTime();
        if (!Number.isFinite(start)) return false;
      }

      return true;
    })
    .sort((a, b) => {
      const startA = new Date(a.starts_at || a.created_at).getTime();
      const startB = new Date(b.starts_at || b.created_at).getTime();
      return startA - startB;
    });

  const current = validSubscriptions.find(sub => {
    const start = sub.starts_at
      ? new Date(sub.starts_at).getTime()
      : 0;

    const expiry = new Date(sub.expires_at).getTime();

    return start <= now && expiry > now;
  }) || null;

  if (!current) {
    return {
      current: null,
      end: null,
      chain: []
    };
  }

  let chainEnd = new Date(current.expires_at).getTime();
  const chain = [current];
  const included = new Set([current]);

  let changed = true;

  while (changed) {
    changed = false;

    for (const sub of validSubscriptions) {
      if (included.has(sub)) continue;

      const start = sub.starts_at
        ? new Date(sub.starts_at).getTime()
        : 0;

      const expiry = new Date(sub.expires_at).getTime();

      if (start <= chainEnd + 60000 && expiry > chainEnd) {
        chainEnd = expiry;
        chain.push(sub);
        included.add(sub);
        changed = true;
      }
    }
  }

  return {
    current,
    end: chainEnd,
    chain
  };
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
      return res.status(401).json({
        error: "Missing Telegram data"
      });
    }

    const telegramUser = verifyTelegram(initData, token);

    if (!telegramUser?.id) {
      return res.status(401).json({
        error: "Invalid Telegram data"
      });
    }

    const headers = {
      apikey: key,
      Authorization: `Bearer ${key}`
    };

    const base = url.replace(/\/+$/, "");

    // Загружаем пользователя.
    const userResponse = await fetch(
      `${base}/rest/v1/users?telegram_id=eq.${telegramUser.id}&select=id,telegram_id,username,first_name&limit=1`,
      { headers }
    );

    const users = await checkResponse(userResponse, "Load user");

    if (!users.length) {
      return res.status(404).json({
        error: "User not found. Send /start to the bot."
      });
    }

    const user = users[0];

    // Загружаем подписки вместе с VPN-ссылкой.
    const subResponse = await fetch(
      `${base}/rest/v1/subscriptions?user_id=eq.${user.id}&select=plan_code,status,starts_at,expires_at,created_at,h1_subscription_url&order=created_at.desc&limit=50`,
      { headers }
    );

    const subscriptions = await checkResponse(
      subResponse,
      "Load subscription"
    );

    const now = Date.now();

    // Объединяем текущий и следующие оплаченные периоды.
    const subscriptionChain = getSubscriptionChain(
      subscriptions,
      now
    );

    let latestSubscription = null;
    let subscriptionUrl = null;

    if (subscriptionChain.current) {
      latestSubscription = {
        ...subscriptionChain.current,
        expires_at: new Date(subscriptionChain.end).toISOString()
      };

      // Ищем VPN-ссылку в текущей цепочке.
      subscriptionUrl =
        subscriptionChain.chain.find(sub =>
          typeof sub.h1_subscription_url === "string" &&
          sub.h1_subscription_url.trim() !== ""
        )?.h1_subscription_url || null;
    } else {
      latestSubscription = subscriptions[0] || null;

      subscriptionUrl =
        subscriptions.find(sub =>
          sub.status === "active" &&
          typeof sub.h1_subscription_url === "string" &&
          sub.h1_subscription_url.trim() !== "" &&
          sub.expires_at &&
          new Date(sub.expires_at).getTime() > now
        )?.h1_subscription_url || null;
    }

    // Загружаем историю платежей.
    const paymentResponse = await fetch(
      `${base}/rest/v1/payments?user_id=eq.${user.id}&select=id,amount,currency,status,created_at&order=created_at.desc&limit=10`,
      { headers }
    );

    const payments = await checkResponse(
      paymentResponse,
      "Load payments"
    );

    // Получаем количество приглашённых.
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

    // Получаем имя Telegram-бота.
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

      subscription: latestSubscription,

      vpn: {
        subscriptionUrl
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
