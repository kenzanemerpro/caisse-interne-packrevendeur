const { requirePosSession } = require("./_auth");
const PATH = "pos/categories.json";

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store, private");
  if (req.method !== "GET" && req.method !== "PUT") {
    res.setHeader("Allow", "GET, PUT");
    return res.status(405).json({ error: "Méthode non autorisée." });
  }
  if (!requirePosSession(req, res)) return;

  try {
    if (!process.env.POS_PRIVATE_BLOB_READ_WRITE_TOKEN) {
      return res.status(503).json({ error: "Stockage partagé non configuré. Ajoute un Blob Store privé au projet Vercel." });
    }
    const { get, put } = await import("@vercel/blob");

    if (req.method === "GET") {
      const blob = await get(PATH, { access: "private", token: process.env.POS_PRIVATE_BLOB_READ_WRITE_TOKEN });
      if (!blob || blob.statusCode !== 200) return res.status(200).json({ state: null });
      const raw = await new Response(blob.stream).text();
      return res.status(200).json({ state: JSON.parse(raw) });
    }

    const state = req.body || {};
    if (!Array.isArray(state.categories) || !Array.isArray(state.customCategories) ||
        !Array.isArray(state.deletedCategories) || !state.assignments ||
        typeof state.assignments !== "object" || Array.isArray(state.assignments)) {
      return res.status(400).json({ error: "Données de catégories invalides." });
    }
    if (state.categories.length > 500 || Object.keys(state.assignments).length > 10000 ||
        JSON.stringify(state).length > 2_000_000) {
      return res.status(413).json({ error: "Données de catégories trop volumineuses." });
    }

    await put(PATH, JSON.stringify(state), {
      access: "private",
      addRandomSuffix: false,
      allowOverwrite: true,
      contentType: "application/json",
      cacheControlMaxAge: 60,
      token: process.env.POS_PRIVATE_BLOB_READ_WRITE_TOKEN
    });
    return res.status(200).json({ ok: true });
  } catch (error) {
    console.error("POS shared categories:", error);
    return res.status(500).json({ error: error.message || "Erreur de stockage des catégories." });
  }
};
