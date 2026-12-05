import { Connection, PublicKey } from "@solana/web3.js";
import { CONFIG } from "../web/config.js";
import { decodePyth } from "../web/client.js";
const c = new Connection(CONFIG.rpc);
for (const m of CONFIG.markets) {
  const a = await c.getAccountInfo(new PublicKey(m.oracle));
  const p = decodePyth(a.data);
  console.log(m.sym, p.feed === m.feed ? "feed OK" : "FEED MISMATCH " + p.feed, p.price.toFixed(2), Math.round(Date.now()/1000 - p.publishTime) + "s old");
}
