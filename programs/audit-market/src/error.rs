use anchor_lang::prelude::*;

#[error_code]
pub enum ErrorCode {
    #[msg("Only the market authority can do this")]
    Unauthorized,
    #[msg("Question must be 1-128 characters")]
    InvalidQuestion,
    #[msg("Fee must be at most 1000 bps (10%)")]
    InvalidFee,
    #[msg("Threshold price must be positive")]
    InvalidThreshold,
    #[msg("Market end must be in the future")]
    InvalidEndTimestamp,
    #[msg("Market is not open")]
    MarketNotOpen,
    #[msg("Market has not ended yet")]
    MarketNotEnded,
    #[msg("Market is already resolved")]
    MarketAlreadyResolved,
    #[msg("Market is not resolved yet")]
    MarketNotResolved,
    #[msg("Buy amount must be at least one share (0.01 SOL)")]
    AmountTooSmall,
    #[msg("Net amount after fees must be an exact multiple of the share price")]
    AmountNotMultipleOfSharePrice,
    #[msg("Position holds no winning shares to claim")]
    NoWinningShares,
    #[msg("Position has already claimed")]
    AlreadyClaimed,
    #[msg("No fees to collect")]
    NoFeesToCollect,
    #[msg("Market has winning shares; the pool belongs to winners")]
    WinnersExist,
    #[msg("Nothing to sweep: both pools are already empty")]
    NothingToSweep,
    #[msg("Payout total already matches the audit log")]
    NothingToSync,
    #[msg("On-chain audit log is full (128 entries)")]
    AuditLogFull,
    #[msg("Pyth feed account is not the market's feed, or is not a Pyth price account")]
    PythBadFeed,
    #[msg("Pyth price is too old to settle on")]
    PythPriceStale,
    #[msg("Pyth price is not positive")]
    PythPriceNonPositive,
    #[msg("Pyth confidence interval is too wide")]
    PythConfidenceTooWide,
    #[msg("Arithmetic overflow")]
    Overflow,
    // New variants are appended at the end so the existing codes
    // (6000-6022) never shift — the app maps several of them by number.
    #[msg("Audit-log page does not match this market and page index")]
    InvalidAuditLogPage,
    #[msg("The previous audit-log page is not full yet")]
    AuditLogPageNotFull,
    #[msg("Not all audit-log pages were passed; the last page passed is still full")]
    AuditLogPagesIncomplete,
    // New variants are appended at the end so the existing codes
    // (6000-6025) never shift — the app maps several of them by number.
    #[msg("Pyth feed is not on the allowlist (SOL/USD or BTC/USD on devnet)")]
    FeedNotAllowlisted,
    #[msg("Pyth feed exponent does not match the allowlisted exponent for this feed")]
    FeedExponentMismatch,
    #[msg("Market end must be within one year from now")]
    EndTooFar,
    #[msg("Settlement price is outside the window around the market end time")]
    SettleWindowMissed,
    #[msg("Refunds open 7 days after the market end time")]
    RefundTooEarly,
    #[msg("Position holds no shares to refund")]
    NothingToRefund,
    #[msg("The 30-day claim deadline has passed")]
    ClaimDeadlinePassed,
    #[msg("Unclaimed winnings can only be swept 30 days after the latest possible settlement")]
    StaleSweepTooEarly,
    // New variants are appended at the end so the existing codes
    // (6000-6033) never shift — the app maps several of them by number.
    #[msg("Synced payout total exceeds total buys — the audit log is inconsistent")]
    SyncPayoutExceedsBuys,
    #[msg("Market balance too low to pay this amount while keeping its rent-exempt minimum")]
    InsufficientMarketBalance,
    #[msg("This position cannot be closed yet — it still holds claimable winnings")]
    PositionNotCloseable,
    #[msg("New authority must be a real address, different from the current authority")]
    InvalidNewAuthority,
    // New variants are appended at the end so the existing codes
    // (6000-6037) never shift — the app maps several of them by number.
    #[msg("A composite market must settle on BTC/USD x ETH/BTC — this market's base feed is not BTC/USD")]
    InvalidCompositePair,
    #[msg("The quote feed is not an allowlisted composite quote feed (ETH/BTC)")]
    QuoteFeedNotAllowlisted,
    #[msg("The quote feed exponent does not match the allowlisted exponent for ETH/BTC")]
    QuoteFeedExponentMismatch,
    // 6041 is an ADDITION to the brief's three new errors (6038-6040):
    // no existing code fits "init after the first buy" — MarketNotOpen
    // is wrong (the market IS open) and InvalidCompositePair is about
    // the feed pair, not timing. Locking the composite record before
    // the first buy closes the re-pricing window, and it needs a
    // named error of its own.
    #[msg("The composite feed can only be set before the first buy — this market already has shares outstanding")]
    CompositeFeedLocked,
    // New variants are appended at the end so the existing codes
    // (6000-6041) never shift — the app maps several of them by number.
    #[msg("The authority proposal has expired (older than 7 days) — propose again")]
    ProposalExpired,
}
