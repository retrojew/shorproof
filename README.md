# QDAY: post-quantum perps on Solana

**Perpetual futures where your margin account is owned by a hash-based Winternitz key, not ed25519.**
The program verifies every order's one-time signature itself, using the `sol_keccak256` syscall. A quantum computer that breaks ed25519 still can't move your collateral or positions, because ed25519 only pays gas.

Live: https://qday-perps.vercel.app (landing) · https://qday-perps.vercel.app/app (trade, devnet) · Code: https://github.com/retrojew/qday · Program: [`BtR8pVsozjXtoWL7h9WxCTDWKAtWUViK89jhrdksu6Hi`](https://explorer.solana.com/address/BtR8pVsozjXtoWL7h9WxCTDWKAtWUViK89jhrdksu6Hi?cluster=devnet)

## Why

On Solana your address *is* your ed25519 public key. Shor's algorithm turns a public key into its private key, so on Q-Day every ed25519-only account is open to whoever owns the machine. Perp venues hold leveraged collateral for months. QDAY moves custody of that collateral onto hash-based signatures today, without waiting for a protocol-level change.

## How it works

| Piece | Detail |
|---|---|
| Seed | 32 random bytes, kept in the browser (backup/export in the "Quantum Vault" tab) |
| One-time key `k` | 30 chains × 24-byte keccak values. Winternitz w=256: 28 message digits plus a 16-bit checksum |
| Public key | Each chain hashed 255 times; the account stores only the 32-byte root |
| Account | `PDA("acct", root₀)`. No ed25519 key owns it |
| Signed message | `keccak("QDAY/v1" ‖ program ‖ account ‖ nonce ‖ op ‖ payload ‖ next_root ‖ [withdraw dest])[..28]` |
| Signature | 720 bytes; whole transaction is 1,145 bytes (Solana's limit is 1,232) |
| On-chain verify | About 4,000 keccak syscalls, about 650k CU (worst case under 1.2M) |
| Rotation | Each signed op commits to `next_root`, and the program moves to that key |

**One-time-key safety.** A WOTS key that signs two different messages can be forged.
- Once a signature verifies, the program rotates the key **even if the order is rejected** (slippage, margin, stale oracle). It logs the rejection and returns success, so the one-time key is never left half-spent.
- The web app saves a signed instruction before broadcasting it. If it doesn't land, the app re-sends those exact bytes and refuses to sign anything else with that key.

## Perp engine

- 12 perps (SOL, BTC, ETH, HYPE, JUP, BONK, WIF, JTO, PYTH, RAY, DOGE, SUI) priced from Pyth pull-oracle `PriceUpdateV2` accounts. The program checks the owner, Full verification and the feed id, so any fresh update account works. Prices are normalised to 1e-12 USD so sub-cent assets like BONK keep full precision. Signed orders carry all 12 oracle accounts, so they're sent as v0 transactions through an address lookup table (`scripts/alt.mjs`): about 1,075 of 1,232 bytes.
- Cross-margin with SOL collateral. Max 20× leverage, 2.5% maintenance, 0.10% fee. Slippage is guarded by a signed limit price.
- A pool is counterparty to every trade (Jupiter-Perps style). Net OI per market is capped at 50% of the pool's value.
- Permissionless liquidation with a 0.5%-of-notional bonus. The UI has a live scanner over all accounts.

### Instructions

| op | name | auth |
|---|---|---|
| 0 | init / update pool | admin (ed25519) |
| 2 | open account (+ deposit) | anyone pays; account bound to root₀ |
| 3 | trade `{market, qty_delta, limit_px}` | **WOTS** |
| 4 | withdraw `{lamports}` to signed destination | **WOTS** |
| 5 | liquidate | permissionless |
| 6 | rotate key | **WOTS** |

Deposits are plain system transfers to the account PDA.

## Tested

`scripts/e2e.mjs` (devnet or a local validator with cloned Pyth accounts):

```
✓ init pool                 CU=14121
✓ open account (0.05 SOL)   CU=5111
✓ long 0.5 SOL              CU=655583  size=1145B
✓ forged signature rejected
✓ long w/ impossible limit  CU=567841  → op rejected, key rotated anyway
✓ close 0.5 SOL             CU=693847
✓ withdraw 0.049 SOL        CU=652964
```

`scripts/liqtest.mjs` shows that a healthy account can't be liquidated and that an underwater one is closed out by a third party. `cargo test` covers the WOTS round trip.

## Run

```bash
# program (Agave 2.x+ toolchain)
cd program && cargo build-sbf && solana program deploy target/deploy/qday_perps.so
# init pool + full flow
npm i && node scripts/e2e.mjs ~/.config/solana/id.json 2   # 2 = SOL to seed the pool
# web (static)
npx http-server web     # or deploy web/ to Vercel
```

## Honest limits

- Only the oracles for markets you hold (plus SOL, which prices collateral) are read, so a stale feed elsewhere never blocks you.
- Devnet, not audited. Oracle staleness is set to 24 h because devnet Pyth feeds update rarely; mainnet would use about 30 s.
- 24-byte chains give about 192-bit classical and about 96-bit quantum preimage security. That's a deliberate trade-off to fit Solana's transaction size limit.
- The pool admin, the oracle and the validators are still ed25519. QDAY protects *user custody*, not the whole chain.
- No funding rate and no LP shares yet. The pool is seeded by the deployer.

Built during the Solana Perps & Prediction Markets hackathon (Dec 2026). Open-source dependencies: `solana-program`, `@solana/web3.js`, `@noble/hashes`, `lightweight-charts`.
