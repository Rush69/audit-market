use anchor_lang::prelude::*;

use super::audit::append_entry;
use crate::{constants::*, error::ErrorCode, pyth::validate_feed_for_creation, state::*};

#[derive(Accounts)]
#[instruction(market_id: u64, question: String, end_timestamp: i64, pyth_feed: Pubkey, threshold_price: i64, fee_bps: u16)]
pub struct CreateMarket<'info> {
    #[account(mut)]
    pub creator: Signer<'info>,
    #[account(
        init,
        payer = creator,
        space = 8 + Market::INIT_SPACE,
        seeds = [MARKET_SEED, creator.key().as_ref(), market_id.to_le_bytes().as_ref()],
        bump
    )]
    pub market: Account<'info, Market>,
    #[account(
        init,
        payer = creator,
        space = 8 + AuditLog::INIT_SPACE,
        seeds = [AUDIT_LOG_SEED, market.key().as_ref()],
        bump
    )]
    pub audit_log: Account<'info, AuditLog>,
    /// The creator's position, seeded with
    /// CREATOR_SEED_SHARES_PER_SIDE on each side by this instruction
    /// (feature C). Created here — not on the first buy — so the
    /// seed can land atomically with the market itself.
    #[account(
        init,
        payer = creator,
        space = 8 + Position::INIT_SPACE,
        seeds = [POSITION_SEED, market.key().as_ref(), creator.key().as_ref()],
        bump
    )]
    pub position: Account<'info, Position>,
    /// CHECK: the Pyth price-feed account being wired into this market.
    /// Verified in the handler: it must equal the `pyth_feed`
    /// argument, be owned by the Pyth receiver program, deserialize as
    /// a fully-verified PriceUpdateV2, and carry an allowlisted feed id
    /// with the allowlisted exponent. Without this check a typo'd
    /// address, a dead address, or a wrong-asset feed would create a
    /// market that can never resolve — and buyers' funds would lock
    /// in it forever (H1).
    pub feed_account: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

pub fn handle_create_market(
    ctx: Context<CreateMarket>,
    market_id: u64,
    question: String,
    end_timestamp: i64,
    pyth_feed: Pubkey,
    threshold_price: i64,
    fee_bps: u16,
) -> Result<()> {
    let clock = Clock::get()?;
    require!(
        !question.is_empty() && question.len() <= 128,
        ErrorCode::InvalidQuestion
    );
    require!(
        end_timestamp > clock.unix_timestamp,
        ErrorCode::InvalidEndTimestamp
    );
    // No upper bound before H1 meant end = i64::MAX was accepted and
    // the market could never resolve. Cap at one year out.
    require!(
        end_timestamp
            <= clock
                .unix_timestamp
                .checked_add(MAX_END_DELAY_SECS)
                .ok_or(ErrorCode::Overflow)?,
        ErrorCode::EndTooFar
    );
    require!(fee_bps <= MAX_FEE_BPS, ErrorCode::InvalidFee);
    require!(threshold_price > 0, ErrorCode::InvalidThreshold);

    // H1: the feed account must be the one named by the argument, and
    // it must be a live, allowlisted Pyth feed.
    require_keys_eq!(
        ctx.accounts.feed_account.key(),
        pyth_feed,
        ErrorCode::PythBadFeed
    );
    validate_feed_for_creation(&ctx.accounts.feed_account.to_account_info(), &clock)?;

    let market = &mut ctx.accounts.market;
    market.authority = ctx.accounts.creator.key();
    market.market_id = market_id;
    market.question = question.clone();
    market.end_timestamp = end_timestamp;
    market.pyth_feed = pyth_feed;
    market.threshold_price = threshold_price;
    market.status = MarketStatus::Open;
    market.fee_bps = fee_bps;
    // Feature C: the creator seeds both sides at creation — 10 shares
    // each — so the market never starts one-sided. The seed is priced
    // like any buy (see the constants.rs note): the gross per side is
    // the smallest amount whose fee leaves exactly 10 shares net.
    let seed_gross = seed_buy_gross(CREATOR_SEED_NET_LAMPORTS, fee_bps)
        .ok_or(ErrorCode::Overflow)?;
    let seed_fee = seed_gross
        .checked_sub(CREATOR_SEED_NET_LAMPORTS)
        .ok_or(ErrorCode::Overflow)?;
    market.total_yes_shares = CREATOR_SEED_SHARES_PER_SIDE;
    market.total_no_shares = CREATOR_SEED_SHARES_PER_SIDE;
    market.yes_pool = CREATOR_SEED_NET_LAMPORTS;
    market.no_pool = CREATOR_SEED_NET_LAMPORTS;
    market.fees_collected = seed_fee
        .checked_mul(2)
        .ok_or(ErrorCode::Overflow)?;
    market.total_paid_out = 0;
    market.claimed_winning_shares = 0;
    market.bump = ctx.bumps.market;

    let audit_log = &mut ctx.accounts.audit_log;
    audit_log.market = market.key();
    audit_log.entry_count = 0;
    audit_log.bump = ctx.bumps.audit_log;
    audit_log.entries = Vec::new();

    let seq = append_entry(
        audit_log,
        0,
        AuditKind::CreateMarket,
        ctx.accounts.creator.key(),
        0,
        0,
        0,
        clock.unix_timestamp,
    )?;

    emit!(crate::MarketCreated {
        market: market.key(),
        market_id,
        authority: ctx.accounts.creator.key(),
        question,
        end_timestamp,
        pyth_feed,
        threshold_price,
        fee_bps,
        seq,
    });

    // Move both seed payments into the market account (the pool
    // holder) in one transfer. If the creator cannot cover the seed,
    // this fails and the whole creation rolls back — no half-created
    // market, no seeded position without its lamports.
    let seed_total = seed_gross.checked_mul(2).ok_or(ErrorCode::Overflow)?;
    let cpi_accounts = anchor_lang::system_program::Transfer {
        from: ctx.accounts.creator.to_account_info(),
        to: market.to_account_info(),
    };
    let cpi_ctx = CpiContext::new(anchor_lang::system_program::ID, cpi_accounts);
    anchor_lang::system_program::transfer(cpi_ctx, seed_total)?;

    let position = &mut ctx.accounts.position;
    position.owner = ctx.accounts.creator.key();
    position.market = market.key();
    position.yes_shares = CREATOR_SEED_SHARES_PER_SIDE;
    position.no_shares = CREATOR_SEED_SHARES_PER_SIDE;
    position.claimed = false;
    position.bump = ctx.bumps.position;

    // The seed is logged as two ordinary Buy entries (YES then NO),
    // so the existing replay derives the seeded pools, fees and share
    // totals with the one buy rule it already knows — no new kind,
    // no replay change. The creator is both buyer and fee recipient
    // here; the seed fee is recouped via `collect_fees`.
    for side in [Side::Yes, Side::No] {
        let seed_seq = append_entry(
            audit_log,
            0,
            AuditKind::Buy,
            ctx.accounts.creator.key(),
            seed_gross,
            side.as_u8(),
            SHARE_PRICE_LAMPORTS as i64,
            clock.unix_timestamp,
        )?;
        emit!(crate::SharesBought {
            market: market.key(),
            buyer: ctx.accounts.creator.key(),
            side: side.as_u8(),
            amount: seed_gross,
            fee: seed_fee,
            shares: CREATOR_SEED_SHARES_PER_SIDE,
            seq: seed_seq,
        });
    }
    Ok(())
}
