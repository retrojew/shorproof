// End-to-end devnet test: init pool, fund it, open a PQ account, trade, close, withdraw.
// usage: node scripts/e2e.mjs <keypair.json> [poolFundSol]
import fs from "node:fs";
import crypto from "node:crypto";
import { Connection, PublicKey, Keypair, Transaction, SystemProgram, LAMPORTS_PER_SOL, sendAndConfirmTransaction } from "@solana/web3.js";
import { CONFIG } from "../web/config.js";
import * as Q from "../web/client.js";
import { rootFromSig } from "../web/wots.js";

const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(process.argv[2]))));
const fund = Number(process.argv[3] || 0);
const c = new Connection(process.env.RPC || CONFIG.rpc, "confirmed");
const ALT = process.env.ALT ? (await c.getAddressLookupTable(new PublicKey(process.env.ALT))).value : await Q.lookupTable(c);
const send = async (label, ...ixs) => {
  const { tx, blockhash, lastValidBlockHeight } = await Q.buildTx(c, payer.publicKey, ixs, ALT); tx.sign([payer]);
  const sig = await c.sendTransaction(tx);
  const r = await c.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
  if (r.value.err) throw new Error(label + " failed " + JSON.stringify(r.value.err));
  const t = await c.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
  console.log(`✓ ${label}  CU=${t.meta.computeUnitsConsumed}  size=${tx.serialize().length}B  ${sig.slice(0, 16)}…`);
  t.meta.logMessages.filter((l) => l.includes("qday")).forEach((l) => console.log("   ", l));
  return t;
};

// 1. pool
const poolInfo = await c.getAccountInfo(Q.POOL);
if (!poolInfo || process.env.REINIT) {
  await send("init pool", Q.ixInitPool(payer.publicKey, {
    feeBps: 10, maxLev: 20, maintBps: 250, liqBps: 50, maxStale: Number(process.env.STALE || 86400),
    feeds: CONFIG.markets.map((m) => m.feed),
  }));
}
if (fund) await send(`fund pool ${fund} SOL`, SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: Q.POOL, lamports: Math.round(fund * LAMPORTS_PER_SOL) }));
const pool = Q.decodePool((await c.getAccountInfo(Q.POOL)).data);
console.log("pool", Q.POOL.toBase58(), pool);

// 2. PQ account from a fresh random seed
const seed = crypto.randomBytes(32);
const kr = Q.keyring(seed);
console.log("PQ account", kr.address.toBase58());
await send("open account (0.05 SOL)", Q.ixOpen(payer.publicKey, kr.root0, 0.05 * LAMPORTS_PER_SOL));

const nonce = async () => Q.decodeAcct((await c.getAccountInfo(kr.address)).data).nonce;

// sanity: JS verifier agrees with itself
{ const s = Q.signedIx(kr, 0, 6); if (Q.hex(rootFromSig(s.msg, s.sig)) !== Q.hex(kr.root(0))) throw new Error("local wots mismatch"); }

// 3. long 0.5 SOL-PERP
let s = Q.signedIx(kr, await nonce(), 3, { market: 0, qty: 0.5 });
console.log("  verify cost", s.cost, "hash steps");
await send("long 0.5 SOL", Q.computeIx(), s.ix);
console.log("  acct", Q.decodeAcct((await c.getAccountInfo(kr.address)).data).positions[0]);

// 4. forged signature must fail (wrong key index)
try {
  const bad = Q.signedIx(kr, (await nonce()) + 5, 3, { market: 0, qty: 0.1 });
  await send("FORGED (should fail)", Q.computeIx(), bad.ix);
  throw new Error("forgery accepted!");
} catch (e) { if (String(e).includes("forgery accepted")) throw e; console.log("✓ forged signature rejected"); }

// 5. slippage-rejected order still rotates the key
const n0 = await nonce();
s = Q.signedIx(kr, n0, 3, { market: 0, qty: 0.1, limitPx: 1 });
await send("long w/ impossible limit (op rejected, key rotates)", Q.computeIx(), s.ix);
if ((await nonce()) !== n0 + 1) throw new Error("key did not rotate");

// 6. close
s = Q.signedIx(kr, await nonce(), 3, { market: 0, qty: -0.5 });
await send("close 0.5 SOL", Q.computeIx(), s.ix);

// 6b. a small-price market (BONK, slot 5) exercises the 1e-12 price scale
{
  const bonk = Q.MARKETS.findIndex((m) => m.sym === "BONK");
  const px = Q.decodePyth((await c.getAccountInfo(Q.ORACLE_KEYS[bonk])).data).price;
  const q = Math.round(5 / px);
  s = Q.signedIx(kr, await nonce(), 3, { market: bonk, qty: q, limitPx: px * 1.01 });
  await send(`long ${q} BONK @ ${px}`, Q.computeIx(), s.ix);
  console.log("  bonk pos", Q.decodeAcct((await c.getAccountInfo(kr.address)).data).positions[bonk]);
  s = Q.signedIx(kr, await nonce(), 3, { market: bonk, qty: -q, limitPx: px * 0.99 });
  await send("close BONK", Q.computeIx(), s.ix);
}

// 7. withdraw everything free
const info = await c.getAccountInfo(kr.address);
const rent = await c.getMinimumBalanceForRentExemption(Q.ACCT_LEN);
s = Q.signedIx(kr, await nonce(), 4, { lamports: info.lamports - rent, dest: payer.publicKey });
await send(`withdraw ${(info.lamports - rent) / 1e9} SOL`, Q.computeIx(), s.ix);
console.log("final acct", Q.decodeAcct((await c.getAccountInfo(kr.address)).data));
