const crypto = require("crypto");
const { requirePosSession } = require("./_auth");
const PATH = "pos/employees.json";

function safeEqual(a, b) {
  const x = Buffer.from(String(a || ""));
  const y = Buffer.from(String(b || ""));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
function makePin(pin) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(String(pin), salt, 64).toString("hex");
  return { pinSalt: salt, pinHash: hash };
}
function checkPin(pin, employee) {
  if (!employee || !employee.pinSalt || !employee.pinHash) return false;
  const actual = crypto.scryptSync(String(pin), employee.pinSalt, 64);
  const expected = Buffer.from(employee.pinHash, "hex");
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}
function publicEmployee(e) {
  return { id:e.id, name:e.name, role:e.role || (e.admin ? "Admin" : "Employé"),
    rights:Array.isArray(e.rights)?e.rights:[], admin:!!e.admin };
}
function validPin(pin) { return /^\d{4,6}$/.test(String(pin || "")); }
function cleanName(name) { return String(name || "").trim().slice(0,80); }

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store, private");
  if (req.method !== "GET" && req.method !== "POST") {
    res.setHeader("Allow", "GET, POST");
    return res.status(405).json({ error:"Méthode non autorisée." });
  }
  if (!requirePosSession(req, res)) return;

  try {
    if (!process.env.POS_PRIVATE_READ_WRITE_TOKEN) {
      return res.status(503).json({ error:"Stockage partagé non configuré. Vérifie le Blob Store privé Vercel." });
    }
    const { get, put } = await import("@vercel/blob");
    async function readState() {
      const blob = await get(PATH, { access:"private", token:process.env.POS_PRIVATE_READ_WRITE_TOKEN });
      if (!blob || blob.statusCode !== 200) return null;
      return JSON.parse(await new Response(blob.stream).text());
    }
    async function writeState(state) {
      await put(PATH, JSON.stringify(state), {
        access:"private", addRandomSuffix:false, allowOverwrite:true,
        contentType:"application/json", cacheControlMaxAge:0,
        token:process.env.POS_PRIVATE_READ_WRITE_TOKEN
      });
    }
    let state = await readState();

    if (req.method === "GET") {
      return res.status(200).json({ state:state ? state.employees.map(publicEmployee) : null });
    }

    const body = req.body || {};
    const action = String(body.action || "");

    if (action === "bootstrap") {
      if (state) return res.status(409).json({ error:"Les employés sont déjà synchronisés." });
      if (!Array.isArray(body.employees) || body.employees.length < 1 || JSON.stringify(body.employees).length > 2_000_000) {
        return res.status(400).json({ error:"Liste initiale des employés invalide ou trop volumineuse." });
      }
      const source = body.employees;
      const admin = source.find(e => e && e.admin);
      if (!admin || !validPin(body.adminPin) || String(admin.pin || "") !== String(body.adminPin)) {
        return res.status(400).json({ error:"Initialisation administrateur invalide." });
      }
      const seen = new Set();
      const employees = [];
      for (const e of source) {
        const name = cleanName(e.name), pin = String(e.pin || "");
        if (!name || !validPin(pin) || seen.has(pin)) return res.status(400).json({ error:"Nom ou PIN initial invalide." });
        seen.add(pin);
        employees.push({ id:String(e.id || crypto.randomUUID()), name, role:e.admin?"Admin":"Employé",
          rights:Array.isArray(e.rights)?e.rights:[], admin:!!e.admin, ...makePin(pin) });
      }
      if (employees.filter(e=>e.admin).length !== 1) {
        return res.status(400).json({ error:"La caisse doit avoir un seul administrateur." });
      }
      state = { employees };
      await writeState(state);
      return res.status(200).json({ employees:employees.map(publicEmployee) });
    }

    if (!state || !Array.isArray(state.employees) || !state.employees.length) {
      return res.status(409).json({ error:"Les employés partagés ne sont pas initialisés. Recharge la caisse sur l'appareil principal." });
    }

    if (action === "login") {
      const e = state.employees.find(x => x.id === String(body.id || ""));
      if (!e || !checkPin(body.pin, e)) return res.status(401).json({ error:"Employé ou code PIN incorrect." });
      return res.status(200).json({ employee:publicEmployee(e) });
    }

    const admin = state.employees.find(e => e.admin);
    if (!admin || !checkPin(body.adminPin, admin)) {
      return res.status(403).json({ error:"Code PIN administrateur incorrect." });
    }

    if (action === "create") {
      const name = cleanName(body.employee?.name), pin = String(body.employee?.pin || "");
      if (!name) return res.status(400).json({ error:"Indique le nom de l'employé." });
      if (!validPin(pin)) return res.status(400).json({ error:"Le PIN doit contenir 4 à 6 chiffres." });

      // Relire la dernière version juste avant l'ajout pour ne pas repartir
      // d'une copie potentiellement ancienne chargée au début de la requête.
      const latest = await readState();
      if (!latest || !Array.isArray(latest.employees) || !latest.employees.length) {
        return res.status(409).json({ error:"La liste partagée des employés est indisponible. Aucun compte n'a été modifié." });
      }
      state = latest;
      const latestAdmin = state.employees.find(e => e.admin);
      if (!latestAdmin || !checkPin(body.adminPin, latestAdmin)) {
        return res.status(403).json({ error:"Code PIN administrateur incorrect." });
      }
      if (state.employees.some(e=>checkPin(pin,e))) return res.status(409).json({ error:"Ce PIN est déjà utilisé." });
      const e = body.employee;
      const newEmployee = { id:crypto.randomUUID(), name, role:"Employé",
        rights:Array.isArray(e.rights)?e.rights:[], admin:false, ...makePin(pin) };
      state.employees.push(newEmployee);
      await writeState(state);

      // Vérification après écriture : ne jamais annoncer un ajout si le Blob
      // n'a pas conservé tous les comptes attendus.
      const saved = await readState();
      const savedIds = new Set((saved?.employees || []).map(x => x.id));
      if (!savedIds.has(newEmployee.id) || state.employees.some(x => !savedIds.has(x.id))) {
        return res.status(409).json({ error:"La sauvegarde partagée a été modifiée simultanément. Aucun compte n'a été supprimé volontairement : actualise la caisse et réessaie." });
      }
      return res.status(200).json({ employees:saved.employees.map(publicEmployee) });
    } else if (action === "update") {
      const e = state.employees.find(x=>x.id===String(body.employee?.id || ""));
      if (!e || e.admin) return res.status(404).json({ error:"Employé introuvable." });
      const name = cleanName(body.employee?.name);
      if (!name) return res.status(400).json({ error:"Indique le nom de l'employé." });
      e.name = name;
      e.rights = Array.isArray(body.employee.rights)?body.employee.rights:[];
      const pin = String(body.employee.pin || "");
      if (pin) {
        if (!validPin(pin)) return res.status(400).json({ error:"Le PIN doit contenir 4 à 6 chiffres." });
        if (state.employees.some(x=>x.id!==e.id && checkPin(pin,x))) return res.status(409).json({ error:"Ce PIN est déjà utilisé." });
        Object.assign(e, makePin(pin));
      }
    } else if (action === "delete") {
      const target = state.employees.find(x=>x.id===String(body.id || ""));
      if (!target || target.admin) return res.status(404).json({ error:"Employé introuvable." });
      state.employees = state.employees.filter(x=>x.id!==target.id);
    } else if (action === "change_admin_pin") {
      const pin = String(body.newPin || "");
      if (!validPin(pin)) return res.status(400).json({ error:"Le PIN doit contenir 4 à 6 chiffres." });
      if (state.employees.some(x=>x!==admin && checkPin(pin,x))) return res.status(409).json({ error:"Ce PIN est déjà utilisé." });
      Object.assign(admin, makePin(pin));
    } else {
      return res.status(400).json({ error:"Action inconnue." });
    }

    await writeState(state);
    return res.status(200).json({ employees:state.employees.map(publicEmployee) });
  } catch (error) {
    console.error("POS shared employees:", error);
    return res.status(500).json({ error:error.message || "Erreur de synchronisation des employés." });
  }
};