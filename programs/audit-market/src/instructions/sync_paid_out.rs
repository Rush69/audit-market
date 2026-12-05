use anchor_lang::prelude::*;

use super::{
    audit::{append_entry, assert_audit_log_page, audit_log_page_pda},
    guards::require_effective_authority,
};
use crate::{constants::*, error::ErrorCode, state::*};

#[derive(Accounts)]
#[instruction(market_id: u64, page_index: u16)]
pub struct SyncPaidOut<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(
        mut,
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
    /// a transfer by omitting the account and falling back to
    /// `Market.authority`. Read manually in the handler (see
    /// `guards::effective_authority`): no data means "no record",
    /// and `Market.authority` gates. The `has_one` check used to
    /// live on the market account; it cannot express "record
    /// overrides market", so the check moved into the handler
    /// (`require_effective_authority`).
    #[account(
        seeds = [AUTHORITY_RECORD_SEED, market.key().as_ref()],
        bump
    )]
    pub authority_record: UncheckedAccount<'info>,
    /// CHECK: the current (last) audit-log page, which the kind-6 entry
    /// is appended to. Validated in the handler against `page_index`.
    #[account(mut)]
    pub audit_log: Account<'info, AuditLog>,
}

/// One-off correction of `total_paid_out` from the audit log.
///
/// The first `sweep_no_winner` binary moved swept pools to the authority
/// without recording them as payouts, so markets swept by that binary
/// (devnet: tight market #2 and BTC market #3) have `total_paid_out = 0`
/// even though 0.99 SOL each left the pools. The current binary records
/// sweeps as payouts, so only those legacy markets need this.
///
/// The correction is derived entirely from the log — the payout total is
/// recomputed as the sum of Claim (kind 3), SweepNoWinner (kind 5),
/// Refund (kind 7) and StaleClaimSweep (kind 8) entries — so the replay
/// identity (gross buys = pools + fees held + payouts made + fees
/// withdrawn) holds afterwards, and the app's strict replay check
/// (log-derived payouts == on-chain `total_paid_out`) keeps meaning:
/// this instruction can only set the field to exactly what the log
/// already says. It appends a SyncPaidOut entry (kind 6) so the
/// correction itself is auditable; the replay ignores kind 6 in its sums.
/// Errors when the field already matches the log, so re-running is a
/// no-op instead of appending duplicate entries.
///
/// PAGED: the log is read from the remaining accounts — ALL pages of
/// the market, in order (page 0 first), including the current page.
/// The list must be complete: the last page passed must not be full,
/// or there may be a further page the caller omitted, and the
/// correction would undercount. If every page is full (the total is an
/// exact multiple of 128), create an empty next page first, then sync.
/// `page_index` must equal the index of the last page passed.
///
/// L6 (self-audit #2) — CEILING: completeness requires every page in
/// one transaction, so a market with very many pages (~30+ pages,
/// ~3,840+ entries, given the 1,232-byte legacy transaction limit and
/// ~34 bytes per remaining-account meta plus the 4 named accounts)
/// cannot pass all pages in a single transaction and becomes
/// unsyncable. Only a diverged legacy market could ever need this —
/// the current binary cannot diverge, and the known legacy markets
/// are tiny — so this is a theoretical ceiling on the repair tool,
/// not a live risk. If sync is ever needed on a huge market, add a
/// paged/chained sync (e.g. one page-range per call with a stored
/// running total + a completion entry).
pub fn handle_sync_paid_out(ctx: Context<SyncPaidOut>, market_id: u64, page_index: u16) -> Result<()> {
    let _ = market_id; // used only in the PDA seeds
    let clock = Clock::get()?;
    let market_key = ctx.accounts.market.key();
    // M11: the signer must be the effective authority (record
    // overrides `Market.authority` when one exists).
    require_effective_authority(
        &ctx.accounts.market,
        &market_key,
        &ctx.accounts.authority_record,
        &ctx.accounts.authority.key(),
    )?;
    let market = &mut ctx.accounts.market;

    let pages = ctx.remaining_accounts;
    let page_count = pages.len();
    require!(page_count >= 1, ErrorCode::AuditLogPagesIncomplete);
    require!(
        page_index as usize == page_count - 1,
        ErrorCode::InvalidAuditLogPage
    );

    // Sum kinds 3 (Claim) + 5 (SweepNoWinner) across ALL pages, in
    // order — by reading the raw account bytes directly.
    //
    // A full `Account::<AuditLog>` deserialize costs a ~10 KiB transient
    // borsh Vec per page; with the append target already deserialized
    // by Anchor, deserializing a full page here OOMs the 32 KiB BPF
    // heap (proven by test_sync_paid_out_across_pages). Raw reads
    // allocate nothing.
    //
    // Borsh layout of `AuditLog` (packed, no padding):
    // discriminator 8 | market Pubkey 32 | entry_count u64 LE @40 |
    // bump u8 @48 | entries vec: u32 LE len @49, items @53, each
    // 66 bytes: seq u64 @+0 | kind u8 @+8 | actor [u8;32] @+9 |
    // amount u64 LE @+41 | side u8 @+49 | price i64 @+50 |
    // timestamp i64 @+58.
    // (Pinned by the layout assertions in test_paged_log_beyond_128.)
    const AUDIT_LOG_HEADER_LEN: usize = 53;
    const AUDIT_ENTRY_LEN: usize = 66;
    let mut computed: u64 = 0;
    // I7: sum gross buys (kind 1) alongside the payouts, so the
    // sync has a sanity bound — payouts can never exceed what buyers
    // paid in. Refunds return net of fees, claims pay from the pools
    // (gross minus fees), sweeps move pool remainders; dust (kind 9)
    // and prior syncs (kind 6) are excluded from both sums.
    let mut buys: u64 = 0;
    for (i, page_info) in pages.iter().enumerate() {
        let (expected, _bump) = audit_log_page_pda(&market_key, i as u16);
        require!(
            page_info.key == &expected,
            ErrorCode::InvalidAuditLogPage
        );
        let data = page_info.try_borrow_data()?;
        // I2 (self-audit #2): the raw parser must not trust PDA +
        // market bytes alone — check the account is genuinely an
        // AuditLog owned by this program. Unreachable on honest
        // state (only this program can create accounts at its own
        // PDAs), but the check is trivial and closes the gap for any
        // future writer.
        require!(
            *page_info.owner == crate::ID,
            ErrorCode::InvalidAuditLogPage
        );
        require!(
            data.get(0..8) == Some(&AuditLog::DISCRIMINATOR[..]),
            ErrorCode::InvalidAuditLogPage
        );
        // Market check (belt-and-braces; the PDA check above already
        // binds the account to this market).
        let market_bytes = market_key.to_bytes();
        require!(
            data.get(8..40) == Some(&market_bytes[..]),
            ErrorCode::InvalidAuditLogPage
        );
        let entry_count = read_u64_le(&data, 40)? as usize;
        // The vec length prefix must agree with entry_count.
        let vec_len = read_u32_le(&data, 49)? as usize;
        require!(vec_len == entry_count, ErrorCode::InvalidAuditLogPage);
        require!(
            data.len() >= AUDIT_LOG_HEADER_LEN + entry_count * AUDIT_ENTRY_LEN,
            ErrorCode::InvalidAuditLogPage
        );
        if i == page_count - 1 {
            require!(
                entry_count < MAX_AUDIT_ENTRIES,
                ErrorCode::AuditLogPagesIncomplete
            );
        } else {
            // Pages fill strictly in order: every page before the last
            // must be full. Enforcing it here also covers the "page
            // before the append target is full" check.
            require!(
                entry_count == MAX_AUDIT_ENTRIES,
                ErrorCode::AuditLogPageNotFull
            );
        }
        for n in 0..entry_count {
            let base = AUDIT_LOG_HEADER_LEN + n * AUDIT_ENTRY_LEN;
            let kind = data[base + 8];
            if kind == AuditKind::Buy as u8 {
                let amount = read_u64_le(&data, base + 41)?;
                buys = buys.checked_add(amount).ok_or(ErrorCode::Overflow)?;
            }
            // Every payout kind counts: Claim (3), SweepNoWinner (5),
            // Refund (7), StaleClaimSweep (8). Missing 7/8 here would
            // let a sync "correct" total_paid_out DOWNWARD on a market
            // that refunded or stale-swept, corrupting the field.
            if kind == AuditKind::Claim as u8
                || kind == AuditKind::SweepNoWinner as u8
                || kind == AuditKind::Refund as u8
                || kind == AuditKind::StaleClaimSweep as u8
            {
                let amount = read_u64_le(&data, base + 41)?;
                computed = computed.checked_add(amount).ok_or(ErrorCode::Overflow)?;
            }
        }
    }
    // The append target must be the last page passed.
    require!(
        ctx.accounts.audit_log.key() == *pages[page_count - 1].key,
        ErrorCode::InvalidAuditLogPage
    );
    assert_audit_log_page(&ctx.accounts.audit_log, &market_key, page_index)?;

    // I7 bound: payouts can never exceed gross buys. A diverged log
    // that claims otherwise is inconsistent — refuse to bless it.
    require!(
        computed <= buys,
        ErrorCode::SyncPayoutExceedsBuys
    );

    require!(
        computed != market.total_paid_out,
        ErrorCode::NothingToSync
    );
    market.total_paid_out = computed;

    let seq = append_entry(
        &mut ctx.accounts.audit_log,
        page_index,
        AuditKind::SyncPaidOut,
        ctx.accounts.authority.key(),
        computed,
        0,
        0,
        clock.unix_timestamp,
    )?;

    emit!(crate::PayoutsSynced {
        market: market_key,
        authority: ctx.accounts.authority.key(),
        total_paid_out: computed,
        seq,
    });
    Ok(())
}

fn read_u64_le(data: &[u8], at: usize) -> Result<u64> {
    let bytes: [u8; 8] = data
        .get(at..at + 8)
        .ok_or(ErrorCode::InvalidAuditLogPage)?
        .try_into()
        .map_err(|_| ErrorCode::InvalidAuditLogPage)?;
    Ok(u64::from_le_bytes(bytes))
}

fn read_u32_le(data: &[u8], at: usize) -> Result<u32> {
    let bytes: [u8; 4] = data
        .get(at..at + 4)
        .ok_or(ErrorCode::InvalidAuditLogPage)?
        .try_into()
        .map_err(|_| ErrorCode::InvalidAuditLogPage)?;
    Ok(u32::from_le_bytes(bytes))
}
