
const crypto = require("crypto");

const SECRET = process.env.PORTAL_LINK_SECRET;
const BASE_URL = "https://ippivpn.vercel.app";
const TOKEN_LIFETIME = 2 * 60 * 1000;

function getKey() {
  if (!SECRET) throw new Error("PORTAL_LINK_SECRET is missing");
  return crypto.createHash("sha256").update(SECRET).digest();
}

function encrypt(data) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", getKey(), iv);

  const encrypted = Buffer.concat([
    cipher.update(JSON.stringify(data), "utf8"),
    cipher.final()
  ]);

  const tag = cipher.getAuthTag();

  return Buffer.concat([iv, tag, encrypted]).toString("base64url");
}

function decrypt(token) {
  const data = Buffer.from(token, "base64url");

  if (data.length < 29 || data.length > 4096) {
    throw new Error("Invalid token");
  }

  const iv = data.subarray(0, 12);
  const tag = data.subarray(12, 28);
  const encrypted = data.subarray(28);

  const decipher = crypto.createDecipheriv("aes-256-gcm", getKey(), iv);
  decipher.setAuthTag(tag);

  const decrypted = Buffer.concat([
    decipher.update(encrypted),
    decipher.final()
  ]);

  const payload = JSON.parse(decrypted.toString("utf8"));

  if (!payload.createdAt ||
      Date.now() - payload.createdAt > TOKEN_LIFETIME ||
      Date.now() < payload.createdAt) {
    throw new Error("Link expired");
  }

  if (!["happ", "incy"].includes(payload.app)) {
    throw new Error("Invalid app");
  }

  if (typeof payload.subscriptionUrl !== "string" ||
      !/^https:\/\//i.test(payload.subscriptionUrl)) {
    throw new Error("Invalid subscription URL");
  }

  return payload;
}

module.exports = (req, res) => {
  res.setHeader("Cache-Control", "no-store");

  try {
    if (req.method === "POST") {
      const { app, subscriptionUrl } = req.body || {};

      if (!["happ", "incy"].includes(app)) {
        return res.status(400).json({ error: "Invalid app" });
      }

      if (typeof subscriptionUrl !== "string" ||
          !/^https:\/\//i.test(subscriptionUrl)) {
        return res.status(400).json({ error: "Invalid URL" });
      }

      const token = encrypt({
        app,
        subscriptionUrl,
        createdAt: Date.now()
      });

      return res.status(200).json({
        url: `${BASE_URL}/api/app-link?t=${encodeURIComponent(token)}`
      });
    }

    if (req.method === "GET") {
      const token = req.query?.t;

      if (typeof token !== "string") {
        return res.status(400).send("Invalid link");
      }

      const payload = decrypt(token);

      const deepLink = payload.app === "happ"
        ? "happ://add/" + payload.subscriptionUrl
        : "incy://import/" + payload.subscriptionUrl;

      res.setHeader("Location", deepLink);
      return res.status(302).end();
    }

    res.setHeader("Allow", "GET, POST");
    return res.status(405).send("Method not allowed");

  } catch (error) {
    console.error("App link error:", error.message);
    return res.status(400).send("Link is invalid or expired");
  }
};
