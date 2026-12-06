# shorproof: post-quantum perps on Solana

**Perpetual futures where your margin account is owned by a hash-based Winternitz key, not ed25519.**
The program verifies every order's one-time signature itself, using the `sol_keccak256` syscall. A quantum computer that breaks ed25519 still can't move your collateral or positions, because ed25519 only pays gas.

Live: https://www.shorproof.net (landing) · https://www.shorproof.net/app (trade, devnet) · Code: https://github.com/retrojew/shorproof · Program: [`BtR8pVsozjXtoWL7h9WxCTDWKAtWUViK89jhrdksu6Hi`](https://explorer.solana.com/address/BtR8pVsozjXtoWL7h9WxCTDWKAtWUViK89jhrdksu6Hi?cluster=devnet)

## Why

On Solana your address *is* your ed25519 public key. Shor's algorithm turns a public key into its private key, so on Q-Day every ed25519-only account is open to whoever owns the machine. Perp venues hold leveraged collateral for months. Shorproof moves custody of that collateral onto hash-based signatures today, without waiting for a protocol-level change.

## How it works

| Piece | Detail |
|---|---|
| Seed | 32 random bytes, stored only encrypted (AES-256-GCM, key from your passphrase via PBKDF2-SHA256, 600k rounds). Passphrases need 12+ characters and pass a strength check (common passwords refused). It is decrypted in memory to sign and locks after 15 min idle. Symmetric crypto stays safe against quantum attacks. Backups are the encrypted file |
| One-time key `k` | 30 chains × 24-byte keccak values. Winternitz w=256: 28 message digits plus a 16-bit checksum |
| Public key | Each chain hashed 255 times; the account stores only the 32-byte root |
| Account | `PDA("acct3", root₀)`, up to 8 open positions. No ed25519 key owns it |
| Signed message | `keccak("QDAY/v1" ‖ program ‖ account ‖ nonce ‖ op ‖ payload ‖ next_root ‖ [withdraw dest])[..28]` |
| Signature | 720 bytes; a signed order is about 1,054 bytes as a v0 transaction (Solana's limit is 1,232) |
| On-chain verify | About 4,000 keccak syscalls, about 650k CU (worst case under 1.2M) |
| Rotation | Each signed op commits to `next_root`, and the program moves to that key |

**One-time-key safety.** A WOTS key that signs two different messages can be forged.
- Once a signature verifies, the program rotates the key **even if the order is rejected** (slippage, margin, stale oracle). It logs the rejection and returns success, so the one-time key is never left half-spent.
- The web app saves a signed instruction before broadcasting it. If it doesn't land, the app re-sends those exact bytes and refuses to sign anything else with that key.

## Perp engine

**17 markets live, 170 listed.** Each market is its own `PDA("mkt", idx)` listed by the admin. The app shows only markets the deployment's Pyth Pro key can price (checked every 10 minutes), so the rest switch on as soon as their feeds are licensed. Live today: BTC, ETH, SOL, JitoSOL, BNB, XRP, DOGE, HYPE, PYTH, EUR/USD, USD/JPY, USD/CNH, gold, silver, VOO, QQQ, TSLA. The full listing:

| Class | Markets | Max leverage |
|---|---|---|
| Crypto | top 100 by market cap (no stablecoins, wrapped or staked tokens) | 20× BTC/ETH/SOL-tier, 10× top 20, 5× rest |
| FX | EUR, GBP, AUD, NZD, JPY, CHF, CAD, CNH vs USD | 20× |
| Metals, oil | gold, silver, platinum, WTI, Brent | 10–15× |
| Indices | S&P 500, Dow 30, DXY, SPY, QQQ, DIA, IWM | 15× |
| US equities | 48 large caps (AAPL, NVDA, TSLA, COIN, MSTR…) | 5× |

`scripts/markets.mjs` builds the list from Pyth's feed catalog and CoinGecko's ranking. USD/xxx pairs are stored inverted, so PnL always settles in USD; the UI shows the usual quote.

**Prices: Pyth Pro (Lazer), verified on-chain.**
- Each order goes out as two transactions signed together. The first posts signed Pyth Pro prices (an ed25519 precompile instruction, then `post_prices`, which checks the Pyth signer through the instructions sysvar). The second is the WOTS-signed order. Posting is permissionless, and a market's price only moves forward in time.
- Orders need prices under 15 s old, and markets whose session is closed (FX, metals and stocks at the weekend) refuse new trades.
- The Pyth Pro key stays server-side in a Vercel edge function (`web/api/prices.js`, env `PYTH_PRO_KEY`).

**Gas-free trading.** Shorproof pays network fees through a relay (`web/api/relay.js`, env `RELAYER_KEY`), so trading, closing and withdrawing need no wallet, only hash keys. The relay key is only the fee payer and can't change an order: the WOTS signature covers market, size, limit and withdrawal address. Before paying for anything it checks the order's WOTS signature against the vault's current on-chain key, so only real vault owners can spend its SOL. It only relays price posts and WOTS-signed ops, never lets an instruction touch its own account, refuses priority fees and extra ed25519 signatures, simulates every transaction first (a failing one costs nothing) and rate-limits per IP. A trade costs the relay about 0.000015 SOL. Users still need SOL to deposit collateral.

**Risk**
- Cross-margin with SOL collateral. Initial margin uses each market's own leverage cap; 2.5% maintenance, 0.10% fee. A signed limit price guards slippage.
- A pool is counterparty to every trade (Jupiter-Perps style). Net open interest per market is capped at a per-tier share of the pool.
- Permissionless liquidation with a 0.5%-of-notional bonus. The UI has a live scanner over all accounts.

### Instructions

| op | name | auth |
|---|---|---|
| 0 | init / update pool | admin (ed25519) |
| 1 | list / update market | admin (ed25519) |
| 2 | open account (+ deposit) | anyone pays; account bound to root₀ |
| 3 | trade `{market, qty_delta, limit_px}` | **WOTS** |
| 4 | withdraw `{lamports}` to signed destination | **WOTS** |
| 5 | liquidate | permissionless |
| 6 | rotate key | **WOTS** |
| 7 | post Pyth Pro prices | permissionless (Pyth signature) |

Deposits are plain system transfers to the account PDA.

## Tested

`scripts/e2e.mjs` runs on devnet or a local validator: open a vault, long SOL, a forged signature (rejected), an impossible limit (rejected, key rotated anyway), a second position in BTC, USD/JPY and gold (rejected while their sessions are closed), close everything, then withdraw. `cargo test` covers the WOTS round trip and parses a real Pyth Pro payload.

## Run

```bash
# program (Agave 2.x+ toolchain)
cd program && cargo build-sbf && solana program deploy target/deploy/qday_perps.so
# pool, markets and the lookup table (idempotent)
npm i && node scripts/markets.mjs lazer-symbols.json coingecko-top250.json   # optional: rebuild the list
PYTH_PRO_KEY=... node scripts/setup.mjs ~/.config/solana/id.json
PYTH_PRO_KEY=... node scripts/e2e.mjs ~/.config/solana/id.json
# web: deploy web/ to Vercel with PYTH_PRO_KEY set
```

## Honest limits

- Holding a position in a market whose session is closed (FX, metals and stocks at the weekend) blocks new orders on the whole account until it reopens, because margin needs a fresh price for every held market.

- Only the markets you hold (plus SOL, which prices collateral) are priced in each order, so a stale feed elsewhere never blocks you.
- Devnet, not audited.
- The current Pyth Pro key licenses 17 of the 170 listed feeds; the other markets stay hidden until it covers them.
- 24-byte chains give about 192-bit classical and about 96-bit quantum preimage security. That's a deliberate trade-off to fit Solana's transaction size limit.
- The pool admin, the oracle and the validators are still ed25519. Shorproof protects *user custody*, not the whole chain.
- No funding rate and no LP shares yet. The pool is seeded by the deployer.

Built during the Solana Perps & Prediction Markets hackathon (Dec 2026). Open-source dependencies: `solana-program`, `@solana/web3.js`, Pyth Pro, `@noble/hashes`, `lightweight-charts`.
