use anchor_lang::prelude::*;

use super::audit::{append_entry, assert_audit_log_page, assert_page_sequence};
use crate::{constants::*, error::ErrorCode, state::*};

#[derive(Accounts)]
#[instruction(market_id: u64, side: Side, amount: u64)]
pub struct Buy<'info> {
    #[account(mut)]
    pub buyer: Signer<'info>,
    #[account(
        mut,
        seeds = [MARKET_SEED, market.authority.as_ref(), market_id.to_le_bytes().as_ref()],
        bump = market.bump
    )]
    pub market: Account<'info, Market>,
    #[account(
        init_if_needed,
        payer = buyer,
        space = 8 + Position::INIT_SPACE,
        seeds = [POSITION_SEED, market.key().as_ref(), buyer.key().as_ref()],
        bump
    )]
    pub position: Account<'info, Position>,
    /// CHECK: the audit-log page being appended to (page 0 is the legacy
    /// ["audit_log", market] account; pages >= 1 use ["audit_log_page",
    /// market, index]). Validated in the handler against `page_index`.
    #[account(mut)]
    pub audit_log: Account<'info, AuditLog>,
    pub system_program: Program<'info, System>,
}

pub fn handle_buy(
    ctx: Context<Buy>,
    market_id: u64,
    side: Side,
    amount: u64,
    page_index: u16,
) -> Result<()> {
    let _ = market_id; // used only in the PDA seeds
    let clock = Clock::get()?;
    let market_key = ctx.accounts.market.key();
    assert_audit_log_page(&ctx.accounts.audit_log, &market_key, page_index)?;
    assert_page_sequence(ctx.remaining_accounts, &market_key, page_index)?;
    let market = &mut ctx.accounts.market;
    require!(
        market.status == MarketStatus::Open,
        ErrorCode::MarketNotOpen
    );
    require!(
        clock.unix_timestamp < market.end_timestamp,
        ErrorCode::MarketNotEnded
    );

    // Fee on the gross amount; the net buys shares at the fixed price.
    let fee = (amount as u128)
        .checked_mul(market.fee_bps as u128)
        .ok_or(ErrorCode::Overflow)?
        .checked_div(10_000)
        .ok_or(ErrorCode::Overflow)? as u64;
    let net = amount.checked_sub(fee).ok_or(ErrorCode::Overflow)?;
    require!(net >= SHARE_PRICE_LAMPORTS, ErrorCode::AmountTooSmall);
    require!(
        net % SHARE_PRICE_LAMPORTS == 0,
        ErrorCode::AmountNotMultipleOfSharePrice
    );
    let shares = net / SHARE_PRICE_LAMPORTS;
    require!(shares > 0, ErrorCode::AmountTooSmall);

    // Move the gross amount into the market account (the pool holder).
    let cpi_accounts = anchor_lang::system_program::Transfer {
        from: ctx.accounts.buyer.to_account_info(),
        to: market.to_account_info(),
    };
    let cpi_ctx = CpiContext::new(
        anchor_lang::system_program::ID,
        cpi_accounts,
    );
    anchor_lang::system_program::transfer(cpi_ctx, amount)?;

    // Position: the first buy initializes owner / market / bump.
    let position = &mut ctx.accounts.position;
    if position.owner == Pubkey::default() {
        position.owner = ctx.accounts.buyer.key();
        position.market = market.key();
        position.bump = ctx.bumps.position;
    }
    match side {
        Side::Yes => {
            position.yes_shares = position
                .yes_shares
                .checked_add(shares)
                .ok_or(ErrorCode::Overflow)?;
            market.total_yes_shares = market
                .total_yes_shares
                .checked_add(shares)
                .ok_or(ErrorCode::Overflow)?;
            market.yes_pool = market
                .yes_pool
                .checked_add(net)
                .ok_or(ErrorCode::Overflow)?;
        }
        Side::No => {
            position.no_shares = position
                .no_shares
                .checked_add(shares)
                .ok_or(ErrorCode::Overflow)?;
            market.total_no_shares = market
                .total_no_shares
                .checked_add(shares)
                .ok_or(ErrorCode::Overflow)?;
            market.no_pool = market
                .no_pool
                .checked_add(net)
                .ok_or(ErrorCode::Overflow)?;
        }
    }
    market.fees_collected = market
        .fees_collected
        .checked_add(fee)
        .ok_or(ErrorCode::Overflow)?;

    let seq = append_entry(
        &mut ctx.accounts.audit_log,
        page_index,
        AuditKind::Buy,
        ctx.accounts.buyer.key(),
        amount,
        side.as_u8(),
        SHARE_PRICE_LAMPORTS as i64,
        clock.unix_timestamp,
    )?;

    emit!(crate::SharesBought {
        market: market.key(),
        buyer: ctx.accounts.buyer.key(),
        side: side.as_u8(),
        amount,
        fee,
        shares,
        seq,
    });
    Ok(())
}
