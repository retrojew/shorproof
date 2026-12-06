import { Connection, PublicKey, SystemProgram, Keypair, LAMPORTS_PER_SOL } from "@solana/web3.js";
import { CONFIG } from "./config.js";
import * as Q from "./client.js";
import { digits, verifyCost, MSG_DIGITS } from "./wots.js";
import { tween } from "./fx.js";
import { seedToWords, wordsToSeed, looksLikeWords } from "./mnemonic.js";

const $ = (id) => document.getElementById(id);
const conn = new Connection(CONFIG.rpc, "confirmed");
const EXPL = (k, t = "tx") => `https://explorer.solana.com/${t}/${k}?cluster=${CONFIG.cluster}`;
const ERR = { 6000: "bad instruction data", 6001: "bad account", 6002: "bad price update", 6003: "price is stale or the market is closed", 6004: "bad signature", 6005: "price moved past your limit", 6006: "not enough margin", 6007: "pool can't cover that payout", 6008: "open-interest cap reached for this market", 6009: "account is healthy", 6010: "unauthorized", 6011: "math overflow", 6012: "max 8 open positions", 6013: "market is not active" };
const MK = Q.MARKETS;
const WATCH = ["SOL", "BTC", "ETH", "XRP", "BNB", "HYPE", "DOGE", "EUR/USD", "USD/JPY", "XAU", "XAG", "QQQ", "TSLA", "PYTH", "USD/CNH", "VOO", "JITOSOL"];

const S = {
  m: 0, side: 1, wallet: null, walletPk: null, burner: null,
  seed: null, kr: null, acct: null, acctLamports: 0, rent: 0, pool: null, poolLamports: 0, poolRent: 0,
  quotes: new Map(), prices: MK.map(() => 0), mkts: MK.map(() => null), lastSig: null, busy: false,
  pick: { q: "", cls: -1 }, scan: new Map(),
};

// ---------- utils ----------
const fmtUsd = (v, d = 2) => (v < 0 ? "-$" : "$") + Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
const pxDec = (v) => (v >= 1000 ? 2 : v >= 10 ? 3 : v >= 1 || !(v > 0) ? 4 : Math.min(10, 3 - Math.floor(Math.log10(v))));
const fxDec = (v) => (v > 20 ? 3 : 5);
const fmtQuote = (m, v) => (m.cls === 1 ? v.toFixed(fxDec(v)) : fmtUsd(v, pxDec(v)));
const fmtQty = (q) => { const a = Math.abs(q); return a >= 1000 ? a.toLocaleString("en-US", { maximumFractionDigits: 0 }) : a.toFixed(a < 1 ? 5 : 3); };
const fmtSol = (l) => (l / LAMPORTS_PER_SOL).toLocaleString("en-US", { maximumFractionDigits: 4 }) + " SOL";
const short = (s) => s.slice(0, 4) + "…" + s.slice(-4);
const signedUsd = (v) => `<span class="${v >= 0 ? "up" : "down"}">${v >= 0 ? "+" : ""}${fmtUsd(v)}</span>`;
const ago = (t) => { const s = Math.max(0, Date.now() / 1000 - t); return s < 90 ? `${Math.round(s)}s` : s < 5400 ? `${Math.round(s / 60)}m` : s < 172800 ? `${(s / 3600).toFixed(1)}h` : `${Math.round(s / 86400)}d`; };
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
/** Display quote for market i (USD/JPY shows yen per dollar). */
const quoteOf = (i) => S.quotes.get(MK[i].feed)?.quote || 0;
/** live (tradable), closed (session closed / stale), nofeed (this deployment's Pyth key isn't entitled). */
function status(i) {
  const m = MK[i];
  if (m.live === false) return "nofeed";
  const q = S.quotes.get(m.feed);
  if (!q) return S.quotesLoaded ? "nofeed" : "loading";
  if (q.session === "closed" || Date.now() / 1000 - q.ts > (S.pool?.maxStale || 30)) return "closed";
  return "live";
}
/** Markets the Pyth key can price. The rest stay listed on-chain but hidden until access widens. */
const shown = () => MK.filter((m) => status(m.i) !== "nofeed");
/** USD the pool still lets this market go further in `side` (net open interest ≤ skew% of free pool value). */
function capLeft(i, side) {
  const mk = S.mkts[i], px = S.prices[i], sol = S.prices[0];
  if (!mk || !px || !sol || !S.poolLamports) return Infinity;
  const cap = ((S.poolLamports - S.poolRent) / LAMPORTS_PER_SOL) * sol * mk.skewBps / 1e4 * 0.98;
  const dir = side * (MK[i].invert ? -1 : 1), net = (mk.long - mk.short) * px;
  return Math.max(0, dir * net < 0 ? Math.abs(net) + cap : cap - Math.abs(net));
}
const STATUS = { live: "Live", closed: "Closed", nofeed: "No feed access", loading: "…" };
/** Side as the trader sees it: long USD/JPY = short the yen base. */
const viewSide = (m, qty) => (m.invert ? -Math.sign(qty) : Math.sign(qty));
const baseUnit = (m) => (m.invert ? m.sym.split("/")[1] : m.sym.split("/")[0]);

function toast(msg, err = false) {
  const t = $("toast"); t.textContent = msg; t.className = "toast" + (err ? " err" : "");
  clearTimeout(t._h); t._h = setTimeout(() => t.classList.add("hidden"), 5200);
}
function log(html) {
  const li = document.createElement("li");
  li.innerHTML = `<time>${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}</time><span>${html}</span>`;
  $("log").prepend(li);
}
function ask(title, text, value = "", unit = "") {
  return new Promise((res) => {
    $("dlgTitle").textContent = title; $("dlgText").textContent = text;
    $("dlgInput").value = value; $("dlgUnit").textContent = unit;
    const d = $("dlg"); d.returnValue = ""; d.showModal(); $("dlgInput").select();
    d.onclose = () => res(d.returnValue === "ok" ? $("dlgInput").value.trim() : null);
  });
}
const ls = { get: (k) => { try { return localStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); return true; } catch { return false; } } };

// ---------- seed / keyring (encrypted at rest with a passphrase) ----------
// The 32-byte seed is stored only as AES-256-GCM ciphertext under a PBKDF2-SHA256 key from the user's
// passphrase. Symmetric crypto and hashing hold up against quantum attacks (Grover only halves the
// bits). While locked, the app knows the vault's public address but cannot sign.
const VAULT = "qday.vault", PLAIN = "qday.seed", KDF_ITER = 600_000;
const unhex = (h) => Q.fromHex(h);
async function kdf(pass, salt) {
  const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(pass), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "PBKDF2", hash: "SHA-256", salt, iterations: KDF_ITER }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}
async function sealSeed(seed, pass, kr) {
  const salt = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await kdf(pass, salt), seed));
  return { v: 1, kdf: "PBKDF2-SHA256", iter: KDF_ITER, salt: Q.hex(salt), iv: Q.hex(iv), ct: Q.hex(ct), account: kr.address.toBase58(), root0: Q.hex(kr.root0) };
}
async function openSeed(v, pass) {
  try { return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: unhex(v.iv) }, await kdf(pass, unhex(v.salt)), unhex(v.ct))); }
  catch { throw new Error("Wrong passphrase"); }
}
// Passphrase strength: rough guessing-entropy estimate (character pool × effective length, with
// penalties for repeats, keyboard/alphabet runs and common passwords). New passphrases need ≥ 12
// characters and ~60 bits, which at 600k PBKDF2 rounds per guess is far beyond any realistic search.
const COMMON = /^(password|passw0rd|qwerty|qwertyuiop|asdfgh|zxcvbn|letmein|iloveyou|welcome|admin|monkey|dragon|football|baseball|sunshine|princess|master|shadow|superman|trustno1|abc123|solana|bitcoin|ethereum|crypto|shorproof|qday|wallet|secret|changeme|whatever|freedom|starwars|pokemon)/;
const RUNS = ["0123456789", "abcdefghijklmnopqrstuvwxyz", "qwertyuiop", "asdfghjkl", "zxcvbnm"];
function passStrength(p) {
  if (!p) return { bits: 0, ok: false, note: "" };
  let pool = 0;
  if (/[a-z]/.test(p)) pool += 26; if (/[A-Z]/.test(p)) pool += 26; if (/[0-9]/.test(p)) pool += 10; if (/[^a-zA-Z0-9]/.test(p)) pool += 33;
  let eff = 0; const s = p.toLowerCase();
  for (let i = 0; i < s.length; i++) {
    const rep = i > 0 && s[i] === s[i - 1];
    const run = i > 0 && RUNS.some((r) => { const k = r.indexOf(s[i - 1]); return k >= 0 && (r[k + 1] === s[i] || r[k - 1] === s[i]); });
    eff += rep || run ? 0.15 : 1;
  }
  const uniq = new Set(s).size;
  let bits = Math.log2(Math.max(pool, 1)) * eff * Math.min(1, uniq / 8);
  const base = s.replace(/[^a-z]/g, "");
  const common = COMMON.test(base) && base.length >= s.replace(/[^a-z0-9]/g, "").length * 0.5;
  if (common) bits = Math.min(bits, 20);
  const note = p.length < 12 ? `${12 - p.length} more character${p.length === 11 ? "" : "s"} needed`
    : common ? "Too common: attackers try these first"
    : bits < 60 ? "Too easy to guess: add another word or mix in numbers and symbols"
    : bits < 80 ? "Good" : "Strong";
  return { bits, ok: p.length >= 12 && !common && bits >= 60, note };
}
function askPass(title, text, meter = false) {
  return new Promise((res) => {
    const inp = $("dlgInput"), m = $("dlgMeter"), ok = $("dlgOk");
    inp.type = "password"; inp.autocomplete = meter ? "new-password" : "current-password";
    const upd = () => {
      const r = passStrength(inp.value);
      m.querySelector("i").style.width = Math.min(100, (r.bits / 90) * 100) + "%";
      m.className = "meter " + (!inp.value ? "" : r.ok ? (r.bits >= 80 ? "strong" : "good") : "weak");
      m.querySelector("span").textContent = r.note; ok.disabled = !r.ok;
    };
    if (meter) { m.classList.remove("hidden"); inp.oninput = upd; upd(); }
    ask(title, text, "").then((v) => {
      inp.type = "text"; inp.autocomplete = "off"; inp.oninput = null; ok.disabled = false; m.classList.add("hidden");
      res(v);
    });
    if (meter) upd();
  });
}
// ---------- 24-word recovery phrase ----------
function fillWords(el, words) { el.replaceChildren(...words.map((w) => { const li = document.createElement("li"); li.textContent = w; return li; })); }
/** Show the 24 words in the dialog (no input). Resolves true on "I wrote them down". */
function showWords(words, title, text, okText) {
  const box = $("dlgBox"), list = $("dlgWords"), ok = $("dlgOk"), old = ok.textContent;
  box.classList.add("hidden"); fillWords(list, words); list.classList.remove("hidden"); ok.textContent = okText;
  return ask(title, text, "x").then((v) => { box.classList.remove("hidden"); list.classList.add("hidden"); list.replaceChildren(); ok.textContent = old; return v != null; });
}
/** New vault: the user writes the 24 words down and proves it on three of them. */
async function backupWords(seed) {
  const words = await seedToWords(seed);
  for (;;) {
    const seen = await showWords(words, "Write down your 24 words",
      "These words are your vault. They restore it in any browser, on any device. Write them on paper, in order. Never screenshot, paste or share them: anyone with these words controls your funds.",
      "I wrote them down");
    if (!seen) return false;
    const picks = [...crypto.getRandomValues(new Uint8Array(3))].map((r, i) => (r % 8) + i * 8);   // one from each third
    let good = true;
    for (const i of picks) {
      const v = await ask(`Word #${i + 1}?`, "Check your paper: type that word.", "");
      if (v == null) return false;
      if (v.trim().toLowerCase() !== words[i]) { good = false; toast(`Word #${i + 1} doesn't match. Have another look.`, true); break; }
    }
    if (good) return true;
  }
}
const savedVault = () => { try { const v = JSON.parse(ls.get(VAULT)); return v?.ct ? v : null; } catch { return null; } };
/** Ask for a new passphrase (twice) and store the seed encrypted. Returns false if cancelled. */
async function protect(seed = S.seed, kr = S.kr, why = "", words = true, known = !!savedVault()?.words) {
  if (words && !(await backupWords(seed))) return false;
  const p1 = await askPass("Choose a passphrase", `${why}It locks your vault's keys on this device, so you don't type 24 words every time. Use 12+ characters, ideally 4 or more random words. Forgot it? Restore from your 24 words.`, true);
  if (p1 == null) return false;
  if (!passStrength(p1).ok) { toast("Choose a stronger passphrase", true); return protect(seed, kr, why, false, known || words); }
  const p2 = await askPass("Repeat the passphrase", "Type it once more to confirm.");
  if (p2 == null) return false;
  if (p1 !== p2) { toast("The passphrases don't match", true); return protect(seed, kr, why, false, known || words); }
  // words: 1 = the 24 words were shown (or typed in) once; the app never shows them again
  ls.set(VAULT, JSON.stringify({ ...(await sealSeed(seed, p1, kr)), ...(known || words ? { words: 1 } : {}) }));
  ls.set(PLAIN, null);
  S.saved = true; touch(); render();
  return true;
}
/** Make sure the seed is in memory (asks for the passphrase if locked). */
async function unlock() {
  if (S.seed) { touch(); return true; }
  const v = savedVault(); if (!v) return false;
  const p = await askPass("Unlock your vault", "Enter your passphrase to sign with your next one-time key.");
  if (p == null) return false;
  try {
    const seed = await openSeed(v, p);
    S.seed = seed; S.kr = Q.keyring(seed); touch(); render();
    return true;
  } catch (e) { toast(e.message, true); return false; }
}
function lock() {
  if (!S.saved) return;
  const v = savedVault();
  S.seed = null; S.kr = { address: new PublicKey(v.account), root0: unhex(v.root0), locked: true };
  render();
}
let idle = null;
function touch() { clearTimeout(idle); idle = setTimeout(() => { if (S.busy) return touch(); lock(); toast("Vault locked after 15 minutes idle"); }, 15 * 60_000); }
addEventListener("pointerdown", () => S.seed && touch()); addEventListener("keydown", () => S.seed && touch());
/** A vault must be passphrase-protected before it holds funds. */
async function ensureSaved(why = "Before you deposit, protect this vault. ") { return S.saved || protect(S.seed, S.kr, why); }

function useKeyring(kr, seed) {
  S.seed = seed; S.kr = kr;
  S.acct = null; S.acctLamports = 0;
  try { S.lastSig = JSON.parse(ls.get("qday.lastsig." + S.kr.address.toBase58())); } catch { S.lastSig = null; }
  drawSig();
}
function initSeed() {
  const v = savedVault();
  if (v) { S.saved = true; useKeyring({ address: new PublicKey(v.account), root0: unhex(v.root0), locked: true }, null); return; }
  const h = ls.get(PLAIN);
  if (h && /^[0-9a-f]{64}$/.test(h)) { // vault from before passphrases: still usable, but nag until protected
    S.saved = false; S.legacy = true; const seed = unhex(h); useKeyring(Q.keyring(seed), seed); return;
  }
  // fresh visitor: a new vault lives in memory until it's protected (at the first deposit)
  S.saved = false; const seed = crypto.getRandomValues(new Uint8Array(32)); useKeyring(Q.keyring(seed), seed);
}

// ---------- wallet (deposits and withdrawals only; trading gas is paid by the relay) ----------
const provider = () => window.phantom?.solana || window.solflare || window.backpack?.solana || (window.solana?.connect ? window.solana : null);
async function connect() {
  const p = provider();
  if (p) {
    const r = await p.connect();
    S.wallet = p; S.walletPk = new PublicKey((r?.publicKey || p.publicKey).toString());
  } else {
    const b = ls.get("qday.burner");
    S.burner = b ? Keypair.fromSecretKey(Q.fromHex(b)) : Keypair.generate();
    ls.set("qday.burner", Q.hex(S.burner.secretKey));
    S.walletPk = S.burner.publicKey;
    const bal = await conn.getBalance(S.walletPk);
    if (bal < 0.05 * LAMPORTS_PER_SOL) {
      toast("No wallet extension found. Using a browser wallet and requesting devnet SOL to deposit…");
      try { await conn.confirmTransaction(await conn.requestAirdrop(S.walletPk, LAMPORTS_PER_SOL)); }
      catch { toast(`Airdrop rate-limited. Fund ${short(S.walletPk.toBase58())} at faucet.solana.com`, true); }
    }
  }
  $("connect").textContent = short(S.walletPk.toBase58());
  log(`Wallet <a href="${EXPL(S.walletPk.toBase58(), "address")}" target="_blank">${short(S.walletPk.toBase58())}</a> connected. It deposits collateral and receives withdrawals; it can't touch your vault.`);
  render();
}
async function signAll(txs) {
  if (S.burner) { txs.forEach((t) => t.sign([S.burner])); return txs; }
  if (S.wallet.signAllTransactions) return S.wallet.signAllTransactions(txs);
  const out = []; for (const t of txs) out.push(await S.wallet.signTransaction(t)); return out;
}
async function confirmTx(tx, blockhash, lastValidBlockHeight) {
  const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: false });
  const res = await conn.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
  if (res.value.err) throw new Error("Transaction failed: " + JSON.stringify(res.value.err));
  return sig;
}
async function result(sig) {
  let t = null;
  for (let i = 0; i < 5 && !t; i++) { // the tx is confirmed; this read is only for CU and the rejection log
    try { t = await conn.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 }); } catch {}
    if (!t) await new Promise((r) => setTimeout(r, 600 * (i + 1)));
  }
  const rej = (t?.meta?.logMessages || []).find((l) => l.includes("op rejected"));
  return { sig, cu: t?.meta?.computeUnitsConsumed, rejected: rej ? (ERR[+(rej.match(/Custom\((\d+)\)/) || [])[1]] || rej) : null };
}
/** Plain transaction (deposit, open vault). */
async function sendTx(ixs, label) {
  if (!S.walletPk) await connect();
  const { tx, blockhash, lastValidBlockHeight } = await Q.buildTx(conn, S.walletPk, ixs, await Q.lookupTable(conn));
  const [signed] = await signAll([tx]);
  const sig = await confirmTx(signed, blockhash, lastValidBlockHeight);
  log(`${esc(label)}: <a href="${EXPL(sig)}" target="_blank">${short(sig)}</a>`);
  return result(sig);
}
/** Post Pyth-signed prices for idxs, then run the action: two transactions, one wallet prompt. */
async function sendPriced(idxs, ixs, label, onSent) {
  if (!S.walletPk) await connect();
  if (!idxs.length) { onSent?.(); return sendTx(ixs, label); }
  const p = await Q.pricedTxs(conn, S.walletPk, idxs, ixs);
  const [post, action] = await signAll([p.post, p.action]);
  await confirmTx(post, p.blockhash, p.lastValidBlockHeight);
  const sig = await conn.sendRawTransaction(action.serialize(), { skipPreflight: false });
  onSent?.(sig);
  log(`${esc(label)}: Pyth prices posted, order sent <a href="${EXPL(sig)}" target="_blank">${short(sig)}</a>`);
  const res = await conn.confirmTransaction({ signature: sig, blockhash: p.blockhash, lastValidBlockHeight: p.lastValidBlockHeight }, "confirmed");
  if (res.value.err) throw new Error("Transaction failed: " + JSON.stringify(res.value.err));
  return result(sig);
}
/** Gasless path: shorproof's relay pays the fees for WOTS-signed ops (the hash signature is the only authority). */
let RELAY = null;
const relayReady = fetch("/api/relay").then((r) => r.json()).then((j) => { if (j.enabled) RELAY = new PublicKey(j.payer); }).catch(() => {});
async function relay(txs) {
  const r = await fetch("/api/relay", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ txs: txs.map((t) => Q.b64(t.serialize())) }) });
  const j = await r.json();
  if (!r.ok) throw new Error(j.error || "relay error " + r.status);
  return j.sigs;
}
async function sendRelayed(idxs, ixs, label, onSent) {
  const alt = await Q.lookupTable(conn);
  let txs;
  if (idxs.length) { const p = await Q.pricedTxs(conn, RELAY, idxs, ixs); txs = [p.post, p.action]; }
  else txs = [(await Q.buildTx(conn, RELAY, ixs, alt)).tx];
  onSent?.();
  const sigs = await relay(txs), sig = sigs.at(-1);
  log(`${esc(label)}: ${idxs.length ? "Pyth prices posted, order " : ""}sent gas-free via the shorproof relay <a href="${EXPL(sig)}" target="_blank">${short(sig)}</a>`);
  return result(sig);
}

function parseErr(e) {
  const s = String(e?.message || e);
  const m = s.match(/custom program error: 0x([0-9a-f]+)/i) || s.match(/"Custom":(\d+)/);
  if (m) { const c = s.includes("0x") ? parseInt(m[1], 16) : +m[1]; return ERR[c] || s; }
  if (/User rejected/i.test(s)) return "Cancelled in wallet";
  return s.length > 160 ? s.slice(0, 160) + "…" : s;
}

// ---------- signing sequence UI ----------
const cer = {
  open(title, nonce) {
    $("cerTitle").textContent = title; $("cerKey").textContent = "#" + nonce; $("cerNext").textContent = "#" + (nonce + 1);
    ["cerSignT", "cerSendT", "cerCu"].forEach((i) => ($(i).textContent = ""));
    $("cerMsg").textContent = "";
    document.querySelectorAll(".cer-steps li").forEach((li) => (li.className = ""));
    $("ceremony").classList.add("on"); clearTimeout(cer._h);
  },
  step(s, state, note) { const li = document.querySelector(`.cer-steps li[data-s="${s}"]`); if (li) li.className = state; if (note != null) { const em = li.querySelector("em"); if (em) em.textContent = note; } },
  msg(t) { $("cerMsg").textContent = t; },
  close(ms = 4200) { clearTimeout(cer._h); cer._h = setTimeout(() => $("ceremony").classList.remove("on"), ms); },
};
$("cerX").onclick = () => $("ceremony").classList.remove("on");

// ---------- signed ops ----------
const pendingKey = () => "qday.pending2." + S.kr.address.toBase58();
function pending() { try { return JSON.parse(ls.get(pendingKey())); } catch { return null; } }

async function runSigned(op, args, label) {
  if (S.busy) return;
  if (!S.acct) return toast("Deposit SOL first to open your vault.", true);
  let p = pending();
  if (p && p.nonce === S.acct.nonce) { await refresh().catch(() => {}); p = pending(); } // it may have settled already
  if (p && p.nonce === S.acct.nonce) return toast(`Key #${p.nonce} already signed an order. Resend that one first.`, true);
  if (!(await ensureSaved("Your vault isn't protected yet. Set a passphrase before signing. "))) return;
  if (!(await unlock())) return;
  await relayReady;
  if (!S.walletPk && !RELAY) await connect();
  S.busy = true; render();
  const nonce = S.acct.nonce;
  cer.open(label, nonce); cer.step("sign", "active");
  try {
    await new Promise((r) => { requestAnimationFrame(() => setTimeout(r, 30)); setTimeout(r, 150); }); // let the dialog paint; rAF stalls in hidden tabs
    const t0 = performance.now();
    const held = S.acct.positions;
    const markets = op === 3 ? Q.neededMarkets(held, args.market) : held.length ? Q.neededMarkets(held) : [];
    const s = Q.signedIx(S.kr, nonce, op, { ...args, markets });
    const ms = Math.round(performance.now() - t0);
    S.lastSig = { msg: Q.hex(s.msg), nonce, label, cost: s.cost };
    ls.set("qday.lastsig." + S.kr.address.toBase58(), JSON.stringify(S.lastSig));
    drawSig();
    cer.step("sign", "done", ms + " ms");
    // never broadcast a signature we couldn't record: a lost record could let the same key sign twice
    if (!ls.set(pendingKey(), JSON.stringify({ nonce, label, ix: Q.ixToJson(s.ix) }))) throw new Error("Couldn't save the signed order in this browser (storage full or blocked), so it wasn't sent");
    log(`Signed <b>${esc(label)}</b> with one-time key #${nonce} in ${ms} ms · ${s.cost.toLocaleString()} hash steps to verify`);
    await submitPending();
  } catch (e) {
    const m = parseErr(e);
    document.querySelectorAll(".cer-steps li.active").forEach((li) => (li.className = "fail"));
    cer.msg(m); cer.close(7000);
    toast(m, true); log(`<span class="down">${esc(m)}</span>`);
  } finally { S.busy = false; await refresh(); refreshMarkets().catch(() => {}); }
}

async function submitPending() {
  const p = pending(); if (!p) return;
  cer.step("send", "active");
  const ix = Q.ixFromJson(p.ix);
  await relayReady;
  const r = await (RELAY ? sendRelayed : sendPriced)(Q.ixMarkets(ix), [Q.computeIx(), ix], p.label, () => { cer.step("send", "done"); cer.step("verify", "active"); });
  ls.set(pendingKey(), null);
  if (S.acct) S.acct.nonce = Math.max(S.acct.nonce, p.nonce + 1); // RPC reads can lag the fill
  cer.step("verify", "done", r.cu ? (r.cu / 1000).toFixed(0) + "k CU" : "");
  cer.step("rotate", "done");
  if (r.rejected) {
    cer.msg(`Order rejected: ${r.rejected}. The key still rotated, so nothing is left half-used.`);
    toast(`Order rejected: ${r.rejected}. Key #${p.nonce} rotated safely.`, true);
    log(`<span class="down">${esc(p.label)} rejected: ${esc(r.rejected)}</span>. Key #${p.nonce} burned, now on #${p.nonce + 1}.`);
    cer.close(8000);
  } else {
    cer.msg(`Filled. Key #${p.nonce} is spent; key #${p.nonce + 1} now guards your vault.`);
    log(`<span class="up">${esc(p.label)} confirmed</span> · ${r.cu?.toLocaleString()} CU · next key #${p.nonce + 1} · <a href="${EXPL(r.sig)}" target="_blank">tx</a>`);
    cer.close();
  }
  flipKey();
}
function flipKey() { const b = $("keyNo"); b.classList.remove("flip"); void b.offsetWidth; b.classList.add("flip"); }

// ---------- data ----------
async function refreshPrices() {
  const ids = MK.filter((m) => m.live !== false).map((m) => m.feed);
  try {
    const { quotes, denied } = await Q.fetchPrices(ids);
    for (const [f, q] of quotes) S.quotes.set(f, q);
    denied.forEach((f) => { const m = Q.BY_FEED.get(f); if (m) m.live = false; });
    S.quotesLoaded = true; $("priceErr").textContent = "";
    MK.forEach((m, i) => { const q = S.quotes.get(m.feed); if (q) S.prices[i] = Q.basePrice(m, q.quote); });
    render(); tickChart();
  } catch (e) { $("priceErr").textContent = "Price service unavailable: " + parseErr(e); }
}
async function refresh() {
  const infos = await conn.getMultipleAccountsInfo([Q.POOL, S.kr.address]);
  if (infos[0]?.data.length === Q.POOL_LEN) { S.pool = Q.decodePool(infos[0].data); S.poolLamports = infos[0].lamports; } else S.pool = null;
  const ai = infos[1];
  if (ai && ai.data.length === Q.ACCT_LEN) { S.acct = Q.decodeAcct(ai.data); S.acctLamports = ai.lamports; } else { S.acct = null; S.acctLamports = 0; }
  if (!S.rent) [S.rent, S.poolRent] = await Promise.all([conn.getMinimumBalanceForRentExemption(Q.ACCT_LEN), conn.getMinimumBalanceForRentExemption(Q.POOL_LEN)]);
  const p = pending();
  if (p && S.acct && S.acct.nonce > p.nonce) ls.set(pendingKey(), null);
  render();
}
async function refreshMarkets() {
  for (let i = 0; i < MK.length; i += 100) {
    const infos = await conn.getMultipleAccountsInfo(MK.slice(i, i + 100).map((m) => m.key));
    infos.forEach((a, k) => { if (a?.data.length === Q.MKT_LEN) S.mkts[i + k] = Q.decodeMarket(a.data); });
  }
  render();
}
const collSol = () => Math.max(0, S.acctLamports - S.rent) / LAMPORTS_PER_SOL;
const positions = () => S.acct?.positions || [];
const maintBps = () => S.pool?.maintBps || 250;
const maxLevOf = (i) => Math.min(MK[i].lev, S.pool?.maxLev || 20);

// ---------- render ----------
function render() {
  const m = MK[S.m], st = status(S.m);
  // watchlist strip
  if (!$("markets").children.length) {
    $("markets").innerHTML = WATCH.map((s) => MK.find((x) => x.sym === s)).filter(Boolean).map((x) => `<button class="mkt" data-m="${x.i}"><b>${esc(x.sym)}</b><span class="p" id="mp${x.i}">—</span><small id="ma${x.i}"></small></button>`).join("")
      + `<button class="mkt more" id="allMkts"><b>All markets</b><kbd>/</kbd></button>`;
  }
  [...$("markets").querySelectorAll("[data-m]")].forEach((b) => {
    const i = +b.dataset.m, q = quoteOf(i), s = status(i);
    b.classList.toggle("on", i === S.m);
    if (q) tween($("mp" + i), q, (v) => fmtQuote(MK[i], v));
    $("ma" + i).textContent = s === "closed" ? "closed" : "";
    $("ma" + i).className = s === "closed" ? "stale" : "";
  });
  const q = quoteOf(S.m), px = S.prices[S.m];
  $("cSym").textContent = m.sym; $("cKind").textContent = `${m.klass} · ${m.name}`;
  if (q) tween($("cPx"), q, (v) => fmtQuote(m, v)); else $("cPx").textContent = "—";
  const qq = S.quotes.get(m.feed);
  $("cOracle").innerHTML = `<span class="st ${st}">${STATUS[st]}</span><span>Pyth Pro feed #${m.feed}</span>${qq ? `<span>updated ${ago(qq.ts)} ago</span>` : ""}<span>max ${maxLevOf(S.m)}×</span><span><a href="${EXPL(m.key.toBase58(), "address")}" target="_blank">market ${short(m.key.toBase58())}</a></span>`;

  // account
  const pos = positions(), coll = collSol();
  const h = Q.health(coll, pos, S.prices, S.pool?.maxLev);
  tween($("aEq"), h.equity, (v) => fmtUsd(v));
  $("aUpnl").innerHTML = h.notional ? signedUsd(h.upnl) : "";
  $("aColl").textContent = S.acct ? `${coll.toFixed(4)} SOL` : "no vault yet";
  $("aNt").textContent = fmtUsd(h.notional);
  $("aRpnl").innerHTML = S.acct ? signedUsd(S.acct.realizedUsd) : "—";
  $("aKey").textContent = S.acct ? `#${S.acct.nonce}` : "#0 · unused";
  $("keyNo").textContent = "#" + (S.acct?.nonce ?? 0);
  const locked = S.saved && !S.seed;
  $("keyChip").classList.toggle("locked", locked);
  $("keyChip").title = locked ? "Vault locked: your passphrase unlocks it when you sign" : !S.saved && S.acct ? "Vault not protected: set a passphrase" : "Your current one-time key";
  $("lockBtn").textContent = !S.saved ? "Set passphrase" : S.seed ? "Lock vault" : "Unlock vault";
  $("passBtn").classList.toggle("hidden", !S.saved);
  $("revealSeed").classList.toggle("hidden", !S.saved || !!savedVault()?.words);
  $("vLock").textContent = !S.saved ? (S.acct ? "Not protected · set a passphrase" : "Not saved yet · you'll set a passphrase at your first deposit") : S.seed ? "Unlocked · locks after 15 min idle" : "Locked · passphrase needed to sign";
  const maint = maintBps() / 1e4, ratio = h.notional ? h.equity / h.notional : null, scale = 0.2;
  $("hMaint").style.left = (maint / scale) * 100 + "%";
  if (ratio == null) { $("hFill").style.width = "100%"; $("hFill").style.background = "var(--hair2)"; $("health").textContent = "no positions"; }
  else {
    const r = ratio / maint;
    $("hFill").style.width = Math.max(2, Math.min(100, (ratio / scale) * 100)) + "%";
    $("hFill").style.background = r > 3 ? "var(--long)" : r > 1.5 ? "#ffd27a" : "var(--short)";
    $("health").textContent = `margin ${(ratio * 100).toFixed(2)}% · ${(1 / Math.max(ratio, 1e-9)).toFixed(1)}×`;
  }

  // ticket: size in USD; quantity in the market's base asset (yen for USD/JPY)
  const L = maxLevOf(S.m);
  if (+$("lev").max !== L) { $("lev").max = L; $("levscale").innerHTML = [0, 0.25, 0.5, 0.75, 1].map((k) => `<span>${+(L * k).toFixed(1)}×</span>`).join(""); }
  const size = +$("size").value || 0;
  const dir = S.side * (m.invert ? -1 : 1);
  const qty = px ? (size / px) * dir : 0;
  const newPos = pos.map((p) => ({ ...p }));
  if (qty) {
    let p = newPos.find((x) => x.m === S.m);
    if (!p) { p = { m: S.m, qty: 0, entry: 0 }; newPos.push(p); }
    const n = p.qty + qty;
    p.entry = (p.qty === 0 || Math.sign(p.qty) === Math.sign(qty)) ? (Math.abs(p.qty) * p.entry + Math.abs(qty) * px) / Math.abs(n) : (Math.abs(qty) > Math.abs(p.qty) ? px : p.entry);
    p.qty = n;
  }
  const fee = size * (S.pool?.feeBps || 10) / 1e4;
  const coll2 = coll - fee / (S.prices[0] || 1);
  const h2 = Q.health(coll2, newPos, S.prices, S.pool?.maxLev);
  $("tQty").textContent = qty ? `${fmtQty(qty)} ${baseUnit(m)}` : "—";
  $("tPx").textContent = q ? fmtQuote(m, q) : "—";
  $("tLimit").textContent = px ? fmtQuote(m, Q.showPrice(m, px * (1 + 0.01 * dir))) : "—";
  $("tFee").textContent = size ? fmtUsd(fee, 4) : "—";
  const lev = h2.equity > 0 ? h2.notional / h2.equity : Infinity;
  $("tLev").innerHTML = size ? `<span class="${h2.equity < h2.im ? "down" : ""}">${isFinite(lev) ? lev.toFixed(2) + "×" : "∞"}</span>` : "—";
  const lp = size && px ? Q.liqPrice(coll2, newPos, S.prices, S.m, maintBps()) : null;
  $("tLiq").textContent = lp ? fmtQuote(m, Q.showPrice(m, lp)) : "—";
  if (document.activeElement !== $("lev")) {
    const l = h.equity > 0 ? Math.min(L, size / h.equity) : 0;
    $("lev").value = l; $("lev").style.setProperty("--p", (l / L) * 100 + "%");
  }
  $("side").classList.toggle("short", S.side < 0);
  document.querySelectorAll("#side button").forEach((b) => b.classList.toggle("on", +b.dataset.side === S.side));
  const sb = $("submit");
  const full = pos.length >= Q.SLOTS && !pos.some((p) => p.m === S.m);
  const room = capLeft(S.m, S.side), over = size > room;
  $("tMax").textContent = isFinite(room) ? fmtUsd(Math.floor(room), 0) : "—";
  $("tMax").classList.toggle("down", over);
  sb.disabled = S.busy || (S.acct && (!size || st !== "live" || full || over));
  sb.className = "go " + (S.busy ? "busy " : "") + (!S.acct ? "idle" : S.side > 0 ? "" : "short");
  $("submitTxt").textContent = S.busy ? "Signing & settling…" : !S.acct ? "Open a vault to start"
    : st === "nofeed" ? `${m.sym}: waiting for Pyth feed access` : st === "closed" ? `${m.sym} market is closed` : st === "loading" ? "Loading prices…"
    : full ? "8 positions max: close one first" : over ? `Max ${fmtUsd(Math.floor(room), 0)} ${S.side > 0 ? "long" : "short"} on ${m.sym} right now` : `${S.side > 0 ? "Long" : "Short"} ${m.sym} · sign with key #${S.acct.nonce}`;

  // positions
  const rows = pos.map((p) => {
    const mm = MK[p.m], mark = S.prices[p.m], pnl = mark ? p.qty * (mark - p.entry) : 0;
    const lq = mark ? Q.liqPrice(coll, pos, S.prices, p.m, maintBps()) : null;
    const vs = viewSide(mm, p.qty);
    return `<tr><td>${esc(mm.sym)}</td><td><span class="tag ${vs > 0 ? "l" : "s"}">${vs > 0 ? "LONG" : "SHORT"}</span></td><td>${fmtUsd(Math.abs(p.qty) * (mark || p.entry), 0)} <span class="dim">${fmtQty(p.qty)} ${esc(baseUnit(mm))}</span></td><td>${fmtQuote(mm, Q.showPrice(mm, p.entry))}</td><td>${mark ? fmtQuote(mm, Q.showPrice(mm, mark)) : "—"}</td><td>${mark ? signedUsd(pnl) : "—"}</td><td>${lq ? fmtQuote(mm, Q.showPrice(mm, lq)) : "—"}</td><td><button class="btn sm" data-close="${p.m}" ${S.busy || status(p.m) !== "live" ? "disabled" : ""}>Close</button></td></tr>`;
  }).join("");
  $("posTbl").querySelector("tbody").innerHTML = rows;
  $("posTbl").classList.toggle("hidden", !rows);
  $("posEmpty").classList.toggle("hidden", !!rows);
  $("posCount").textContent = pos.length;

  // pool
  if (S.pool) {
    const poolSol = (S.poolLamports - S.poolRent) / LAMPORTS_PER_SOL;
    const oi = S.mkts.map((x, i) => x && (x.long || x.short) ? `<dt>${esc(MK[i].sym)} OI long / short</dt><dd class="mono">${fmtUsd(x.long * (S.prices[i] || x.price), 0)} / ${fmtUsd(x.short * (S.prices[i] || x.price), 0)}</dd>` : "").join("");
    const live = MK.filter((_, i) => status(i) === "live").length;
    $("poolKv").innerHTML = `<dt>Liquidity</dt><dd class="mono">${poolSol.toFixed(3)} SOL · ${fmtUsd(poolSol * (S.prices[0] || 0), 0)}</dd><dt>Markets</dt><dd class="mono">${shown().length} available · ${live} trading now</dd>${oi}
      <dt>Volume · trades</dt><dd class="mono">${fmtUsd(S.pool.volumeUsd, 0)} · ${S.pool.trades}</dd>
      <dt>Fees earned</dt><dd class="mono">${fmtSol(S.pool.feesLamports)}</dd>`;
  } else $("poolKv").innerHTML = `<dt>Pool</dt><dd class="mono">loading…</dd>`;

  // pending banner
  const pb = $("pendingBanner"), pd = pending();
  if (pd && S.acct && pd.nonce === S.acct.nonce && !S.busy) {
    pb.innerHTML = `<span>Key #${pd.nonce} signed <b>${esc(pd.label)}</b>, but it hasn't settled. For safety, that key can only send that exact order.</span><button class="btn sm" id="resend">Resend signed order</button>`;
    pb.classList.remove("hidden");
    $("resend").onclick = async () => { S.busy = true; render(); cer.open(pd.label, pd.nonce); cer.step("sign", "done", "saved"); try { await submitPending(); } catch (e) { cer.msg(parseErr(e)); cer.close(7000); toast(parseErr(e), true); } S.busy = false; refresh(); };
  } else pb.classList.add("hidden");

  // vault
  $("vAddr").innerHTML = `<a href="${EXPL(S.kr.address.toBase58(), "address")}" target="_blank">${S.kr.address.toBase58()}</a>`;
  $("vId").textContent = Q.hex(S.kr.root0);
  $("vNonce").textContent = S.acct ? `#${S.acct.nonce} · ${S.acct.nonce} burned` : "#0 · vault not opened";
  $("vRoot").textContent = S.acct ? Q.hex(S.acct.root) : Q.hex(S.kr.root0);
  $("depositBtn").textContent = S.acct ? "Deposit" : "Open vault";
  $("withdrawBtn").disabled = !S.acct || S.busy;
  if ($("picker").open) renderPicker();
}

// ---------- market picker ----------
function renderPicker() {
  const { q, cls } = S.pick, t = q.trim().toLowerCase();
  const list = shown().filter((m) => (cls < 0 || m.cls === cls) && (!t || m.sym.toLowerCase().includes(t) || m.name.toLowerCase().includes(t)));
  const order = { live: 0, closed: 1, loading: 2, nofeed: 3 };
  list.sort((a, b) => order[status(a.i)] - order[status(b.i)] || a.i - b.i);
  $("pkTabs").innerHTML = [-1, ...Q.CLASSES.keys()].filter((c) => c < 0 || shown().some((m) => m.cls === c)).map((c) => `<button data-c="${c}" class="${c === cls ? "on" : ""}">${c < 0 ? "All" : Q.CLASSES[c]} <span class="mono">${c < 0 ? shown().length : shown().filter((m) => m.cls === c).length}</span></button>`).join("");
  $("pkRows").innerHTML = list.map((m) => {
    const s = status(m.i), qv = quoteOf(m.i), oi = S.mkts[m.i];
    return `<tr data-m="${m.i}" class="${s}${m.i === S.m ? " cur" : ""}"><td><b>${esc(m.sym)}</b><span class="nm">${esc(m.name)}</span></td><td class="mono r">${qv ? fmtQuote(m, qv) : "—"}</td><td class="mono r dim">${maxLevOf(m.i)}×</td><td class="mono r dim">${oi && (oi.long || oi.short) ? fmtUsd((oi.long + oi.short) * (S.prices[m.i] || oi.price), 0) : "—"}</td><td class="r"><span class="st ${s}">${STATUS[s]}</span></td></tr>`;
  }).join("") || `<tr><td colspan="5" class="dim">No market matches “${esc(q)}”.</td></tr>`;
  const live = MK.filter((m) => status(m.i) === "live").length;
  $("pkFoot").textContent = `${live} trading now · ${shown().length - live} closed for the session (stocks, FX and metals follow market hours)`;
}
function openPicker() { $("picker").showModal(); S.pick.q = ""; $("pkSearch").value = ""; renderPicker(); setTimeout(() => $("pkSearch").focus(), 30); }
function selectMarket(i) { S.m = i; $("size").value = ""; history.replaceState(null, "", `?m=${encodeURIComponent(MK[i].sym)}${location.hash}`); render(); loadChart(); }
$("cPick").onclick = openPicker;
$("pkSearch").oninput = (e) => { S.pick.q = e.target.value; renderPicker(); };
$("pkSearch").onkeydown = (e) => { if (e.key === "Enter") { const r = $("pkRows").querySelector("tr[data-m]"); if (r) { selectMarket(+r.dataset.m); $("picker").close(); } } };
$("pkTabs").onclick = (e) => { const b = e.target.closest("[data-c]"); if (!b) return; S.pick.cls = +b.dataset.c; renderPicker(); };
$("pkRows").onclick = (e) => { const r = e.target.closest("tr[data-m]"); if (!r) return; selectMarket(+r.dataset.m); $("picker").close(); };
$("pkX").onclick = () => $("picker").close();
$("picker").onclick = (e) => { if (e.target === $("picker")) $("picker").close(); };
addEventListener("keydown", (e) => { if ((e.key === "k" && (e.metaKey || e.ctrlKey)) || (e.key === "/" && !/INPUT|TEXTAREA/.test(document.activeElement.tagName) && !$("dlg").open)) { e.preventDefault(); openPicker(); } });

// ---------- signature threads ----------
function threads(el, n = 30) {
  if (el.children.length !== n) el.innerHTML = Array.from({ length: n }, (_, i) => `<span class="${i >= MSG_DIGITS ? "ck" : ""}"></span>`).join("");
  return [...el.children];
}
function drawSig() {
  const small = threads($("ksThreads")), big = threads($("sigViz"));
  if (!S.lastSig) { [...small, ...big].forEach((s) => s.style.setProperty("--h", "0%")); return; }
  const d = digits(Q.fromHex(S.lastSig.msg));
  d.forEach((v, i) => {
    const h = ((v + 1) / 256) * 100 + "%";
    for (const s of [small[i], big[i]]) { s.style.setProperty("--d", i * 0.018 + "s"); s.style.setProperty("--h", "0%"); }
    requestAnimationFrame(() => requestAnimationFrame(() => { small[i].style.setProperty("--h", h); big[i].style.setProperty("--h", h); }));
  });
  $("ksLabel").textContent = `key #${S.lastSig.nonce} · ${S.lastSig.label}`;
  $("ksCost").textContent = `${(S.lastSig.cost ?? verifyCost(Q.fromHex(S.lastSig.msg))).toLocaleString()} hashes`;
  $("sigMeta").textContent = `Key #${S.lastSig.nonce} · ${S.lastSig.label} · digest ${S.lastSig.msg.slice(0, 24)}… · the program climbs ${(S.lastSig.cost ?? 0).toLocaleString()} keccak steps to reach your public key.`;
}

// ---------- chart: exchange candles for crypto, live Pyth ticks for everything else ----------
let chart, series, lastBar = null, chartM = -1, chartKind = "";
const ticks = new Map(); // market → [{time, value}]
async function candles(m) {
  if (m.cls !== 0) return null;
  const tries = [
    async () => (await (await fetch(`https://api.exchange.coinbase.com/products/${m.cb}-USD/candles?granularity=900`)).json()).map((k) => ({ time: k[0], low: k[1], high: k[2], open: k[3], close: k[4] })),
    async () => (await (await fetch(`https://data-api.binance.vision/api/v3/klines?symbol=${m.cb}USDT&interval=15m&limit=300`)).json()).map((k) => ({ time: k[0] / 1000, open: +k[1], high: +k[2], low: +k[3], close: +k[4] })),
  ];
  for (const t of tries) { try { const b = await t(); if (Array.isArray(b) && b.length > 10) return b.sort((a, c) => a.time - c.time); } catch {} }
  return null;
}
function makeSeries(kind) {
  if (series) chart.removeSeries(series);
  chartKind = kind;
  series = kind === "candle"
    ? chart.addCandlestickSeries({ upColor: "#79f2c0", downColor: "#ff5a63", borderVisible: false, wickUpColor: "rgba(121,242,192,.6)", wickDownColor: "rgba(255,90,99,.6)", priceLineColor: "#ff6a2b" })
    : chart.addAreaSeries({ lineColor: "#e9f2f6", lineWidth: 1.5, topColor: "rgba(167,199,214,.18)", bottomColor: "rgba(167,199,214,0)", priceLineColor: "#ff6a2b" });
}
async function loadChart() {
  if (!window.LightweightCharts) return;
  if (!chart) {
    chart = LightweightCharts.createChart($("chart"), {
      layout: { background: { color: "transparent" }, textColor: "#63768a", fontFamily: "Geist Mono", fontSize: 11 },
      grid: { vertLines: { color: "rgba(196,226,240,.04)" }, horzLines: { color: "rgba(196,226,240,.04)" } },
      rightPriceScale: { borderColor: "rgba(196,226,240,.09)" }, timeScale: { borderColor: "rgba(196,226,240,.09)", timeVisible: true, secondsVisible: false },
      crosshair: { mode: 0, vertLine: { color: "rgba(233,242,246,.25)", labelBackgroundColor: "#111924" }, horzLine: { color: "rgba(233,242,246,.25)", labelBackgroundColor: "#111924" } },
      autoSize: true,
    });
  }
  const m = MK[S.m], want = S.m; chartM = S.m; lastBar = null;
  chart.applyOptions({ localization: { priceFormatter: (v) => (m.cls === 1 ? v.toFixed(fxDec(v)) : v.toFixed(pxDec(v))) } });
  const bars = await candles(m);
  if (want !== S.m) return;
  if (bars) { makeSeries("candle"); series.setData(bars); lastBar = bars.at(-1); $("chartNote").textContent = ""; }
  else {
    makeSeries("line"); series.setData(ticks.get(S.m) || []);
    const st = status(S.m);
    $("chartNote").textContent = st === "nofeed" ? "No Pyth feed access for this market yet" : st === "closed" ? "Market closed: no live prices" : "Live Pyth ticks since this page opened";
  }
  chart.timeScale().fitContent();
  tickChart();
}
function tickChart() {
  const now = Math.floor(Date.now() / 1000);
  MK.forEach((m, i) => {
    const q = quoteOf(i); if (!q || status(i) !== "live") return;
    const a = ticks.get(i) || []; if (!a.length || a.at(-1).time < now) a.push({ time: now, value: q }); if (a.length > 3000) a.shift(); ticks.set(i, a);
  });
  if (!series || chartM !== S.m) return;
  const q = quoteOf(S.m); if (!q || status(S.m) !== "live") return;
  if (chartKind === "line") { series.update({ time: now, value: q }); return; }
  const t = Math.floor(now / 900) * 900;
  if (lastBar && lastBar.time === t) lastBar = { ...lastBar, high: Math.max(lastBar.high, q), low: Math.min(lastBar.low, q), close: q };
  else if (!lastBar || t > lastBar.time) lastBar = { time: t, open: lastBar?.close ?? q, high: q, low: q, close: q };
  else return;
  series.update(lastBar);
}

// ---------- risk scanner ----------
async function scan() {
  $("riskTbl").querySelector("tbody").innerHTML = `<tr><td colspan="7" class="dim">Scanning program accounts…</td></tr>`;
  const accs = await conn.getProgramAccounts(Q.PROGRAM_ID, { filters: [{ dataSize: Q.ACCT_LEN }] });
  const maint = maintBps() / 1e4;
  const rows = accs.map(({ pubkey, account }) => {
    const a = Q.decodeAcct(account.data); const c = Math.max(0, account.lamports - S.rent) / 1e9;
    const priced = a.positions.every((p) => S.prices[p.m]);
    const h = Q.health(c, a.positions, S.prices, S.pool?.maxLev);
    return { pubkey, a, c, h, ratio: h.notional && priced ? h.equity / h.notional : Infinity };
  }).sort((x, y) => x.ratio - y.ratio);
  $("riskTbl").querySelector("tbody").innerHTML = rows.map((r, i) => {
    const liq = r.h.notional && r.ratio < maint && r.a.positions.every((p) => status(p.m) === "live");
    const mine = r.pubkey.equals(S.kr.address);
    const w = isFinite(r.ratio) ? Math.max(3, Math.min(100, (r.ratio / 0.2) * 100)) : 100;
    const col = !isFinite(r.ratio) ? "var(--hair2)" : r.ratio / maint > 3 ? "var(--long)" : r.ratio / maint > 1 ? "#ffd27a" : "var(--short)";
    const held = r.a.positions.map((p) => MK[p.m].sym).join(" · ");
    return `<tr style="animation-delay:${i * 0.03}s"><td><a href="${EXPL(r.pubkey.toBase58(), "address")}" target="_blank">${short(r.pubkey.toBase58())}</a>${mine ? ' <span class="tag l">you</span>' : ""}${held ? `<span class="nm">${esc(held)}</span>` : ""}</td><td>#${r.a.nonce}</td><td>${r.c.toFixed(4)} SOL</td><td>${fmtUsd(r.h.notional, 0)}</td><td>${fmtUsd(r.h.equity)}</td><td><span class="rbar"><i style="width:${w}%;background:${col}"></i></span>${isFinite(r.ratio) ? (r.ratio * 100).toFixed(2) + "%" : "—"}</td><td>${liq ? `<button class="btn sm ember" data-liq="${r.pubkey.toBase58()}">Liquidate</button>` : ""}</td></tr>`;
  }).join("") || `<tr><td colspan="7" class="dim">No accounts yet.</td></tr>`;
  S.scan = new Map(rows.map((r) => [r.pubkey.toBase58(), r.a]));
}

// ---------- events ----------
function setView(v) {
  document.querySelectorAll("#views button").forEach((t) => t.classList.toggle("on", t.dataset.view === v));
  document.querySelectorAll(".view").forEach((s) => s.classList.toggle("on", s.id === "view-" + v));
  const b = document.querySelector(`#views button[data-view="${v}"]`), ind = $("viewInd");
  ind.style.left = b.offsetLeft + 14 + "px"; ind.style.width = b.offsetWidth - 28 + "px";
  if (v === "risk") scan(); if (v === "vault") drawSig();
  if (location.hash.slice(1) !== v) history.replaceState(null, "", v === "trade" ? location.pathname + location.search : "#" + v);
}
$("views").onclick = (e) => { const v = e.target.closest("[data-view]")?.dataset.view; if (v) setView(v); };
$("keyChip").onclick = () => setView("vault");
$("markets").onclick = (e) => { if (e.target.closest("#allMkts")) return openPicker(); const b = e.target.closest("[data-m]"); if (b) selectMarket(+b.dataset.m); };
$("side").onclick = (e) => { const b = e.target.closest("[data-side]"); if (!b) return; S.side = +b.dataset.side; render(); };
$("size").oninput = render;
$("lev").oninput = (e) => {
  const l = +e.target.value; e.target.style.setProperty("--p", (l / maxLevOf(S.m)) * 100 + "%");
  const h = Q.health(collSol(), positions(), S.prices, S.pool?.maxLev);
  $("size").value = Math.max(0, Math.floor(h.equity * l)); render();
};
$("lev").onchange = () => $("lev").blur();
$("btabs").onclick = (e) => {
  const b = e.target.closest("[data-b]"); if (!b) return;
  document.querySelectorAll("#btabs button").forEach((x) => x.classList.toggle("on", x === b));
  document.querySelectorAll(".bview").forEach((x) => x.classList.toggle("on", x.id === "b-" + b.dataset.b));
};
$("connect").onclick = () => connect().catch((e) => toast(parseErr(e), true));
$("submit").onclick = () => {
  if (!S.acct) return $("depositBtn").click();
  const m = MK[S.m], px = S.prices[S.m], size = +$("size").value;
  if (!px || !size) return;
  if (size > capLeft(S.m, S.side)) return toast(`The pool can take at most ${fmtUsd(Math.floor(capLeft(S.m, S.side)), 0)} more ${S.side > 0 ? "long" : "short"} on ${m.sym} right now`, true);
  const qty = (size / px) * S.side * (m.invert ? -1 : 1);
  runSigned(3, { market: S.m, qty, limitPx: px * (1 + 0.01 * Math.sign(qty)) }, `${S.side > 0 ? "Long" : "Short"} ${fmtUsd(size, 0)} ${m.sym}`);
};
$("posTbl").onclick = (e) => {
  const i = e.target.dataset?.close; if (i == null) return;
  const p = positions().find((x) => x.m === +i), px = S.prices[+i];
  runSigned(3, { market: +i, qty: -p.qty, limitPx: px * (1 + 0.01 * Math.sign(-p.qty)) }, `Close ${MK[+i].sym}`);
};
$("depositBtn").onclick = async () => {
  const v = await ask(S.acct ? "Deposit SOL" : "Open your vault", S.acct ? "Send SOL collateral from your wallet into your vault. Trading after this is gas-free." : "Creates your margin account at PDA(\"acct3\", root₀) and deposits collateral. Your wallet pays, but never controls the account.", "0.5", "SOL");
  const amt = Math.round(+v * LAMPORTS_PER_SOL); if (!amt || amt < 0) return;
  if (!(await ensureSaved())) return toast("Set a passphrase to open your vault", true);
  S.busy = true; render();
  try {
    if (!S.walletPk) await connect();
    const ix = S.acct ? SystemProgram.transfer({ fromPubkey: S.walletPk, toPubkey: S.kr.address, lamports: amt }) : Q.ixOpen(S.walletPk, S.kr.root0, amt);
    await sendTx([ix], S.acct ? "Deposit" : "Open vault");
    toast(`Deposited ${v} SOL`);
  } catch (e) { toast(parseErr(e), true); }
  S.busy = false; refresh();
};
$("withdrawBtn").onclick = async () => {
  if (!S.walletPk) await connect();
  const max = collSol();
  const v = await ask("Withdraw SOL", `Signed with your next one-time key and sent to ${short(S.walletPk.toBase58())}. Available: ${(Math.floor(max * 1e4) / 1e4).toFixed(4)} SOL, minus margin your open positions need.`, (Math.floor(max * 1e4) / 1e4).toFixed(4), "SOL");
  const amt = Math.floor(+v * LAMPORTS_PER_SOL); if (!amt) return;
  runSigned(4, { lamports: amt, dest: S.walletPk }, `Withdraw ${(+v).toFixed(4)} SOL`);
};
// one-time backup for vaults made before the 24 words existed; hidden for good once done
$("revealSeed").onclick = async () => {
  const v = savedVault(); if (!v || v.words) return;
  if (!(await unlock()) || !(await backupWords(S.seed))) return;
  ls.set(VAULT, JSON.stringify({ ...savedVault(), words: 1 })); render(); toast("Backed up. The words won't be shown again.");
};
$("lockBtn").onclick = async () => { if (S.busy) return toast("Wait for the current order to settle", true); if (S.seed && S.saved) { lock(); toast("Vault locked"); } else if (!S.saved) protect(); else unlock(); };
$("passBtn").onclick = async () => { if (!(await unlock())) return; if (await protect(S.seed, S.kr, "", false)) toast("Passphrase changed"); };
$("exportSeed").onclick = async () => {
  if (!(await ensureSaved())) return;
  // the backup is the encrypted vault: useless without the passphrase
  const blob = new Blob([JSON.stringify({ shorproof: 1, ...savedVault(), program: CONFIG.programId, cluster: CONFIG.cluster }, null, 2)], { type: "application/json" });
  const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = `shorproof-vault-${short(S.kr.address.toBase58())}.json`; a.click();
};
$("importSeed").onclick = async () => { if (S.busy) return;
  const v = await ask("Restore your vault", "Type or paste your 24 words, in order. A backup file or a 64-character hex seed also works. This replaces the vault in this browser.", "");
  if (!v) return;
  let seed;
  if (looksLikeWords(v)) { try { seed = await wordsToSeed(v); } catch (e) { return toast(e.message, true); } }
  if (!seed) try {
    const j = JSON.parse(v);
    if (j?.ct) { const p = await askPass("Backup passphrase", "Enter the passphrase this backup was saved with."); if (p == null) return; seed = await openSeed(j, p); }
    else if (j?.seed) seed = unhex(j.seed);
  } catch (e) { if (e.message === "Wrong passphrase") return toast(e.message, true); }
  if (!seed && /^[0-9a-fA-F]{64}$/.test(v)) seed = unhex(v.toLowerCase());
  if (!seed) return toast("That's not 24 words, a backup file or a 64-character seed", true);
  const kr = Q.keyring(seed);
  if (!(await protect(seed, kr, "Protect the restored vault on this device. ", false, true))) return;
  useKeyring(kr, seed); refresh(); toast("Vault restored");
};
$("newSeed").onclick = async () => { if (S.busy) return;
  if (S.acct && S.acctLamports > S.rent) {
    const v = await ask("Replace this vault?", "This vault still holds funds. Make sure you have its 24 words, or they're gone for good. Type REPLACE to continue.", "");
    if (v !== "REPLACE") return;
  }
  const seed = crypto.getRandomValues(new Uint8Array(32)), kr = Q.keyring(seed);
  if (S.saved && !(await protect(seed, kr, "Protect your new vault. "))) return;
  useKeyring(kr, seed); refresh(); toast("New vault created");
};
$("scan").onclick = scan;
$("riskTbl").onclick = async (e) => {
  const k = e.target.dataset?.liq; if (!k) return;
  try {
    if (!S.walletPk) await connect();
    const a = S.scan.get(k), idxs = Q.neededMarkets(a.positions);
    await sendPriced(idxs, [Q.computeIx(400_000), Q.ixLiquidate(S.walletPk, new PublicKey(k), idxs)], "Liquidate");
    toast("Liquidated. The bonus went to your wallet.");
  } catch (err) { toast(parseErr(err), true); }
  scan(); refresh();
};

// ---------- boot ----------
initSeed();
if (S.legacy) setTimeout(() => protect(S.seed, S.kr, "Vaults are now encrypted on your device. Set a passphrase to protect this one. "), 1200);
const qm = MK.findIndex((m) => m.sym === new URLSearchParams(location.search).get("m"));
if (qm >= 0) S.m = qm;
render();
setView(["vault", "risk"].includes(location.hash.slice(1)) ? location.hash.slice(1) : "trade");
addEventListener("resize", () => setView(document.querySelector("#views button.on").dataset.view));
document.fonts?.ready.then(() => setView(document.querySelector("#views button.on").dataset.view));
refreshPrices().then(loadChart);
refresh().catch((e) => toast("RPC error: " + parseErr(e), true));
refreshMarkets().catch(() => {});
// markets.js "live" flags are a build-time snapshot; ask the proxy what the key can read now.
fetch(`${CONFIG.priceApi}?entitled=1&ids=${[...new Set(MK.map((m) => m.feed))].join(",")}`).then((r) => r.json()).then((j) => {
  const yes = new Set(j.entitled || []), no = new Set(j.denied || []);
  MK.forEach((m) => { if (yes.has(m.feed)) m.live = true; else if (no.has(m.feed)) m.live = false; });
  refreshPrices();
}).catch(() => {});
setInterval(refreshPrices, 2500);
setInterval(() => refresh().catch(() => {}), 6000);
setInterval(() => refreshMarkets().catch(() => {}), 20000);
const p0 = provider();
if (p0?.isConnected && p0.publicKey) connect().catch(() => {});
