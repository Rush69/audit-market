//! Shared guards for the money-moving instructions (L9, M11).
//!
//! L9: the market PDA's lamports are debited directly (the system
//! program's `transfer` rejects a data-carrying `from` account), and
//! safety used to rest entirely on the accounting invariant
//! (market lamports = rent + pools + fees). These explicit checks
//! fail the transaction with a named error instead of relying on an
//! underflow panic if the invariant ever breaks.
//!
//! M11: the effective authority for the authority-gated
//! instructions. `Market.authority` is part of the Market PDA seeds
//! and can never change; when an `AuthorityRecord` exists for the
//! market its `authority` field overrides it, otherwise
//! `Market.authority` gates. See `constants::AUTHORITY_RECORD_SEED`.

use anchor_lang::prelude::*;

use crate::{
    constants::{AUTHORITY_RECORD_SEED, COMPOSITE_FEED_SEED},
    error::ErrorCode,
    state::*,
};

/// The rent-exempt minimum for a market account: `Rent::get()` over
/// the account's data length. Shared by the solvency guard and by
/// the stale-claim sweep, which prices the sweep from the real
/// lamports above rent (F2, Cemong) — same formula, so a clamped
/// amount always passes the guard.
pub fn market_rent_minimum(market_info: &AccountInfo) -> Result<u64> {
    let rent = Rent::get()?;
    Ok(rent.minimum_balance(market_info.data_len()))
}

/// Require that debiting `amount` from the market PDA leaves its
/// rent-exempt minimum behind. Call BEFORE the lamport debit, with
/// the market's account info.
pub fn require_market_solvent(market_info: &AccountInfo, amount: u64) -> Result<()> {
    let rent_minimum = market_rent_minimum(market_info)?;
    let needed = amount
        .checked_add(rent_minimum)
        .ok_or(ErrorCode::Overflow)?;
    require!(
        market_info.lamports() >= needed,
        ErrorCode::InsufficientMarketBalance
    );
    Ok(())
}

/// The authority that may act for this market: the
/// `AuthorityRecord`'s authority when a genuine record exists at
/// the record PDA, else `Market.authority`.
///
/// The record account is REQUIRED in the gated instructions, not
/// `Option`: a caller who could omit it could bypass a rotation by
/// falling back to `Market.authority`, which would make rotation
/// meaningless. The account is read manually, not via
/// `Account::try_from`, so a squatted system account at the PDA
/// (all-zero data — the only thing anyone but this program can put
/// there) behaves as "no record" and cannot grief the market.
///
/// L4 (self-audit #2): a record is only trusted when it is a genuine
/// program-owned record FOR THIS market at the canonical PDA with the
/// canonical bump. A record that fails any of those checks is treated
/// as "no record" — the fallback is `Market.authority` — so a forged
/// or mis-filed record can neither grant authority to an attacker nor
/// silently break the rotation invariant for a future writer. Only
/// this program can write a genuine record, and it always writes all
/// three fields correctly (`accept_authority`), so the fallback path
/// is unreachable on honest state.
pub fn effective_authority(
    market: &Market,
    market_key: &Pubkey,
    record_info: &AccountInfo,
) -> Pubkey {
    let data = match record_info.try_borrow_data() {
        Ok(d) => d,
        Err(_) => return market.authority,
    };
    // AuthorityRecord layout: discriminator 8 | market 32 @8 |
    // authority 32 @40 | bump 1 @72. A missing, short, zeroed, or
    // wrong-discriminator account means no record yet.
    if record_info.owner != &crate::ID {
        return market.authority;
    }
    if data.len() < 73 {
        return market.authority;
    }
    if data[0..8] != *AuthorityRecord::DISCRIMINATOR {
        return market.authority;
    }
    // L4: the account must be the canonical record PDA for this
    // market (derived with the canonical bump — that IS the bump
    // check: an account at any other bump's PDA has a different
    // address), and the stored market must be this market.
    //
    // The stored bump byte at offset 72 is deliberately NOT checked:
    // the pre-fix binary never wrote it (its records carry 0), so
    // enforcing it would silently un-rotate every live market whose
    // authority was rotated before this upgrade. `accept_authority`
    // writes the canonical bump for new records; the PDA address
    // check above is what binds the bump.
    let (expected_pda, _expected_bump) = Pubkey::find_program_address(
        &[AUTHORITY_RECORD_SEED, market_key.as_ref()],
        &crate::ID,
    );
    if record_info.key != &expected_pda {
        return market.authority;
    }
    let record_market = Pubkey::new_from_array(data[8..40].try_into().unwrap());
    if record_market != *market_key {
        return market.authority;
    }
    let authority = Pubkey::new_from_array(data[40..72].try_into().unwrap());
    if authority == Pubkey::default() {
        market.authority
    } else {
        authority
    }
}

/// Require the signer is the market's effective authority (M11).
pub fn require_effective_authority(
    market: &Market,
    market_key: &Pubkey,
    record_info: &AccountInfo,
    signer: &Pubkey,
) -> Result<()> {
    require_keys_eq!(
        effective_authority(market, market_key, record_info),
        *signer,
        ErrorCode::Unauthorized
    );
    Ok(())
}

/// The quote-leg feed account bound by a genuine `CompositeFeed`
/// record for this market (#7), or None when the market has no
/// composite record and resolves on its plain base feed.
///
/// Same defensive read as `effective_authority` (L4): the record is
/// trusted only when it is a genuine program-owned account FOR THIS
/// market at the canonical PDA with the canonical bump. A missing,
/// short, zeroed, wrong-discriminator, or mis-filed account means
/// "no composite record" — the legacy path — so a squatted or forged
/// account can neither force a market onto the composite path nor
/// break resolution of a plain market. Only this program can write a
/// genuine record, and `init_composite_feed` always writes all three
/// fields correctly.
///
/// CompositeFeed layout: discriminator 8 | market 32 @8 |
/// quote_feed 32 @40 | bump 1 @72 (73 bytes total).
pub fn composite_quote_feed(market_key: &Pubkey, record_info: &AccountInfo) -> Option<Pubkey> {
    if record_info.owner != &crate::ID {
        return None;
    }
    let data = match record_info.try_borrow_data() {
        Ok(d) => d,
        Err(_) => return None,
    };
    if data.len() < 73 {
        return None;
    }
    if data[0..8] != *CompositeFeed::DISCRIMINATOR {
        return None;
    }
    // The account must be the canonical composite-feed PDA for this
    // market (derived with the canonical bump — that IS the bump
    // check: an account at any other bump's PDA has a different
    // address), and the stored market must be this market. The stored
    // bump byte at offset 72 is deliberately NOT checked: see the
    // L4 note on `effective_authority` — the PDA address check is
    // what binds the bump.
    let (expected_pda, _expected_bump) = Pubkey::find_program_address(
        &[COMPOSITE_FEED_SEED, market_key.as_ref()],
        &crate::ID,
    );
    if record_info.key != &expected_pda {
        return None;
    }
    let record_market = Pubkey::new_from_array(data[8..40].try_into().unwrap());
    if record_market != *market_key {
        return None;
    }
    let quote_feed = Pubkey::new_from_array(data[40..72].try_into().unwrap());
    if quote_feed == Pubkey::default() {
        None
    } else {
        Some(quote_feed)
    }
}
