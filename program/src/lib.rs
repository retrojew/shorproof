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
//! v2: markets are separate accounts (one PDA per market), so the listing is open-ended:
//! crypto, FX, metals, indices and equities. Prices come from Pyth Pro (Lazer) updates
//! signed by Pyth's ed25519 signer; anyone can post one (op 7) and the program checks the
//! signature through the ed25519 precompile, so no keeper or oracle account is required.
//! An account holds up to 8 positions; an order only carries the markets it touches.
//!
//! Collateral is SOL; PnL is in USD and settled in SOL against a pool that is counterparty
//! to every trade (Jupiter-Perps-style). Market 0 must be SOL/USD.

use solana_program::{
    account_info::{next_account_info, AccountInfo},
    clock::Clock,
    ed25519_program,
    entrypoint,
    entrypoint::ProgramResult,
    keccak,
    msg,
    program::invoke_signed,
    program_error::ProgramError,
    pubkey::Pubkey,
    rent::Rent,
    system_instruction, system_program,
    sysvar::{instructions as ix_sysvar, Sysvar},
};

entrypoint!(process_instruction);

const DOMAIN: &[u8] = b"QDAY/v1";

/// Prices are normalised to 1e-12 USD so sub-cent assets keep precision.
const PX: i128 = 1_000_000_000_000;
pub const SLOTS: usize = 8; // positions per account
const MAX_MKTS_PER_IX: usize = 12;

// ---- WOTS parameters ----
pub const N: usize = 24; // bytes per chain element
pub const MSG_DIGITS: usize = 28; // 224-bit message digest
pub const CHAINS: usize = MSG_DIGITS + 2; // + 16-bit checksum
pub const SIG_LEN: usize = CHAINS * N; // 720 bytes

// ---- pool layout (v2) ----
const POOL_TAG: u8 = 8;
const P_BUMP: usize = 1;
const P_ADMIN: usize = 2;
const P_FEE: usize = 34;
const P_MAXLEV: usize = 36;
const P_MAINT: usize = 38;
const P_LIQ: usize = 40;
const P_STALE: usize = 42;
const P_SIGNER: usize = 46;
const P_NMKT: usize = 78;
const P_FEES: usize = 80;
const P_TRADES: usize = 88;
const P_VOLUME: usize = 96;
pub const POOL_LEN: usize = 104;
const POOL_V12_LEN: usize = 646; // 12 fixed-market layout, migrated in place by init_pool

// ---- market layout ----
const MKT_TAG: u8 = 12;
const M_BUMP: usize = 1;
const M_IDX: usize = 2;
const M_FEED: usize = 4;
const M_MAXLEV: usize = 8;
const M_SKEW: usize = 10;
const M_CLASS: usize = 12;
const M_ACTIVE: usize = 13;
const M_SYM: usize = 14; // [u8; 12]
const M_PRICE: usize = 26;
const M_PTS: usize = 34; // price timestamp, unix µs
const M_LONG: usize = 42;
const M_SHORT: usize = 50;
const M_VOLUME: usize = 58;
pub const MKT_LEN: usize = 66;

// ---- account layout ----
const ACCT_TAG: u8 = 11;
const ACCT_SEED: &[u8] = b"acct3";
const A_BUMP: usize = 1;
const A_ID: usize = 2;
const A_ROOT: usize = 34;
const A_NONCE: usize = 66;
const A_POS: usize = 74; // SLOTS x (market u16, qty i64, entry i64)
const SLOT: usize = 18;
const A_RPNL: usize = A_POS + SLOT * SLOTS;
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
    TooManyPositions,
    MarketClosed,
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
fn wr_u16(d: &mut [u8], o: usize, v: u16) { d[o..o + 2].copy_from_slice(&v.to_le_bytes()) }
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

// ---- Pyth Pro (Lazer) payload ----
const LAZER_MAGIC: u32 = 0x93c7_d375;

/// One feed from a signed Lazer payload: (feed id, price in 1e-12 USD or 0, timestamp µs).
#[derive(Debug, PartialEq)]
pub struct Quote {
    pub feed: u32,
    pub px: i128,
    pub ts: u64,
}

fn normalise(price: i64, expo: i16) -> i128 {
    let mut p = price as i128;
    let shift = expo as i32 + 12;
    if shift > 0 {
        for _ in 0..shift { p = p.saturating_mul(10); }
    } else {
        for _ in 0..(-shift) { p /= 10; }
    }
    p
}

/// Parse a Lazer payload (properties: price, exponent, feedUpdateTimestamp, marketSession).
/// Returns up to 32 quotes. Unknown properties are rejected so a field can't be misread.
pub fn parse_lazer(p: &[u8], out: &mut [Quote; 32]) -> Result<usize, ProgramError> {
    let bad = || ProgramError::from(E::BadOracle);
    if p.len() < 14 || rd_u32(p, 0) != LAZER_MAGIC {
        return Err(bad());
    }
    let ts = rd_u64(p, 4);
    let n = p[13] as usize;
    if n > 32 {
        return Err(bad());
    }
    let mut o = 14;
    for k in 0..n {
        if o + 5 > p.len() {
            return Err(bad());
        }
        let feed = rd_u32(p, o);
        let np = p[o + 4];
        o += 5;
        let (mut price, mut expo, mut fts, mut closed) = (0i64, 0i16, ts, false);
        let mut have_expo = false;
        for _ in 0..np {
            let id = *p.get(o).ok_or_else(bad)?;
            o += 1;
            let need = match id { 0 => 8, 4 => 2, 9 => 2, 12 => 1, _ => return Err(bad()) };
            if o + need > p.len() {
                return Err(bad());
            }
            match id {
                0 => price = rd_i64(p, o),
                4 => { expo = rd_u16(p, o) as i16; have_expo = true; }
                9 => closed = rd_u16(p, o) == 4, // market session: closed
                _ => {
                    // feedUpdateTimestamp: Option<u64>
                    if p[o] == 1 {
                        if o + 9 > p.len() { return Err(bad()); }
                        fts = rd_u64(p, o + 1);
                        o += 8;
                    }
                }
            }
            o += need;
        }
        if !have_expo {
            return Err(bad());
        }
        out[k] = Quote { feed, px: if price > 0 && !closed { normalise(price, expo) } else { 0 }, ts: fts };
    }
    Ok(n)
}

// ---- pool ----
struct Pool {
    fee_bps: i128,
    max_lev: i128,
    maint_bps: i128,
    liq_bps: i128,
    stale_us: u64,
}

fn pool_pda(program_id: &Pubkey) -> (Pubkey, u8) { Pubkey::find_program_address(&[b"pool"], program_id) }

fn load_pool(program_id: &Pubkey, ai: &AccountInfo) -> Result<Pool, ProgramError> {
    if ai.key != &pool_pda(program_id).0 || ai.owner != program_id {
        return Err(E::BadAccount.into());
    }
    let d = ai.try_borrow_data()?;
    if d.len() != POOL_LEN || d[0] != POOL_TAG {
        return Err(E::BadAccount.into());
    }
    Ok(Pool {
        fee_bps: rd_u16(&d, P_FEE) as i128,
        max_lev: rd_u16(&d, P_MAXLEV) as i128,
        maint_bps: rd_u16(&d, P_MAINT) as i128,
        liq_bps: rd_u16(&d, P_LIQ) as i128,
        stale_us: rd_u32(&d, P_STALE) as u64 * 1_000_000,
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
    let pda = Pubkey::create_program_address(&[ACCT_SEED, &d[A_ID..A_ID + 32], &[d[A_BUMP]]], program_id).map_err(|_| E::BadAccount)?;
    if ai.key != &pda {
        return Err(E::BadAccount.into());
    }
    Ok(())
}

// ---- markets passed to an instruction ----
#[derive(Clone, Copy)]
struct Mk {
    idx: u16,
    ai: usize, // index into the instruction's account list
    px: i128,  // 0 if stale / missing
    max_lev: i128,
    skew_bps: i128,
    active: bool,
}

/// Load every market account in `ais[from..]`. Market accounts are program-owned and tagged,
/// so a market can't be faked; prices older than the pool's staleness bound count as missing.
fn load_markets(program_id: &Pubkey, ais: &[AccountInfo], from: usize, stale_us: u64, now_us: u64, out: &mut [Mk; MAX_MKTS_PER_IX]) -> Result<usize, ProgramError> {
    let mut n = 0;
    for (k, ai) in ais.iter().enumerate().skip(from) {
        if n == MAX_MKTS_PER_IX {
            return Err(E::BadAccount.into());
        }
        if ai.owner != program_id {
            return Err(E::BadAccount.into());
        }
        let d = ai.try_borrow_data()?;
        if d.len() != MKT_LEN || d[0] != MKT_TAG {
            return Err(E::BadAccount.into());
        }
        let ts = rd_u64(&d, M_PTS);
        let fresh = ts + stale_us >= now_us && ts <= now_us + 30_000_000;
        out[n] = Mk {
            idx: rd_u16(&d, M_IDX),
            ai: k,
            px: if fresh { rd_i64(&d, M_PRICE) as i128 } else { 0 },
            max_lev: rd_u16(&d, M_MAXLEV) as i128,
            skew_bps: rd_u16(&d, M_SKEW) as i128,
            active: d[M_ACTIVE] == 1,
        };
        n += 1;
    }
    Ok(n)
}

fn find(mk: &[Mk], idx: u16) -> Result<Mk, ProgramError> {
    let m = mk.iter().find(|m| m.idx == idx).ok_or(E::BadAccount)?;
    if m.px <= 0 {
        return Err(E::StaleOracle.into());
    }
    Ok(*m)
}

// ---- unit conversions: qty 1e-6 base, price 1e-12 USD, usd 1e-6, lamports 1e-9 SOL ----
fn notional(qty: i128, px: i128) -> i128 { qty.abs() * px / PX }
fn pnl(qty: i128, entry: i128, px: i128) -> i128 { qty * (px - entry) / PX }
fn lamports_to_usd(l: i128, sol: i128) -> i128 { l * sol / 1_000_000_000_000_000 }
fn usd_to_lamports(u: i128, sol: i128) -> i128 { u * 1_000_000_000_000_000 / sol }

#[derive(Clone, Copy, Default)]
struct Pos {
    m: u16,
    qty: i128,
    entry: i128,
}

fn positions(d: &[u8]) -> [Pos; SLOTS] {
    let mut p = [Pos::default(); SLOTS];
    for s in 0..SLOTS {
        let o = A_POS + SLOT * s;
        p[s] = Pos { m: rd_u16(d, o), qty: rd_i64(d, o + 2) as i128, entry: rd_i64(d, o + 10) as i128 };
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

/// (equity usd, total notional usd, initial-margin requirement usd). Needs a fresh price for
/// SOL (collateral) and every market the account holds. With `gains` false, unrealized profit
/// doesn't count (withdrawals can't take collateral out against paper gains).
fn health(coll_l: i128, pos: &[Pos; SLOTS], mk: &[Mk], pool: &Pool, gains: bool) -> Result<(i128, i128, i128), ProgramError> {
    let sol = find(mk, 0)?.px;
    let mut eq = lamports_to_usd(coll_l, sol);
    let (mut nt, mut im) = (0, 0);
    for p in pos.iter().filter(|p| p.qty != 0) {
        let m = find(mk, p.m)?;
        let n = notional(p.qty, m.px);
        let u = pnl(p.qty, p.entry, m.px);
        eq += if gains { u } else { u.min(0) };
        nt += n;
        im += n / m.max_lev.min(pool.max_lev).max(1);
    }
    Ok((eq, nt, im))
}

// ---------------------------------------------------------------------------
pub fn process_instruction(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let (&op, rest) = data.split_first().ok_or(E::BadData)?;
    match op {
        0 => init_pool(program_id, accounts, rest),
        1 => set_market(program_id, accounts, rest),
        2 => open_account(program_id, accounts, rest),
        3 | 4 | 6 => signed(program_id, accounts, data),
        5 => liquidate(program_id, accounts),
        7 => post_prices(program_id, accounts, rest),
        _ => Err(E::BadData.into()),
    }
}

/// op 0: create or (admin) update the pool.
/// data: fee_bps u16, max_lev u16, maint_bps u16, liq_bps u16, max_staleness_s u32, signer [32]
/// A pool on the 12-fixed-market layout is shrunk in place; fees/trades/volume carry over.
fn init_pool(program_id: &Pubkey, accounts: &[AccountInfo], d: &[u8]) -> ProgramResult {
    let it = &mut accounts.iter();
    let admin = next_account_info(it)?;
    let pool = next_account_info(it)?;
    let sys = next_account_info(it)?;
    if !admin.is_signer || d.len() != 44 || sys.key != &system_program::ID {
        return Err(E::BadData.into());
    }
    let (pda, bump) = pool_pda(program_id);
    if pool.key != &pda {
        return Err(E::BadAccount.into());
    }
    let max_lev = rd_u16(d, 2);
    let maint = rd_u16(d, 4);
    if max_lev == 0 || max_lev > 100 || maint == 0 || (maint as u32) * (max_lev as u32) >= 10_000 {
        return Err(E::BadData.into());
    }
    let mut carry = [0u64; 4]; // fees, trades, volume, n_markets
    if pool.owner == program_id {
        let len = pool.data_len();
        {
            let pd = pool.try_borrow_data()?;
            if &pd[P_ADMIN..P_ADMIN + 32] != admin.key.as_ref() {
                return Err(E::Unauthorized.into());
            }
            if len == POOL_V12_LEN {
                // every position on the old layout must be closed (long/short OI at 430..622)
                if pd[430..622].iter().any(|b| *b != 0) {
                    return Err(E::BadAccount.into());
                }
                carry = [rd_u64(&pd, 622), rd_u64(&pd, 630), rd_u64(&pd, 638), 0];
            } else if len == POOL_LEN {
                carry = [rd_u64(&pd, P_FEES), rd_u64(&pd, P_TRADES), rd_u64(&pd, P_VOLUME), rd_u16(&pd, P_NMKT) as u64];
            } else {
                return Err(E::BadAccount.into());
            }
        }
        if len != POOL_LEN {
            pool.realloc(POOL_LEN, false)?;
            msg!("qday: pool migrated to v2 (open market list)");
        }
    } else {
        let rent = Rent::get()?.minimum_balance(POOL_LEN);
        invoke_signed(
            &system_instruction::create_account(admin.key, pool.key, rent, POOL_LEN as u64, program_id),
            &[admin.clone(), pool.clone(), sys.clone()],
            &[&[b"pool", &[bump]]],
        )?;
    }
    let mut pd = pool.try_borrow_mut_data()?;
    pd[0] = POOL_TAG;
    pd[P_BUMP] = bump;
    pd[P_ADMIN..P_ADMIN + 32].copy_from_slice(admin.key.as_ref());
    pd[P_FEE..P_FEE + 12].copy_from_slice(&d[..12]);
    pd[P_SIGNER..P_SIGNER + 32].copy_from_slice(&d[12..44]);
    wr_u16(&mut pd, P_NMKT, carry[3] as u16);
    wr_u64(&mut pd, P_FEES, carry[0]);
    wr_u64(&mut pd, P_TRADES, carry[1]);
    wr_u64(&mut pd, P_VOLUME, carry[2]);
    msg!("qday: pool configured");
    Ok(())
}

/// op 1 (admin): list or update a market. accounts: [admin, pool, market, system]
/// data: idx u16, lazer_feed u32, max_lev u16, skew_bps u16, class u8, active u8, symbol [12]
/// New markets must take the next index. A market's feed can't change while it has OI.
fn set_market(program_id: &Pubkey, accounts: &[AccountInfo], d: &[u8]) -> ProgramResult {
    let it = &mut accounts.iter();
    let admin = next_account_info(it)?;
    let pool = next_account_info(it)?;
    let mkt = next_account_info(it)?;
    let sys = next_account_info(it)?;
    if !admin.is_signer || d.len() != 24 || sys.key != &system_program::ID {
        return Err(E::BadData.into());
    }
    let p = load_pool(program_id, pool)?;
    let idx = rd_u16(d, 0);
    let max_lev = rd_u16(d, 6);
    if max_lev == 0 || (max_lev as i128) * p.maint_bps >= 10_000 || d[11] > 1 {
        return Err(E::BadData.into());
    }
    let n = {
        let pd = pool.try_borrow_data()?;
        if &pd[P_ADMIN..P_ADMIN + 32] != admin.key.as_ref() {
            return Err(E::Unauthorized.into());
        }
        rd_u16(&pd, P_NMKT)
    };
    let (pda, bump) = Pubkey::find_program_address(&[b"mkt", &idx.to_le_bytes()], program_id);
    if mkt.key != &pda {
        return Err(E::BadAccount.into());
    }
    if mkt.owner == program_id {
        let md = mkt.try_borrow_data()?;
        let oi = rd_u64(&md, M_LONG) | rd_u64(&md, M_SHORT);
        if oi != 0 && rd_u32(&md, M_FEED) != rd_u32(d, 2) {
            return Err(E::BadData.into());
        }
    } else {
        if idx != n {
            return Err(E::BadData.into());
        }
        let rent = Rent::get()?.minimum_balance(MKT_LEN);
        invoke_signed(
            &system_instruction::create_account(admin.key, mkt.key, rent, MKT_LEN as u64, program_id),
            &[admin.clone(), mkt.clone(), sys.clone()],
            &[&[b"mkt", &idx.to_le_bytes(), &[bump]]],
        )?;
        let mut pd = pool.try_borrow_mut_data()?;
        wr_u16(&mut pd, P_NMKT, n + 1);
    }
    let mut md = mkt.try_borrow_mut_data()?;
    let feed_changed = rd_u32(&md, M_FEED) != rd_u32(d, 2);
    md[0] = MKT_TAG;
    md[M_BUMP] = bump;
    md[M_IDX..M_IDX + 2].copy_from_slice(&d[0..2]);
    md[M_FEED..M_FEED + 4].copy_from_slice(&d[2..6]);
    md[M_MAXLEV..M_MAXLEV + 4].copy_from_slice(&d[6..10]);
    md[M_CLASS] = d[10];
    md[M_ACTIVE] = d[11];
    md[M_SYM..M_SYM + 12].copy_from_slice(&d[12..24]);
    if feed_changed {
        wr_i64(&mut md, M_PRICE, 0);
        wr_u64(&mut md, M_PTS, 0);
    }
    Ok(())
}

/// op 7 (permissionless): store a Pyth Pro price update. accounts: [instructions sysvar, pool, market...]
/// data: index u8 of an ed25519-precompile instruction in this transaction that verifies
/// Pyth's signature over the payload. Each listed market whose feed is in the payload takes
/// the new price if it is newer than the stored one.
fn post_prices(program_id: &Pubkey, accounts: &[AccountInfo], d: &[u8]) -> ProgramResult {
    if accounts.len() < 3 || d.len() != 1 {
        return Err(E::BadData.into());
    }
    let sysv = &accounts[0];
    if sysv.key != &ix_sysvar::ID {
        return Err(E::BadAccount.into());
    }
    let signer: [u8; 32] = {
        load_pool(program_id, &accounts[1])?;
        let pd = accounts[1].try_borrow_data()?;
        pd[P_SIGNER..P_SIGNER + 32].try_into().unwrap()
    };
    let ed_ix = d[0] as u16;
    let ix = ix_sysvar::load_instruction_at_checked(ed_ix as usize, sysv)?;
    let x = &ix.data;
    if ix.program_id != ed25519_program::ID || x.len() < 16 || x[0] != 1 {
        return Err(E::BadOracle.into());
    }
    let (pk_off, pk_ix) = (rd_u16(x, 6) as usize, rd_u16(x, 8));
    let (msg_off, msg_len, msg_ix) = (rd_u16(x, 10) as usize, rd_u16(x, 12) as usize, rd_u16(x, 14));
    let sig_ix = rd_u16(x, 4);
    let here = |i: u16| i == u16::MAX || i == ed_ix;
    if !here(sig_ix) || !here(pk_ix) || !here(msg_ix) || pk_off + 32 > x.len() || msg_off + msg_len > x.len() {
        return Err(E::BadOracle.into());
    }
    if x[pk_off..pk_off + 32] != signer {
        return Err(E::BadOracle.into());
    }
    let mut q: [Quote; 32] = core::array::from_fn(|_| Quote { feed: 0, px: 0, ts: 0 });
    let n = parse_lazer(&x[msg_off..msg_off + msg_len], &mut q)?;
    let mut updated = 0;
    for ai in &accounts[2..] {
        if ai.owner != program_id || !ai.is_writable {
            return Err(E::BadAccount.into());
        }
        let mut md = ai.try_borrow_mut_data()?;
        if md.len() != MKT_LEN || md[0] != MKT_TAG {
            return Err(E::BadAccount.into());
        }
        let feed = rd_u32(&md, M_FEED);
        if let Some(u) = q[..n].iter().find(|u| u.feed == feed) {
            if u.px > 0 && u.ts > rd_u64(&md, M_PTS) {
                // class bit 0x80: USD-base pair (USD/JPY); store the USD price of the base
                // currency so PnL settles in USD. The UI shows the conventional quote.
                let px = if md[M_CLASS] & 0x80 != 0 { PX * PX / u.px } else { u.px };
                wr_i64(&mut md, M_PRICE, i64c(px)?);
                wr_u64(&mut md, M_PTS, u.ts);
                updated += 1;
            }
        }
    }
    msg!("qday: {} prices posted", updated);
    Ok(())
}

/// op 2: open a PQ margin account. data: root0 [32], deposit u64.
/// The account address is PDA("acct3", root0) — derived from the first WOTS public key.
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
        3 => 2 + 8 + 8, // market u16, qty_delta i64, limit_px i64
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
    let extra: &[u8] = if op == 4 { accounts.get(2).ok_or(E::BadAccount)?.key.as_ref() } else { &[] };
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

fn now_us() -> Result<u64, ProgramError> { Ok(Clock::get()?.unix_timestamp.max(0) as u64 * 1_000_000) }

/// accounts: [acct, pool, market...] — SOL (market 0), the traded market (writable) and every
/// market the account holds.
fn trade(program_id: &Pubkey, accounts: &[AccountInfo], p: &[u8]) -> ProgramResult {
    let acct = &accounts[0];
    let pool_ai = accounts.get(1).ok_or(E::BadAccount)?;
    let pool = load_pool(program_id, pool_ai)?;
    if !pool_ai.is_writable {
        return Err(E::BadAccount.into());
    }
    let mi = rd_u16(p, 0);
    let delta = rd_i64(p, 2) as i128;
    let limit = rd_i64(p, 10) as i128;
    if delta == 0 {
        return Err(E::BadData.into());
    }
    let mut mk = [Mk { idx: 0, ai: 0, px: 0, max_lev: 1, skew_bps: 0, active: false }; MAX_MKTS_PER_IX];
    let nm = load_markets(program_id, accounts, 2, pool.stale_us, now_us()?, &mut mk)?;
    let mk = &mk[..nm];
    let m = find(mk, mi)?;
    let x = m.px;
    let sol = find(mk, 0)?.px;
    let mkt_ai = &accounts[m.ai];
    if !mkt_ai.is_writable {
        return Err(E::BadAccount.into());
    }
    if limit > 0 && ((delta > 0 && x > limit) || (delta < 0 && x < limit)) {
        return Err(E::Slippage.into());
    }

    let mut pos = positions(&acct.try_borrow_data()?);
    let slot = match pos.iter().position(|q| q.qty != 0 && q.m == mi) {
        Some(s) => s,
        None => pos.iter().position(|q| q.qty == 0).ok_or(E::TooManyPositions)?,
    };
    let (old, entry) = if pos[slot].qty != 0 { (pos[slot].qty, pos[slot].entry) } else { (0, 0) };
    let new = old + delta;
    let increasing = new.abs() > old.abs() || (old != 0 && new != 0 && new.signum() != old.signum());
    if increasing && !m.active {
        return Err(E::MarketClosed.into());
    }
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
    pos[slot] = Pos { m: mi, qty: new, entry: new_entry };

    // settle realized pnl - fee in SOL
    let coll = free_lamports(acct, ACCT_LEN)?;
    let pool_free = free_lamports(pool_ai, POOL_LEN)?;
    let net_l = usd_to_lamports(realized - fee, sol);
    let coll_after = (coll + net_l).max(0);
    if net_l > 0 && net_l > pool_free {
        return Err(E::PoolLiquidity.into());
    }
    if increasing {
        let (eq, _, im) = health(coll_after, &pos, mk, &pool, true)?;
        if eq < im {
            return Err(E::Margin.into());
        }
    }

    // skew cap: a market's net open interest may not exceed skew_bps of the pool's value
    let (long, short) = {
        let md = mkt_ai.try_borrow_data()?;
        (rd_u64(&md, M_LONG) as i128, rd_u64(&md, M_SHORT) as i128)
    };
    let long2 = long - old.max(0) + new.max(0);
    let short2 = short - (-old).max(0) + (-new).max(0);
    let skew_before = notional(long - short, x);
    let skew_after = notional(long2 - short2, x);
    if skew_after > skew_before && skew_after * 10_000 > lamports_to_usd(pool_free, sol) * m.skew_bps {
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
        let o = A_POS + SLOT * slot;
        wr_u16(&mut ad, o, if new == 0 { 0 } else { mi });
        wr_i64(&mut ad, o + 2, i64c(new)?);
        wr_i64(&mut ad, o + 10, i64c(new_entry)?);
        let r = rd_i64(&ad, A_RPNL) as i128 + realized - fee;
        wr_i64(&mut ad, A_RPNL, i64c(r)?);
    }
    let vol = notional(delta, x);
    {
        let mut md = mkt_ai.try_borrow_mut_data()?;
        wr_u64(&mut md, M_LONG, u64c(long2)?);
        wr_u64(&mut md, M_SHORT, u64c(short2)?);
        let v = rd_u64(&md, M_VOLUME) as i128 + vol;
        wr_u64(&mut md, M_VOLUME, u64c(v)?);
    }
    {
        let mut pd = pool_ai.try_borrow_mut_data()?;
        let f = rd_u64(&pd, P_FEES) as i128 + usd_to_lamports(fee, sol);
        wr_u64(&mut pd, P_FEES, u64c(f)?);
        let t = rd_u64(&pd, P_TRADES) + 1;
        wr_u64(&mut pd, P_TRADES, t);
        let v = rd_u64(&pd, P_VOLUME) as i128 + vol;
        wr_u64(&mut pd, P_VOLUME, u64c(v)?);
    }
    msg!("qday: trade m={} delta={} px={} realized={} fee={}", mi, delta, x, realized, fee);
    Ok(())
}

/// accounts: [acct, pool, destination, market...] — markets only needed with open positions.
fn withdraw(program_id: &Pubkey, accounts: &[AccountInfo], p: &[u8]) -> ProgramResult {
    let acct = &accounts[0];
    let pool = load_pool(program_id, accounts.get(1).ok_or(E::BadAccount)?)?;
    let dest = accounts.get(2).ok_or(E::BadAccount)?;
    if !dest.is_writable || dest.key == acct.key || dest.key == accounts[1].key {
        return Err(E::BadAccount.into());
    }
    let amt = rd_u64(p, 0) as i128;
    let coll = free_lamports(acct, ACCT_LEN)?;
    if amt == 0 || amt > coll {
        return Err(E::Margin.into());
    }
    let pos = positions(&acct.try_borrow_data()?);
    if pos.iter().any(|q| q.qty != 0) {
        let mut mk = [Mk { idx: 0, ai: 0, px: 0, max_lev: 1, skew_bps: 0, active: false }; MAX_MKTS_PER_IX];
        let nm = load_markets(program_id, accounts, 3, pool.stale_us, now_us()?, &mut mk)?;
        let (eq, _, im) = health(coll - amt, &pos, &mk[..nm], &pool, false)?;
        if eq < im {
            return Err(E::Margin.into());
        }
    }
    move_lamports(acct, dest, u64c(amt)?)?;
    msg!("qday: withdrew {} lamports to {}", amt, dest.key);
    Ok(())
}

/// op 5 (permissionless): accounts [liquidator, acct, pool, market...] — SOL and every held
/// market, writable.
fn liquidate(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    if accounts.len() < 4 {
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
    let mut mk = [Mk { idx: 0, ai: 0, px: 0, max_lev: 1, skew_bps: 0, active: false }; MAX_MKTS_PER_IX];
    let nm = load_markets(program_id, accounts, 3, pool.stale_us, now_us()?, &mut mk)?;
    let mk = &mk[..nm];
    let pos = positions(&acct.try_borrow_data()?);
    let coll = free_lamports(acct, ACCT_LEN)?;
    let (eq, nt, _) = health(coll, &pos, mk, &pool, true)?;
    if nt == 0 || eq * 10_000 >= nt * pool.maint_bps {
        return Err(E::NotLiquidatable.into());
    }
    let sol = find(mk, 0)?.px;
    let mut total_pnl = 0i128;
    for q in pos.iter().filter(|q| q.qty != 0) {
        let m = find(mk, q.m)?;
        if !accounts[m.ai].is_writable {
            return Err(E::BadAccount.into());
        }
        total_pnl += pnl(q.qty, q.entry, m.px);
    }
    let pool_free = free_lamports(pool_ai, POOL_LEN)?;
    let pnl_l = usd_to_lamports(total_pnl, sol);
    if pnl_l > 0 {
        move_lamports(pool_ai, acct, u64c(pnl_l.min(pool_free))?)?;
    } else {
        move_lamports(acct, pool_ai, u64c((-pnl_l).min(coll))?)?;
    }
    let left = free_lamports(acct, ACCT_LEN)?;
    let reward = usd_to_lamports(nt * pool.liq_bps / 10_000, sol).min(left);
    move_lamports(acct, liquidator, u64c(reward)?)?;

    for q in pos.iter().filter(|q| q.qty != 0) {
        let m = find(mk, q.m)?;
        let mut md = accounts[m.ai].try_borrow_mut_data()?;
        if q.qty > 0 {
            let l = rd_u64(&md, M_LONG) as i128 - q.qty;
            wr_u64(&mut md, M_LONG, u64c(l.max(0))?);
        } else {
            let s = rd_u64(&md, M_SHORT) as i128 + q.qty;
            wr_u64(&mut md, M_SHORT, u64c(s.max(0))?);
        }
    }
    let mut ad = acct.try_borrow_mut_data()?;
    ad[A_POS..A_RPNL].fill(0);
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

    fn hex(s: &str) -> Vec<u8> { (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap()).collect() }

    #[test]
    fn lazer_payload() {
        // real SOL/USD update: price 5590984685e-8, feedUpdateTimestamp, marketSession regular
        let p = hex("75d3c793c06b324eeb6106000301060000000400eda73f4d0100000004f8ff0c01c06b324eeb610600090000");
        let mut q: [Quote; 32] = core::array::from_fn(|_| Quote { feed: 0, px: 0, ts: 0 });
        assert_eq!(parse_lazer(&p, &mut q).unwrap(), 1);
        assert_eq!(q[0].feed, 6);
        assert_eq!(q[0].px, 55_909_846_850_000);
        assert_eq!(q[0].ts, 0x0006_61eb_4e32_6bc0);
        let mut bad = p.clone();
        bad[0] ^= 1;
        assert!(parse_lazer(&bad, &mut q).is_err());
    }
}
