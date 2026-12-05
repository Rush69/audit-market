use anchor_lang::prelude::*;

use crate::{
    constants::{AUDIT_LOG_PAGE_SEED, AUDIT_LOG_SEED, MAX_AUDIT_ENTRIES},
    error::ErrorCode,
    state::*,
};

/// PDA for audit-log page `page_index` of `market`.
///
/// Page 0 is the legacy ["audit_log", market] account created by
/// `create_market`; pages >= 1 are ["audit_log_page", market, index]
/// accounts created by `create_audit_log_page`. Keeping page 0 on its
/// original seeds means every market created before paging keeps its
/// log exactly where it is — no migration, no orphaned history.
pub fn audit_log_page_pda(market: &Pubkey, page_index: u16) -> (Pubkey, u8) {
    if page_index == 0 {
        Pubkey::find_program_address(&[AUDIT_LOG_SEED, market.as_ref()], &crate::ID)
    } else {
        Pubkey::find_program_address(
            &[
                AUDIT_LOG_PAGE_SEED,
                market.as_ref(),
                &page_index.to_le_bytes(),
            ],
            &crate::ID,
        )
    }
}

/// Check the passed account is audit-log page `page_index` of `market`:
/// the PDA must match the seeds for that index, and the account's
/// stored market must be this market.
pub fn assert_audit_log_page(
    log: &Account<AuditLog>,
    market: &Pubkey,
    page_index: u16,
) -> Result<()> {
    let (expected, _bump) = audit_log_page_pda(market, page_index);
    require_keys_eq!(log.key(), expected, ErrorCode::InvalidAuditLogPage);
    require_keys_eq!(log.market, *market, ErrorCode::InvalidAuditLogPage);
    Ok(())
}

/// Check the page sequence for an append to `page_index`.
///
/// Pages fill strictly in order, so sequence numbers stay gapless
/// across pages and a client cannot strand entries on a later page
/// while an earlier one still has room (which would break the app's
/// replay). Page 0 needs no predecessor; page N >= 1 needs exactly
/// one remaining account — page N-1 — and it must be full.
pub fn assert_page_sequence<'a>(
    remaining: &'a [AccountInfo<'a>],
    market: &Pubkey,
    page_index: u16,
) -> Result<()> {
    if page_index == 0 {
        require!(remaining.is_empty(), ErrorCode::InvalidAuditLogPage);
        return Ok(());
    }
    require!(remaining.len() == 1, ErrorCode::InvalidAuditLogPage);
    let prev_info = &remaining[0];
    let (expected, _bump) = audit_log_page_pda(market, page_index - 1);
    require!(
        prev_info.key == &expected,
        ErrorCode::InvalidAuditLogPage
    );
    let prev = Account::<AuditLog>::try_from(prev_info)?;
    require!(
        prev.entry_count as usize == MAX_AUDIT_ENTRIES,
        ErrorCode::AuditLogPageNotFull
    );
    Ok(())
}

/// Append one entry to a market's on-chain audit log (page `page_index`).
/// Returns the globally monotonic sequence number assigned to the
/// entry: seq = page_index * MAX_AUDIT_ENTRIES + index within the page.
/// Fails with AuditLogFull when this page is full — the caller creates
/// the next page (see `create_audit_log_page`) and retries there.
///
/// L10 — KIND-6 SEMANTICS (for every reader of this log): a
/// SyncPaidOut entry's amount is the NEW TOTAL paid out, NOT a delta
/// and NOT a movement. `sync_paid_out` excludes kind 6 from its own
/// sum, and the app's `verifyAuditLog` does the same; any replay
/// that adds kind-6 amounts double-counts the payouts they correct
/// to. See state.rs (AuditKind::SyncPaidOut).
pub fn append_entry(
    log: &mut AuditLog,
    page_index: u16,
    kind: AuditKind,
    actor: Pubkey,
    amount: u64,
    side: u8,
    price: i64,
    timestamp: i64,
) -> Result<u64> {
    // A3-I9: the in-memory vec length and the stored entry count
    // must agree — a desync would break every reader that mixes the
    // two (`fetchPagedAuditLog` stops on entry_count but counts from
    // the vec). Unreachable via the program (single writer; push +
    // increment are atomic in one instruction), but the assert makes
    // the invariant load-bearing instead of assumed. Same error as
    // `sync_paid_out`'s raw-parser check.
    require!(
        log.entries.len() == log.entry_count as usize,
        ErrorCode::InvalidAuditLogPage
    );
    require!(
        (log.entry_count as usize) < MAX_AUDIT_ENTRIES,
        ErrorCode::AuditLogFull
    );
    let seq = (page_index as u64)
        .checked_mul(MAX_AUDIT_ENTRIES as u64)
        .ok_or(ErrorCode::Overflow)?
        .checked_add(log.entry_count)
        .ok_or(ErrorCode::Overflow)?;
    log.entries.push(AuditEntry {
        seq,
        kind: kind as u8,
        actor,
        amount,
        side,
        price,
        timestamp,
    });
    log.entry_count = log
        .entry_count
        .checked_add(1)
        .ok_or(ErrorCode::Overflow)?;
    Ok(seq)
}

/// Leading remaining accounts consumed by the page-sequence check for
/// an append to `page_index`: page 0 needs none, page N >= 1 needs
/// exactly one (page N-1). Instructions that accept a spill page
/// (see `append_entry_or_spill`) allow one more account after these.
pub fn page_sequence_len(page_index: u16) -> usize {
    if page_index == 0 {
        0
    } else {
        1
    }
}

/// Append one entry, spilling to the next page when the current page is
/// full (M2, self-audit #2).
///
/// Some instructions append a SECOND entry that only exists because of
/// the first — the final claim's dust (kind 9) and the refund's
/// position-rent record (kind 11). When the first entry fills the
/// current page exactly, that second entry has nowhere to go and the
/// whole instruction used to roll back with AuditLogFull, unblockable
/// by the caller (the next page could not even be created yet). The
/// fix: the caller may pass the next page as one extra remaining
/// account, after the page-sequence predecessor(s); the second entry
/// goes there when the current page is full.
///
/// `remaining` is the instruction's remaining accounts and `seq_len`
/// is `page_sequence_len(page_index)` — the leading accounts belong
/// to the sequence check, the account at index `seq_len` (when
/// present) is the spill target. The spill page must be the PDA for
/// `page_index + 1` of this market and hold a genuine `AuditLog` for
/// it; its own sequence is enforced by the routing condition itself —
/// it can only receive an entry once the current page is full, which
/// is exactly when the sequence rule allows appending to it. When
/// the current page has room the entry goes there and the extra
/// account, if passed, is ignored.
pub fn append_entry_or_spill<'a>(
    log: &mut AuditLog,
    page_index: u16,
    kind: AuditKind,
    actor: Pubkey,
    amount: u64,
    side: u8,
    price: i64,
    timestamp: i64,
    market_key: &Pubkey,
    remaining: &'a [AccountInfo<'a>],
    seq_len: usize,
) -> Result<u64> {
    if (log.entry_count as usize) < MAX_AUDIT_ENTRIES {
        return append_entry(log, page_index, kind, actor, amount, side, price, timestamp);
    }
    // Current page full: the spill target must have been passed as the
    // next remaining account.
    let spill_info = remaining.get(seq_len).ok_or(ErrorCode::AuditLogFull)?;
    let next_index = page_index.checked_add(1).ok_or(ErrorCode::Overflow)?;
    let (expected, _bump) = audit_log_page_pda(market_key, next_index);
    require!(
        spill_info.key == &expected,
        ErrorCode::InvalidAuditLogPage
    );
    let mut spill = Account::<AuditLog>::try_from(spill_info)?;
    require_keys_eq!(spill.market, *market_key, ErrorCode::InvalidAuditLogPage);
    let seq = append_entry(
        &mut spill,
        next_index,
        kind,
        actor,
        amount,
        side,
        price,
        timestamp,
    )?;
    // Persist the spill page: `try_from` gives an owned copy, and the
    // generated Accounts-exit code only covers the named accounts,
    // not remaining accounts — so write it back explicitly.
    AccountsExit::exit(&spill, &crate::ID)?;
    Ok(seq)
}
