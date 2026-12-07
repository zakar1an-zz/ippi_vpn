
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
      throw new Error("Could not load subscriptions");
    }

    const subscriptions = await subResponse.json();

    const now = Date.now();

    // Ищем подписку, которая действует прямо сейчас.
    const activeSubscriptions = subscriptions.filter(sub => {
      if (sub.status !== "active" || !sub.expires_at) {
        return false;
      }

      const expiry = new Date(sub.expires_at).getTime();

      if (!Number.isFinite(expiry) || expiry <= now) {
        return false;
      }

      if (sub.starts_at) {
        const start = new Date(sub.starts_at).getTime();

        if (Number.isFinite(start) && start > now) {
          return false;
        }
      }

      return true;
    });

    // Даты и тариф берём из текущей подписки.
    let subscription = activeSubscriptions[0] || null;

    // Если действующей подписки нет, ищем последнюю
    // активную запись с корректной датой окончания.
    if (!subscription) {
      subscription = subscriptions.find(sub =>
        sub.status === "active" &&
        sub.expires_at &&
        Number.isFinite(new Date(sub.expires_at).getTime())
      ) || null;
    }

    // Отдельно ищем персональную ссылку H1.
    // Она может находиться в следующей записи подписки.
    const subscriptionWithLink = subscriptions.find(sub =>
      sub.status === "active" &&
      typeof sub.h1_subscription_url === "string" &&
      sub.h1_subscription_url.trim() !== "" &&
      sub.expires_at &&
      Number.isFinite(new Date(sub.expires_at).getTime())
    ) || null;

    // Сначала используем ссылку текущей записи.
    // Если её нет, берём ссылку из другой записи пользователя.
    const subscriptionUrl =
      subscription?.h1_subscription_url ||
      subscriptionWithLink?.h1_subscription_url ||
      null;

    // Загружаем историю платежей.
    const paymentResponse = await fetch(
      `${base}/rest/v1/payments?user_id=eq.${userId}&select=id,amount,currency,status,created_at&order=created_at.desc&limit=10`,
      { headers }
    );

    if (!paymentResponse.ok) {
      throw new Error("Could not load payments");
    }

    const payments = await paymentResponse.json();

    let daysRemaining = 0;

    if (subscription?.expires_at) {
      daysRemaining = Math.max(
        0,
        Math.ceil(
          (new Date(subscription.expires_at).getTime() - now) /
          DAY_MS
        )
      );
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
