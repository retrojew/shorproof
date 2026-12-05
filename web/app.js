import { Connection, PublicKey, Transaction, SystemProgram, Keypair, LAMPORTS_PER_SOL } from "@solana/web3.js";
import { CONFIG } from "./config.js";
import * as Q from "./client.js";
import { digits, verifyCost } from "./wots.js";

const $ = (id) => document.getElementById(id);
const conn = new Connection(CONFIG.rpc, "confirmed");
const EXPL = (k, t = "tx") => `https://explorer.solana.com/${t}/${k}?cluster=${CONFIG.cluster}`;
const ERR = { 6000: "bad instruction data", 6001: "bad account", 6002: "bad oracle account", 6003: "oracle price is stale", 6004: "bad signature", 6005: "price moved past your limit", 6006: "not enough margin", 6007: "pool can't cover that payout", 6008: "open-interest cap reached for this market", 6009: "account is healthy", 6010: "unauthorized", 6011: "math overflow" };

const S = {
  m: 0, side: 1, wallet: null, walletPk: null, burner: null,
  seed: null, kr: null, acct: null, acctLamports: 0, rent: 0, pool: null, poolLamports: 0, poolRent: 0,
  prices: [0, 0, 0], oracles: [null, null, null], lastSig: null, busy: false,
};

// ---------- utils ----------
const fmtUsd = (v, d = 2) => (v < 0 ? "-$" : "$") + Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
const fmtPx = (v) => fmtUsd(v, v >= 1000 ? 2 : v >= 10 ? 3 : 4);
const fmtSol = (l) => (l / LAMPORTS_PER_SOL).toLocaleString("en-US", { maximumFractionDigits: 4 }) + " SOL";
const short = (s) => s.slice(0, 4) + "…" + s.slice(-4);
const signed = (v) => `<span class="${v >= 0 ? "pos" : "neg"}">${v >= 0 ? "+" : ""}${fmtUsd(v)}</span>`;
function toast(msg, err = false) {
  const t = $("toast"); t.textContent = msg; t.className = "toast" + (err ? " err" : "");
  clearTimeout(t._h); t._h = setTimeout(() => t.classList.add("hidden"), 5000);
}
function log(html) {
  const li = document.createElement("li");
  li.innerHTML = `<time>${new Date().toLocaleTimeString()}</time><span>${html}</span>`;
  $("log").prepend(li);
}
function ask(title, text, value = "", unit = "") {
  return new Promise((res) => {
    $("dlgTitle").textContent = title; $("dlgText").textContent = text;
    $("dlgInput").value = value; $("dlgUnit").textContent = unit;
    const d = $("dlg"); d.showModal();
    d.onclose = () => res(d.returnValue === "ok" ? $("dlgInput").value.trim() : null);
  });
}
const ls = { get: (k) => { try { return localStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch {} } };

// ---------- seed / keyring ----------
function loadSeed(hexSeed) {
  S.seed = Q.fromHex(hexSeed); S.kr = Q.keyring(S.seed); ls.set("qday.seed", hexSeed);
  S.acct = null; S.acctLamports = 0;
}
function initSeed() {
  let h = ls.get("qday.seed");
  if (!h || !/^[0-9a-f]{64}$/.test(h)) h = Q.hex(crypto.getRandomValues(new Uint8Array(32)));
  loadSeed(h);
}

// ---------- wallet (gas payer only) ----------
function provider() {
  return window.phantom?.solana || window.solflare || window.backpack?.solana || (window.solana?.connect ? window.solana : null);
}
async function connect() {
  const p = provider();
  if (p) {
    const r = await p.connect();
    S.wallet = p; S.walletPk = new PublicKey((r?.publicKey || p.publicKey).toString());
  } else {
    let b = ls.get("qday.burner");
    S.burner = b ? Keypair.fromSecretKey(Q.fromHex(b)) : Keypair.generate();
    ls.set("qday.burner", Q.hex(S.burner.secretKey));
    S.walletPk = S.burner.publicKey;
    const bal = await conn.getBalance(S.walletPk);
    if (bal < 0.05 * LAMPORTS_PER_SOL) {
      toast("No wallet extension found. Using a browser gas key; requesting a devnet airdrop…");
      try { await conn.confirmTransaction(await conn.requestAirdrop(S.walletPk, LAMPORTS_PER_SOL)); } catch { toast(`Airdrop rate-limited. Fund ${S.walletPk.toBase58()} at faucet.solana.com`, true); }
    }
  }
  $("connect").textContent = short(S.walletPk.toBase58());
  log(`Gas wallet <a href="${EXPL(S.walletPk.toBase58(), "address")}" target="_blank">${short(S.walletPk.toBase58())}</a> connected. It pays fees and can't move funds.`);
  render();
}
async function sendTx(ixs, label) {
  if (!S.walletPk) await connect();
  const tx = new Transaction().add(...ixs);
  tx.feePayer = S.walletPk;
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash();
  tx.recentBlockhash = blockhash;
  let raw;
  if (S.burner) { tx.sign(S.burner); raw = tx.serialize(); }
  else raw = (await S.wallet.signTransaction(tx)).serialize();
  const sig = await conn.sendRawTransaction(raw, { skipPreflight: false });
  log(`${label}: sent <a href="${EXPL(sig)}" target="_blank">${short(sig)}</a>`);
  const res = await conn.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
  if (res.value.err) throw new Error("Transaction failed: " + JSON.stringify(res.value.err));
  const t = await conn.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
  const logs = t?.meta?.logMessages || [];
  const rej = logs.find((l) => l.includes("op rejected"));
  return { sig, cu: t?.meta?.computeUnitsConsumed, rejected: rej ? (ERR[+(rej.match(/Custom\((\d+)\)/) || [])[1]] || rej) : null };
}
function parseErr(e) {
  const s = String(e?.message || e);
  const m = s.match(/custom program error: 0x([0-9a-f]+)/i) || s.match(/"Custom":(\d+)/);
  if (m) { const c = s.includes("0x") ? parseInt(m[1], 16) : +m[1]; return ERR[c] || s; }
  return s.length > 160 ? s.slice(0, 160) + "…" : s;
}

// ---------- signed ops ----------
const pendingKey = () => "qday.pending." + S.kr.address.toBase58();
function pending() { try { return JSON.parse(ls.get(pendingKey())); } catch { return null; } }

async function runSigned(op, args, label) {
  if (S.busy) return;
  if (!S.acct) return toast("Deposit SOL first to open your account.", true);
  const p = pending();
  if (p && p.nonce === S.acct.nonce) return toast("Key #" + p.nonce + " already signed an order. Resend that one first.", true);
  if (!S.walletPk) await connect();
  S.busy = true; render();
  try {
    const nonce = S.acct.nonce;
    const t0 = performance.now();
    const s = Q.signedIx(S.kr, nonce, op, args);
    const ms = Math.round(performance.now() - t0);
    S.lastSig = { msg: s.msg, sig: s.sig, nonce, label };
    drawSig();
    ls.set(pendingKey(), JSON.stringify({ nonce, label, ix: Q.ixToJson(s.ix) }));
    log(`Signed <b>${label}</b> with one-time key #${nonce} in ${ms} ms (${s.cost.toLocaleString()} hash steps to verify)`);
    await submitPending();
  } catch (e) { toast(parseErr(e), true); log(`<span class="neg">${parseErr(e)}</span>`); }
  finally { S.busy = false; await refresh(); }
}

async function submitPending() {
  const p = pending(); if (!p) return;
  const r = await sendTx([Q.computeIx(), Q.ixFromJson(p.ix)], p.label);
  ls.set(pendingKey(), null);
  if (r.rejected) { toast(`Order rejected: ${r.rejected}. Key #${p.nonce} rotated safely.`, true); log(`<span class="neg">${p.label} rejected: ${r.rejected}</span>. Key #${p.nonce} burned, now on #${p.nonce + 1}.`); }
  else { toast(`${p.label} filled. Key #${p.nonce} consumed (${r.cu?.toLocaleString()} CU).`); log(`<span class="pos">${p.label} confirmed</span> · ${r.cu?.toLocaleString()} CU · next key #${p.nonce + 1}`); }
}

// ---------- data ----------
async function refresh() {
  const keys = [Q.POOL, ...Q.ORACLE_KEYS, S.kr.address];
  const infos = await conn.getMultipleAccountsInfo(keys);
  if (infos[0]) { S.pool = Q.decodePool(infos[0].data); S.poolLamports = infos[0].lamports; }
  for (let m = 0; m < 3; m++) if (infos[1 + m]) { S.oracles[m] = Q.decodePyth(infos[1 + m].data); S.prices[m] = S.oracles[m].price; }
  if (infos[4]) { S.acct = Q.decodeAcct(infos[4].data); S.acctLamports = infos[4].lamports; } else { S.acct = null; S.acctLamports = 0; }
  if (!S.rent) [S.rent, S.poolRent] = await Promise.all([conn.getMinimumBalanceForRentExemption(Q.ACCT_LEN), conn.getMinimumBalanceForRentExemption(Q.POOL_LEN)]);
  const p = pending();
  if (p && S.acct && S.acct.nonce > p.nonce) ls.set(pendingKey(), null);
  render(); tickChart();
}

const collSol = () => Math.max(0, S.acctLamports - S.rent) / LAMPORTS_PER_SOL;
const positions = () => S.acct?.positions || [{ qty: 0, entry: 0 }, { qty: 0, entry: 0 }, { qty: 0, entry: 0 }];

// ---------- render ----------
function render() {
  const mk = Q.MARKETS;
  $("markets").innerHTML = mk.map((x, i) => {
    const o = S.oracles[i];
    return `<button class="mkt ${i === S.m ? "on" : ""}" data-m="${i}"><b>${x.sym}-PERP</b><span class="mono">${o ? fmtPx(o.price) : "—"}</span><small>${o ? "oracle " + ago(o.publishTime) : ""}</small></button>`;
  }).join("");
  const o = S.oracles[S.m], px = S.prices[S.m];
  $("cSym").textContent = mk[S.m].sym + "-PERP";
  $("cPx").textContent = px ? fmtPx(px) : "—";
  $("cOracle").innerHTML = o ? `Pyth <a href="${EXPL(mk[S.m].oracle.toBase58(), "address")}" target="_blank" style="color:var(--muted)">${short(mk[S.m].oracle.toBase58())}</a> · ±${fmtPx(o.conf)} · ${ago(o.publishTime)}` : "";

  // account
  const pos = positions(), coll = collSol();
  const h = Q.health(coll, pos, S.prices);
  const maint = (S.pool?.maintBps || 250) / 1e4;
  $("aColl").textContent = S.acct ? `${coll.toFixed(4)} SOL (${fmtUsd(coll * S.prices[0])})` : "no account yet";
  $("aUpnl").innerHTML = signed(h.upnl);
  $("aEq").textContent = fmtUsd(h.equity);
  $("aNt").textContent = fmtUsd(h.notional);
  $("aRpnl").innerHTML = S.acct ? signed(S.acct.realizedUsd) : "—";
  $("aKey").textContent = S.acct ? `#${S.acct.nonce}` : "#0 (unused)";
  const ratio = h.notional ? h.equity / h.notional : Infinity;
  const hp = $("health");
  if (!h.notional) { hp.textContent = "no positions"; hp.className = "pill"; }
  else { const r = ratio / maint; hp.textContent = `margin ${(ratio * 100).toFixed(1)}%`; hp.className = "pill " + (r > 3 ? "ok" : r > 1.5 ? "mid" : "bad"); }

  // ticket
  const size = +$("size").value || 0;
  const qty = px ? size / px : 0;
  const newPos = pos.map((p) => ({ ...p }));
  if (qty) {
    const d = qty * S.side, p = newPos[S.m], n = p.qty + d;
    p.entry = (p.qty === 0 || Math.sign(p.qty) === Math.sign(d)) ? (Math.abs(p.qty) * p.entry + Math.abs(d) * px) / Math.abs(n) : (Math.abs(d) > Math.abs(p.qty) ? px : p.entry);
    p.qty = n;
  }
  const fee = size * (S.pool?.feeBps || 10) / 1e4;
  const h2 = Q.health(coll - fee / (S.prices[0] || 1), newPos, S.prices);
  $("tQty").textContent = qty ? `${qty.toFixed(qty < 1 ? 5 : 3)} ${mk[S.m].sym}` : "—";
  $("tPx").textContent = px ? fmtPx(px) : "—";
  $("tLimit").textContent = px ? fmtPx(px * (1 + 0.01 * S.side)) : "—";
  $("tFee").textContent = size ? fmtUsd(fee, 4) : "—";
  const lev = h2.equity > 0 ? h2.notional / h2.equity : Infinity;
  $("tLev").innerHTML = size ? `<span class="${lev > (S.pool?.maxLev || 20) ? "neg" : ""}">${isFinite(lev) ? lev.toFixed(2) + "×" : "∞"}</span>` : "—";
  const lp = size ? Q.liqPrice(coll - fee / (S.prices[0] || 1), newPos, S.prices, S.m, S.pool?.maintBps || 250) : null;
  $("tLiq").textContent = lp ? fmtPx(lp) : "—";
  const sb = $("submit");
  const p = pending();
  sb.disabled = S.busy || !size || !S.acct;
  sb.className = "btn wide " + (S.side > 0 ? "primary" : "primary");
  sb.style.background = S.side > 0 ? "var(--long)" : "var(--short)"; sb.style.borderColor = sb.style.background;
  sb.textContent = S.busy ? "Signing & settling…" : !S.acct ? "Deposit SOL to start" : `${S.side > 0 ? "Long" : "Short"} ${mk[S.m].sym} · sign with key #${S.acct.nonce}`;
  document.querySelectorAll("#side button").forEach((b) => b.classList.toggle("on", +b.dataset.side === S.side));

  // positions
  const rows = pos.map((p, i) => {
    if (!p.qty) return "";
    const mark = S.prices[i], pnl = p.qty * (mark - p.entry);
    const lq = Q.liqPrice(coll, pos, S.prices, i, S.pool?.maintBps || 250);
    return `<tr><td>${mk[i].sym}-PERP</td><td class="${p.qty > 0 ? "pos" : "neg"}">${p.qty > 0 ? "LONG" : "SHORT"}</td><td>${Math.abs(p.qty).toFixed(4)} <span class="muted">(${fmtUsd(Math.abs(p.qty) * mark, 0)})</span></td><td>${fmtPx(p.entry)}</td><td>${fmtPx(mark)}</td><td>${signed(pnl)}</td><td>${lq ? fmtPx(lq) : "—"}</td><td><button class="btn sm" data-close="${i}" ${S.busy ? "disabled" : ""}>Close</button></td></tr>`;
  }).join("");
  $("posTbl").querySelector("tbody").innerHTML = rows;
  $("posEmpty").classList.toggle("hidden", !!rows);

  // pool
  if (S.pool) {
    const poolSol = (S.poolLamports - S.poolRent) / LAMPORTS_PER_SOL;
    const oi = mk.map((x, i) => `${x.sym} ${fmtUsd((S.pool.long[i] / 1e6) * S.prices[i], 0)} / ${fmtUsd((S.pool.short[i] / 1e6) * S.prices[i], 0)}`);
    $("poolKv").innerHTML = `
      <dt>Liquidity</dt><dd class="mono">${poolSol.toFixed(3)} SOL (${fmtUsd(poolSol * S.prices[0], 0)})</dd>
      ${oi.map((s) => `<dt>OI long / short</dt><dd class="mono">${s}</dd>`).join("")}
      <dt>Volume</dt><dd class="mono">${fmtUsd(S.pool.volumeUsd, 0)}</dd>
      <dt>Trades</dt><dd class="mono">${S.pool.trades}</dd>
      <dt>Fees earned</dt><dd class="mono">${fmtSol(S.pool.feesLamports)}</dd>
      <dt>Max leverage · maint.</dt><dd class="mono">${S.pool.maxLev}× · ${S.pool.maintBps / 100}%</dd>`;
  } else $("poolKv").innerHTML = `<dt>Pool</dt><dd class="mono">not initialised</dd>`;

  // pending banner
  const pb = $("pendingBanner");
  if (p && S.acct && p.nonce === S.acct.nonce && !S.busy) {
    pb.innerHTML = `<span>⚠ Key #${p.nonce} signed <b>${p.label}</b>, but it hasn't settled. For safety, that key can only send that exact order.</span><button class="btn sm" id="resend">Resend signed order</button>`;
    pb.classList.remove("hidden");
    $("resend").onclick = async () => { S.busy = true; render(); try { await submitPending(); } catch (e) { toast(parseErr(e), true); } S.busy = false; refresh(); };
  } else pb.classList.add("hidden");

  // vault
  $("vAddr").innerHTML = `<a style="color:var(--ice)" href="${EXPL(S.kr.address.toBase58(), "address")}" target="_blank">${S.kr.address.toBase58()}</a>`;
  $("vId").textContent = Q.hex(S.kr.root0);
  $("vNonce").textContent = S.acct ? `#${S.acct.nonce} (${S.acct.nonce} used)` : "#0 (account not opened)";
  $("vRoot").textContent = S.acct ? Q.hex(S.acct.root) : Q.hex(S.kr.root0);
  $("depositBtn").textContent = S.acct ? "Deposit SOL" : "Open account + deposit";
  $("withdrawBtn").disabled = !S.acct || S.busy;
}
const ago = (t) => { const s = Math.max(0, Date.now() / 1000 - t); return s < 90 ? `${Math.round(s)}s ago` : s < 5400 ? `${Math.round(s / 60)}m ago` : `${(s / 3600).toFixed(1)}h ago`; };

// ---------- signature visualizer ----------
function drawSig() {
  const c = $("sigViz"), g = c.getContext("2d"), W = c.width, H = c.height;
  g.clearRect(0, 0, W, H);
  if (!S.lastSig) return;
  const d = digits(S.lastSig.msg), bw = W / 30;
  for (let i = 0; i < 30; i++) {
    const h = ((d[i] + 1) / 256) * (H - 24);
    g.fillStyle = i >= 28 ? "#ffc35c" : "#1f3a48"; g.fillRect(i * bw + 3, H - 16 - (H - 24), bw - 6, H - 24);
    g.fillStyle = i >= 28 ? "#ffc35c" : "#87e3ff"; g.fillRect(i * bw + 3, H - 16 - h, bw - 6, h);
    g.fillStyle = "#5b6778"; g.font = "10px JetBrains Mono"; g.textAlign = "center"; g.fillText(d[i], i * bw + bw / 2, H - 4);
  }
  $("sigMeta").textContent = `Key #${S.lastSig.nonce} · ${S.lastSig.label} · digest ${Q.hex(S.lastSig.msg).slice(0, 24)}… · ${verifyCost(S.lastSig.msg).toLocaleString()} keccak steps for the program · sig ${Q.hex(S.lastSig.sig).slice(0, 32)}…`;
}

// ---------- chart ----------
let chart, series, lastBar = null, chartM = -1;
async function loadChart() {
  if (!window.LightweightCharts) return;
  if (!chart) {
    chart = LightweightCharts.createChart($("chart"), {
      layout: { background: { color: "transparent" }, textColor: "#8b98a9", fontFamily: "JetBrains Mono" },
      grid: { vertLines: { color: "#141b24" }, horzLines: { color: "#141b24" } },
      rightPriceScale: { borderColor: "#1c2430" }, timeScale: { borderColor: "#1c2430", timeVisible: true },
      crosshair: { mode: 0 }, autoSize: true,
    });
    series = chart.addCandlestickSeries({ upColor: "#2fd38a", downColor: "#ff5c6c", borderVisible: false, wickUpColor: "#2fd38a", wickDownColor: "#ff5c6c" });
  }
  chartM = S.m; lastBar = null;
  const to = Math.floor(Date.now() / 1000), from = to - 3 * 86400;
  const sym = Q.MARKETS[S.m].sym;
  let bars = [];
  try {
    {
      const c = await (await fetch(`https://api.exchange.coinbase.com/products/${sym}-USD/candles?granularity=900`)).json();
      bars = c.map((k) => ({ time: k[0], low: k[1], high: k[2], open: k[3], close: k[4] })).sort((a, b) => a.time - b.time);
    }
    if (chartM !== S.m) return;
    series.setData(bars); lastBar = bars.at(-1) || null; chart.timeScale().fitContent();
  } catch { series.setData([]); }
  tickChart();
}
function tickChart() {
  if (!series || chartM !== S.m) return;
  const px = S.prices[S.m]; if (!px) return;
  const t = Math.floor(Date.now() / 1000 / 900) * 900;
  if (lastBar && lastBar.time === t) lastBar = { ...lastBar, high: Math.max(lastBar.high, px), low: Math.min(lastBar.low, px), close: px };
  else if (!lastBar || t > lastBar.time) lastBar = { time: t, open: lastBar?.close ?? px, high: px, low: px, close: px };
  else return;
  series.update(lastBar);
}

// ---------- risk scanner ----------
async function scan() {
  $("riskTbl").querySelector("tbody").innerHTML = `<tr><td colspan="7" class="muted">Scanning…</td></tr>`;
  const accs = await conn.getProgramAccounts(Q.PROGRAM_ID, { filters: [{ dataSize: Q.ACCT_LEN }] });
  const maint = (S.pool?.maintBps || 250) / 1e4;
  const rows = accs.map(({ pubkey, account }) => {
    const a = Q.decodeAcct(account.data); const c = Math.max(0, account.lamports - S.rent) / 1e9;
    const h = Q.health(c, a.positions, S.prices);
    return { pubkey, a, c, h, ratio: h.notional ? h.equity / h.notional : Infinity };
  }).sort((x, y) => x.ratio - y.ratio);
  $("riskTbl").querySelector("tbody").innerHTML = rows.map((r) => {
    const liq = r.h.notional && r.ratio < maint;
    const mine = r.pubkey.equals(S.kr.address);
    return `<tr><td><a style="color:var(--ice)" href="${EXPL(r.pubkey.toBase58(), "address")}" target="_blank">${short(r.pubkey.toBase58())}</a>${mine ? ' <span class="pill">you</span>' : ""}</td><td>#${r.a.nonce}</td><td>${r.c.toFixed(4)} SOL</td><td>${fmtUsd(r.h.notional, 0)}</td><td>${fmtUsd(r.h.equity)}</td><td class="${liq ? "neg" : r.h.notional ? "pos" : "muted"}">${isFinite(r.ratio) ? (r.ratio * 100).toFixed(2) + "%" : "—"}</td><td>${liq ? `<button class="btn sm" data-liq="${r.pubkey.toBase58()}">Liquidate</button>` : ""}</td></tr>`;
  }).join("") || `<tr><td colspan="7" class="muted">No accounts yet.</td></tr>`;
}

// ---------- events ----------
document.querySelector(".tabs").onclick = (e) => {
  const v = e.target.dataset?.view; if (!v) return;
  document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("on", t.dataset.view === v));
  document.querySelectorAll(".view").forEach((s) => s.classList.toggle("on", s.id === "view-" + v));
  if (v === "risk") scan(); if (v === "vault") drawSig();
};
$("markets").onclick = (e) => { const b = e.target.closest("[data-m]"); if (!b) return; S.m = +b.dataset.m; render(); loadChart(); };
$("side").onclick = (e) => { const b = e.target.closest("[data-side]"); if (!b) return; S.side = +b.dataset.side; render(); };
$("size").oninput = render;
$("levs").onclick = (e) => {
  const l = +e.target.dataset.l; if (!l) return;
  const h = Q.health(collSol(), positions(), S.prices);
  $("size").value = Math.max(0, Math.floor(h.equity * l * 0.995 - h.notional * (l > 1 ? 0 : 0)));
  render();
};
$("connect").onclick = () => connect().catch((e) => toast(parseErr(e), true));
$("submit").onclick = () => {
  const px = S.prices[S.m], size = +$("size").value;
  if (!px || !size) return;
  const qty = (size / px) * S.side;
  runSigned(3, { market: S.m, qty, limitPx: px * (1 + 0.01 * S.side) }, `${S.side > 0 ? "Long" : "Short"} ${Math.abs(qty).toFixed(4)} ${Q.MARKETS[S.m].sym}`);
};
$("posTbl").onclick = (e) => {
  const i = e.target.dataset?.close; if (i == null) return;
  const p = positions()[+i], px = S.prices[+i];
  runSigned(3, { market: +i, qty: -p.qty, limitPx: px * (1 + 0.01 * Math.sign(-p.qty)) }, `Close ${Q.MARKETS[+i].sym}`);
};
$("depositBtn").onclick = async () => {
  const v = await ask(S.acct ? "Deposit SOL" : "Open your quantum vault", S.acct ? "Send SOL collateral from your gas wallet to your PQ account." : "Creates your PQ margin account at PDA(\"acct\", root₀) and deposits collateral. Your wallet only pays; it never controls the account.", "0.5", "SOL");
  const amt = Math.round(+v * LAMPORTS_PER_SOL); if (!amt || amt < 0) return;
  S.busy = true; render();
  try {
    if (!S.walletPk) await connect();
    const ix = S.acct ? SystemProgram.transfer({ fromPubkey: S.walletPk, toPubkey: S.kr.address, lamports: amt }) : Q.ixOpen(S.walletPk, S.kr.root0, amt);
    await sendTx([ix], S.acct ? "Deposit" : "Open account");
    toast("Deposited " + v + " SOL");
  } catch (e) { toast(parseErr(e), true); }
  S.busy = false; refresh();
};
$("withdrawBtn").onclick = async () => {
  if (!S.walletPk) await connect();
  const max = collSol();
  const v = await ask("Withdraw SOL", `Signed with your next one-time key. Sends to ${short(S.walletPk.toBase58())}. Available: ${max.toFixed(4)} SOL, less whatever margin your open positions need.`, max.toFixed(4), "SOL");
  const amt = Math.floor(+v * LAMPORTS_PER_SOL); if (!amt) return;
  runSigned(4, { lamports: amt, dest: S.walletPk }, `Withdraw ${(+v).toFixed(4)} SOL`);
};
$("revealSeed").onclick = () => { const b = $("seedBox"); b.textContent = Q.hex(S.seed); b.classList.toggle("hidden"); };
$("exportSeed").onclick = () => {
  const blob = new Blob([JSON.stringify({ qday: 1, seed: Q.hex(S.seed), account: S.kr.address.toBase58(), program: CONFIG.programId, cluster: CONFIG.cluster }, null, 2)], { type: "application/json" });
  const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = `qday-vault-${short(S.kr.address.toBase58())}.json`; a.click();
};
$("importSeed").onclick = async () => {
  const v = await ask("Import seed", "Paste a 64-character hex seed. This replaces the vault in this browser, so back up the current one first.", "");
  if (!v) return; if (!/^[0-9a-fA-F]{64}$/.test(v)) return toast("Seed must be 64 hex characters", true);
  loadSeed(v.toLowerCase()); refresh(); toast("Vault imported");
};
$("newSeed").onclick = async () => {
  if (S.acct && S.acctLamports > S.rent) {
    const v = await ask("Replace this vault?", "This vault still holds funds. Download its backup first, or the funds are gone for good. Type REPLACE to continue.", "");
    if (v !== "REPLACE") return;
  }
  loadSeed(Q.hex(crypto.getRandomValues(new Uint8Array(32)))); refresh(); toast("New vault created");
};
$("scan").onclick = scan;
$("riskTbl").onclick = async (e) => {
  const k = e.target.dataset?.liq; if (!k) return;
  try { if (!S.walletPk) await connect(); await sendTx([Q.ixLiquidate(S.walletPk, new PublicKey(k))], "Liquidate"); toast("Liquidated. Bonus sent to your wallet."); }
  catch (err) { toast(parseErr(err), true); }
  scan(); refresh();
};

$("progLinks").innerHTML = `Program <a href="${EXPL(CONFIG.programId, "address")}" target="_blank">${CONFIG.programId}</a> · Pool <a href="${EXPL(Q.POOL.toBase58(), "address")}" target="_blank">${short(Q.POOL.toBase58())}</a>`;

// ---------- boot ----------
initSeed();
render();
refresh().then(loadChart).catch((e) => toast("RPC error: " + parseErr(e), true));
setInterval(() => refresh().catch(() => {}), 6000);
const p0 = provider();
if (p0?.isConnected && p0.publicKey) connect().catch(() => {});
