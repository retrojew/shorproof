// Relay checks against devnet, run in-process (needs RELAYER_KEY and PYTH_PRO_KEY):
// a genuine WOTS rotate is relayed; a forged one, a garbage order behind a real price post,
// and a priority-fee tx are all refused before the relay pays anything.
// usage: node scripts/relaytest.mjs <funder.json>
import { PublicKey, ComputeBudgetProgram, TransactionInstruction } from "@solana/web3.js";
import * as Q from "../web/client.js";
import { keypair, conn, sendV0 } from "./lib.mjs";
import { GET, POST } from "../web/api/relay.js";

const funder = keypair(process.argv[2]);
const relayPk = new PublicKey((await (await GET()).json()).payer);
const relay = async (txs) => { const r = await POST(new Request("http://x/api/relay", { method: "POST", body: JSON.stringify({ txs: txs.map((t) => Buffer.from(t.serialize()).toString("base64")) }) })); return [r.status, await r.json()]; };
const bal = () => conn.getBalance(relayPk);
const alt = await Q.lookupTable(conn);

const kr = Q.keyring(crypto.getRandomValues(new Uint8Array(32)));
await sendV0(conn, funder, [Q.ixOpen(funder.publicKey, kr.root0, 1_000_000)], "open test vault");
let ok = true; const check = (name, cond, extra = "") => { console.log(`${cond ? "✓" : "✗"} ${name} ${extra}`); ok &&= cond; };

// 1. forged rotate (one signature byte flipped) → refused, relay pays nothing
let b0 = await bal();
const forged = Q.signedIx(kr, 0, 6); forged.ix.data[forged.ix.data.length - 5] ^= 1;
let [st, j] = await relay([(await Q.buildTx(conn, relayPk, [Q.computeIx(), forged.ix], alt)).tx]);
check("forged signature refused", st === 400 && /doesn't match/.test(j.error), j.error);
check("relay paid nothing", (await bal()) === b0);

// 2. real price post + garbage "order" (op byte 3, junk body) → refused before the post is sent
const junk = new TransactionInstruction({ programId: Q.PROGRAM_ID, keys: [{ pubkey: kr.address, isSigner: false, isWritable: true }], data: Uint8Array.of(3, ...new Uint8Array(50 + 720)) });
const p = await Q.pricedTxs(conn, relayPk, [0], [junk]);
[st, j] = await relay([p.post, p.action]);
check("garbage order behind a real price post refused", st === 400, j.error);
check("relay paid nothing", (await bal()) === b0);

// 3. priority fee → refused
const real = Q.signedIx(kr, 0, 6);
[st, j] = await relay([(await Q.buildTx(conn, relayPk, [ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1 }), Q.computeIx(), real.ix], alt)).tx]);
check("priority fee refused", st === 400 && /compute budget/.test(j.error), j.error);

// 4. genuine rotate → relayed
[st, j] = await relay([(await Q.buildTx(conn, relayPk, [Q.computeIx(), real.ix], alt)).tx]);
const acct = Q.decodeAcct((await conn.getAccountInfo(kr.address, "confirmed")).data);
check("genuine rotate relayed", st === 200 && acct.nonce === 1, JSON.stringify(j));
console.log(`relay spent ${(b0 - (await bal())) / 1e9} SOL`);
process.exit(ok ? 0 : 1);
