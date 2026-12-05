// Keeper: push fresh Hermes prices into the 12 sponsored Pyth feed accounts QDAY reads on devnet.
// usage: node scripts/keeper.mjs <keypair.json | env KEEPER_KEY=[..json..]> [--loop seconds]
import fs from "node:fs";
import { Connection, Keypair, VersionedTransaction } from "@solana/web3.js";
import { HermesClient } from "@pythnetwork/hermes-client";
import pythRecv from "@pythnetwork/pyth-solana-receiver";
const { PythSolanaReceiver } = pythRecv;
import { CONFIG } from "../web/config.js";
import * as Q from "../web/client.js";

const raw = process.env.KEEPER_KEY || fs.readFileSync(process.argv[2], "utf8");
const kp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(raw)));
const conn = new Connection(process.env.RPC || CONFIG.rpc, "confirmed");
const sign = (tx) => { if (tx instanceof VersionedTransaction) tx.sign([kp]); else tx.partialSign(kp); return tx; };
const wallet = { publicKey: kp.publicKey, payer: kp, signTransaction: async (t) => sign(t), signAllTransactions: async (ts) => ts.map(sign) };
const receiver = new PythSolanaReceiver({ connection: conn, wallet });
// Hermes price updates need a free Pyth API key (HERMES_KEY), sent as a bearer token.
const hermes = new HermesClient(process.env.HERMES_URL || "https://pyth.dourolabs.app/hermes", process.env.HERMES_KEY ? { headers: { Authorization: `Bearer ${process.env.HERMES_KEY}` } } : {});
const MAX_AGE = Number(process.env.MAX_AGE || 60); // only refresh feeds older than this (s)

const skipped = new Set();
async function round() {
  const infos = await conn.getMultipleAccountsInfo(Q.ORACLE_KEYS);
  const now = Date.now() / 1000;
  const due = CONFIG.markets.filter((m, i) => !skipped.has(m.feed) && !infos[i] || now - Q.decodePyth(infos[i].data).publishTime > MAX_AGE);
  if (!due.length) return console.log(new Date().toISOString(), "all fresh");
  let upd;
  for (;;) { // drop feeds the API key isn't entitled to, keep the rest
    if (!due.length) return console.log(new Date().toISOString(), "no entitled feeds due");
    try { upd = await hermes.getLatestPriceUpdates(due.map((m) => "0x" + m.feed), { encoding: "base64" }); break; }
    catch (e) {
      const id = String(e.message).match(/Not entitled: feed ([0-9a-f]{64})/)?.[1];
      if (!id) throw e;
      const i = due.findIndex((m) => m.feed === id); if (i < 0) throw e;
      if (!skipped.has(id)) console.log("not entitled, skipping", due[i].sym); skipped.add(id); due.splice(i, 1);
    }
  }
  const b = receiver.newTransactionBuilder({ closeUpdateAccounts: true });
  await b.addUpdatePriceFeed(upd.binary.data, 0);
  const txs = await b.buildVersionedTransactions({ computeUnitPriceMicroLamports: 1000, tightComputeBudget: true });
  const sigs = await receiver.provider.sendAll(txs, { skipPreflight: true });
  console.log(new Date().toISOString(), `refreshed ${due.map((m) => m.sym).join(" ")} in ${sigs.length} tx`);
}

const i = process.argv.indexOf("--loop");
const every = i > 0 ? Number(process.argv[i + 1] || 30) : 0;
do {
  try { await round(); } catch (e) { console.error("round failed:", e.message || e); if (!every) process.exitCode = 1; }
  if (every) await new Promise((r) => setTimeout(r, every * 1000));
} while (every);
