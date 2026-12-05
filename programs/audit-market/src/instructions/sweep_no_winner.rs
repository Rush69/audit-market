use anchor_lang::prelude::*;

use super::{
    audit::{append_entry, assert_audit_log_page, assert_page_sequence},
    guards::{market_rent_minimum, require_effective_authority, require_market_solvent},
};
use crate::{constants::*, error::ErrorCode, state::*};

#[derive(Accounts)]
#[instruction(market_id: u64)]
pub struct SweepNoWinner<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(
        mut,
        seeds = [MARKET_SEED, market.authority.as_ref(), market_id.to_le_bytes().as_ref()],
        bump = market.bump
    )]
    pub market: Account<'info, Market>,
    /// CHECK: the record PDA address is validated by the seeds
    /// constraint; the handler reads it manually (see
    /// `guards::effective_authority`) and treats missing/short/
    /// zeroed data as "no record", so no type-level check is
    /// needed — only this program can write a genuine record.
    /// M11: the effective-authority record PDA. REQUIRED even when
    /// no record exists yet — an `Option` would let a caller bypass
    /// a transfer by omitting the account and falling back to
    /// `Market.authority`. Read manually in the handler (see
    /// `guards::effective_authority`): no data means "no record",
    /// and `Market.authority` gates. The `has_one` check used to
    /// live on the market account; it cannot express "record
    /// overrides market", so the check moved into the handler
    /// (`require_effective_authority`).
    #[account(
        seeds = [AUTHORITY_RECORD_SEED, market.key().as_ref()],
        bump
    )]
    pub authority_record: UncheckedAccount<'info>,
    /// CHECK: the audit-log page being appended to (page 0 is the legacy
    /// ["audit_log", market] account; pages >= 1 use ["audit_log_page",
    /// market, index]). Validated in the handler against `page_index`.
    #[account(mut)]
    pub audit_log: Account<'info, AuditLog>,
}

/// Sweep a resolved market whose winning side has no shares.
///
/// Parimutuel markets pay winners pro-rata from both pools, so when the
/// winning side has zero shares nobody can claim and the pool would lock
/// in the market PDA forever (reproduced twice on devnet: tight market #2
/// and BTC market #3). The fix, per the market owner's decision: the
/// whole pool (yes_pool + no_pool) goes to the market authority. The 1%
/// buy fee stays separate — it remains in `fees_collected` and is
/// collectable via `collect_fees` as before.
pub fn handle_sweep_no_winner(ctx: Context<SweepNoWinner>, market_id: u64, page_index: u16) -> Result<()> {
    let _ = market_id; // used only in the PDA seeds
    let clock = Clock::get()?;
    let market_key = ctx.accounts.market.key();
    assert_audit_log_page(&ctx.accounts.audit_log, &market_key, page_index)?;
    assert_page_sequence(ctx.remaining_accounts, &market_key, page_index)?;
    // M11: the signer must be the effective authority (record
    // overrides `Market.authority` when one exists).
    require_effective_authority(
        &ctx.accounts.market,
        &market_key,
        &ctx.accounts.authority_record,
        &ctx.accounts.authority.key(),
    )?;
    let market = &mut ctx.accounts.market;
    let winner = market
        .status
        .winning_side()
        .ok_or(ErrorCode::MarketNotResolved)?;
    let total_winning = match winner {
        Side::Yes => market.total_yes_shares,
        Side::No => market.total_no_shares,
    };
    require!(total_winning == 0, ErrorCode::WinnersExist);

    let pools = market
        .yes_pool
        .checked_add(market.no_pool)
        .ok_or(ErrorCode::Overflow)?;
    require!(pools > 0, ErrorCode::NothingToSweep);

    // A3-I1: price the sweep from REALITY, not the field — the same
    // F2 clamp as `sweep_stale_claims`. On a legacy market with a
    // pre-M1-fix partial claim the pools FIELD still shows the full
    // distributable while the lamports were already reduced by the
    // legacy payout; sweeping the field sum would fail the solvency
    // guard forever (6035) and strand the true remainder. So clamp
    // to what the account actually holds above rent + fees, and zero
    // the fields regardless, so the record converges to the real
    // (empty) pools. The clamp uses the same rent formula as
    // `require_market_solvent`, so a clamped amount always passes
    // the guard below. (Unreachable via the program — a pools-field
    // overstatement requires a claim, and any claim implies
    // `total_winning > 0`, which the gate above contradicts — but the
    // clamp makes the forged-state corner behave instead of
    // stranding.)
    let rent_minimum = market_rent_minimum(&market.to_account_info())?;
    let true_remainder = market
        .to_account_info()
        .lamports()
        .saturating_sub(rent_minimum)
        .saturating_sub(market.fees_collected);
    let amount = pools.min(true_remainder);
    require!(amount > 0, ErrorCode::NothingToSweep);

    // L9: explicit rent guard before the debit. Only the pools move,
    // so the market keeps its rent-exempt minimum plus accrued fees.
    require_market_solvent(&market.to_account_info(), amount)?;

    // Same direct-lamports payout as claim/collect_fees: the system
    // program's `transfer` rejects a `from` account that carries data,
    // and the market PDA holds the Market struct. Only the pools move,
    // so the market keeps its rent-exempt minimum plus accrued fees.
    **market.to_account_info().try_borrow_mut_lamports()? -= amount;
    **ctx.accounts.authority.to_account_info().try_borrow_mut_lamports()? += amount;

    market.yes_pool = 0;
    market.no_pool = 0;
    // A sweep is a payout (to the authority, not a winner): record it in
    // total_paid_out so the audit-log replay identity — gross buys =
    // pools + fees held + payouts made + fees withdrawn — still holds.
    // Without this the app's replay check fails on swept markets.
    market.total_paid_out = market
        .total_paid_out
        .checked_add(amount)
        .ok_or(ErrorCode::Overflow)?;

    let seq = append_entry(
        &mut ctx.accounts.audit_log,
        page_index,
        AuditKind::SweepNoWinner,
        ctx.accounts.authority.key(),
        amount,
        winner.as_u8(),
        0,
        clock.unix_timestamp,
    )?;

    emit!(crate::PoolSwept {
        market: market.key(),
        authority: ctx.accounts.authority.key(),
        winner: winner.as_u8(),
        amount,
        seq,
    });
    Ok(())
}
