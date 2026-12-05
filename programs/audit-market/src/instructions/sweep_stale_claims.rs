use anchor_lang::prelude::*;

use super::{
    audit::{append_entry, assert_audit_log_page, assert_page_sequence},
    guards::{market_rent_minimum, require_effective_authority, require_market_solvent},
};
use crate::{constants::*, error::ErrorCode, state::*};

#[derive(Accounts)]
#[instruction(market_id: u64)]
pub struct SweepStaleClaims<'info> {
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

/// Sweep unclaimed winnings after the claim deadline (M3).
///
/// If any winner never claims (lost key, forgets, dust-size position),
/// their full pro-rata payout stays locked in the market PDA forever:
/// `sweep_no_winner` requires zero winning shares, so it can never
/// touch a market with an inactive winner. Winners have until end +
/// 24h + 30 days to claim — a full month from the latest possible
/// resolve — and `claim` refuses after that deadline, so after it the
/// pools hold only money nobody can claim. The authority may then
/// sweep exactly that remainder (`yes_pool + no_pool` — claims
/// decrement the pools as they pay out, see M1, so the pool sum is
/// the unclaimed remainder) to themselves; the 1% buy fee stays separate in
/// `fees_collected`, collectable via `collect_fees` as before. This is
/// an economics change, not just a patch: unclaimed winnings go to
/// the market creator, and the UI says so in the buy flow.
pub fn handle_sweep_stale_claims(
    ctx: Context<SweepStaleClaims>,
    market_id: u64,
    page_index: u16,
) -> Result<()> {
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
    let deadline = market
        .end_timestamp
        .checked_add(CLAIM_DEADLINE_SECS)
        .ok_or(ErrorCode::Overflow)?;
    require!(
        clock.unix_timestamp >= deadline,
        ErrorCode::StaleSweepTooEarly
    );

    let pools = market
        .yes_pool
        .checked_add(market.no_pool)
        .ok_or(ErrorCode::Overflow)?;
    // M1: claims now decrement the pools by each payout, so the pool
    // sum IS the unclaimed remainder — sweep it raw. (Before M1 the
    // pools still showed the full pre-claim totals and payouts already
    // made had to be subtracted, or money already paid to a winner
    // would have been swept to the authority a second time. That
    // subtraction is now wrong: it would under-sweep by exactly the
    // amount already claimed.) After the final claim the pools are
    // zeroed (dust goes to fees), so a zero pool sum means there is
    // nothing left to sweep.
    //
    // F2 (Cemong): the sweep is priced from REALITY, not the field.
    // On a legacy market with a pre-M1-fix partial claim the pools
    // FIELD still shows the full distributable while the lamports
    // were already reduced by the legacy payout — sweeping the field
    // sum would fail the solvency guard forever (6035) and strand
    // the true remainder. So clamp to what the account actually
    // holds above rent + fees, and zero the fields regardless, so
    // the record converges to the real (empty) pools. The clamp uses
    // the same rent formula as `require_market_solvent`, so a
    // clamped amount always passes the guard below.
    require!(pools > 0, ErrorCode::NothingToSweep);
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

    // Same direct-lamports payout as claim/sweep_no_winner: the system
    // program's `transfer` rejects a `from` account that carries data,
    // and the market PDA holds the Market struct. Only the pools move,
    // so the market keeps its rent-exempt minimum plus accrued fees.
    **market.to_account_info().try_borrow_mut_lamports()? -= amount;
    **ctx.accounts.authority.to_account_info().try_borrow_mut_lamports()? += amount;

    market.yes_pool = 0;
    market.no_pool = 0;
    // A stale sweep is a payout (to the authority, not a winner):
    // record it in total_paid_out so the audit-log replay identity
    // still holds.
    market.total_paid_out = market
        .total_paid_out
        .checked_add(amount)
        .ok_or(ErrorCode::Overflow)?;

    let seq = append_entry(
        &mut ctx.accounts.audit_log,
        page_index,
        AuditKind::StaleClaimSweep,
        ctx.accounts.authority.key(),
        amount,
        winner.as_u8(),
        0,
        clock.unix_timestamp,
    )?;

    emit!(crate::StaleClaimsSwept {
        market: market.key(),
        authority: ctx.accounts.authority.key(),
        winner: winner.as_u8(),
        amount,
        seq,
    });
    Ok(())
}
