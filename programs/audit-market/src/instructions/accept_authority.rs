use anchor_lang::prelude::*;

use super::{
    audit::{append_entry, assert_audit_log_page, assert_page_sequence},
    guards::effective_authority,
};
use crate::{constants::*, error::ErrorCode, state::*};

#[derive(Accounts)]
#[instruction(market_id: u64)]
pub struct AcceptAuthority<'info> {
    #[account(mut)]
    pub new_authority: Signer<'info>,
    #[account(
        mut,
        seeds = [MARKET_SEED, market.authority.as_ref(), market_id.to_le_bytes().as_ref()],
        bump = market.bump
    )]
    pub market: Account<'info, Market>,
    /// The authority record for this market, created on the first
    /// accepted rotation and updated on later ones. `init_if_needed`
    /// because markets created before rotation have no record yet.
    ///
    /// M11 — WHY A SEPARATE ACCOUNT: `Market.authority` is part of
    /// the Market PDA seeds, so mutating it would make every later
    /// instruction fail its PDA check and brick the market. The
    /// record holds the effective authority instead; `Market.authority`
    /// is never written after creation.
    #[account(
        init_if_needed,
        payer = new_authority,
        space = 8 + AuthorityRecord::INIT_SPACE,
        seeds = [AUTHORITY_RECORD_SEED, market.key().as_ref()],
        bump
    )]
    pub authority_record: Account<'info, AuthorityRecord>,
    /// The pending rotation. Closed to the accepting authority on
    /// success — the proposal is single-use: once accepted there is
    /// nothing left to accept or cancel.
    #[account(
        mut,
        close = new_authority,
        seeds = [AUTHORITY_PROPOSAL_SEED, market.key().as_ref()],
        bump
    )]
    pub proposal: Account<'info, AuthorityProposal>,
    pub system_program: Program<'info, System>,
    /// CHECK: the audit-log page being appended to (page 0 is the legacy
    /// ["audit_log", market] account; pages >= 1 use ["audit_log_page",
    /// market, index]). Validated in the handler against `page_index`.
    #[account(mut)]
    pub audit_log: Account<'info, AuditLog>,
}

/// Accept a proposed authority rotation (M3, step 2 of 2).
///
/// Only the PROPOSED key may sign — that signature is the proof the
/// recipient controls the key, which the old single-step transfer
/// never required. On success the `AuthorityRecord` is updated, the
/// rotation is audit-logged (kind 10) and emitted, and the proposal
/// PDA is closed. The market PDA, its pools, its positions and its
/// log are untouched — only the gate changes, so an accepted rotation
/// can never strand a market. The old authority loses the gated
/// instructions from this transaction on; the new authority gains
/// them.
///
/// Accepting without a proposal fails: the proposal account does not
/// exist, so Anchor rejects it as uninitialized (3012).
pub fn handle_accept_authority(
    ctx: Context<AcceptAuthority>,
    market_id: u64,
    page_index: u16,
) -> Result<()> {
    let _ = market_id; // used only in the PDA seeds
    let clock = Clock::get()?;
    let market_key = ctx.accounts.market.key();
    assert_audit_log_page(&ctx.accounts.audit_log, &market_key, page_index)?;
    assert_page_sequence(ctx.remaining_accounts, &market_key, page_index)?;
    // The proposal is PDA-pinned to this market, but check the stored
    // field too (L4 spirit: never trust a stored field unchecked).
    require_keys_eq!(
        ctx.accounts.proposal.market,
        market_key,
        ErrorCode::Unauthorized
    );
    // Only the proposed key may accept.
    require_keys_eq!(
        ctx.accounts.proposal.proposed_authority,
        ctx.accounts.new_authority.key(),
        ErrorCode::Unauthorized
    );
    let proposed = ctx.accounts.proposal.proposed_authority;

    // F4 (Cemong): proposals expire after 7 days. A proposal that
    // lives forever could be accepted months later by a compromised
    // proposed key — and the proposer may not even remember making
    // it. Re-proposing is one transaction. The boundary is inclusive:
    // accepting exactly at proposed_at + 7 days still works.
    let expiry = ctx
        .accounts
        .proposal
        .proposed_at
        .checked_add(PROPOSAL_EXPIRY_SECS)
        .ok_or(ErrorCode::Overflow)?;
    require!(
        clock.unix_timestamp <= expiry,
        ErrorCode::ProposalExpired
    );

    // The outgoing authority, for the event: the record may have been
    // just created by `init_if_needed` (authority = default), in
    // which case the effective authority is still `Market.authority`.
    // Read it before mutating the record below.
    let current = effective_authority(
        &ctx.accounts.market,
        &market_key,
        &ctx.accounts.authority_record.to_account_info(),
    );

    let record = &mut ctx.accounts.authority_record;
    record.market = market_key;
    record.authority = proposed;
    // Write the canonical bump: the pre-fix binary never set this
    // field (its records carry 0), and leaving it unset would keep
    // the stored record inconsistent with its PDA.
    record.bump = ctx.bumps.authority_record;

    let seq = append_entry(
        &mut ctx.accounts.audit_log,
        page_index,
        AuditKind::AuthorityTransferred,
        ctx.accounts.new_authority.key(),
        0,
        0,
        0,
        clock.unix_timestamp,
    )?;

    emit!(crate::AuthorityTransferred {
        market: market_key,
        old_authority: current,
        new_authority: proposed,
        seq,
    });
    Ok(())
}
