const crypto = require("crypto");
const { COOKIE_NAME, SESSION_SECONDS, signature, safeEqual } = require("./_auth");

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Méthode non autorisée." });
  }
  const expectedPin = process.env.POS_SYNC_PIN;
  const secret = process.env.POS_SYNC_SECRET;
  if (!expectedPin || !secret || secret.length < 32) {
    return res.status(503).json({ error: "Configuration de sécurité manquante dans Vercel." });
  }
  const pin = String(req.body?.pin || "");
  if (!safeEqual(pin, expectedPin)) {
    return res.status(401).json({ error: "Code de synchronisation incorrect." });
  }
  const expires = String(Math.floor(Date.now() / 1000) + SESSION_SECONDS);
  const token = expires + "." + signature(expires, secret);
  res.setHeader("Set-Cookie", COOKIE_NAME + "=" + encodeURIComponent(token) + "; HttpOnly; Secure; SameSite=Strict; Path=/api; Max-Age=" + SESSION_SECONDS);
  return res.status(200).json({ ok: true, expiresIn: SESSION_SECONDS });
};