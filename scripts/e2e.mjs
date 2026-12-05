// End-to-end test against a configured deployment (run setup.mjs first).
// usage: PYTH_PRO_KEY=... node scripts/e2e.mjs <payer.json> [poolFundSol]
import crypto from "node:crypto";
import { PublicKey, SystemProgram, LAMPORTS_PER_SOL } from "@solana/web3.js";
import * as Q from "../web/client.js";
import { rootFromSig } from "../web/wots.js";
import { keypair, conn as c, sendV0, priced } from "./lib.mjs";

const payer = keypair(process.argv[2]);
const fund = Number(process.argv[3] || 0);
const ALT = process.env.ALT ? (await c.getAddressLookupTable(new PublicKey(process.env.ALT))).value : await Q.lookupTable(c);
if (fund) await sendV0(c, payer, [SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: Q.POOL, lamports: Math.round(fund * LAMPORTS_PER_SOL) })], `fund pool ${fund} SOL`);

const kr = Q.keyring(crypto.randomBytes(32));
console.log("PQ account", kr.address.toBase58());
await sendV0(c, payer, [Q.ixOpen(payer.publicKey, kr.root0, 0.1 * LAMPORTS_PER_SOL)], "open account (0.1 SOL)");
const acct = async () => Q.decodeAcct((await c.getAccountInfo(kr.address)).data);
const nonce = async () => (await acct()).nonce;
const mkt = (sym) => Q.MARKETS.find((m) => m.sym === sym).i;
{ const s = Q.signedIx(kr, 0, 6); if (Q.hex(rootFromSig(s.msg, s.sig)) !== Q.hex(kr.root(0))) throw new Error("local wots mismatch"); }

async function trade(sym, usd, label, limitMul) {
  const m = mkt(sym);
  const a = await acct();
  const idxs = Q.neededMarkets(a.positions, m);
  const { quotes } = await Q.fetchPrices([Q.MARKETS[m].feed]);
  const px = Q.basePrice(Q.MARKETS[m], quotes.get(Q.MARKETS[m].feed).quote);
  const held = a.positions.find((p) => p.m === m);
  const qty = usd === "close" ? -held.qty : usd / px;
  const lim = limitMul ? px * limitMul : px * (1 + 0.01 * Math.sign(qty));
  const s = Q.signedIx(kr, a.nonce, 3, { market: m, qty, limitPx: lim, markets: idxs });
  return priced(c, payer, idxs, [Q.computeIx(), s.ix], `${label} (base px ${px.toPrecision(6)})`);
}

await trade("SOL", 50, "long $50 SOL");
console.log("  positions", (await acct()).positions);
// forged: signed with the wrong key index
try {
  const a = await acct();
  const s = Q.signedIx(kr, a.nonce + 3, 3, { market: 0, qty: 0.1, limitPx: 0, markets: [0] });
  await priced(c, payer, [0], [Q.computeIx(), s.ix], "FORGED (should fail)");
  throw new Error("forgery accepted!");
} catch (e) { if (String(e).includes("forgery accepted")) throw e; console.log("✓ forged signature rejected"); }
const n0 = await nonce();
await trade("SOL", 10, "long w/ impossible limit (rejected, key rotates)", 0.5);
if ((await nonce()) !== n0 + 1) throw new Error("key did not rotate");
await trade("BTC", 40, "long $40 BTC (2nd position)");
await trade("USD/JPY", 60, "long $60 JPY base (= short USD/JPY, inverted pair)");
await trade("XAU", 30, "long $30 gold");
console.log("  positions", (await acct()).positions.map((p) => `${Q.MARKETS[p.m].sym} ${p.qty} @ ${p.entry}`));
for (const p of (await acct()).positions) await trade(Q.MARKETS[p.m].sym, "close", `close ${Q.MARKETS[p.m].sym}`);
const a = await acct();
if (a.positions.length) throw new Error("positions left open");
const info = await c.getAccountInfo(kr.address);
const rent = await c.getMinimumBalanceForRentExemption(Q.ACCT_LEN);
const s = Q.signedIx(kr, a.nonce, 4, { lamports: info.lamports - rent, dest: payer.publicKey, markets: [] });
await sendV0(c, payer, [Q.computeIx(), s.ix], `withdraw ${(info.lamports - rent) / 1e9} SOL`, ALT);
console.log("final", { nonce: (await acct()).nonce, realizedUsd: (await acct()).realizedUsd, lamports: await c.getBalance(kr.address) });
