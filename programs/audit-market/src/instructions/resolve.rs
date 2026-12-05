use anchor_lang::prelude::*;

use super::{
    audit::{append_entry, assert_audit_log_page, assert_page_sequence},
    guards::composite_quote_feed,
};
use crate::{
    constants::*,
    error::ErrorCode,
    pyth::{read_pyth_price, read_pyth_price_with, synthesize_price},
    state::*,
};

#[derive(Accounts)]
#[instruction(market_id: u64)]
pub struct Resolve<'info> {
    #[account(mut)]
    pub caller: Signer<'info>,
    #[account(
        mut,
        seeds = [MARKET_SEED, market.authority.as_ref(), market_id.to_le_bytes().as_ref()],
        bump = market.bump
    )]
    pub market: Account<'info, Market>,
    /// CHECK: Pyth price feed account. Verified in the handler: it must be
    /// the market's feed, owned by the Pyth receiver program, and hold a
    /// fully-verified, fresh PriceUpdateV2.
    pub pyth_feed: UncheckedAccount<'info>,
    /// CHECK: the market's composite-feed record, when one exists
    /// (["composite_feed", market]). The seeds constraint pins the
    /// account to THE canonical PDA for this market — Anchor verifies
    /// the derived address without requiring the account to exist, so
    /// a plain market (no record) still resolves, but a caller can no
    /// longer pass an arbitrary account here. That matters because
    /// the old code failed OPEN: a missing, squatted, or mis-filed
    /// account made `composite_quote_feed` return None and resolve
    /// silently fell back to the plain BTC/USD path — on a composite
    /// ETH market, passing a dummy record settled on raw BTC/USD
    /// (~$60-90k) against an ETH threshold (~$3k), so YES won almost
    /// always. (Cemong F1, High, latent: no composite market can
    /// exist while the ETH/BTC feed is dead, so nothing was
    /// exploitable on devnet — but the pin closes the hole before the
    /// feed ever revives.) The manual checks in
    /// `composite_quote_feed` stay as defence-in-depth. Must always
    /// be passed, even for plain markets, so the account list is fixed.
    #[account(
        seeds = [COMPOSITE_FEED_SEED, market.key().as_ref()],
        bump
    )]
    pub composite_feed: UncheckedAccount<'info>,
    /// CHECK: the quote-leg Pyth account (ETH/BTC) for a composite
    /// market. Must always be passed; for a plain market the client
    /// passes the base feed again and the program ignores it. For a
    /// composite market it must equal the account bound in the
    /// composite record, and is verified exactly like the base leg.
    pub quote_feed_account: UncheckedAccount<'info>,
    /// CHECK: the audit-log page being appended to (page 0 is the legacy
    /// ["audit_log", market] account; pages >= 1 use ["audit_log_page",
    /// market, index]). Validated in the handler against `page_index`.
    #[account(mut)]
    pub audit_log: Account<'info, AuditLog>,
}

pub fn handle_resolve(ctx: Context<Resolve>, market_id: u64, page_index: u16) -> Result<()> {
    let _ = market_id; // used only in the PDA seeds
    let clock = Clock::get()?;
    let market_key = ctx.accounts.market.key();
    assert_audit_log_page(&ctx.accounts.audit_log, &market_key, page_index)?;
    assert_page_sequence(ctx.remaining_accounts, &market_key, page_index)?;
    let market = &mut ctx.accounts.market;
    require!(
        market.status == MarketStatus::Open,
        ErrorCode::MarketAlreadyResolved
    );
    require!(
        clock.unix_timestamp >= market.end_timestamp,
        ErrorCode::MarketNotEnded
    );

    // #7: when a genuine composite record exists, the settlement price
    // is the synthesis ETH/USD = ETH/BTC x BTC/USD at exponent -8.
    // Both legs are read with the same checks as the plain path
    // (account binding, receiver owner, Full verification, freshness
    // two-sided, positive price, conf <= 5%) and BOTH publish times
    // must fall inside the settle window — a composite settle on one
    // fresh leg and one stale leg would price the market on a ratio
    // that never existed. Without a record the legacy path runs
    // unchanged: one leg, the market's base feed.
    let quote_feed = composite_quote_feed(
        &market_key,
        &ctx.accounts.composite_feed.to_account_info(),
    );
    // The resolved price (raw) and its exponent, plus every publish
    // time the settle window must cover.
    let (price_raw, price_exponent, publish_times) = match quote_feed {
        Some(quote_feed_key) => {
            require_keys_eq!(
                ctx.accounts.quote_feed_account.key(),
                quote_feed_key,
                ErrorCode::PythBadFeed
            );
            let base = read_pyth_price(
                &ctx.accounts.pyth_feed.to_account_info(),
                &market.pyth_feed,
                &clock,
            )?;
            let quote = read_pyth_price_with(
                &ctx.accounts.quote_feed_account.to_account_info(),
                &quote_feed_key,
                &clock,
                allowlisted_quote_feed_exponent,
                ErrorCode::QuoteFeedNotAllowlisted,
                ErrorCode::QuoteFeedExponentMismatch,
            )?;
            // F3 (Cemong) + A3-L1: bound the COMBINED confidence of
            // the synthesis. Each leg is already checked at <= 5% on
            // its own, but the product's relative uncertainty is
            // roughly the sum of the legs' — with both legs at the
            // bound the synthesis could be ~10% off, and a settle
            // whose error bars straddle the threshold would be fairly
            // disputed. The form is algebraically exactly
            // (q.conf/q.price + b.conf/b.price) * 10_000, computed
            // as one final division — and A3-L1: that division is a
            // CEILING division. The old floor form let a true
            // combined confidence in (500, 501) bps compute as 500
            // and pass the `<= 500` check (proven: legs at 2.5025%
            // each, true 500.5 bps, resolved). Adding (denom − 1)
            // before the division rounds UP, so any true value above
            // 500 bps fails. Fail-closed on overflow via the
            // checked_* chain, as before; the denominator is
            // positive (both prices were already required > 0), so
            // `denom − 1` cannot underflow. Reuses the existing
            // confidence error (6021).
            let denom = (quote.price as u128)
                .checked_mul(base.price as u128)
                .ok_or(ErrorCode::Overflow)?;
            let combined_conf_bps = (quote.conf as u128)
                .checked_mul(base.price as u128)
                .and_then(|q| {
                    (base.conf as u128)
                        .checked_mul(quote.price as u128)
                        .and_then(|b| q.checked_add(b))
                })
                .and_then(|num| num.checked_mul(10_000))
                .and_then(|num| num.checked_add(denom - 1))
                .and_then(|num| num.checked_div(denom))
                .ok_or(ErrorCode::Overflow)?;
            require!(
                combined_conf_bps <= MAX_CONF_BPS as u128,
                ErrorCode::PythConfidenceTooWide
            );
            // The exponents are read live from the two feed accounts
            // — never assumed -8 — so a leg that ever changed scale
            // would still combine correctly.
            let synth = synthesize_price(
                quote.price,
                quote.exponent,
                base.price,
                base.exponent,
            )?;
            (synth, -8, [base.publish_time, quote.publish_time])
        }
        None => {
            let price = read_pyth_price(
                &ctx.accounts.pyth_feed.to_account_info(),
                &market.pyth_feed,
                &clock,
            )?;
            (price.price, price.exponent, [price.publish_time, price.publish_time])
        }
    };
    // H2: settlement is anchored to the end time. A price published
    // more than an hour before end, or more than 24h after it, cannot
    // settle the market — otherwise the resolver could wait for a
    // favourable post-end move and pick the outcome. The early bound
    // is subsumed by the 1h freshness check in read_pyth_price once
    // now >= end; it is kept so the window is explicit and stays
    // enforced if the freshness rule ever changes. A market nobody
    // resolves inside the window is not bricked: buyers get a net
    // refund after the 7-day grace (see refund).
    //
    // L2 (self-audit #2): the window is 24h of CLOCK time, not just
    // of publish time. A price published exactly at end + 24h stays
    // fresh for another hour, so without this check resolve still
    // succeeded at end + 24h + 55min — the documented 24h window was
    // effectively 25h. The clock must also be inside the window.
    //
    // #7: the window covers BOTH legs of a composite settle — the
    // check below runs over every publish time collected above, so
    // the plain path (one time, listed twice) is unchanged.
    let earliest = market
        .end_timestamp
        .checked_sub(SETTLE_WINDOW_EARLY_SECS)
        .ok_or(ErrorCode::Overflow)?;
    let latest = market
        .end_timestamp
        .checked_add(MAX_SETTLE_DELAY_SECS)
        .ok_or(ErrorCode::Overflow)?;
    for publish_time in publish_times {
        require!(
            publish_time >= earliest && publish_time <= latest,
            ErrorCode::SettleWindowMissed
        );
    }
    require!(
        clock.unix_timestamp <= latest,
        ErrorCode::SettleWindowMissed
    );
    let winner = if price_raw >= market.threshold_price {
        Side::Yes
    } else {
        Side::No
    };
    market.status = match winner {
        Side::Yes => MarketStatus::ResolvedYes,
        Side::No => MarketStatus::ResolvedNo,
    };

    // The resolve log entry (kind 2) carries the SYNTHESIZED price
    // at exponent -8 for a composite market — no new kind: the replay
    // only needs the price the threshold was compared against, and
    // the event below carries the same price with the same exponent.
    let seq = append_entry(
        &mut ctx.accounts.audit_log,
        page_index,
        AuditKind::Resolve,
        ctx.accounts.caller.key(),
        0,
        winner.as_u8(),
        price_raw,
        clock.unix_timestamp,
    )?;

    emit!(crate::MarketResolved {
        market: market.key(),
        winner: winner.as_u8(),
        pyth_price: price_raw,
        exponent: price_exponent,
        seq,
    });
    Ok(())
}
