// Gas relay: shorproof pays network fees so users trade with nothing but their hash keys.
// The relayer key is only the fee payer. Orders are WOTS-signed over market, size, limit and
// withdraw destination, so the relay can't alter them, and it refuses anything that isn't a shorproof
// price post or a WOTS-signed op (trade / withdraw / rotate). Every tx is simulated first, so a
// failing tx costs nothing.
//   GET  /api/relay            → { payer, enabled }
//   POST /api/relay { txs: [base64, ...] }  (1 action tx, or [price post, action])
//        → { sigs: [...] }
import { createPrivateKey, sign } from "node:crypto";
import { rootFromSig, messageDigest, SIG_LEN } from "../wots.js";

export const config = { maxDuration: 30 };

const RPC = process.env.RELAY_RPC || "https://api.devnet.solana.com";
const QDAY = "BtR8pVsozjXtoWL7h9WxCTDWKAtWUViK89jhrdksu6Hi";
const ALT = "Bizv2qVgTqh1g88GsxT1U1ZJfNcJgknqYC1hfEzksaA2";
const COMPUTE = "ComputeBudget111111111111111111111111111111";
const ED25519 = "Ed25519SigVerify111111111111111111111111111";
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
  const raw = Array.from({ length: sv() }, () => Uint8Array.from(take(32)));
  const keys = raw.map(b58);
  take(32); // blockhash
  const ixs = Array.from({ length: sv() }, () => ({ prog: u8(), accts: Array.from(take(sv())), data: Buffer.from(take(sv())) }));
  const luts = Array.from({ length: sv() }, () => ({ key: b58(take(32)), w: take(sv()), r: take(sv()) }));
  if (o !== buf.length) throw new Error("trailing bytes");
  return { nSig, sigStart, msg: buf.subarray(msgStart), header, keys, raw, ixs, luts };
}

/** Throws unless the tx is something the relay is willing to pay for. Returns { kind: "post" | "wots", ix }. */
const BODY_LEN = { 3: 1 + 18 + 32, 4: 1 + 8 + 32, 6: 1 + 32 };
function vet(t, payer) {
  if (t.nSig !== 1 || t.header[0] !== 1 || t.keys[0] !== payer) throw new Error("the relay must be the only signer");
  if (t.luts.some((l) => l.key !== ALT)) throw new Error("unknown lookup table");
  if (t.ixs.length > 4) throw new Error("too many instructions");
  let kind = null, wots = null, ed = 0;
  for (const ix of t.ixs) {
    const prog = t.keys[ix.prog];
    if (ix.accts.includes(0)) throw new Error("instruction touches the fee payer");
    if (prog === COMPUTE) {
      if (ix.data[0] === 2 && ix.data.length === 5) continue; // SetComputeUnitLimit only: no priority fee on the relay's dime
      throw new Error("compute budget instruction not allowed");
    }
    if (prog === ED25519) { // one Pyth signature per price post (each precompile signature costs a fee)
      if (++ed > 1 || ix.data[0] !== 1) throw new Error("one ed25519 signature per tx");
      continue;
    }
    if (prog !== QDAY) throw new Error("only QDAY instructions are relayed");
    const op = ix.data[0];
    if (op === 7) { if (kind) throw new Error("one op per tx"); kind = "post"; }
    else if (BODY_LEN[op]) {
      if (kind) throw new Error("one op per tx");
      if (ix.data.length !== BODY_LEN[op] + SIG_LEN) throw new Error("bad signed op length");
      kind = "wots"; wots = ix;
    } else throw new Error(`op ${op} isn't relayed`);
  }
  if (!kind) throw new Error("nothing to relay");
  if (ed && kind !== "post") throw new Error("ed25519 only with a price post");
  return { kind, ix: wots };
}

/**
 * Check the WOTS signature off-chain against the vault's current on-chain key before paying
 * anything, so only real vault owners can spend the relay's SOL.
 */
async function verifyWots(t, ix) {
  const ai = ix.accts[0], di = ix.accts[2];
  if (ai >= t.keys.length || (ix.data[0] === 4 && (di == null || di >= t.keys.length))) throw new Error("vault must be a static account");
  const acc = (await rpc("getAccountInfo", [t.keys[ai], { encoding: "base64", commitment: "confirmed" }])).value;
  if (!acc || acc.owner !== QDAY) throw new Error("not a shorproof vault");
  const d = Buffer.from(acc.data[0], "base64");
  if (d.length !== 226 || d[0] !== 11) throw new Error("not a shorproof vault");
  const root = d.subarray(34, 66), nonce = d.readBigUInt64LE(66);
  const body = ix.data.subarray(0, ix.data.length - SIG_LEN), sig = ix.data.subarray(ix.data.length - SIG_LEN);
  const extra = ix.data[0] === 4 ? t.raw[di] : new Uint8Array();
  const msg = messageDigest(t.raw[ix.prog], t.raw[ai], nonce, body, extra);
  if (!Buffer.from(rootFromSig(msg, sig)).equals(root)) throw new Error("signature doesn't match the vault's current key");
}

// ---------- RPC ----------
async function rpc(method, params) {
  for (let i = 0; ; i++) { // public devnet RPC rate-limits bursts: back off and retry
    const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    const j = r.status === 429 ? { error: { code: 429, message: "rate limited" } } : await r.json();
    if (j.error && (j.error.code === 429 || /too many requests|rate limit/i.test(j.error.message)) && i < 6) { await new Promise((r) => setTimeout(r, 300 * 2 ** i)); continue; }
    if (j.error) throw new Error(j.error.message);
    return j.result;
  }
}
async function simulate(b64) {
  const r = await rpc("simulateTransaction", [b64, { encoding: "base64", sigVerify: true, commitment: "confirmed" }]);
  if (r.value.err) {
    const log = (r.value.logs || []).filter((l) => /error|failed/i.test(l)).slice(-1)[0];
    throw new Error("simulation failed: " + JSON.stringify(r.value.err) + (log ? " · " + log : ""));
  }
}
async function confirm(sig) {
  for (let i = 0; i < 30; i++) {
    const s = (await rpc("getSignatureStatuses", [[sig]])).value[0];
    if (s?.err) throw new Error("transaction failed: " + JSON.stringify(s.err));
    if (s && (s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized")) return;
    await new Promise((r) => setTimeout(r, 800));
  }
  throw new Error("not confirmed in time");
}

const hits = new Map();
setInterval(() => { const t = Date.now(); for (const [k, v] of hits) if (v.every((x) => t - x > 60_000)) hits.delete(k); }, 60_000).unref?.();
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
    const parsed = bufs.map(parse), vets = parsed.map((t) => vet(t, k.pub)), kinds = vets.map((v) => v.kind);
    if (kinds.at(-1) !== "wots" || (kinds.length === 2 && kinds[0] !== "post")) throw new Error("expected [price post,] signed order");
    await verifyWots(parsed.at(-1), vets.at(-1).ix); // before paying for anything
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
