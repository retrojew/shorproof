// QDAY protocol client — instruction builders and account decoders (browser + node).
import {
  PublicKey, TransactionInstruction, SystemProgram, ComputeBudgetProgram, TransactionMessage, VersionedTransaction,
} from "@solana/web3.js";
import { secretKey, publicRoot, sign, messageDigest, verifyCost, concat } from "./wots.js";
import { CONFIG } from "./config.js";

export const PROGRAM_ID = new PublicKey(CONFIG.programId);
export const [POOL] = PublicKey.findProgramAddressSync([new TextEncoder().encode("pool")], PROGRAM_ID);
export const MARKETS = CONFIG.markets.map((m) => ({ ...m, oracle: new PublicKey(m.oracle) }));
export const ORACLE_KEYS = MARKETS.map((m) => m.oracle);
export const NM = 12; // market slots on-chain
export const POOL_LEN = 46 + 32 * NM + 8 * NM * 2 + 24, ACCT_LEN = 74 + 16 * NM + 8;
export const QTY = 1e6, PX = 1e12, USD = 1e6;
const SLOTS = [...Array(NM).keys()];
/** Pad the market list to NM oracle slots (unlisted slots point at the system program; never read). */
export const ORACLE_SLOTS = SLOTS.map((m) => ORACLE_KEYS[m] || SystemProgram.programId);
const pxToInt = (p) => BigInt(Math.round(p * PX)); // USD → 1e-12 units (float rounding only affects digits far below a tick)

const enc = new TextEncoder();
const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
export const fromHex = (h) => Uint8Array.from(h.match(/../g).map((x) => parseInt(x, 16)));
export { hex };

function le(n, bytes, signed = false) {
  const b = new Uint8Array(bytes); const v = new DataView(b.buffer);
  if (bytes === 2) v.setUint16(0, Number(n), true);
  else if (bytes === 4) v.setUint32(0, Number(n), true);
  else signed ? v.setBigInt64(0, BigInt(n), true) : v.setBigUint64(0, BigInt(n), true);
  return b;
}

export function acctAddress(root0) {
  return PublicKey.findProgramAddressSync([enc.encode("acct2"), root0], PROGRAM_ID)[0];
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
  const feeds = SLOTS.map((m) => hex(d.subarray(46 + 32 * m, 78 + 32 * m)));
  const L = 46 + 32 * NM, S = L + 8 * NM, F = S + 8 * NM;
  return {
    admin: new PublicKey(d.subarray(2, 34)),
    feeBps: v.getUint16(34, true), maxLev: v.getUint16(36, true), maintBps: v.getUint16(38, true),
    liqBps: v.getUint16(40, true), maxStale: v.getUint32(42, true), feeds,
    long: SLOTS.map((m) => u64(L + 8 * m)), short: SLOTS.map((m) => u64(S + 8 * m)),
    feesLamports: u64(F), trades: u64(F + 8), volumeUsd: u64(F + 16) / USD,
  };
}

export function decodeAcct(d) {
  const v = new DataView(d.buffer, d.byteOffset, d.byteLength);
  return {
    id: d.slice(2, 34), root: d.slice(34, 66), nonce: Number(v.getBigUint64(66, true)),
    positions: SLOTS.map((m) => ({
      qty: Number(v.getBigInt64(74 + 16 * m, true)) / QTY,
      entry: Number(v.getBigInt64(82 + 16 * m, true)) / PX,
    })),
    realizedUsd: Number(v.getBigInt64(74 + 16 * NM, true)) / USD,
  };
}

/** Pyth PriceUpdateV2 → { price, conf, publishTime, feed } */
export function decodePyth(d) {
  const v = new DataView(d.buffer, d.byteOffset, d.byteLength);
  const o = d[40] === 1 ? 41 : 42;
  const expo = v.getInt32(o + 48, true);
  return {
    feed: hex(d.subarray(o, o + 32)),
    price: Number(v.getBigInt64(o + 32, true)) * 10 ** expo,
    conf: Number(v.getBigUint64(o + 40, true)) * 10 ** expo,
    publishTime: Number(v.getBigInt64(o + 52, true)),
  };
}

// ---------- risk math (mirrors program) ----------
export function health(collSol, positions, prices) {
  let eq = collSol * prices[0], nt = 0, upnl = 0;
  positions.forEach((p, m) => {
    const pnl = p.qty * (prices[m] - p.entry);
    upnl += pnl; eq += pnl; nt += Math.abs(p.qty) * prices[m];
  });
  return { equity: eq, notional: nt, upnl };
}

/** Price of market m at which this account hits maintenance (others held constant). */
export function liqPrice(collSol, positions, prices, m, maintBps) {
  const p = positions[m]; if (!p.qty) return null;
  // f(x) = eq(x) - maint*nt(x); linear in x on each side; solve with bisection.
  const f = (x) => {
    const px = prices.slice(); px[m] = x;
    const h = health(collSol, positions, px);
    return h.equity - (h.notional * maintBps) / 1e4;
  };
  let lo = p.qty > 0 ? 0 : prices[m], hi = p.qty > 0 ? prices[m] : prices[m] * 20;
  if (f(lo) > 0 && f(hi) > 0) return p.qty > 0 ? 0 : null;
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2;
    if ((f(mid) > 0) === (p.qty > 0)) hi = mid; else lo = mid;
  }
  return (lo + hi) / 2;
}

// ---------- instructions ----------
export function ixInitPool(admin, { feeBps, maxLev, maintBps, liqBps, maxStale, feeds }) {
  const all = SLOTS.map((m) => (feeds[m] ? fromHex(feeds[m]) : new Uint8Array(32)));
  const data = concat(Uint8Array.of(0), le(feeBps, 2), le(maxLev, 2), le(maintBps, 2), le(liqBps, 2), le(maxStale, 4), ...all);
  return new TransactionInstruction({
    programId: PROGRAM_ID, data,
    keys: [
      { pubkey: admin, isSigner: true, isWritable: true },
      { pubkey: POOL, isSigner: false, isWritable: true },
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

const oracleMetas = (oracles = ORACLE_SLOTS) => oracles.map((pubkey) => ({ pubkey, isSigner: false, isWritable: false }));

/**
 * Build a WOTS-signed instruction for key #nonce, committing to key #nonce+1.
 * op 3 trade {market, qtyDelta (base units), limitPx (USD)}, op 4 withdraw {lamports, dest}, op 6 rotate.
 */
export function signedIx(kr, nonce, op, args = {}) {
  let payload = new Uint8Array();
  let extra = new Uint8Array();
  const keys = [{ pubkey: kr.address, isSigner: false, isWritable: true }];
  if (op === 3) {
    payload = concat(Uint8Array.of(args.market), le(Math.round(args.qty * QTY), 8, true), le(pxToInt(args.limitPx || 0), 8, true));
    keys.push({ pubkey: POOL, isSigner: false, isWritable: true }, ...oracleMetas(args.oracles));
  } else if (op === 4) {
    payload = le(args.lamports, 8);
    extra = args.dest.toBytes();
    keys.push({ pubkey: POOL, isSigner: false, isWritable: false }, ...oracleMetas(args.oracles), { pubkey: args.dest, isSigner: false, isWritable: true });
  }
  const body = concat(Uint8Array.of(op), payload, kr.root(nonce + 1));
  const msg = messageDigest(PROGRAM_ID.toBytes(), kr.address.toBytes(), nonce, body, extra);
  const sig = sign(secretKey(kr.seed, nonce), msg);
  return {
    ix: new TransactionInstruction({ programId: PROGRAM_ID, keys, data: concat(body, sig) }),
    cost: verifyCost(msg), msg, sig,
  };
}

export function ixLiquidate(liquidator, acct) {
  return new TransactionInstruction({
    programId: PROGRAM_ID, data: Uint8Array.of(5),
    keys: [
      { pubkey: liquidator, isSigner: false, isWritable: true },
      { pubkey: acct, isSigner: false, isWritable: true },
      { pubkey: POOL, isSigner: false, isWritable: true },
      ...oracleMetas(),
    ],
  });
}

export const computeIx = () => ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 });

// Serialize an ix to JSON so a signed-but-unsettled order can be re-sent byte-for-byte.
export const ixToJson = (ix) => ({
  data: hex(ix.data), keys: ix.keys.map((k) => ({ p: k.pubkey.toBase58(), s: k.isSigner, w: k.isWritable })),
});
export const ixFromJson = (j) => new TransactionInstruction({
  programId: PROGRAM_ID, data: fromHex(j.data),
  keys: j.keys.map((k) => ({ pubkey: new PublicKey(k.p), isSigner: k.s, isWritable: k.w })),
});

/** Build a v0 transaction; oracle accounts resolve through the lookup table when one is configured. */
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
