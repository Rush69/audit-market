use anchor_lang::prelude::*;

use super::guards::{effective_authority, require_effective_authority};
use crate::{constants::*, error::ErrorCode, state::*};

#[derive(Accounts)]
#[instruction(market_id: u64)]
pub struct ProposeAuthority<'info> {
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
    /// a rotation by omitting the account and falling back to
    /// `Market.authority`.
    #[account(
        seeds = [AUTHORITY_RECORD_SEED, market.key().as_ref()],
        bump
    )]
    pub authority_record: UncheckedAccount<'info>,
    /// The pending rotation for this market. `init_if_needed` because
    /// a new proposal overwrites an old one — proposing again replaces
    /// the proposed authority (and the timestamp) instead of failing.
    ///
    /// M3 (self-audit #2): rotation is two-step. The old single-step
    /// `transfer_authority` is gone: a typo'd or lost new key
    /// irreversibly locked fees + sweeps in one click. Now the current
    /// effective authority proposes here, and only the proposed key
    /// signing `accept_authority` applies the rotation — proof the
    /// recipient controls the key before anything changes.
    #[account(
        init_if_needed,
        payer = authority,
        space = 8 + AuthorityProposal::INIT_SPACE,
        seeds = [AUTHORITY_PROPOSAL_SEED, market.key().as_ref()],
        bump
    )]
    pub proposal: Account<'info, AuthorityProposal>,
    pub system_program: Program<'info, System>,
}

/// Propose a new authority for a market (M3, step 1 of 2).
///
/// Only the current effective authority (the record's authority when
/// a record exists, else `Market.authority`) may propose. The
/// proposal changes NOTHING yet: the old authority keeps gating
/// collect_fees / sweep_no_winner / sync_paid_out /
/// sweep_stale_claims until the proposed key accepts. Proposing again
/// overwrites the previous proposal. The proposal can be withdrawn
/// with `cancel_proposal`.
pub fn handle_propose_authority(
    ctx: Context<ProposeAuthority>,
    market_id: u64,
    new_authority: Pubkey,
) -> Result<()> {
    let _ = market_id; // used only in the PDA seeds
    let clock = Clock::get()?;
    let market_key = ctx.accounts.market.key();
    require_effective_authority(
        &ctx.accounts.market,
        &market_key,
        &ctx.accounts.authority_record,
        &ctx.accounts.authority.key(),
    )?;
    let current = effective_authority(
        &ctx.accounts.market,
        &market_key,
        &ctx.accounts.authority_record,
    );
    require!(
        new_authority != Pubkey::default() && new_authority != current,
        ErrorCode::InvalidNewAuthority
    );

    let proposal = &mut ctx.accounts.proposal;
    proposal.market = market_key;
    proposal.proposed_authority = new_authority;
    proposal.proposed_at = clock.unix_timestamp;

    emit!(crate::AuthorityProposed {
        market: market_key,
        old_authority: current,
        proposed_authority: new_authority,
        proposed_at: clock.unix_timestamp,
    });
    Ok(())
}
