// Find Pyth sponsored price-feed accounts (push oracle, shard 0) that exist and update on devnet.
import { Connection, PublicKey } from "@solana/web3.js";
import { decodePyth } from "../web/client.js";
const PUSH = new PublicKey("pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT");
const want = process.argv.slice(2);
const c = new Connection("https://api.devnet.solana.com");
const feeds = await (await fetch("https://hermes.pyth.network/v2/price_feeds?asset_type=crypto")).json();
const rows = [];
for (const sym of want) {
  const f = feeds.find((x) => x.attributes.symbol === `Crypto.${sym}/USD`);
  if (!f) { rows.push([sym, "no hermes feed"]); continue; }
  const id = Buffer.from(f.id, "hex");
  const shard = Buffer.alloc(2);
  const [pda] = PublicKey.findProgramAddressSync([shard, id], PUSH);
  rows.push({ sym, id: f.id, pda: pda.toBase58() });
}
const infos = await c.getMultipleAccountsInfo(rows.filter((r) => r.pda).map((r) => new PublicKey(r.pda)));
let k = 0;
for (const r of rows) {
  if (!r.pda) { console.log(r.join(" ")); continue; }
  const a = infos[k++];
  if (!a) { console.log(r.sym.padEnd(6), "MISSING on devnet"); continue; }
  const p = decodePyth(a.data);
  console.log(r.sym.padEnd(6), r.pda, p.price.toPrecision(6), Math.round(Date.now() / 1000 - p.publishTime) + "s", r.id);
}
