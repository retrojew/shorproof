// Pyth Pro price proxy. Keeps the API key server-side and returns Pyth's signed update as-is;
// the on-chain program verifies Pyth's ed25519 signature, so this proxy can't forge a price.
// GET /api/prices?ids=1,2,6[&solana=1]
export const config = { runtime: "edge" };
const LAZER = "https://pyth-lazer.dourolabs.app/v1/latest_price";
const PROPS = ["price", "exponent", "feedUpdateTimestamp", "marketSession"];
const denied = new Set(); // feeds this key isn't entitled to (per isolate)

const json = (body, status = 200, cache = "no-store") =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": cache, "access-control-allow-origin": "*" } });

export default async function handler(req) {
  const key = process.env.PYTH_PRO_KEY;
  if (!key) return json({ error: "price service not configured" }, 503);
  const u = new URL(req.url);
  const solana = u.searchParams.get("solana") === "1";
  let ids = [...new Set((u.searchParams.get("ids") || "").split(",").map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  if (!ids.length || ids.length > (solana ? 12 : 200)) return json({ error: "bad ids" }, 400);
  // ?entitled=1: which of these feeds this deployment's key can read (cached 10 min), so markets
  // switch on by themselves when the Pyth subscription widens.
  if (u.searchParams.get("entitled") === "1") {
    const ok = [], no = []; let i = 0;
    const one = async () => { while (i < ids.length) { const id = ids[i++];
      const r = await fetch(LAZER, { method: "POST", headers: { Authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify({ priceFeedIds: [id], properties: ["price"], formats: [], channel: "fixed_rate@200ms" }) });
      if (r.ok) ok.push(id); else if (r.status === 403) no.push(id); } }; // other errors (rate limits): unknown
    await Promise.all([one(), one(), one(), one()]);
    return json({ entitled: ok, denied: no }, 200, "public, s-maxage=600, stale-while-revalidate=3600");
  }
  const gone = [];
  if (!solana) ids = ids.filter((i) => !denied.has(i) || !gone.push(i));
  for (let tries = 0; tries < 24 && ids.length; tries++) {
    const r = await fetch(LAZER, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ priceFeedIds: ids, properties: PROPS, formats: solana ? ["solana"] : [], channel: "fixed_rate@200ms", jsonBinaryEncoding: "hex" }),
    });
    if (r.ok) {
      const j = await r.json();
      return json({ parsed: j.parsed, solana: j.solana?.data || null, denied: gone }, 200, solana ? "no-store" : "public, s-maxage=1, stale-while-revalidate=4");
    }
    const t = await r.text();
    const m = t.match(/Not entitled: feed (\d+)/);
    if (!m || solana) return json({ error: m ? `no Pyth access for feed ${m[1]}` : t.slice(0, 200) }, r.status);
    denied.add(+m[1]); gone.push(+m[1]); ids = ids.filter((i) => i !== +m[1]);
  }
  return json({ parsed: { priceFeeds: [] }, solana: null, denied: gone }, 200);
}
