// QDAY protocol client v2 — instruction builders and account decoders (browser + node).
import {
  PublicKey, TransactionInstruction, SystemProgram, ComputeBudgetProgram, TransactionMessage, VersionedTransaction,
  SYSVAR_INSTRUCTIONS_PUBKEY, Ed25519Program,
} from "@solana/web3.js";
import { secretKey, publicRoot, sign, messageDigest, verifyCost, concat } from "./wots.js";
import { CONFIG } from "./config.js";
import { MARKETS as LIST } from "./markets.js";

export const PROGRAM_ID = new PublicKey(CONFIG.programId);
export const [POOL] = PublicKey.findProgramAddressSync([new TextEncoder().encode("pool")], PROGRAM_ID);
export const CLASSES = ["Crypto", "FX", "Metals", "Energy", "Indices", "Stocks"];
export const SLOTS = 8;
export const POOL_LEN = 104, MKT_LEN = 66, ACCT_LEN = 74 + 18 * SLOTS + 8;
export const QTY = 1e6, PX = 1e12, USD = 1e6;

const enc = new TextEncoder();
const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
export const fromHex = (h) => Uint8Array.from(h.match(/../g).map((x) => parseInt(x, 16)));
export const b64 = (b) => { let s = ""; for (const x of b) s += String.fromCharCode(x); return btoa(s); };
export { hex };

function le(n, bytes, signed = false) {
  const b = new Uint8Array(bytes); const v = new DataView(b.buffer);
  if (bytes === 1) v.setUint8(0, Number(n));
  else if (bytes === 2) v.setUint16(0, Number(n), true);
  else if (bytes === 4) v.setUint32(0, Number(n), true);
  else signed ? v.setBigInt64(0, BigInt(n), true) : v.setBigUint64(0, BigInt(n), true);
  return b;
}
const pxToInt = (p) => BigInt(Math.round(p * PX)); // USD → 1e-12 units

export const mktAddress = (i) => PublicKey.findProgramAddressSync([enc.encode("mkt"), le(i, 2)], PROGRAM_ID)[0];
/** Markets in on-chain index order, with their PDA. `invert`: USD/xxx pair, priced on-chain as xxx in USD. */
export const MARKETS = LIST.map((m, i) => ({ ...m, i, key: mktAddress(i), klass: CLASSES[m.cls] }));
export const BY_FEED = new Map(MARKETS.map((m) => [m.feed, m]));

export function acctAddress(root0) {
  return PublicKey.findProgramAddressSync([enc.encode("acct3"), root0], PROGRAM_ID)[0];
}

/** Derive everything a client needs from the master seed. */
export function keyring(seed) {
  const cache = new Map();
  const root = (i) => { if (!cache.has(i)) cache.set(i, publicRoot(secretKey(seed, i))); return cache.get(i); };
  return { seed, root, root0: root(0), address: acctAddress(root(0)) };
}

// ---------- decoders ----------
export function decodePool(d) {
  const v = new DataView(d.buffer, d.byteOffset, d.byteLength);
  const u64 = (o) => Number(v.getBigUint64(o, true));
  return {
    admin: new PublicKey(d.subarray(2, 34)),
    feeBps: v.getUint16(34, true), maxLev: v.getUint16(36, true), maintBps: v.getUint16(38, true),
    liqBps: v.getUint16(40, true), maxStale: v.getUint32(42, true), signer: new PublicKey(d.subarray(46, 78)),
    nMarkets: v.getUint16(78, true), feesLamports: u64(80), trades: u64(88), volumeUsd: u64(96) / USD,
  };
}

export function decodeMarket(d) {
  const v = new DataView(d.buffer, d.byteOffset, d.byteLength);
  return {
    i: v.getUint16(2, true), feed: v.getUint32(4, true), maxLev: v.getUint16(8, true), skewBps: v.getUint16(10, true),
    cls: d[12] & 0x7f, invert: !!(d[12] & 0x80), active: d[13] === 1,
    sym: new TextDecoder().decode(d.subarray(14, 26)).replace(/\0+$/, ""),
    price: Number(v.getBigInt64(26, true)) / PX, ts: Number(v.getBigUint64(34, true)) / 1e6,
    long: Number(v.getBigUint64(42, true)) / QTY, short: Number(v.getBigUint64(50, true)) / QTY,
    volumeUsd: Number(v.getBigUint64(58, true)) / USD,
  };
}

export function decodeAcct(d) {
  const v = new DataView(d.buffer, d.byteOffset, d.byteLength);
  const positions = [];
  for (let s = 0; s < SLOTS; s++) {
    const o = 74 + 18 * s;
    const qty = Number(v.getBigInt64(o + 2, true)) / QTY;
    if (qty) positions.push({ slot: s, m: v.getUint16(o, true), qty, entry: Number(v.getBigInt64(o + 10, true)) / PX });
  }
  return {
    id: d.slice(2, 34), root: d.slice(34, 66), nonce: Number(v.getBigUint64(66, true)),
    positions, realizedUsd: Number(v.getBigInt64(74 + 18 * SLOTS, true)) / USD,
  };
}

// ---------- prices (Pyth Pro via /api/prices) ----------
/** USD price of a market's base asset from a Pyth quote (inverted for USD/xxx pairs). */
export const basePrice = (m, quote) => (m.invert ? 1 / quote : quote);
/** Conventional display quote from the on-chain base price. */
export const showPrice = (m, base) => (m.invert ? 1 / base : base);

export async function fetchPrices(ids, { solana = false, base = CONFIG.priceApi } = {}) {
  const r = await fetch(`${base}?ids=${ids.join(",")}${solana ? "&solana=1" : ""}`, { cache: "no-store" });
  const j = await r.json();
  if (!r.ok) throw new Error(j.error || `price service ${r.status}`);
  const quotes = new Map();
  for (const f of j.parsed?.priceFeeds || []) {
    if (!f.price) continue;
    quotes.set(f.priceFeedId, { quote: Number(f.price) * 10 ** f.exponent, ts: Number(f.feedUpdateTimestamp || j.parsed.timestampUs) / 1e6, session: f.marketSession });
  }
  return { quotes, solana: j.solana ? fromHex(j.solana) : null, denied: j.denied || [] };
}

// ---------- risk math (mirrors program) ----------
/** prices: array index → USD base price. positions: [{m, qty, entry}] */
export function health(collSol, positions, prices, maxLev = 20) {
  const px = (m) => prices[m] || 0;
  let eq = collSol * px(0), nt = 0, upnl = 0, im = 0;
  for (const p of positions) {
    if (!p.qty) continue;
    const pnl = p.qty * (px(p.m) - p.entry), n = Math.abs(p.qty) * px(p.m);
    upnl += pnl; eq += pnl; nt += n; im += n / Math.max(1, Math.min(MARKETS[p.m]?.lev || 1, maxLev));
  }
  return { equity: eq, notional: nt, upnl, im };
}

/** Base price of market m at which the account hits maintenance (others held constant). */
export function liqPrice(collSol, positions, prices, m, maintBps) {
  const p = positions.find((x) => x.m === m && x.qty); if (!p) return null;
  const f = (x) => {
    const px = prices.slice(); px[m] = x;
    const h = health(collSol, positions, px);
    return h.equity - (h.notional * maintBps) / 1e4;
  };
  const cur = prices[m];
  let lo = p.qty > 0 ? 0 : cur, hi = p.qty > 0 ? cur : cur * 20;
  if (f(lo) > 0 && f(hi) > 0) return p.qty > 0 ? 0 : null;
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2;
    if ((f(mid) > 0) === (p.qty > 0)) hi = mid; else lo = mid;
  }
  return (lo + hi) / 2;
}

/** Markets an instruction must carry: SOL (collateral), the target market, and every held market. */
export const neededMarkets = (positions, extra) => [...new Set([0, ...(extra == null ? [] : [extra]), ...positions.filter((p) => p.qty).map((p) => p.m)])];

// ---------- instructions ----------
export function ixInitPool(admin, { feeBps, maxLev, maintBps, liqBps, maxStale, signer }) {
  const data = concat(Uint8Array.of(0), le(feeBps, 2), le(maxLev, 2), le(maintBps, 2), le(liqBps, 2), le(maxStale, 4), new PublicKey(signer).toBytes());
  return new TransactionInstruction({
    programId: PROGRAM_ID, data,
    keys: [
      { pubkey: admin, isSigner: true, isWritable: true },
      { pubkey: POOL, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
  });
}

export function ixSetMarket(admin, i, { feed, lev, skew, cls, invert, active = true, sym }) {
  const s = new Uint8Array(12); s.set(enc.encode(sym).subarray(0, 12));
  const data = concat(Uint8Array.of(1), le(i, 2), le(feed, 4), le(lev, 2), le(skew, 2), Uint8Array.of((cls & 0x7f) | (invert ? 0x80 : 0), active ? 1 : 0), s);
  return new TransactionInstruction({
    programId: PROGRAM_ID, data,
    keys: [
      { pubkey: admin, isSigner: true, isWritable: true },
      { pubkey: POOL, isSigner: false, isWritable: true },
      { pubkey: mktAddress(i), isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
  });
}

export function ixOpen(payer, root0, depositLamports) {
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    data: concat(Uint8Array.of(2), root0, le(depositLamports, 8)),
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: acctAddress(root0), isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
  });
}

/**
 * Pyth Pro "solana" message → [ed25519 verify ix, QDAY post_prices ix].
 * Message: magic(4) sig(64) pubkey(32) len u16 payload. The ed25519 ix carries all of it inline.
 */
export function ixPostPrices(msg, marketIdxs, edIndex = 1) {
  const v = new DataView(msg.buffer, msg.byteOffset, msg.byteLength);
  const sig = msg.subarray(4, 68), pk = msg.subarray(68, 100), len = v.getUint16(100, true), payload = msg.subarray(102, 102 + len);
  const hdr = new Uint8Array(16); const h = new DataView(hdr.buffer);
  hdr[0] = 1;
  h.setUint16(2, 16, true); h.setUint16(4, 0xffff, true);
  h.setUint16(6, 80, true); h.setUint16(8, 0xffff, true);
  h.setUint16(10, 112, true); h.setUint16(12, len, true); h.setUint16(14, 0xffff, true);
  const ed = new TransactionInstruction({ programId: Ed25519Program.programId, keys: [], data: concat(hdr, sig, pk, payload) });
  const post = new TransactionInstruction({
    programId: PROGRAM_ID, data: Uint8Array.of(7, edIndex),
    keys: [
      { pubkey: SYSVAR_INSTRUCTIONS_PUBKEY, isSigner: false, isWritable: false },
      { pubkey: POOL, isSigner: false, isWritable: false },
      ...marketIdxs.map((i) => ({ pubkey: mktAddress(i), isSigner: false, isWritable: true })),
    ],
  });
  return [ed, post];
}

const mktMetas = (idxs, writable = []) => idxs.map((i) => ({ pubkey: mktAddress(i), isSigner: false, isWritable: writable.includes(i) }));

/**
 * Build a WOTS-signed instruction for key #nonce, committing to key #nonce+1.
 * op 3 trade {market, qty (base units, signed), limitPx (USD base price), markets}
 * op 4 withdraw {lamports, dest, markets}, op 6 rotate.
 */
export function signedIx(kr, nonce, op, args = {}) {
  let payload = new Uint8Array();
  let extra = new Uint8Array();
  const keys = [{ pubkey: kr.address, isSigner: false, isWritable: true }];
  if (op === 3) {
    payload = concat(le(args.market, 2), le(Math.round(args.qty * QTY), 8, true), le(pxToInt(args.limitPx || 0), 8, true));
    keys.push({ pubkey: POOL, isSigner: false, isWritable: true }, ...mktMetas(args.markets, [args.market]));
  } else if (op === 4) {
    payload = le(args.lamports, 8);
    extra = args.dest.toBytes();
    keys.push({ pubkey: POOL, isSigner: false, isWritable: false }, { pubkey: args.dest, isSigner: false, isWritable: true }, ...mktMetas(args.markets || []));
  }
  const body = concat(Uint8Array.of(op), payload, kr.root(nonce + 1));
  const msg = messageDigest(PROGRAM_ID.toBytes(), kr.address.toBytes(), nonce, body, extra);
  const sig = sign(secretKey(kr.seed, nonce), msg);
  return {
    ix: new TransactionInstruction({ programId: PROGRAM_ID, keys, data: concat(body, sig) }),
    cost: verifyCost(msg), msg, sig,
  };
}

export function ixLiquidate(liquidator, acct, markets) {
  return new TransactionInstruction({
    programId: PROGRAM_ID, data: Uint8Array.of(5),
    keys: [
      { pubkey: liquidator, isSigner: false, isWritable: true },
      { pubkey: acct, isSigner: false, isWritable: true },
      { pubkey: POOL, isSigner: false, isWritable: true },
      ...mktMetas(markets, markets),
    ],
  });
}

export const computeIx = (units = 1_400_000) => ComputeBudgetProgram.setComputeUnitLimit({ units });

// Serialize an ix to JSON so a signed-but-unsettled order can be re-sent byte-for-byte.
export const ixToJson = (ix) => ({
  data: hex(ix.data), keys: ix.keys.map((k) => ({ p: k.pubkey.toBase58(), s: k.isSigner, w: k.isWritable })),
});
export const ixFromJson = (j) => new TransactionInstruction({
  programId: PROGRAM_ID, data: fromHex(j.data),
  keys: j.keys.map((k) => ({ pubkey: new PublicKey(k.p), isSigner: k.s, isWritable: k.w })),
});
const KEY_TO_IDX = new Map(MARKETS.map((m) => [m.key.toBase58(), m.i]));
/** Market indices an order ix touches (to refresh their prices before resending it). */
export const ixMarkets = (ix) => ix.keys.map((k) => KEY_TO_IDX.get(k.pubkey.toBase58())).filter((i) => i != null);

/** Build a v0 transaction; market accounts resolve through the lookup table when one is configured. */
export async function buildTx(conn, payer, ixs, alt) {
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash();
  const msg = new TransactionMessage({ payerKey: payer, recentBlockhash: blockhash, instructions: ixs }).compileToV0Message(alt ? [alt] : []);
  return { tx: new VersionedTransaction(msg), blockhash, lastValidBlockHeight };
}
let altCache = null;
export async function lookupTable(conn) {
  if (!CONFIG.lookupTable) return null;
  if (!altCache) altCache = (await conn.getAddressLookupTable(new PublicKey(CONFIG.lookupTable))).value;
  return altCache;
}

/**
 * Two transactions for any priced action: (1) post fresh signed Pyth prices for `idxs`,
 * (2) the action itself. Returns unsigned VersionedTransactions sharing one blockhash.
 */
export async function pricedTxs(conn, payer, idxs, actionIxs, opts = {}) {
  const { solana, quotes } = await fetchPrices(idxs.map((i) => MARKETS[i].feed), { solana: true, ...opts });
  if (!solana) throw new Error("price service returned no signed update");
  const missing = idxs.filter((i) => !quotes.has(MARKETS[i].feed));
  if (missing.length) throw new Error(`no live Pyth price for ${missing.map((i) => MARKETS[i].sym).join(", ")}`);
  const alt = await lookupTable(conn);
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash();
  const mk = (ixs) => new VersionedTransaction(new TransactionMessage({ payerKey: payer, recentBlockhash: blockhash, instructions: ixs }).compileToV0Message(alt ? [alt] : []));
  return { post: mk([computeIx(200_000), ...ixPostPrices(solana, idxs, 1)]), action: mk(actionIxs), blockhash, lastValidBlockHeight, quotes };
}
