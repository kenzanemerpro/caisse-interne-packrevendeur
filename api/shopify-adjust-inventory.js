const API_VERSION = "2026-10";
let cachedToken = null;
let tokenExpiresAt = 0;
function env(name){if(!process.env[name])throw new Error("Variable Vercel manquante : "+name);return process.env[name];}
async function token(){
  if(cachedToken && Date.now()<tokenExpiresAt-300000)return cachedToken;
  const shop=env("SHOPIFY_STORE_DOMAIN");
  const response=await fetch("https://"+shop+"/admin/oauth/access_token",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},body:new URLSearchParams({grant_type:"client_credentials",client_id:env("SHOPIFY_CLIENT_ID"),client_secret:env("SHOPIFY_CLIENT_SECRET")})});
  const data=await response.json();
  if(!response.ok||!data.access_token)throw new Error(data.error_description||data.error||"Authentification Shopify impossible.");
  cachedToken=data.access_token;tokenExpiresAt=Date.now()+Number(data.expires_in||86399)*1000;return cachedToken;
}
async function gql(query,variables={}){
  const response=await fetch("https://"+env("SHOPIFY_STORE_DOMAIN")+"/admin/api/"+API_VERSION+"/graphql.json",{method:"POST",headers:{"Content-Type":"application/json","X-Shopify-Access-Token":await token()},body:JSON.stringify({query,variables})});
  const payload=await response.json();
  if(!response.ok||payload.errors?.length)throw new Error(payload.errors?.map(e=>e.message).join("; ")||"Erreur API Shopify.");
  return payload.data;
}
module.exports=async function(req,res){
  res.setHeader("Cache-Control","no-store");
  if(req.method!=="POST"){res.setHeader("Allow","POST");return res.status(405).json({error:"Méthode non autorisée."});}
  try{
    const {inventoryItemId,delta,idempotencyKey,reference}=req.body||{};
    if(typeof inventoryItemId!=="string"||!/^gid:\/\/shopify\/InventoryItem\/\d+$/.test(inventoryItemId))return res.status(400).json({error:"Identifiant d'article Shopify invalide."});
    if(!Number.isInteger(delta)||delta===0||Math.abs(delta)>100000)return res.status(400).json({error:"Variation de stock invalide."});
    if(typeof idempotencyKey!=="string"||!/^[a-zA-Z0-9._:-]{8,128}$/.test(idempotencyKey))return res.status(400).json({error:"Clé d'opération invalide."});
    const loc=await gql("query { locations(first:20) { nodes { id name isActive } } }");
    const locations=(loc.locations?.nodes||[]).filter(x=>x.isActive);
    if(locations.length!==1)return res.status(409).json({error:"La boutique doit avoir exactement un emplacement de stock actif pour cette synchronisation."});
    const location=locations[0];
    const query=`mutation Adjust($input: InventoryAdjustQuantitiesInput!, $key: String!) {
      inventoryAdjustQuantities(input:$input) @idempotent(key:$key) {
        userErrors { field message }
        inventoryAdjustmentGroup { createdAt changes { name delta } }
      }
    }`;
    const data=await gql(query,{key:idempotencyKey,input:{reason:"correction",name:"available",referenceDocumentUri:"https://caisse-interne-packrevendeur.vercel.app/stock/"+encodeURIComponent(reference||idempotencyKey),changes:[{delta,inventoryItemId,locationId:location.id}]}});
    const result=data.inventoryAdjustQuantities;
    if(result.userErrors?.length)return res.status(422).json({error:result.userErrors.map(e=>e.message).join("; ")});
    return res.status(200).json({ok:true,delta,location:{id:location.id,name:location.name}});
  }catch(error){console.error("Shopify inventory adjustment:",error);return res.status(500).json({error:error.message||"Erreur de mise à jour du stock Shopify."});}
};
