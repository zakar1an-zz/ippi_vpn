
const crypto = require("crypto");

function verifyTelegram(initData, botToken) {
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
    .update(botToken)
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

module.exports = async (req, res) => {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  try {
    const botToken = process.env.BOT_TOKEN;
    const supabaseUrl = process.env.SUPABASE_URL;
    const supabaseKey = process.env.SUPABASE_SECRET_KEY;
    const linkSecret = process.env.PORTAL_LINK_SECRET;

    if (!botToken || !supabaseUrl || !supabaseKey || !linkSecret) {
      throw new Error("Server environment variables missing");
    }

    const initData = req.body?.initData;

    if (typeof initData !== "string" || !initData) {
      return res.status(401).json({ error: "Missing Telegram data" });
    }

    const telegramUser = verifyTelegram(initData, botToken);

    if (!telegramUser?.id) {
      return res.status(401).json({ error: "Invalid Telegram data" });
    }

    const headers = {
      apikey: supabaseKey,
      Authorization: `Bearer ${supabaseKey}`
    };

    const base = supabaseUrl.replace(/\/+$/, "");

    const userResponse = await fetch(
      `${base}/rest/v1/users?telegram_id=eq.${telegramUser.id}&select=id&limit=1`,
      { headers }
    );

    if (!userResponse.ok) {
      throw new Error("Could not load user");
    }

    const users = await userResponse.json();

    if (!users.length) {
      return res.status(404).json({ error: "User not found" });
    }

    const userId = users[0].id;

    // Постоянный токен: один и тот же для одного пользователя.
    const portalToken = crypto
      .createHmac("sha256", linkSecret)
      .update(`ippi-portal-link-v1:${userId}`)
      .digest("hex");

    const tokenHash = crypto
      .createHash("sha256")
      .update(portalToken)
      .digest("hex");

    // Создаём запись или обновляем существующую.
    const accessResponse = await fetch(
      `${base}/rest/v1/portal_access?on_conflict=user_id`,
      {
        method: "POST",
        headers: {
          ...headers,
          "Content-Type": "application/json",
          Prefer: "resolution=merge-duplicates,return=minimal"
        },
        body: JSON.stringify({
          user_id: userId,
          token_hash: tokenHash,
          revoked_at: null
        })
      }
    );

    if (!accessResponse.ok) {
      const details = await accessResponse.text();
      console.error("Portal access save failed:", details);
      throw new Error("Could not save portal access");
    }

    const portalUrl =
      `https://ippivpn.vercel.app/portal.html?token=${portalToken}`;

    return res.status(200).json({
      success: true,
      portalUrl
    });

  } catch (error) {
    console.error("Portal link API error:", error.message);

    return res.status(500).json({
      error: "Internal server error"
    });
  }
};
