use anchor_lang::prelude::*;

use super::guards::require_effective_authority;
use crate::{constants::*, error::ErrorCode, state::*};

#[derive(Accounts)]
#[instruction(market_id: u64)]
pub struct CancelProposal<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(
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
    /// the gate by omitting the account and falling back to
    /// `Market.authority`.
    #[account(
        seeds = [AUTHORITY_RECORD_SEED, market.key().as_ref()],
        bump
    )]
    pub authority_record: UncheckedAccount<'info>,
    /// The pending rotation. Closed to the current authority on
    /// success — withdrawing a proposal refunds its rent to the
    /// authority that cancels it.
    #[account(
        mut,
        close = authority,
        seeds = [AUTHORITY_PROPOSAL_SEED, market.key().as_ref()],
        bump
    )]
    pub proposal: Account<'info, AuthorityProposal>,
}

/// Withdraw a proposed authority rotation (M3).
///
/// Only the current effective authority may cancel — the proposed key
/// cannot withdraw its own proposal, and nobody else can either. The
/// rotation never took effect (proposing changes nothing), so
/// cancelling changes nothing either, except the proposal PDA closes
/// and its rent returns. Cancelling without a proposal fails: the
/// proposal account does not exist, so Anchor rejects it as
/// uninitialized (3012).
pub fn handle_cancel_proposal(ctx: Context<CancelProposal>, market_id: u64) -> Result<()> {
    let _ = market_id; // used only in the PDA seeds
    let market_key = ctx.accounts.market.key();
    require_effective_authority(
        &ctx.accounts.market,
        &market_key,
        &ctx.accounts.authority_record,
        &ctx.accounts.authority.key(),
    )?;
    // The proposal is PDA-pinned to this market, but check the stored
    // field too (L4 spirit: never trust a stored field unchecked).
    require_keys_eq!(
        ctx.accounts.proposal.market,
        market_key,
        ErrorCode::Unauthorized
    );

    emit!(crate::AuthorityProposalCancelled {
        market: market_key,
        authority: ctx.accounts.authority.key(),
        proposed_authority: ctx.accounts.proposal.proposed_authority,
    });
    Ok(())
}
