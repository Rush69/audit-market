//! Audit-anchored prediction market.
//!
//! Binary YES/NO markets settled by a Pyth price feed. Every fill, fee,
//! resolution and claim is recorded twice: once as an Anchor event (in the
//! transaction logs) and once in an append-only on-chain audit-log account,
//! so anyone can verify fills, fees and resolutions from chain data alone.
//!
//! Pricing is parimutuel with a fixed share price of 0.01 SOL: every share
//! costs the same, and winners split the whole pool (both sides, net of
//! fees) pro-rata. See README.md for the full design.

pub mod constants;
pub mod error;
pub mod instructions;
pub mod pyth;
pub mod state;

use anchor_lang::prelude::*;

pub use constants::*;
pub use instructions::*;
pub use state::*;

declare_id!("CcWqqUbEEiVEjFivCseF8jJHsYeZYP3AnDQsBjXdfTYs");

#[program]
pub mod audit_market {
    use super::*;

    pub fn create_market(
        ctx: Context<CreateMarket>,
        market_id: u64,
        question: String,
        end_timestamp: i64,
        pyth_feed: Pubkey,
        threshold_price: i64,
        fee_bps: u16,
    ) -> Result<()> {
        instructions::create_market::handle_create_market(
            ctx,
            market_id,
            question,
            end_timestamp,
            pyth_feed,
            threshold_price,
            fee_bps,
        )
    }

    pub fn buy(ctx: Context<Buy>, market_id: u64, side: Side, amount: u64, page_index: u16) -> Result<()> {
        instructions::buy::handle_buy(ctx, market_id, side, amount, page_index)
    }

    pub fn resolve(ctx: Context<Resolve>, market_id: u64, page_index: u16) -> Result<()> {
        instructions::resolve::handle_resolve(ctx, market_id, page_index)
    }

    /// Bind the ETH/BTC quote leg to a BTC-base market (#7): the market
    /// then settles on ETH/USD = ETH/BTC x BTC/USD. Authority only,
    /// before the first buy; the record is never mutated afterwards.
    pub fn init_composite_feed(
        ctx: Context<InitCompositeFeed>,
        market_id: u64,
        quote_feed: Pubkey,
    ) -> Result<()> {
        instructions::init_composite_feed::handle_init_composite_feed(ctx, market_id, quote_feed)
    }

    pub fn claim(ctx: Context<Claim>, market_id: u64, page_index: u16) -> Result<()> {
        instructions::claim::handle_claim(ctx, market_id, page_index)
    }

    pub fn collect_fees(ctx: Context<CollectFees>, market_id: u64, page_index: u16) -> Result<()> {
        instructions::collect_fees::handle_collect_fees(ctx, market_id, page_index)
    }

    pub fn sweep_no_winner(ctx: Context<SweepNoWinner>, market_id: u64, page_index: u16) -> Result<()> {
        instructions::sweep_no_winner::handle_sweep_no_winner(ctx, market_id, page_index)
    }

    pub fn refund(ctx: Context<Refund>, market_id: u64, page_index: u16) -> Result<()> {
        instructions::refund::handle_refund(ctx, market_id, page_index)
    }

    pub fn sweep_stale_claims(ctx: Context<SweepStaleClaims>, market_id: u64, page_index: u16) -> Result<()> {
        instructions::sweep_stale_claims::handle_sweep_stale_claims(ctx, market_id, page_index)
    }

    pub fn sync_paid_out(ctx: Context<SyncPaidOut>, market_id: u64, page_index: u16) -> Result<()> {
        instructions::sync_paid_out::handle_sync_paid_out(ctx, market_id, page_index)
    }

    pub fn propose_authority(
        ctx: Context<ProposeAuthority>,
        market_id: u64,
        new_authority: Pubkey,
    ) -> Result<()> {
        instructions::propose_authority::handle_propose_authority(ctx, market_id, new_authority)
    }

    pub fn accept_authority(
        ctx: Context<AcceptAuthority>,
        market_id: u64,
        page_index: u16,
    ) -> Result<()> {
        instructions::accept_authority::handle_accept_authority(ctx, market_id, page_index)
    }

    pub fn cancel_proposal(ctx: Context<CancelProposal>, market_id: u64) -> Result<()> {
        instructions::cancel_proposal::handle_cancel_proposal(ctx, market_id)
    }

    pub fn close_position(ctx: Context<ClosePosition>, market_id: u64, page_index: u16) -> Result<()> {
        instructions::close_position::handle_close_position(ctx, market_id, page_index)
    }

    pub fn create_audit_log_page<'a>(
        ctx: Context<'a, CreateAuditLogPage<'a>>,
        market_id: u64,
        page_index: u16,
    ) -> Result<()> {
        instructions::create_audit_log_page::handle_create_audit_log_page(
            ctx, market_id, page_index,
        )
    }
}

/// Emitted (and audit-logged) when a market is created.
#[event]
pub struct MarketCreated {
    pub market: Pubkey,
    pub market_id: u64,
    pub authority: Pubkey,
    pub question: String,
    pub end_timestamp: i64,
    pub pyth_feed: Pubkey,
    pub threshold_price: i64,
    pub fee_bps: u16,
    pub seq: u64,
}

/// Emitted (and audit-logged) on every buy.
#[event]
pub struct SharesBought {
    pub market: Pubkey,
    pub buyer: Pubkey,
    pub side: u8,
    pub amount: u64,
    pub fee: u64,
    pub shares: u64,
    pub seq: u64,
}

/// Emitted (and audit-logged) when a market resolves.
#[event]
pub struct MarketResolved {
    pub market: Pubkey,
    pub winner: u8,
    pub pyth_price: i64,
    pub exponent: i32,
    pub seq: u64,
}

/// Emitted (and audit-logged) when a winner claims.
#[event]
pub struct PayoutClaimed {
    pub market: Pubkey,
    pub claimer: Pubkey,
    pub side: u8,
    pub shares: u64,
    pub payout: u64,
    pub seq: u64,
}

/// Emitted (and audit-logged) when the authority collects fees.
#[event]
pub struct FeesCollected {
    pub market: Pubkey,
    pub authority: Pubkey,
    pub amount: u64,
    pub seq: u64,
}

/// Emitted (and audit-logged) when the authority sweeps a resolved
/// market whose winning side has no shares.
#[event]
pub struct PoolSwept {
    pub market: Pubkey,
    pub authority: Pubkey,
    pub winner: u8,
    pub amount: u64,
    pub seq: u64,
}

/// Emitted (and audit-logged) when the authority corrects a market's
/// payout total from its audit log (legacy markets swept by the pre-fix
/// binary, which did not record sweeps as payouts).
#[event]
pub struct PayoutsSynced {
    pub market: Pubkey,
    pub authority: Pubkey,
    pub total_paid_out: u64,
    pub seq: u64,
}

/// Emitted (and audit-logged) when a buyer is refunded from a market
/// that never resolved, after the 7-day refund grace.
#[event]
pub struct Refunded {
    pub market: Pubkey,
    pub buyer: Pubkey,
    pub amount: u64,
    pub seq: u64,
}

/// Emitted (and audit-logged) when the authority sweeps unclaimed
/// winnings after the claim deadline.
#[event]
pub struct StaleClaimsSwept {
    pub market: Pubkey,
    pub authority: Pubkey,
    pub winner: u8,
    pub amount: u64,
    pub seq: u64,
}

/// Emitted (and audit-logged) when the final claim's integer-division
/// dust is booked to fees (M2). The dust entry (kind 9) follows the
/// final claim entry, so the replay can explain the extra lamports in
/// `fees_collected`.
#[event]
pub struct DustToFees {
    pub market: Pubkey,
    pub claimer: Pubkey,
    pub side: u8,
    pub amount: u64,
    pub seq: u64,
}

/// Emitted (and audit-logged) when a market's authority is rotated
/// (M11, now two-step — see M3). The proposed authority signs
/// `accept_authority`; the old authority is recorded here and the
/// new authority signs the kind-10 log entry. The market PDA seeds
/// include the original authority, so `Market.authority` itself never
/// changes.
#[event]
pub struct AuthorityTransferred {
    pub market: Pubkey,
    pub old_authority: Pubkey,
    pub new_authority: Pubkey,
    pub seq: u64,
}

/// Emitted when the current effective authority proposes a rotation
/// (M3, step 1 of 2). Proposing changes nothing yet — the old
/// authority keeps gating until the proposed key accepts. Not
/// audit-logged: the proposal itself lives on-chain in its own PDA.
#[event]
pub struct AuthorityProposed {
    pub market: Pubkey,
    pub old_authority: Pubkey,
    pub proposed_authority: Pubkey,
    pub proposed_at: i64,
}

/// Emitted when the current effective authority withdraws a proposed
/// rotation (M3). The proposal PDA closes; the rotation never took
/// effect. Not audit-logged: the proposal itself lives on-chain in
/// its own PDA until closed.
#[event]
pub struct AuthorityProposalCancelled {
    pub market: Pubkey,
    pub authority: Pubkey,
    pub proposed_authority: Pubkey,
}

/// Emitted (and audit-logged) when a settled position is closed and
/// its rent returned to the owner (L8).
#[event]
pub struct PositionClosed {
    pub market: Pubkey,
    pub owner: Pubkey,
    pub amount: u64,
    pub seq: u64,
}

/// Emitted when a new audit-log page is created for a market. Page
/// creation is NOT audit-logged (it is not a market action, and it
/// must succeed exactly when the current page is full).
#[event]
pub struct AuditLogPageCreated {
    pub market: Pubkey,
    pub page_index: u16,
}

/// Emitted when the market authority binds the ETH/BTC quote leg to
/// a BTC-base market (#7). Not audit-logged, like AuthorityProposed:
/// the record itself lives on-chain in its own PDA, and init moves
/// no lamports between market participants.
#[event]
pub struct CompositeFeedInitialized {
    pub market: Pubkey,
    pub quote_feed: Pubkey,
}
