// Local-only: liquidation test using a second SOL oracle account with a crashed price.
import fs from "node:fs"; import crypto from "node:crypto";
import { Connection, PublicKey, Keypair, Transaction, LAMPORTS_PER_SOL, sendAndConfirmTransaction } from "@solana/web3.js";
import * as Q from "../web/client.js";
const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(process.argv[2]))));
const CRASH = new PublicKey(process.argv[3]);
const c = new Connection("http://127.0.0.1:8899", "confirmed");
const ALT = (await c.getAddressLookupTable(new PublicKey(process.env.ALT))).value;
const send = async (l, ...ix) => { const { tx } = await Q.buildTx(c, payer.publicKey, ix, ALT); tx.sign([payer]); const s = await c.sendTransaction(tx); const r = await c.confirmTransaction(s, "confirmed"); if (r.value.err) throw new Error(l + " failed"); const t = await c.getTransaction(s,{commitment:"confirmed",maxSupportedTransactionVersion:0}); console.log("✓", l, tx.serialize().length + "B"); t.meta.logMessages.filter(x=>x.includes("qday")).forEach(x=>console.log("   ",x)); };
const kr = Q.keyring(crypto.randomBytes(32));
await send("open 0.05", Q.ixOpen(payer.publicKey, kr.root0, 0.05 * LAMPORTS_PER_SOL));
let s = Q.signedIx(kr, 0, 3, { market: 0, qty: 0.9 });
await send("long 0.9 SOL (~18x)", Q.computeIx(), s.ix);
try { await send("liquidate at fair price (should fail)", Q.ixLiquidate(payer.publicKey, kr.address)); } catch { console.log("✓ healthy account not liquidatable"); }
const liq = Keypair.generate();
const ix = Q.ixLiquidate(liq.publicKey, kr.address); ix.keys[3].pubkey = CRASH; // SOL slot
await send("liquidate with crashed oracle", ix);
console.log("liquidator reward SOL", (await c.getBalance(liq.publicKey)) / 1e9);
console.log("acct", Q.decodeAcct((await c.getAccountInfo(kr.address)).data).positions[0], "lamports", await c.getBalance(kr.address));
