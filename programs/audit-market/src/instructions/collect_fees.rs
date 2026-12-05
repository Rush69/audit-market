use anchor_lang::prelude::*;

use super::{
    audit::{append_entry, assert_audit_log_page, assert_page_sequence},
    guards::{require_effective_authority, require_market_solvent},
};
use crate::{constants::*, error::ErrorCode, state::*};

#[derive(Accounts)]
#[instruction(market_id: u64)]
pub struct CollectFees<'info> {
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

pub fn handle_collect_fees(ctx: Context<CollectFees>, market_id: u64, page_index: u16) -> Result<()> {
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
    // L7 — NO lifecycle gate on purpose. The audit flagged that fees
    // could be collected before resolve; the stated reason was that
    // an early collection burns a scarce audit-log slot, and C1's
    // paging removed that scarcity. Collecting early is economically
    // neutral — fees are tracked separately from the pools, so the
    // pools (and every payout) are untouched — and a gate would
    // remove a legitimate authority action (e.g. collecting before
    // rotating the authority away). The UI states the same.
    let market = &mut ctx.accounts.market;
    let amount = market.fees_collected;
    require!(amount > 0, ErrorCode::NoFeesToCollect);

    // L9: explicit rent guard — the debit must leave the market's
    // rent-exempt minimum behind. Fees are a subset of the market's
    // lamports above that minimum on every honest path.
    require_market_solvent(&market.to_account_info(), amount)?;

    // Same direct-lamports payout as claim: the system program's
    // `transfer` rejects a `from` account that carries data, and the
    // market PDA holds the Market struct. Fees are a subset of the
    // market's lamports above its rent-exempt minimum.
    **market.to_account_info().try_borrow_mut_lamports()? -= amount;
    **ctx.accounts.authority.to_account_info().try_borrow_mut_lamports()? += amount;

    market.fees_collected = 0;

    let seq = append_entry(
        &mut ctx.accounts.audit_log,
        page_index,
        AuditKind::CollectFees,
        ctx.accounts.authority.key(),
        amount,
        0,
        0,
        clock.unix_timestamp,
    )?;

    emit!(crate::FeesCollected {
        market: market.key(),
        authority: ctx.accounts.authority.key(),
        amount,
        seq,
    });
    Ok(())
}
