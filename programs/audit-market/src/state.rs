use anchor_lang::prelude::*;

use crate::constants::MAX_AUDIT_ENTRIES;

/// Which side of a binary market a share is on.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace, Debug)]
pub enum Side {
    Yes,
    No,
}

impl Side {
    /// 1 for YES, 2 for NO — the value stored in audit-log entries.
    pub fn as_u8(&self) -> u8 {
        match self {
            Side::Yes => 1,
            Side::No => 2,
        }
    }
}

/// Lifecycle of a market.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace, Debug)]
pub enum MarketStatus {
    Open,
    ResolvedYes,
    ResolvedNo,
}

impl MarketStatus {
    /// The winning side, or None while open.
    pub fn winning_side(&self) -> Option<Side> {
        match self {
            MarketStatus::Open => None,
            MarketStatus::ResolvedYes => Some(Side::Yes),
            MarketStatus::ResolvedNo => Some(Side::No),
        }
    }
}

/// What kind of action an audit-log entry records.
#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum AuditKind {
    CreateMarket = 0,
    Buy = 1,
    Resolve = 2,
    Claim = 3,
    CollectFees = 4,
    /// Authority sweep of a resolved market whose winning side has no
    /// shares (nobody can claim): the whole pool goes to the authority.
    SweepNoWinner = 5,
    /// One-off correction of `total_paid_out` from the audit log, for
    /// markets swept by the pre-fix binary (which did not record the
    /// sweep as a payout). Recomputes the payout total as the sum of
    /// the payout-kind entries (Claim 3, SweepNoWinner 5, Refund 7,
    /// StaleClaimSweep 8); see `sync_paid_out`.
    ///
    /// L10 — AMOUNT SEMANTICS: a kind-6 entry's amount is the NEW
    /// TOTAL paid out, NOT a delta or a movement. A replay that sums
    /// log amounts naively would double-count it (the payouts it
    /// corrects to are already in the log as kinds 3/5/7/8). Any
    /// reader MUST treat kind 6 as a snapshot: compare it to the
    /// running payout sum, never add it. The same holds for the app's
    /// `verifyAuditLog` and for `sync_paid_out` itself (which
    /// excludes kind 6 from its own sum).
    SyncPaidOut = 6,
    /// Net refund to a buyer of a market that never resolved, after
    /// the 7-day refund grace (H1 escape hatch). The 1% buy fee stays
    /// in `fees_collected`; the refund is shares x share price.
    Refund = 7,
    /// Authority sweep of unclaimed winnings after the claim deadline
    /// (end + 24h + 30 days). Only the remainder nobody claimed.
    StaleClaimSweep = 8,
    /// Integer-division dust from the FINAL claim, booked to
    /// `fees_collected` (M2). Appended only when the dust is > 0, right
    /// after the final claim entry, so the replay can explain the
    /// extra lamports in fees. NOT a payout — `sync_paid_out` must
    /// never count it in `total_paid_out`.
    DustToFees = 9,
    /// Market authority rotated to a new address (M11, now two-step —
    /// see M3). The entry is appended by `accept_authority`; its
    /// actor is the ACCEPTING authority (the signer — the new
    /// authority), and the old authority is carried by the
    /// `AuthorityTransferred` event — the fixed 66-byte entry has no
    /// field for a second pubkey. Amount is 0: no lamports move.
    AuthorityTransferred = 10,
    /// A buyer's position closed after settlement, returning its
    /// rent-exempt balance to the owner (L8). Amount is the rent
    /// returned. NOT a payout and NOT a fee — the replay and
    /// `sync_paid_out` must never count it in either sum: the rent
    /// was paid by the buyer at buy time, outside the buy amount.
    PositionClosed = 11,
}

/// A market: a YES/NO question settled by a Pyth price feed.
///
/// The market account itself holds the pools (lamports). Fees are tracked
/// separately in `fees_collected` and are not part of either pool, so the
/// payout math is exact: winners split `yes_pool + no_pool` pro-rata.
#[account]
#[derive(InitSpace)]
pub struct Market {
    /// Creator of the market; collects the fees.
    pub authority: Pubkey,
    /// Creator-chosen nonce; part of the PDA seeds.
    pub market_id: u64,
    /// The question, e.g. "Will SOL close above $100 on Dec 31?".
    #[max_len(128)]
    pub question: String,
    /// Unix timestamp (seconds) when buying closes and resolving opens.
    pub end_timestamp: i64,
    /// Pyth receiver price-feed account that settles this market.
    pub pyth_feed: Pubkey,
    /// Raw Pyth price (in the feed's own scale) at/above which YES wins.
    /// For SOL/USD (exponent -8), $100.00 is 10_000_000_000.
    pub threshold_price: i64,
    /// Lifecycle state.
    pub status: MarketStatus,
    /// Fee on each buy, in basis points (max 1000).
    pub fee_bps: u16,
    /// Total YES shares outstanding.
    pub total_yes_shares: u64,
    /// Total NO shares outstanding.
    pub total_no_shares: u64,
    /// Lamports in the YES pool (net of fees).
    pub yes_pool: u64,
    /// Lamports in the NO pool (net of fees).
    pub no_pool: u64,
    /// Fees accrued and not yet collected by the authority.
    pub fees_collected: u64,
    /// Lamports already paid out to winners (for exact dust accounting).
    pub total_paid_out: u64,
    /// Winning shares already claimed (for the final dust sweep).
    pub claimed_winning_shares: u64,
    /// PDA bump.
    pub bump: u8,
}

/// One user's holdings in one market.
#[account]
#[derive(InitSpace)]
pub struct Position {
    /// The holder.
    pub owner: Pubkey,
    /// The market this position is in.
    pub market: Pubkey,
    /// YES shares held.
    pub yes_shares: u64,
    /// NO shares held.
    pub no_shares: u64,
    /// True once the winning side has been claimed.
    pub claimed: bool,
    /// PDA bump.
    pub bump: u8,
}

/// Effective-authority override for one market (M11).
///
/// `Market.authority` is part of the Market PDA seeds and can never
/// change (see the `AUTHORITY_RECORD_SEED` comment in constants.rs).
/// When this record exists, its `authority` is the effective
/// authority for the authority-gated instructions; when it does not
/// exist, `Market.authority` gates them. Created on the first
/// ACCEPTED rotation (`accept_authority`), updated on later ones;
/// never closed (rotating back to `Market.authority` restores the
/// original behaviour).
#[account]
#[derive(InitSpace)]
pub struct AuthorityRecord {
    /// The market this record belongs to.
    pub market: Pubkey,
    /// The current effective authority.
    pub authority: Pubkey,
    /// PDA bump.
    pub bump: u8,
}

/// Pending authority rotation for one market (M3, self-audit #2).
///
/// Single-step `transfer_authority` was removed: a typo'd or lost
/// new key irreversibly locked fees + sweeps in one click. Rotation
/// is now two-step — `propose_authority` (current effective
/// authority signs) writes this proposal, `accept_authority` (the
/// proposed key signs) applies it to the `AuthorityRecord` and
/// closes this account, `cancel_proposal` (current effective
/// authority) closes it without applying. A new proposal overwrites
/// an old one. The proposal lives in its own PDA so `AuthorityRecord`
/// keeps its exact 73-byte layout — no migration, and every record
/// already on devnet keeps deserializing byte-for-byte.
#[account]
#[derive(InitSpace)]
pub struct AuthorityProposal {
    /// The market this proposal is for.
    pub market: Pubkey,
    /// The key that may accept the rotation.
    pub proposed_authority: Pubkey,
    /// Unix timestamp when the proposal was made.
    pub proposed_at: i64,
}

/// Composite ratio-oracle record for one market (#7).
///
/// An ETH market has no ETH/USD push feed on devnet, so it settles
/// on the synthesis ETH/USD = ETH/BTC x BTC/USD: the market's
/// `pyth_feed` stays the BTC/USD base leg, and this record binds the
/// ETH/BTC quote leg. Written once by `init_composite_feed` (market
/// authority only, before the first buy) and never mutated — the
/// quote leg cannot be swapped after buyers are in. A market with no
/// record resolves on its plain base feed, exactly as before.
#[account]
#[derive(InitSpace)]
pub struct CompositeFeed {
    /// The market this record belongs to.
    pub market: Pubkey,
    /// The Pyth receiver account holding the ETH/BTC quote leg.
    pub quote_feed: Pubkey,
    /// PDA bump.
    pub bump: u8,
}

/// One entry in the append-only on-chain audit log.
/// Fixed 66 bytes: 8 + 1 + 32 + 8 + 1 + 8 + 8.
#[derive(AnchorSerialize, AnchorDeserialize, InitSpace, Clone, Copy)]
pub struct AuditEntry {
    /// Monotonic sequence number within this market's log (0-based).
    pub seq: u64,
    /// AuditKind as u8 (0 = CreateMarket, 1 = Buy, 2 = Resolve, 3 = Claim,
    /// 4 = CollectFees, 5 = SweepNoWinner, 6 = SyncPaidOut, 7 = Refund,
    /// 8 = StaleClaimSweep, 9 = DustToFees, 10 = AuthorityTransferred,
    /// 11 = PositionClosed).
    ///
    /// L10 — the fixed 66-byte entry omits fields the matching
    /// Anchor event carries (fee/shares on Buy, exponent on Resolve,
    /// shares on Claim, new authority on AuthorityTransferred). The
    /// schema cannot grow without breaking every live log account,
    /// so those fields live only in the events; anything the replay
    /// needs (amounts, sides, prices) is in the entry. Kind 6 is a
    /// snapshot, not a movement — see the SyncPaidOut doc above.
    pub kind: u8,
    /// Who performed the action.
    pub actor: Pubkey,
    /// Lamports involved (gross buy amount / payout / fees collected;
    /// 0 for CreateMarket and Resolve).
    pub amount: u64,
    /// Side involved: 0 = none, 1 = YES, 2 = NO.
    pub side: u8,
    /// Price context: share price on Buy, Pyth price on Resolve, 0 otherwise.
    pub price: i64,
    /// Unix timestamp (seconds) when the action happened.
    pub timestamp: i64,
}

/// Append-only on-chain audit log for one market — one PAGE of it.
///
/// Every fill, fee, resolution and claim is appended here AND emitted as an
/// Anchor event, so a later reader can verify fills, fees and resolutions
/// from chain data alone: replay the log, re-derive the pools and the
/// payout, and compare against the market account.
///
/// PAGING: page 0 is the ["audit_log", market] account created by
/// `create_market`; pages >= 1 are ["audit_log_page", market, index]
/// accounts created by `create_audit_log_page` once the previous page is
/// full. Each page holds up to MAX_AUDIT_ENTRIES entries; sequence
/// numbers are global (seq = page_index * 128 + index within the page).
/// The app replays a market by concatenating its pages in order.
#[account]
#[derive(InitSpace)]
pub struct AuditLog {
    /// The market this log belongs to.
    pub market: Pubkey,
    /// Number of entries appended so far.
    pub entry_count: u64,
    /// PDA bump.
    pub bump: u8,
    /// Entries in append order. Capped at MAX_AUDIT_ENTRIES.
    #[max_len(MAX_AUDIT_ENTRIES)]
    pub entries: Vec<AuditEntry>,
}
