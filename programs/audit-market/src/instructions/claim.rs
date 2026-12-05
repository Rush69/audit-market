use anchor_lang::prelude::*;

use super::{
    audit::{append_entry, append_entry_or_spill, assert_audit_log_page, assert_page_sequence, page_sequence_len},
    guards::require_market_solvent,
};
use crate::{constants::*, error::ErrorCode, state::*};

#[derive(Accounts)]
#[instruction(market_id: u64)]
pub struct Claim<'info> {
    #[account(mut)]
    pub claimer: Signer<'info>,
    #[account(
        mut,
        seeds = [MARKET_SEED, market.authority.as_ref(), market_id.to_le_bytes().as_ref()],
        bump = market.bump
    )]
    pub market: Account<'info, Market>,
    #[account(
        mut,
        seeds = [POSITION_SEED, market.key().as_ref(), claimer.key().as_ref()],
        bump = position.bump
    )]
    pub position: Account<'info, Position>,
    /// CHECK: the audit-log page being appended to (page 0 is the legacy
    /// ["audit_log", market] account; pages >= 1 use ["audit_log_page",
    /// market, index]). Validated in the handler against `page_index`.
    /// A final claim may also append its dust entry to the NEXT page
    /// (M2): pass that page as one extra remaining account, after the
    /// page-sequence predecessor, and it is used only when the current
    /// page fills exactly with the claim entry.
    #[account(mut)]
    pub audit_log: Account<'info, AuditLog>,
}

pub fn handle_claim(ctx: Context<Claim>, market_id: u64, page_index: u16) -> Result<()> {
    let _ = market_id; // used only in the PDA seeds
    let clock = Clock::get()?;
    let market_key = ctx.accounts.market.key();
    assert_audit_log_page(&ctx.accounts.audit_log, &market_key, page_index)?;
    // M2: the remaining accounts are the page-sequence predecessor
    // (for page >= 1) plus, optionally, the next page as a dust-spill
    // target. Anything else is rejected.
    let seq_len = page_sequence_len(page_index);
    require!(
        ctx.remaining_accounts.len() == seq_len
            || ctx.remaining_accounts.len() == seq_len + 1,
        ErrorCode::InvalidAuditLogPage
    );
    assert_page_sequence(&ctx.remaining_accounts[..seq_len], &market_key, page_index)?;
    let market = &mut ctx.accounts.market;
    let winner = market
        .status
        .winning_side()
        .ok_or(ErrorCode::MarketNotResolved)?;
    // M3: winners have until end + 24h + 30 days to claim. After that
    // the authority may sweep the unclaimed remainder (see
    // sweep_stale_claims), so a late claim must fail here rather than
    // silently pay 0 from emptied pools.
    let claim_deadline = market
        .end_timestamp
        .checked_add(CLAIM_DEADLINE_SECS)
        .ok_or(ErrorCode::Overflow)?;
    require!(
        clock.unix_timestamp < claim_deadline,
        ErrorCode::ClaimDeadlinePassed
    );
    let position = &mut ctx.accounts.position;
    // A3-I4: defense-in-depth — the stored owner must be the signer,
    // as `refund` and `close_position` already check. The PDA seeds
    // already bind the position to [position, market, claimer] and
    // only this program can write it, so no path can plant a
    // mismatched owner here; the check makes the invariant explicit
    // instead of seed-implied.
    require_keys_eq!(
        position.owner,
        ctx.accounts.claimer.key(),
        ErrorCode::Unauthorized
    );
    require!(!position.claimed, ErrorCode::AlreadyClaimed);

    let (winning_shares, total_winning) = match winner {
        Side::Yes => (position.yes_shares, market.total_yes_shares),
        Side::No => (position.no_shares, market.total_no_shares),
    };
    require!(winning_shares > 0, ErrorCode::NoWinningShares);
    require!(total_winning > 0, ErrorCode::NoWinningShares);

    // Winners split the whole pool (both sides, net of fees) pro-rata.
    //
    // M1 (self-audit #2): the distributable is the FROZEN share total
    // times the share price — not pools + total_paid_out. The old
    // formula double-counted on a market with a pre-fix partial claim:
    // the first binary paid claims WITHOUT decrementing the pools, so
    // pools still showed the full distributable AND total_paid_out was
    // already > 0 — the next claimer was overpaid and the last winner
    // stranded. The share totals are frozen after resolve (buys and
    // refunds both need Open), and on every honest path shares x price
    // equals pools + paid_out exactly, so this also REPAIRS legacy
    // markets: every winner gets their correct pro-rata share. (The
    // pools FIELD still overstates mid-settlement on a legacy market
    // and converges to 0 at the final claim / sweep; terminal state
    // is correct.)
    let total_shares = (market.total_yes_shares as u128)
        .checked_add(market.total_no_shares as u128)
        .ok_or(ErrorCode::Overflow)?;
    let distributable: u64 = total_shares
        .checked_mul(SHARE_PRICE_LAMPORTS as u128)
        .ok_or(ErrorCode::Overflow)?
        .try_into()
        .map_err(|_| ErrorCode::Overflow)?;
    let payout = (winning_shares as u128)
        .checked_mul(distributable as u128)
        .ok_or(ErrorCode::Overflow)?
        .checked_div(total_winning as u128)
        .ok_or(ErrorCode::Overflow)? as u64;

    // L9: explicit rent guard before the debit. The payout comes only
    // from the pools, and payouts so far + this payout never exceed
    // the distributable (see M1), so the market always keeps its
    // rent-exempt minimum plus the accrued fees.
    require_market_solvent(&market.to_account_info(), payout)?;

    // Pay from the market PDA (the pool holder). The system program's
    // `transfer` cannot be used here: it rejects a `from` account that
    // carries data, and the market PDA holds the Market struct. Move
    // lamports directly instead: the market PDA is owned by this program
    // (so we may debit it) and any mutable account may be credited.
    // The payout comes only from the pools, so the market always keeps
    // its rent-exempt minimum plus the accrued fees.
    **market.to_account_info().try_borrow_mut_lamports()? -= payout;
    **ctx.accounts.claimer.to_account_info().try_borrow_mut_lamports()? += payout;

    // M1: decrement the pools by the payout, winning pool first and
    // the losing pool for the rest — the payout is drawn from the
    // whole distributable, which spans both pools. The remainder is
    // always within the losing pool: total payouts never exceed the
    // distributable (each is a floor of a pro-rata share), so the
    // pools stay >= 0 and the replay identity (gross buys = pools +
    // fees held + payouts + fees withdrawn) holds after every claim,
    // not just the final one.
    let winning_pool_balance = match winner {
        Side::Yes => market.yes_pool,
        Side::No => market.no_pool,
    };
    let from_winning = payout.min(winning_pool_balance);
    let from_losing = payout
        .checked_sub(from_winning)
        .ok_or(ErrorCode::Overflow)?;
    match winner {
        Side::Yes => {
            market.yes_pool = market
                .yes_pool
                .checked_sub(from_winning)
                .ok_or(ErrorCode::Overflow)?;
            market.no_pool = market
                .no_pool
                .checked_sub(from_losing)
                .ok_or(ErrorCode::Overflow)?;
        }
        Side::No => {
            market.no_pool = market
                .no_pool
                .checked_sub(from_winning)
                .ok_or(ErrorCode::Overflow)?;
            market.yes_pool = market
                .yes_pool
                .checked_sub(from_losing)
                .ok_or(ErrorCode::Overflow)?;
        }
    }

    position.claimed = true;
    market.total_paid_out = market
        .total_paid_out
        .checked_add(payout)
        .ok_or(ErrorCode::Overflow)?;
    market.claimed_winning_shares = market
        .claimed_winning_shares
        .checked_add(winning_shares)
        .ok_or(ErrorCode::Overflow)?;

    let seq = append_entry(
        &mut ctx.accounts.audit_log,
        page_index,
        AuditKind::Claim,
        ctx.accounts.claimer.key(),
        payout,
        winner.as_u8(),
        0,
        clock.unix_timestamp,
    )?;

    emit!(crate::PayoutClaimed {
        market: market.key(),
        claimer: ctx.accounts.claimer.key(),
        side: winner.as_u8(),
        shares: winning_shares,
        payout,
        seq,
    });

    // Final claim: the integer-division dust (distributable minus
    // payouts so far, 0 <= dust < number of claimants) goes to fees
    // and the pools are zeroed. M2: log the dust as its own entry
    // (kind 9, only when > 0) right after the claim entry, so the
    // replay can explain the extra lamports in `fees_collected` —
    // before this fix the dust was booked silently and the app's fee
    // check failed on every correct multi-winner market. The pools
    // now sum to exactly the dust (each claim decremented them), so
    // zeroing them here is the same statement as before.
    if market.claimed_winning_shares == total_winning {
        let dust = distributable
            .checked_sub(market.total_paid_out)
            .ok_or(ErrorCode::Overflow)?;
        if dust > 0 {
            market.fees_collected = market
                .fees_collected
                .checked_add(dust)
                .ok_or(ErrorCode::Overflow)?;
            // M2: the dust entry spills to the next page when this
            // claim entry filled the current page — the caller passes
            // that page as an extra remaining account (see the
            // `audit_log` account docs). Without it the claim fails
            // with AuditLogFull exactly as before.
            let dust_seq = append_entry_or_spill(
                &mut ctx.accounts.audit_log,
                page_index,
                AuditKind::DustToFees,
                ctx.accounts.claimer.key(),
                dust,
                winner.as_u8(),
                0,
                clock.unix_timestamp,
                &market_key,
                ctx.remaining_accounts,
                seq_len,
            )?;
            emit!(crate::DustToFees {
                market: market.key(),
                claimer: ctx.accounts.claimer.key(),
                side: winner.as_u8(),
                amount: dust,
                seq: dust_seq,
            });
        }
        market.yes_pool = 0;
        market.no_pool = 0;
    }

    Ok(())
}
