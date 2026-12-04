
const crypto = require("crypto");

const COOKIE_NAME = "ippi_portal_session";
const SESSION_DAYS = 30;

function signSession(userId, secret) {
  const payload = Buffer.from(
    JSON.stringify({
      userId,
      exp: Math.floor(Date.now() / 1000) + SESSION_DAYS * 86400
    })
  ).toString("base64url");

  const signature = crypto
    .createHmac("sha256", secret)
    .update(payload)
    .digest("base64url");

  return `${payload}.${signature}`;
}

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");

  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  try {
    const supabaseUrl = process.env.SUPABASE_URL;
    const supabaseKey = process.env.SUPABASE_SECRET_KEY;
    const sessionSecret = process.env.PORTAL_SESSION_SECRET;

    if (!supabaseUrl || !supabaseKey || !sessionSecret) {
      throw new Error("Missing server environment variables");
    }

    const token = req.body?.token;

    if (
      typeof token !== "string" ||
      !/^[a-f0-9]{64}$/i.test(token)
    ) {
      return res.status(401).json({ error: "Invalid access link" });
    }

    const tokenHash = crypto
      .createHash("sha256")
      .update(token)
      .digest("hex");

    const base = supabaseUrl.replace(/\/+$/, "");

    const query = new URLSearchParams({
      select: "user_id",
      token_hash: `eq.${tokenHash}`,
      revoked_at: "is.null",
      limit: "1"
    });

    const response = await fetch(
      `${base}/rest/v1/portal_access?${query}`,
      {
        headers: {
          apikey: supabaseKey,
          Authorization: `Bearer ${supabaseKey}`
        }
      }
    );

    if (!response.ok) {
      throw new Error("Could not verify portal access");
    }

    const rows = await response.json();

    if (!rows.length) {
      return res.status(401).json({
        error: "Access link is invalid or revoked"
      });
    }

    const session = signSession(rows[0].user_id, sessionSecret);

    res.setHeader(
      "Set-Cookie",
      `${COOKIE_NAME}=${session}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${SESSION_DAYS * 86400}`
    );

    return res.status(200).json({ ok: true });

  } catch (error) {
    console.error("Portal auth error:", error.message);

    return res.status(500).json({
      error: "Internal server error"
    });
  }
};
