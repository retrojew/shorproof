// Create (or extend) the address lookup table that holds every oracle + static QDAY account.
// usage: node scripts/alt.mjs <keypair.json> [existingAltAddress]
import fs from "node:fs";
import { Connection, Keypair, PublicKey, AddressLookupTableProgram, SystemProgram, ComputeBudgetProgram } from "@solana/web3.js";
import { CONFIG } from "../web/config.js";
import * as Q from "../web/client.js";

const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(process.argv[2]))));
const c = new Connection(process.env.RPC || CONFIG.rpc, "confirmed");
const want = [Q.PROGRAM_ID, Q.POOL, SystemProgram.programId, ComputeBudgetProgram.programId, ...Q.ORACLE_SLOTS];
const send = async (ixs) => {
  const { tx } = await Q.buildTx(c, payer.publicKey, ixs); tx.sign([payer]);
  const sig = await c.sendTransaction(tx); await c.confirmTransaction(sig, "confirmed"); return sig;
};
let alt = process.argv[3] ? new PublicKey(process.argv[3]) : null;
if (!alt) {
  const slot = await c.getSlot("finalized");
  const [ix, addr] = AddressLookupTableProgram.createLookupTable({ authority: payer.publicKey, payer: payer.publicKey, recentSlot: slot });
  await send([ix]); alt = addr; console.log("created", alt.toBase58());
}
const have = new Set(((await c.getAddressLookupTable(alt)).value?.state.addresses || []).map((a) => a.toBase58()));
const add = [...new Set(want.map((a) => a.toBase58()))].filter((a) => !have.has(a)).map((a) => new PublicKey(a));
for (let i = 0; i < add.length; i += 20) {
  await send([AddressLookupTableProgram.extendLookupTable({ lookupTable: alt, authority: payer.publicKey, payer: payer.publicKey, addresses: add.slice(i, i + 20) })]);
}
console.log(`ALT ${alt.toBase58()}: +${add.length} addresses (total ${have.size + add.length})`);
