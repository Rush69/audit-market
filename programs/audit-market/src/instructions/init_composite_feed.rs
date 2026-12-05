use anchor_lang::prelude::*;

use crate::{
    constants::*,
    error::ErrorCode,
    pyth::{validate_feed_for_creation, validate_feed_for_creation_with},
    state::*,
};

#[derive(Accounts)]
#[instruction(market_id: u64, quote_feed: Pubkey)]
pub struct InitCompositeFeed<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(
        mut,
        seeds = [MARKET_SEED, market.authority.as_ref(), market_id.to_le_bytes().as_ref()],
        bump = market.bump
    )]
    pub market: Account<'info, Market>,
    #[account(
        init,
        payer = authority,
        space = 8 + CompositeFeed::INIT_SPACE,
        seeds = [COMPOSITE_FEED_SEED, market.key().as_ref()],
        bump
    )]
    pub composite_feed: Account<'info, CompositeFeed>,
    /// CHECK: the market's base-leg Pyth account (BTC/USD). Verified
    /// in the handler with the same creation checks as the quote leg
    /// (A3-I7): without it the base leg's freshness could not be
    /// checked at all, so a market could lock onto the composite
    /// path while its base leg was already stale — resolve would
    /// then fail PythPriceStale until the base recovers, stranding
    /// an empty market the creator abandons. No buyer funds are at
    /// risk at init time (zero-shares lock), so this is a liveness
    /// check, not a fund check.
    pub base_feed_account: UncheckedAccount<'info>,
    /// CHECK: the Pyth ETH/BTC quote-leg account being bound to this
    /// market. Verified in the handler: it must equal the `quote_feed`
    /// argument, be owned by the Pyth receiver program, deserialize
    /// as a fully-verified PriceUpdateV2, and carry the allowlisted
    /// ETH/BTC feed id with exponent -8, fresh and within the 5%
    /// confidence bound (same L3 checks as market creation).
    pub quote_feed_account: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

pub fn handle_init_composite_feed(
    ctx: Context<InitCompositeFeed>,
    market_id: u64,
    quote_feed: Pubkey,
) -> Result<()> {
    let _ = market_id; // used only in the PDA seeds
    let clock = Clock::get()?;
    let market = &ctx.accounts.market;
    // Only the market's creator may bind the quote leg. (Deliberately
    // Market.authority, not the effective authority: init runs before
    // the first buy, when the market is still the creator's alone —
    // and a rotated authority that wants a composite market creates
    // it under its own market instead. The brief fixes this gate;
    // see the #7 report.)
    require_keys_eq!(
        ctx.accounts.authority.key(),
        market.authority,
        ErrorCode::Unauthorized
    );
    require!(
        market.status == MarketStatus::Open,
        ErrorCode::MarketNotOpen
    );
    // The composite record is written once, before any buy — after
    // the first share is sold the settlement price is locked, and a
    // re-pricing (or a late composite binding that changes what the
    // threshold means) would move money between buyers who bought
    // under different settlement rules. Feature C: every market is
    // born with the creator's seed (10 shares per side), so "before
    // any buy" now means the totals are exactly the seed — any
    // regular buy (either side, anyone) locks it.
    require!(
        market.total_yes_shares == CREATOR_SEED_SHARES_PER_SIDE
            && market.total_no_shares == CREATOR_SEED_SHARES_PER_SIDE,
        ErrorCode::CompositeFeedLocked
    );
    // The pair is fixed: base leg BTC/USD, quote leg ETH/BTC. Any
    // other base (SOL/USD) with an ETH/BTC quote is a mis-wired
    // market, not a ratio — reject it here, not at resolve time when
    // buyers are already in.
    require_keys_eq!(
        market.pyth_feed,
        BTC_USD_FEED_ACCOUNT,
        ErrorCode::InvalidCompositePair
    );
    // A3-I7: the base leg must be fresh too, not just the quote leg.
    // Only the quote leg was validated live before; if the BTC base
    // leg had gone stale since creation, init still succeeded and
    // locked the market onto the composite path (no un-init exists).
    // Same helper as market creation: receiver owner, Full
    // verification, allowlisted feed id + exponent, positive price,
    // conf <= 5%, fresh two-sided — plus the A3-L2 canonical-PDA
    // pin, which the market's feed already satisfies (creation
    // pinned it).
    require_keys_eq!(
        ctx.accounts.base_feed_account.key(),
        market.pyth_feed,
        ErrorCode::PythBadFeed
    );
    validate_feed_for_creation(
        &ctx.accounts.base_feed_account.to_account_info(),
        &clock,
    )?;
    // The quote account must be the one named by the argument, and it
    // must be a live, allowlisted ETH/BTC feed (same checks as market
    // creation: Full verification, exponent -8, positive price,
    // conf <= 5%, fresh two-sided). A stale quote feed fails here
    // with PythPriceStale — on devnet today that is the expected
    // outcome (ETH/BTC last published 2024-05-06), and the market
    // simply stays a plain BTC market until the feed recovers and
    // init is retried before the first buy.
    require_keys_eq!(
        ctx.accounts.quote_feed_account.key(),
        quote_feed,
        ErrorCode::PythBadFeed
    );
    validate_feed_for_creation_with(
        &ctx.accounts.quote_feed_account.to_account_info(),
        &clock,
        allowlisted_quote_feed_exponent,
        ErrorCode::QuoteFeedNotAllowlisted,
        ErrorCode::QuoteFeedExponentMismatch,
    )?;

    let composite_feed = &mut ctx.accounts.composite_feed;
    composite_feed.market = market.key();
    composite_feed.quote_feed = quote_feed;
    composite_feed.bump = ctx.bumps.composite_feed;

    // Not audit-logged, like AuthorityProposed: the record itself
    // lives on-chain in its own PDA, and init moves no lamports
    // between market participants (only the record's rent, paid by
    // the authority).
    emit!(crate::CompositeFeedInitialized {
        market: market.key(),
        quote_feed,
    });
    Ok(())
}
