//! Integration tests for audit_market, run against LiteSVM (in-process).
//!
//! The Pyth price feed account is crafted by hand (a real PriceUpdateV2
//! serialized with the SDK types) and injected into the SVM with
//! `set_account`, so `resolve` is tested against genuine Pyth account data
//! without any network access.
//!
//! Run: `anchor build` first (produces target/deploy/audit_market.so),
//! then `cargo test`.

use std::rc::Rc;

use {
    anchor_lang::{
        prelude::Pubkey,
        solana_program::{
            instruction::{AccountMeta, Instruction},
            system_program,
        },
        AccountDeserialize, AccountSerialize, Discriminator, InstructionData, ToAccountMetas,
    },
    litesvm::LiteSVM,
    pyth_solana_receiver_sdk::price_update::{
        PriceFeedMessage, PriceUpdateV2, VerificationLevel,
    },
    solana_account::Account,
    solana_clock::Clock,
    solana_keypair::Keypair,
    solana_message::{Message, VersionedMessage},
    solana_signer::Signer,
    solana_transaction::versioned::VersionedTransaction,
};

/// Fixed test clock (unix seconds).
const T0: i64 = 1_800_000_000;

/// SOL/USD Pyth feed id (32 bytes).
const SOL_FEED_ID: [u8; 32] = [
    0xef, 0x0d, 0x8b, 0x6f, 0xda, 0x2c, 0xeb, 0xa4, 0x1d, 0xa1, 0x5d, 0x40, 0x95, 0xd1,
    0xda, 0x39, 0x2a, 0x0d, 0x2f, 0x8e, 0xd0, 0xc6, 0xc7, 0xbc, 0x0f, 0x4c, 0xfa, 0xc8,
    0xc2, 0x80, 0xb5, 0x6d,
];

/// BTC/USD Pyth feed id (32 bytes).
const BTC_FEED_ID: [u8; 32] = [
    0xe6, 0x2d, 0xf6, 0xc8, 0xb4, 0xa8, 0x5f, 0xe1, 0xa6, 0x7d, 0xb4, 0x4d, 0xc1, 0x2d,
    0xe5, 0xdb, 0x33, 0x0f, 0x7a, 0xc6, 0x6b, 0x72, 0xdc, 0x65, 0x8a, 0xfe, 0xdf, 0x0f,
    0x4a, 0x41, 0x5b, 0x43,
];

/// ETH/USD Pyth feed id (32 bytes) — NOT on the program's allowlist.
const ETH_FEED_ID: [u8; 32] = [
    0xff, 0x61, 0x49, 0x1a, 0x93, 0x11, 0x12, 0xdd, 0xf1, 0xbd, 0x81, 0x47, 0xcd, 0x1b,
    0x64, 0x1a, 0x41, 0xa3, 0xca, 0xe4, 0x23, 0xa5, 0xd0, 0x27, 0x9a, 0x37, 0x1b, 0x30,
    0xb1, 0xa5, 0xa4, 0x5a,
];

/// ETH/BTC Pyth feed id (32 bytes) — the composite quote leg (#7).
const ETH_BTC_FEED_ID: [u8; 32] = [
    0xc9, 0x64, 0x58, 0xd3, 0x93, 0xfe, 0x9d, 0xeb, 0x7a, 0x7d, 0x63, 0xa0, 0xac, 0x41,
    0xe2, 0x89, 0x8a, 0x67, 0xa7, 0x75, 0x0d, 0xbd, 0x16, 0x66, 0x73, 0x27, 0x9e, 0x06,
    0xc8, 0x68, 0xdf, 0x0a,
];

/// SOL/USD price used in tests: $70.75936948 at exponent -8.
const TEST_PRICE: i64 = 7_075_936_948;
/// $70.00 at exponent -8.
const THRESHOLD_70: i64 = 7_000_000_000;
/// $80.00 at exponent -8.
const THRESHOLD_80: i64 = 8_000_000_000;

fn program_id() -> Pubkey {
    audit_market::id()
}

fn market_pda(authority: &Pubkey, market_id: u64) -> Pubkey {
    Pubkey::find_program_address(
        &[b"market", authority.as_ref(), &market_id.to_le_bytes()],
        &program_id(),
    )
    .0
}

fn log_pda(market: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[b"audit_log", market.as_ref()], &program_id()).0
}

/// PDA for audit-log page `page_index` of `market`: page 0 is the
/// legacy ["audit_log", market] account; pages >= 1 use
/// ["audit_log_page", market, index as u16 LE].
fn log_page_pda(market: &Pubkey, page_index: u16) -> Pubkey {
    if page_index == 0 {
        log_pda(market)
    } else {
        Pubkey::find_program_address(
            &[b"audit_log_page", market.as_ref(), &page_index.to_le_bytes()],
            &program_id(),
        )
        .0
    }
}

fn position_pda(market: &Pubkey, owner: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(
        &[b"position", market.as_ref(), owner.as_ref()],
        &program_id(),
    )
    .0
}

fn composite_feed_pda(market: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[b"composite_feed", market.as_ref()], &program_id()).0
}

fn set_clock(svm: &mut LiteSVM, ts: i64) {
    svm.set_sysvar(&Clock {
        slot: 1,
        epoch_start_timestamp: ts,
        epoch: 0,
        leader_schedule_epoch: 0,
        unix_timestamp: ts,
    });
}

fn new_svm() -> LiteSVM {
    let mut svm = LiteSVM::new();
    let bytes = include_bytes!(concat!(
        env!("CARGO_TARGET_TMPDIR"),
        "/../deploy/audit_market.so"
    ));
    svm.add_program(program_id(), bytes).unwrap();
    set_clock(&mut svm, T0);
    svm
}

fn send_ix(
    svm: &mut LiteSVM,
    signer: &Keypair,
    ix: Instruction,
) -> litesvm::types::TransactionResult {
    // Expire the blockhash before every tx so that identical repeat
    // instructions (e.g. 127 one-share buys in a row) do not collide
    // with the previous transaction's signature (AlreadyProcessed).
    svm.expire_blockhash();
    let blockhash = svm.latest_blockhash();
    let msg = Message::new_with_blockhash(&[ix], Some(&signer.pubkey()), &blockhash);
    let tx = VersionedTransaction::try_new(VersionedMessage::Legacy(msg), &[signer]).unwrap();
    svm.send_transaction(tx)
}

/// Craft a genuine Pyth PriceUpdateV2 account (receiver-owned) with the
/// given price and publish time, and inject it into the SVM.
fn set_pyth_feed(svm: &mut LiteSVM, feed: &Pubkey, price: i64, publish_time: i64) {
    set_pyth_feed_with(svm, feed, SOL_FEED_ID, price, publish_time, -8);
}

/// Craft a genuine Pyth PriceUpdateV2 account with an explicit feed id
/// and exponent, and inject it into the SVM.
fn set_pyth_feed_with(
    svm: &mut LiteSVM,
    feed: &Pubkey,
    feed_id: [u8; 32],
    price: i64,
    publish_time: i64,
    exponent: i32,
) {
    set_pyth_feed_full(svm, feed, feed_id, price, publish_time, exponent, 1_000_000);
}

/// Craft a genuine Pyth PriceUpdateV2 account with an explicit feed id,
/// exponent, and confidence interval, and inject it into the SVM.
/// (The plain `set_pyth_feed_with` conf of $0.01 is 20% of a 0.05
/// ETH/BTC quote price — past the 5% bound — so composite tests pass
/// an explicit conf here instead.)
fn set_pyth_feed_full(
    svm: &mut LiteSVM,
    feed: &Pubkey,
    feed_id: [u8; 32],
    price: i64,
    publish_time: i64,
    exponent: i32,
    conf: u64,
) {
    let update = PriceUpdateV2 {
        write_authority: Pubkey::default(),
        verification_level: VerificationLevel::Full,
        price_message: PriceFeedMessage {
            feed_id,
            price,
            conf,
            exponent,
            publish_time,
            prev_publish_time: publish_time - 1,
            ema_price: price,
            ema_conf: conf,
        },
        posted_slot: 1,
    };
    // Anchor 1.2's AnchorSerialize IS borsh::BorshSerialize, which has no
    // try_to_vec method: serialize the body with borsh::to_vec and prepend
    // the account discriminator (verified live on devnet: 22f123639d7ef4cd).
    let mut data = vec![0x22, 0xf1, 0x23, 0x63, 0x9d, 0x7e, 0xf4, 0xcd];
    data.extend_from_slice(&borsh::to_vec(&update).unwrap());
    // The real receiver account is 134 bytes: borsh writes 133 (the
    // VerificationLevel enum serializes Full as a single 0x01 byte, while
    // the SDK's LEN counts 2 for it), and the receiver allocates LEN=134,
    // leaving a trailing zero byte at offset 133 (verified live on devnet
    // 2026-11-26: feed 7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE).
    data.push(0);
    assert_eq!(data.len(), 134, "PriceUpdateV2 account is 134 bytes");
    assert_eq!(
        &data[0..8],
        &[0x22, 0xf1, 0x23, 0x63, 0x9d, 0x7e, 0xf4, 0xcd],
        "PriceUpdateV2 discriminator"
    );
    let account = Account {
        lamports: 1_000_000,
        data,
        owner: audit_market::constants::PYTH_RECEIVER_PROGRAM_ID,
        executable: false,
        rent_epoch: 0,
    };
    svm.set_account(*feed, account).unwrap();
}

/// Overwrite a feed account with a system-owned empty account — a
/// "dead" feed that can never resolve (simulates a deprecated feed
/// that stops updating, or a typo'd address that holds no data).
fn set_dead_feed(svm: &mut LiteSVM, feed: &Pubkey) {
    let account = Account {
        lamports: 1_000_000,
        data: vec![],
        owner: system_program::ID,
        executable: false,
        rent_epoch: 0,
    };
    svm.set_account(*feed, account).unwrap();
}

/// The custom Anchor error code of a failed transaction, if it failed
/// with a program error (e.g. 6026 = FeedNotAllowlisted). LiteSVM
/// surfaces it as InstructionError::Custom(code); matching on the
/// debug text keeps this independent of litesvm's error type paths.
fn err_code(res: &litesvm::types::TransactionResult) -> Option<String> {
    let dbg = format!("{:?}", res.as_ref().err()?);
    // Debug form: InstructionError(0, Custom(6026)) — pull the number.
    let start = dbg.find("Custom(")? + "Custom(".len();
    let end = dbg[start..].find(')')? + start;
    Some(dbg[start..end].to_string())
}

/// Fresh SVM + funded keypairs, no market yet.
fn fresh_svm() -> (LiteSVM, Rc<Keypair>, Rc<Keypair>, Rc<Keypair>) {
    let mut svm = new_svm();
    let creator = Rc::new(Keypair::new());
    let buyer_a = Rc::new(Keypair::new());
    let buyer_b = Rc::new(Keypair::new());
    svm.airdrop(&creator.pubkey(), 10_000_000_000).unwrap();
    svm.airdrop(&buyer_a.pubkey(), 10_000_000_000).unwrap();
    svm.airdrop(&buyer_b.pubkey(), 10_000_000_000).unwrap();
    (svm, creator, buyer_a, buyer_b)
}

/// Create a market with an explicit feed account + feed pubkey, on a
/// bare SVM (no Fixture). Returns the raw result so bad-feed attempts
/// can assert the exact error code.
fn create_market_with(
    svm: &mut LiteSVM,
    creator: &Keypair,
    market_id: u64,
    pyth_feed: Pubkey,
    feed_account: Pubkey,
    end_offset: i64,
) -> litesvm::types::TransactionResult {
    let market = market_pda(&creator.pubkey(), market_id);
    let log = log_pda(&market);
    let ix = Instruction::new_with_bytes(
        program_id(),
        &audit_market::instruction::CreateMarket {
            market_id,
            question: "Will SOL close above $70 on Dec 31?".to_string(),
            end_timestamp: T0 + end_offset,
            pyth_feed,
            threshold_price: THRESHOLD_70,
            fee_bps: 100,
        }
        .data(),
        audit_market::accounts::CreateMarket {
            creator: creator.pubkey(),
            market,
            audit_log: log,
            position: position_pda(&market, &creator.pubkey()),
            feed_account,
            system_program: system_program::ID,
        }
        .to_account_metas(None),
    );
    send_ix(svm, creator, ix)
}

fn get_market(svm: &LiteSVM, market: &Pubkey) -> audit_market::state::Market {
    let account = svm.get_account(market).unwrap();
    let mut data: &[u8] = &account.data;
    audit_market::state::Market::try_deserialize(&mut data).unwrap()
}

fn get_position(svm: &LiteSVM, position: &Pubkey) -> audit_market::state::Position {
    let account = svm.get_account(position).unwrap();
    let mut data: &[u8] = &account.data;
    audit_market::state::Position::try_deserialize(&mut data).unwrap()
}

fn get_log(svm: &LiteSVM, log: &Pubkey) -> audit_market::state::AuditLog {
    let account = svm.get_account(log).unwrap();
    let mut data: &[u8] = &account.data;
    audit_market::state::AuditLog::try_deserialize(&mut data).unwrap()
}

fn get_composite_feed(
    svm: &LiteSVM,
    market: &Pubkey,
) -> audit_market::state::CompositeFeed {
    let account = svm.get_account(&composite_feed_pda(market)).unwrap();
    let mut data: &[u8] = &account.data;
    audit_market::state::CompositeFeed::try_deserialize(&mut data).unwrap()
}

struct Fixture {
    svm: LiteSVM,
    // Rc<Keypair>: solana-keypair 3.x Keypair is not Clone, so the tests
    // clone the Rc (cheap) to hold a signer while mutably borrowing the SVM.
    creator: Rc<Keypair>,
    buyer_a: Rc<Keypair>,
    buyer_b: Rc<Keypair>,
    market: Pubkey,
    log: Pubkey,
    feed: Pubkey,
}

fn setup(market_id: u64, fee_bps: u16, threshold: i64, end_offset: i64) -> Fixture {
    let (mut svm, creator, buyer_a, buyer_b) = fresh_svm();

    let feed = audit_market::constants::SOL_USD_FEED_ACCOUNT;
    let market = market_pda(&creator.pubkey(), market_id);
    let log = log_pda(&market);

    // H1: creation validates the feed account, so it must hold a live
    // Pyth PriceUpdateV2 before the create lands.
    set_pyth_feed(&mut svm, &feed, TEST_PRICE, T0);

    let ix = Instruction::new_with_bytes(
        program_id(),
        &audit_market::instruction::CreateMarket {
            market_id,
            question: "Will SOL close above $70 on Dec 31?".to_string(),
            end_timestamp: T0 + end_offset,
            pyth_feed: feed,
            threshold_price: threshold,
            fee_bps,
        }
        .data(),
        audit_market::accounts::CreateMarket {
            creator: creator.pubkey(),
            market,
            audit_log: log,
            position: position_pda(&market, &creator.pubkey()),
            feed_account: feed,
            system_program: system_program::ID,
        }
        .to_account_metas(None),
    );
    let res = send_ix(&mut svm, &creator, ix);
    assert!(res.is_ok(), "create_market failed: {:?}", res.err());

    Fixture {
        svm,
        creator,
        buyer_a,
        buyer_b,
        market,
        log,
        feed,
    }
}

/// Like `setup`, but the market settles on the BTC/USD feed — the
/// base leg of a #7 composite ETH market. BTC price at creation:
/// $60,000 (6_000_000_000_000 raw at exponent -8).
fn setup_btc(market_id: u64, fee_bps: u16, threshold: i64, end_offset: i64) -> Fixture {
    let (mut svm, creator, buyer_a, buyer_b) = fresh_svm();

    let feed = audit_market::constants::BTC_USD_FEED_ACCOUNT;
    let market = market_pda(&creator.pubkey(), market_id);
    let log = log_pda(&market);

    set_pyth_feed_with(&mut svm, &feed, BTC_FEED_ID, 6_000_000_000_000, T0, -8);

    let ix = Instruction::new_with_bytes(
        program_id(),
        &audit_market::instruction::CreateMarket {
            market_id,
            question: "Will ETH close above $3,000 on Dec 31?".to_string(),
            end_timestamp: T0 + end_offset,
            pyth_feed: feed,
            threshold_price: threshold,
            fee_bps,
        }
        .data(),
        audit_market::accounts::CreateMarket {
            creator: creator.pubkey(),
            market,
            audit_log: log,
            position: position_pda(&market, &creator.pubkey()),
            feed_account: feed,
            system_program: system_program::ID,
        }
        .to_account_metas(None),
    );
    let res = send_ix(&mut svm, &creator, ix);
    assert!(res.is_ok(), "create_market (BTC) failed: {:?}", res.err());

    Fixture {
        svm,
        creator,
        buyer_a,
        buyer_b,
        market,
        log,
        feed,
    }
}

/// Appends the previous audit-log page as a read-only remaining
/// account, as the program requires for appends to page N >= 1.
fn append_prev_page(metas: &mut Vec<AccountMeta>, market: &Pubkey, page_index: u16) {
    if page_index > 0 {
        metas.push(AccountMeta::new_readonly(
            log_page_pda(market, page_index - 1),
            false,
        ));
    }
}

fn buy(
    fx: &mut Fixture,
    buyer: &Keypair,
    side: audit_market::state::Side,
    amount: u64,
    market_id: u64,
    page_index: u16,
) -> litesvm::types::TransactionResult {
    let position = position_pda(&fx.market, &buyer.pubkey());
    let mut metas = audit_market::accounts::Buy {
        buyer: buyer.pubkey(),
        market: fx.market,
        position,
        audit_log: log_page_pda(&fx.market, page_index),
        system_program: system_program::ID,
    }
    .to_account_metas(None);
    append_prev_page(&mut metas, &fx.market, page_index);
    let ix = Instruction::new_with_bytes(
        program_id(),
        &audit_market::instruction::Buy {
            market_id,
            side,
            amount,
            page_index,
        }
        .data(),
        metas,
    );
    send_ix(&mut fx.svm, buyer, ix)
}

fn resolve(
    fx: &mut Fixture,
    caller: &Keypair,
    market_id: u64,
    page_index: u16,
) -> litesvm::types::TransactionResult {
    // Legacy path: no composite record exists, so the record PDA is
    // passed GENUINE but empty — the F1 seeds pin means a random key
    // no longer passes Anchor's PDA check. The base feed is passed
    // again as the quote account (ignored on the legacy path).
    resolve_with(
        fx,
        caller,
        market_id,
        page_index,
        &composite_feed_pda(&fx.market),
        fx.feed,
    )
}

/// Resolve with explicit composite accounts. `composite_feed` is the
/// ["composite_feed", market] PDA when a record exists (else any
/// account with no data); `quote_feed_account` is the ETH/BTC feed
/// account for a composite market (else the base feed again).
fn resolve_with(
    fx: &mut Fixture,
    caller: &Keypair,
    market_id: u64,
    page_index: u16,
    composite_feed: &Pubkey,
    quote_feed_account: Pubkey,
) -> litesvm::types::TransactionResult {
    let mut metas = audit_market::accounts::Resolve {
        caller: caller.pubkey(),
        market: fx.market,
        pyth_feed: fx.feed,
        composite_feed: *composite_feed,
        quote_feed_account,
        audit_log: log_page_pda(&fx.market, page_index),
    }
    .to_account_metas(None);
    append_prev_page(&mut metas, &fx.market, page_index);
    let ix = Instruction::new_with_bytes(
        program_id(),
        &audit_market::instruction::Resolve {
            market_id,
            page_index,
        }
        .data(),
        metas,
    );
    send_ix(&mut fx.svm, caller, ix)
}

/// Bind the ETH/BTC quote leg to a market (#7). Returns the raw
/// result so rejection cases can assert the exact error code.
fn init_composite_feed(
    fx: &mut Fixture,
    authority: &Keypair,
    market_id: u64,
    quote_feed: Pubkey,
    quote_feed_account: Pubkey,
) -> litesvm::types::TransactionResult {
    let ix = Instruction::new_with_bytes(
        program_id(),
        &audit_market::instruction::InitCompositeFeed {
            market_id,
            quote_feed,
        }
        .data(),
        audit_market::accounts::InitCompositeFeed {
            authority: authority.pubkey(),
            market: fx.market,
            composite_feed: composite_feed_pda(&fx.market),
            // A3-I7: the base-leg account, for the freshness check.
            base_feed_account: fx.feed,
            quote_feed_account,
            system_program: system_program::ID,
        }
        .to_account_metas(None),
    );
    send_ix(&mut fx.svm, authority, ix)
}

fn claim(
    fx: &mut Fixture,
    claimer: &Keypair,
    market_id: u64,
    page_index: u16,
) -> litesvm::types::TransactionResult {
    let position = position_pda(&fx.market, &claimer.pubkey());
    let mut metas = audit_market::accounts::Claim {
        claimer: claimer.pubkey(),
        market: fx.market,
        position,
        audit_log: log_page_pda(&fx.market, page_index),
    }
    .to_account_metas(None);
    append_prev_page(&mut metas, &fx.market, page_index);
    let ix = Instruction::new_with_bytes(
        program_id(),
        &audit_market::instruction::Claim {
            market_id,
            page_index,
        }
        .data(),
        metas,
    );
    send_ix(&mut fx.svm, claimer, ix)
}

fn claim_with_spill_page(
    fx: &mut Fixture,
    claimer: &Keypair,
    market_id: u64,
    page_index: u16,
    spill_page: u16,
) -> litesvm::types::TransactionResult {
    // M2: the claim's dust entry spills to the next page — pass it as
    // one extra remaining account, after the page-sequence predecessor.
    let position = position_pda(&fx.market, &claimer.pubkey());
    let mut metas = audit_market::accounts::Claim {
        claimer: claimer.pubkey(),
        market: fx.market,
        position,
        audit_log: log_page_pda(&fx.market, page_index),
    }
    .to_account_metas(None);
    append_prev_page(&mut metas, &fx.market, page_index);
    // The spill page is WRITTEN to, so it must be passed writable —
    // a readonly meta fails the transaction with ReadonlyDataModified.
    metas.push(AccountMeta::new(log_page_pda(&fx.market, spill_page), false));
    let ix = Instruction::new_with_bytes(
        program_id(),
        &audit_market::instruction::Claim {
            market_id,
            page_index,
        }
        .data(),
        metas,
    );
    send_ix(&mut fx.svm, claimer, ix)
}

fn collect_fees(
    fx: &mut Fixture,
    authority: &Keypair,
    market_id: u64,
    page_index: u16,
) -> litesvm::types::TransactionResult {
    let mut metas = audit_market::accounts::CollectFees {
        authority: authority.pubkey(),
        market: fx.market,
        authority_record: authority_record_pda(&fx.market),
        audit_log: log_page_pda(&fx.market, page_index),
    }
    .to_account_metas(None);
    append_prev_page(&mut metas, &fx.market, page_index);
    let ix = Instruction::new_with_bytes(
        program_id(),
        &audit_market::instruction::CollectFees {
            market_id,
            page_index,
        }
        .data(),
        metas,
    );
    send_ix(&mut fx.svm, authority, ix)
}

fn sweep_no_winner(
    fx: &mut Fixture,
    authority: &Keypair,
    market_id: u64,
    page_index: u16,
) -> litesvm::types::TransactionResult {
    let mut metas = audit_market::accounts::SweepNoWinner {
        authority: authority.pubkey(),
        market: fx.market,
        authority_record: authority_record_pda(&fx.market),
        audit_log: log_page_pda(&fx.market, page_index),
    }
    .to_account_metas(None);
    append_prev_page(&mut metas, &fx.market, page_index);
    let ix = Instruction::new_with_bytes(
        program_id(),
        &audit_market::instruction::SweepNoWinner {
            market_id,
            page_index,
        }
        .data(),
        metas,
    );
    send_ix(&mut fx.svm, authority, ix)
}

fn refund(
    fx: &mut Fixture,
    buyer: &Keypair,
    market_id: u64,
    page_index: u16,
) -> litesvm::types::TransactionResult {
    let position = position_pda(&fx.market, &buyer.pubkey());
    let mut metas = audit_market::accounts::Refund {
        buyer: buyer.pubkey(),
        market: fx.market,
        position,
        audit_log: log_page_pda(&fx.market, page_index),
    }
    .to_account_metas(None);
    append_prev_page(&mut metas, &fx.market, page_index);
    let ix = Instruction::new_with_bytes(
        program_id(),
        &audit_market::instruction::Refund {
            market_id,
            page_index,
        }
        .data(),
        metas,
    );
    send_ix(&mut fx.svm, buyer, ix)
}

fn refund_with_spill_page(
    fx: &mut Fixture,
    buyer: &Keypair,
    market_id: u64,
    page_index: u16,
    spill_page: u16,
) -> litesvm::types::TransactionResult {
    // L5/M2: the refund's kind-11 rent entry spills to the next page
    // — pass it as one extra remaining account, after the
    // page-sequence predecessor.
    let position = position_pda(&fx.market, &buyer.pubkey());
    let mut metas = audit_market::accounts::Refund {
        buyer: buyer.pubkey(),
        market: fx.market,
        position,
        audit_log: log_page_pda(&fx.market, page_index),
    }
    .to_account_metas(None);
    append_prev_page(&mut metas, &fx.market, page_index);
    // The spill page is WRITTEN to, so it must be passed writable —
    // a readonly meta fails the transaction with ReadonlyDataModified.
    metas.push(AccountMeta::new(log_page_pda(&fx.market, spill_page), false));
    let ix = Instruction::new_with_bytes(
        program_id(),
        &audit_market::instruction::Refund {
            market_id,
            page_index,
        }
        .data(),
        metas,
    );
    send_ix(&mut fx.svm, buyer, ix)
}

fn sweep_stale_claims(
    fx: &mut Fixture,
    authority: &Keypair,
    market_id: u64,
    page_index: u16,
) -> litesvm::types::TransactionResult {
    let mut metas = audit_market::accounts::SweepStaleClaims {
        authority: authority.pubkey(),
        market: fx.market,
        authority_record: authority_record_pda(&fx.market),
        audit_log: log_page_pda(&fx.market, page_index),
    }
    .to_account_metas(None);
    append_prev_page(&mut metas, &fx.market, page_index);
    let ix = Instruction::new_with_bytes(
        program_id(),
        &audit_market::instruction::SweepStaleClaims {
            market_id,
            page_index,
        }
        .data(),
        metas,
    );
    send_ix(&mut fx.svm, authority, ix)
}

fn sync_paid_out(
    fx: &mut Fixture,
    authority: &Keypair,
    market_id: u64,
    page_index: u16,
) -> litesvm::types::TransactionResult {
    let pages: Vec<u16> = (0..=page_index).collect();
    sync_paid_out_pages(fx, authority, market_id, page_index, &pages)
}

/// Sync with an explicit page list (the program requires ALL pages,
/// in order, as remaining accounts).
fn sync_paid_out_pages(
    fx: &mut Fixture,
    authority: &Keypair,
    market_id: u64,
    page_index: u16,
    pages: &[u16],
) -> litesvm::types::TransactionResult {
    let mut metas = audit_market::accounts::SyncPaidOut {
        authority: authority.pubkey(),
        market: fx.market,
        authority_record: authority_record_pda(&fx.market),
        audit_log: log_page_pda(&fx.market, page_index),
    }
    .to_account_metas(None);
    for p in pages {
        metas.push(AccountMeta::new_readonly(
            log_page_pda(&fx.market, *p),
            false,
        ));
    }
    let ix = Instruction::new_with_bytes(
        program_id(),
        &audit_market::instruction::SyncPaidOut {
            market_id,
            page_index,
        }
        .data(),
        metas,
    );
    send_ix(&mut fx.svm, authority, ix)
}

fn create_page(
    fx: &mut Fixture,
    payer: &Keypair,
    market_id: u64,
    page_index: u16,
) -> litesvm::types::TransactionResult {
    let ix = Instruction::new_with_bytes(
        program_id(),
        &audit_market::instruction::CreateAuditLogPage {
            market_id,
            page_index,
        }
        .data(),
        audit_market::accounts::CreateAuditLogPage {
            payer: payer.pubkey(),
            market: fx.market,
            prev_page: log_page_pda(&fx.market, page_index.saturating_sub(1)),
            new_page: log_page_pda(&fx.market, page_index),
            system_program: system_program::ID,
        }
        .to_account_metas(None),
    );
    send_ix(&mut fx.svm, payer, ix)
}

/// Overwrite the market account's total_paid_out in place. Simulates a
/// market swept by the pre-fix binary, which moved the pool without
/// recording it as a payout (devnet: tight market #2, BTC market #3).
fn set_total_paid_out(svm: &mut LiteSVM, market: &Pubkey, value: u64) {
    let mut acc = svm.get_account(market).unwrap();
    let mut m = audit_market::state::Market::try_deserialize(&mut acc.data.as_slice()).unwrap();
    m.total_paid_out = value;
    let mut data = Vec::new();
    m.try_serialize(&mut data).unwrap();
    // The account is allocated at max size (question padded to 128 chars:
    // 288 bytes) while borsh writes only the live string, so the
    // serialization is shorter than the buffer. Write it over the start
    // of the existing data and leave the trailing padding untouched.
    assert!(data.len() <= acc.data.len());
    acc.data[..data.len()].copy_from_slice(&data);
    svm.set_account(*market, acc).unwrap();
}

#[test]
fn test_create_market() {
    let fx = setup(1, 100, THRESHOLD_70, 1_000);
    let m = get_market(&fx.svm, &fx.market);
    assert_eq!(m.authority, fx.creator.pubkey());
    assert_eq!(m.market_id, 1);
    assert_eq!(m.question, "Will SOL close above $70 on Dec 31?");
    assert_eq!(m.end_timestamp, T0 + 1_000);
    assert_eq!(m.pyth_feed, fx.feed);
    assert_eq!(m.threshold_price, THRESHOLD_70);
    assert_eq!(m.fee_bps, 100);
    assert_eq!(m.status, audit_market::state::MarketStatus::Open);
    // Feature C: the creator seeds 10 shares per side at creation.
    // At 1% fee the seed gross is 101,010,101 lamports per side
    // (net 100,000,000 = 10 shares, fee 1,010,101 per side).
    assert_eq!(m.total_yes_shares, 10);
    assert_eq!(m.total_no_shares, 10);
    assert_eq!(m.yes_pool, 100_000_000);
    assert_eq!(m.no_pool, 100_000_000);
    assert_eq!(m.fees_collected, 2_020_202);

    // The creator's seeded position exists from creation.
    let pc = get_position(&fx.svm, &position_pda(&fx.market, &fx.creator.pubkey()));
    assert_eq!(pc.owner, fx.creator.pubkey());
    assert_eq!(pc.yes_shares, 10);
    assert_eq!(pc.no_shares, 10);
    assert!(!pc.claimed);

    let log = get_log(&fx.svm, &fx.log);
    assert_eq!(log.market, fx.market);
    assert_eq!(log.entry_count, 3);
    assert_eq!(log.entries.len(), 3);
    let e = &log.entries[0];
    assert_eq!(e.seq, 0);
    assert_eq!(e.kind, 0); // CreateMarket
    assert_eq!(e.actor, fx.creator.pubkey());
    assert_eq!(e.amount, 0);
    assert_eq!(e.side, 0);
    // The seed is two ordinary Buy entries by the creator (seq 1, 2).
    let kinds: Vec<u8> = log.entries.iter().map(|e| e.kind).collect();
    assert_eq!(kinds, vec![0, 1, 1]);
    assert_eq!(log.entries[1].seq, 1);
    assert_eq!(log.entries[1].actor, fx.creator.pubkey());
    assert_eq!(log.entries[1].amount, 101_010_101);
    assert_eq!(log.entries[1].side, 1); // YES
    assert_eq!(log.entries[1].price, 10_000_000); // share price
    assert_eq!(log.entries[2].seq, 2);
    assert_eq!(log.entries[2].actor, fx.creator.pubkey());
    assert_eq!(log.entries[2].amount, 101_010_101);
    assert_eq!(log.entries[2].side, 2); // NO
}

#[test]
fn test_buy_yes_and_no() {
    let mut fx = setup(2, 0, THRESHOLD_70, 1_000);
    let buyer_a = fx.buyer_a.clone();
    let buyer_b = fx.buyer_b.clone();

    let res = buy(&mut fx, &buyer_a, audit_market::state::Side::Yes, 1_000_000_000, 2, 0);
    assert!(res.is_ok(), "buy YES failed: {:?}", res.err());
    let res = buy(&mut fx, &buyer_b, audit_market::state::Side::No, 1_000_000_000, 2, 0);
    assert!(res.is_ok(), "buy NO failed: {:?}", res.err());

    let m = get_market(&fx.svm, &fx.market);
    // Feature C: 10 seeded shares per side join the buyers' 100.
    assert_eq!(m.total_yes_shares, 110);
    assert_eq!(m.total_no_shares, 110);
    assert_eq!(m.yes_pool, 1_100_000_000);
    assert_eq!(m.no_pool, 1_100_000_000);
    assert_eq!(m.fees_collected, 0);

    let pa = get_position(&fx.svm, &position_pda(&fx.market, &buyer_a.pubkey()));
    assert_eq!(pa.yes_shares, 100);
    assert_eq!(pa.no_shares, 0);
    assert!(!pa.claimed);
    let pb = get_position(&fx.svm, &position_pda(&fx.market, &buyer_b.pubkey()));
    assert_eq!(pb.yes_shares, 0);
    assert_eq!(pb.no_shares, 100);

    let log = get_log(&fx.svm, &fx.log);
    assert_eq!(log.entry_count, 5);
    // Entries 1-2 are the creator's seed buys; 3-4 are the buyers'.
    assert_eq!(log.entries[1].kind, 1); // Buy (seed YES)
    assert_eq!(log.entries[1].actor, fx.creator.pubkey());
    assert_eq!(log.entries[1].amount, 100_000_000);
    assert_eq!(log.entries[1].side, 1); // YES
    assert_eq!(log.entries[2].kind, 1); // Buy (seed NO)
    assert_eq!(log.entries[2].actor, fx.creator.pubkey());
    assert_eq!(log.entries[2].amount, 100_000_000);
    assert_eq!(log.entries[2].side, 2); // NO
    assert_eq!(log.entries[3].kind, 1); // Buy
    assert_eq!(log.entries[3].actor, buyer_a.pubkey());
    assert_eq!(log.entries[3].amount, 1_000_000_000);
    assert_eq!(log.entries[3].side, 1); // YES
    assert_eq!(log.entries[3].price, 10_000_000); // share price
    assert_eq!(log.entries[4].side, 2); // NO
    assert_eq!(log.entries[4].actor, buyer_b.pubkey());
}

#[test]
fn test_buy_after_end_fails() {
    let mut fx = setup(3, 0, THRESHOLD_70, 100);
    let buyer_a = fx.buyer_a.clone();
    set_clock(&mut fx.svm, T0 + 200); // past end
    let res = buy(&mut fx, &buyer_a, audit_market::state::Side::Yes, 1_000_000_000, 3, 0);
    assert!(res.is_err(), "buy after end must fail");
    let m = get_market(&fx.svm, &fx.market);
    // The failed buy adds nothing — only the creation seed is there.
    assert_eq!(m.total_yes_shares, 10);
    assert_eq!(m.yes_pool, 100_000_000);
}

#[test]
fn test_buy_non_multiple_amount_fails() {
    let mut fx = setup(4, 0, THRESHOLD_70, 1_000);
    let buyer_a = fx.buyer_a.clone();
    // 1 SOL + 1 lamport is not a multiple of the 0.01 SOL share price.
    let res = buy(&mut fx, &buyer_a, audit_market::state::Side::Yes, 1_000_000_001, 4, 0);
    assert!(res.is_err(), "non-multiple amount must fail");
}

#[test]
fn test_resolve_yes_and_claim() {
    let mut fx = setup(5, 0, THRESHOLD_70, 1_000);
    let buyer_a = fx.buyer_a.clone();
    let buyer_b = fx.buyer_b.clone();
    let creator = fx.creator.clone();
    buy(&mut fx, &buyer_a, audit_market::state::Side::Yes, 1_000_000_000, 5, 0).unwrap();
    buy(&mut fx, &buyer_b, audit_market::state::Side::No, 1_000_000_000, 5, 0).unwrap();

    // Past end; Pyth price $70.76 >= $70 threshold -> YES wins.
    set_clock(&mut fx.svm, T0 + 2_000);
    set_pyth_feed(&mut fx.svm, &fx.feed, TEST_PRICE, T0 + 2_000);
    let res = resolve(&mut fx, &creator, 5, 0);
    assert!(res.is_ok(), "resolve failed: {:?}", res.err());

    let m = get_market(&fx.svm, &fx.market);
    assert_eq!(m.status, audit_market::state::MarketStatus::ResolvedYes);

    // Winner claims the whole pool (2.2 SOL: 1 + 1 + 0.2 seed).
    // Buyer A holds 100 of 110 YES shares, so A takes 2.0 SOL and
    // the creator's 10 seeded YES shares take the remaining 0.2 SOL.
    let before = fx.svm.get_account(&buyer_a.pubkey()).unwrap().lamports;
    let res = claim(&mut fx, &buyer_a, 5, 0);
    assert!(res.is_ok(), "claim failed: {:?}", res.err());
    let after = fx.svm.get_account(&buyer_a.pubkey()).unwrap().lamports;
    // +2 SOL payout, -5000 lamports tx fee.
    assert_eq!(after - before, 2_000_000_000 - 5_000);

    let m = get_market(&fx.svm, &fx.market);
    assert_eq!(m.total_paid_out, 2_000_000_000);
    assert_eq!(m.claimed_winning_shares, 100);
    assert_eq!(m.yes_pool, 0);
    // The creator's seeded NO shares are still unclaimed: 0.2 SOL
    // sits in the NO pool until the creator claims the winning side.
    assert_eq!(m.no_pool, 200_000_000);
    let pa = get_position(&fx.svm, &position_pda(&fx.market, &buyer_a.pubkey()));
    assert!(pa.claimed);

    // The creator claims the seeded YES shares: the last 0.2 SOL.
    let before = fx.svm.get_account(&creator.pubkey()).unwrap().lamports;
    let res = claim(&mut fx, &creator, 5, 0);
    assert!(res.is_ok(), "creator seed claim failed: {:?}", res.err());
    let after = fx.svm.get_account(&creator.pubkey()).unwrap().lamports;
    assert_eq!(after - before, 200_000_000 - 5_000);
    let m = get_market(&fx.svm, &fx.market);
    assert_eq!(m.total_paid_out, 2_200_000_000);
    assert_eq!(m.claimed_winning_shares, 110);
    assert_eq!(m.yes_pool, 0);
    assert_eq!(m.no_pool, 0);

    // Loser cannot claim; winner cannot claim twice.
    let res = claim(&mut fx, &buyer_b, 5, 0);
    assert!(res.is_err(), "loser claim must fail");
    let res = claim(&mut fx, &buyer_a, 5, 0);
    assert!(res.is_err(), "double claim must fail");

    // Audit log: create, seed YES, seed NO, buy YES, buy NO, resolve,
    // claim A, claim creator.
    let log = get_log(&fx.svm, &fx.log);
    assert_eq!(log.entry_count, 8);
    let kinds: Vec<u8> = log.entries.iter().map(|e| e.kind).collect();
    assert_eq!(kinds, vec![0, 1, 1, 1, 1, 2, 3, 3]);
    assert_eq!(log.entries[5].price, TEST_PRICE);
    assert_eq!(log.entries[5].side, 1);
    assert_eq!(log.entries[6].amount, 2_000_000_000);
    assert_eq!(log.entries[6].side, 1);
    assert_eq!(log.entries[7].amount, 200_000_000);
    assert_eq!(log.entries[7].side, 1);
    assert_eq!(log.entries[7].actor, creator.pubkey());
    for (i, e) in log.entries.iter().enumerate() {
        assert_eq!(e.seq, i as u64);
    }
}

#[test]
fn test_resolve_no_and_claim() {
    let mut fx = setup(6, 0, THRESHOLD_80, 1_000);
    let buyer_a = fx.buyer_a.clone();
    let buyer_b = fx.buyer_b.clone();
    let creator = fx.creator.clone();
    buy(&mut fx, &buyer_a, audit_market::state::Side::Yes, 1_000_000_000, 6, 0).unwrap();
    buy(&mut fx, &buyer_b, audit_market::state::Side::No, 1_000_000_000, 6, 0).unwrap();

    // Pyth price $70.76 < $80 threshold -> NO wins.
    set_clock(&mut fx.svm, T0 + 2_000);
    set_pyth_feed(&mut fx.svm, &fx.feed, TEST_PRICE, T0 + 2_000);
    let res = resolve(&mut fx, &creator, 6, 0);
    assert!(res.is_ok(), "resolve failed: {:?}", res.err());

    let m = get_market(&fx.svm, &fx.market);
    assert_eq!(m.status, audit_market::state::MarketStatus::ResolvedNo);

    let res = claim(&mut fx, &buyer_b, 6, 0);
    assert!(res.is_ok(), "NO claim failed: {:?}", res.err());
    let m = get_market(&fx.svm, &fx.market);
    assert_eq!(m.total_paid_out, 2_000_000_000);

    let res = claim(&mut fx, &buyer_a, 6, 0);
    assert!(res.is_err(), "loser (YES) claim must fail");
}

#[test]
fn test_resolve_before_end_fails() {
    let mut fx = setup(7, 0, THRESHOLD_70, 1_000);
    let creator = fx.creator.clone();
    set_pyth_feed(&mut fx.svm, &fx.feed, TEST_PRICE, T0);
    let res = resolve(&mut fx, &creator, 7, 0);
    assert!(res.is_err(), "resolve before end must fail");
}

#[test]
fn test_resolve_wrong_feed_fails() {
    let mut fx = setup(8, 0, THRESHOLD_70, 1_000);
    let creator = fx.creator.clone();
    set_clock(&mut fx.svm, T0 + 2_000);
    // Kill the market's feed account (dead feed: no Pyth data at all).
    set_dead_feed(&mut fx.svm, &fx.feed);
    let res = resolve(&mut fx, &creator, 8, 0);
    assert!(res.is_err(), "resolve with a dead feed must fail");
}

#[test]
fn test_resolve_stale_price_fails() {
    let mut fx = setup(9, 0, THRESHOLD_70, 1_000);
    let creator = fx.creator.clone();
    set_clock(&mut fx.svm, T0 + 2_000);
    // Price published 4000s before resolve time: older than the 3600s max age.
    set_pyth_feed(&mut fx.svm, &fx.feed, TEST_PRICE, T0 + 2_000 - 4_000);
    let res = resolve(&mut fx, &creator, 9, 0);
    assert!(res.is_err(), "resolve with stale price must fail");
}

#[test]
fn test_fees_and_collect() {
    let mut fx = setup(10, 200, THRESHOLD_70, 1_000); // 2% fee
    let buyer_a = fx.buyer_a.clone();
    let buyer_b = fx.buyer_b.clone();
    let creator = fx.creator.clone();
    buy(&mut fx, &buyer_a, audit_market::state::Side::Yes, 1_000_000_000, 10, 0).unwrap();
    buy(&mut fx, &buyer_b, audit_market::state::Side::No, 1_000_000_000, 10, 0).unwrap();

    // 2% of 1 SOL = 0.02 SOL fee; net 0.98 SOL = 98 shares each side.
    // Feature C adds the 10-share seed per side: at 2% the seed gross
    // is 102,040,816 per side (fee 2,040,816), so the seed contributes
    // 4,081,632 to fees_collected on top of the buys' 40,000,000.
    let m = get_market(&fx.svm, &fx.market);
    assert_eq!(m.total_yes_shares, 108);
    assert_eq!(m.total_no_shares, 108);
    assert_eq!(m.yes_pool, 1_080_000_000);
    assert_eq!(m.no_pool, 1_080_000_000);
    assert_eq!(m.fees_collected, 44_081_632);

    set_clock(&mut fx.svm, T0 + 2_000);
    set_pyth_feed(&mut fx.svm, &fx.feed, TEST_PRICE, T0 + 2_000);
    resolve(&mut fx, &creator, 10, 0).unwrap();

    // Winner claims 1.96 SOL (98 of 108 YES shares of the 2.16 SOL
    // distributable); the seed fee stays in fees_collected.
    claim(&mut fx, &buyer_a, 10, 0).unwrap();
    let m = get_market(&fx.svm, &fx.market);
    assert_eq!(m.total_paid_out, 1_960_000_000);
    assert_eq!(m.fees_collected, 44_081_632);

    // Non-authority cannot collect fees.
    let res = collect_fees(&mut fx, &buyer_a, 10, 0);
    assert!(res.is_err(), "non-authority fee collection must fail");

    // Authority collects the 0.044081632 SOL (buys' fees + seed fees).
    let before = fx.svm.get_account(&creator.pubkey()).unwrap().lamports;
    let res = collect_fees(&mut fx, &creator, 10, 0);
    assert!(res.is_ok(), "collect_fees failed: {:?}", res.err());
    let after = fx.svm.get_account(&creator.pubkey()).unwrap().lamports;
    assert_eq!(after - before, 44_081_632 - 5_000);

    let m = get_market(&fx.svm, &fx.market);
    assert_eq!(m.fees_collected, 0);

    // Audit log ends with the CollectFees entry (kind 4, amount
    // 0.044081632 SOL). Entries: create, seed YES, seed NO, buy YES,
    // buy NO, resolve, claim, collect.
    let log = get_log(&fx.svm, &fx.log);
    assert_eq!(log.entry_count, 8);
    assert_eq!(log.entries[7].kind, 4);
    assert_eq!(log.entries[7].amount, 44_081_632);
    assert_eq!(log.entries[7].actor, creator.pubkey());
}

#[test]
fn test_sweep_no_winner() {
    // Feature C: a winnerless pool can no longer be created through
    // the public flow — every new market is seeded on both sides.
    // The sweep still exists for LEGACY markets (created before C,
    // incl. devnet #2/#3 which locked 0.99 SOL), so this test forges
    // the legacy state directly: 1% fee, buyer A bought YES 1 SOL
    // -> 99 shares, NO won with no NO shares.
    let (mut svm, creator, buyer_a, buyer_b) = fresh_svm();
    let market_id = 11u64;
    let market = forge_market(
        &mut svm,
        &creator.pubkey(),
        market_id,
        T0 + 1_000,
        100, // fee_bps
        2,   // status: ResolvedNo
        99,  // total_yes_shares
        0,   // total_no_shares
        990_000_000, // yes_pool
        0,   // no_pool
        10_000_000, // fees_collected
        0,   // total_paid_out
        0,   // claimed_winning_shares
        2_895_360 + 990_000_000 + 10_000_000, // lamports: rent + pools + fees
    );
    let log = forge_log_page(
        &mut svm,
        &market,
        0,
        &[
            (0, 0, creator.pubkey(), 0, 0),
            (1, 1, buyer_a.pubkey(), 1_000_000_000, 1),
            (2, 2, creator.pubkey(), 0, 2),
        ],
    );
    forge_position(&mut svm, &market, &buyer_a.pubkey(), 99, 0, false);

    let mut fx = Fixture {
        svm,
        creator,
        buyer_a,
        buyer_b,
        market,
        log,
        feed: audit_market::constants::SOL_USD_FEED_ACCOUNT,
    };
    let creator = fx.creator.clone();
    set_clock(&mut fx.svm, T0 + 2_000);

    let m = get_market(&fx.svm, &fx.market);
    assert_eq!(m.status, audit_market::state::MarketStatus::ResolvedNo);
    assert_eq!(m.yes_pool, 990_000_000);
    assert_eq!(m.no_pool, 0);
    assert_eq!(m.total_no_shares, 0);

    // Authority sweeps the whole pool.
    let before = fx.svm.get_account(&creator.pubkey()).unwrap().lamports;
    let res = sweep_no_winner(&mut fx, &creator, 11, 0);
    assert!(res.is_ok(), "sweep failed: {:?}", res.err());
    let after = fx.svm.get_account(&creator.pubkey()).unwrap().lamports;
    assert_eq!(after - before, 990_000_000 - 5_000);

    let m = get_market(&fx.svm, &fx.market);
    assert_eq!(m.yes_pool, 0);
    assert_eq!(m.no_pool, 0);
    // The 1% buy fee (0.01 SOL) stays in fees_collected, collectable
    // separately via collect_fees.
    assert_eq!(m.fees_collected, 10_000_000);
    // The sweep counts as a payout: total_paid_out must include it, or
    // the app's audit-log replay identity fails on swept markets.
    assert_eq!(m.total_paid_out, 990_000_000);

    // Reconcile identity (same check the app runs): gross buys = pools +
    // fees held + payouts made + fees withdrawn; log payouts == on-chain.
    let log = get_log(&fx.svm, &fx.log);
    let gross_buys: u64 = log
        .entries
        .iter()
        .filter(|e| e.kind == 1)
        .map(|e| e.amount)
        .sum();
    let log_paid: u64 = log
        .entries
        .iter()
        .filter(|e| e.kind == 3 || e.kind == 5)
        .map(|e| e.amount)
        .sum();
    let fees_withdrawn: u64 = log
        .entries
        .iter()
        .filter(|e| e.kind == 4)
        .map(|e| e.amount)
        .sum();
    let m = get_market(&fx.svm, &fx.market);
    assert_eq!(
        gross_buys,
        m.yes_pool + m.no_pool + m.fees_collected + m.total_paid_out + fees_withdrawn
    );
    assert_eq!(log_paid, m.total_paid_out);

    // Collect the fee afterwards: the identity must still hold.
    collect_fees(&mut fx, &creator, 11, 0).unwrap();
    let log = get_log(&fx.svm, &fx.log);
    let fees_withdrawn: u64 = log
        .entries
        .iter()
        .filter(|e| e.kind == 4)
        .map(|e| e.amount)
        .sum();
    let m = get_market(&fx.svm, &fx.market);
    assert_eq!(m.fees_collected, 0);
    assert_eq!(
        gross_buys,
        m.yes_pool + m.no_pool + m.fees_collected + m.total_paid_out + fees_withdrawn
    );

    // Audit log: create, buy, resolve, sweep (kind 5, amount 0.99 SOL),
    // collect_fees (kind 4, amount 0.01 SOL).
    let log = get_log(&fx.svm, &fx.log);
    assert_eq!(log.entry_count, 5);
    let kinds: Vec<u8> = log.entries.iter().map(|e| e.kind).collect();
    assert_eq!(kinds, vec![0, 1, 2, 5, 4]);
    let e = &log.entries[3];
    assert_eq!(e.amount, 990_000_000);
    assert_eq!(e.side, 2); // NO won
    assert_eq!(e.actor, creator.pubkey());
    assert_eq!(e.seq, 3);

    // Double sweep fails: pools already zero.
    let res = sweep_no_winner(&mut fx, &creator, 11, 0);
    assert!(res.is_err(), "double sweep must fail");
}

#[test]
fn test_sweep_no_winner_failures() {
    // (a) Sweep with winners must fail; (b) sweep before resolve must fail.
    let mut fx = setup(12, 0, THRESHOLD_70, 1_000);
    let buyer_a = fx.buyer_a.clone();
    let buyer_b = fx.buyer_b.clone();
    let creator = fx.creator.clone();
    buy(&mut fx, &buyer_a, audit_market::state::Side::Yes, 1_000_000_000, 12, 0).unwrap();
    buy(&mut fx, &buyer_b, audit_market::state::Side::No, 1_000_000_000, 12, 0).unwrap();

    // (b) market still open.
    let res = sweep_no_winner(&mut fx, &creator, 12, 0);
    assert!(res.is_err(), "sweep before resolve must fail");

    // Pyth $70.76 >= $70 threshold -> YES wins; 100 YES shares exist.
    set_clock(&mut fx.svm, T0 + 2_000);
    set_pyth_feed(&mut fx.svm, &fx.feed, TEST_PRICE, T0 + 2_000);
    resolve(&mut fx, &creator, 12, 0).unwrap();

    // (a) winners exist, pool belongs to them.
    let res = sweep_no_winner(&mut fx, &creator, 12, 0);
    assert!(res.is_err(), "sweep with winners must fail");
    let m = get_market(&fx.svm, &fx.market);
    // Feature C: the creator's 10-share seed per side joins the
    // buyers' 100 shares each, so the pools hold 1.1 SOL a side.
    assert_eq!(m.yes_pool, 1_100_000_000);
    assert_eq!(m.no_pool, 1_100_000_000);

    // (c) Non-authority sweep must fail on a genuine no-winner market.
    // Feature C: such a market cannot be created through the public
    // flow any more, so forge the legacy state (fee 0, buyer A bought
    // YES 1 SOL -> 100 shares, NO won with no NO shares).
    let (mut svm2, creator2, buyer_a2, buyer_b2) = fresh_svm();
    let market2 = forge_market(
        &mut svm2,
        &creator2.pubkey(),
        13,
        T0 + 1_000,
        0, // fee_bps
        2, // status: ResolvedNo
        100, // total_yes_shares
        0,   // total_no_shares
        1_000_000_000, // yes_pool
        0,   // no_pool
        0,   // fees_collected
        0,   // total_paid_out
        0,   // claimed_winning_shares
        2_895_360 + 1_000_000_000, // lamports: rent + pools
    );
    let log2 = forge_log_page(
        &mut svm2,
        &market2,
        0,
        &[
            (0, 0, creator2.pubkey(), 0, 0),
            (1, 1, buyer_a2.pubkey(), 1_000_000_000, 1),
            (2, 2, creator2.pubkey(), 0, 2),
        ],
    );
    forge_position(&mut svm2, &market2, &buyer_a2.pubkey(), 100, 0, false);
    let mut fx2 = Fixture {
        svm: svm2,
        creator: creator2,
        buyer_a: buyer_a2,
        buyer_b: buyer_b2,
        market: market2,
        log: log2,
        feed: audit_market::constants::SOL_USD_FEED_ACCOUNT,
    };
    let buyer_a2 = fx2.buyer_a.clone();
    let creator2 = fx2.creator.clone();
    set_clock(&mut fx2.svm, T0 + 2_000);
    let res = sweep_no_winner(&mut fx2, &buyer_a2, 13, 0);
    assert!(res.is_err(), "non-authority sweep must fail");
    // The authority sweep succeeds on the same market.
    let res = sweep_no_winner(&mut fx2, &creator2, 13, 0);
    assert!(res.is_ok(), "authority sweep failed: {:?}", res.err());
    let m = get_market(&fx2.svm, &fx2.market);
    assert_eq!(m.yes_pool, 0);
    assert_eq!(m.no_pool, 0);
}

#[test]
fn test_sync_paid_out() {
    // Reproduce the legacy state: buyer A buys YES 1 SOL, NO wins with
    // no NO shares, authority sweeps the 0.99 SOL pool — then pretend the
    // sweep came from the pre-fix binary by zeroing total_paid_out in
    // place (devnet markets #2 and #3 are in exactly this state).
    // Feature C: such a market cannot be created through the public
    // flow any more (the seed always leaves winners), so forge the
    // legacy state directly instead of building it with live calls.
    let (mut svm, creator, buyer_a, buyer_b) = fresh_svm();
    let market_id = 14u64;
    let market = forge_market(
        &mut svm,
        &creator.pubkey(),
        market_id,
        T0 + 1_000,
        100, // fee_bps
        2,   // status: ResolvedNo
        99,  // total_yes_shares
        0,   // total_no_shares
        0,   // yes_pool (swept)
        0,   // no_pool
        10_000_000, // fees_collected
        0,   // total_paid_out (zeroed: the pre-fix sweep never recorded it)
        0,   // claimed_winning_shares
        2_895_360 + 10_000_000, // lamports: rent + fees
    );
    let log = forge_log_page(
        &mut svm,
        &market,
        0,
        &[
            (0, 0, creator.pubkey(), 0, 0),
            (1, 1, buyer_a.pubkey(), 1_000_000_000, 1),
            (2, 2, creator.pubkey(), 0, 2),
            (3, 5, creator.pubkey(), 990_000_000, 2),
        ],
    );
    forge_position(&mut svm, &market, &buyer_a.pubkey(), 99, 0, false);

    let mut fx = Fixture {
        svm,
        creator,
        buyer_a,
        buyer_b,
        market,
        log,
        feed: audit_market::constants::SOL_USD_FEED_ACCOUNT,
    };
    let buyer_a = fx.buyer_a.clone();
    let creator = fx.creator.clone();
    set_clock(&mut fx.svm, T0 + 2_000);

    // Sanity: the legacy state fails the reconcile identity.
    let m = get_market(&fx.svm, &fx.market);
    assert_eq!(m.total_paid_out, 0);
    assert_eq!(m.yes_pool, 0);
    assert_eq!(m.no_pool, 0);

    // Non-authority sync must fail.
    let res = sync_paid_out(&mut fx, &buyer_a, 14, 0);
    assert!(res.is_err(), "non-authority sync must fail");

    // Authority sync recomputes total_paid_out from the log (sweep 0.99).
    let res = sync_paid_out(&mut fx, &creator, 14, 0);
    assert!(res.is_ok(), "sync failed: {:?}", res.err());
    let m = get_market(&fx.svm, &fx.market);
    assert_eq!(m.total_paid_out, 990_000_000);

    // Log gains a SyncPaidOut entry (kind 6, amount = corrected total).
    let log = get_log(&fx.svm, &fx.log);
    assert_eq!(log.entry_count, 5);
    let kinds: Vec<u8> = log.entries.iter().map(|e| e.kind).collect();
    assert_eq!(kinds, vec![0, 1, 2, 5, 6]);
    let e = &log.entries[4];
    assert_eq!(e.amount, 990_000_000);
    assert_eq!(e.actor, creator.pubkey());
    assert_eq!(e.seq, 4);

    // Reconcile identity now holds.
    let gross_buys: u64 = log
        .entries
        .iter()
        .filter(|e| e.kind == 1)
        .map(|e| e.amount)
        .sum();
    let log_paid: u64 = log
        .entries
        .iter()
        .filter(|e| e.kind == 3 || e.kind == 5)
        .map(|e| e.amount)
        .sum();
    let fees_withdrawn: u64 = log
        .entries
        .iter()
        .filter(|e| e.kind == 4)
        .map(|e| e.amount)
        .sum();
    let m = get_market(&fx.svm, &fx.market);
    assert_eq!(
        gross_buys,
        m.yes_pool + m.no_pool + m.fees_collected + m.total_paid_out + fees_withdrawn
    );
    assert_eq!(log_paid, m.total_paid_out);

    // Second sync is a no-op error (no duplicate entries).
    let res = sync_paid_out(&mut fx, &creator, 14, 0);
    assert!(res.is_err(), "second sync must fail");
    let log = get_log(&fx.svm, &fx.log);
    assert_eq!(log.entry_count, 5);
}

#[test]
fn test_sync_paid_out_claims() {
    // A market with a normal claim already reconciles: sync must refuse
    // (total_paid_out already equals the log-derived payout total).
    let mut fx = setup(15, 100, THRESHOLD_70, 1_000);
    let buyer_a = fx.buyer_a.clone();
    let buyer_b = fx.buyer_b.clone();
    let creator = fx.creator.clone();
    buy(&mut fx, &buyer_a, audit_market::state::Side::Yes, 1_000_000_000, 15, 0).unwrap();
    buy(&mut fx, &buyer_b, audit_market::state::Side::No, 1_000_000_000, 15, 0).unwrap();
    set_clock(&mut fx.svm, T0 + 2_000);
    set_pyth_feed(&mut fx.svm, &fx.feed, TEST_PRICE, T0 + 2_000);
    resolve(&mut fx, &creator, 15, 0).unwrap(); // YES wins at $70.76 >= $70
    claim(&mut fx, &buyer_a, 15, 0).unwrap();
    let m = get_market(&fx.svm, &fx.market);
    // Winner takes the whole distributable: both pools net of fees
    // (0.99 + 0.99 SOL), not the 2 SOL gross.
    assert_eq!(m.total_paid_out, 1_980_000_000);
    let res = sync_paid_out(&mut fx, &creator, 15, 0);
    assert!(res.is_err(), "sync on a reconciled market must fail");
}

#[test]
fn test_paged_log_beyond_128() {
    // C1 proof: a market with more than 128 total actions must keep
    // working. 1 create + 2 creator-seed buys + 125 buys fill page 0
    // exactly; buys continue on page 1, then resolve + claims land on
    // page 1. Under the old single-log binary the resolve would fail
    // with AuditLogFull (6017) and the pool would lock forever.
    let mut fx = setup(21, 0, THRESHOLD_70, 1_000);
    let buyer_a = fx.buyer_a.clone();
    let creator = fx.creator.clone();

    for _ in 0..125 {
        let res = buy(
            &mut fx,
            &buyer_a,
            audit_market::state::Side::Yes,
            10_000_000,
            21,
            0,
        );
        assert!(res.is_ok(), "page-0 buy failed: {:?}", res.err());
    }
    let log0 = get_log(&fx.svm, &fx.log);
    assert_eq!(log0.entry_count, 128);

    // Pin the borsh layout the program's sync path parses by hand:
    // discriminator 8 | market 32 | entry_count u64 LE @40 | bump @48
    // | vec len u32 LE @49 | entries @53, 66 bytes each.
    let raw = fx.svm.get_account(&fx.log).unwrap().data;
    assert_eq!(raw.len(), 8_501);
    assert_eq!(
        u64::from_le_bytes(raw[40..48].try_into().unwrap()),
        128
    );
    assert_eq!(
        u32::from_le_bytes(raw[49..53].try_into().unwrap()),
        128
    );
    // Entry 0: create (kind 0); entry 1: first creator-seed buy
    // (kind 1, 0.1 SOL = 10 shares at fee 0).
    assert_eq!(raw[53 + 8], 0);
    assert_eq!(raw[53 + 66 + 8], 1);
    assert_eq!(
        u64::from_le_bytes(raw[53 + 66 + 41..53 + 66 + 49].try_into().unwrap()),
        100_000_000
    );

    // The 126th buy on page 0 must fail: the page is full.
    let res = buy(
        &mut fx,
        &buyer_a,
        audit_market::state::Side::Yes,
        10_000_000,
        21,
        0,
    );
    assert!(res.is_err(), "buy on a full page must fail");

    // Create page 1 (payer = creator), then keep buying there.
    let res = create_page(&mut fx, &creator, 21, 1);
    assert!(res.is_ok(), "create page 1 failed: {:?}", res.err());
    for _ in 0..5 {
        let res = buy(
            &mut fx,
            &buyer_a,
            audit_market::state::Side::Yes,
            10_000_000,
            21,
            1,
        );
        assert!(res.is_ok(), "page-1 buy failed: {:?}", res.err());
    }

    // Resolve YES (price $70.76 >= $70) and claim — both on page 1.
    // The creator's 10 seeded YES shares must claim too, or the
    // pools never empty; the final claim leaves 1 lamport of dust.
    set_clock(&mut fx.svm, T0 + 2_000);
    set_pyth_feed(&mut fx.svm, &fx.feed, TEST_PRICE, T0 + 2_000);
    let res = resolve(&mut fx, &creator, 21, 1);
    assert!(res.is_ok(), "resolve on page 1 failed: {:?}", res.err());
    let res = claim(&mut fx, &buyer_a, 21, 1);
    assert!(res.is_ok(), "claim on page 1 failed: {:?}", res.err());
    let res = claim(&mut fx, &creator, 21, 1);
    assert!(res.is_ok(), "creator seed claim on page 1 failed: {:?}", res.err());

    // Pages hold 128 + 9 entries; sequence numbers gapless 0..136.
    let log0 = get_log(&fx.svm, &fx.log);
    let log1 = get_log(&fx.svm, &log_page_pda(&fx.market, 1));
    assert_eq!(log0.entry_count, 128);
    assert_eq!(log1.entry_count, 9);
    assert_eq!(log1.market, fx.market);
    let mut seqs: Vec<u64> = log0
        .entries
        .iter()
        .chain(log1.entries.iter())
        .map(|e| e.seq)
        .collect();
    seqs.sort_unstable();
    assert_eq!(seqs, (0..137).collect::<Vec<u64>>());
    let kinds: Vec<u8> = log1.entries.iter().map(|e| e.kind).collect();
    assert_eq!(kinds, vec![1, 1, 1, 1, 1, 2, 3, 3, 9]);

    // Reconcile identity across pages (same check the app runs).
    let all: Vec<&audit_market::state::AuditEntry> =
        log0.entries.iter().chain(log1.entries.iter()).collect();
    let gross_buys: u64 = all
        .iter()
        .filter(|e| e.kind == 1)
        .map(|e| e.amount)
        .sum();
    // Gross buys: 130 x 0.01 SOL buys + 2 x 0.1 SOL seed buys.
    assert_eq!(gross_buys, 1_500_000_000);
    let log_paid: u64 = all
        .iter()
        .filter(|e| e.kind == 3 || e.kind == 5)
        .map(|e| e.amount)
        .sum();
    let fees_withdrawn: u64 = all
        .iter()
        .filter(|e| e.kind == 4)
        .map(|e| e.amount)
        .sum();
    let m = get_market(&fx.svm, &fx.market);
    // Buyer A claims 130/140 of the 1.5 SOL pool, the creator claims
    // 10/140; 1 lamport of dust goes to fees.
    assert_eq!(m.total_paid_out, 1_499_999_999);
    assert_eq!(m.fees_collected, 1);
    assert_eq!(log_paid, m.total_paid_out);
    assert_eq!(
        gross_buys,
        m.yes_pool + m.no_pool + m.fees_collected + m.total_paid_out + fees_withdrawn
    );
    assert_eq!(m.yes_pool, 0);
    assert_eq!(m.no_pool, 0);
}

#[test]
fn test_create_audit_log_page_guards() {
    let mut fx = setup(22, 0, THRESHOLD_70, 1_000);
    let creator = fx.creator.clone();
    let buyer_a = fx.buyer_a.clone();

    // Page 1 cannot be created while page 0 is not full.
    let res = create_page(&mut fx, &creator, 22, 1);
    assert!(res.is_err(), "page 1 with a non-full page 0 must fail");
    // Page 0 cannot be "created" through this instruction.
    let res = create_page(&mut fx, &creator, 22, 0);
    assert!(res.is_err(), "page 0 via create_audit_log_page must fail");

    // Fill page 0 (create + 2 seed + 125 buys), then page 1 creation
    // succeeds; page 2 still fails.
    for _ in 0..125 {
        buy(
            &mut fx,
            &buyer_a,
            audit_market::state::Side::Yes,
            10_000_000,
            22,
            0,
        )
        .unwrap();
    }
    let res = create_page(&mut fx, &creator, 22, 1);
    assert!(
        res.is_ok(),
        "create page 1 on a full page 0 failed: {:?}",
        res.err()
    );
    let res = create_page(&mut fx, &creator, 22, 2);
    assert!(res.is_err(), "page 2 with a non-full page 1 must fail");
    // Creating page 1 twice fails (account already exists).
    let res = create_page(&mut fx, &creator, 22, 1);
    assert!(res.is_err(), "duplicate page 1 creation must fail");
}

#[test]
fn test_append_to_wrong_page_fails() {
    let mut fx = setup(23, 0, THRESHOLD_70, 1_000);
    let buyer_a = fx.buyer_a.clone();
    let creator = fx.creator.clone();

    // Buy on page 1 while page 0 is not full: the previous-page
    // check fails (page 0 is not full yet).
    let res = buy(
        &mut fx,
        &buyer_a,
        audit_market::state::Side::Yes,
        10_000_000,
        23,
        1,
    );
    assert!(res.is_err(), "buy on page 1 with a non-full page 0 must fail");

    // Fill page 0 (create + 2 seed + 125 buys) and create page 1,
    // then buy with page_index 0 but the page-1 account passed as
    // audit_log: the PDA check fails.
    for _ in 0..125 {
        buy(
            &mut fx,
            &buyer_a,
            audit_market::state::Side::Yes,
            10_000_000,
            23,
            0,
        )
        .unwrap();
    }
    create_page(&mut fx, &creator, 23, 1).unwrap();
    let position = position_pda(&fx.market, &buyer_a.pubkey());
    let ix = Instruction::new_with_bytes(
        program_id(),
        &audit_market::instruction::Buy {
            market_id: 23,
            side: audit_market::state::Side::Yes,
            amount: 10_000_000,
            page_index: 0,
        }
        .data(),
        audit_market::accounts::Buy {
            buyer: buyer_a.pubkey(),
            market: fx.market,
            position,
            audit_log: log_page_pda(&fx.market, 1),
            system_program: system_program::ID,
        }
        .to_account_metas(None),
    );
    let res = send_ix(&mut fx.svm, &buyer_a, ix);
    assert!(res.is_err(), "buy with the wrong page account must fail");

    // A normal buy on page 1 still works.
    let res = buy(
        &mut fx,
        &buyer_a,
        audit_market::state::Side::Yes,
        10_000_000,
        23,
        1,
    );
    assert!(res.is_ok(), "page-1 buy failed: {:?}", res.err());
}

#[test]
fn test_sync_paid_out_across_pages() {
    // Paged version of test_sync_paid_out: the payout lands on page
    // 1, and sync must sum Claim entries across BOTH pages. (A
    // winnerless sweep can no longer be built through the public
    // flow — every new market is seeded on both sides — so the
    // cross-page payout here is a claim, not a sweep; the sync logic
    // under test is identical.)
    // Fee 0 bps so 1-share buys (0.01 SOL) land exactly on the share
    // price; with a 1% fee the net would not be a share multiple.
    let mut fx = setup(24, 0, THRESHOLD_70, 1_000);
    let buyer_a = fx.buyer_a.clone();
    let creator = fx.creator.clone();
    buy(
        &mut fx,
        &buyer_a,
        audit_market::state::Side::Yes,
        1_000_000_000,
        24,
        0,
    )
    .unwrap();
    // Fill the rest of page 0 with 1-share buys (124 more of 0.01 SOL):
    // create + 2 seed + 1 big buy + 124 small = 128 entries.
    for _ in 0..124 {
        buy(
            &mut fx,
            &buyer_a,
            audit_market::state::Side::Yes,
            10_000_000,
            24,
            0,
        )
        .unwrap();
    }
    let log0 = get_log(&fx.svm, &fx.log);
    assert_eq!(log0.entry_count, 128);
    create_page(&mut fx, &creator, 24, 1).unwrap();

    set_clock(&mut fx.svm, T0 + 2_000);
    set_pyth_feed(&mut fx.svm, &fx.feed, TEST_PRICE, T0 + 2_000);
    resolve(&mut fx, &creator, 24, 1).unwrap(); // YES wins at $70.76
    // Buyer A holds 224 of 234 YES shares; the claim pays 224/234
    // of the 2.44 SOL distributable (seed included).
    claim(&mut fx, &buyer_a, 24, 1).unwrap();

    // Simulate the pre-fix binary: zero total_paid_out in place.
    set_total_paid_out(&mut fx.svm, &fx.market, 0);

    // Sync with an incomplete page list (page 0 only, while page 1
    // exists and holds the claim) must fail: the last page passed is
    // full, so the list may be missing entries.
    let res = sync_paid_out_pages(&mut fx, &creator, 24, 0, &[0]);
    assert!(res.is_err(), "sync with missing pages must fail");

    // Sync with both pages succeeds; the kind-6 entry lands on page 1.
    let res = sync_paid_out(&mut fx, &creator, 24, 1);
    assert!(res.is_ok(), "paged sync failed: {:?}", res.err());
    let m = get_market(&fx.svm, &fx.market);
    assert_eq!(m.total_paid_out, 2_335_726_495);
    let log1 = get_log(&fx.svm, &log_page_pda(&fx.market, 1));
    let kinds: Vec<u8> = log1.entries.iter().map(|e| e.kind).collect();
    assert_eq!(kinds, vec![2, 3, 6]);
    assert_eq!(log1.entries[2].amount, 2_335_726_495);
    assert_eq!(log1.entries[2].seq, 130);
}

/* ------------------------------------------------------------------ */
/* H1 + H2 + M3 lifecycle package (2026-11-27)                        */
/* ------------------------------------------------------------------ */

/// Hand-encode a Position account at its PDA with the given share
/// counts (bypasses buy, so a zero-share position can exist for the
/// NothingToRefund test). Layout: discriminator 8 | owner 32 |
/// market 32 | yes_shares u64 | no_shares u64 | claimed bool | bump.
fn set_position_raw(
    svm: &mut LiteSVM,
    market: &Pubkey,
    owner: &Pubkey,
    yes_shares: u64,
    no_shares: u64,
) {
    let (pos, bump) = Pubkey::find_program_address(
        &[b"position", market.as_ref(), owner.as_ref()],
        &program_id(),
    );
    let mut data = Vec::new();
    data.extend_from_slice(&audit_market::state::Position::DISCRIMINATOR);
    data.extend_from_slice(owner.as_ref());
    data.extend_from_slice(market.as_ref());
    data.extend_from_slice(&yes_shares.to_le_bytes());
    data.extend_from_slice(&no_shares.to_le_bytes());
    data.push(0u8); // claimed = false
    data.push(bump);
    assert_eq!(data.len(), 90, "Position account is 90 bytes");
    svm.set_account(
        pos,
        Account {
            lamports: 1_517_280,
            data,
            owner: program_id(),
            executable: false,
            rent_epoch: 0,
        },
    )
    .unwrap();
}

/// Hand-build a Market account at its PDA with explicit field values
/// (bypasses create_market, so pre-fix / legacy states can be forged
/// exactly). Layout: discriminator 8 | authority 32 | market_id u64 |
/// question (u32 len + bytes) | end i64 | pyth_feed 32 | threshold
/// i64 | status u8 | fee_bps u16 | total_yes u64 | total_no u64 |
/// yes_pool u64 | no_pool u64 | fees u64 | total_paid_out u64 |
/// claimed_winning u64 | bump u8 — 195 bytes for the 35-char
/// question, padded to the allocated 288.
#[allow(clippy::too_many_arguments)]
fn forge_market(
    svm: &mut LiteSVM,
    authority: &Pubkey,
    market_id: u64,
    end_timestamp: i64,
    fee_bps: u16,
    status: u8,
    total_yes: u64,
    total_no: u64,
    yes_pool: u64,
    no_pool: u64,
    fees: u64,
    total_paid_out: u64,
    claimed_winning: u64,
    lamports: u64,
) -> Pubkey {
    let (market, bump) = Pubkey::find_program_address(
        &[b"market", authority.as_ref(), &market_id.to_le_bytes()],
        &program_id(),
    );
    let feed = audit_market::constants::SOL_USD_FEED_ACCOUNT;
    let question = "Will SOL close above $70 on Dec 31?";
    let mut data = Vec::new();
    data.extend_from_slice(&audit_market::state::Market::DISCRIMINATOR);
    data.extend_from_slice(authority.as_ref());
    data.extend_from_slice(&market_id.to_le_bytes());
    data.extend_from_slice(&(question.len() as u32).to_le_bytes());
    data.extend_from_slice(question.as_bytes());
    data.extend_from_slice(&end_timestamp.to_le_bytes());
    data.extend_from_slice(feed.as_ref());
    data.extend_from_slice(&THRESHOLD_70.to_le_bytes());
    data.push(status);
    data.extend_from_slice(&fee_bps.to_le_bytes());
    data.extend_from_slice(&total_yes.to_le_bytes());
    data.extend_from_slice(&total_no.to_le_bytes());
    data.extend_from_slice(&yes_pool.to_le_bytes());
    data.extend_from_slice(&no_pool.to_le_bytes());
    data.extend_from_slice(&fees.to_le_bytes());
    data.extend_from_slice(&total_paid_out.to_le_bytes());
    data.extend_from_slice(&claimed_winning.to_le_bytes());
    data.push(bump);
    assert_eq!(data.len(), 195, "hand-built Market body is 195 bytes");
    data.resize(288, 0);
    svm.set_account(
        market,
        Account {
            lamports,
            data,
            owner: program_id(),
            executable: false,
            rent_epoch: 0,
        },
    )
    .unwrap();
    market
}

/// Hand-build an audit-log page account with the given entries.
/// `entries` are (seq, kind, actor, amount, side) tuples.
fn forge_log_page(
    svm: &mut LiteSVM,
    market: &Pubkey,
    page_index: u16,
    entries: &[(u64, u8, Pubkey, u64, u8)],
) -> Pubkey {
    let log = log_page_pda(market, page_index);
    let bump = if page_index == 0 {
        Pubkey::find_program_address(&[b"audit_log", market.as_ref()], &program_id()).1
    } else {
        Pubkey::find_program_address(
            &[b"audit_log_page", market.as_ref(), &page_index.to_le_bytes()],
            &program_id(),
        )
        .1
    };
    let mut log_data = Vec::new();
    log_data.extend_from_slice(&audit_market::state::AuditLog::DISCRIMINATOR);
    log_data.extend_from_slice(market.as_ref());
    log_data.extend_from_slice(&(entries.len() as u64).to_le_bytes());
    log_data.push(bump);
    log_data.extend_from_slice(&(entries.len() as u32).to_le_bytes());
    for (seq, kind, actor, amount, side) in entries {
        log_data.extend_from_slice(&encode_log_entry(*seq, *kind, *actor, *amount, *side));
    }
    assert_eq!(log_data.len(), 53 + 66 * entries.len());
    log_data.resize(8_501, 0);
    svm.set_account(
        log,
        Account {
            lamports: 1_000_000,
            data: log_data,
            owner: program_id(),
            executable: false,
            rent_epoch: 0,
        },
    )
    .unwrap();
    log
}

/// Hand-encode a Position account at its PDA with an explicit claimed
/// flag. Same 90-byte layout as `set_position_raw`.
fn forge_position(
    svm: &mut LiteSVM,
    market: &Pubkey,
    owner: &Pubkey,
    yes_shares: u64,
    no_shares: u64,
    claimed: bool,
) {
    let (pos, bump) = Pubkey::find_program_address(
        &[b"position", market.as_ref(), owner.as_ref()],
        &program_id(),
    );
    let mut data = Vec::new();
    data.extend_from_slice(&audit_market::state::Position::DISCRIMINATOR);
    data.extend_from_slice(owner.as_ref());
    data.extend_from_slice(market.as_ref());
    data.extend_from_slice(&yes_shares.to_le_bytes());
    data.extend_from_slice(&no_shares.to_le_bytes());
    data.push(if claimed { 1u8 } else { 0u8 });
    data.push(bump);
    assert_eq!(data.len(), 90, "Position account is 90 bytes");
    svm.set_account(
        pos,
        Account {
            lamports: 1_517_280,
            data,
            owner: program_id(),
            executable: false,
            rent_epoch: 0,
        },
    )
    .unwrap();
}

/// Hand-build an AuthorityRecord account at its PDA with explicit
/// field values (bypasses accept_authority, so mismatched records
/// can be forged). Layout: discriminator 8 | market 32 | authority
/// 32 | bump 1 — 73 bytes.
fn forge_authority_record(
    svm: &mut LiteSVM,
    market: &Pubkey,
    record_market: &Pubkey,
    authority: &Pubkey,
    bump: u8,
) {
    let record = authority_record_pda(market);
    let mut data = Vec::new();
    data.extend_from_slice(&audit_market::state::AuthorityRecord::DISCRIMINATOR);
    data.extend_from_slice(record_market.as_ref());
    data.extend_from_slice(authority.as_ref());
    data.push(bump);
    assert_eq!(data.len(), 73, "AuthorityRecord account is 73 bytes");
    svm.set_account(
        record,
        Account {
            lamports: 1_000_000,
            data,
            owner: program_id(),
            executable: false,
            rent_epoch: 0,
        },
    )
    .unwrap();
}

#[test]
fn test_create_market_rejects_unknown_feed() {    // Typo'd address: no account exists there at all.
    let (mut svm, creator, _a, _b) = fresh_svm();
    let typo = Pubkey::new_unique();
    let res = create_market_with(&mut svm, &creator, 31, typo, typo, 1_000);
    assert!(res.is_err(), "create with a typo'd feed must fail");
    assert_eq!(err_code(&res).as_deref(), Some("6018"), "want PythBadFeed, got {:?}", res.err());
}

#[test]
fn test_create_market_rejects_wrong_asset_feed() {
    // A genuine receiver-owned PriceUpdateV2 — but for ETH, which is
    // not on the allowlist.
    let (mut svm, creator, _a, _b) = fresh_svm();
    let eth_feed = Pubkey::new_unique();
    set_pyth_feed_with(&mut svm, &eth_feed, ETH_FEED_ID, TEST_PRICE, T0, -8);
    let res = create_market_with(&mut svm, &creator, 32, eth_feed, eth_feed, 1_000);
    assert!(res.is_err(), "create with a wrong-asset feed must fail");
    assert_eq!(err_code(&res).as_deref(), Some("6026"), "want FeedNotAllowlisted, got {:?}", res.err());
}

#[test]
fn test_create_market_rejects_wrong_exponent_feed() {
    // SOL feed id, but exponent -6 instead of the allowlisted -8:
    // the threshold would be priced on the wrong scale.
    let (mut svm, creator, _a, _b) = fresh_svm();
    let feed = Pubkey::new_unique();
    set_pyth_feed_with(&mut svm, &feed, SOL_FEED_ID, TEST_PRICE, T0, -6);
    let res = create_market_with(&mut svm, &creator, 33, feed, feed, 1_000);
    assert!(res.is_err(), "create with a wrong-exponent feed must fail");
    assert_eq!(err_code(&res).as_deref(), Some("6027"), "want FeedExponentMismatch, got {:?}", res.err());
}

#[test]
fn test_create_market_rejects_dead_feed() {
    // A system-owned empty account at the feed address.
    let (mut svm, creator, _a, _b) = fresh_svm();
    let dead = Pubkey::new_unique();
    set_dead_feed(&mut svm, &dead);
    let res = create_market_with(&mut svm, &creator, 34, dead, dead, 1_000);
    assert!(res.is_err(), "create with a dead feed must fail");
    assert_eq!(err_code(&res).as_deref(), Some("6018"), "want PythBadFeed, got {:?}", res.err());
}

#[test]
fn test_create_market_end_too_far() {
    let (mut svm, creator, _a, _b) = fresh_svm();
    let feed = audit_market::constants::SOL_USD_FEED_ACCOUNT;
    set_pyth_feed(&mut svm, &feed, TEST_PRICE, T0);
    // End more than one year out is rejected.
    let res = create_market_with(&mut svm, &creator, 35, feed, feed, 31_536_001);
    assert!(res.is_err(), "end > now + 1 year must fail");
    assert_eq!(err_code(&res).as_deref(), Some("6028"), "want EndTooFar, got {:?}", res.err());
    // End exactly one year out is accepted (boundary).
    let res = create_market_with(&mut svm, &creator, 36, feed, feed, 31_536_000);
    assert!(res.is_ok(), "end == now + 1 year must succeed: {:?}", res.err());
}

#[test]
fn test_create_market_accepts_btc_feed() {
    // BTC/USD (shard 1) is on the allowlist with exponent -8.
    let (mut svm, creator, _a, _b) = fresh_svm();
    let feed = audit_market::constants::BTC_USD_FEED_ACCOUNT;
    set_pyth_feed_with(&mut svm, &feed, BTC_FEED_ID, 6_141_862_261_378, T0, -8);
    let res = create_market_with(&mut svm, &creator, 37, feed, feed, 1_000);
    assert!(res.is_ok(), "create with the BTC feed must succeed: {:?}", res.err());
    let m = get_market(&svm, &market_pda(&creator.pubkey(), 37));
    assert_eq!(m.pyth_feed, feed);
}

#[test]
fn test_resolve_settle_window() {
    // (a) A fresh price published 25h after end cannot settle:
    // the resolver waited past the 24h settle window.
    let mut fx = setup(41, 0, THRESHOLD_70, 1_000);
    let creator = fx.creator.clone();
    set_clock(&mut fx.svm, T0 + 1_000 + 90_000);
    set_pyth_feed(&mut fx.svm, &fx.feed, TEST_PRICE, T0 + 1_000 + 90_000);
    let res = resolve(&mut fx, &creator, 41, 0);
    assert!(res.is_err(), "resolve 25h after end must fail");
    assert_eq!(err_code(&res).as_deref(), Some("6029"), "want SettleWindowMissed, got {:?}", res.err());
    let m = get_market(&fx.svm, &fx.market);
    assert_eq!(m.status, audit_market::state::MarketStatus::Open);

    // (b) The same market resolved at end + 23h, with a price
    // published at end + 23h, settles fine (inside the window).
    let mut fx = setup(42, 0, THRESHOLD_70, 1_000);
    let creator = fx.creator.clone();
    set_clock(&mut fx.svm, T0 + 1_000 + 82_800);
    set_pyth_feed(&mut fx.svm, &fx.feed, TEST_PRICE, T0 + 1_000 + 82_800);
    let res = resolve(&mut fx, &creator, 42, 0);
    assert!(res.is_ok(), "resolve at end + 23h must succeed: {:?}", res.err());
    let m = get_market(&fx.svm, &fx.market);
    assert_eq!(m.status, audit_market::state::MarketStatus::ResolvedYes);

    // (c) Early edge: resolve exactly at end, with a price published
    // 3599s before end (still fresh within 1h), settles fine.
    let mut fx = setup(43, 0, THRESHOLD_70, 1_000);
    let creator = fx.creator.clone();
    set_clock(&mut fx.svm, T0 + 1_000);
    set_pyth_feed(&mut fx.svm, &fx.feed, TEST_PRICE, T0 + 1_000 - 3_599);
    let res = resolve(&mut fx, &creator, 43, 0);
    assert!(res.is_ok(), "resolve at end with a 3599s-old price must succeed: {:?}", res.err());
}

#[test]
fn test_refund_dead_feed_market() {
    // H1 proof: a market whose feed dies after creation used to lock
    // buyer funds forever. Now the buyer gets the net back after the
    // 7-day grace, and the position closes so it cannot refund twice.
    let mut fx = setup(51, 100, THRESHOLD_70, 1_000);
    let buyer_a = fx.buyer_a.clone();
    let buyer_b = fx.buyer_b.clone();
    buy(&mut fx, &buyer_a, audit_market::state::Side::Yes, 1_000_000_000, 51, 0).unwrap();

    // The feed dies: resolve must now fail.
    set_dead_feed(&mut fx.svm, &fx.feed);
    set_clock(&mut fx.svm, T0 + 2_000);
    let creator = fx.creator.clone();
    let res = resolve(&mut fx, &creator, 51, 0);
    assert!(res.is_err(), "resolve with a dead feed must fail");

    // A non-holder cannot refund someone else's position.
    set_clock(&mut fx.svm, T0 + 1_000 + 604_800);
    let res = refund(&mut fx, &buyer_b, 51, 0);
    assert!(res.is_err(), "refund by a non-holder must fail");

    // The buyer refunds: 0.99 SOL net back + position rent, minus the
    // 5000-lamport tx fee. The 0.01 SOL buy fee stays with the market.
    let pos_pda = position_pda(&fx.market, &buyer_a.pubkey());
    let pos_rent = fx.svm.get_account(&pos_pda).unwrap().lamports;
    let before = fx.svm.get_account(&buyer_a.pubkey()).unwrap().lamports;
    let res = refund(&mut fx, &buyer_a, 51, 0);
    assert!(res.is_ok(), "refund failed: {:?}", res.err());
    let after = fx.svm.get_account(&buyer_a.pubkey()).unwrap().lamports;
    assert_eq!(after - before, 990_000_000 + pos_rent - 5_000);
    assert!(fx.svm.get_account(&pos_pda).is_none(), "position must be closed");

    let m = get_market(&fx.svm, &fx.market);
    // The creator's seeded shares stay: only the buyer's position
    // refunds. Seed pools of 0.1 SOL per side remain in the market.
    assert_eq!(m.yes_pool, 100_000_000);
    assert_eq!(m.no_pool, 100_000_000);
    assert_eq!(m.total_yes_shares, 10);
    assert_eq!(m.fees_collected, 12_020_202, "the 1% buy fee + seed fees stay for the authority");
    assert_eq!(m.total_paid_out, 990_000_000);
    assert_eq!(m.status, audit_market::state::MarketStatus::Open);

    // Reconcile identity holds with the refund counted as a payout.
    // L5: the returned position rent is its own kind-11 entry — the
    // kind-7 amount is the net refund only, the rent is not a payout.
    let log = get_log(&fx.svm, &fx.log);
    let kinds: Vec<u8> = log.entries.iter().map(|e| e.kind).collect();
    assert_eq!(kinds, vec![0, 1, 1, 1, 7, 11]);
    assert_eq!(log.entries[4].amount, 990_000_000);
    assert_eq!(log.entries[4].seq, 4);
    assert_eq!(log.entries[5].amount, pos_rent, "kind 11 is the returned rent");
    assert_eq!(log.entries[5].actor, buyer_a.pubkey());
    assert_eq!(log.entries[5].seq, 5);
    let log_paid: u64 = log
        .entries
        .iter()
        .filter(|e| e.kind == 3 || e.kind == 5 || e.kind == 7 || e.kind == 8)
        .map(|e| e.amount)
        .sum();
    assert_eq!(log_paid, m.total_paid_out);
    assert_eq!(
        1_202_020_202,
        m.yes_pool + m.no_pool + m.fees_collected + m.total_paid_out
    );

    // The fee is still collectable by the authority afterwards.
    let res = collect_fees(&mut fx, &creator, 51, 0);
    assert!(res.is_ok(), "collect_fees after refund failed: {:?}", res.err());
    let m = get_market(&fx.svm, &fx.market);
    assert_eq!(m.fees_collected, 0);

    // A second refund fails: the position is closed.
    let res = refund(&mut fx, &buyer_a, 51, 0);
    assert!(res.is_err(), "double refund must fail");
}

#[test]
fn test_refund_guards() {
    // (a) Too early: before end + 7 days.
    let mut fx = setup(52, 100, THRESHOLD_70, 1_000);
    let buyer_a = fx.buyer_a.clone();
    buy(&mut fx, &buyer_a, audit_market::state::Side::Yes, 1_000_000_000, 52, 0).unwrap();
    set_clock(&mut fx.svm, T0 + 1_000 + 604_800 - 1);
    let res = refund(&mut fx, &buyer_a, 52, 0);
    assert!(res.is_err(), "refund before the grace must fail");
    assert_eq!(err_code(&res).as_deref(), Some("6030"), "want RefundTooEarly, got {:?}", res.err());

    // (b) Resolved markets cannot refund — winners claim instead.
    let mut fx = setup(53, 100, THRESHOLD_70, 1_000);
    let buyer_a = fx.buyer_a.clone();
    let creator = fx.creator.clone();
    buy(&mut fx, &buyer_a, audit_market::state::Side::Yes, 1_000_000_000, 53, 0).unwrap();
    set_clock(&mut fx.svm, T0 + 2_000);
    set_pyth_feed(&mut fx.svm, &fx.feed, TEST_PRICE, T0 + 2_000);
    resolve(&mut fx, &creator, 53, 0).unwrap();
    set_clock(&mut fx.svm, T0 + 1_000 + 604_800);
    let res = refund(&mut fx, &buyer_a, 53, 0);
    assert!(res.is_err(), "refund of a resolved market must fail");
    assert_eq!(err_code(&res).as_deref(), Some("6005"), "want MarketNotOpen, got {:?}", res.err());

    // (c) A position holding zero shares has nothing to refund.
    let mut fx = setup(54, 100, THRESHOLD_70, 1_000);
    let buyer_a = fx.buyer_a.clone();
    set_position_raw(&mut fx.svm, &fx.market, &buyer_a.pubkey(), 0, 0);
    set_clock(&mut fx.svm, T0 + 1_000 + 604_800);
    let res = refund(&mut fx, &buyer_a, 54, 0);
    assert!(res.is_err(), "refund of an empty position must fail");
    assert_eq!(err_code(&res).as_deref(), Some("6031"), "want NothingToRefund, got {:?}", res.err());
}

#[test]
fn test_stale_claim_sweep() {
    // M3 proof: A and B both hold YES; A claims, B never does. B's
    // 0.99 SOL would strand forever — after the claim deadline the
    // authority sweeps exactly the unclaimed remainder.
    let mut fx = setup(61, 100, THRESHOLD_70, 1_000);
    let buyer_a = fx.buyer_a.clone();
    let buyer_b = fx.buyer_b.clone();
    let creator = fx.creator.clone();
    buy(&mut fx, &buyer_a, audit_market::state::Side::Yes, 1_000_000_000, 61, 0).unwrap();
    buy(&mut fx, &buyer_b, audit_market::state::Side::Yes, 1_000_000_000, 61, 0).unwrap();
    set_clock(&mut fx.svm, T0 + 2_000);
    set_pyth_feed(&mut fx.svm, &fx.feed, TEST_PRICE, T0 + 2_000);
    resolve(&mut fx, &creator, 61, 0).unwrap(); // YES wins at $70.76
    // A takes 99/208 of the 2.18 SOL distributable (seed included).
    claim(&mut fx, &buyer_a, 61, 0).unwrap();
    let m = get_market(&fx.svm, &fx.market);
    assert_eq!(m.total_paid_out, 1_037_596_153);
    // M1: a non-final claim decrements the pools by the payout, so
    // they now show exactly what is left (1,142,403,847) — not the
    // full 2.18 SOL. The stale sweep takes the raw pool sum.
    assert_eq!(m.yes_pool + m.no_pool, 1_142_403_847);

    // Too early: one second before the claim deadline.
    set_clock(&mut fx.svm, T0 + 1_000 + 2_678_400 - 1);
    let res = sweep_stale_claims(&mut fx, &creator, 61, 0);
    assert!(res.is_err(), "stale sweep before the deadline must fail");
    assert_eq!(err_code(&res).as_deref(), Some("6033"), "want StaleSweepTooEarly, got {:?}", res.err());

    // At the deadline B's claim fails: the window has closed.
    set_clock(&mut fx.svm, T0 + 1_000 + 2_678_400);
    let res = claim(&mut fx, &buyer_b, 61, 0);
    assert!(res.is_err(), "claim after the deadline must fail");
    assert_eq!(err_code(&res).as_deref(), Some("6032"), "want ClaimDeadlinePassed, got {:?}", res.err());

    // Non-authority sweep fails.
    let res = sweep_stale_claims(&mut fx, &buyer_b, 61, 0);
    assert!(res.is_err(), "non-authority stale sweep must fail");

    // Authority sweeps the remainder: B's 1,037,596,153 + the
    // creator's unclaimed 104,807,692 seed share + 2 lamports dust.
    let before = fx.svm.get_account(&creator.pubkey()).unwrap().lamports;
    let res = sweep_stale_claims(&mut fx, &creator, 61, 0);
    assert!(res.is_ok(), "stale sweep failed: {:?}", res.err());
    let after = fx.svm.get_account(&creator.pubkey()).unwrap().lamports;
    assert_eq!(after - before, 1_142_403_847 - 5_000);
    let m = get_market(&fx.svm, &fx.market);
    assert_eq!(m.yes_pool, 0);
    assert_eq!(m.no_pool, 0);
    assert_eq!(m.total_paid_out, 2_180_000_000);
    assert_eq!(m.fees_collected, 22_020_202, "fees stay separate from the sweep");

    let log = get_log(&fx.svm, &fx.log);
    let kinds: Vec<u8> = log.entries.iter().map(|e| e.kind).collect();
    assert_eq!(kinds, vec![0, 1, 1, 1, 1, 2, 3, 8]);
    assert_eq!(log.entries[7].amount, 1_142_403_847);
    assert_eq!(log.entries[7].side, 1); // YES won
    assert_eq!(log.entries[7].seq, 7);
    let log_paid: u64 = log
        .entries
        .iter()
        .filter(|e| e.kind == 3 || e.kind == 5 || e.kind == 7 || e.kind == 8)
        .map(|e| e.amount)
        .sum();
    assert_eq!(log_paid, m.total_paid_out);

    // Second sweep fails: pools already empty.
    let res = sweep_stale_claims(&mut fx, &creator, 61, 0);
    assert!(res.is_err(), "double stale sweep must fail");
    assert_eq!(err_code(&res).as_deref(), Some("6015"), "want NothingToSweep, got {:?}", res.err());

    // A fully-claimed market has nothing to sweep either.
    let mut fx = setup(62, 0, THRESHOLD_70, 1_000);
    let buyer_a = fx.buyer_a.clone();
    let creator = fx.creator.clone();
    buy(&mut fx, &buyer_a, audit_market::state::Side::Yes, 1_000_000_000, 62, 0).unwrap();
    set_clock(&mut fx.svm, T0 + 2_000);
    set_pyth_feed(&mut fx.svm, &fx.feed, TEST_PRICE, T0 + 2_000);
    resolve(&mut fx, &creator, 62, 0).unwrap();
    claim(&mut fx, &buyer_a, 62, 0).unwrap();
    // The creator's seeded YES shares must claim too, or the pools
    // still hold their value and the sweep would succeed.
    claim(&mut fx, &creator, 62, 0).unwrap();
    set_clock(&mut fx.svm, T0 + 1_000 + 2_678_400);
    let res = sweep_stale_claims(&mut fx, &creator, 62, 0);
    assert!(res.is_err(), "stale sweep of a fully-claimed market must fail");
}

#[test]
fn test_legacy_market_backward_compat() {
    // Backward-compatibility proof (REQUIRED): the 12 live devnet
    // markets were created with the current Market layout, and the
    // struct is UNCHANGED — no fields added. Prove the NEW binary
    // still deserializes and operates on a market account built by
    // hand in the legacy byte layout (field-by-field borsh, padded to
    // the allocated 288 bytes), with a hand-built legacy audit log.
    // If any part of the design had changed the layout, this buy
    // would fail deserialization.
    let (mut svm, creator, buyer_a, buyer_b) = fresh_svm();
    let market_id = 99u64;
    let (market, bump) = Pubkey::find_program_address(
        &[b"market", creator.pubkey().as_ref(), &market_id.to_le_bytes()],
        &program_id(),
    );
    let log = log_pda(&market);
    let feed = audit_market::constants::SOL_USD_FEED_ACCOUNT;

    let question = "Will SOL close above $70 on Dec 31?";
    let mut data = Vec::new();
    data.extend_from_slice(&audit_market::state::Market::DISCRIMINATOR);
    data.extend_from_slice(creator.pubkey().as_ref());
    data.extend_from_slice(&market_id.to_le_bytes());
    data.extend_from_slice(&(question.len() as u32).to_le_bytes());
    data.extend_from_slice(question.as_bytes());
    data.extend_from_slice(&(T0 + 1_000i64).to_le_bytes());
    data.extend_from_slice(feed.as_ref());
    data.extend_from_slice(&THRESHOLD_70.to_le_bytes());
    data.push(0u8); // MarketStatus::Open
    data.extend_from_slice(&0u16.to_le_bytes()); // fee_bps = 0
    for _ in 0..7 {
        data.extend_from_slice(&0u64.to_le_bytes());
    } // total_yes, total_no, yes_pool, no_pool, fees, paid_out, claimed
    data.push(bump);
    assert_eq!(data.len(), 195, "hand-built Market body is 195 bytes");
    data.resize(288, 0); // allocated at 8 + Market::INIT_SPACE
    svm.set_account(
        market,
        Account {
            lamports: 2_895_360,
            data,
            owner: program_id(),
            executable: false,
            rent_epoch: 0,
        },
    )
    .unwrap();

    // Legacy audit log, page 0, zero entries.
    let (log_pda_key, log_bump) = Pubkey::find_program_address(
        &[b"audit_log", market.as_ref()],
        &program_id(),
    );
    assert_eq!(log_pda_key, log);
    let mut log_data = Vec::new();
    log_data.extend_from_slice(&audit_market::state::AuditLog::DISCRIMINATOR);
    log_data.extend_from_slice(market.as_ref());
    log_data.extend_from_slice(&0u64.to_le_bytes()); // entry_count
    log_data.push(log_bump);
    log_data.extend_from_slice(&0u32.to_le_bytes()); // vec len
    assert_eq!(log_data.len(), 53, "hand-built AuditLog header is 53 bytes");
    log_data.resize(8_501, 0);
    svm.set_account(
        log,
        Account {
            lamports: 1_000_000,
            data: log_data,
            owner: program_id(),
            executable: false,
            rent_epoch: 0,
        },
    )
    .unwrap();

    // The new binary reads the legacy market and executes a buy on it.
    let mut fx = Fixture {
        svm,
        creator,
        buyer_a,
        buyer_b,
        market,
        log,
        feed,
    };
    let buyer = fx.buyer_a.clone();
    let m = get_market(&fx.svm, &fx.market);
    assert_eq!(m.question, question);
    assert_eq!(m.end_timestamp, T0 + 1_000);
    assert_eq!(m.status, audit_market::state::MarketStatus::Open);
    let res = buy(&mut fx, &buyer, audit_market::state::Side::Yes, 1_000_000_000, 99, 0);
    assert!(res.is_ok(), "buy on a legacy-layout market failed: {:?}", res.err());
    let m = get_market(&fx.svm, &fx.market);
    assert_eq!(m.total_yes_shares, 100);
    assert_eq!(m.yes_pool, 1_000_000_000);
    let log = get_log(&fx.svm, &fx.log);
    assert_eq!(log.entry_count, 1);
    assert_eq!(log.entries[0].kind, 1); // Buy appended at seq 0
    assert_eq!(log.entries[0].seq, 0);
}

#[test]
fn test_claim_decrements_pools_mid_settlement() {
    // M1 proof: two YES winners (A, B) + one NO buyer, 1% fee.
    // The creator's 10/10 seed shares enlarge both sides:
    // distributable 3.17 SOL; each 99-share winner's share is
    // 1,508,798,076, the creator's 10 seeded YES shares are worth
    // 152,403,846, and the final claim leaves 2 lamports of dust.
    // After A claims, the pools must show exactly what is left
    // (1,661,201,924) — not the full 3.17 SOL — and the replay
    // identity (gross = pools + fees held + payouts + fees
    // withdrawn) must hold mid-settlement, then again after the
    // creator's final claim.
    let mut fx = setup(71, 100, THRESHOLD_70, 1_000);
    let buyer_a = fx.buyer_a.clone();
    let buyer_b = fx.buyer_b.clone();
    let creator = fx.creator.clone();
    buy(&mut fx, &buyer_a, audit_market::state::Side::Yes, 1_000_000_000, 71, 0).unwrap();
    buy(&mut fx, &buyer_b, audit_market::state::Side::Yes, 1_000_000_000, 71, 0).unwrap();
    buy(&mut fx, &creator, audit_market::state::Side::No, 1_000_000_000, 71, 0).unwrap();
    set_clock(&mut fx.svm, T0 + 2_000);
    set_pyth_feed(&mut fx.svm, &fx.feed, TEST_PRICE, T0 + 2_000);
    resolve(&mut fx, &creator, 71, 0).unwrap(); // YES wins at $70.76

    // A claims first: 99/208 of the 3.17 SOL distributable.
    let before = fx.svm.get_account(&buyer_a.pubkey()).unwrap().lamports;
    claim(&mut fx, &buyer_a, 71, 0).unwrap();
    let after = fx.svm.get_account(&buyer_a.pubkey()).unwrap().lamports;
    assert_eq!(after - before, 1_508_798_076 - 5_000);

    // Mid-settlement: pools decremented by A's payout, identity holds.
    let m = get_market(&fx.svm, &fx.market);
    assert_eq!(m.total_paid_out, 1_508_798_076);
    assert_eq!(m.yes_pool + m.no_pool, 1_661_201_924, "pools must show only what is left");
    assert_eq!(m.fees_collected, 32_020_202);
    assert_eq!(
        3_202_020_202,
        m.yes_pool + m.no_pool + m.fees_collected + m.total_paid_out,
        "replay identity must hold mid-settlement"
    );
    let log = get_log(&fx.svm, &fx.log);
    let log_paid: u64 = log.entries.iter().filter(|e| e.kind == 3).map(|e| e.amount).sum();
    assert_eq!(log_paid, m.total_paid_out);

    // B claims the same 1,508,798,076 — the distributable is
    // recomputed as pools + payouts already made, so B is not
    // short-changed by A's earlier claim.
    let before = fx.svm.get_account(&buyer_b.pubkey()).unwrap().lamports;
    claim(&mut fx, &buyer_b, 71, 0).unwrap();
    let after = fx.svm.get_account(&buyer_b.pubkey()).unwrap().lamports;
    assert_eq!(after - before, 1_508_798_076 - 5_000);
    // The creator's 10 seeded YES shares claim last: 152,403,846,
    // leaving 2 lamports of dust in fees.
    let before = fx.svm.get_account(&creator.pubkey()).unwrap().lamports;
    claim(&mut fx, &creator, 71, 0).unwrap();
    let after = fx.svm.get_account(&creator.pubkey()).unwrap().lamports;
    assert_eq!(after - before, 152_403_846 - 5_000);
    let m = get_market(&fx.svm, &fx.market);
    assert_eq!(m.total_paid_out, 3_169_999_998);
    assert_eq!(m.yes_pool, 0);
    assert_eq!(m.no_pool, 0);
    assert_eq!(m.fees_collected, 32_020_204, "2-lamport dust joins the fees");
    let log = get_log(&fx.svm, &fx.log);
    let kinds: Vec<u8> = log.entries.iter().map(|e| e.kind).collect();
    assert_eq!(kinds, vec![0, 1, 1, 1, 1, 1, 2, 3, 3, 3, 9]);
    assert_eq!(
        3_202_020_202,
        m.yes_pool + m.no_pool + m.fees_collected + m.total_paid_out,
        "replay identity must hold after the final claim"
    );
}

#[test]
fn test_final_claim_dust_logged() {
    // M2 proof, mirroring the audit's numbers: fee 0 (so the pool
    // math is exact), 3 YES winners + 1 NO buyer, 0.01 SOL each.
    // The creator's 10/10 seed shares enlarge the pool:
    // distributable 240,000,000; each winner's floor share is
    // 18,461,538, the creator's 10 seeded YES shares are worth
    // 184,615,384, so the final claim leaves exactly 2 lamports of
    // dust. It must be booked to fees AND logged as a kind-9 entry —
    // before this fix the app fee check failed on the correct market.
    let mut fx = setup(72, 0, THRESHOLD_70, 1_000);
    let buyer_a = fx.buyer_a.clone();
    let buyer_b = fx.buyer_b.clone();
    let buyer_c = Rc::new(Keypair::new());
    fx.svm.airdrop(&buyer_c.pubkey(), 10_000_000_000).unwrap();
    let creator = fx.creator.clone();
    buy(&mut fx, &buyer_a, audit_market::state::Side::Yes, 10_000_000, 72, 0).unwrap();
    buy(&mut fx, &buyer_b, audit_market::state::Side::Yes, 10_000_000, 72, 0).unwrap();
    buy(&mut fx, &buyer_c, audit_market::state::Side::Yes, 10_000_000, 72, 0).unwrap();
    buy(&mut fx, &creator, audit_market::state::Side::No, 10_000_000, 72, 0).unwrap();
    set_clock(&mut fx.svm, T0 + 2_000);
    set_pyth_feed(&mut fx.svm, &fx.feed, TEST_PRICE, T0 + 2_000);
    resolve(&mut fx, &creator, 72, 0).unwrap(); // YES wins at $70.76

    for buyer in [&buyer_a, &buyer_b, &buyer_c] {
        let before = fx.svm.get_account(&buyer.pubkey()).unwrap().lamports;
        claim(&mut fx, buyer, 72, 0).unwrap();
        let after = fx.svm.get_account(&buyer.pubkey()).unwrap().lamports;
        assert_eq!(after - before, 18_461_538 - 5_000);
    }
    // The creator's seeded YES shares claim last.
    let before = fx.svm.get_account(&creator.pubkey()).unwrap().lamports;
    claim(&mut fx, &creator, 72, 0).unwrap();
    let after = fx.svm.get_account(&creator.pubkey()).unwrap().lamports;
    assert_eq!(after - before, 184_615_384 - 5_000);

    let m = get_market(&fx.svm, &fx.market);
    assert_eq!(m.total_paid_out, 239_999_998);
    assert_eq!(m.fees_collected, 2, "the 2-lamport dust goes to fees");
    assert_eq!(m.yes_pool, 0);
    assert_eq!(m.no_pool, 0);
    let log = get_log(&fx.svm, &fx.log);
    let kinds: Vec<u8> = log.entries.iter().map(|e| e.kind).collect();
    assert_eq!(kinds, vec![0, 1, 1, 1, 1, 1, 1, 2, 3, 3, 3, 3, 9]);
    let dust_entry = &log.entries[12];
    assert_eq!(dust_entry.amount, 2);
    assert_eq!(dust_entry.side, 1); // YES won
    assert_eq!(dust_entry.seq, 12);
    // The app-side checks, recomputed from the log: the fee check is
    // dust-aware (fees accrued from buys + dust == fees held), and
    // the dust is NOT a payout (sync must never count it).
    let fees_accrued: u64 = 0; // fee_bps = 0: no fees accrue from buys
    let dust: u64 = log.entries.iter().filter(|e| e.kind == 9).map(|e| e.amount).sum();
    assert_eq!(dust, 2);
    assert_eq!(fees_accrued + dust, m.fees_collected);
    let log_paid: u64 = log
        .entries
        .iter()
        .filter(|e| e.kind == 3 || e.kind == 5 || e.kind == 7 || e.kind == 8)
        .map(|e| e.amount)
        .sum();
    assert_eq!(log_paid, m.total_paid_out, "dust must not count as a payout");
    assert_eq!(
        240_000_000,
        m.yes_pool + m.no_pool + m.fees_collected + m.total_paid_out,
        "replay identity must hold after the dust"
    );
}

#[test]
fn test_stale_sweep_after_partial_claims_with_dust() {
    // Combined M1+M3 proof: 3 YES winners + 1 NO, fee 0. The
    // creator's 10/10 seed shares enlarge the pool: distributable
    // 240,000,000. A claims 18,461,538 (pools drop to 221,538,462);
    // B and C never claim. After the deadline the authority sweeps
    // exactly the remainder — B's + C's 18,461,538 each + the
    // creator's unclaimed 184,615,384 seed share + the 2-lamport
    // would-be dust, which never becomes a fee because the market
    // never finalizes via claims; the whole remainder is unclaimed
    // winnings.
    let mut fx = setup(73, 0, THRESHOLD_70, 1_000);
    let buyer_a = fx.buyer_a.clone();
    let buyer_b = fx.buyer_b.clone();
    let buyer_c = Rc::new(Keypair::new());
    fx.svm.airdrop(&buyer_c.pubkey(), 10_000_000_000).unwrap();
    let creator = fx.creator.clone();
    buy(&mut fx, &buyer_a, audit_market::state::Side::Yes, 10_000_000, 73, 0).unwrap();
    buy(&mut fx, &buyer_b, audit_market::state::Side::Yes, 10_000_000, 73, 0).unwrap();
    buy(&mut fx, &buyer_c, audit_market::state::Side::Yes, 10_000_000, 73, 0).unwrap();
    buy(&mut fx, &creator, audit_market::state::Side::No, 10_000_000, 73, 0).unwrap();
    set_clock(&mut fx.svm, T0 + 2_000);
    set_pyth_feed(&mut fx.svm, &fx.feed, TEST_PRICE, T0 + 2_000);
    resolve(&mut fx, &creator, 73, 0).unwrap(); // YES wins at $70.76
    claim(&mut fx, &buyer_a, 73, 0).unwrap();

    let m = get_market(&fx.svm, &fx.market);
    assert_eq!(m.total_paid_out, 18_461_538);
    assert_eq!(m.yes_pool + m.no_pool, 221_538_462, "M1: pools decremented by A's payout");

    // At the deadline B's claim fails.
    set_clock(&mut fx.svm, T0 + 1_000 + 2_678_400);
    let res = claim(&mut fx, &buyer_b, 73, 0);
    assert!(res.is_err(), "claim after the deadline must fail");
    assert_eq!(err_code(&res).as_deref(), Some("6032"), "want ClaimDeadlinePassed, got {:?}", res.err());

    // Authority sweeps exactly the remainder, dust included.
    let before = fx.svm.get_account(&creator.pubkey()).unwrap().lamports;
    let res = sweep_stale_claims(&mut fx, &creator, 73, 0);
    assert!(res.is_ok(), "stale sweep failed: {:?}", res.err());
    let after = fx.svm.get_account(&creator.pubkey()).unwrap().lamports;
    assert_eq!(after - before, 221_538_462 - 5_000);
    let m = get_market(&fx.svm, &fx.market);
    assert_eq!(m.yes_pool, 0);
    assert_eq!(m.no_pool, 0);
    assert_eq!(m.total_paid_out, 240_000_000);
    assert_eq!(m.fees_collected, 0, "dust never became a fee — it went to the authority with the remainder");
    let log = get_log(&fx.svm, &fx.log);
    let kinds: Vec<u8> = log.entries.iter().map(|e| e.kind).collect();
    assert_eq!(kinds, vec![0, 1, 1, 1, 1, 1, 1, 2, 3, 8]);
    assert_eq!(log.entries[9].amount, 221_538_462);
    assert_eq!(log.entries[9].side, 1);
    assert_eq!(
        240_000_000,
        m.yes_pool + m.no_pool + m.fees_collected + m.total_paid_out,
        "replay identity must hold after the stale sweep"
    );

    // Second sweep fails: pools already empty.
    let res = sweep_stale_claims(&mut fx, &creator, 73, 0);
    assert!(res.is_err(), "double stale sweep must fail");
    assert_eq!(err_code(&res).as_deref(), Some("6015"), "want NothingToSweep, got {:?}", res.err());
}

/// --- Final fix package (M11, L8, L9, I4b, I7) ---

fn authority_record_pda(market: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[b"authority_record", market.as_ref()], &program_id()).0
}

fn proposal_pda(market: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[b"authority_proposal", market.as_ref()], &program_id()).0
}

fn propose_authority(
    fx: &mut Fixture,
    signer: &Keypair,
    new_authority: Pubkey,
    market_id: u64,
) -> litesvm::types::TransactionResult {
    let ix = Instruction::new_with_bytes(
        program_id(),
        &audit_market::instruction::ProposeAuthority {
            market_id,
            new_authority,
        }
        .data(),
        audit_market::accounts::ProposeAuthority {
            authority: signer.pubkey(),
            market: fx.market,
            authority_record: authority_record_pda(&fx.market),
            proposal: proposal_pda(&fx.market),
            system_program: system_program::ID,
        }
        .to_account_metas(None),
    );
    send_ix(&mut fx.svm, signer, ix)
}

fn accept_authority(
    fx: &mut Fixture,
    signer: &Keypair,
    market_id: u64,
    page_index: u16,
) -> litesvm::types::TransactionResult {
    let mut metas = audit_market::accounts::AcceptAuthority {
        new_authority: signer.pubkey(),
        market: fx.market,
        authority_record: authority_record_pda(&fx.market),
        proposal: proposal_pda(&fx.market),
        system_program: system_program::ID,
        audit_log: log_page_pda(&fx.market, page_index),
    }
    .to_account_metas(None);
    append_prev_page(&mut metas, &fx.market, page_index);
    let ix = Instruction::new_with_bytes(
        program_id(),
        &audit_market::instruction::AcceptAuthority {
            market_id,
            page_index,
        }
        .data(),
        metas,
    );
    send_ix(&mut fx.svm, signer, ix)
}

fn cancel_proposal(
    fx: &mut Fixture,
    signer: &Keypair,
    market_id: u64,
) -> litesvm::types::TransactionResult {
    let ix = Instruction::new_with_bytes(
        program_id(),
        &audit_market::instruction::CancelProposal { market_id }.data(),
        audit_market::accounts::CancelProposal {
            authority: signer.pubkey(),
            market: fx.market,
            authority_record: authority_record_pda(&fx.market),
            proposal: proposal_pda(&fx.market),
        }
        .to_account_metas(None),
    );
    send_ix(&mut fx.svm, signer, ix)
}

fn get_proposal(svm: &LiteSVM, proposal: &Pubkey) -> audit_market::state::AuthorityProposal {
    let account = svm.get_account(proposal).unwrap();
    let mut data: &[u8] = &account.data;
    audit_market::state::AuthorityProposal::try_deserialize(&mut data).unwrap()
}

fn close_position(
    fx: &mut Fixture,
    owner: &Keypair,
    market_id: u64,
    page_index: u16,
) -> litesvm::types::TransactionResult {
    let position = position_pda(&fx.market, &owner.pubkey());
    let mut metas = audit_market::accounts::ClosePosition {
        owner: owner.pubkey(),
        market: fx.market,
        position,
        audit_log: log_page_pda(&fx.market, page_index),
    }
    .to_account_metas(None);
    append_prev_page(&mut metas, &fx.market, page_index);
    let ix = Instruction::new_with_bytes(
        program_id(),
        &audit_market::instruction::ClosePosition {
            market_id,
            page_index,
        }
        .data(),
        metas,
    );
    send_ix(&mut fx.svm, owner, ix)
}

fn get_authority_record(svm: &LiteSVM, record: &Pubkey) -> audit_market::state::AuthorityRecord {
    let account = svm.get_account(record).unwrap();
    let mut data: &[u8] = &account.data;
    audit_market::state::AuthorityRecord::try_deserialize(&mut data).unwrap()
}

#[test]
fn test_authority_rotation_two_step() {
    // M3 proof: rotation is two-step now. The creator proposes B;
    // nothing changes until B accepts — the creator still gates, B
    // cannot collect yet. After B accepts, the record updates, the
    // rotation is audit-logged (kind 10, actor = the accepting
    // authority), the proposal PDA is closed, the old authority is
    // locked out of the gated instructions, and the new authority can
    // collect fees. The Market PDA is untouched — `Market.authority`
    // still reads as the creator — because the authority is part of
    // the PDA seeds and mutating it would brick the market.
    let mut fx = setup(80, 100, THRESHOLD_70, 1_000);
    let creator = fx.creator.clone();
    let buyer_a = fx.buyer_a.clone();
    let buyer_b = fx.buyer_b.clone();
    // A buy accrues 0.01 SOL of fees so collect_fees has something to
    // move; the creator-seed buys add 2,020,202 more at the 1% fee.
    buy(&mut fx, &buyer_a, audit_market::state::Side::Yes, 1_000_000_000, 80, 0).unwrap();
    let m = get_market(&fx.svm, &fx.market);
    assert_eq!(m.fees_collected, 12_020_202);

    // No record and no proposal exist before the first rotation.
    let record = authority_record_pda(&fx.market);
    let proposal = proposal_pda(&fx.market);
    assert!(fx.svm.get_account(&record).is_none());
    assert!(fx.svm.get_account(&proposal).is_none());

    // Propose creator -> B. The proposal PDA holds the pending key.
    propose_authority(&mut fx, &creator, buyer_b.pubkey(), 80).unwrap();
    let prop = get_proposal(&fx.svm, &proposal);
    assert_eq!(prop.market, fx.market);
    assert_eq!(prop.proposed_authority, buyer_b.pubkey());
    assert_eq!(prop.proposed_at, T0);
    // Nothing changed yet: no record, no log entry, the creator still gates.
    assert!(fx.svm.get_account(&record).is_none());
    let log = get_log(&fx.svm, &fx.log);
    assert_eq!(log.entry_count, 4, "proposing appends no log entry");
    collect_fees(&mut fx, &creator, 80, 0).unwrap();
    let m = get_market(&fx.svm, &fx.market);
    assert_eq!(m.fees_collected, 0, "creator still collects before accept");
    // B cannot collect before accepting: the gate has not moved.
    let res = collect_fees(&mut fx, &buyer_b, 80, 0);
    assert!(res.is_err(), "proposed authority must not collect before accept");
    assert_eq!(err_code(&res).as_deref(), Some("6000"), "want Unauthorized, got {:?}", res.err());

    // Re-fund fees for the post-accept check: one more buy.
    buy(&mut fx, &buyer_a, audit_market::state::Side::Yes, 1_000_000_000, 80, 0).unwrap();
    let m = get_market(&fx.svm, &fx.market);
    assert_eq!(m.fees_collected, 10_000_000);

    // Accept by B: the record updates, kind 10 is logged, the
    // proposal PDA closes.
    accept_authority(&mut fx, &buyer_b, 80, 0).unwrap();
    let rec = get_authority_record(&fx.svm, &record);
    assert_eq!(rec.authority, buyer_b.pubkey());
    assert_eq!(rec.market, fx.market);
    let (_pda, canonical_bump) = Pubkey::find_program_address(
        &[b"authority_record", fx.market.as_ref()],
        &program_id(),
    );
    assert_eq!(rec.bump, canonical_bump, "accept must write the canonical bump");
    assert!(fx.svm.get_account(&proposal).is_none(), "proposal PDA must close on accept");
    let m = get_market(&fx.svm, &fx.market);
    assert_eq!(m.authority, creator.pubkey(), "Market.authority must never change");
    let log = get_log(&fx.svm, &fx.log);
    let kinds: Vec<u8> = log.entries.iter().map(|e| e.kind).collect();
    assert_eq!(kinds, vec![0, 1, 1, 1, 4, 1, 10]);
    let entry = &log.entries[6];
    assert_eq!(entry.actor, buyer_b.pubkey(), "kind-10 actor is the accepting authority");
    assert_eq!(entry.amount, 0);

    // The old authority is locked out of the gated instructions.
    let res = collect_fees(&mut fx, &creator, 80, 0);
    assert!(res.is_err(), "old authority must not collect fees");
    assert_eq!(err_code(&res).as_deref(), Some("6000"), "want Unauthorized, got {:?}", res.err());

    // The new authority collects the fees.
    let before = fx.svm.get_account(&buyer_b.pubkey()).unwrap().lamports;
    collect_fees(&mut fx, &buyer_b, 80, 0).unwrap();
    let after = fx.svm.get_account(&buyer_b.pubkey()).unwrap().lamports;
    assert_eq!(after - before, 10_000_000 - 5_000);
    let m = get_market(&fx.svm, &fx.market);
    assert_eq!(m.fees_collected, 0);

    // Rotate back B -> creator, two-step again: propose, then accept.
    propose_authority(&mut fx, &buyer_b, creator.pubkey(), 80).unwrap();
    accept_authority(&mut fx, &creator, 80, 0).unwrap();
    let rec = get_authority_record(&fx.svm, &record);
    assert_eq!(rec.authority, creator.pubkey());
    let log = get_log(&fx.svm, &fx.log);
    let kinds: Vec<u8> = log.entries.iter().map(|e| e.kind).collect();
    assert_eq!(kinds, vec![0, 1, 1, 1, 4, 1, 10, 4, 10]);
}

#[test]
fn test_authority_rotation_guards() {
    // M3 guards: only the effective authority may propose or cancel;
    // only the proposed key may accept; the new authority must be a
    // real address, different from the current one; a proposal can be
    // withdrawn; a new proposal overwrites the old one.
    let mut fx = setup(81, 100, THRESHOLD_70, 1_000);
    let creator = fx.creator.clone();
    let buyer_a = fx.buyer_a.clone();
    let buyer_b = fx.buyer_b.clone();
    let proposal = proposal_pda(&fx.market);

    // A non-authority cannot propose.
    let res = propose_authority(&mut fx, &buyer_a, buyer_b.pubkey(), 81);
    assert!(res.is_err(), "non-authority propose must fail");
    assert_eq!(err_code(&res).as_deref(), Some("6000"), "want Unauthorized, got {:?}", res.err());

    // Propose to the default pubkey would lock the market forever.
    let res = propose_authority(&mut fx, &creator, Pubkey::default(), 81);
    assert!(res.is_err(), "propose to default must fail");
    assert_eq!(err_code(&res).as_deref(), Some("6037"), "want InvalidNewAuthority, got {:?}", res.err());

    // Propose to the current authority is a no-op and is refused.
    let res = propose_authority(&mut fx, &creator, creator.pubkey(), 81);
    assert!(res.is_err(), "propose to self must fail");
    assert_eq!(err_code(&res).as_deref(), Some("6037"), "want InvalidNewAuthority, got {:?}", res.err());

    // No proposal was created by the failed attempts.
    assert!(fx.svm.get_account(&proposal).is_none());
    assert!(fx.svm.get_account(&authority_record_pda(&fx.market)).is_none());

    // Accept with no proposal fails: the proposal account does not
    // exist (Anchor 3012 AccountNotInitialized).
    let res = accept_authority(&mut fx, &buyer_b, 81, 0);
    assert!(res.is_err(), "accept without a proposal must fail");
    assert_eq!(err_code(&res).as_deref(), Some("3012"), "want AccountNotInitialized, got {:?}", res.err());

    // Propose creator -> A. The wrong key cannot accept.
    propose_authority(&mut fx, &creator, buyer_a.pubkey(), 81).unwrap();
    let res = accept_authority(&mut fx, &buyer_b, 81, 0);
    assert!(res.is_err(), "accept by the wrong key must fail");
    assert_eq!(err_code(&res).as_deref(), Some("6000"), "want Unauthorized, got {:?}", res.err());
    // A non-authority cannot cancel either.
    let res = cancel_proposal(&mut fx, &buyer_b, 81);
    assert!(res.is_err(), "cancel by a non-authority must fail");
    assert_eq!(err_code(&res).as_deref(), Some("6000"), "want Unauthorized, got {:?}", res.err());

    // A new proposal overwrites the old one: propose creator -> B,
    // and now A can no longer accept but B can.
    propose_authority(&mut fx, &creator, buyer_b.pubkey(), 81).unwrap();
    let prop = get_proposal(&fx.svm, &proposal);
    assert_eq!(prop.proposed_authority, buyer_b.pubkey(), "new proposal must overwrite the old one");
    let res = accept_authority(&mut fx, &buyer_a, 81, 0);
    assert!(res.is_err(), "the overwritten key must not accept");
    assert_eq!(err_code(&res).as_deref(), Some("6000"), "want Unauthorized, got {:?}", res.err());

    // Cancel by the current authority closes the PDA; B can no
    // longer accept afterwards.
    cancel_proposal(&mut fx, &creator, 81).unwrap();
    assert!(fx.svm.get_account(&proposal).is_none(), "proposal PDA must close on cancel");
    let res = accept_authority(&mut fx, &buyer_b, 81, 0);
    assert!(res.is_err(), "accept after cancel must fail");
    assert_eq!(err_code(&res).as_deref(), Some("3012"), "want AccountNotInitialized, got {:?}", res.err());
    // The record was never created: the creator still gates.
    assert!(fx.svm.get_account(&authority_record_pda(&fx.market)).is_none());
}

#[test]
fn test_f4_accept_authority_rejects_expired_proposal() {
    // F4 (Cemong): a proposal older than 7 days cannot be accepted
    // (6042 ProposalExpired). The proposal stays open and no record
    // is created — the creator must propose again.
    let mut fx = setup(135, 100, THRESHOLD_70, 1_000);
    let creator = fx.creator.clone();
    let buyer_b = fx.buyer_b.clone();
    let proposal = proposal_pda(&fx.market);
    propose_authority(&mut fx, &creator, buyer_b.pubkey(), 135).unwrap();
    let prop = get_proposal(&fx.svm, &proposal);
    assert_eq!(prop.proposed_at, T0);

    // 8 days later: expired.
    set_clock(&mut fx.svm, T0 + 8 * 86_400);
    let res = accept_authority(&mut fx, &buyer_b, 135, 0);
    assert!(res.is_err(), "accept of an 8-day-old proposal must fail");
    assert_eq!(err_code(&res).as_deref(), Some("6042"), "want ProposalExpired, got {:?}", res.err());
    assert!(fx.svm.get_account(&proposal).is_some(), "expired proposal stays open");
    assert!(fx.svm.get_account(&authority_record_pda(&fx.market)).is_none(), "no record on a failed accept");
}

#[test]
fn test_f4_accept_authority_allows_proposal_at_exact_7_day_boundary() {
    // F4 boundary: accepting exactly at proposed_at + 7 days still
    // works — the expiry is inclusive.
    let mut fx = setup(136, 100, THRESHOLD_70, 1_000);
    let creator = fx.creator.clone();
    let buyer_b = fx.buyer_b.clone();
    propose_authority(&mut fx, &creator, buyer_b.pubkey(), 136).unwrap();
    set_clock(&mut fx.svm, T0 + audit_market::constants::PROPOSAL_EXPIRY_SECS);
    let res = accept_authority(&mut fx, &buyer_b, 136, 0);
    assert!(res.is_ok(), "accept at exactly 7 days must succeed: {:?}", res.err());
    let rec = get_authority_record(&fx.svm, &authority_record_pda(&fx.market));
    assert_eq!(rec.authority, buyer_b.pubkey());
    assert!(fx.svm.get_account(&proposal_pda(&fx.market)).is_none(), "proposal PDA must close on accept");
}

#[test]
fn test_close_position_after_claim() {
    // L8 proof: a winner claims, then closes the position — the rent
    // comes back, the position account is gone, a kind-11 entry is
    // logged, and total_paid_out is unchanged (rent is not a payout).
    let mut fx = setup(82, 100, THRESHOLD_70, 1_000);
    let buyer_a = fx.buyer_a.clone();
    let creator = fx.creator.clone();
    buy(&mut fx, &buyer_a, audit_market::state::Side::Yes, 1_000_000_000, 82, 0).unwrap();
    set_clock(&mut fx.svm, T0 + 2_000);
    set_pyth_feed(&mut fx.svm, &fx.feed, TEST_PRICE, T0 + 2_000);
    resolve(&mut fx, &creator, 82, 0).unwrap(); // YES wins at $70.76
    claim(&mut fx, &buyer_a, 82, 0).unwrap();

    let position = position_pda(&fx.market, &buyer_a.pubkey());
    let rent = fx.svm.get_account(&position).unwrap().lamports;
    assert!(rent > 1_000_000, "position rent should be ~0.0015 SOL, got {}", rent);
    let m_before = get_market(&fx.svm, &fx.market);
    let before = fx.svm.get_account(&buyer_a.pubkey()).unwrap().lamports;
    close_position(&mut fx, &buyer_a, 82, 0).unwrap();
    let after = fx.svm.get_account(&buyer_a.pubkey()).unwrap().lamports;
    assert_eq!(after - before, rent - 5_000, "rent minus the tx fee must return");
    assert!(fx.svm.get_account(&position).is_none(), "position account must be closed");
    let m = get_market(&fx.svm, &fx.market);
    assert_eq!(m.total_paid_out, m_before.total_paid_out, "rent is not a payout");
    let log = get_log(&fx.svm, &fx.log);
    let kinds: Vec<u8> = log.entries.iter().map(|e| e.kind).collect();
    assert_eq!(kinds, vec![0, 1, 1, 1, 2, 3, 11]);
    let entry = &log.entries[6];
    assert_eq!(entry.amount, rent);
    assert_eq!(entry.actor, buyer_a.pubkey());
}

#[test]
fn test_close_position_loser() {
    // L8: a loser holds no winning shares, so the position is
    // closeable as soon as the market resolves — no claim needed.
    let mut fx = setup(83, 100, THRESHOLD_70, 1_000);
    let buyer_a = fx.buyer_a.clone();
    let creator = fx.creator.clone();
    buy(&mut fx, &buyer_a, audit_market::state::Side::No, 1_000_000_000, 83, 0).unwrap();
    set_clock(&mut fx.svm, T0 + 2_000);
    set_pyth_feed(&mut fx.svm, &fx.feed, TEST_PRICE, T0 + 2_000);
    resolve(&mut fx, &creator, 83, 0).unwrap(); // YES wins; A holds NO
    let position = position_pda(&fx.market, &buyer_a.pubkey());
    let rent = fx.svm.get_account(&position).unwrap().lamports;
    close_position(&mut fx, &buyer_a, 83, 0).unwrap();
    assert!(fx.svm.get_account(&position).is_none());
    let log = get_log(&fx.svm, &fx.log);
    assert_eq!(log.entries[5].kind, 11);
    assert_eq!(log.entries[5].amount, rent);
}

#[test]
fn test_close_position_guards() {
    // L8 eligibility: before resolve the market is unsettled (6008);
    // an unclaimed winner may not close before the claim deadline
    // (6036 — closing would forfeit their winnings); after the
    // deadline the claim is refused anyway, so closing is safe; and
    // closing twice fails because the account is gone.
    let mut fx = setup(84, 100, THRESHOLD_70, 1_000);
    let buyer_a = fx.buyer_a.clone();
    let creator = fx.creator.clone();
    buy(&mut fx, &buyer_a, audit_market::state::Side::Yes, 1_000_000_000, 84, 0).unwrap();

    // Before resolve: not settled yet.
    let res = close_position(&mut fx, &buyer_a, 84, 0);
    assert!(res.is_err(), "close before resolve must fail");
    assert_eq!(err_code(&res).as_deref(), Some("6008"), "want MarketNotResolved, got {:?}", res.err());

    set_clock(&mut fx.svm, T0 + 2_000);
    set_pyth_feed(&mut fx.svm, &fx.feed, TEST_PRICE, T0 + 2_000);
    resolve(&mut fx, &creator, 84, 0).unwrap(); // YES wins at $70.76

    // Unclaimed winner before the deadline: closing would forfeit.
    let res = close_position(&mut fx, &buyer_a, 84, 0);
    assert!(res.is_err(), "unclaimed winner must not close early");
    assert_eq!(err_code(&res).as_deref(), Some("6036"), "want PositionNotCloseable, got {:?}", res.err());

    // Past the claim deadline (end + 24h + 30 days): the claim is
    // refused anyway, so closing forfeits nothing.
    set_clock(&mut fx.svm, T0 + 1_000 + 2_678_400);
    close_position(&mut fx, &buyer_a, 84, 0).unwrap();
    let position = position_pda(&fx.market, &buyer_a.pubkey());
    assert!(fx.svm.get_account(&position).is_none());

    // Double close: the account no longer exists.
    let res = close_position(&mut fx, &buyer_a, 84, 0);
    assert!(res.is_err(), "double close must fail");
}

/// One hand-encoded audit-log entry: seq u64 @+0, kind u8 @+8,
/// actor [u8;32] @+9, amount u64 LE @+41, side u8 @+49,
/// price i64 @+50, timestamp i64 @+58 (66 bytes, pinned by
/// test_paged_log_beyond_128's layout assertions).
fn encode_log_entry(seq: u64, kind: u8, actor: Pubkey, amount: u64, side: u8) -> Vec<u8> {
    let mut e = vec![0u8; 66];
    e[0..8].copy_from_slice(&seq.to_le_bytes());
    e[8] = kind;
    e[9..41].copy_from_slice(actor.as_ref());
    e[41..49].copy_from_slice(&amount.to_le_bytes());
    e[49] = side;
    e[50..58].copy_from_slice(&0i64.to_le_bytes());
    e[58..66].copy_from_slice(&T0.to_le_bytes());
    e
}

#[test]
fn test_sync_paid_out_bound() {
    // I7 proof: a diverged log that claims 2 SOL of payouts from
    // 1 SOL of buys must be refused (6034) instead of blessed.
    // Hand-built market + log, following the legacy-compat test's
    // byte layout: the market never paid anything out, the log says
    // a 2 SOL claim happened. No honest path produces this state,
    // so the bound can only fire on corruption — exactly its job.
    let (mut svm, creator, buyer_a, buyer_b) = fresh_svm();
    let market_id = 98u64;
    let (market, bump) = Pubkey::find_program_address(
        &[b"market", creator.pubkey().as_ref(), &market_id.to_le_bytes()],
        &program_id(),
    );
    let log = log_pda(&market);
    let feed = audit_market::constants::SOL_USD_FEED_ACCOUNT;

    let question = "Will SOL close above $70 on Dec 31?";
    let mut data = Vec::new();
    data.extend_from_slice(&audit_market::state::Market::DISCRIMINATOR);
    data.extend_from_slice(creator.pubkey().as_ref());
    data.extend_from_slice(&market_id.to_le_bytes());
    data.extend_from_slice(&(question.len() as u32).to_le_bytes());
    data.extend_from_slice(question.as_bytes());
    data.extend_from_slice(&(T0 + 1_000i64).to_le_bytes());
    data.extend_from_slice(feed.as_ref());
    data.extend_from_slice(&THRESHOLD_70.to_le_bytes());
    data.push(0u8); // MarketStatus::Open
    data.extend_from_slice(&100u16.to_le_bytes()); // fee_bps = 100
    for _ in 0..7 {
        data.extend_from_slice(&0u64.to_le_bytes());
    } // all totals zero, incl. total_paid_out
    data.push(bump);
    assert_eq!(data.len(), 195, "hand-built Market body is 195 bytes");
    data.resize(288, 0);
    svm.set_account(
        market,
        Account {
            lamports: 2_895_360,
            data,
            owner: program_id(),
            executable: false,
            rent_epoch: 0,
        },
    )
    .unwrap();

    // Diverged log: 1 SOL bought, 2 SOL "claimed".
    let mut log_data = Vec::new();
    log_data.extend_from_slice(&audit_market::state::AuditLog::DISCRIMINATOR);
    log_data.extend_from_slice(market.as_ref());
    log_data.extend_from_slice(&3u64.to_le_bytes()); // entry_count
    log_data.push(
        Pubkey::find_program_address(&[b"audit_log", market.as_ref()], &program_id()).1,
    );
    log_data.extend_from_slice(&3u32.to_le_bytes()); // vec len
    assert_eq!(log_data.len(), 53, "hand-built AuditLog header is 53 bytes");
    log_data.extend_from_slice(&encode_log_entry(0, 0, creator.pubkey(), 0, 0));
    log_data.extend_from_slice(&encode_log_entry(1, 1, buyer_a.pubkey(), 1_000_000_000, 1));
    log_data.extend_from_slice(&encode_log_entry(2, 3, buyer_a.pubkey(), 2_000_000_000, 1));
    log_data.resize(8_501, 0);
    svm.set_account(
        log,
        Account {
            lamports: 1_000_000,
            data: log_data,
            owner: program_id(),
            executable: false,
            rent_epoch: 0,
        },
    )
    .unwrap();

    let mut fx = Fixture {
        svm,
        creator,
        buyer_a,
        buyer_b,
        market,
        log,
        feed,
    };
    let creator = fx.creator.clone();
    let res = sync_paid_out_pages(&mut fx, &creator, 98, 0, &[0]);
    assert!(res.is_err(), "sync must refuse a diverged log");
    assert_eq!(
        err_code(&res).as_deref(),
        Some("6034"),
        "want SyncPayoutExceedsBuys, got {:?}",
        res.err()
    );
}

#[test]
fn test_resolve_rejects_future_publish_time() {
    // I4b proof: freshness is now two-sided. A price stamped 1h in
    // the future is rejected (6019); a price 30s in the future —
    // normal clock skew — still settles.
    let mut fx = setup(85, 100, THRESHOLD_70, 1_000);
    let creator = fx.creator.clone();
    let buyer_a = fx.buyer_a.clone();
    buy(&mut fx, &buyer_a, audit_market::state::Side::Yes, 1_000_000_000, 85, 0).unwrap();
    set_clock(&mut fx.svm, T0 + 2_000);
    set_pyth_feed(&mut fx.svm, &fx.feed, TEST_PRICE, T0 + 2_000 + 3_600);
    let res = resolve(&mut fx, &creator, 85, 0);
    assert!(res.is_err(), "far-future publish_time must fail");
    assert_eq!(err_code(&res).as_deref(), Some("6019"), "want PythPriceStale, got {:?}", res.err());

    set_pyth_feed(&mut fx.svm, &fx.feed, TEST_PRICE, T0 + 2_000 + 30);
    resolve(&mut fx, &creator, 85, 0).unwrap(); // YES wins at $70.76
    let m = get_market(&fx.svm, &fx.market);
    assert_eq!(m.status, audit_market::state::MarketStatus::ResolvedYes);
}

/* ------------------------------------------------------------------ */
/* Self-audit #2 fix package (2026-11-28): M1, M2, M3, L2, L3, L4, L5 */
/* ------------------------------------------------------------------ */

#[test]
fn test_m1_legacy_partial_claim_pays_correctly() {
    // M1 regression (self-audit #2): a market with a PRE-FIX partial
    // claim — pools still show the full distributable AND
    // total_paid_out is already > 0, because the old binary paid
    // claims without decrementing the pools. The old formula
    // (pools + paid_out) priced the next claim at 17,777,777 and
    // stranded the last winner with 6035; the new formula (frozen
    // share totals x share price) pays every winner their correct
    // 13,333,333. Forged state, exactly the audit's worked example:
    // fee 0, 3 YES + 1 NO, D = 40,000,000; A already claimed
    // 13,333,333 under the old binary (pools untouched at 40M,
    // total_paid_out 13,333,333, claimed_winning_shares 1, A's
    // position claimed, market lamports rent + 26,666,667, kind-3 log
    // entry for A's claim).
    let (mut svm, creator, buyer_a, buyer_b) = fresh_svm();
    let buyer_c = Rc::new(Keypair::new());
    svm.airdrop(&buyer_c.pubkey(), 10_000_000_000).unwrap();
    let market_id = 90u64;
    let market = forge_market(
        &mut svm,
        &creator.pubkey(),
        market_id,
        T0 + 1_000,
        0, // fee_bps
        1, // status: ResolvedYes
        3, // total_yes_shares
        1, // total_no_shares
        30_000_000, // yes_pool (untouched by A's legacy claim)
        10_000_000, // no_pool
        0,          // fees_collected
        13_333_333, // total_paid_out (A's legacy claim)
        1,          // claimed_winning_shares
        2_895_360 + 26_666_667, // lamports: rent + unclaimed remainder
    );
    let log = forge_log_page(
        &mut svm,
        &market,
        0,
        &[
            (0, 0, creator.pubkey(), 0, 0),
            (1, 1, buyer_a.pubkey(), 10_000_000, 1),
            (2, 1, buyer_b.pubkey(), 10_000_000, 1),
            (3, 1, buyer_c.pubkey(), 10_000_000, 1),
            (4, 1, creator.pubkey(), 10_000_000, 2),
            (5, 2, creator.pubkey(), 0, 1),
            (6, 3, buyer_a.pubkey(), 13_333_333, 1),
        ],
    );
    forge_position(&mut svm, &market, &buyer_a.pubkey(), 1, 0, true);
    forge_position(&mut svm, &market, &buyer_b.pubkey(), 1, 0, false);
    forge_position(&mut svm, &market, &buyer_c.pubkey(), 1, 0, false);
    forge_position(&mut svm, &market, &creator.pubkey(), 0, 1, false);

    let mut fx = Fixture {
        svm,
        creator,
        buyer_a,
        buyer_b,
        market,
        log,
        feed: audit_market::constants::SOL_USD_FEED_ACCOUNT,
    };
    let buyer_b = fx.buyer_b.clone();
    set_clock(&mut fx.svm, T0 + 2_000);

    // B claims the CORRECT 13,333,333 — not the 17,777,777 the old
    // formula priced.
    let before = fx.svm.get_account(&buyer_b.pubkey()).unwrap().lamports;
    let res = claim(&mut fx, &buyer_b, 90, 0);
    assert!(res.is_ok(), "B's claim on a legacy market failed: {:?}", res.err());
    let after = fx.svm.get_account(&buyer_b.pubkey()).unwrap().lamports;
    assert_eq!(after - before, 13_333_333 - 5_000);

    // C claims the same — not stranded with 6035 as under the old binary.
    let before = fx.svm.get_account(&buyer_c.pubkey()).unwrap().lamports;
    let res = claim(&mut fx, &buyer_c, 90, 0);
    assert!(res.is_ok(), "C's claim on a legacy market failed: {:?}", res.err());
    let after = fx.svm.get_account(&buyer_c.pubkey()).unwrap().lamports;
    assert_eq!(after - before, 13_333_333 - 5_000);

    // Terminal state is exact: all three winners paid, 1 lamport of
    // dust to fees, pools zeroed.
    let m = get_market(&fx.svm, &fx.market);
    assert_eq!(m.total_paid_out, 39_999_999);
    assert_eq!(m.fees_collected, 1, "the 1-lamport dust goes to fees");
    assert_eq!(m.yes_pool, 0);
    assert_eq!(m.no_pool, 0);
    assert_eq!(m.claimed_winning_shares, 3);
    let log = get_log(&fx.svm, &fx.log);
    let kinds: Vec<u8> = log.entries.iter().map(|e| e.kind).collect();
    assert_eq!(kinds, vec![0, 1, 1, 1, 1, 2, 3, 3, 3, 9]);
    assert_eq!(log.entries[9].amount, 1, "dust entry");
    assert_eq!(log.entries[9].seq, 9);
    assert_eq!(
        40_000_000,
        m.yes_pool + m.no_pool + m.fees_collected + m.total_paid_out,
        "replay identity must hold on the repaired legacy market"
    );
}

#[test]
fn test_f2_sweep_stale_claims_clamps_to_real_lamports_on_legacy_market() {
    // F2 regression (Cemong): a legacy market with a PRE-FIX partial
    // claim — pools still show the full distributable (40,000,000)
    // while the lamports were already reduced by A's legacy payout
    // (rent + 26,666,667). The old sweep priced from the FIELD sum
    // (40M) and failed the solvency guard forever (6035), stranding
    // the true remainder. The fix clamps to the real remainder
    // (lamports - rent - fees = 26,666,667) and zeroes the fields.
    // Same forged state as the M1 test, except C never claims and
    // the deadline has passed — the sweep takes the true remainder.
    let (mut svm, creator, buyer_a, buyer_b) = fresh_svm();
    let buyer_c = Rc::new(Keypair::new());
    svm.airdrop(&buyer_c.pubkey(), 10_000_000_000).unwrap();
    let market_id = 132u64;
    let market = forge_market(
        &mut svm,
        &creator.pubkey(),
        market_id,
        T0 + 1_000,
        0, // fee_bps
        1, // status: ResolvedYes
        3, // total_yes_shares
        1, // total_no_shares
        30_000_000, // yes_pool (untouched by A's legacy claim)
        10_000_000, // no_pool
        0,          // fees_collected
        13_333_333, // total_paid_out (A's legacy claim)
        1,          // claimed_winning_shares
        2_895_360 + 26_666_667, // lamports: rent + unclaimed remainder
    );
    let log = forge_log_page(
        &mut svm,
        &market,
        0,
        &[
            (0, 0, creator.pubkey(), 0, 0),
            (1, 1, buyer_a.pubkey(), 10_000_000, 1),
            (2, 1, buyer_b.pubkey(), 10_000_000, 1),
            (3, 1, buyer_c.pubkey(), 10_000_000, 1),
            (4, 1, creator.pubkey(), 10_000_000, 2),
            (5, 2, creator.pubkey(), 0, 1),
            (6, 3, buyer_a.pubkey(), 13_333_333, 1),
        ],
    );
    forge_position(&mut svm, &market, &buyer_a.pubkey(), 1, 0, true);
    forge_position(&mut svm, &market, &buyer_b.pubkey(), 1, 0, false);
    forge_position(&mut svm, &market, &buyer_c.pubkey(), 1, 0, false);
    forge_position(&mut svm, &market, &creator.pubkey(), 0, 1, false);

    let mut fx = Fixture {
        svm,
        creator,
        buyer_a,
        buyer_b,
        market,
        log,
        feed: audit_market::constants::SOL_USD_FEED_ACCOUNT,
    };
    let creator = fx.creator.clone();
    // Past the 30-day claim deadline: end T0+1000 + 2,678,400.
    set_clock(&mut fx.svm, T0 + 2_679_401);

    // The sweep takes the TRUE remainder (26,666,667), not the
    // 40,000,000 the pools field claims.
    let before = fx.svm.get_account(&creator.pubkey()).unwrap().lamports;
    let res = sweep_stale_claims(&mut fx, &creator, 132, 0);
    assert!(res.is_ok(), "clamped sweep on a legacy market failed: {:?}", res.err());
    let after = fx.svm.get_account(&creator.pubkey()).unwrap().lamports;
    assert_eq!(after - before, 26_666_667 - 5_000);

    // Terminal state is exact: pools zeroed, payouts reconcile.
    let m = get_market(&fx.svm, &fx.market);
    assert_eq!(m.yes_pool, 0);
    assert_eq!(m.no_pool, 0);
    assert_eq!(m.total_paid_out, 40_000_000);
    assert_eq!(
        fx.svm.get_account(&fx.market).unwrap().lamports,
        2_895_360,
        "market keeps exactly its rent after the sweep"
    );
    let log = get_log(&fx.svm, &fx.log);
    let kinds: Vec<u8> = log.entries.iter().map(|e| e.kind).collect();
    assert_eq!(kinds, vec![0, 1, 1, 1, 1, 2, 3, 8]);
    assert_eq!(log.entries[7].amount, 26_666_667);
    assert_eq!(
        40_000_000,
        m.yes_pool + m.no_pool + m.fees_collected + m.total_paid_out,
        "replay identity must hold after the clamped sweep"
    );
}

#[test]
fn test_m2_final_claim_dust_spills_to_next_page() {
    // M2 proof (self-audit #2): the final claim appends TWO entries
    // (claim + dust). With 127 entries already on page 0, the claim
    // entry fills slot 128 and the dust entry used to fail with
    // AuditLogFull — rolling the whole claim back, unblockable,
    // because page 1 could not be created yet (page 0 was not full).
    // Now page 1 can be created at 127 entries and the dust spills
    // there. Numbers: fee 0, 3 YES winners + 118 NO shares + the
    // creator's 10/10 seed shares, distributable 1,410,000,000,
    // dust 2. The 118 NO shares are bought as 116 x 1 share + 1 x 2
    // shares, so the log holds exactly 127 entries before the final
    // claim (create + 2 seed + 120 buys + resolve + A + B + creator).
    let mut fx = setup(74, 0, THRESHOLD_70, 1_000);
    let buyer_a = fx.buyer_a.clone();
    let buyer_b = fx.buyer_b.clone();
    let buyer_c = Rc::new(Keypair::new());
    fx.svm.airdrop(&buyer_c.pubkey(), 10_000_000_000).unwrap();
    let buyer_d = Rc::new(Keypair::new());
    fx.svm.airdrop(&buyer_d.pubkey(), 10_000_000_000).unwrap();
    let creator = fx.creator.clone();
    buy(&mut fx, &buyer_a, audit_market::state::Side::Yes, 10_000_000, 74, 0).unwrap();
    buy(&mut fx, &buyer_b, audit_market::state::Side::Yes, 10_000_000, 74, 0).unwrap();
    buy(&mut fx, &buyer_c, audit_market::state::Side::Yes, 10_000_000, 74, 0).unwrap();
    for _ in 0..116 {
        buy(&mut fx, &buyer_d, audit_market::state::Side::No, 10_000_000, 74, 0).unwrap();
    }
    buy(&mut fx, &buyer_d, audit_market::state::Side::No, 20_000_000, 74, 0).unwrap();
    set_clock(&mut fx.svm, T0 + 2_000);
    set_pyth_feed(&mut fx.svm, &fx.feed, TEST_PRICE, T0 + 2_000);
    resolve(&mut fx, &creator, 74, 0).unwrap(); // YES wins at $70.76

    // A, B, and the creator (seeded YES) claim: page 0 now holds
    // 127 entries.
    for buyer in [&buyer_a, &buyer_b, &creator] {
        claim(&mut fx, buyer, 74, 0).unwrap();
    }
    let log0 = get_log(&fx.svm, &fx.log);
    assert_eq!(log0.entry_count, 127);
    let m = get_market(&fx.svm, &fx.market);
    assert_eq!(m.total_paid_out, 1_301_538_460);

    // The final claim WITHOUT the spill page still fails 6017 — and
    // rolls back atomically (C unclaimed, state untouched).
    let res = claim(&mut fx, &buyer_c, 74, 0);
    assert!(res.is_err(), "final claim at the page boundary must fail without a spill page");
    assert_eq!(err_code(&res).as_deref(), Some("6017"), "want AuditLogFull, got {:?}", res.err());
    let m = get_market(&fx.svm, &fx.market);
    assert_eq!(m.total_paid_out, 1_301_538_460, "failed claim must roll back");
    assert_eq!(m.claimed_winning_shares, 12);
    let log0 = get_log(&fx.svm, &fx.log);
    assert_eq!(log0.entry_count, 127);

    // Page 1 can now be created at 127 entries (the M2 relaxation —
    // before it, this failed 6024).
    let res = create_page(&mut fx, &creator, 74, 1);
    assert!(res.is_ok(), "create page 1 at 127 entries failed: {:?}", res.err());

    // The final claim WITH the spill page succeeds: the claim entry
    // fills page 0, the 1-lamport dust lands on page 1 as kind 9.
    let before = fx.svm.get_account(&buyer_c.pubkey()).unwrap().lamports;
    let res = claim_with_spill_page(&mut fx, &buyer_c, 74, 0, 1);
    assert!(res.is_ok(), "final claim with spill page failed: {:?}", res.err());
    let after = fx.svm.get_account(&buyer_c.pubkey()).unwrap().lamports;
    assert_eq!(after - before, 108_461_538 - 5_000);

    let m = get_market(&fx.svm, &fx.market);
    assert_eq!(m.total_paid_out, 1_409_999_998);
    assert_eq!(m.fees_collected, 2, "the 2-lamport dust goes to fees");
    assert_eq!(m.yes_pool, 0);
    assert_eq!(m.no_pool, 0);
    let log0 = get_log(&fx.svm, &fx.log);
    assert_eq!(log0.entry_count, 128);
    let kinds0: Vec<u8> = log0.entries.iter().map(|e| e.kind).collect();
    assert_eq!(kinds0[0], 0, "entry 0 is CreateMarket");
    assert_eq!(kinds0[123], 2, "entry 123 is Resolve");
    assert_eq!(kinds0[124], 3, "entry 124 is A's claim");
    assert_eq!(kinds0[125], 3, "entry 125 is B's claim");
    assert_eq!(kinds0[126], 3, "entry 126 is the creator's seed claim");
    assert_eq!(kinds0[127], 3, "entry 127 is C's claim, filling page 0");
    let log1 = get_log(&fx.svm, &log_page_pda(&fx.market, 1));
    assert_eq!(log1.entry_count, 1);
    assert_eq!(log1.entries[0].kind, 9, "dust spilled to page 1");
    assert_eq!(log1.entries[0].amount, 2);
    assert_eq!(log1.entries[0].seq, 128, "sequence stays gapless across pages");
    assert_eq!(
        1_410_000_000,
        m.yes_pool + m.no_pool + m.fees_collected + m.total_paid_out,
        "replay identity must hold with the spilled dust"
    );
}

#[test]
fn test_resolve_settle_window_clock_bound() {
    // L2 proof (self-audit #2): the settle window is 24h of CLOCK
    // time, not just of publish time. A price published exactly at
    // end + 24h stays fresh for another hour, so without the clock
    // check resolve still succeeded at end + 24h + 30min — the
    // documented 24h window was effectively 25h.
    // (a) Clock at end + 24h + 30min, price published at end + 24h
    // (fresh: 30min old, inside the publish window) must fail 6029.
    let mut fx = setup(44, 0, THRESHOLD_70, 1_000);
    let creator = fx.creator.clone();
    set_clock(&mut fx.svm, T0 + 1_000 + 86_400 + 1_800);
    set_pyth_feed(&mut fx.svm, &fx.feed, TEST_PRICE, T0 + 1_000 + 86_400);
    let res = resolve(&mut fx, &creator, 44, 0);
    assert!(res.is_err(), "resolve at end + 24.5h must fail");
    assert_eq!(err_code(&res).as_deref(), Some("6029"), "want SettleWindowMissed, got {:?}", res.err());

    // (b) Control: the same price at end + 24h exactly still settles.
    let mut fx = setup(45, 0, THRESHOLD_70, 1_000);
    let creator = fx.creator.clone();
    set_clock(&mut fx.svm, T0 + 1_000 + 86_400);
    set_pyth_feed(&mut fx.svm, &fx.feed, TEST_PRICE, T0 + 1_000 + 86_400);
    let res = resolve(&mut fx, &creator, 45, 0);
    assert!(res.is_ok(), "resolve exactly at end + 24h must succeed: {:?}", res.err());
    let m = get_market(&fx.svm, &fx.market);
    assert_eq!(m.status, audit_market::state::MarketStatus::ResolvedYes);
}

#[test]
fn test_create_market_rejects_stale_feed() {
    // L3 proof (self-audit #2): creation used to accept a genuine
    // but stale allowlisted feed, creating a market that could never
    // resolve (resolve needs a fresh price) — buyers' only exit the
    // 7-day refund net of fees. A feed ~28h old must now fail 6019.
    let (mut svm, creator, _buyer_a, _buyer_b) = fresh_svm();
    let feed = audit_market::constants::SOL_USD_FEED_ACCOUNT;
    set_pyth_feed(&mut svm, &feed, TEST_PRICE, T0 - 100_000);
    let res = create_market_with(&mut svm, &creator, 46, feed, feed, 1_000);
    assert!(res.is_err(), "create with a ~28h-old feed must fail");
    assert_eq!(err_code(&res).as_deref(), Some("6019"), "want PythPriceStale, got {:?}", res.err());

    // Control: the same feed fresh succeeds.
    set_pyth_feed(&mut svm, &feed, TEST_PRICE, T0);
    let res = create_market_with(&mut svm, &creator, 46, feed, feed, 1_000);
    assert!(res.is_ok(), "create with a fresh feed must succeed: {:?}", res.err());
}

#[test]
fn test_refund_logs_position_rent() {
    // L5 proof (self-audit #2): refund returns the position rent
    // with the refund, and the rent is now logged as its own kind-11
    // entry — kind 7 is the net refund only, kind 11 is the rent, so
    // no lamport flow is unlogged.
    let mut fx = setup(75, 100, THRESHOLD_70, 1_000);
    let buyer_a = fx.buyer_a.clone();
    buy(&mut fx, &buyer_a, audit_market::state::Side::Yes, 1_000_000_000, 75, 0).unwrap();
    set_clock(&mut fx.svm, T0 + 1_000 + 604_800);

    let pos_pda = position_pda(&fx.market, &buyer_a.pubkey());
    let pos_rent = fx.svm.get_account(&pos_pda).unwrap().lamports;
    let before = fx.svm.get_account(&buyer_a.pubkey()).unwrap().lamports;
    let res = refund(&mut fx, &buyer_a, 75, 0);
    assert!(res.is_ok(), "refund failed: {:?}", res.err());
    let after = fx.svm.get_account(&buyer_a.pubkey()).unwrap().lamports;
    assert_eq!(after - before, 990_000_000 + pos_rent - 5_000, "refund + rent - tx fee");
    assert!(fx.svm.get_account(&pos_pda).is_none(), "position must be closed");

    let m = get_market(&fx.svm, &fx.market);
    assert_eq!(m.total_paid_out, 990_000_000, "rent is not a payout");
    let log = get_log(&fx.svm, &fx.log);
    let kinds: Vec<u8> = log.entries.iter().map(|e| e.kind).collect();
    assert_eq!(kinds, vec![0, 1, 1, 1, 7, 11]);
    assert_eq!(log.entries[4].amount, 990_000_000);
    assert_eq!(log.entries[5].amount, pos_rent, "kind 11 is the returned rent");
    assert_eq!(log.entries[5].actor, buyer_a.pubkey());
    // The replay identity still holds: rent was never part of the
    // buy amounts, and kind 11 is excluded from payout sums.
    let log_paid: u64 = log
        .entries
        .iter()
        .filter(|e| e.kind == 3 || e.kind == 5 || e.kind == 7 || e.kind == 8)
        .map(|e| e.amount)
        .sum();
    assert_eq!(log_paid, m.total_paid_out);
}

#[test]
fn test_refund_rent_spills_to_next_page() {
    // L5 + M2: the refund's kind-11 rent entry spills to the next
    // page when the kind-7 refund entry fills the current page.
    // 1 create + 2 seed + 124 buys = 127 entries; the refund's
    // kind-7 entry is the 128th, so kind 11 must land on page 1.
    let mut fx = setup(76, 0, THRESHOLD_70, 1_000);
    let buyer_a = fx.buyer_a.clone();
    let creator = fx.creator.clone();
    for _ in 0..124 {
        buy(&mut fx, &buyer_a, audit_market::state::Side::Yes, 10_000_000, 76, 0).unwrap();
    }
    let log0 = get_log(&fx.svm, &fx.log);
    assert_eq!(log0.entry_count, 127);
    set_clock(&mut fx.svm, T0 + 1_000 + 604_800);

    // Without the spill page the refund fails 6017 (kind 11 has
    // nowhere to go) and rolls back.
    let res = refund(&mut fx, &buyer_a, 76, 0);
    assert!(res.is_err(), "refund at the page boundary must fail without a spill page");
    assert_eq!(err_code(&res).as_deref(), Some("6017"), "want AuditLogFull, got {:?}", res.err());
    assert!(
        fx.svm.get_account(&position_pda(&fx.market, &buyer_a.pubkey())).is_some(),
        "failed refund must roll back"
    );

    // Create page 1 at 127 entries, then refund with the spill page.
    create_page(&mut fx, &creator, 76, 1).unwrap();
    let pos_pda = position_pda(&fx.market, &buyer_a.pubkey());
    let pos_rent = fx.svm.get_account(&pos_pda).unwrap().lamports;
    let before = fx.svm.get_account(&buyer_a.pubkey()).unwrap().lamports;
    let res = refund_with_spill_page(&mut fx, &buyer_a, 76, 0, 1);
    assert!(res.is_ok(), "refund with spill page failed: {:?}", res.err());
    let after = fx.svm.get_account(&buyer_a.pubkey()).unwrap().lamports;
    // 124 shares x 0.01 SOL, fee 0: full 1.24 SOL back + rent - fee.
    assert_eq!(after - before, 1_240_000_000 + pos_rent - 5_000);
    assert!(fx.svm.get_account(&pos_pda).is_none(), "position must be closed");

    let m = get_market(&fx.svm, &fx.market);
    assert_eq!(m.total_paid_out, 1_240_000_000, "rent is not a payout");
    // The creator's 10 seeded YES shares remain in the market.
    assert_eq!(m.total_yes_shares, 10);
    let log0 = get_log(&fx.svm, &fx.log);
    assert_eq!(log0.entry_count, 128);
    assert_eq!(log0.entries[127].kind, 7);
    assert_eq!(log0.entries[127].amount, 1_240_000_000);
    let log1 = get_log(&fx.svm, &log_page_pda(&fx.market, 1));
    assert_eq!(log1.entry_count, 1);
    assert_eq!(log1.entries[0].kind, 11, "rent entry spilled to page 1");
    assert_eq!(log1.entries[0].amount, pos_rent);
    assert_eq!(log1.entries[0].seq, 128);
}

#[test]
fn test_effective_authority_rejects_mismatched_record() {
    // L4 proof (self-audit #2): effective_authority only trusts a
    // record that is program-owned, for THIS market, at the canonical
    // PDA (derived with the canonical bump — that is the bump check).
    // A record with a valid discriminator but a WRONG market field
    // falls back to Market.authority — the forged authority cannot
    // act, and the real authority still can. A legacy record whose
    // bump byte is 0 (the pre-fix binary never wrote it) still gates
    // on its authority field.
    // (a) Wrong market field.
    let mut fx = setup(86, 100, THRESHOLD_70, 1_000);
    let creator = fx.creator.clone();
    let buyer_a = fx.buyer_a.clone();
    let buyer_b = fx.buyer_b.clone();
    buy(&mut fx, &buyer_a, audit_market::state::Side::Yes, 1_000_000_000, 86, 0).unwrap();
    assert_eq!(get_market(&fx.svm, &fx.market).fees_collected, 12_020_202);
    let (_pda, bump) = Pubkey::find_program_address(
        &[b"authority_record", fx.market.as_ref()],
        &program_id(),
    );
    // Forged record: genuine discriminator, program-owned, attacker
    // authority — but the stored market is a different pubkey.
    forge_authority_record(&mut fx.svm, &fx.market, &buyer_a.pubkey(), &buyer_b.pubkey(), bump);
    let res = collect_fees(&mut fx, &buyer_b, 86, 0);
    assert!(res.is_err(), "forged-market record must not authorize the attacker");
    assert_eq!(err_code(&res).as_deref(), Some("6000"), "want Unauthorized, got {:?}", res.err());
    collect_fees(&mut fx, &creator, 86, 0).unwrap();

    // (b) Legacy record: correct market, rotated authority, but the
    // bump byte is 0 — the pre-fix binary never wrote it. The record
    // must STILL gate (the PDA address itself is derived with the
    // canonical bump, so the stored byte is not the bump check):
    // enforcing the stored byte would silently un-rotate every live
    // market rotated before this upgrade.
    let mut fx = setup(87, 100, THRESHOLD_70, 1_000);
    let creator = fx.creator.clone();
    let buyer_a = fx.buyer_a.clone();
    let buyer_b = fx.buyer_b.clone();
    buy(&mut fx, &buyer_a, audit_market::state::Side::Yes, 1_000_000_000, 87, 0).unwrap();
    forge_authority_record(&mut fx.svm, &fx.market, &fx.market, &buyer_b.pubkey(), 0);
    let res = collect_fees(&mut fx, &creator, 87, 0);
    assert!(res.is_err(), "legacy record must keep the old authority locked out");
    assert_eq!(err_code(&res).as_deref(), Some("6000"), "want Unauthorized, got {:?}", res.err());
    collect_fees(&mut fx, &buyer_b, 87, 0).unwrap();
}

/// #7 composite ratio oracle (ETH/USD = ETH/BTC x BTC/USD).
///
/// Fixture prices (all exponent -8):
///   BTC/USD $60,000  -> 6_000_000_000_000
///   ETH/BTC 0.05     -> 5_000_000 (conf 100_000 = 2%, inside the 5% bound)
///   synth ETH/USD $3,000 -> 300_000_000_000 (3,000 x 10^8)
const BTC_PRICE_60K: i64 = 6_000_000_000_000;
const ETH_BTC_PRICE_005: i64 = 5_000_000;
const ETH_BTC_CONF: u64 = 100_000;
const SYNTH_PRICE_3000: i64 = 300_000_000_000;
/// $2,900 at exponent -8 (synth $3,000 wins YES).
const THRESHOLD_2900: i64 = 290_000_000_000;
/// $3,100 at exponent -8 (synth $3,000 wins NO).
const THRESHOLD_3100: i64 = 310_000_000_000;

fn quote_feed_account() -> Pubkey {
    audit_market::constants::ETH_BTC_FEED_ACCOUNT
}

/// Set the ETH/BTC quote leg to 0.05 BTC, fresh at `publish_time`.
fn set_quote_feed(svm: &mut LiteSVM, publish_time: i64) {
    set_pyth_feed_full(
        svm,
        &quote_feed_account(),
        ETH_BTC_FEED_ID,
        ETH_BTC_PRICE_005,
        publish_time,
        -8,
        ETH_BTC_CONF,
    );
}

/// Set the BTC/USD base leg to $60,000, fresh at `publish_time`.
fn set_btc_feed(svm: &mut LiteSVM, feed: &Pubkey, publish_time: i64) {
    set_pyth_feed_with(svm, feed, BTC_FEED_ID, BTC_PRICE_60K, publish_time, -8);
}

#[test]
fn test_composite_eth_resolve_yes_and_claim() {
    let mut fx = setup_btc(100, 0, THRESHOLD_2900, 1_000);
    let creator = fx.creator.clone();
    let buyer_a = fx.buyer_a.clone();
    let buyer_b = fx.buyer_b.clone();
    let feed = fx.feed;

    // Bind the quote leg before any buy.
    set_quote_feed(&mut fx.svm, T0);
    let res = init_composite_feed(&mut fx, &creator, 100, quote_feed_account(), quote_feed_account());
    assert!(res.is_ok(), "init_composite_feed failed: {:?}", res.err());
    let record = get_composite_feed(&fx.svm, &fx.market);
    assert_eq!(record.market, fx.market);
    assert_eq!(record.quote_feed, quote_feed_account());

    buy(&mut fx, &buyer_a, audit_market::state::Side::Yes, 1_000_000_000, 100, 0).unwrap();
    buy(&mut fx, &buyer_b, audit_market::state::Side::No, 1_000_000_000, 100, 0).unwrap();

    // Past end; both legs fresh: synth $3,000 >= $2,900 -> YES wins.
    set_clock(&mut fx.svm, T0 + 2_000);
    set_btc_feed(&mut fx.svm, &feed, T0 + 2_000);
    set_quote_feed(&mut fx.svm, T0 + 2_000);
    let market = fx.market;
    let res = resolve_with(
        &mut fx,
        &creator,
        100,
        0,
        &composite_feed_pda(&market),
        quote_feed_account(),
    );
    assert!(res.is_ok(), "composite resolve failed: {:?}", res.err());

    let m = get_market(&fx.svm, &fx.market);
    assert_eq!(m.status, audit_market::state::MarketStatus::ResolvedYes);

    // Winner claims the whole pool (2 SOL).
    let before = fx.svm.get_account(&buyer_a.pubkey()).unwrap().lamports;
    let res = claim(&mut fx, &buyer_a, 100, 0);
    assert!(res.is_ok(), "claim failed: {:?}", res.err());
    let after = fx.svm.get_account(&buyer_a.pubkey()).unwrap().lamports;
    assert_eq!(after - before, 2_000_000_000 - 5_000);

    // Audit log: create, 2 seed buys, buy YES, buy NO, resolve
    // (kind 2, SYNTH price at exponent -8 — no new kind), claim.
    let log = get_log(&fx.svm, &fx.log);
    assert_eq!(log.entry_count, 7);
    let kinds: Vec<u8> = log.entries.iter().map(|e| e.kind).collect();
    assert_eq!(kinds, vec![0, 1, 1, 1, 1, 2, 3]);
    assert_eq!(log.entries[5].price, SYNTH_PRICE_3000);
    assert_eq!(log.entries[5].side, 1);
    assert_eq!(log.entries[6].amount, 2_000_000_000);
}

#[test]
fn test_composite_eth_resolve_no() {
    let mut fx = setup_btc(101, 0, THRESHOLD_3100, 1_000);
    let creator = fx.creator.clone();
    let buyer_a = fx.buyer_a.clone();
    let buyer_b = fx.buyer_b.clone();
    let feed = fx.feed;

    set_quote_feed(&mut fx.svm, T0);
    init_composite_feed(&mut fx, &creator, 101, quote_feed_account(), quote_feed_account()).unwrap();
    buy(&mut fx, &buyer_a, audit_market::state::Side::Yes, 1_000_000_000, 101, 0).unwrap();
    buy(&mut fx, &buyer_b, audit_market::state::Side::No, 1_000_000_000, 101, 0).unwrap();

    // Synth $3,000 < $3,100 -> NO wins.
    set_clock(&mut fx.svm, T0 + 2_000);
    set_btc_feed(&mut fx.svm, &feed, T0 + 2_000);
    set_quote_feed(&mut fx.svm, T0 + 2_000);
    let market = fx.market;
    let res = resolve_with(
        &mut fx,
        &creator,
        101,
        0,
        &composite_feed_pda(&market),
        quote_feed_account(),
    );
    assert!(res.is_ok(), "composite resolve failed: {:?}", res.err());
    assert_eq!(
        get_market(&fx.svm, &fx.market).status,
        audit_market::state::MarketStatus::ResolvedNo
    );
}

#[test]
fn test_composite_legacy_btc_resolve_still_works() {
    // Regression: a BTC market with NO composite record resolves on
    // its plain base feed, exactly as before #7 — the two new resolve
    // accounts must not change the legacy path.
    // $59,000 at exponent -8 = 5_900_000_000_000.
    let mut fx = setup_btc(102, 0, 5_900_000_000_000, 1_000);
    let creator = fx.creator.clone();
    let buyer_a = fx.buyer_a.clone();
    let buyer_b = fx.buyer_b.clone();
    let feed = fx.feed;

    buy(&mut fx, &buyer_a, audit_market::state::Side::Yes, 1_000_000_000, 102, 0).unwrap();
    buy(&mut fx, &buyer_b, audit_market::state::Side::No, 1_000_000_000, 102, 0).unwrap();

    // BTC $60,000 >= $59,000 -> YES wins, on the base leg alone.
    set_clock(&mut fx.svm, T0 + 2_000);
    set_btc_feed(&mut fx.svm, &feed, T0 + 2_000);
    let res = resolve(&mut fx, &creator, 102, 0);
    assert!(res.is_ok(), "legacy BTC resolve failed: {:?}", res.err());
    assert_eq!(
        get_market(&fx.svm, &fx.market).status,
        audit_market::state::MarketStatus::ResolvedYes
    );
    let log = get_log(&fx.svm, &fx.log);
    assert_eq!(log.entries[5].price, BTC_PRICE_60K);
    assert_eq!(log.entries[5].kind, 2);
}

#[test]
fn test_composite_init_rejects() {
    // (a) Quote leg not on the quote allowlist (SOL/USD account as
    // the quote leg) -> 6039 QuoteFeedNotAllowlisted.
    let mut fx = setup_btc(110, 0, THRESHOLD_2900, 1_000);
    let creator = fx.creator.clone();
    let sol_feed = audit_market::constants::SOL_USD_FEED_ACCOUNT;
    set_pyth_feed(&mut fx.svm, &sol_feed, TEST_PRICE, T0);
    let res = init_composite_feed(&mut fx, &creator, 110, sol_feed, sol_feed);
    assert!(res.is_err(), "SOL/USD quote leg must fail");
    assert_eq!(err_code(&res).as_deref(), Some("6039"), "want QuoteFeedNotAllowlisted, got {:?}", res.err());

    // (b) Quote leg with the wrong exponent (-7) -> 6040.
    let mut fx = setup_btc(111, 0, THRESHOLD_2900, 1_000);
    let creator = fx.creator.clone();
    set_pyth_feed_full(&mut fx.svm, &quote_feed_account(), ETH_BTC_FEED_ID, ETH_BTC_PRICE_005, T0, -7, ETH_BTC_CONF);
    let res = init_composite_feed(&mut fx, &creator, 111, quote_feed_account(), quote_feed_account());
    assert!(res.is_err(), "wrong-exponent quote leg must fail");
    assert_eq!(err_code(&res).as_deref(), Some("6040"), "want QuoteFeedExponentMismatch, got {:?}", res.err());

    // (c) Wrong pair: SOL/USD base + ETH/BTC quote -> 6038.
    let mut fx = setup(112, 0, THRESHOLD_70, 1_000);
    let creator = fx.creator.clone();
    set_quote_feed(&mut fx.svm, T0);
    let res = init_composite_feed(&mut fx, &creator, 112, quote_feed_account(), quote_feed_account());
    assert!(res.is_err(), "SOL base + ETH/BTC quote must fail");
    assert_eq!(err_code(&res).as_deref(), Some("6038"), "want InvalidCompositePair, got {:?}", res.err());

    // (d) Init by a non-creator -> 6000 Unauthorized.
    let mut fx = setup_btc(113, 0, THRESHOLD_2900, 1_000);
    let buyer_a = fx.buyer_a.clone();
    set_quote_feed(&mut fx.svm, T0);
    let res = init_composite_feed(&mut fx, &buyer_a, 113, quote_feed_account(), quote_feed_account());
    assert!(res.is_err(), "non-creator init must fail");
    assert_eq!(err_code(&res).as_deref(), Some("6000"), "want Unauthorized, got {:?}", res.err());

    // (e) Init after the first buy -> 6041 CompositeFeedLocked.
    let mut fx = setup_btc(114, 0, THRESHOLD_2900, 1_000);
    let creator = fx.creator.clone();
    let buyer_a = fx.buyer_a.clone();
    set_quote_feed(&mut fx.svm, T0);
    buy(&mut fx, &buyer_a, audit_market::state::Side::Yes, 1_000_000_000, 114, 0).unwrap();
    let res = init_composite_feed(&mut fx, &creator, 114, quote_feed_account(), quote_feed_account());
    assert!(res.is_err(), "init after first buy must fail");
    assert_eq!(err_code(&res).as_deref(), Some("6041"), "want CompositeFeedLocked, got {:?}", res.err());

    // (f) Stale quote leg at init -> 6019 PythPriceStale (this is the
    // live devnet state: ETH/BTC last published 2024-05-06).
    let mut fx = setup_btc(115, 0, THRESHOLD_2900, 1_000);
    let creator = fx.creator.clone();
    set_pyth_feed_full(&mut fx.svm, &quote_feed_account(), ETH_BTC_FEED_ID, ETH_BTC_PRICE_005, T0 - 10_000, -8, ETH_BTC_CONF);
    let res = init_composite_feed(&mut fx, &creator, 115, quote_feed_account(), quote_feed_account());
    assert!(res.is_err(), "stale quote leg must fail at init");
    assert_eq!(err_code(&res).as_deref(), Some("6019"), "want PythPriceStale, got {:?}", res.err());
}

#[test]
fn test_composite_resolve_rejects() {
    // (a) Stale quote leg at resolve -> 6019 PythPriceStale.
    let mut fx = setup_btc(120, 0, THRESHOLD_2900, 1_000);
    let creator = fx.creator.clone();
    let buyer_a = fx.buyer_a.clone();
    let buyer_b = fx.buyer_b.clone();
    let feed = fx.feed;
    set_quote_feed(&mut fx.svm, T0);
    init_composite_feed(&mut fx, &creator, 120, quote_feed_account(), quote_feed_account()).unwrap();
    buy(&mut fx, &buyer_a, audit_market::state::Side::Yes, 1_000_000_000, 120, 0).unwrap();
    buy(&mut fx, &buyer_b, audit_market::state::Side::No, 1_000_000_000, 120, 0).unwrap();
    set_clock(&mut fx.svm, T0 + 2_000);
    set_btc_feed(&mut fx.svm, &feed, T0 + 2_000);
    set_quote_feed(&mut fx.svm, T0 - 2_000); // quote 4000s old: past the 3600s freshness bound
    let market = fx.market;
    let res = resolve_with(&mut fx, &creator, 120, 0, &composite_feed_pda(&market), quote_feed_account());
    assert!(res.is_err(), "stale quote leg must fail resolve");
    assert_eq!(err_code(&res).as_deref(), Some("6019"), "want PythPriceStale, got {:?}", res.err());

    // (b) Stale base leg at resolve -> 6019 PythPriceStale.
    let mut fx = setup_btc(121, 0, THRESHOLD_2900, 1_000);
    let creator = fx.creator.clone();
    let buyer_a = fx.buyer_a.clone();
    let buyer_b = fx.buyer_b.clone();
    let feed = fx.feed;
    set_quote_feed(&mut fx.svm, T0);
    init_composite_feed(&mut fx, &creator, 121, quote_feed_account(), quote_feed_account()).unwrap();
    buy(&mut fx, &buyer_a, audit_market::state::Side::Yes, 1_000_000_000, 121, 0).unwrap();
    buy(&mut fx, &buyer_b, audit_market::state::Side::No, 1_000_000_000, 121, 0).unwrap();
    set_clock(&mut fx.svm, T0 + 2_000);
    set_btc_feed(&mut fx.svm, &feed, T0 - 2_000); // base 4000s old: past the 3600s freshness bound
    set_quote_feed(&mut fx.svm, T0 + 2_000);
    let market = fx.market;
    let res = resolve_with(&mut fx, &creator, 121, 0, &composite_feed_pda(&market), quote_feed_account());
    assert!(res.is_err(), "stale base leg must fail resolve");
    assert_eq!(err_code(&res).as_deref(), Some("6019"), "want PythPriceStale, got {:?}", res.err());

    // (c) Quote account swapped at resolve (a different account than
    // the recorded one) -> 6018 PythBadFeed.
    let mut fx = setup_btc(122, 0, THRESHOLD_2900, 1_000);
    let creator = fx.creator.clone();
    let buyer_a = fx.buyer_a.clone();
    let buyer_b = fx.buyer_b.clone();
    let feed = fx.feed;
    set_quote_feed(&mut fx.svm, T0);
    init_composite_feed(&mut fx, &creator, 122, quote_feed_account(), quote_feed_account()).unwrap();
    buy(&mut fx, &buyer_a, audit_market::state::Side::Yes, 1_000_000_000, 122, 0).unwrap();
    buy(&mut fx, &buyer_b, audit_market::state::Side::No, 1_000_000_000, 122, 0).unwrap();
    set_clock(&mut fx.svm, T0 + 2_000);
    set_btc_feed(&mut fx.svm, &feed, T0 + 2_000);
    set_quote_feed(&mut fx.svm, T0 + 2_000);
    let other_feed = audit_market::constants::SOL_USD_FEED_ACCOUNT;
    set_pyth_feed(&mut fx.svm, &other_feed, TEST_PRICE, T0 + 2_000);
    let market = fx.market;
    let res = resolve_with(&mut fx, &creator, 122, 0, &composite_feed_pda(&market), other_feed);
    assert!(res.is_err(), "swapped quote account must fail resolve");
    assert_eq!(err_code(&res).as_deref(), Some("6018"), "want PythBadFeed, got {:?}", res.err());

    // (d) Quote leg fresh but published past the settle window
    // (end + 24h) -> 6029 SettleWindowMissed. Clock sits inside the
    // window (end + 86390s); the quote publishes at end + 86450s —
    // within the 60s future tolerance, so freshness passes, but the
    // publish time itself is past the window.
    let mut fx = setup_btc(123, 0, THRESHOLD_2900, 1_000);
    let creator = fx.creator.clone();
    let buyer_a = fx.buyer_a.clone();
    let buyer_b = fx.buyer_b.clone();
    let feed = fx.feed;
    set_quote_feed(&mut fx.svm, T0);
    init_composite_feed(&mut fx, &creator, 123, quote_feed_account(), quote_feed_account()).unwrap();
    buy(&mut fx, &buyer_a, audit_market::state::Side::Yes, 1_000_000_000, 123, 0).unwrap();
    buy(&mut fx, &buyer_b, audit_market::state::Side::No, 1_000_000_000, 123, 0).unwrap();
    // end = T0 + 1000; latest = end + 86400 = T0 + 87400.
    set_clock(&mut fx.svm, T0 + 87_390);
    set_btc_feed(&mut fx.svm, &feed, T0 + 87_390);
    set_quote_feed(&mut fx.svm, T0 + 87_450);
    let market = fx.market;
    let res = resolve_with(&mut fx, &creator, 123, 0, &composite_feed_pda(&market), quote_feed_account());
    assert!(res.is_err(), "quote past the settle window must fail resolve");
    assert_eq!(err_code(&res).as_deref(), Some("6029"), "want SettleWindowMissed, got {:?}", res.err());
}

#[test]
fn test_f1_composite_market_resolve_with_dummy_composite_feed_fails() {
    // F1 regression (Cemong, High, latent): before the fix, resolve
    // failed OPEN — a dummy composite_feed made composite_quote_feed
    // return None and the market settled on the plain BTC/USD path,
    // so a composite ETH market (threshold ~$3k) settled on raw
    // BTC/USD (~$60k) and YES won almost always. Now the seeds pin
    // rejects any account that is not THE canonical PDA for this
    // market (Anchor ConstraintSeeds), before the handler runs.
    // Without the fix this test would PASS the resolve (YES on raw
    // BTC/USD) — the failure IS the regression proof.
    let mut fx = setup_btc(130, 0, THRESHOLD_2900, 1_000);
    let creator = fx.creator.clone();
    let buyer_a = fx.buyer_a.clone();
    let buyer_b = fx.buyer_b.clone();
    let feed = fx.feed;
    set_quote_feed(&mut fx.svm, T0);
    init_composite_feed(&mut fx, &creator, 130, quote_feed_account(), quote_feed_account()).unwrap();
    buy(&mut fx, &buyer_a, audit_market::state::Side::Yes, 1_000_000_000, 130, 0).unwrap();
    buy(&mut fx, &buyer_b, audit_market::state::Side::No, 1_000_000_000, 130, 0).unwrap();
    set_clock(&mut fx.svm, T0 + 2_000);
    set_btc_feed(&mut fx.svm, &feed, T0 + 2_000);
    set_quote_feed(&mut fx.svm, T0 + 2_000);
    let res = resolve_with(
        &mut fx,
        &creator,
        130,
        0,
        &Keypair::new().pubkey(),
        quote_feed_account(),
    );
    assert!(res.is_err(), "resolve with a dummy composite_feed must fail");
    assert_eq!(err_code(&res).as_deref(), Some("2006"), "want ConstraintSeeds, got {:?}", res.err());
    assert_eq!(
        get_market(&fx.svm, &fx.market).status,
        audit_market::state::MarketStatus::Open,
        "a rejected resolve must leave the market open"
    );
}

#[test]
fn test_f1_plain_market_resolves_with_empty_composite_pda() {
    // F1 companion: the seeds pin must NOT break plain markets. The
    // composite PDA does not exist (no record was ever created) and
    // the market still resolves on its plain base feed.
    let mut fx = setup_btc(131, 0, 5_900_000_000_000, 1_000);
    let creator = fx.creator.clone();
    let buyer_a = fx.buyer_a.clone();
    let buyer_b = fx.buyer_b.clone();
    let feed = fx.feed;
    assert!(fx.svm.get_account(&composite_feed_pda(&fx.market)).is_none(), "no composite record exists");
    buy(&mut fx, &buyer_a, audit_market::state::Side::Yes, 1_000_000_000, 131, 0).unwrap();
    buy(&mut fx, &buyer_b, audit_market::state::Side::No, 1_000_000_000, 131, 0).unwrap();
    set_clock(&mut fx.svm, T0 + 2_000);
    set_btc_feed(&mut fx.svm, &feed, T0 + 2_000);
    let res = resolve(&mut fx, &creator, 131, 0);
    assert!(res.is_ok(), "plain market with an empty composite PDA must resolve: {:?}", res.err());
    assert_eq!(
        get_market(&fx.svm, &fx.market).status,
        audit_market::state::MarketStatus::ResolvedYes
    );
}

#[test]
fn test_f3_composite_resolve_rejects_combined_conf_above_500bps() {
    // F3 (Cemong): each leg is inside its own 5% bound (both at
    // 4%), but the synthesis is ~8% uncertain — the combined
    // confidence must fail with 6021 PythConfidenceTooWide.
    let mut fx = setup_btc(133, 0, THRESHOLD_2900, 1_000);
    let creator = fx.creator.clone();
    let buyer_a = fx.buyer_a.clone();
    let buyer_b = fx.buyer_b.clone();
    let feed = fx.feed;
    set_quote_feed(&mut fx.svm, T0);
    init_composite_feed(&mut fx, &creator, 133, quote_feed_account(), quote_feed_account()).unwrap();
    buy(&mut fx, &buyer_a, audit_market::state::Side::Yes, 1_000_000_000, 133, 0).unwrap();
    buy(&mut fx, &buyer_b, audit_market::state::Side::No, 1_000_000_000, 133, 0).unwrap();
    set_clock(&mut fx.svm, T0 + 2_000);
    // Base $60k at 4% conf, quote 0.05 at 4% conf: combined 800 bps.
    set_pyth_feed_full(&mut fx.svm, &feed, BTC_FEED_ID, BTC_PRICE_60K, T0 + 2_000, -8, 240_000_000_000);
    set_pyth_feed_full(&mut fx.svm, &quote_feed_account(), ETH_BTC_FEED_ID, ETH_BTC_PRICE_005, T0 + 2_000, -8, 200_000);
    let market = fx.market;
    let res = resolve_with(&mut fx, &creator, 133, 0, &composite_feed_pda(&market), quote_feed_account());
    assert!(res.is_err(), "combined conf of 800 bps must fail resolve");
    assert_eq!(err_code(&res).as_deref(), Some("6021"), "want PythConfidenceTooWide, got {:?}", res.err());
}

#[test]
fn test_f3_composite_resolve_accepts_combined_conf_at_400bps() {
    // F3 companion: both legs at 2% — combined 400 bps, inside the
    // 500 bps bar — resolves YES on the $3,000 synthesis.
    let mut fx = setup_btc(134, 0, THRESHOLD_2900, 1_000);
    let creator = fx.creator.clone();
    let buyer_a = fx.buyer_a.clone();
    let buyer_b = fx.buyer_b.clone();
    let feed = fx.feed;
    set_quote_feed(&mut fx.svm, T0);
    init_composite_feed(&mut fx, &creator, 134, quote_feed_account(), quote_feed_account()).unwrap();
    buy(&mut fx, &buyer_a, audit_market::state::Side::Yes, 1_000_000_000, 134, 0).unwrap();
    buy(&mut fx, &buyer_b, audit_market::state::Side::No, 1_000_000_000, 134, 0).unwrap();
    set_clock(&mut fx.svm, T0 + 2_000);
    // Base $60k at 2% conf, quote 0.05 at 2% conf: combined 400 bps.
    set_pyth_feed_full(&mut fx.svm, &feed, BTC_FEED_ID, BTC_PRICE_60K, T0 + 2_000, -8, 120_000_000_000);
    set_pyth_feed_full(&mut fx.svm, &quote_feed_account(), ETH_BTC_FEED_ID, ETH_BTC_PRICE_005, T0 + 2_000, -8, 100_000);
    let market = fx.market;
    let res = resolve_with(&mut fx, &creator, 134, 0, &composite_feed_pda(&market), quote_feed_account());
    assert!(res.is_ok(), "combined conf of 400 bps must resolve: {:?}", res.err());
    assert_eq!(
        get_market(&fx.svm, &fx.market).status,
        audit_market::state::MarketStatus::ResolvedYes
    );
}

/// Self-audit #3 regression tests (2026-11-28). Each test pins one
/// fix from SELF-AUDIT-3-2026-11-28.md; the pre-fix behaviour is
/// stated in the comment so a future regression reads as a
/// re-introduction, not a new failure.

#[test]
fn test_a3_l1_combined_conf_500_5bps_fails() {
    // A3-L1: legs at 2.5025% each — true combined confidence 500.5
    // bps. The old floor division computed 500 and RESOLVED; the
    // ceiling division must compute 501 and fail with 6021, and the
    // market must stay Open.
    let mut fx = setup_btc(135, 0, THRESHOLD_2900, 1_000);
    let creator = fx.creator.clone();
    let buyer_a = fx.buyer_a.clone();
    let buyer_b = fx.buyer_b.clone();
    let feed = fx.feed;
    set_quote_feed(&mut fx.svm, T0);
    init_composite_feed(&mut fx, &creator, 135, quote_feed_account(), quote_feed_account()).unwrap();
    buy(&mut fx, &buyer_a, audit_market::state::Side::Yes, 1_000_000_000, 135, 0).unwrap();
    buy(&mut fx, &buyer_b, audit_market::state::Side::No, 1_000_000_000, 135, 0).unwrap();
    set_clock(&mut fx.svm, T0 + 2_000);
    // Base $60k at 2.5025% conf, quote 0.05 at 2.5025% conf.
    set_pyth_feed_full(&mut fx.svm, &feed, BTC_FEED_ID, BTC_PRICE_60K, T0 + 2_000, -8, 150_150_000_000);
    set_pyth_feed_full(&mut fx.svm, &quote_feed_account(), ETH_BTC_FEED_ID, ETH_BTC_PRICE_005, T0 + 2_000, -8, 125_125);
    let market = fx.market;
    let res = resolve_with(&mut fx, &creator, 135, 0, &composite_feed_pda(&market), quote_feed_account());
    assert!(res.is_err(), "combined conf of 500.5 bps must fail resolve");
    assert_eq!(err_code(&res).as_deref(), Some("6021"), "want PythConfidenceTooWide, got {:?}", res.err());
    assert_eq!(
        get_market(&fx.svm, &fx.market).status,
        audit_market::state::MarketStatus::Open
    );
}

#[test]
fn test_a3_l1_combined_conf_exactly_500bps_resolves() {
    // A3-L1 companion: legs at exactly 2.5% each — true combined
    // 500 bps, exactly at the bar. The ceiling must NOT over-reject:
    // 500 <= 500 resolves YES on the $3,000 synthesis.
    let mut fx = setup_btc(136, 0, THRESHOLD_2900, 1_000);
    let creator = fx.creator.clone();
    let buyer_a = fx.buyer_a.clone();
    let buyer_b = fx.buyer_b.clone();
    let feed = fx.feed;
    set_quote_feed(&mut fx.svm, T0);
    init_composite_feed(&mut fx, &creator, 136, quote_feed_account(), quote_feed_account()).unwrap();
    buy(&mut fx, &buyer_a, audit_market::state::Side::Yes, 1_000_000_000, 136, 0).unwrap();
    buy(&mut fx, &buyer_b, audit_market::state::Side::No, 1_000_000_000, 136, 0).unwrap();
    set_clock(&mut fx.svm, T0 + 2_000);
    // Base $60k at 2.5% conf, quote 0.05 at 2.5% conf.
    set_pyth_feed_full(&mut fx.svm, &feed, BTC_FEED_ID, BTC_PRICE_60K, T0 + 2_000, -8, 150_000_000_000);
    set_pyth_feed_full(&mut fx.svm, &quote_feed_account(), ETH_BTC_FEED_ID, ETH_BTC_PRICE_005, T0 + 2_000, -8, 125_000);
    let market = fx.market;
    let res = resolve_with(&mut fx, &creator, 136, 0, &composite_feed_pda(&market), quote_feed_account());
    assert!(res.is_ok(), "combined conf of exactly 500 bps must resolve: {:?}", res.err());
    assert_eq!(
        get_market(&fx.svm, &fx.market).status,
        audit_market::state::MarketStatus::ResolvedYes
    );
}

#[test]
fn test_a3_l2_create_rejects_noncanonical_shard_account() {
    // A3-L2: a random fresh pubkey holding genuine BTC feed-id data
    // (the audit's proof account) must be rejected at creation with
    // PythBadFeed (6018) — only the canonical PDA [shard 1, feed_id]
    // under the push-oracle program is accepted. Pre-fix this
    // creation SUCCEEDED.
    let (mut svm, creator, _buyer_a, _buyer_b) = fresh_svm();
    let shard_account = Keypair::new().pubkey();
    set_pyth_feed_with(&mut svm, &shard_account, BTC_FEED_ID, BTC_PRICE_60K, T0, -8);
    let res = create_market_with(&mut svm, &creator, 201, shard_account, shard_account, 1_000);
    assert!(res.is_err(), "non-canonical shard account must be rejected at creation");
    assert_eq!(err_code(&res).as_deref(), Some("6018"), "want PythBadFeed, got {:?}", res.err());
    // No market account was created.
    let market = market_pda(&creator.pubkey(), 201);
    assert!(svm.get_account(&market).is_none(), "rejected creation must not leave a market account");
}

#[test]
fn test_a3_i1_sweep_no_winner_clamps_to_true_remainder() {
    // A3-I1: a forged ResolvedYes market with total_winning == 0,
    // pools FIELD 40,000,000, but only rent + 26,666,667 lamports
    // (the audit slice-1 forge). Pre-fix the sweep failed 6035
    // InsufficientMarketBalance forever and stranded the funds; with
    // the F2 clamp it sweeps the true remainder, zeroes the fields,
    // and leaves exactly rent behind.
    let (mut svm, creator, buyer_a, buyer_b) = fresh_svm();
    let market_id = 202u64;
    let rent = 2_895_360u64; // LiteSVM rent for a 288-byte Market account
    let market = forge_market(
        &mut svm,
        &creator.pubkey(),
        market_id,
        T0 + 1_000,
        0,
        1, // MarketStatus::ResolvedYes
        0, // total_yes_shares
        0, // total_no_shares
        40_000_000, // yes_pool (overstated field)
        0, // no_pool
        0, // fees_collected
        0, // total_paid_out
        0, // claimed_winning_shares
        rent + 26_666_667,
    );
    let log = forge_log_page(&mut svm, &market, 0, &[(0, 0, creator.pubkey(), 0, 0)]);
    let feed = audit_market::constants::SOL_USD_FEED_ACCOUNT;
    let mut fx = Fixture { svm, creator, buyer_a, buyer_b, market, log, feed };
    let authority = fx.creator.clone();
    let balance_before = fx.svm.get_account(&authority.pubkey()).unwrap().lamports;
    let res = sweep_no_winner(&mut fx, &authority, market_id, 0);
    assert!(res.is_ok(), "clamped sweep must succeed: {:?}", res.err());
    let m = get_market(&fx.svm, &fx.market);
    assert_eq!(m.yes_pool, 0);
    assert_eq!(m.no_pool, 0);
    assert_eq!(m.total_paid_out, 26_666_667);
    assert_eq!(fx.svm.get_account(&fx.market).unwrap().lamports, rent);
    let log_after = get_log(&fx.svm, &fx.log);
    assert_eq!(log_after.entry_count, 2);
    assert_eq!(log_after.entries[1].kind, 5);
    assert_eq!(log_after.entries[1].amount, 26_666_667);
    let balance_after = fx.svm.get_account(&authority.pubkey()).unwrap().lamports;
    assert!(balance_after > balance_before, "authority must receive the swept remainder");
}

#[test]
fn test_a3_i4_claim_rejects_mismatched_stored_owner() {
    // A3-I4: a position whose PDA belongs to buyer_a but whose
    // STORED owner is buyer_b must not pay buyer_a. The PDA seeds
    // alone would have let this claim through pre-fix (only this
    // program can write the account, so the state is unreachable
    // via the program — the check is defense-in-depth, proven here
    // by forging the stored field directly).
    let mut fx = setup(140, 100, THRESHOLD_70, 1_000);
    let buyer_a = fx.buyer_a.clone();
    let buyer_b = fx.buyer_b.clone();
    let creator = fx.creator.clone();
    buy(&mut fx, &buyer_a, audit_market::state::Side::Yes, 1_000_000_000, 140, 0).unwrap();
    set_clock(&mut fx.svm, T0 + 2_000);
    set_pyth_feed(&mut fx.svm, &fx.feed, TEST_PRICE, T0 + 2_000);
    resolve(&mut fx, &creator, 140, 0).unwrap();
    assert_eq!(
        get_market(&fx.svm, &fx.market).status,
        audit_market::state::MarketStatus::ResolvedYes
    );
    // Overwrite buyer_a's position with stored owner = buyer_b
    // (same PDA, same 99 YES shares, unclaimed).
    let (pos, bump) = Pubkey::find_program_address(
        &[b"position", fx.market.as_ref(), buyer_a.pubkey().as_ref()],
        &program_id(),
    );
    let mut data = Vec::new();
    data.extend_from_slice(&audit_market::state::Position::DISCRIMINATOR);
    data.extend_from_slice(buyer_b.pubkey().as_ref());
    data.extend_from_slice(fx.market.as_ref());
    data.extend_from_slice(&99u64.to_le_bytes());
    data.extend_from_slice(&0u64.to_le_bytes());
    data.push(0u8);
    data.push(bump);
    assert_eq!(data.len(), 90, "Position account is 90 bytes");
    fx.svm
        .set_account(
            pos,
            Account { lamports: 1_517_280, data, owner: program_id(), executable: false, rent_epoch: 0 },
        )
        .unwrap();
    let res = claim(&mut fx, &buyer_a, 140, 0);
    assert!(res.is_err(), "claim with a mismatched stored owner must fail");
    assert_eq!(err_code(&res).as_deref(), Some("6000"), "want Unauthorized, got {:?}", res.err());
    // Positive control: the same position with the stored owner
    // restored to buyer_a claims fine.
    let mut data = Vec::new();
    data.extend_from_slice(&audit_market::state::Position::DISCRIMINATOR);
    data.extend_from_slice(buyer_a.pubkey().as_ref());
    data.extend_from_slice(fx.market.as_ref());
    data.extend_from_slice(&99u64.to_le_bytes());
    data.extend_from_slice(&0u64.to_le_bytes());
    data.push(0u8);
    data.push(bump);
    fx.svm
        .set_account(
            pos,
            Account { lamports: 1_517_280, data, owner: program_id(), executable: false, rent_epoch: 0 },
        )
        .unwrap();
    let res = claim(&mut fx, &buyer_a, 140, 0);
    assert!(res.is_ok(), "claim with the matching stored owner must succeed: {:?}", res.err());
}

#[test]
fn test_a3_i7_init_rejects_stale_base_leg() {
    // A3-I7: init_composite_feed with a STALE base leg (BTC publish
    // T0-10_000) and a FRESH quote leg must fail with PythPriceStale
    // (6019) — pre-fix init succeeded and locked the market onto
    // the composite path with a dead base leg. No record is created.
    let mut fx = setup_btc(141, 0, THRESHOLD_2900, 1_000);
    let creator = fx.creator.clone();
    let feed = fx.feed;
    set_pyth_feed_with(&mut fx.svm, &feed, BTC_FEED_ID, BTC_PRICE_60K, T0 - 10_000, -8);
    set_quote_feed(&mut fx.svm, T0);
    let res = init_composite_feed(&mut fx, &creator, 141, quote_feed_account(), quote_feed_account());
    assert!(res.is_err(), "init with a stale base leg must fail");
    assert_eq!(err_code(&res).as_deref(), Some("6019"), "want PythPriceStale, got {:?}", res.err());
    assert!(
        fx.svm.get_account(&composite_feed_pda(&fx.market)).is_none(),
        "failed init must not leave a composite record"
    );
}

#[test]
fn test_a3_i9_append_rejects_entry_count_desync() {
    // A3-I9: a log page whose stored entry_count (5) disagrees with
    // its vec length (1) must refuse the next append with
    // InvalidAuditLogPage (6023) instead of appending onto a
    // desynced log.
    let mut fx = setup(142, 100, THRESHOLD_70, 1_000);
    let mut log_account = fx.svm.get_account(&fx.log).unwrap();
    // AuditLog layout: discriminator 8 | market 32 | entry_count u64
    // at offset 40 | bump 1 | vec len u32 at offset 49.
    log_account.data[40..48].copy_from_slice(&5u64.to_le_bytes());
    fx.svm.set_account(fx.log, log_account).unwrap();
    let buyer = fx.buyer_a.clone();
    let res = buy(&mut fx, &buyer, audit_market::state::Side::Yes, 1_000_000_000, 142, 0);
    assert!(res.is_err(), "append onto a desynced log must fail");
    assert_eq!(err_code(&res).as_deref(), Some("6023"), "want InvalidAuditLogPage, got {:?}", res.err());
}

/* ------------------------------------------------------------------ */
/* Feature C: creator seeds both sides at market creation            */
/* ------------------------------------------------------------------ */

#[test]
fn test_creator_seed_both_sides() {
    // C: at creation the creator automatically holds 10 shares on
    // BOTH sides, paid for in the create tx. Fee 0: the seed costs
    // exactly 0.2 SOL (0.1 per side); the two seed buys are ordinary
    // kind-1 log entries, so the replay identity still holds.
    let mut fx = setup(150, 0, THRESHOLD_70, 1_000);
    let creator = fx.creator.clone();
    let seed = audit_market::constants::CREATOR_SEED_SHARES_PER_SIDE;
    assert_eq!(seed, 10);

    let pos = get_position(&fx.svm, &position_pda(&fx.market, &creator.pubkey()));
    assert_eq!(pos.owner, creator.pubkey());
    assert_eq!(pos.market, fx.market);
    assert_eq!(pos.yes_shares, 10, "creator holds 10 seeded YES shares");
    assert_eq!(pos.no_shares, 10, "creator holds 10 seeded NO shares");
    assert!(!pos.claimed);

    let m = get_market(&fx.svm, &fx.market);
    assert_eq!(m.total_yes_shares, 10);
    assert_eq!(m.total_no_shares, 10);
    assert_eq!(m.yes_pool, 100_000_000);
    assert_eq!(m.no_pool, 100_000_000);
    assert_eq!(m.fees_collected, 0);
    assert_eq!(m.total_paid_out, 0);

    let log = get_log(&fx.svm, &fx.log);
    assert_eq!(log.entry_count, 3);
    let kinds: Vec<u8> = log.entries.iter().map(|e| e.kind).collect();
    assert_eq!(kinds, vec![0, 1, 1]);
    assert_eq!(log.entries[1].amount, 100_000_000, "seed YES buy gross");
    assert_eq!(log.entries[1].side, 1);
    assert_eq!(log.entries[1].actor, creator.pubkey());
    assert_eq!(log.entries[2].amount, 100_000_000, "seed NO buy gross");
    assert_eq!(log.entries[2].side, 2); // Side encoding: 1 = YES, 2 = NO
    assert_eq!(log.entries[2].actor, creator.pubkey());
    assert_eq!(log.entries[2].seq, 2);

    // Exact creator cost: 10 SOL airdrop minus the market + log +
    // position rents, the 0.2 SOL seed, and the 5,000-lamport tx fee.
    let market_lamports = fx.svm.get_account(&fx.market).unwrap().lamports;
    let log_lamports = fx.svm.get_account(&fx.log).unwrap().lamports;
    let pos_lamports = fx
        .svm
        .get_account(&position_pda(&fx.market, &creator.pubkey()))
        .unwrap()
        .lamports;
    let creator_balance = fx.svm.get_account(&creator.pubkey()).unwrap().lamports;
    assert_eq!(
        creator_balance,
        10_000_000_000 - market_lamports - log_lamports - pos_lamports - 5_000,
        "creator pays exactly rents + seed + tx fee"
    );

    // Fee 1%: each seed buy grosses up so the net is exactly 10
    // shares; the seed fees (2,020,202 total) accrue like any buy.
    let mut fx = setup(151, 100, THRESHOLD_70, 1_000);
    let creator = fx.creator.clone();
    let pos = get_position(&fx.svm, &position_pda(&fx.market, &creator.pubkey()));
    assert_eq!(pos.yes_shares, 10);
    assert_eq!(pos.no_shares, 10);
    let m = get_market(&fx.svm, &fx.market);
    assert_eq!(m.yes_pool, 100_000_000);
    assert_eq!(m.no_pool, 100_000_000);
    assert_eq!(m.fees_collected, 2_020_202, "seed fees accrue like any buy fee");
    let log = get_log(&fx.svm, &fx.log);
    assert_eq!(log.entries[1].amount, 101_010_101, "seed YES gross at 1%");
    assert_eq!(log.entries[2].amount, 101_010_101, "seed NO gross at 1%");
}

#[test]
fn test_creator_seed_claim_math() {
    // C: resolve/claim with seeded shares present. Fee 0, A buys YES
    // 1 SOL, B buys NO 1 SOL, YES wins. A claims 100/110 of the
    // 2.2 SOL pool (2.0 SOL); the creator claims the 10 seeded YES
    // shares (0.2 SOL); the 10 seeded NO shares are simply lost —
    // the creator's NO position keeps them, worth nothing.
    let mut fx = setup(152, 0, THRESHOLD_70, 1_000);
    let buyer_a = fx.buyer_a.clone();
    let buyer_b = fx.buyer_b.clone();
    let creator = fx.creator.clone();
    buy(&mut fx, &buyer_a, audit_market::state::Side::Yes, 1_000_000_000, 152, 0).unwrap();
    buy(&mut fx, &buyer_b, audit_market::state::Side::No, 1_000_000_000, 152, 0).unwrap();
    set_clock(&mut fx.svm, T0 + 2_000);
    set_pyth_feed(&mut fx.svm, &fx.feed, TEST_PRICE, T0 + 2_000);
    resolve(&mut fx, &creator, 152, 0).unwrap(); // YES wins at $70.76

    let before = fx.svm.get_account(&buyer_a.pubkey()).unwrap().lamports;
    claim(&mut fx, &buyer_a, 152, 0).unwrap();
    let after = fx.svm.get_account(&buyer_a.pubkey()).unwrap().lamports;
    assert_eq!(after - before, 2_000_000_000 - 5_000);

    let before = fx.svm.get_account(&creator.pubkey()).unwrap().lamports;
    claim(&mut fx, &creator, 152, 0).unwrap();
    let after = fx.svm.get_account(&creator.pubkey()).unwrap().lamports;
    assert_eq!(after - before, 200_000_000 - 5_000, "creator claims the seeded YES shares");

    let m = get_market(&fx.svm, &fx.market);
    assert_eq!(m.total_paid_out, 2_200_000_000);
    assert_eq!(m.yes_pool, 0);
    assert_eq!(m.no_pool, 0);
    assert_eq!(m.fees_collected, 0, "exact split: no dust");
    // Claim marks the position claimed; it does not zero the share
    // counts. The 10 NO shares simply never pay out.
    let pos = get_position(&fx.svm, &position_pda(&fx.market, &creator.pubkey()));
    assert_eq!(pos.yes_shares, 10);
    assert_eq!(pos.no_shares, 10, "losing seed shares remain, worth nothing");
    assert!(pos.claimed);
    // A second claim must fail: the seed cannot be claimed twice.
    let res = claim(&mut fx, &creator, 152, 0);
    assert!(res.is_err(), "double claim must fail");
    // Replay identity: gross buys 2.2 SOL == payouts.
    assert_eq!(
        2_200_000_000,
        m.yes_pool + m.no_pool + m.fees_collected + m.total_paid_out
    );
}

#[test]
fn test_creator_seed_fee_accounting() {
    // C: the seed fees are real fees — the authority can collect
    // exactly 2,020,202 from a fresh 1% market with no other buys,
    // and the collection is logged as a kind-4 entry.
    let mut fx = setup(153, 100, THRESHOLD_70, 1_000);
    let creator = fx.creator.clone();
    let m = get_market(&fx.svm, &fx.market);
    assert_eq!(m.fees_collected, 2_020_202);

    let before = fx.svm.get_account(&creator.pubkey()).unwrap().lamports;
    collect_fees(&mut fx, &creator, 153, 0).unwrap();
    let after = fx.svm.get_account(&creator.pubkey()).unwrap().lamports;
    assert_eq!(after - before, 2_020_202 - 5_000);
    let m = get_market(&fx.svm, &fx.market);
    assert_eq!(m.fees_collected, 0);

    let log = get_log(&fx.svm, &fx.log);
    let kinds: Vec<u8> = log.entries.iter().map(|e| e.kind).collect();
    assert_eq!(kinds, vec![0, 1, 1, 4]);
    assert_eq!(log.entries[3].amount, 2_020_202);
    assert_eq!(log.entries[3].actor, creator.pubkey());
}

#[test]
fn test_creator_seed_second_cycle() {
    // C: a second full buy/resolve/claim cycle still reconciles —
    // the seed is per-market, not a one-off. Two fresh markets back
    // to back, fee 0 then fee 1%.
    for (market_id, fee_bps) in [(154u64, 0u16), (155u64, 100u16)] {
        let mut fx = setup(market_id, fee_bps, THRESHOLD_70, 1_000);
        let buyer_a = fx.buyer_a.clone();
        let buyer_b = fx.buyer_b.clone();
        let creator = fx.creator.clone();
        buy(&mut fx, &buyer_a, audit_market::state::Side::Yes, 1_000_000_000, market_id, 0).unwrap();
        buy(&mut fx, &buyer_b, audit_market::state::Side::No, 1_000_000_000, market_id, 0).unwrap();
        set_clock(&mut fx.svm, T0 + 2_000);
        set_pyth_feed(&mut fx.svm, &fx.feed, TEST_PRICE, T0 + 2_000);
        resolve(&mut fx, &creator, market_id, 0).unwrap(); // YES wins
        claim(&mut fx, &buyer_a, market_id, 0).unwrap();
        claim(&mut fx, &creator, market_id, 0).unwrap();
        let m = get_market(&fx.svm, &fx.market);
        assert_eq!(m.yes_pool, 0);
        assert_eq!(m.no_pool, 0);
        let gross: u64 = if fee_bps == 0 { 2_200_000_000 } else { 2_202_020_202 };
        let log = get_log(&fx.svm, &fx.log);
        let log_gross: u64 = log.entries.iter().filter(|e| e.kind == 1).map(|e| e.amount).sum();
        assert_eq!(log_gross, gross, "market {} gross buys", market_id);
        assert_eq!(
            gross,
            m.yes_pool + m.no_pool + m.fees_collected + m.total_paid_out,
            "market {} replay identity must hold",
            market_id
        );
    }
}

#[test]
fn test_create_market_insufficient_balance_fails() {
    // C: a creator who cannot afford the 0.2 SOL seed (+ rents) must
    // fail cleanly — and atomically: no market, log, or position
    // account may be left behind by the failed create.
    let (mut svm, _c, _a, _b) = fresh_svm();
    let poor_creator = Rc::new(Keypair::new());
    svm.airdrop(&poor_creator.pubkey(), 150_000_000).unwrap(); // 0.15 SOL
    let feed = audit_market::constants::SOL_USD_FEED_ACCOUNT;
    set_pyth_feed(&mut svm, &feed, TEST_PRICE, T0);
    // create_market_with uses fee_bps 100: seed alone costs
    // 202,020,202 lamports, more than the creator holds.
    let res = create_market_with(&mut svm, &poor_creator, 156, feed, feed, 1_000);
    assert!(res.is_err(), "create without seed funds must fail");
    let market = market_pda(&poor_creator.pubkey(), 156);
    assert!(svm.get_account(&market).is_none(), "failed create must leave no market");
    assert!(svm.get_account(&log_pda(&market)).is_none(), "failed create must leave no log");
    assert!(
        svm.get_account(&position_pda(&market, &poor_creator.pubkey())).is_none(),
        "failed create must leave no position"
    );
    // Control: the same flow with a funded creator succeeds.
    let mut fx = setup(157, 100, THRESHOLD_70, 1_000);
    let pos = get_position(&fx.svm, &position_pda(&fx.market, &fx.creator.pubkey()));
    assert_eq!(pos.yes_shares, 10);
    assert_eq!(pos.no_shares, 10);
}
