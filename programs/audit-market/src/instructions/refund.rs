use anchor_lang::prelude::*;

use super::{
    audit::{
        append_entry, append_entry_or_spill, assert_audit_log_page, assert_page_sequence,
        page_sequence_len,
    },
    guards::require_market_solvent,
};
use crate::{constants::*, error::ErrorCode, state::*};

#[derive(Accounts)]
#[instruction(market_id: u64)]
pub struct Refund<'info> {
    #[account(mut)]
    pub buyer: Signer<'info>,
    #[account(
        mut,
        seeds = [MARKET_SEED, market.authority.as_ref(), market_id.to_le_bytes().as_ref()],
        bump = market.bump
    )]
    pub market: Account<'info, Market>,
    /// The buyer's position. Closed to the buyer on success — the
    /// rent comes back with the refund, and closing is the
    /// double-refund guard: a refunded position cannot be refunded
    /// or claimed again.
    #[account(
        mut,
        close = buyer,
        seeds = [POSITION_SEED, market.key().as_ref(), buyer.key().as_ref()],
        bump = position.bump
    )]
    pub position: Account<'info, Position>,
    /// CHECK: the audit-log page being appended to (page 0 is the legacy
    /// ["audit_log", market] account; pages >= 1 use ["audit_log_page",
    /// market, index]). Validated in the handler against `page_index`.
    /// The refund appends a second entry for the returned position
    /// rent (kind 11, L5): pass the next page as one extra remaining
    /// account, after the page-sequence predecessor, and it is used
    /// only when the refund entry fills the current page (M2 spill).
    #[account(mut)]
    pub audit_log: Account<'info, AuditLog>,
}

/// Refund a buyer of a market that never resolved (H1 escape hatch).
///
/// A bad feed (or a market nobody resolves inside the 24h settle
/// window) used to lock every buyer's funds permanently: resolve
/// fails forever, and claim/sweep both require a resolved market.
/// Once the market is 7 days past its end time — past the point any
/// resolve could still succeed — each buyer may reclaim exactly what
/// they put into the pools: total shares x 0.01 SOL. The 1% buy fee
/// stays in `fees_collected`, collectable by the authority via
/// `collect_fees`: the fee pays for the executed trade, and pool math
/// stays exact (the refund is exactly the net the buyer contributed).
/// The market stays Open but can never resolve after this point (any
/// settlement price would be older than the 1h freshness bound), so
/// refunding is the terminal state for these funds.
pub fn handle_refund(ctx: Context<Refund>, market_id: u64, page_index: u16) -> Result<()> {
    let _ = market_id; // used only in the PDA seeds
    let clock = Clock::get()?;
    let market_key = ctx.accounts.market.key();
    assert_audit_log_page(&ctx.accounts.audit_log, &market_key, page_index)?;
    // L5/M2: the remaining accounts are the page-sequence predecessor
    // (for page >= 1) plus, optionally, the next page as a spill
    // target for the kind-11 rent entry. Anything else is rejected.
    let seq_len = page_sequence_len(page_index);
    require!(
        ctx.remaining_accounts.len() == seq_len
            || ctx.remaining_accounts.len() == seq_len + 1,
        ErrorCode::InvalidAuditLogPage
    );
    assert_page_sequence(&ctx.remaining_accounts[..seq_len], &market_key, page_index)?;
    let market = &mut ctx.accounts.market;
    require!(
        market.status == MarketStatus::Open,
        ErrorCode::MarketNotOpen
    );
    let grace_end = market
        .end_timestamp
        .checked_add(REFUND_GRACE_SECS)
        .ok_or(ErrorCode::Overflow)?;
    require!(
        clock.unix_timestamp >= grace_end,
        ErrorCode::RefundTooEarly
    );
    let position = &mut ctx.accounts.position;
    require_keys_eq!(
        position.owner,
        ctx.accounts.buyer.key(),
        ErrorCode::Unauthorized
    );
    let total_shares = position
        .yes_shares
        .checked_add(position.no_shares)
        .ok_or(ErrorCode::Overflow)?;
    require!(total_shares > 0, ErrorCode::NothingToRefund);

    // Net refund: shares x share price — exactly the net the buyer
    // contributed to the pools. The buy fee is not refunded.
    let yes_refund = position
        .yes_shares
        .checked_mul(SHARE_PRICE_LAMPORTS)
        .ok_or(ErrorCode::Overflow)?;
    let no_refund = position
        .no_shares
        .checked_mul(SHARE_PRICE_LAMPORTS)
        .ok_or(ErrorCode::Overflow)?;
    let refund = yes_refund
        .checked_add(no_refund)
        .ok_or(ErrorCode::Overflow)?;

    market.yes_pool = market
        .yes_pool
        .checked_sub(yes_refund)
        .ok_or(ErrorCode::Overflow)?;
    market.no_pool = market
        .no_pool
        .checked_sub(no_refund)
        .ok_or(ErrorCode::Overflow)?;
    market.total_yes_shares = market
        .total_yes_shares
        .checked_sub(position.yes_shares)
        .ok_or(ErrorCode::Overflow)?;
    market.total_no_shares = market
        .total_no_shares
        .checked_sub(position.no_shares)
        .ok_or(ErrorCode::Overflow)?;
    // A refund is a payout, like a claim or a sweep: record it in
    // total_paid_out so the audit-log replay identity — gross buys =
    // pools + fees held + payouts made + fees withdrawn — still holds.
    market.total_paid_out = market
        .total_paid_out
        .checked_add(refund)
        .ok_or(ErrorCode::Overflow)?;

    // L9: explicit rent guard before the debit. The refund is exactly
    // the net the buyer contributed to the pools, so the market keeps
    // its rent-exempt minimum plus the accrued fees.
    require_market_solvent(&market.to_account_info(), refund)?;

    // Same direct-lamports payout as claim: the system program's
    // `transfer` rejects a `from` account that carries data, and the
    // market PDA holds the Market struct. The refund comes only from
    // the pools, so the market keeps its rent-exempt minimum plus the
    // accrued fees.
    **market.to_account_info().try_borrow_mut_lamports()? -= refund;
    **ctx.accounts.buyer.to_account_info().try_borrow_mut_lamports()? += refund;

    let seq = append_entry(
        &mut ctx.accounts.audit_log,
        page_index,
        AuditKind::Refund,
        ctx.accounts.buyer.key(),
        refund,
        0,
        0,
        clock.unix_timestamp,
    )?;

    emit!(crate::Refunded {
        market: market.key(),
        buyer: ctx.accounts.buyer.key(),
        amount: refund,
        seq,
    });

    // L5: the position close returns its rent-exempt balance to the
    // buyer — log it as its own kind-11 entry (like close_position),
    // so no lamport flow is unlogged: kind 7 is the net refund only,
    // kind 11 is the rent. The rent is read now: Anchor's `close`
    // constraint moves the lamports after this handler returns. Same
    // page when there is room, else spill to the next page (M2).
    let rent = ctx.accounts.position.to_account_info().lamports();
    let rent_seq = append_entry_or_spill(
        &mut ctx.accounts.audit_log,
        page_index,
        AuditKind::PositionClosed,
        ctx.accounts.buyer.key(),
        rent,
        0,
        0,
        clock.unix_timestamp,
        &market_key,
        ctx.remaining_accounts,
        seq_len,
    )?;

    emit!(crate::PositionClosed {
        market: market_key,
        owner: ctx.accounts.buyer.key(),
        amount: rent,
        seq: rent_seq,
    });
    Ok(())
}
