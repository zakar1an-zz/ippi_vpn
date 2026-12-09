
const crypto = require("crypto");

const COOKIE_NAME = "ippi_portal_session";
const DAY_MS = 86400000;

function verifySession(req, secret) {
  const cookieHeader = req.headers.cookie || "";

  const cookies = Object.fromEntries(
    cookieHeader.split(";").map(item => {
      const index = item.indexOf("=");
      if (index < 0) return ["", ""];

      return [
        item.slice(0, index).trim(),
        item.slice(index + 1).trim()
      ];
    })
  );

  const session = cookies[COOKIE_NAME];
  if (!session) return null;

  const parts = session.split(".");
  if (parts.length !== 2) return null;

  const [payload, signature] = parts;

  const expected = crypto
    .createHmac("sha256", secret)
    .update(payload)
    .digest("base64url");

  const a = Buffer.from(signature);
  const b = Buffer.from(expected);

  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return null;
  }

  try {
    const data = JSON.parse(
      Buffer.from(payload, "base64url").toString("utf8")
    );

    if (
      !Number.isInteger(data.userId) ||
      !Number.isInteger(data.exp) ||
      data.exp <= Math.floor(Date.now() / 1000)
    ) {
      return null;
    }

    return data.userId;
  } catch {
    return null;
  }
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
  res.setHeader("Cache-Control", "no-store");

  if (req.method !== "GET") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  try {
    const url = process.env.SUPABASE_URL;
    const key = process.env.SUPABASE_SECRET_KEY;
    const secret = process.env.PORTAL_SESSION_SECRET;

    if (!url || !key || !secret) {
      throw new Error("Missing environment variables");
    }

    const userId = verifySession(req, secret);

    if (!userId) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    const base = url.replace(/\/+$/, "");

    const headers = {
      apikey: key,
      Authorization: `Bearer ${key}`
    };

    // Загружаем пользователя.
    const userResponse = await fetch(
      `${base}/rest/v1/users?id=eq.${userId}&select=id,username,first_name&limit=1`,
      { headers }
    );

    if (!userResponse.ok) {
      const details = await userResponse.text();
      console.error("Portal user load failed:", details.slice(0, 1000));
      throw new Error("Could not load user");
    }

    const users = await userResponse.json();

    if (!users.length) {
      return res.status(404).json({ error: "User not found" });
    }

    // Загружаем подписки пользователя.
    const subResponse = await fetch(
      `${base}/rest/v1/subscriptions?user_id=eq.${userId}&select=plan_code,status,starts_at,expires_at,h1_subscription_url,created_at,h1_client_name,h1_uuid&order=created_at.desc&limit=50`,
      { headers }
    );

    if (!subResponse.ok) {
      const details = await subResponse.text();
      console.error("Portal subscriptions load failed:", details.slice(0, 1000));
      throw new Error("Could not load subscriptions");
    }

    const subscriptions = await subResponse.json();

    const now = Date.now();

    // Объединяем текущий и следующие оплаченные периоды.
    const subscriptionChain = getSubscriptionChain(
      subscriptions,
      now
    );

    let subscription = null;
    let subscriptionUrl = null;

    if (subscriptionChain.current) {
      subscription = {
        ...subscriptionChain.current,
        expires_at: new Date(subscriptionChain.end).toISOString()
      };

      // VPN-ссылка из текущей цепочки.
      subscriptionUrl =
        subscriptionChain.chain.find(sub =>
          typeof sub.h1_subscription_url === "string" &&
          sub.h1_subscription_url.trim() !== ""
        )?.h1_subscription_url || null;
    } else {
      // Запасной вариант, если сейчас нет действующей подписки.
      subscription = subscriptions.find(sub =>
        sub.status === "active" &&
        sub.expires_at &&
        Number.isFinite(new Date(sub.expires_at).getTime())
      ) || null;

      subscriptionUrl =
        subscriptions.find(sub =>
          sub.status === "active" &&
          typeof sub.h1_subscription_url === "string" &&
          sub.h1_subscription_url.trim() !== "" &&
          sub.expires_at &&
          Number.isFinite(new Date(sub.expires_at).getTime())
        )?.h1_subscription_url || null;
    }

    // Загружаем историю платежей.
    const paymentResponse = await fetch(
      `${base}/rest/v1/payments?user_id=eq.${userId}&select=id,amount,currency,status,created_at&order=created_at.desc&limit=10`,
      { headers }
    );

    if (!paymentResponse.ok) {
      const details = await paymentResponse.text();
      console.error("Portal payments load failed:", details.slice(0, 1000));
      throw new Error("Could not load payments");
    }

    const payments = await paymentResponse.json();

    let daysRemaining = 0;

    if (subscription?.expires_at) {
      const expiry = new Date(subscription.expires_at).getTime();

      if (Number.isFinite(expiry)) {
        daysRemaining = Math.max(
          0,
          Math.ceil((expiry - now) / DAY_MS)
        );
      }
    }

    return res.status(200).json({
      user: users[0],

      subscription: subscription ? {
        plan: subscription.plan_code,
        status: daysRemaining > 0 ? "active" : "expired",
        startsAt: subscription.starts_at,
        expiresAt: subscription.expires_at,
        daysRemaining,
        subscriptionUrl
      } : null,

      payments
    });

  } catch (error) {
    console.error("Portal account error:", error.message);

    return res.status(500).json({
      error: "Internal server error"
    });
  }
};
