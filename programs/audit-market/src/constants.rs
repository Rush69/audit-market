use anchor_lang::prelude::*;

/// Seed for the Market PDA: ["market", authority, market_id].
#[constant]
pub const MARKET_SEED: &[u8] = b"market";

/// Seed for the Position PDA: ["position", market, owner].
#[constant]
pub const POSITION_SEED: &[u8] = b"position";

/// Seed for the AuditLog PDA: ["audit_log", market].
#[constant]
pub const AUDIT_LOG_SEED: &[u8] = b"audit_log";

/// Seed for the AuthorityRecord PDA: ["authority_record", market].
///
/// M11: `Market.authority` can never change — it is part of the
/// Market PDA seeds, so mutating it would make every later
/// instruction fail its PDA check and brick the market. Authority
/// rotation therefore lives in this separate PDA: when it exists,
/// its `authority` field is the effective authority and gates
/// collect_fees / sweep_no_winner / sync_paid_out /
/// sweep_stale_claims; when it does not exist, `Market.authority`
/// gates them (all markets created before rotation work unchanged).
#[constant]
pub const AUTHORITY_RECORD_SEED: &[u8] = b"authority_record";

/// Seed for extra audit-log page PDAs: ["audit_log_page", market, page_index].
/// Page 0 is the legacy ["audit_log", market] account created by
/// `create_market`; pages >= 1 use this seed. See `audit.rs`.
#[constant]
pub const AUDIT_LOG_PAGE_SEED: &[u8] = b"audit_log_page";

/// Seed for the AuthorityProposal PDA: ["authority_proposal", market].
///
/// M3 (self-audit #2): single-step `transfer_authority` is gone —
/// a typo'd or lost new key irreversibly locked fees + sweeps.
/// Rotation is now two-step: `propose_authority` (current effective
/// authority) writes the proposal, `accept_authority` (the proposed
/// key signing) applies it and closes this account. The proposal
/// lives in its own PDA so `AuthorityRecord` keeps its exact 73-byte
/// layout and every live record keeps deserializing.
#[constant]
pub const AUTHORITY_PROPOSAL_SEED: &[u8] = b"authority_proposal";

/// Seed for the CompositeFeed PDA: ["composite_feed", market].
///
/// #7 (composite ratio oracle): an ETH market settles on BTC/USD x
/// ETH/BTC because no ETH/USD push feed exists on devnet. The record
/// lives in its own PDA so `Market` keeps its exact layout and every
/// live market keeps deserializing byte-for-byte; a market with no
/// record resolves on its plain base feed, exactly as before.
#[constant]
pub const COMPOSITE_FEED_SEED: &[u8] = b"composite_feed";

/// One YES/NO share costs 0.01 SOL (10_000_000 lamports).
/// Pricing is parimutuel with a fixed share price: every share costs the
/// same, and winners split the whole pool (both sides, net of fees) pro-rata.
/// See README.md for the full pricing rule.
#[constant]
pub const SHARE_PRICE_LAMPORTS: u64 = 10_000_000;

/// Creator seed at market creation (feature C, build week Dec 2026):
/// every new market starts with the creator holding this many shares on
/// EACH side (YES and NO), so no market ever starts one-sided and a
/// winnerless pool cannot occur for new markets. The seed is two
/// ordinary buys (one per side) inside `create_market`, charged the
/// market's fee like any buy — see `seed_buy_gross`. The fee is
/// circular (the creator pays it to themselves as fee recipient and
/// recoups it via `collect_fees`), but keeping one uniform buy rule
/// means the audit log needs no new entry kind and the verified replay
/// code is untouched: the seed is visible in the log as two Buy
/// entries by the creator at seq 1 and 2.
#[constant]
pub const CREATOR_SEED_SHARES_PER_SIDE: u64 = 10;

/// Net lamports the creator seeds per side: shares x share price
/// (10 shares x 0.01 SOL = 0.1 SOL per side, 0.2 SOL per market
/// before the buy fee).
#[constant]
pub const CREATOR_SEED_NET_LAMPORTS: u64 =
    CREATOR_SEED_SHARES_PER_SIDE * SHARE_PRICE_LAMPORTS;

/// Gross lamports a buy of `net` lamports costs at `fee_bps` — the
/// smallest gross whose fee (floor(gross * fee_bps / 10000)) leaves
/// exactly `net` after the fee. The buy-fee function
/// f(g) = g - floor(g*b/10000) never jumps by more than 1, so every
/// net is reachable, and the ceiling-division start is at most 1
/// above the answer: at most one decrement lands exactly (proven:
/// net <= f(g0) < net + 2 for the ceiling start g0). Returns None
/// only on arithmetic overflow (unreachable for fee_bps <= 1000).
pub fn seed_buy_gross(net: u64, fee_bps: u16) -> Option<u64> {
    let net = net as u128;
    let bps = fee_bps as u128;
    let denom = 10_000u128.checked_sub(bps)?;
    // Ceiling division: smallest g with g*(10000-bps)/10000 >= net.
    let mut gross = net
        .checked_mul(10_000)?
        .checked_add(denom.checked_sub(1)?)?
        .checked_div(denom)?;
    for _ in 0..4 {
        let fee = gross.checked_mul(bps)?.checked_div(10_000)?;
        let got = gross.checked_sub(fee)?;
        if got == net {
            return gross.try_into().ok();
        }
        if got > net {
            gross = gross.checked_sub(1)?;
        } else {
            gross = gross.checked_add(1)?;
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn seed_buy_gross_exact_for_all_fees() {
        for bps in 0..=MAX_FEE_BPS {
            let gross = seed_buy_gross(CREATOR_SEED_NET_LAMPORTS, bps)
                .expect("seed gross must exist for every allowed fee");
            let fee = (gross as u128 * bps as u128 / 10_000) as u64;
            assert_eq!(
                gross - fee,
                CREATOR_SEED_NET_LAMPORTS,
                "seed net must be exact at {bps} bps"
            );
        }
        // Spot values the app previews: 1% fee seeds at 0.202020202 SOL.
        assert_eq!(seed_buy_gross(100_000_000, 100), Some(101_010_101));
        assert_eq!(seed_buy_gross(100_000_000, 0), Some(100_000_000));
        assert_eq!(seed_buy_gross(100_000_000, 1000), Some(111_111_111));
    }
}

/// Maximum fee a market creator can set at creation (10%).
#[constant]
pub const MAX_FEE_BPS: u16 = 1_000;

/// Maximum audit-log entries stored on-chain per page.
///
/// WHY 128: a log page account is created via a CPI to the system
/// program, and Solana caps an account's data increase at 10,240 bytes
/// per instruction (MAX_PERMITTED_DATA_INCREASE). The log's fixed part
/// is 53 bytes (8 discriminator + 32 market + 8 entry_count + 1 bump +
/// 4 vec length) and each entry is 66 bytes, so 128 entries = 8,501
/// bytes, safely under the cap. 256 entries (16,949 bytes) FAILS with
/// InvalidRealloc — proven by the LiteSVM tests 2026-11-26.
///
/// PAGING: a market's log is no longer one account. Page 0 is the
/// legacy ["audit_log", market] account created by `create_market`;
/// when it fills, anyone may create page 1, then page 2, and so on
/// (["audit_log_page", market, page_index]), each holding 128 entries.
/// Sequence numbers are global across pages: seq = page_index * 128 +
/// index within the page. Pages fill strictly in order — the program
/// refuses to append to page N until page N-1 is full — so the log
/// stays gapless and the app replays it by concatenating pages.
/// (Plain const, not #[constant]: the macro does not support usize.)
pub const MAX_AUDIT_ENTRIES: usize = 128;

/// Maximum age of a Pyth price at resolve time, in seconds.
/// Devnet feeds update less often than mainnet, so this is generous.
#[constant]
pub const MAX_PRICE_AGE_SECS: u64 = 3_600;

/// Maximum Pyth confidence interval, in basis points of the price (5%).
/// Applies per leg (see read_pyth_price_with) and — F3 (Cemong) — to
/// the COMBINED confidence of a composite synthesis (see resolve.rs).
#[constant]
pub const MAX_CONF_BPS: u64 = 500;

/// F4 (Cemong): an authority proposal expires 7 days after it was
/// made. A proposal that lives forever could be accepted months later
/// by a compromised proposed key; re-proposing is one transaction.
#[constant]
pub const PROPOSAL_EXPIRY_SECS: i64 = 604_800;

/// Pyth Solana Receiver program — the owner of every price feed account.
/// Same address on mainnet and devnet.
#[constant]
pub const PYTH_RECEIVER_PROGRAM_ID: Pubkey =
    pubkey!("rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ");

/// Pyth push-oracle program — the program the price-feed accounts
/// are PDAs under (seeds `[shard_id as u16 LE, feed_id]`). Same
/// address on mainnet and devnet. Exported by
/// `pyth-solana-receiver-sdk` as `PYTH_PUSH_ORACLE_ID`; restated
/// here so the program does not depend on the SDK's feature flags
/// for the derivation. Verified 2026-11-28: deriving
/// `[shard, feed_id]` under this program reproduces all three live
/// devnet feed accounts (SOL shard 0, BTC shard 1, ETH/BTC shard 0).
#[constant]
pub const PYTH_PUSH_ORACLE_PROGRAM_ID: Pubkey =
    pubkey!("pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT");

/// Pyth SOL/USD price feed account on devnet (receiver shard 0).
/// Derived as a PDA under the push-oracle program with seeds
/// [shard_id as u16 LE, feed_id]; verified live on devnet 2026-11-26
/// (owner = receiver program, PriceUpdateV2 discriminator, feed id
/// ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d).
/// NOTE: an older doc listed H6ARHf6YXhGYeQfUzQNGk6rDNnLBQKrenN712K4AQJEG
/// as the devnet SOL/USD feed — that address is an empty system account on
/// devnet and is NOT a feed account. Do not use it.
#[constant]
pub const SOL_USD_FEED_ACCOUNT: Pubkey =
    pubkey!("7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE");

/// SOL/USD Pyth feed id (32-byte hex, no 0x prefix in the constant).
pub const SOL_USD_FEED_ID_HEX: &str =
    "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d";

/// BTC/USD Pyth feed id (32-byte hex, no 0x prefix in the constant).
pub const BTC_USD_FEED_ID_HEX: &str =
    "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43";

/// ETH/BTC Pyth feed id (32-byte hex, no 0x prefix in the constant).
/// The quote leg of the #7 composite ETH oracle: ETH/USD =
/// ETH/BTC x BTC/USD. There is NO ETH/USD push feed on devnet
/// (checked shards 0-15, 2026-11-27), so the ratio is the only way
/// to settle an ETH market on-chain.
pub const ETH_BTC_FEED_ID_HEX: &str =
    "c96458d393fe9deb7a7d63a0ac41e2898a67a7750dbd166673279e06c868df0a";

/// Pyth ETH/BTC price feed account on devnet (receiver shard 0).
/// WARNING — STALE ON DEVNET: last publish 2024-05-06 (shard 1:
/// 2024-04-22), so a composite ETH market cannot settle live today;
/// the program refuses with PythPriceStale until the feed recovers.
/// Verified live 2026-11-27/28: exponent -8, Full verification.
/// On mainnet the same feed id is pushed — see the #7 report for the
/// mainnet freshness check.
#[constant]
pub const ETH_BTC_FEED_ACCOUNT: Pubkey =
    pubkey!("5JwbqPPMNpzE2jVAdobWo6m5gkhsDhRdGBo3FYbSfmaK");

/// Pyth BTC/USD price feed account on devnet (receiver shard 1).
/// Shard 0 is ~45h stale; shard 1 is pushed about once a minute
/// (verified live 2026-11-27: exponent -8, feed id e62df6c8…).
#[constant]
pub const BTC_USD_FEED_ACCOUNT: Pubkey =
    pubkey!("CQanas4srymHLigVyu56ynJhKZzKYJvBa45VAsTgXSvM");

/// Allowlisted Pyth feed ids, as raw 32-byte ids.
/// (Plain consts, not #[constant]: the macro does not support byte arrays.)
pub const SOL_USD_FEED_ID: [u8; 32] = [
    0xef, 0x0d, 0x8b, 0x6f, 0xda, 0x2c, 0xeb, 0xa4, 0x1d, 0xa1, 0x5d, 0x40, 0x95, 0xd1,
    0xda, 0x39, 0x2a, 0x0d, 0x2f, 0x8e, 0xd0, 0xc6, 0xc7, 0xbc, 0x0f, 0x4c, 0xfa, 0xc8,
    0xc2, 0x80, 0xb5, 0x6d,
];
pub const BTC_USD_FEED_ID: [u8; 32] = [
    0xe6, 0x2d, 0xf6, 0xc8, 0xb4, 0xa8, 0x5f, 0xe1, 0xa6, 0x7d, 0xb4, 0x4d, 0xc1, 0x2d,
    0xe5, 0xdb, 0x33, 0x0f, 0x7a, 0xc6, 0x6b, 0x72, 0xdc, 0x65, 0x8a, 0xfe, 0xdf, 0x0f,
    0x4a, 0x41, 0x5b, 0x43,
];
pub const ETH_BTC_FEED_ID: [u8; 32] = [
    0xc9, 0x64, 0x58, 0xd3, 0x93, 0xfe, 0x9d, 0xeb, 0x7a, 0x7d, 0x63, 0xa0, 0xac, 0x41,
    0xe2, 0x89, 0x8a, 0x67, 0xa7, 0x75, 0x0d, 0xbd, 0x16, 0x66, 0x73, 0x27, 0x9e, 0x06,
    0xc8, 0x68, 0xdf, 0x0a,
];

/// Allowlisted exponents, read live from the devnet feed accounts
/// 2026-11-27 (both -8). The exponent is NOT stored in Market — the
/// allowlist lives here, and resolve re-checks the feed account's
/// exponent against it, so a feed that changes scale cannot silently
/// reprice a market's threshold.
pub const SOL_USD_EXPONENT: i32 = -8;
pub const BTC_USD_EXPONENT: i32 = -8;
/// ETH/BTC exponent, read live from the devnet shard-0 feed account
/// 2026-11-27 (-8). The composite synthesis normalizes both legs to
/// -8, so this must match the live feed exactly.
pub const ETH_BTC_EXPONENT: i32 = -8;

/// The allowlisted exponent for a feed id, or None when the feed is
/// not on the allowlist (SOL/USD or BTC/USD on devnet).
pub fn allowlisted_feed_exponent(feed_id: &[u8; 32]) -> Option<i32> {
    if feed_id == &SOL_USD_FEED_ID {
        Some(SOL_USD_EXPONENT)
    } else if feed_id == &BTC_USD_FEED_ID {
        Some(BTC_USD_EXPONENT)
    } else {
        None
    }
}

/// The allowlisted exponent for a composite QUOTE feed id, or None
/// when the feed is not an allowlisted quote leg. Separate from the
/// base allowlist on purpose: a quote leg is only ever ETH/BTC, so a
/// SOL/USD or BTC/USD account passed as the quote leg is rejected
/// with QuoteFeedNotAllowlisted instead of silently settling an ETH
/// market on a single-asset price.
pub fn allowlisted_quote_feed_exponent(feed_id: &[u8; 32]) -> Option<i32> {
    if feed_id == &ETH_BTC_FEED_ID {
        Some(ETH_BTC_EXPONENT)
    } else {
        None
    }
}

/// The canonical receiver shard for a feed id, or None when the feed
/// has no canonical shard. A3-L2: `create_market` (and the composite
/// quote leg) pin the feed account to the PDA `[shard, feed_id]`
/// under the push-oracle program, so a non-canonical shard account
/// holding an allowlisted feed id is rejected at creation. The
/// shards below are the live ones (verified against the devnet feed
/// accounts 2026-11-28): SOL/USD shard 0, BTC/USD shard 1, ETH/BTC
/// shard 0. If Pyth ever moves a feed to another shard, extend this
/// map together with the allowlist — creation fails closed
/// (PythBadFeed) until then; it never settles on the wrong shard.
pub fn canonical_feed_shard(feed_id: &[u8; 32]) -> Option<u16> {
    if feed_id == &SOL_USD_FEED_ID {
        Some(0)
    } else if feed_id == &BTC_USD_FEED_ID {
        Some(1)
    } else if feed_id == &ETH_BTC_FEED_ID {
        Some(0)
    } else {
        None
    }
}

/// Settlement window (H2): a price may settle a market only when it
/// was published in [end - 3600, end + MAX_SETTLE_DELAY_SECS].
/// Normal flows resolve within minutes; 24h covers RPC-outage days,
/// and a resolver waiting longer than a day for a favourable move is
/// cut off.
pub const MAX_SETTLE_DELAY_SECS: i64 = 86_400;
/// Earliest a settlement price may be published before the end time.
pub const SETTLE_WINDOW_EARLY_SECS: i64 = 3_600;

/// Refund grace (H1 escape hatch): buyers of a market that never
/// resolves may claim a net refund once this long has passed after
/// the end time (7 days). Longer than the 24h settle window, so
/// refund and resolve are mutually exclusive in time.
pub const REFUND_GRACE_SECS: i64 = 604_800;

/// Claim deadline (M3): winners must claim within this long after
/// the end time — the 24h settle window plus 30 days, so a winner
/// always gets a full month from the latest possible resolve. After
/// it, the authority may sweep the unclaimed remainder.
pub const CLAIM_DEADLINE_SECS: i64 = 2_678_400;

/// Latest end_timestamp accepted at creation: now + 1 year. Without
/// an upper bound a market could be created that never ends.
pub const MAX_END_DELAY_SECS: i64 = 31_536_000;
