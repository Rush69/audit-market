use anchor_lang::prelude::*;

use super::audit::audit_log_page_pda;
use crate::{constants::*, error::ErrorCode, state::*};

#[derive(Accounts)]
#[instruction(market_id: u64, page_index: u16)]
pub struct CreateAuditLogPage<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(
        seeds = [MARKET_SEED, market.authority.as_ref(), market_id.to_le_bytes().as_ref()],
        bump = market.bump
    )]
    pub market: Account<'info, Market>,
    /// CHECK: previous page (page_index - 1); validated in the handler:
    /// it must be the correct PDA for that index and it must be full.
    pub prev_page: UncheckedAccount<'info>,
    #[account(
        init,
        payer = payer,
        space = 8 + AuditLog::INIT_SPACE,
        seeds = [AUDIT_LOG_PAGE_SEED, market.key().as_ref(), page_index.to_le_bytes().as_ref()],
        bump
    )]
    pub new_page: Account<'info, AuditLog>,
    pub system_program: Program<'info, System>,
}

/// Create the next audit-log page for a market.
///
/// A market's log is paged at MAX_AUDIT_ENTRIES entries per page so no
/// market can brick at 128 total actions (C1). Page 0 is the legacy
/// ["audit_log", market] account; this creates page N >= 1, and only
/// once page N-1 is (nearly) full — so pages fill strictly in order
/// and sequence numbers stay gapless. Anyone may pay for the page
/// (the caller funds the ~0.06 SOL rent); the app creates pages
/// transparently before the action that needs one, and the check below
/// stops a page from being created ahead of need.
///
/// Creating a page appends NOTHING to the log: page creation is not a
/// market action, and it must succeed exactly at the boundary — when
/// the current page is full — without consuming a log slot itself.
///
/// M2 (self-audit #2): the threshold is >= MAX - 1 (127), not == 128.
/// A final claim appends TWO entries — the claim, then the dust —
/// and when the page holds 127 entries the claim fills it and the dust
/// has nowhere to go. The dust spills to the next page (see
/// `append_entry_or_spill`), but that page must already exist when
/// the claim lands — and it could not be created yet, because page
/// creation required the current page to be full. Allowing creation
/// at 127 unblocks the spill. Append gating stays strict: appending
/// to page N+1 still requires page N to be FULL (see
/// `assert_page_sequence`), so the early-created page cannot receive
/// entries out of order and sequence numbers stay gapless.
pub fn handle_create_audit_log_page<'a>(
    ctx: Context<'a, CreateAuditLogPage<'a>>,
    market_id: u64,
    page_index: u16,
) -> Result<()> {
    let _ = market_id; // used only in the PDA seeds
    require!(page_index >= 1, ErrorCode::InvalidAuditLogPage);
    let market_key = ctx.accounts.market.key();
    let (expected_prev, _bump) = audit_log_page_pda(&market_key, page_index - 1);
    require!(
        ctx.accounts.prev_page.key == &expected_prev,
        ErrorCode::InvalidAuditLogPage
    );
    let prev = Account::<AuditLog>::try_from(&ctx.accounts.prev_page)?;
    require!(
        prev.entry_count as usize >= MAX_AUDIT_ENTRIES - 1,
        ErrorCode::AuditLogPageNotFull
    );

    let new_page = &mut ctx.accounts.new_page;
    new_page.market = market_key;
    new_page.entry_count = 0;
    new_page.bump = ctx.bumps.new_page;
    new_page.entries = Vec::new();

    emit!(crate::AuditLogPageCreated {
        market: market_key,
        page_index,
    });
    Ok(())
}
