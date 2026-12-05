use anchor_lang::prelude::*;

use super::audit::{append_entry, assert_audit_log_page, assert_page_sequence};
use crate::{constants::*, error::ErrorCode, state::*};

#[derive(Accounts)]
#[instruction(market_id: u64)]
pub struct ClosePosition<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(
        mut,
        seeds = [MARKET_SEED, market.authority.as_ref(), market_id.to_le_bytes().as_ref()],
        bump = market.bump
    )]
    pub market: Account<'info, Market>,
    /// The owner's position. Closed to the owner on success — the
    /// rent-exempt balance comes back with it, and closing is the
    /// guard against closing twice (the account no longer exists).
    #[account(
        mut,
        close = owner,
        seeds = [POSITION_SEED, market.key().as_ref(), owner.key().as_ref()],
        bump = position.bump
    )]
    pub position: Account<'info, Position>,
    /// CHECK: the audit-log page being appended to (page 0 is the legacy
    /// ["audit_log", market] account; pages >= 1 use ["audit_log_page",
    /// market, index]). Validated in the handler against `page_index`.
    #[account(mut)]
    pub audit_log: Account<'info, AuditLog>,
}

/// Close a settled position and return its rent (L8).
///
/// Every first buy permanently locked the position account's
/// rent-exempt balance (~0.0015 SOL) with no way back, even after
/// the owner claimed. A position may be closed once the market is
/// resolved and the position can no longer pay out: the owner
/// already claimed, the owner holds no winning shares (a loser), or
/// the 30-day claim deadline has passed (a late claim is refused
/// anyway, so closing forfeits nothing). Closing an unclaimed
/// winner's position before the deadline is refused — it would
/// silently forfeit their winnings.
///
/// The rent is read before the close (Anchor closes the account
/// after the handler returns) and logged as a kind-11 entry, so the
/// replay can see it. Kind 11 is rent, not a payout and not a fee:
/// the replay and `sync_paid_out` never count it in either sum.
pub fn handle_close_position(
    ctx: Context<ClosePosition>,
    market_id: u64,
    page_index: u16,
) -> Result<()> {
    let _ = market_id; // used only in the PDA seeds
    let clock = Clock::get()?;
    let market_key = ctx.accounts.market.key();
    assert_audit_log_page(&ctx.accounts.audit_log, &market_key, page_index)?;
    assert_page_sequence(ctx.remaining_accounts, &market_key, page_index)?;
    let market = &ctx.accounts.market;
    let winner = market
        .status
        .winning_side()
        .ok_or(ErrorCode::MarketNotResolved)?;
    let position = &ctx.accounts.position;
    require_keys_eq!(
        position.owner,
        ctx.accounts.owner.key(),
        ErrorCode::Unauthorized
    );
    let winning_shares = match winner {
        Side::Yes => position.yes_shares,
        Side::No => position.no_shares,
    };
    // L8 eligibility: claimed, a loser, or past the claim deadline.
    // Before the deadline an unclaimed winner still has a live claim.
    let claim_deadline = market
        .end_timestamp
        .checked_add(CLAIM_DEADLINE_SECS)
        .ok_or(ErrorCode::Overflow)?;
    let closeable = position.claimed
        || winning_shares == 0
        || clock.unix_timestamp >= claim_deadline;
    require!(closeable, ErrorCode::PositionNotCloseable);

    // The rent the close returns: the position account's whole
    // balance (it holds nothing but its rent-exempt minimum — pools
    // and fees live in the market account). Read now: Anchor's
    // `close` constraint moves the lamports after this handler.
    let rent = ctx.accounts.position.to_account_info().lamports();

    let seq = append_entry(
        &mut ctx.accounts.audit_log,
        page_index,
        AuditKind::PositionClosed,
        ctx.accounts.owner.key(),
        rent,
        0,
        0,
        clock.unix_timestamp,
    )?;

    emit!(crate::PositionClosed {
        market: market_key,
        owner: ctx.accounts.owner.key(),
        amount: rent,
        seq,
    });
    Ok(())
}
