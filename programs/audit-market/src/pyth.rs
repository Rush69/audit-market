//! Reading a Pyth price feed on-chain.
//!
//! The market stores the Pyth receiver *price feed account* (a PDA under
//! the push-oracle program, seeds `[shard_id as u16 LE, feed_id]`).
//! `resolve` reads that account and verifies, in order:
//!   1. the account is the one the market was created with,
//!   2. it is owned by the Pyth receiver program,
//!   3. it deserializes as a `PriceUpdateV2` (Anchor discriminator check),
//!   4. the price is fully verified (all guardian signatures) and fresh
//!      (`get_price_no_older_than`, max age = MAX_PRICE_AGE_SECS),
//!   5. the price is positive and its confidence interval is narrow.
//!
//! The feed id is taken from the account itself; the binding to the market
//! is the account key (check 1) plus the owner check (check 2), so a forged
//! account cannot be substituted.

use anchor_lang::prelude::*;
use pyth_solana_receiver_sdk::price_update::{Price, PriceUpdateV2, VerificationLevel};

use crate::{constants::*, error::ErrorCode};

/// Read and verify the Pyth price from a price feed account.
/// Returns the price (raw value, confidence, exponent, publish time).
///
/// The base leg: `read_pyth_price` below (SOL/BTC allowlist).
/// The composite quote leg: `read_pyth_price_with` with the quote
/// allowlist (ETH/BTC only) and the quote error codes — the two legs
/// share every check (owner, discriminator, Full verification,
/// freshness two-sided, positive price, conf <= 500 bps) and differ
/// only in which feed ids they accept.
pub fn read_pyth_price(
    feed_account: &AccountInfo,
    expected_feed: &Pubkey,
    clock: &Clock,
) -> Result<Price> {
    read_pyth_price_with(
        feed_account,
        expected_feed,
        clock,
        allowlisted_feed_exponent,
        ErrorCode::FeedNotAllowlisted,
        ErrorCode::FeedExponentMismatch,
    )
}

/// Read and verify the Pyth price from a price feed account, against
/// a caller-chosen feed-id allowlist. Returns the price (raw value,
/// confidence, exponent, publish time).
pub fn read_pyth_price_with(
    feed_account: &AccountInfo,
    expected_feed: &Pubkey,
    clock: &Clock,
    allowlist: fn(&[u8; 32]) -> Option<i32>,
    not_allowlisted: ErrorCode,
    exponent_mismatch: ErrorCode,
) -> Result<Price> {
    // 1. The account must be the market's feed.
    require_keys_eq!(
        *feed_account.key,
        *expected_feed,
        ErrorCode::PythBadFeed
    );
    // 2. It must be owned by the Pyth receiver program.
    require_keys_eq!(
        *feed_account.owner,
        PYTH_RECEIVER_PROGRAM_ID,
        ErrorCode::PythBadFeed
    );
    // 3. It must deserialize as a PriceUpdateV2 (this checks the Anchor
    // discriminator and that the data is at least PriceUpdateV2::LEN bytes).
    let data = feed_account.try_borrow_data()?;
    require!(
        data.len() >= PriceUpdateV2::LEN,
        ErrorCode::PythBadFeed
    );
    let mut data_slice: &[u8] = &data;
    let price_update = PriceUpdateV2::try_deserialize(&mut data_slice)
        .map_err(|_| error!(ErrorCode::PythBadFeed))?;

    // 4. Fully verified and fresh. The feed id is read from the account
    // itself; the account is already bound to the market by checks 1-2.
    let feed_id = price_update.price_message.feed_id;
    let price = price_update
        .get_price_no_older_than(clock, MAX_PRICE_AGE_SECS, &feed_id)
        .map_err(|e| match e {
            pyth_solana_receiver_sdk::error::GetPriceError::PriceTooOld => {
                error!(ErrorCode::PythPriceStale)
            }
            _ => error!(ErrorCode::PythBadFeed),
        })?;

    // 4b. The feed must be on the allowlist and its exponent must match
    // the allowlisted exponent for that feed — a feed that changes
    // scale (or a wrong-asset feed wired in by mistake) must not
    // silently reprice the market's threshold.
    check_feed_allowlist_with(&price, &feed_id, allowlist, not_allowlisted, exponent_mismatch)?;

    // 4c. Two-sided freshness (I4b): `get_price_no_older_than`
    // only rejects prices that are too OLD. A price stamped after
    // `now` passed, so a feed publishing far-future prices (or a
    // skewed clock) could settle a market on a price that did not
    // exist yet. 60s of tolerance covers normal clock skew between
    // the Solana clock and Pyth publishers; anything beyond that is
    // not a price for this market.
    require!(
        price.publish_time - clock.unix_timestamp <= 60,
        ErrorCode::PythPriceStale
    );

    // 5. Positive price, narrow confidence interval.
    require!(price.price > 0, ErrorCode::PythPriceNonPositive);
    let conf_ok = (price.conf as u128) * 10_000u128
        <= (price.price as u128) * (MAX_CONF_BPS as u128);
    require!(conf_ok, ErrorCode::PythConfidenceTooWide);

    Ok(price)
}

/// Synthesize the ETH/USD price (raw, exponent -8) from the two legs
/// of the #7 composite oracle: ETH/USD = ETH/BTC x BTC/USD.
///
///   synth = p_quote * p_base * 10^(e_quote + e_base + 8)
///
/// The exponents are read live from the two feed accounts — never
/// assumed -8 — so a leg that ever changed scale would still combine
/// correctly (the allowlists pin both legs to -8 today, so the live
/// exponent is always -8 and the factor is a division by 10^8). The
/// u128 product cannot overflow for real prices (two i64s), and the
/// result must fit in an i64: a synthesis that does not fit, or that
/// truncates to zero, is an arithmetic failure, not a price.
pub fn synthesize_price(
    quote_price: i64,
    quote_exponent: i32,
    base_price: i64,
    base_exponent: i32,
) -> Result<i64> {
    require!(quote_price > 0, ErrorCode::PythPriceNonPositive);
    require!(base_price > 0, ErrorCode::PythPriceNonPositive);
    let total_exp = quote_exponent
        .checked_add(base_exponent)
        .and_then(|e| e.checked_add(8))
        .ok_or(ErrorCode::Overflow)?;
    let product = (quote_price as u128) * (base_price as u128);
    let synth: u128 = if total_exp >= 0 {
        let factor = 10u128
            .checked_pow(total_exp as u32)
            .ok_or(ErrorCode::Overflow)?;
        product.checked_mul(factor).ok_or(ErrorCode::Overflow)?
    } else {
        // total_exp is at most -1 here; magnitudes past 38 would
        // divide the product to zero, which is not a price.
        let mag = total_exp.checked_neg().ok_or(ErrorCode::Overflow)?;
        if mag > 38 {
            return Err(error!(ErrorCode::Overflow));
        }
        let divisor = 10u128
            .checked_pow(mag as u32)
            .ok_or(ErrorCode::Overflow)?;
        product / divisor
    };
    let synth_i64 = i64::try_from(synth).map_err(|_| error!(ErrorCode::Overflow))?;
    require!(synth_i64 > 0, ErrorCode::PythPriceNonPositive);
    Ok(synth_i64)
}

/// Check a price against the feed allowlist: the feed id must be
/// allowlisted and the price exponent must equal the allowlisted
/// exponent for that feed.
pub fn check_feed_allowlist(price: &Price, feed_id: &[u8; 32]) -> Result<()> {
    check_feed_allowlist_with(
        price,
        feed_id,
        allowlisted_feed_exponent,
        ErrorCode::FeedNotAllowlisted,
        ErrorCode::FeedExponentMismatch,
    )
}

/// Check a price against a caller-chosen feed-id allowlist, with the
/// caller's error codes (base leg vs composite quote leg).
pub fn check_feed_allowlist_with(
    price: &Price,
    feed_id: &[u8; 32],
    allowlist: fn(&[u8; 32]) -> Option<i32>,
    not_allowlisted: ErrorCode,
    exponent_mismatch: ErrorCode,
) -> Result<()> {
    let expected = allowlist(feed_id).ok_or(not_allowlisted)?;
    // `require!` cannot take a variable error code (it expands
    // against $crate::ErrorCode), so this branch is explicit.
    if price.exponent != expected {
        return Err(error!(exponent_mismatch));
    }
    Ok(())
}

/// Validate a feed account for market creation (H1).
///
/// What is checked: the account is owned by the Pyth receiver
/// program, deserializes as a fully-verified PriceUpdateV2, carries
/// an allowlisted feed id with the allowlisted exponent, reports a
/// positive price with a confidence interval inside the existing 5%
/// bound, AND is fresh (L3). A typo'd address, a dead address, a
/// wrong-asset feed, or a feed on a different scale all fail here, so
/// no market can be created that could never resolve.
pub fn validate_feed_for_creation(feed_account: &AccountInfo, clock: &Clock) -> Result<()> {
    validate_feed_for_creation_with(
        feed_account,
        clock,
        allowlisted_feed_exponent,
        ErrorCode::FeedNotAllowlisted,
        ErrorCode::FeedExponentMismatch,
    )
}

/// Same checks as `validate_feed_for_creation`, against a
/// caller-chosen allowlist — the quote allowlist for
/// `init_composite_feed`. The checks themselves are identical
/// (owner, Full verification, allowlist + exponent, positive price,
/// conf <= 5%, fresh two-sided); only the accepted feed ids and the
/// error codes differ.
pub fn validate_feed_for_creation_with(
    feed_account: &AccountInfo,
    clock: &Clock,
    allowlist: fn(&[u8; 32]) -> Option<i32>,
    not_allowlisted: ErrorCode,
    exponent_mismatch: ErrorCode,
) -> Result<()> {
    // 1. Owned by the Pyth receiver program.
    require_keys_eq!(
        *feed_account.owner,
        PYTH_RECEIVER_PROGRAM_ID,
        ErrorCode::PythBadFeed
    );
    // 2. Deserializes as a PriceUpdateV2.
    let data = feed_account.try_borrow_data()?;
    require!(
        data.len() >= PriceUpdateV2::LEN,
        ErrorCode::PythBadFeed
    );
    let mut data_slice: &[u8] = &data;
    let price_update = PriceUpdateV2::try_deserialize(&mut data_slice)
        .map_err(|_| error!(ErrorCode::PythBadFeed))?;
    // 3. Fully verified (all guardian signatures).
    require!(
        price_update.verification_level == VerificationLevel::Full,
        ErrorCode::PythBadFeed
    );
    // 4. Allowlisted feed id, matching exponent, positive price,
    // narrow confidence. The price itself is read unchecked here
    // (freshness is checked separately in step 5) so a stale-but-
    // genuine feed fails with PythPriceStale, not PythBadFeed.
    let feed_id = price_update.price_message.feed_id;
    let price = price_update
        .get_price_unchecked(&feed_id)
        .map_err(|_| error!(ErrorCode::PythBadFeed))?;
    check_feed_allowlist_with(&price, &feed_id, allowlist, not_allowlisted, exponent_mismatch)?;
    // A3-L2: pin the account to the canonical PDA for its feed id
    // (seeds `[shard_id as u16 LE, feed_id]` under the push-oracle
    // program). The allowlist check above already rejected unknown
    // feed ids, so a missing shard entry here means the allowlist
    // and the shard map disagree — fail closed, never accept an
    // account whose canonical address cannot be derived. Without
    // this pin any receiver account holding an allowlisted feed id
    // was accepted, so a shard that was fresh at creation but then
    // stopped updating (while another shard continued) left a market
    // unresolvable, with buyers waiting 7 days for a net refund.
    let shard = match canonical_feed_shard(&feed_id) {
        Some(s) => s,
        None => return Err(error!(ErrorCode::PythBadFeed)),
    };
    let (expected_feed_account, _) = Pubkey::find_program_address(
        &[&shard.to_le_bytes(), feed_id.as_ref()],
        &PYTH_PUSH_ORACLE_PROGRAM_ID,
    );
    require_keys_eq!(
        *feed_account.key,
        expected_feed_account,
        ErrorCode::PythBadFeed
    );
    require!(price.price > 0, ErrorCode::PythPriceNonPositive);
    let conf_ok = (price.conf as u128) * 10_000u128
        <= (price.price as u128) * (MAX_CONF_BPS as u128);
    require!(conf_ok, ErrorCode::PythConfidenceTooWide);
    // 5. L3 (self-audit #2): the feed must be FRESH at creation — a
    // genuine but stale feed would create a market that can never
    // resolve (resolve needs a fresh price), leaving buyers to the
    // 7-day refund net of fees while the creator keeps the fee. Same
    // bound as the settlement freshness check (MAX_PRICE_AGE_SECS),
    // two-sided like resolve's: no older than 1h, no more than 60s
    // in the future (clock-skew tolerance).
    let skew = price
        .publish_time
        .checked_sub(clock.unix_timestamp)
        .ok_or(ErrorCode::PythPriceStale)?;
    require!(
        skew >= -(MAX_PRICE_AGE_SECS as i64) && skew <= 60,
        ErrorCode::PythPriceStale
    );
    Ok(())
}
