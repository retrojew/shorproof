// Configure a QDAY v2 deployment: init/migrate the pool, list every market in web/markets.js,
// and create/extend the address lookup table. Idempotent.
// usage: PYTH_SIGNER=<pubkey> node scripts/setup.mjs <admin.json> [existingAlt]
import { PublicKey, AddressLookupTableProgram, SystemProgram, ComputeBudgetProgram, SYSVAR_INSTRUCTIONS_PUBKEY, Ed25519Program } from "@solana/web3.js";
import * as Q from "../web/client.js";
import { keypair, conn as c, sendV0 } from "./lib.mjs";

const admin = keypair(process.argv[2]);
const SIGNER = process.env.PYTH_SIGNER || "9gKEEcFzSd1PDYBKWAKZi4Sq4ZCUaVX5oTr8kEjdwsfR"; // Pyth Pro signer (in Lazer storage)
const params = { feeBps: 10, maxLev: 20, maintBps: 250, liqBps: 50, maxStale: Number(process.env.STALE || 30), signer: SIGNER };

const info = await c.getAccountInfo(Q.POOL);
if (!info || info.data.length !== Q.POOL_LEN || process.env.REINIT) await sendV0(c, admin, [Q.ixInitPool(admin.publicKey, params)], "init/migrate pool");
let pool = Q.decodePool((await c.getAccountInfo(Q.POOL)).data);
console.log("pool", Q.POOL.toBase58(), { ...pool, admin: pool.admin.toBase58(), signer: pool.signer.toBase58() });

// markets, 4 per transaction
const infos = [];
for (let i = 0; i < Q.MARKETS.length; i += 100) infos.push(...(await c.getMultipleAccountsInfo(Q.MARKETS.slice(i, i + 100).map((m) => m.key))));
const want = (m) => ({ feed: m.feed, lev: m.lev, skew: m.skew, cls: m.cls, invert: m.invert, active: true, sym: m.sym.slice(0, 12) });
const todo = Q.MARKETS.filter((m, i) => {
  if (!infos[i]) return true;
  const d = Q.decodeMarket(infos[i].data), w = want(m);
  return d.feed !== w.feed || d.maxLev !== w.lev || d.skewBps !== w.skew || d.cls !== w.cls || d.invert !== w.invert || d.sym !== w.sym || !d.active;
});
console.log(`markets: ${Q.MARKETS.length} listed in markets.js, ${todo.length} to create/update`);
for (let k = 0; k < todo.length; k += 4) {
  const batch = todo.slice(k, k + 4);
  await sendV0(c, admin, batch.map((m) => Q.ixSetMarket(admin.publicKey, m.i, want(m))), `markets ${batch.map((m) => m.sym).join(" ")}`);
}

// lookup table: static accounts + every market PDA
const want2 = [Q.PROGRAM_ID, Q.POOL, SystemProgram.programId, ComputeBudgetProgram.programId, SYSVAR_INSTRUCTIONS_PUBKEY, Ed25519Program.programId, ...Q.MARKETS.map((m) => m.key)];
let alt = process.argv[3] ? new PublicKey(process.argv[3]) : null;
if (!alt) {
  const [ix, addr] = AddressLookupTableProgram.createLookupTable({ authority: admin.publicKey, payer: admin.publicKey, recentSlot: await c.getSlot("finalized") });
  await sendV0(c, admin, [ix], "create lookup table"); alt = addr;
}
const have = new Set(((await c.getAddressLookupTable(alt)).value?.state.addresses || []).map((a) => a.toBase58()));
const add = want2.filter((a) => !have.has(a.toBase58()));
for (let i = 0; i < add.length; i += 25)
  await sendV0(c, admin, [AddressLookupTableProgram.extendLookupTable({ lookupTable: alt, authority: admin.publicKey, payer: admin.publicKey, addresses: add.slice(i, i + 25) })], `extend ALT +${add.slice(i, i + 25).length}`);
console.log(`ALT ${alt.toBase58()} (${have.size + add.length} addresses)`);
