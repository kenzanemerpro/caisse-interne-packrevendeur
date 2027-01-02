const API_VERSION = "2026-07";
const { requirePosSession } = require("./_auth");

let cachedToken = null;
let tokenExpiresAt = 0;

function requiredEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error("Variable Vercel manquante : " + name);
  return value;
}

async function getAccessToken() {
  if (cachedToken && Date.now() < tokenExpiresAt - 5 * 60 * 1000) {
    return cachedToken;
  }

  const shop = requiredEnv("SHOPIFY_STORE_DOMAIN");
  const clientId = requiredEnv("SHOPIFY_CLIENT_ID");
  const clientSecret = requiredEnv("SHOPIFY_CLIENT_SECRET");

  let response;
  try {
    response = await fetch(`https://${shop}/admin/oauth/access_token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", "Accept": "application/json" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: clientId,
        client_secret: clientSecret
      }),
      redirect: "error"
    });
  } catch (error) {
    throw new Error("Connexion au serveur d'authentification Shopify impossible : " + error.message);
  }

  const raw = await response.text();
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    const html = /<!doctype html|<html/i.test(raw);
    throw new Error(html
      ? `Shopify a renvoyé une page HTML au lieu du jeton (HTTP ${response.status}). Vérifie que le domaine myshopify et le type d'application correspondent à la boutique.`
      : `Réponse d'authentification Shopify illisible (HTTP ${response.status}).`);
  }
  if (!response.ok || !data.access_token) {
    throw new Error(data.error_description || data.error || `Authentification Shopify refusée (HTTP ${response.status}).`);
  }

  cachedToken = data.access_token;
  tokenExpiresAt = Date.now() + Number(data.expires_in || 86399) * 1000;
  return cachedToken;
}

async function shopifyGraphQL(query, variables = {}) {
  const shop = requiredEnv("SHOPIFY_STORE_DOMAIN");
  const token = await getAccessToken();
  const response = await fetch(`https://${shop}/admin/api/${API_VERSION}/graphql.json`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Shopify-Access-Token": token
    },
    body: JSON.stringify({ query, variables })
  });

  const raw = await response.text();
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    throw new Error(/<!doctype html|<html/i.test(raw)
      ? `Shopify a renvoyé une page HTML pour l'API GraphQL (HTTP ${response.status}).`
      : `Réponse GraphQL Shopify illisible (HTTP ${response.status}).`);
  }
  if (!response.ok || payload.errors?.length) {
    throw new Error(payload.errors?.map(error => error.message).join("; ") || `Erreur API Shopify (HTTP ${response.status}).`);
  }
  return payload.data;
}

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ error: "Méthode non autorisée." });
  }

  if (!requirePosSession(req, res)) return;

  try {
    const locationsData = await shopifyGraphQL(`
      query Locations {
        locations(first: 20) {
          nodes { id name isActive }
        }
      }
    `);

    const locations = (locationsData.locations?.nodes || []).filter(location => location.isActive);
    if (locations.length !== 1) return res.status(409).json({ error: "La boutique doit avoir exactement un emplacement de stock actif." });
    if (!locations.length) {
      return res.status(200).json({ products: [], locations: [], warning: "Aucun emplacement Shopify actif." });
    }

    const location = locations[0];
    const query = `
      query Products($after: String, $locationId: ID!) {
        products(first: 100, after: $after, sortKey: TITLE) {
          pageInfo { hasNextPage endCursor }
          nodes {
            id
            title
            handle
            vendor
            productType
            status
            featuredImage { url }
            variants(first: 20) {
              pageInfo { hasNextPage }
              nodes {
                id
                title
                sku
                barcode
                price
                inventoryItem {
                  id
                  tracked
                  inventoryLevel(locationId: $locationId) {
                    quantities(names: ["available"]) { name quantity }
                  }
                }
              }
            }
          }
        }
      }
    `;

    const products = [];
    let after = null;
    let pages = 0;

    do {
      const data = await shopifyGraphQL(query, { after, locationId: location.id });
      const connection = data.products;
      for (const product of connection.nodes || []) {
        for (const variant of product.variants?.nodes || []) {
          const available = variant.inventoryItem?.inventoryLevel?.quantities
            ?.find(quantity => quantity.name === "available")?.quantity ?? 0;

          products.push({
            shopifyProductId: product.id,
            shopifyVariantId: variant.id,
            inventoryItemId: variant.inventoryItem?.id || null,
            handle: product.handle,
            name: product.title,
            variantTitle: variant.title,
            vendor: product.vendor || "",
            category: product.productType || "",
            sku: variant.sku || "",
            barcode: variant.barcode || "",
            price: Number(variant.price || 0),
            stock: Number(available),
            tracked: Boolean(variant.inventoryItem?.tracked),
            image: product.featuredImage?.url || "",
            hasMoreVariants: Boolean(product.variants?.pageInfo?.hasNextPage),
            status: product.status
          });
        }
      }
      after = connection.pageInfo?.hasNextPage ? connection.pageInfo.endCursor : null;
      pages += 1;
      if (pages >= 50) throw new Error("Pagination Shopify interrompue après 50 pages.");
    } while (after);

    return res.status(200).json({
      products,
      location: { id: location.id, name: location.name },
      count: products.length,
      syncedAt: new Date().toISOString()
    });
  } catch (error) {
    console.error("Shopify products sync:", error);
    return res.status(500).json({ error: error.message || "Erreur de synchronisation Shopify." });
  }
};
