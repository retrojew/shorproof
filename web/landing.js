import { Connection } from "@solana/web3.js";
import { keccak_256 } from "@noble/hashes/sha3";
import { CONFIG } from "./config.js";
import * as Q from "./client.js";
import { digits, sign, secretKey, verifyCost, MSG_DIGITS } from "./wots.js";
import { splitWords, reveal, tween, motes } from "./fx.js";

const $ = (id) => document.getElementById(id);
splitWords(); reveal();
motes($("motes"));
$("progLink").href = `https://explorer.solana.com/address/${CONFIG.programId}?cluster=${CONFIG.cluster}`;

// nav state + scroll parallax
const nav = document.querySelector(".nav"), hero = $("heroImg"), ring = $("ringImg");
const mech = document.querySelector(".mech-media img"), fin = document.querySelector(".final-media img");
const par = (el, k) => { if (!el) return; const r = el.parentElement.getBoundingClientRect(); const c = (r.top + r.height / 2 - innerHeight / 2) / innerHeight; el.style.transform = `translate3d(0, ${c * k}px, 0) scale(1.12)`; };
const onScroll = () => {
  nav.classList.toggle("scrolled", scrollY > 30);
  hero.parentElement.style.transform = `translate3d(0, ${scrollY * 0.25}px, 0)`;
  par(ring, -60); par(mech, -90); par(fin, -80);
};
addEventListener("scroll", onScroll, { passive: true }); onScroll();

// ---------- live chain stats ----------
const conn = new Connection(CONFIG.rpc, "confirmed");
const usd = (v, d = 0) => "$" + v.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
async function stats() {
  try {
    const live = Q.MARKETS.filter((m) => m.live !== false);
    const [infos, { quotes }] = await Promise.all([conn.getMultipleAccountsInfo([Q.POOL]), Q.fetchPrices(live.map((m) => m.feed)).catch(() => ({ quotes: new Map() }))]);
    const d = (v) => (v > 1000 ? 0 : v >= 1 ? 2 : Math.min(9, 2 - Math.floor(Math.log10(v))));
    const fmt = (m, v) => (m.cls === 1 ? v.toFixed(v > 20 ? 2 : 4) : usd(v, d(v)));
    const shown = live.filter((m) => quotes.get(m.feed));
    if (shown.length) {
      const items = shown.map((m) => `<span>${m.sym}<b>${fmt(m, quotes.get(m.feed).quote)}</b></span>`).join("");
      $("sTick").innerHTML = `<div class="trail">${items}${items}</div>`;
    }
    const sol = quotes.get(Q.MARKETS[0].feed)?.quote || 0;
    const px = [sol];
    if (infos[0]?.data.length === Q.POOL_LEN) {
      const p = Q.decodePool(infos[0].data);
      const rent = await conn.getMinimumBalanceForRentExemption(Q.POOL_LEN);
      tween($("sPool"), ((infos[0].lamports - rent) / 1e9) * px[0], (v) => usd(v));
      tween($("sVol"), p.volumeUsd, (v) => usd(v));
      tween($("sTrades"), p.trades, (v) => Math.round(v).toLocaleString());
    }
    const accs = await conn.getProgramAccounts(Q.PROGRAM_ID, { filters: [{ dataSize: Q.ACCT_LEN }], dataSlice: { offset: 66, length: 8 } });
    const burned = accs.reduce((a, x) => a + Number(new DataView(x.account.data.buffer, x.account.data.byteOffset, 8).getBigUint64(0, true)), 0);
    tween($("sKeys"), burned, (v) => Math.round(v).toLocaleString(), 1400);
  } catch { /* RPC hiccup; keep last values */ }
}
stats(); setInterval(stats, 15000);

// ---------- signature lab ----------
const th = $("threads");
th.innerHTML = Array.from({ length: 30 }, (_, i) => `<div class="thread${i >= MSG_DIGITS ? " ck" : ""}"><span class="rail"></span><span class="climb"></span><span class="rev"></span><span class="knot"></span><span class="top"></span><span class="lbl">${i + 1}</span></div>`).join("");
const nodes = [...th.children].map((t) => ({ climb: t.querySelector(".climb"), rev: t.querySelector(".rev"), knot: t.querySelector(".knot") }));
const seed = crypto.getRandomValues(new Uint8Array(32));
const sk = secretKey(seed, 0);
const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

function signMsg(text) {
  const t0 = performance.now();
  const msg = keccak_256(new TextEncoder().encode("QDAY/demo " + text)).subarray(0, MSG_DIGITS);
  const sig = sign(sk, msg);
  const ms = performance.now() - t0;
  const d = digits(msg);
  d.forEach((v, i) => {
    const h = ((v + 1) / 256) * 100;
    nodes[i].rev.style.height = h + "%";
    nodes[i].knot.style.bottom = h + "%";
    nodes[i].climb.style.height = "100%";
  });
  $("lDigest").textContent = hex(msg).slice(0, 20) + "…";
  tween($("lCost"), verifyCost(msg), (v) => Math.round(v).toLocaleString() + " hashes");
  $("lTime").textContent = ms.toFixed(1) + " ms";
  $("lSig").textContent = hex(sig);
}
let deb;
$("msg").addEventListener("input", (e) => { clearTimeout(deb); deb = setTimeout(() => signMsg(e.target.value), 60); });

// Idle demo: cycle through orders until the visitor types.
const demo = ["LONG 2.5 SOL-PERP @ ≤ 57.80 · key #0 → #1", "SHORT 0.04 BTC-PERP @ ≥ 43,610 · key #1 → #2", "CLOSE ETH-PERP · key #2 → #3", "WITHDRAW 1.2 SOL → 7xKp…3fQa · key #3 → #4"];
let di = 0, typed = false;
$("msg").addEventListener("focus", () => (typed = true), { once: true });
// Start with all chains at zero so the first reveal animates in.
nodes.forEach((n) => { n.rev.style.height = "0%"; n.knot.style.bottom = "0%"; n.climb.style.height = "0%"; });
new IntersectionObserver((es, io) => {
  if (!es[0].isIntersecting) return; io.disconnect();
  setTimeout(() => signMsg($("msg").value), 250);
  setInterval(() => { if (typed) return; di = (di + 1) % demo.length; $("msg").value = demo[di]; signMsg(demo[di]); }, 3600);
}, { threshold: 0.3 }).observe(th);
