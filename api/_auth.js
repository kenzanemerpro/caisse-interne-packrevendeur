const crypto = require("crypto");

const COOKIE_NAME = "gl_pos_sync";
const SESSION_SECONDS = 8 * 60 * 60;

function safeEqual(a, b) {
  const left = Buffer.from(String(a || ""));
  const right = Buffer.from(String(b || ""));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function signature(payload, secret) {
  return crypto.createHmac("sha256", secret).update(payload).digest("base64url");
}

function readCookie(req, name) {
  const raw = req.headers.cookie || "";
  const item = raw.split(";").map(x => x.trim()).find(x => x.startsWith(name + "="));
  return item ? decodeURIComponent(item.slice(name.length + 1)) : "";
}

function hasSession(req) {
  const secret = process.env.POS_SYNC_SECRET;
  if (!secret) return false;
  const token = readCookie(req, COOKIE_NAME);
  const parts = token.split(".");
  if (parts.length !== 2) return false;
  const [expires, sig] = parts;
  if (!/^\d+$/.test(expires) || Number(expires) < Math.floor(Date.now() / 1000)) return false;
  return safeEqual(sig, signature(expires, secret));
}

function requirePosSession(req, res) {
  if (hasSession(req)) return true;
  res.status(401).json({ error: "Session de synchronisation expirée. Reconnecte-toi à Shopify depuis la caisse." });
  return false;
}

module.exports = { COOKIE_NAME, SESSION_SECONDS, hasSession, requirePosSession, signature, safeEqual };