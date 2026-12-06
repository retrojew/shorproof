// Gas relay: shorproof pays network fees so users trade with nothing but their hash keys.
// The relayer key is only the fee payer. Orders are WOTS-signed over market, size, limit and
// withdraw destination, so the relay can't alter them, and it refuses anything that isn't a shorproof
// price post or a WOTS-signed op (trade / withdraw / rotate). Every tx is simulated first, so a
// failing tx costs nothing.
//   GET  /api/relay            → { payer, enabled }
//   POST /api/relay { txs: [base64, ...] }  (1 action tx, or [price post, action])
//        → { sigs: [...] }
import { createPrivateKey, sign } from "node:crypto";

export const config = { maxDuration: 30 };

const RPC = process.env.RELAY_RPC || "https://api.devnet.solana.com";
const QDAY = "BtR8pVsozjXtoWL7h9WxCTDWKAtWUViK89jhrdksu6Hi";
const ALT = "Bizv2qVgTqh1g88GsxT1U1ZJfNcJgknqYC1hfEzksaA2";
const COMPUTE = "ComputeBudget111111111111111111111111111111";
const ED25519 = "Ed25519SigVerify111111111111111111111111111";
const MAX_CU_PRICE = 50_000n; // micro-lamports per CU
const PER_MIN = 20; // relays per IP per minute (per instance; best effort)

// ---------- base58 ----------
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function b58(bytes) {
  let n = 0n; for (const b of bytes) n = n * 256n + BigInt(b);
  let s = ""; while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; }
  for (const b of bytes) { if (b) break; s = "1" + s; }
  return s;
}

// ---------- relayer key ----------
let KEY = null;
function key() {
  if (KEY) return KEY;
  const raw = process.env.RELAYER_KEY; if (!raw) return null;
  const sk = Uint8Array.from(JSON.parse(raw));
  const der = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(sk.slice(0, 32))]);
  KEY = { priv: createPrivateKey({ key: der, format: "der", type: "pkcs8" }), pub: b58(sk.slice(32, 64)) };
  return KEY;
}

// ---------- v0 transaction parsing ----------
function parse(buf) {
  let o = 0;
  const u8 = () => buf[o++];
  const sv = () => { let v = 0, s = 0, b; do { b = buf[o++]; v |= (b & 0x7f) << s; s += 7; } while (b & 0x80); return v; };
  const take = (n) => { const r = buf.subarray(o, o + n); o += n; if (r.length !== n) throw new Error("truncated"); return r; };
  const nSig = sv(); const sigStart = o; take(64 * nSig);
  const msgStart = o;
  if (u8() !== 0x80) throw new Error("only v0 transactions");
  const header = [u8(), u8(), u8()];
  const keys = Array.from({ length: sv() }, () => b58(take(32)));
  take(32); // blockhash
  const ixs = Array.from({ length: sv() }, () => ({ prog: u8(), accts: Array.from(take(sv())), data: Buffer.from(take(sv())) }));
  const luts = Array.from({ length: sv() }, () => ({ key: b58(take(32)), w: take(sv()), r: take(sv()) }));
  if (o !== buf.length) throw new Error("trailing bytes");
  return { nSig, sigStart, msg: buf.subarray(msgStart), header, keys, ixs, luts };
}

/** Throws unless the tx is something the relay is willing to pay for. Returns "post" | "wots". */
function vet(t, payer) {
  if (t.nSig !== 1 || t.header[0] !== 1 || t.keys[0] !== payer) throw new Error("the relay must be the only signer");
  if (t.luts.some((l) => l.key !== ALT)) throw new Error("unknown lookup table");
  let kind = null;
  for (const ix of t.ixs) {
    const prog = t.keys[ix.prog];
    if (ix.accts.includes(0)) throw new Error("instruction touches the fee payer");
    if (prog === COMPUTE) {
      if (ix.data[0] === 2) continue; // SetComputeUnitLimit
      if (ix.data[0] === 3 && ix.data.length === 9 && ix.data.readBigUInt64LE(1) <= MAX_CU_PRICE) continue;
      throw new Error("compute budget instruction not allowed");
    }
    if (prog === ED25519) continue; // precompile; only meaningful to post_prices
    if (prog !== QDAY) throw new Error("only QDAY instructions are relayed");
    const op = ix.data[0];
    if (op === 7) kind ||= "post";
    else if (op === 3 || op === 4 || op === 6) { if (kind === "wots") throw new Error("one signed op per tx"); kind = "wots"; }
    else throw new Error(`op ${op} isn't relayed`);
  }
  if (!kind) throw new Error("nothing to relay");
  return kind;
}

// ---------- RPC ----------
async function rpc(method, params) {
  const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(j.error.message);
  return j.result;
}
async function simulate(b64) {
  const r = await rpc("simulateTransaction", [b64, { encoding: "base64", sigVerify: true, commitment: "confirmed" }]);
  if (r.value.err) {
    const log = (r.value.logs || []).filter((l) => /error|failed/i.test(l)).slice(-1)[0];
    throw new Error("simulation failed: " + JSON.stringify(r.value.err) + (log ? " · " + log : ""));
  }
}
async function confirm(sig) {
  for (let i = 0; i < 40; i++) {
    const s = (await rpc("getSignatureStatuses", [[sig]])).value[0];
    if (s?.err) throw new Error("transaction failed: " + JSON.stringify(s.err));
    if (s && (s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized")) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("not confirmed in time");
}

const hits = new Map();
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

export async function GET() {
  const k = key();
  return json({ enabled: !!k, payer: k?.pub || null });
}

export async function POST(req) {
  const k = key(); if (!k) return json({ error: "relay not configured" }, 503);
  const ip = (req.headers.get("x-forwarded-for") || "?").split(",")[0].trim();
  const now = Date.now(), h = (hits.get(ip) || []).filter((t) => now - t < 60_000);
  if (h.length >= PER_MIN) return json({ error: "too many requests, slow down" }, 429);
  hits.set(ip, [...h, now]);
  try {
    const { txs } = await req.json();
    if (!Array.isArray(txs) || !txs.length || txs.length > 2) throw new Error("send 1 or 2 transactions");
    const bufs = txs.map((s) => Buffer.from(String(s), "base64"));
    if (bufs.some((b) => b.length > 1232)) throw new Error("transaction too large");
    const parsed = bufs.map(parse), kinds = parsed.map((t) => vet(t, k.pub));
    if (kinds.at(-1) !== "wots" || (kinds.length === 2 && kinds[0] !== "post")) throw new Error("expected [price post,] signed order");
    // sign as fee payer
    parsed.forEach((t, i) => sign(null, t.msg, k.priv).copy(bufs[i], t.sigStart));
    const sigs = [];
    for (const b of bufs) {
      const b64 = b.toString("base64");
      await simulate(b64); // a tx that would fail is never sent, so it costs the relay nothing
      const sig = await rpc("sendTransaction", [b64, { encoding: "base64", skipPreflight: true }]);
      await confirm(sig);
      sigs.push(sig);
    }
    return json({ sigs });
  } catch (e) {
    return json({ error: String(e.message || e) }, 400);
  }
}
