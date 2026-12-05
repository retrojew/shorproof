// Shared node helpers: keypair loading, v0 send, and in-process routing of /api/prices
// (so scripts use the same Pyth Pro proxy code the site runs; needs PYTH_PRO_KEY).
import fs from "node:fs";
import { Connection, Keypair } from "@solana/web3.js";
import handler from "../web/api/prices.js";
import { CONFIG } from "../web/config.js";
import * as Q from "../web/client.js";

const realFetch = globalThis.fetch;
globalThis.fetch = (url, opts) =>
  typeof url === "string" && url.includes("/api/prices") ? handler(new Request(url.startsWith("http") ? url : "http://local" + url)) : realFetch(url, opts);

export const keypair = (p) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(p))));
export const conn = new Connection(process.env.RPC || CONFIG.rpc, "confirmed");

export async function sendV0(c, payer, ixs, label, alt) {
  const { tx, blockhash, lastValidBlockHeight } = await Q.buildTx(c, payer.publicKey, ixs, alt);
  tx.sign([payer]);
  return confirm(c, tx, label, blockhash, lastValidBlockHeight);
}
export async function confirm(c, tx, label, blockhash, lastValidBlockHeight) {
  const sig = await c.sendTransaction(tx, { skipPreflight: true });
  const r = await c.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
  const t = await c.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
  const logs = (t?.meta?.logMessages || []).filter((l) => l.includes("qday") || l.includes("failed") || l.includes("rror"));
  if (r.value.err) { logs.forEach((l) => console.log("   ", l)); throw new Error(`${label} failed ${JSON.stringify(r.value.err)}`); }
  if (process.env.PACE) await new Promise((r) => setTimeout(r, +process.env.PACE));
  if (label) console.log(`✓ ${label}  CU=${t.meta.computeUnitsConsumed}  size=${tx.serialize().length}B  ${sig.slice(0, 12)}…`);
  logs.forEach((l) => console.log("   ", l));
  return t;
}
/** Post fresh prices for idxs, then run action ixs (two transactions). */
export async function priced(c, payer, idxs, ixs, label) {
  const p = await Q.pricedTxs(c, payer.publicKey, idxs, ixs);
  p.post.sign([payer]); p.action.sign([payer]);
  await confirm(c, p.post, `post prices ${idxs.map((i) => Q.MARKETS[i].sym).join(",")}`, p.blockhash, p.lastValidBlockHeight);
  return confirm(c, p.action, label, p.blockhash, p.lastValidBlockHeight);
}
