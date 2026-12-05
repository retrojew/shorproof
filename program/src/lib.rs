//! QDAY Perps — post-quantum perpetual futures on Solana.
//!
//! Every margin account is owned by a hash-based Winternitz one-time key (WOTS, w = 256,
//! 24-byte keccak chains), not by an ed25519 key. The program verifies the WOTS signature
//! itself with the keccak syscall, so a quantum computer that breaks ed25519 cannot move
//! collateral or positions: ed25519 is only used to pay transaction fees.
//!
//! Each signature reveals part of its one-time key, so every signed instruction commits to
//! the NEXT key (`next_root`) and the program rotates the account to it. Once a signature
//! verifies, the key rotates even if the trade itself is rejected (slippage, margin), so a
//! one-time key is never left half-used on chain.
//!
//! Markets are priced by Pyth pull-oracle accounts (PriceUpdateV2, Full verification).
//! Collateral is SOL; PnL is in USD and settled in SOL at the oracle price against a pool
//! that is counterparty to every trade (Jupiter-Perps-style).

use solana_program::{
    account_info::{next_account_info, AccountInfo},
    clock::Clock,
    entrypoint,
    entrypoint::ProgramResult,
    keccak,
    msg,
    program::{invoke, invoke_signed},
    program_error::ProgramError,
    pubkey,
    pubkey::Pubkey,
    rent::Rent,
    system_instruction, system_program,
    sysvar::Sysvar,
};

entrypoint!(process_instruction);

const PYTH_RECEIVER: Pubkey = pubkey!("rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ");
const DOMAIN: &[u8] = b"QDAY/v1";

pub const MARKETS: usize = 12; // market 0 is SOL, which also prices collateral
/// Prices are normalised to 1e-12 USD so sub-cent assets (BONK) keep precision.
const PX: i128 = 1_000_000_000_000;

// ---- WOTS parameters ----
pub const N: usize = 24; // bytes per chain element
pub const MSG_DIGITS: usize = 28; // 224-bit message digest
pub const CHAINS: usize = MSG_DIGITS + 2; // + 16-bit checksum
pub const SIG_LEN: usize = CHAINS * N; // 720 bytes

// ---- pool layout ----
const POOL_TAG: u8 = 7;
const P_BUMP: usize = 1;
const P_ADMIN: usize = 2;
const P_FEE: usize = 34;
const P_MAXLEV: usize = 36;
const P_MAINT: usize = 38;
const P_LIQ: usize = 40;
const P_STALE: usize = 42;
const P_FEEDS: usize = 46;
const P_LONG: usize = P_FEEDS + 32 * MARKETS;
const P_SHORT: usize = P_LONG + 8 * MARKETS;
const P_FEES: usize = P_SHORT + 8 * MARKETS;
const P_TRADES: usize = P_FEES + 8;
const P_VOLUME: usize = P_TRADES + 8;
pub const POOL_LEN: usize = P_VOLUME + 8;
const POOL_V1_LEN: usize = 214; // 3-market layout, migrated in place by init_pool

// ---- account layout ----
const ACCT_TAG: u8 = 10;
const ACCT_SEED: &[u8] = b"acct2";
const A_BUMP: usize = 1;
const A_ID: usize = 2;
const A_ROOT: usize = 34;
const A_NONCE: usize = 66;
const A_POS: usize = 74; // MARKETS x (qty i64, entry i64)
const A_RPNL: usize = A_POS + 16 * MARKETS;
pub const ACCT_LEN: usize = A_RPNL + 8;

// ---- errors ----
#[repr(u32)]
enum E {
    BadData = 6000,
    BadAccount,
    BadOracle,
    StaleOracle,
    BadSignature,
    Slippage,
    Margin,
    PoolLiquidity,
    SkewCap,
    NotLiquidatable,
    Unauthorized,
    Math,
}
impl From<E> for ProgramError {
    fn from(e: E) -> Self {
        ProgramError::Custom(e as u32)
    }
}

// ---- tiny byte helpers ----
fn rd_u16(d: &[u8], o: usize) -> u16 { u16::from_le_bytes(d[o..o + 2].try_into().unwrap()) }
fn rd_u32(d: &[u8], o: usize) -> u32 { u32::from_le_bytes(d[o..o + 4].try_into().unwrap()) }
fn rd_u64(d: &[u8], o: usize) -> u64 { u64::from_le_bytes(d[o..o + 8].try_into().unwrap()) }
fn rd_i64(d: &[u8], o: usize) -> i64 { i64::from_le_bytes(d[o..o + 8].try_into().unwrap()) }
fn wr_u64(d: &mut [u8], o: usize, v: u64) { d[o..o + 8].copy_from_slice(&v.to_le_bytes()) }
fn wr_i64(d: &mut [u8], o: usize, v: i64) { d[o..o + 8].copy_from_slice(&v.to_le_bytes()) }

fn i64c(v: i128) -> Result<i64, ProgramError> { i64::try_from(v).map_err(|_| E::Math.into()) }
fn u64c(v: i128) -> Result<u64, ProgramError> { u64::try_from(v).map_err(|_| E::Math.into()) }

// ---- WOTS ----
#[inline(always)]
fn chain_step(i: u8, j: u8, x: &[u8; N]) -> [u8; N] {
    let h = keccak::hashv(&[&[i, j], x]).to_bytes();
    let mut o = [0u8; N];
    o.copy_from_slice(&h[..N]);
    o
}

/// Digits = 28 message bytes + 2 checksum bytes (big-endian sum of 255 - d).
pub fn digits(msg28: &[u8]) -> [u8; CHAINS] {
    let mut d = [0u8; CHAINS];
    let mut c: u32 = 0;
    for k in 0..MSG_DIGITS {
        d[k] = msg28[k];
        c += 255 - msg28[k] as u32;
    }
    d[MSG_DIGITS] = (c >> 8) as u8;
    d[MSG_DIGITS + 1] = (c & 0xff) as u8;
    d
}

/// Recompute the public-key root from a signature over `msg28`.
pub fn wots_root(msg28: &[u8], sig: &[u8]) -> [u8; 32] {
    let d = digits(msg28);
    let mut pk = [0u8; SIG_LEN];
    for i in 0..CHAINS {
        let mut x = [0u8; N];
        x.copy_from_slice(&sig[i * N..(i + 1) * N]);
        let mut j = d[i] as u16;
        while j < 255 {
            x = chain_step(i as u8, j as u8, &x);
            j += 1;
        }
        pk[i * N..(i + 1) * N].copy_from_slice(&x);
    }
    keccak::hashv(&[b"QDAY/pk", &pk]).to_bytes()
}

// ---- oracle ----
/// Returns price in 1e-12 USD.
fn read_oracle(ai: &AccountInfo, feed: &[u8], max_stale: u32, now: i64) -> Result<i64, ProgramError> {
    if feed.iter().all(|b| *b == 0) {
        return Err(E::BadOracle.into()); // unlisted market slot
    }
    if ai.owner != &PYTH_RECEIVER {
        return Err(E::BadOracle.into());
    }
    let d = ai.try_borrow_data()?;
    // discriminator(8) write_authority(32) verification_level(1: Full=1)
    if d.len() < 134 || d[40] != 1 {
        return Err(E::BadOracle.into());
    }
    let o = 41;
    if &d[o..o + 32] != feed {
        return Err(E::BadOracle.into());
    }
    let price = rd_i64(&d, o + 32);
    let expo = i32::from_le_bytes(d[o + 48..o + 52].try_into().unwrap());
    let publish = rd_i64(&d, o + 52);
    if price <= 0 {
        return Err(E::BadOracle.into());
    }
    if now - publish > max_stale as i64 {
        return Err(E::StaleOracle.into());
    }
    // normalise to expo -12
    let mut p = price as i128;
    let shift = expo + 12;
    if shift > 0 {
        for _ in 0..shift { p *= 10; }
    } else {
        for _ in 0..(-shift) { p /= 10; }
    }
    if p <= 0 {
        return Err(E::BadOracle.into());
    }
    i64c(p)
}

struct Pool {
    fee_bps: i128,
    max_lev: i128,
    maint_bps: i128,
    liq_bps: i128,
    stale: u32,
    feeds: [[u8; 32]; MARKETS],
}

fn load_pool(program_id: &Pubkey, ai: &AccountInfo) -> Result<Pool, ProgramError> {
    let (pda, _) = Pubkey::find_program_address(&[b"pool"], program_id);
    if ai.key != &pda || ai.owner != program_id {
        return Err(E::BadAccount.into());
    }
    let d = ai.try_borrow_data()?;
    if d.len() != POOL_LEN || d[0] != POOL_TAG {
        return Err(E::BadAccount.into());
    }
    let mut feeds = [[0u8; 32]; MARKETS];
    for m in 0..MARKETS {
        feeds[m].copy_from_slice(&d[P_FEEDS + 32 * m..P_FEEDS + 32 * (m + 1)]);
    }
    Ok(Pool {
        fee_bps: rd_u16(&d, P_FEE) as i128,
        max_lev: rd_u16(&d, P_MAXLEV) as i128,
        maint_bps: rd_u16(&d, P_MAINT) as i128,
        liq_bps: rd_u16(&d, P_LIQ) as i128,
        stale: rd_u32(&d, P_STALE),
        feeds,
    })
}

fn check_acct(program_id: &Pubkey, ai: &AccountInfo) -> Result<(), ProgramError> {
    if ai.owner != program_id || !ai.is_writable {
        return Err(E::BadAccount.into());
    }
    let d = ai.try_borrow_data()?;
    if d.len() != ACCT_LEN || d[0] != ACCT_TAG {
        return Err(E::BadAccount.into());
    }
    let (pda, _) = Pubkey::find_program_address(&[ACCT_SEED, &d[A_ID..A_ID + 32]], program_id);
    if ai.key != &pda {
        return Err(E::BadAccount.into());
    }
    Ok(())
}

// ---- unit conversions: qty 1e-6 base, price 1e-12 USD, usd 1e-6, lamports 1e-9 SOL ----
fn notional(qty: i128, px: i128) -> i128 { qty.abs() * px / PX }
fn pnl(qty: i128, entry: i128, px: i128) -> i128 { qty * (px - entry) / PX }
fn lamports_to_usd(l: i128, sol: i128) -> i128 { l * sol / 1_000_000_000_000_000 }
fn usd_to_lamports(u: i128, sol: i128) -> i128 { u * 1_000_000_000_000_000 / sol }

fn positions(d: &[u8]) -> [(i128, i128); MARKETS] {
    let mut p = [(0i128, 0i128); MARKETS];
    for m in 0..MARKETS {
        p[m] = (rd_i64(d, A_POS + 16 * m) as i128, rd_i64(d, A_POS + 16 * m + 8) as i128);
    }
    p
}

fn free_lamports(ai: &AccountInfo, len: usize) -> Result<i128, ProgramError> {
    let min = Rent::get()?.minimum_balance(len) as i128;
    Ok((ai.lamports() as i128 - min).max(0))
}

fn move_lamports(from: &AccountInfo, to: &AccountInfo, amt: u64) -> ProgramResult {
    if amt == 0 {
        return Ok(());
    }
    **from.try_borrow_mut_lamports()? = from.lamports().checked_sub(amt).ok_or(E::Math)?;
    **to.try_borrow_mut_lamports()? = to.lamports().checked_add(amt).ok_or(E::Math)?;
    Ok(())
}

/// Reads only the oracles that matter: SOL (collateral), `extra`, and markets with a position.
/// A stale feed for a market you don't hold can't block you.
fn prices(pool: &Pool, oracles: &[AccountInfo], now: i64, pos: &[(i128, i128); MARKETS], extra: usize) -> Result<[i128; MARKETS], ProgramError> {
    let mut px = [0i128; MARKETS];
    for m in 0..MARKETS {
        if m != 0 && m != extra && pos[m].0 == 0 {
            continue;
        }
        px[m] = read_oracle(&oracles[m], &pool.feeds[m], pool.stale, now)? as i128;
    }
    Ok(px)
}

/// (equity usd, total notional usd)
fn health(coll_l: i128, pos: &[(i128, i128); MARKETS], px: &[i128; MARKETS]) -> (i128, i128) {
    let mut eq = lamports_to_usd(coll_l, px[0]);
    let mut nt = 0;
    for m in 0..MARKETS {
        eq += pnl(pos[m].0, pos[m].1, px[m]);
        nt += notional(pos[m].0, px[m]);
    }
    (eq, nt)
}

// ---------------------------------------------------------------------------
pub fn process_instruction(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let (&op, rest) = data.split_first().ok_or(E::BadData)?;
    match op {
        0 => init_pool(program_id, accounts, rest),
        2 => open_account(program_id, accounts, rest),
        3 | 4 | 6 => signed(program_id, accounts, data),
        5 => liquidate(program_id, accounts),
        _ => Err(E::BadData.into()),
    }
}

/// op 0: create or (admin) update pool params.
/// data: fee_bps u16, max_lev u16, maint_bps u16, liq_bps u16, max_staleness u32, feeds [MARKETS][32]
/// A pool on the old 3-market layout is grown in place; its fee/trade/volume stats carry over.
fn init_pool(program_id: &Pubkey, accounts: &[AccountInfo], d: &[u8]) -> ProgramResult {
    let it = &mut accounts.iter();
    let admin = next_account_info(it)?;
    let pool = next_account_info(it)?;
    let sys = next_account_info(it)?;
    if !admin.is_signer || d.len() != 12 + 32 * MARKETS || sys.key != &system_program::ID {
        return Err(E::BadData.into());
    }
    let (pda, bump) = Pubkey::find_program_address(&[b"pool"], program_id);
    if pool.key != &pda {
        return Err(E::BadAccount.into());
    }
    let mut carry = [0u64; 3]; // fees, trades, volume
    if pool.owner == program_id {
        let len = pool.data_len();
        {
            let pd = pool.try_borrow_data()?;
            if &pd[P_ADMIN..P_ADMIN + 32] != admin.key.as_ref() {
                return Err(E::Unauthorized.into());
            }
            if len == POOL_V1_LEN {
                for (i, o) in [190usize, 198, 206].iter().enumerate() {
                    carry[i] = rd_u64(&pd, *o);
                }
            } else if len == POOL_LEN {
                for (i, o) in [P_FEES, P_TRADES, P_VOLUME].iter().enumerate() {
                    carry[i] = rd_u64(&pd, *o);
                }
            } else {
                return Err(E::BadAccount.into());
            }
        }
        if len != POOL_LEN {
            // migrate: every position on the old layout must be closed
            {
                let pd = pool.try_borrow_data()?;
                if pd[142..190].iter().any(|b| *b != 0) {
                    return Err(E::BadAccount.into());
                }
            }
            let need = Rent::get()?.minimum_balance(POOL_LEN).saturating_sub(Rent::get()?.minimum_balance(len));
            invoke(&system_instruction::transfer(admin.key, pool.key, need), &[admin.clone(), pool.clone(), sys.clone()])?;
            pool.realloc(POOL_LEN, true)?;
            msg!("qday: pool migrated to {} markets", MARKETS);
        }
        let mut pd = pool.try_borrow_mut_data()?;
        let keep_oi = len == POOL_LEN;
        if !keep_oi {
            pd[P_FEEDS..].fill(0);
        }
    } else {
        let rent = Rent::get()?.minimum_balance(POOL_LEN);
        invoke_signed(
            &system_instruction::create_account(admin.key, pool.key, rent, POOL_LEN as u64, program_id),
            &[admin.clone(), pool.clone(), sys.clone()],
            &[&[b"pool", &[bump]]],
        )?;
    }
    let max_lev = rd_u16(d, 2);
    let maint = rd_u16(d, 4);
    if max_lev == 0 || max_lev > 50 || maint == 0 || (maint as u32) * (max_lev as u32) >= 10_000 {
        return Err(E::BadData.into());
    }
    let mut pd = pool.try_borrow_mut_data()?;
    pd[0] = POOL_TAG;
    pd[P_BUMP] = bump;
    pd[P_ADMIN..P_ADMIN + 32].copy_from_slice(admin.key.as_ref());
    pd[P_FEE..P_FEE + 12].copy_from_slice(&d[..12]);
    // a listed market can't be delisted or swapped while it has open interest
    for m in 0..MARKETS {
        let new_feed = &d[12 + 32 * m..12 + 32 * (m + 1)];
        let oi = rd_u64(&pd, P_LONG + 8 * m) | rd_u64(&pd, P_SHORT + 8 * m);
        if oi != 0 && &pd[P_FEEDS + 32 * m..P_FEEDS + 32 * (m + 1)] != new_feed {
            return Err(E::BadData.into());
        }
        pd[P_FEEDS + 32 * m..P_FEEDS + 32 * (m + 1)].copy_from_slice(new_feed);
    }
    wr_u64(&mut pd, P_FEES, carry[0]);
    wr_u64(&mut pd, P_TRADES, carry[1]);
    wr_u64(&mut pd, P_VOLUME, carry[2]);
    msg!("qday: pool configured");
    Ok(())
}

/// op 2: open a PQ margin account. data: root0 [32], deposit u64.
/// The account address is PDA("acct2", root0) — derived from the first WOTS public key.
fn open_account(program_id: &Pubkey, accounts: &[AccountInfo], d: &[u8]) -> ProgramResult {
    let it = &mut accounts.iter();
    let payer = next_account_info(it)?;
    let acct = next_account_info(it)?;
    let sys = next_account_info(it)?;
    if !payer.is_signer || d.len() != 40 || sys.key != &system_program::ID {
        return Err(E::BadData.into());
    }
    let root = &d[..32];
    let deposit = rd_u64(d, 32);
    let (pda, bump) = Pubkey::find_program_address(&[ACCT_SEED, root], program_id);
    if acct.key != &pda || acct.owner == program_id {
        return Err(E::BadAccount.into());
    }
    let rent = Rent::get()?.minimum_balance(ACCT_LEN);
    invoke_signed(
        &system_instruction::create_account(payer.key, acct.key, rent + deposit, ACCT_LEN as u64, program_id),
        &[payer.clone(), acct.clone(), sys.clone()],
        &[&[ACCT_SEED, root, &[bump]]],
    )?;
    let mut ad = acct.try_borrow_mut_data()?;
    ad[0] = ACCT_TAG;
    ad[A_BUMP] = bump;
    ad[A_ID..A_ID + 32].copy_from_slice(root);
    ad[A_ROOT..A_ROOT + 32].copy_from_slice(root);
    msg!("qday: PQ account opened");
    Ok(())
}

/// Signed ops (3 trade, 4 withdraw, 6 rotate).
/// data = body || sig[720], body = op || payload || next_root[32]
/// msg28 = keccak(DOMAIN, program_id, acct, nonce, body, extra)[..28]
///   extra = destination pubkey for withdraw, empty otherwise.
fn signed(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let op = data[0];
    let payload_len = match op {
        3 => 1 + 8 + 8, // market u8, qty_delta i64, limit_px i64
        4 => 8,         // lamports u64
        _ => 0,
    };
    let body_len = 1 + payload_len + 32;
    if data.len() != body_len + SIG_LEN {
        return Err(E::BadData.into());
    }
    let body = &data[..body_len];
    let sig = &data[body_len..];
    let next_root: [u8; 32] = body[body_len - 32..].try_into().unwrap();
    let payload = &body[1..1 + payload_len];

    let acct = accounts.first().ok_or(E::BadAccount)?;
    check_acct(program_id, acct)?;

    let (root, nonce) = {
        let ad = acct.try_borrow_data()?;
        let r: [u8; 32] = ad[A_ROOT..A_ROOT + 32].try_into().unwrap();
        (r, rd_u64(&ad, A_NONCE))
    };
    let extra: &[u8] = if op == 4 {
        accounts.get(2 + MARKETS).ok_or(E::BadAccount)?.key.as_ref()
    } else {
        &[]
    };
    let digest = keccak::hashv(&[DOMAIN, program_id.as_ref(), acct.key.as_ref(), &nonce.to_le_bytes(), body, extra]).to_bytes();
    if wots_root(&digest[..MSG_DIGITS], sig) != root {
        return Err(E::BadSignature.into());
    }

    // Signature is valid: run the op. Ops validate everything before they write, so on
    // failure nothing has changed except the key rotation below.
    let res = match op {
        3 => trade(program_id, accounts, payload),
        4 => withdraw(program_id, accounts, payload),
        _ => Ok(()),
    };
    if let Err(e) = &res {
        msg!("qday: op rejected after valid signature: {:?}; key rotated anyway", e);
    }

    let mut ad = acct.try_borrow_mut_data()?;
    ad[A_ROOT..A_ROOT + 32].copy_from_slice(&next_root);
    wr_u64(&mut ad, A_NONCE, nonce + 1);
    msg!("qday: wots key #{} consumed", nonce);
    Ok(())
}

/// accounts: [acct, pool, oracle x MARKETS]
fn trade(program_id: &Pubkey, accounts: &[AccountInfo], p: &[u8]) -> ProgramResult {
    if accounts.len() < 2 + MARKETS {
        return Err(E::BadAccount.into());
    }
    let acct = &accounts[0];
    let pool_ai = &accounts[1];
    let pool = load_pool(program_id, pool_ai)?;
    if !pool_ai.is_writable {
        return Err(E::BadAccount.into());
    }
    let m = p[0] as usize;
    let delta = rd_i64(p, 1) as i128;
    let limit = rd_i64(p, 9) as i128;
    if m >= MARKETS || delta == 0 {
        return Err(E::BadData.into());
    }
    let now = Clock::get()?.unix_timestamp;
    let pos0 = positions(&acct.try_borrow_data()?);
    let px = prices(&pool, &accounts[2..2 + MARKETS], now, &pos0, m)?;
    let x = px[m];
    if limit > 0 && ((delta > 0 && x > limit) || (delta < 0 && x < limit)) {
        return Err(E::Slippage.into());
    }

    let mut pos = positions(&acct.try_borrow_data()?);
    let (old, entry) = pos[m];
    let new = old + delta;
    let mut realized = 0i128;
    let new_entry;
    if old == 0 || (old > 0) == (delta > 0) {
        new_entry = (old.abs() * entry + delta.abs() * x) / new.abs();
    } else {
        let closing = delta.abs().min(old.abs());
        realized = old.signum() * closing * (x - entry) / PX;
        new_entry = if new == 0 { 0 } else if delta.abs() > old.abs() { x } else { entry };
    }
    let fee = notional(delta, x) * pool.fee_bps / 10_000;
    pos[m] = (new, new_entry);

    // settle realized pnl - fee in SOL
    let coll = free_lamports(acct, ACCT_LEN)?;
    let pool_free = free_lamports(pool_ai, POOL_LEN)?;
    let net_l = usd_to_lamports(realized - fee, px[0]);
    let coll_after = (coll + net_l).max(0);
    if net_l > 0 && net_l > pool_free {
        return Err(E::PoolLiquidity.into());
    }

    let increasing = new.abs() > old.abs() || (old != 0 && new.signum() != old.signum() && new != 0);
    let (eq, nt) = health(coll_after, &pos, &px);
    if increasing && eq * pool.max_lev < nt {
        return Err(E::Margin.into());
    }

    // skew cap: net open interest per market may not exceed half the pool's value
    let (long, short) = {
        let pd = pool_ai.try_borrow_data()?;
        (rd_u64(&pd, P_LONG + 8 * m) as i128, rd_u64(&pd, P_SHORT + 8 * m) as i128)
    };
    let long2 = long - old.max(0) + new.max(0);
    let short2 = short - (-old).max(0) + (-new).max(0);
    let skew_before = notional(long - short, x);
    let skew_after = notional(long2 - short2, x);
    if skew_after > skew_before && skew_after * 2 > lamports_to_usd(pool_free, px[0]) {
        return Err(E::SkewCap.into());
    }

    // ---- commit ----
    if net_l > 0 {
        move_lamports(pool_ai, acct, u64c(net_l)?)?;
    } else if net_l < 0 {
        move_lamports(acct, pool_ai, u64c((-net_l).min(coll))?)?;
    }
    {
        let mut ad = acct.try_borrow_mut_data()?;
        wr_i64(&mut ad, A_POS + 16 * m, i64c(new)?);
        wr_i64(&mut ad, A_POS + 16 * m + 8, i64c(new_entry)?);
        let r = rd_i64(&ad, A_RPNL) as i128 + realized - fee;
        wr_i64(&mut ad, A_RPNL, i64c(r)?);
    }
    {
        let mut pd = pool_ai.try_borrow_mut_data()?;
        wr_u64(&mut pd, P_LONG + 8 * m, u64c(long2)?);
        wr_u64(&mut pd, P_SHORT + 8 * m, u64c(short2)?);
        let f = rd_u64(&pd, P_FEES) as i128 + usd_to_lamports(fee, px[0]);
        wr_u64(&mut pd, P_FEES, u64c(f)?);
        let t = rd_u64(&pd, P_TRADES) + 1;
        wr_u64(&mut pd, P_TRADES, t);
        let v = rd_u64(&pd, P_VOLUME) as i128 + notional(delta, x);
        wr_u64(&mut pd, P_VOLUME, u64c(v)?);
    }
    msg!("qday: trade m={} delta={} px={} realized={} fee={}", m, delta, x, realized, fee);
    Ok(())
}

/// accounts: [acct, pool, oracle x MARKETS, destination]
fn withdraw(program_id: &Pubkey, accounts: &[AccountInfo], p: &[u8]) -> ProgramResult {
    if accounts.len() < 3 + MARKETS {
        return Err(E::BadAccount.into());
    }
    let acct = &accounts[0];
    let pool = load_pool(program_id, &accounts[1])?;
    let dest = &accounts[2 + MARKETS];
    if !dest.is_writable || dest.key == acct.key {
        return Err(E::BadAccount.into());
    }
    let amt = rd_u64(p, 0) as i128;
    let coll = free_lamports(acct, ACCT_LEN)?;
    if amt == 0 || amt > coll {
        return Err(E::Margin.into());
    }
    let pos = positions(&acct.try_borrow_data()?);
    if pos.iter().any(|q| q.0 != 0) {
        let now = Clock::get()?.unix_timestamp;
        let px = prices(&pool, &accounts[2..2 + MARKETS], now, &pos, 0)?;
        let (eq, nt) = health(coll - amt, &pos, &px);
        if eq * pool.max_lev < nt {
            return Err(E::Margin.into());
        }
    }
    move_lamports(acct, dest, u64c(amt)?)?;
    msg!("qday: withdrew {} lamports to {}", amt, dest.key);
    Ok(())
}

/// op 5 (permissionless): accounts [liquidator, acct, pool, oracle x MARKETS]
fn liquidate(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    if accounts.len() < 3 + MARKETS {
        return Err(E::BadAccount.into());
    }
    let liquidator = &accounts[0];
    let acct = &accounts[1];
    let pool_ai = &accounts[2];
    check_acct(program_id, acct)?;
    let pool = load_pool(program_id, pool_ai)?;
    if !liquidator.is_writable || !pool_ai.is_writable || liquidator.key == acct.key || liquidator.key == pool_ai.key {
        return Err(E::BadAccount.into());
    }
    let now = Clock::get()?.unix_timestamp;
    let pos = positions(&acct.try_borrow_data()?);
    let px = prices(&pool, &accounts[3..3 + MARKETS], now, &pos, 0)?;
    let coll = free_lamports(acct, ACCT_LEN)?;
    let (eq, nt) = health(coll, &pos, &px);
    if nt == 0 || eq * 10_000 >= nt * pool.maint_bps {
        return Err(E::NotLiquidatable.into());
    }
    let mut total_pnl = 0i128;
    for m in 0..MARKETS {
        total_pnl += pnl(pos[m].0, pos[m].1, px[m]);
    }
    let pool_free = free_lamports(pool_ai, POOL_LEN)?;
    let pnl_l = usd_to_lamports(total_pnl, px[0]);
    if pnl_l > 0 {
        move_lamports(pool_ai, acct, u64c(pnl_l.min(pool_free))?)?;
    } else {
        move_lamports(acct, pool_ai, u64c((-pnl_l).min(coll))?)?;
    }
    let left = free_lamports(acct, ACCT_LEN)?;
    let reward = usd_to_lamports(nt * pool.liq_bps / 10_000, px[0]).min(left);
    move_lamports(acct, liquidator, u64c(reward)?)?;

    let mut pd = pool_ai.try_borrow_mut_data()?;
    let mut ad = acct.try_borrow_mut_data()?;
    for m in 0..MARKETS {
        let q = pos[m].0;
        if q > 0 {
            let l = rd_u64(&pd, P_LONG + 8 * m) as i128 - q;
            wr_u64(&mut pd, P_LONG + 8 * m, u64c(l.max(0))?);
        } else if q < 0 {
            let s = rd_u64(&pd, P_SHORT + 8 * m) as i128 + q;
            wr_u64(&mut pd, P_SHORT + 8 * m, u64c(s.max(0))?);
        }
        wr_i64(&mut ad, A_POS + 16 * m, 0);
        wr_i64(&mut ad, A_POS + 16 * m + 8, 0);
    }
    let r = rd_i64(&ad, A_RPNL) as i128 + total_pnl;
    wr_i64(&mut ad, A_RPNL, i64c(r)?);
    msg!("qday: liquidated eq={} notional={} reward={}", eq, nt, reward);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn keygen(seed: u8) -> ([u8; SIG_LEN], [u8; 32]) {
        let mut sk = [0u8; SIG_LEN];
        let mut pk = [0u8; SIG_LEN];
        for i in 0..CHAINS {
            let h = keccak::hashv(&[b"sk", &[seed, i as u8]]).to_bytes();
            let mut x = [0u8; N];
            x.copy_from_slice(&h[..N]);
            sk[i * N..(i + 1) * N].copy_from_slice(&x);
            for j in 0..255u16 {
                x = chain_step(i as u8, j as u8, &x);
            }
            pk[i * N..(i + 1) * N].copy_from_slice(&x);
        }
        (sk, keccak::hashv(&[b"QDAY/pk", &pk]).to_bytes())
    }

    fn sign(sk: &[u8; SIG_LEN], msg: &[u8]) -> [u8; SIG_LEN] {
        let d = digits(msg);
        let mut s = [0u8; SIG_LEN];
        for i in 0..CHAINS {
            let mut x = [0u8; N];
            x.copy_from_slice(&sk[i * N..(i + 1) * N]);
            for j in 0..d[i] {
                x = chain_step(i as u8, j, &x);
            }
            s[i * N..(i + 1) * N].copy_from_slice(&x);
        }
        s
    }

    #[test]
    fn wots_roundtrip() {
        let (sk, root) = keygen(1);
        let msg = keccak::hash(b"hello").to_bytes();
        let sig = sign(&sk, &msg[..28]);
        assert_eq!(wots_root(&msg[..28], &sig), root);
        let msg2 = keccak::hash(b"hellp").to_bytes();
        assert_ne!(wots_root(&msg2[..28], &sig), root);
    }
}
