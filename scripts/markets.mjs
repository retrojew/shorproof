// Build web/markets.js: the curated listing (top-100 crypto, FX majors, metals, oil, indices,
// large-cap US equities) with Pyth Pro feed ids and risk tiers.
// usage: node scripts/markets.mjs <lazer-symbols.json> <coingecko-markets.json>
import fs from "node:fs";
const [symsFile, cgFile] = process.argv.slice(2);
const all = JSON.parse(fs.readFileSync(symsFile)).filter((x) => x.state === "stable");
const by = new Map(all.map((x) => [x.symbol, x]));
const cg = JSON.parse(fs.readFileSync(cgFile));
const CLS = { crypto: 0, fx: 1, metal: 2, commodity: 3, index: 4, equity: 5 };
const out = [];
const add = (symbol, sym, name, cls, lev, skew, invert = false) => {
  const f = by.get(symbol); if (!f) return console.error("missing", symbol);
  if (out.some((m) => m.feed === f.pyth_lazer_id)) return;
  out.push({ sym, name, cls, feed: f.pyth_lazer_id, lev, skew, invert, cb: cls === "crypto" ? sym : null });
};
// crypto: market 0 must be SOL (it prices collateral)
add("Crypto.SOL/USD", "SOL", "Solana", "crypto", 20, 3000);
const skip = /^(usdt|usdc|usde|usds|dai|fdusd|pyusd|usd1|usdtb|rlusd|bfusd|usdf|usd0|susde|susds|buidl|usyc|xaut|paxg|ousg|usdy|eurc|eurcv|gho|frax|usx|ausd|usdd|tusd|usdg|usdx|lusd|crvusd|usdb|dola|wbtc|weth|steth|wsteth|weeth|cbbtc|jitosol|msol|lbtc|solvbtc|rseth|ezeth|bnsol|wbeth|reth|meth|tbtc|clbtc|bsol|stx|leo|okb|bgb|gt|kcs|htx|cro|wbt|u|cash)$/i;
let n = 1;
for (const c of cg) {
  if (n >= 100) break;
  if (skip.test(c.symbol) || /wrapped|bridged|staked|binance-peg|usd/i.test(c.id + c.name) && !/^(sol)$/i.test(c.symbol)) continue;
  const s = c.symbol.toUpperCase();
  if (!by.has(`Crypto.${s}/USD`) || s === "SOL") continue;
  // symbol clashes: Pyth's description must mention the coin's name
  const desc = by.get(`Crypto.${s}/USD`).description.toLowerCase().replace(/[^a-z0-9]/g, "");
  const word = c.name.toLowerCase().split(/[\s.-]+/)[0].replace(/[^a-z0-9]/g, "");
  if (!desc.includes(word) && !desc.includes(c.id.replace(/-/g, ""))) { console.error("name mismatch, skipped", s, c.name, "vs", desc); continue; }
  const r = c.market_cap_rank;
  add(`Crypto.${s}/USD`, s, c.name, "crypto", r <= 3 ? 20 : r <= 20 ? 10 : 5, r <= 3 ? 3000 : r <= 20 ? 1500 : 750);
  n++;
}
// FX majors (USD/xxx pairs are inverted on-chain so PnL settles in USD)
for (const [p, name, inv] of [["EUR/USD", "Euro"], ["GBP/USD", "British pound"], ["AUD/USD", "Australian dollar"], ["NZD/USD", "New Zealand dollar"], ["USD/JPY", "Japanese yen", 1], ["USD/CHF", "Swiss franc", 1], ["USD/CAD", "Canadian dollar", 1], ["USD/CNH", "Offshore yuan", 1]])
  add(`FX.${p}`, p, name, "fx", 20, 2000, !!inv);
add("Metal.XAU/USD", "XAU", "Gold", "metal", 15, 2000);
add("Metal.XAG/USD", "XAG", "Silver", "metal", 10, 1500);
add("Metal.XPT/USD", "XPT", "Platinum", "metal", 10, 1000);
add("Commodities.Index.WTI1M/USD", "WTI", "WTI crude oil", "commodity", 10, 1000);
add("Commodities.Index.BRENT1M/USD", "BRENT", "Brent crude oil", "commodity", 10, 1000);
add("Equity.Index.US500/USD", "US500", "S&P 500 index", "index", 15, 2000);
add("Equity.Index.US30/USD", "US30", "Dow Jones 30 index", "index", 15, 2000);
add("FX.USDXY", "DXY", "US dollar index", "index", 15, 1500);
for (const [s, name] of [["SPY", "S&P 500 ETF"], ["QQQ", "Nasdaq-100 ETF"], ["DIA", "Dow Jones ETF"], ["IWM", "Russell 2000 ETF"]]) add(`Equity.US.${s}/USD`, s, name, "index", 15, 2000);
const eqs = "AAPL MSFT NVDA GOOGL AMZN META TSLA AVGO JPM V LLY WMT ORCL MA NFLX XOM COST UNH HD PG JNJ BAC ABBV KO AMD PLTR CRM MCD CSCO IBM GS INTC UBER COIN MSTR HOOD DIS PEP ADBE QCOM TXN MU SHOP ARM CRWD PYPL NKE BA".split(" ");
for (const s of eqs) add(`Equity.US.${s}/USD`, s, by.get(`Equity.US.${s}/USD`)?.description.replace(/ \/ US DOLLAR$/i, ""), "equity", 5, 1000);
// added after the first listing (indices are on-chain ids, so new markets go last)
const late = [["Equity.US.VOO/USD", "VOO", "Vanguard S&P 500 ETF", "index", 15, 2000], ["Crypto.JITOSOL/USD", "JITOSOL", "Jito staked SOL", "crypto", 10, 1500]];
const tidy = (n) => n.replace(/ \/ US DOLLAR$/i, "").replace(/\b(INC|CORP|CO|LTD|PLC|CLASS [A-Z]|COM|HOLDINGS?|GROUP|N\.V\.|S\.A\.)\b\.?,?/gi, "").replace(/[,.]+\s*$/, "").replace(/\s+/g, " ").trim()
  .replace(/\b([A-Z])([A-Z]+)\b/g, (w, a, b) => (w.length > 3 ? a + b.toLowerCase() : w));
for (const m of out) if (m.cls === "equity") m.name = tidy(m.name || m.sym);
for (const a of late) add(...a);
// live = this deployment's Pyth Pro key can fetch signed prices for the feed (PYTH_PRO_KEY)
if (process.env.PYTH_PRO_KEY) {
  let i = 0;
  const probe = async () => { while (i < out.length) { const m = out[i++];
    const r = await fetch("https://pyth-lazer.dourolabs.app/v1/latest_price", { method: "POST", headers: { Authorization: "Bearer " + process.env.PYTH_PRO_KEY, "content-type": "application/json" },
      body: JSON.stringify({ priceFeedIds: [m.feed], properties: ["price", "exponent"], formats: [], channel: "fixed_rate@200ms" }) });
    m.live = r.ok; } };
  await Promise.all(Array.from({ length: 8 }, probe));
}
fs.writeFileSync("web/markets.js", `// Generated by scripts/markets.mjs — market index = on-chain market id. cls: ${JSON.stringify(CLS)}\nexport const MARKETS = ${JSON.stringify(out.map((m) => ({ ...m, cls: CLS[m.cls] })))};\n`);
const c = {}; out.forEach((m) => (c[m.cls] = (c[m.cls] || 0) + 1));
console.log(out.length, c, out.filter((m) => m.cls === "crypto").map((m) => m.sym).join(" "));
