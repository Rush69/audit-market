import * as anchor from "@coral-xyz/anchor";
import { Connection, PublicKey, SystemProgram } from "@solana/web3.js";
import idl from "../idl/audit_market.json";
import { PROGRAM_ID, SHARE_PRICE_LAMPORTS, LAMPORTS_PER_SOL, MAX_AUDIT_ENTRIES, MAX_FEE_BPS, CREATOR_SEED_NET_LAMPORTS_PER_SIDE } from "./constants";

export { marketExplorerUrl, addressExplorerUrl, txExplorerUrl } from "./constants";

/* ------------------------------------------------------------------ */
/* Types (mirror the IDL)                                              */
/* ------------------------------------------------------------------ */

export type MarketStatus = "open" | "resolvedYes" | "resolvedNo";

export interface MarketAccount {
  publicKey: PublicKey;
  authority: PublicKey;
  marketId: anchor.BN;
  question: string;
  endTimestamp: anchor.BN;
  pythFeed: PublicKey;
  thresholdPrice: anchor.BN;
  status: Record<MarketStatus, object>;
  feeBps: number;
  totalYesShares: anchor.BN;
  totalNoShares: anchor.BN;
  yesPool: anchor.BN;
  noPool: anchor.BN;
  feesCollected: anchor.BN;
  totalPaidOut: anchor.BN;
  claimedWinningShares: anchor.BN;
  /**
   * #7 composite record, when the market settles on the ETH ratio
   * oracle (null = plain base-feed market). Attached by useMarkets
   * (batched) and by useMarketDetail (single fetch); absent when the
   * record has not been loaded yet — never assume "no record" from a
   * missing field on a freshly built object.
   */
  compositeFeed?: CompositeFeedAccount | null;
}

export interface PositionAccount {
  owner: PublicKey;
  market: PublicKey;
  yesShares: anchor.BN;
  noShares: anchor.BN;
  claimed: boolean;
}

export interface AuditEntry {
  seq: anchor.BN;
  kind: number; // 0 Create, 1 Buy, 2 Resolve, 3 Claim, 4 CollectFees, 5 Sweep, 6 Sync, 7 Refund, 8 StaleClaimSweep, 9 DustToFees, 10 AuthorityTransferred, 11 PositionClosed
  actor: PublicKey;
  amount: anchor.BN;
  side: number; // 0 none, 1 YES, 2 NO
  price: anchor.BN;
  timestamp: anchor.BN;
}

export interface AuditLogAccount {
  market: PublicKey;
  /** Total entries across ALL pages. */
  entryCount: anchor.BN;
  /** Entries from every page, concatenated in sequence order. */
  entries: AuditEntry[];
  /** Number of on-chain pages the log spans (1 = legacy single page). */
  pageCount: number;
  /** Index of the page new entries append to. */
  currentPageIndex: number;
  /** PDA of the current (append-target) page. */
  currentPagePda: PublicKey;
  /** Entries already on the current page. */
  currentPageEntryCount: number;
}

/* ------------------------------------------------------------------ */
/* Program setup                                                       */
/* ------------------------------------------------------------------ */

/**
 * Minimal Wallet implementation for a bare keypair. Anchor's browser
 * bundle does not export its `Wallet` class, so read-only program
 * access uses this instead of `new anchor.Wallet(...)`.
 */
export class SimpleWallet implements anchor.Wallet {
  constructor(readonly payer: anchor.web3.Keypair) {}
  get publicKey(): PublicKey {
    return this.payer.publicKey;
  }
  async signTransaction<T extends anchor.web3.Transaction | anchor.web3.VersionedTransaction>(tx: T): Promise<T> {
    if (tx instanceof anchor.web3.VersionedTransaction) {
      tx.sign([this.payer]);
    } else {
      (tx as anchor.web3.Transaction).partialSign(this.payer);
    }
    return tx;
  }
  async signAllTransactions<T extends anchor.web3.Transaction | anchor.web3.VersionedTransaction>(txs: T[]): Promise<T[]> {
    return Promise.all(txs.map((t) => this.signTransaction(t)));
  }
}

export function getProgram(
  connection: Connection,
  wallet: anchor.Wallet
): anchor.Program {
  const provider = new anchor.AnchorProvider(connection, wallet, {
    commitment: "confirmed",
  });
  // Anchor 0.31: the program id comes from the IDL address field.
  return new anchor.Program(idl as never, provider);
}

/** Read-only program (no wallet) for fetching markets / logs. */
export function getReadonlyProgram(connection: Connection): anchor.Program {
  const dummy = anchor.web3.Keypair.generate();
  return getProgram(connection, new SimpleWallet(dummy));
}

/* ------------------------------------------------------------------ */
/* PDA helpers (seeds match the program)                               */
/* ------------------------------------------------------------------ */

export function marketPda(
  authority: PublicKey,
  marketId: anchor.BN
): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("market"), authority.toBuffer(), marketId.toArrayLike(Buffer, "le", 8)],
    PROGRAM_ID
  )[0];
}

export function logPda(market: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("audit_log"), market.toBuffer()],
    PROGRAM_ID
  )[0];
}

/**
 * PDA for audit-log page `pageIndex` of `market`. Page 0 is the legacy
 * ["audit_log", market] account every market already has; pages >= 1
 * are ["audit_log_page", market, index as u16 LE].
 */
export function logPagePda(market: PublicKey, pageIndex: number): PublicKey {
  if (pageIndex === 0) return logPda(market);
  const index = Buffer.alloc(2);
  index.writeUInt16LE(pageIndex, 0);
  return PublicKey.findProgramAddressSync(
    [Buffer.from("audit_log_page"), market.toBuffer(), index],
    PROGRAM_ID
  )[0];
}

export function positionPda(market: PublicKey, owner: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("position"), market.toBuffer(), owner.toBuffer()],
    PROGRAM_ID
  )[0];
}

/**
 * PDA for a market's authority record: ["authority_record", market].
 * M11: the record holds the effective authority when the market's
 * authority has been rotated; markets created before rotation have
 * no record and `Market.authority` gates instead. The record PDA
 * must be passed to every authority-gated instruction (collect_fees,
 * sweep_no_winner, sync_paid_out, sweep_stale_claims) even when no
 * record exists — the program reads it manually and falls back to
 * `Market.authority` when it holds no data.
 */
export function authorityRecordPda(market: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("authority_record"), market.toBuffer()],
    PROGRAM_ID
  )[0];
}

export type AuthorityRecordAccount = {
  publicKey: PublicKey;
  market: PublicKey;
  authority: PublicKey;
};

/**
 * PDA for a market's pending authority rotation:
 * ["authority_proposal", market] (M3, self-audit #2). Written by
 * `propose_authority` (current effective authority), read by
 * `accept_authority` (only the proposed key may sign) and
 * `cancel_proposal` (current effective authority). Closed on accept
 * or cancel, so a missing account means "no proposal is waiting".
 */
export function authorityProposalPda(market: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("authority_proposal"), market.toBuffer()],
    PROGRAM_ID
  )[0];
}

export type AuthorityProposalAccount = {
  publicKey: PublicKey;
  market: PublicKey;
  proposedAuthority: PublicKey;
  proposedAt: anchor.BN;
};

/**
 * PDA for a market's composite-feed record: ["composite_feed", market]
 * (#7). Must be passed to every resolve, even for plain markets —
 * the program reads it manually and takes the legacy path when it
 * holds no data (see `fetchCompositeFeed`).
 */
export function compositeFeedPda(market: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("composite_feed"), market.toBuffer()],
    PROGRAM_ID
  )[0];
}

export type CompositeFeedAccount = {
  publicKey: PublicKey;
  market: PublicKey;
  /** The Pyth receiver account holding the ETH/BTC quote leg. */
  quoteFeed: PublicKey;
};

/** Fetch a market's composite-feed record, or null when it has none (plain base-feed market). */
export async function fetchCompositeFeed(
  program: anchor.Program,
  market: PublicKey
): Promise<CompositeFeedAccount | null> {
  const record = await (program.account as any).compositeFeed.fetchNullable(
    compositeFeedPda(market)
  );
  if (!record) return null;
  return {
    publicKey: compositeFeedPda(market),
    market: record.market as PublicKey,
    quoteFeed: record.quoteFeed as PublicKey,
  };
}

/**
 * Fetch composite records for many markets in ONE RPC call
 * (getMultipleAccountsInfo via Anchor's fetchMultiple). Returns a
 * map from market address to its record, or null when the market has
 * none. Used by useMarkets so the list labels composite ETH markets
 * without one RPC call per market per 15 s poll.
 */
export async function fetchAllCompositeFeeds(
  program: anchor.Program,
  markets: PublicKey[]
): Promise<Map<string, CompositeFeedAccount | null>> {
  const out = new Map<string, CompositeFeedAccount | null>();
  if (markets.length === 0) return out;
  const pdas = markets.map((m) => compositeFeedPda(m));
  const records = await (program.account as any).compositeFeed.fetchMultiple(pdas);
  records.forEach((record: any, i: number) => {
    out.set(
      markets[i].toBase58(),
      record
        ? {
            publicKey: pdas[i],
            market: record.market as PublicKey,
            quoteFeed: record.quoteFeed as PublicKey,
          }
        : null
    );
  });
  return out;
}

/** Fetch a market's pending authority proposal, or null when none is waiting. */
export async function fetchAuthorityProposal(
  program: anchor.Program,
  market: PublicKey
): Promise<AuthorityProposalAccount | null> {
  const proposal = await (program.account as any).authorityProposal.fetchNullable(
    authorityProposalPda(market)
  );
  if (!proposal) return null;
  return {
    publicKey: authorityProposalPda(market),
    market: proposal.market as PublicKey,
    proposedAuthority: proposal.proposedAuthority as PublicKey,
    proposedAt: proposal.proposedAt as anchor.BN,
  };
}

/** Fetch a market's authority record, or null when it has never been rotated. */
export async function fetchAuthorityRecord(
  program: anchor.Program,
  market: PublicKey
): Promise<AuthorityRecordAccount | null> {
  const record = await (program.account as any).authorityRecord.fetchNullable(
    authorityRecordPda(market)
  );
  if (!record) return null;
  return {
    publicKey: authorityRecordPda(market),
    market: record.market as PublicKey,
    authority: record.authority as PublicKey,
  };
}

/**
 * The authority that may act for a market: the record's authority
 * when a record exists, else `Market.authority`. Mirrors the
 * program's `effective_authority` guard.
 */
export function effectiveAuthority(
  market: MarketAccount,
  record: AuthorityRecordAccount | null
): PublicKey {
  return record ? record.authority : market.authority;
}

/* ------------------------------------------------------------------ */
/* Fetching                                                            */
/* ------------------------------------------------------------------ */

export async function fetchAllMarkets(
  program: anchor.Program
): Promise<MarketAccount[]> {
  const all = await (program.account as any).market.all();
  const markets: MarketAccount[] = all.map((m: any) => ({
    publicKey: m.publicKey as PublicKey,
    authority: m.account.authority,
    marketId: m.account.marketId,
    question: m.account.question,
    endTimestamp: m.account.endTimestamp,
    pythFeed: m.account.pythFeed,
    thresholdPrice: m.account.thresholdPrice,
    status: m.account.status,
    feeBps: m.account.feeBps,
    totalYesShares: m.account.totalYesShares,
    totalNoShares: m.account.totalNoShares,
    yesPool: m.account.yesPool,
    noPool: m.account.noPool,
    feesCollected: m.account.feesCollected,
    totalPaidOut: m.account.totalPaidOut,
    claimedWinningShares: m.account.claimedWinningShares,
  }));
  // Newest first.
  markets.sort((a, b) => b.marketId.cmp(a.marketId));
  return markets;
}

/**
 * Fetches a market's FULL audit log across all pages and concatenates
 * the entries in sequence order. Page 0 is the legacy ["audit_log",
 * market] account; further pages are fetched until one is missing (a
 * page is only created once the previous one is full, so a non-full
 * page is always the last one — fetching stops there).
 * Returns null when the market has no log account at all.
 */
export async function fetchPagedAuditLog(
  program: anchor.Program,
  market: PublicKey
): Promise<AuditLogAccount | null> {
  const pages: AuditEntry[][] = [];
  let pageIndex = 0;
  for (;;) {
    const page = await (program.account as any).auditLog.fetchNullable(
      logPagePda(market, pageIndex)
    );
    if (!page) break;
    // A3-L4: verify every fetched page actually belongs to THIS
    // market. Entries carry no market field, so without this check
    // a log transplanted from another market with identical sums
    // would replay green (tamper T10). The program enforces the
    // same binding on-chain (assert_audit_log_page); the app must
    // not trust a page it never checked.
    if (!(page.market as PublicKey).equals(market)) {
      throw new Error(
        `Audit-log page ${pageIndex} belongs to a different market (${(page.market as PublicKey).toBase58()}) — refusing to replay a transplanted log.`
      );
    }
    const entries = page.entries as AuditEntry[];
    pages.push(entries);
    // A page that is not full cannot have a successor — stop here
    // instead of one more (failing) fetch per market.
    if ((page.entryCount as anchor.BN).toNumber() < MAX_AUDIT_ENTRIES) break;
    pageIndex++;
    if (pageIndex > 1000) break; // sanity cap, never expected
  }
  if (pages.length === 0) return null;
  const entries = pages.flat();
  const currentPageIndex = pages.length - 1;
  return {
    market,
    entryCount: new anchor.BN(entries.length),
    entries,
    pageCount: pages.length,
    currentPageIndex,
    currentPagePda: logPagePda(market, currentPageIndex),
    currentPageEntryCount: pages[currentPageIndex].length,
  };
}

export async function fetchAuditLog(
  program: anchor.Program,
  market: PublicKey
): Promise<AuditLogAccount | null> {
  try {
    return await fetchPagedAuditLog(program, market);
  } catch {
    return null;
  }
}

export interface AuditLogResult {
  log: AuditLogAccount | null;
  /**
   * Raw fetch error, or null. Null + no log means the log account
   * simply does not exist yet on-chain; a non-null error means the
   * RPC call itself failed and the UI should say so (with a Retry).
   */
  error: string | null;
}

/** Like fetchAuditLog, but distinguishes "no log account" from "RPC failed". */
export async function fetchAuditLogChecked(
  program: anchor.Program,
  market: PublicKey
): Promise<AuditLogResult> {
  try {
    const log = await fetchPagedAuditLog(program, market);
    return { log, error: null };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (/does not exist|account ?not ?found/i.test(msg)) return { log: null, error: null };
    return { log: null, error: msg };
  }
}

export async function fetchPosition(
  program: anchor.Program,
  market: PublicKey,
  owner: PublicKey
): Promise<PositionAccount | null> {
  try {
    const pos = await (program.account as any).position.fetchNullable(
      positionPda(market, owner)
    );
    if (!pos) return null;
    return {
      owner: pos.owner,
      market: pos.market,
      yesShares: pos.yesShares,
      noShares: pos.noShares,
      claimed: pos.claimed,
    };
  } catch {
    return null;
  }
}

/**
 * Owners of every position in a market, for the audit-log actor
 * check in verifyAuditLog: a Buy/Claim/Refund/PositionClosed entry
 * is only genuine when its actor owns a position in this market.
 *
 * One getProgramAccounts call, filtered on the Position account's
 * `market` field (offset 40: 8-byte discriminator + 32-byte owner)
 * and the 90-byte account size (8 + 32 + 32 + 8 + 8 + 1 + 1 incl.
 * the bump). Throws on RPC failure — callers fall back to the
 * log-internal actor checks instead of failing the whole badge.
 */
export async function fetchPositionOwners(
  program: anchor.Program,
  market: PublicKey
): Promise<Set<string>> {
  const all = await (program.account as any).position.all([
    { memcmp: { offset: 40, bytes: market.toBase58() } },
    { dataSize: 90 },
  ]);
  return new Set<string>(all.map((p: any) => (p.account.owner as PublicKey).toBase58()));
}

/**
 * A wallet's refund breakdown from the audit log alone: gross SOL
 * deposited across its Buy entries, the fee paid on those buys
 * (floor(amount * feeBps / 10000) per buy, BigInt-exact like the
 * program), and the net refund (gross − fee = shares × share
 * price). Returns null when the wallet has no Buy entries in this
 * log — the caller then shows no breakdown rather than a zero one.
 * The net must equal the position-derived refund amount; callers
 * should only display the breakdown when the two agree.
 */
export function refundBreakdownFor(
  entries: AuditEntry[],
  actor: PublicKey,
  feeBps: number
): { grossLamports: number; feeLamports: number; netLamports: number; shares: number } | null {
  let gross = 0;
  let fee = 0;
  let shares = 0;
  for (const e of entries) {
    if (e.kind !== 1 || !e.actor.equals(actor)) continue;
    const amount = e.amount.toNumber();
    const f = Number((BigInt(amount) * BigInt(feeBps)) / 10_000n);
    gross += amount;
    fee += f;
    shares += (amount - f) / SHARE_PRICE_LAMPORTS;
  }
  if (shares === 0) return null;
  return { grossLamports: gross, feeLamports: fee, netLamports: gross - fee, shares };
}

/* ------------------------------------------------------------------ */
/* Pricing math — identical to the on-chain program                    */
/* ------------------------------------------------------------------ */

export interface BuyPreview {
  amountLamports: number;
  feeLamports: number;
  netLamports: number;
  shares: number;
  valid: boolean;
  error: string | null;
}

/**
 * fee = floor(amount * feeBps / 10000); net = amount - fee.
 * A buy is only accepted when net is an exact multiple of the share
 * price (0.01 SOL) — this mirrors buy.rs exactly.
 */
export function previewBuy(amountLamports: number, feeBps: number): BuyPreview {
  if (!Number.isFinite(amountLamports) || amountLamports <= 0) {
    return { amountLamports, feeLamports: 0, netLamports: 0, shares: 0, valid: false, error: "Enter an amount greater than 0." };
  }
  const fee = Math.floor((amountLamports * feeBps) / 10000);
  const net = amountLamports - fee;
  if (net < SHARE_PRICE_LAMPORTS) {
    return { amountLamports, feeLamports: fee, netLamports: net, shares: 0, valid: false, error: `After the fee, at least ${formatSol(SHARE_PRICE_LAMPORTS)} must remain to buy one share.` };
  }
  if (net % SHARE_PRICE_LAMPORTS !== 0) {
    return { amountLamports, feeLamports: fee, netLamports: net, shares: 0, valid: false, error: `After the ${feeBps / 100}% fee, ${formatSol(net)} is not a whole number of shares (1 share = ${formatSol(SHARE_PRICE_LAMPORTS)}). Try a whole SOL amount.` };
  }
  return { amountLamports, feeLamports: fee, netLamports: net, shares: net / SHARE_PRICE_LAMPORTS, valid: true, error: null };
}

/**
 * Feature C seed cost per side, in lamports (BigInt — exact).
 * Mirrors `seed_buy_gross` in the program's constants.rs: the
 * smallest gross whose fee (floor(gross * feeBps / 10000)) leaves
 * exactly CREATOR_SEED_NET_LAMPORTS_PER_SIDE after the fee. Ceiling
 * division, then at most one step up or down lands exactly (the
 * program proves this for every fee_bps 0–1000; the loop below
 * follows the same ±1 walk and gives up after 4 steps, like the
 * program). At 0% the gross is the net; at 1% it is 101,010,101
 * (fee 1,010,101) per side.
 */
export function seedGrossPerSide(feeBps: number): { grossLamports: bigint; feeLamports: bigint } {
  const net = BigInt(CREATOR_SEED_NET_LAMPORTS_PER_SIDE);
  const bps = BigInt(Math.max(0, Math.min(MAX_FEE_BPS, Math.round(feeBps))));
  const denom = 10_000n - bps;
  let gross = (net * 10_000n + denom - 1n) / denom;
  for (let i = 0; i < 4; i++) {
    const fee = (gross * bps) / 10_000n;
    const got = gross - fee;
    if (got === net) return { grossLamports: gross, feeLamports: fee };
    gross += got > net ? -1n : 1n;
  }
  // Unreachable for fee_bps 0–1000 (program proof); fall back to the
  // ceiling start rather than throwing inside a render path.
  return { grossLamports: gross, feeLamports: (gross * bps) / 10_000n };
}

/** Total seed cost for a new market at this fee, both sides. */
export function seedTotalCost(feeBps: number): { grossLamports: bigint; feeLamports: bigint } {
  const perSide = seedGrossPerSide(feeBps);
  return { grossLamports: perSide.grossLamports * 2n, feeLamports: perSide.feeLamports * 2n };
}

/**
 * Smallest amount >= `amountLamports` that buys a whole number of
 * shares at this fee (searches upward in 0.01 SOL steps, max +2 SOL).
 * Returns null if none is found in range.
 */
export function nearestValidAmount(amountLamports: number, feeBps: number): number | null {
  const step = SHARE_PRICE_LAMPORTS;
  for (let i = 0; i <= 200; i++) {
    const candidate = Math.ceil(amountLamports / step) * step + i * step;
    if (previewBuy(candidate, feeBps).valid) return candidate;
  }
  return null;
}

/**
 * Expected claim payout for a winner, in lamports (integer division, like claim.rs).
 *
 * L9: past the claim deadline the program refuses every claim, so the
 * expected payout is 0 — showing a positive figure for money that has
 * already left (or is about to leave via the stale sweep) would be a
 * lie. Pass `nowSecs` (seconds) to enable the deadline check; without
 * it the pre-deadline figure is returned, as before.
 */
export function expectedPayout(
  market: MarketAccount,
  myWinningShares: number,
  nowSecs?: number
): number {
  if (nowSecs !== undefined && nowSecs >= claimDeadlineAt(market)) return 0;
  const totalWinning =
    statusOf(market) === "resolvedYes"
      ? market.totalYesShares.toNumber()
      : market.totalNoShares.toNumber();
  if (totalWinning === 0 || myWinningShares === 0) return 0;
  // M1: claims decrement the pools as they pay out, so the
  // distributable is pools + payouts already made — the raw pool sum
  // alone would short-change every winner after the first claim.
  const distributable =
    market.yesPool.toNumber() + market.noPool.toNumber() + market.totalPaidOut.toNumber();
  return Math.floor((myWinningShares * distributable) / totalWinning);
}

/* ------------------------------------------------------------------ */
/* Audit-log replay check — the signature feature                      */
/* ------------------------------------------------------------------ */

export interface LogVerification {
  ok: boolean;
  /** Sequence numbers gapless 0..n-1 across pages — the log is intact. */
  seqOk: boolean;
  /** Entry structure is sound (see verifyAuditLog): kinds, sides,
   * amounts, prices, lifecycle order AND each entry's actor all
   * match what the program can write. False means the log was forged
   * or corrupted, even when the aggregate sums still reconcile. */
  structuralOk: boolean;
  /** Human-readable structural failures, or null when sound. */
  structuralDetail: string | null;
  grossBuys: number;
  pools: number;
  feesAccrued: number;
  /** Lamports of final-claim dust booked to fees (kind-9 entries). */
  dust: number;
  paidOut: number;
  feesWithdrawn: number;
  detail: string;
  /**
   * Conservation check (Percolator lesson 1): null when the caller
   * did not supply the account balance. True when the account covers
   * rent + yes_pool + no_pool + fees_collected. A surplus passes
   * (rent regime changes leave older markets overfunded — harmless);
   * a deficit fails.
   */
  conservationOk: boolean | null;
  /** Human-readable conservation result, or null when unchecked. */
  conservationDetail: string | null;
}

/**
 * Badge state for the AuditLog verification (A3-L5): "ok" only when
 * the replay AND the conservation leg both ran and passed; "pending"
 * when the replay passes but conservation never ran (still loading,
 * or the RPC read failed) — the badge must not show full green over
 * a balance that was never checked; "bad" when the replay fails.
 */
export function verifyBadgeState(v: LogVerification): "ok" | "pending" | "bad" {
  if (!v.ok) return "bad";
  if (v.conservationOk === null) return "pending";
  return "ok";
}

/**
 * Replays the on-chain audit log and checks the exact accounting
 * identity the program guarantees:
 *
 *   gross buys = YES pool + NO pool + fees still held
 *              + payouts already made + fees already withdrawn
 *
 * Fees are recomputed from each Buy entry (floor(amount * feeBps / 10000)),
 * so this verifies the program's math from the log alone. M2: the
 * final claim's integer-division dust is logged as kind-9 entries and
 * booked to fees, so the fee check is dust-aware — fees accrued from
 * buys PLUS dust must equal fees held + fees withdrawn. Dust only
 * materializes at the final claim, so a partially-claimed market
 * still requires exact equality with dust 0.
 */
export function verifyAuditLog(
  market: MarketAccount,
  entries: AuditEntry[],
  opts?: {
    accountLamports?: number;
    rentLamports?: number;
    /**
     * Effective authority to feed the ever-authority set (below) and
     * the no-rotation cross-check — the AuthorityRecord's authority
     * when the market was rotated, else Market.authority. When
     * omitted and the log contains rotations, the authority-actor
     * checks are SKIPPED: the last rotation's incoming key is only
     * in the record, so without it the set is incomplete and failing
     * would false-positive on genuine logs.
     */
    effectiveAuthority?: PublicKey;
    /**
     * Owners of this market's positions (base58), from
     * fetchPositionOwners — the CURRENT positions. When provided,
     * Buy (1), Claim (3), Refund (7) and DustToFees (9) actors must
     * be wallets that ever held a position: the current set plus the
     * actors of kind-11 (PositionClosed) entries in the same log,
     * whose accounts are gone by definition. A relabelled Buy alone
     * is caught (the stranger is in neither set); a Buy relabelled
     * TOGETHER with its position's kind-11 entry to the same stranger
     * is not — that pair is self-consistent and undetectable from
     * the log + market account alone (same class of limit as
     * Resolve). When omitted the log-internal fallback runs instead
     * (an actor must have bought shares earlier in the log for
     * Claim/Refund/PositionClosed/Dust) — a relabelled Buy actor
     * alone cannot be caught without the set.
     */
    positionOwners?: ReadonlySet<string>;
  }
): LogVerification {
  // Order-sensitive checks run on the entries in sequence order
  // (callers pass page order, which is seq order, but never rely on it).
  const ordered = [...entries].sort((a, b) => a.seq.toNumber() - b.seq.toNumber());
  let grossBuys = 0;
  let feesAccrued = 0;
  let dust = 0;
  let paidOut = 0;
  let feesWithdrawn = 0;
  for (const e of ordered) {
    const amount = e.amount.toNumber();
    if (e.kind === 1) {
      grossBuys += amount;
      // A3-I3: fee math in BigInt — the float form
      // Math.floor((amount * feeBps) / 10000) loses exactness once
      // amount * feeBps exceeds 2^53 (a single buy above ~9,000 SOL
      // at 10% fee). The program computes in u128; the replay must
      // too. Amounts still arrive via BN.toNumber(), so the replay
      // stays exact while amount < 2^53 lamports (~9M SOL).
      feesAccrued += Number((BigInt(amount) * BigInt(market.feeBps)) / 10_000n);
    } else if (e.kind === 3 || e.kind === 5 || e.kind === 7 || e.kind === 8) {
      // Claim (3), no-winner sweep (5), refund (7) and stale-claim
      // sweep (8) are all payouts: each moves pool lamports out of
      // the market and the program records it in total_paid_out, so
      // each must be counted here or the markets they touch fail the
      // identity. Kind 6 (payout sync) is a bookkeeping correction,
      // not a payout — excluded from all sums. Kind 9 (dust to fees)
      // is a reclassification from pools to fees, not a payout —
      // excluded from paidOut, counted in `dust` below. Kind 10
      // (authority transferred) moves no lamports and kind 11
      // (position closed) returns rent the buyer paid outside the
      // pools — both are ignored in every sum.
      paidOut += amount;
    } else if (e.kind === 4) {
      feesWithdrawn += amount;
    } else if (e.kind === 9) {
      dust += amount;
    }
  }
  const pools = market.yesPool.toNumber() + market.noPool.toNumber();
  const feesHeld = market.feesCollected.toNumber();
  const paidOutOnChain = market.totalPaidOut.toNumber();
  // Sequence numbers must be gapless 0..n-1 across pages — a gap
  // means entries are missing (or a page was skipped), and the sums
  // above would silently undercount.
  const seqs = entries.map((e) => e.seq.toNumber()).sort((a, b) => a - b);
  const seqOk = seqs.every((s, i) => s === i);
  // Conservation (Percolator lesson 1): the market account's lamports
  // must cover rent + pools + fees held. Buys add gross lamports;
  // claims, sweeps, refunds and fee collections remove exactly what
  // the books say — so a DEFICIT means money moved without a log
  // entry, and the market cannot cover what its books say it owes.
  // A SURPLUS is tolerated, not a failure: the rent sysvar changes
  // over time, and markets created under an older regime hold MORE
  // rent than the current minimum (devnet, 1 Dec 2026: pre-Dec-1
  // markets were funded at the 2.0 exemption threshold, 2,113,280
  // lamports; the current minimum is 1,071,200 — an identical
  // +1,042,080 surplus on all 28). Surplus lamports only add to
  // coverage; they cannot hide a theft (that shows as a deficit or
  // a replay mismatch). Only checked when the caller supplies both
  // numbers; the replay identity above is checked unconditionally.
  // Rent comes from the live sysvar via the account's real data
  // length — never a hardcoded number, since devnet rent runs ~27%
  // below LiteSVM's (audit #1, I1).
  let conservationOk: boolean | null = null;
  let conservationDetail: string | null = null;
  if (opts?.accountLamports !== undefined && opts?.rentLamports !== undefined) {
    const expected = opts.rentLamports + pools + feesHeld;
    const delta = opts.accountLamports - expected;
    conservationOk = delta >= 0;
    conservationDetail =
      delta === 0
        ? `Conservation holds: account holds ${formatSol(opts.accountLamports)} = rent ${formatSol(opts.rentLamports)} + pools ${formatSol(pools)} + fees ${formatSol(feesHeld)}.`
        : delta > 0
          ? `Conservation holds with a ${formatSol(delta)} surplus over rent + pools + fees (account funded under an older rent regime — holds more than the current minimum; harmless).`
          : `Conservation FAILED: account holds ${formatSol(-delta)} LESS than rent + pools + fees — the market cannot cover what its books say it owes.`;
  }
  const replayOk =
    grossBuys === pools + feesHeld + paidOutOnChain + feesWithdrawn &&
    paidOut === paidOutOnChain &&
    feesAccrued + dust === feesHeld + feesWithdrawn &&
    seqOk;
  // A3-L4 — structural checks. The aggregates above pass on a
  // structurally forged log (audit #3 tamper run: a corrupted kind-6
  // snapshot, a duplicated Resolve, a relabelled Create, a 999 SOL
  // kind-11 rent, entries transplanted from another market, a
  // nonzero kind-10, a flipped Buy side — all replayed OK). The
  // program is the sole log writer, so a genuine log always
  // satisfies every rule below; a log that breaks one was forged
  // (or the RPC feed was tampered with) and must not get the green
  // badge, even when its sums still reconcile.
  const structuralFailures: string[] = [];
  const fail = (msg: string) => {
    structuralFailures.push(msg);
  };
  const totalShares =
    market.totalYesShares.toNumber() + market.totalNoShares.toNumber();
  if (ordered.length > 0) {
    if (ordered[0].kind !== 0) fail(`first entry is kind ${ordered[0].kind}, not Create (0)`);
    if (ordered.filter((e) => e.kind === 0).length !== 1)
      fail(`log has ${ordered.filter((e) => e.kind === 0).length} Create entries, expected exactly 1`);
  }
  const resolveEntries = ordered.filter((e) => e.kind === 2);
  if (resolveEntries.length > 1)
    fail(`log has ${resolveEntries.length} Resolve entries, expected at most 1`);
  const resolveSide = resolveEntries.length === 1 ? resolveEntries[0].side : null;
  const hasRefund = ordered.some((e) => e.kind === 7);
  if (hasRefund && resolveEntries.length > 0)
    fail("log has both a Refund (7) and a Resolve (2) — refunds only happen on markets that never resolve");
  // Kind-6 is a SNAPSHOT: its amount is the NEW TOTAL paid out at
  // its own sequence — the prefix payout sum, not the final sum
  // (later payouts follow a sync). Compare against the running
  // payout sum as the entries are walked in sequence order.
  let prefixPaidOut = 0;
  let seenResolve = false;
  let seenClaim = false;
  let buyYesShares = 0;
  let buyNoShares = 0;
  let refundShares = 0;
  // Actor validation (ChatGPT review, P2): the aggregates above pass
  // on a log whose actors were relabelled, so each entry's actor is
  // also checked against on-chain ground truth. What can be checked
  // depends on what the caller supplied (see opts):
  // - Create (0): actor is the market creator (Market.authority).
  // - CollectFees (4), SweepNoWinner (5), SyncPaidOut (6),
  //   StaleClaimSweep (8): actor must be a key that HELD the
  //   effective authority at some point — Market.authority, any
  //   kind-10 entry's actor, or the current record authority when
  //   supplied. NOT a timeline check, deliberately: the program
  //   changed what kind-10 logs in the Nov 27, 2026 upgrade.
  //   Entries written before it log the OUTGOING authority, entries
  //   after it the INCOMING one (current source: accept_authority
  //   logs new_authority). Proof on live data: BG8XTucS… (rotations
  //   17:38 UTC Nov 27) is consistent ONLY under outgoing semantics
  //   — its kind-4 by GUAy… follows a kind-10 by 33Xu… and the
  //   record ends at 33Xu… — while BkCkWhoa… (rotations 21:42 UTC
  //   Nov 27) is consistent ONLY under incoming semantics. So the
  //   log alone cannot pin the authority at a given sequence, and a
  //   strict timeline false-fails the earlier market (found by
  //   check-all-markets, 2026-12-05). The set check still catches
  //   the real threat — a forged entry by a wallet that NEVER held
  //   the role. Known limit: an entry by a FORMER authority passes
  //   even after a rotation (it is indistinguishable from a
  //   pre-rotation action without the upgrade instant baked in,
  //   which would break silently on the next upgrade).
  // - Buy (1), Claim (3), Refund (7), DustToFees (9): actor ever
  //   held a position — opts.positionOwners (current positions)
  //   plus the actors of kind-11 entries in this same log (closed
  //   positions: the account is gone, so the log is the only record
  //   they existed). PositionClosed (11) itself is NOT set-checked
  //   — its actor is a kind-11 actor by definition, so the check
  //   would be vacuous; the fallback below (bought earlier, at most
  //   one close) is the real check for it. Without
  //   opts.positionOwners the fallback below tracks per-actor buys
  //   from the log itself (a Claim/Refund/Close/Dust actor must
  //   have bought shares earlier in the log, at most once per
  //   action, and a Refund must pay exactly that actor's shares ×
  //   share price).
  // - Resolve (2): NOT validated. The actor is the transaction
  //   signer, which the program does not store in the log entry —
  //   only the on-chain transaction itself (or its Anchor event)
  //   names the resolver. Checking it would need one RPC fetch per
  //   Resolve entry; a single Resolve per market makes that poor
  //   value, so the check is deliberately omitted, not forgotten.
  // - AuthorityTransferred (10): NOT validated as an actor — under
  //   the two logging semantics its actor is the incoming authority
  //   or the outgoing one, and the log does not say which binary
  //   wrote it. A set check would be vacuous anyway (the set is
  //   built from kind-10 actors). What the log DOES pin is that a
  //   rotation happened at that sequence — and the no-rotation
  //   cross-check below catches a record that claims a rotation
  //   the log never shows.
  // Keys that ever held the effective authority, for the kinds
  // 4/5/6/8 check: Market.authority (the initial authority, in the
  // PDA seeds, never changes) + every kind-10 actor in this log
  // (each rotation's incoming key under new semantics, outgoing key
  // under old semantics — either way a key that held the role) +
  // the current record authority when supplied (the last rotation's
  // incoming key under old semantics is ONLY in the record). The
  // set is complete when the record is supplied; without it and
  // with rotations present it may miss the last incoming key, so
  // the check is skipped then (see opts) rather than false-failing.
  const rotationActors = new Set(
    ordered.filter((e) => e.kind === 10).map((e) => e.actor.toBase58())
  );
  const hasRotation = rotationActors.size > 0;
  const everAuthorities: ReadonlySet<string> | undefined =
    hasRotation && !opts?.effectiveAuthority
      ? undefined
      : new Set([
          market.authority.toBase58(),
          ...rotationActors,
          ...(opts?.effectiveAuthority ? [opts.effectiveAuthority.toBase58()] : []),
        ]);
  const boughtByActor = new Map<string, { yes: number; no: number }>();
  const claimedActors = new Set<string>();
  const refundedActors = new Set<string>();
  const closedActors = new Set<string>();
  // Wallets that ever held a position in this market, for the
  // set check: current positions plus closed ones (kind-11 actors
  // in this log — their accounts are gone, so the log is the only
  // record). Computed up front because a kind-11 entry comes AFTER
  // the Buy/Claim entries it legitimises.
  const closedPositionActors = new Set(
    ordered.filter((e) => e.kind === 11).map((e) => e.actor.toBase58())
  );
  const knownOwners: ReadonlySet<string> | undefined = opts?.positionOwners
    ? new Set([...opts.positionOwners, ...closedPositionActors])
    : undefined;
  const actorKey = (e: AuditEntry) => e.actor.toBase58();
  for (const e of ordered) {
    const seq = e.seq.toNumber();
    const amount = e.amount.toNumber();
    const tag = `entry #${seq} (kind ${e.kind})`;
    if (e.kind < 0 || e.kind > 11) {
      fail(`${tag} has unknown kind ${e.kind}`);
      continue;
    }
    // Side: 0 = none, 1 = YES, 2 = NO. Kinds 0/4/6/7/10/11 carry
    // no side; kinds 1/2/3/5/8/9 carry the side they acted on.
    if ([0, 4, 6, 7, 10, 11].includes(e.kind) && e.side !== 0)
      fail(`${tag} must have side 0, has ${e.side}`);
    if ([1, 2, 3, 5, 8, 9].includes(e.kind) && e.side !== 1 && e.side !== 2)
      fail(`${tag} must have side 1 (YES) or 2 (NO), has ${e.side}`);
    // Price: a Buy carries the share price, a Resolve carries the
    // Pyth price it settled on, every other kind carries 0.
    if (e.kind === 1 && e.price.toNumber() !== SHARE_PRICE_LAMPORTS)
      fail(`${tag} (Buy) must carry price ${SHARE_PRICE_LAMPORTS}, has ${e.price.toNumber()}`);
    if (e.kind === 2 && e.price.toNumber() <= 0)
      fail(`${tag} (Resolve) must carry a positive Pyth price, has ${e.price.toNumber()}`);
    if (![1, 2].includes(e.kind) && e.price.toNumber() !== 0)
      fail(`${tag} must carry price 0, has ${e.price.toNumber()}`);
    // Amounts: Create/Resolve/AuthorityTransferred move nothing;
    // payouts, fees and dust are positive; dust is the final claim's
    // rounding remainder, so it is smaller than the number of
    // claimants (hence smaller than the total share count); a
    // PositionClosed amount is the position account's rent (~0.0015
    // SOL — bounded at 0.01 SOL with wide headroom, so a forged
    // 999 SOL rent fails here while real rent always passes).
    if ((e.kind === 0 || e.kind === 2 || e.kind === 10) && amount !== 0)
      fail(`${tag} must have amount 0, has ${amount}`);
    if ([1, 3, 4, 5, 7, 8].includes(e.kind) && amount <= 0)
      fail(`${tag} must have a positive amount, has ${amount}`);
    if (e.kind === 9) {
      if (amount <= 0) fail(`${tag} (dust) must have a positive amount, has ${amount}`);
      if (amount >= totalShares)
        fail(`${tag} (dust) of ${amount} lamports is not a rounding remainder (total shares ${totalShares})`);
    }
    if (e.kind === 11) {
      if (amount <= 0) fail(`${tag} (rent) must have a positive amount, has ${amount}`);
      if (amount > 10_000_000)
        fail(`${tag} (rent) of ${amount} lamports exceeds the 0.01 SOL position-rent bound`);
    }
    if (e.kind === 7 && amount % SHARE_PRICE_LAMPORTS !== 0)
      fail(`${tag} (Refund) of ${amount} lamports is not a whole number of shares`);
    // Actor checks (see the comment above the loop). Always-on
    // log-internal rules first: a Claim/Refund/Close/Dust actor must
    // have bought shares earlier in the log, at most once per
    // action, and a Refund must pay exactly that actor's shares ×
    // share price. On top of that, when the caller supplied
    // positionOwners, Buy/Claim/Refund/Dust actors must have ever
    // held a position (current set + closed positions from this
    // log) — that is the check that catches a relabelled Buy,
    // which the log alone cannot see (the Buy creates the
    // position). PositionClosed is NOT set-checked (see above).
    const who = actorKey(e);
    if (e.kind === 0 && !e.actor.equals(market.authority))
      fail(`${tag} (Create) actor ${shortKey(e.actor)} is not the market creator`);
    if (everAuthorities && [4, 5, 6, 8].includes(e.kind) && !everAuthorities.has(who))
      fail(`${tag} actor ${shortKey(e.actor)} never held this market's authority`);
    if (knownOwners && [1, 3, 7, 9].includes(e.kind) && !knownOwners.has(who))
      fail(`${tag} actor ${shortKey(e.actor)} never held a position in this market`);
    const bought = boughtByActor.get(who);
    const boughtTotal = (bought?.yes ?? 0) + (bought?.no ?? 0);
    if (e.kind === 3) {
      const winning =
        resolveSide === 1 ? (bought?.yes ?? 0) : resolveSide === 2 ? (bought?.no ?? 0) : 0;
      if (resolveSide !== null && winning <= 0)
        fail(`${tag} (Claim) actor ${shortKey(e.actor)} holds no winning-side shares bought earlier in the log`);
      if (claimedActors.has(who))
        fail(`${tag} (Claim) actor ${shortKey(e.actor)} already claimed earlier in the log`);
      claimedActors.add(who);
    }
    if (e.kind === 7) {
      if (boughtTotal <= 0)
        fail(`${tag} (Refund) actor ${shortKey(e.actor)} bought no shares earlier in the log`);
      if (refundedActors.has(who))
        fail(`${tag} (Refund) actor ${shortKey(e.actor)} already refunded earlier in the log`);
      if (amount !== boughtTotal * SHARE_PRICE_LAMPORTS)
        fail(`${tag} (Refund) of ${amount} lamports does not equal the actor's ${boughtTotal} bought shares × share price`);
      refundedActors.add(who);
    }
    if (e.kind === 9 && !claimedActors.has(who))
      fail(`${tag} (dust) actor ${shortKey(e.actor)} claimed nothing earlier in the log`);
    if (e.kind === 11) {
      if (boughtTotal <= 0)
        fail(`${tag} (PositionClosed) actor ${shortKey(e.actor)} bought no shares earlier in the log`);
      if (closedActors.has(who))
        fail(`${tag} (PositionClosed) actor ${shortKey(e.actor)} already closed a position earlier in the log`);
      closedActors.add(who);
    }
    // Buy whole-share check (same formula as buy.rs, BigInt-exact):
    // net = amount − floor(amount·feeBps/10000) must be an exact
    // multiple of the share price.
    if (e.kind === 1 && amount > 0) {
      const fee = Number((BigInt(amount) * BigInt(market.feeBps)) / 10_000n);
      const net = amount - fee;
      if (net % SHARE_PRICE_LAMPORTS !== 0) {
        fail(`${tag} (Buy) net ${net} lamports is not a whole number of shares`);
      } else if (e.side === 1) {
        buyYesShares += net / SHARE_PRICE_LAMPORTS;
      } else if (e.side === 2) {
        buyNoShares += net / SHARE_PRICE_LAMPORTS;
      }
      // Actor fallback bookkeeping (see above): record this actor's
      // bought shares for the later Claim/Refund/Close checks.
      if (net % SHARE_PRICE_LAMPORTS === 0) {
        const tally = boughtByActor.get(who) ?? { yes: 0, no: 0 };
        if (e.side === 1) tally.yes += net / SHARE_PRICE_LAMPORTS;
        else if (e.side === 2) tally.no += net / SHARE_PRICE_LAMPORTS;
        boughtByActor.set(who, tally);
      }
    }
    if (e.kind === 7) refundShares += amount / SHARE_PRICE_LAMPORTS;
    // Lifecycle order: buys only while Open (before Resolve);
    // claims/sweeps/dust only after Resolve; dust only after a
    // claim; payout sides must be the winning side the Resolve
    // recorded.
    if (e.kind === 1 && seenResolve) fail(`${tag} (Buy) comes after the Resolve entry`);
    if ((e.kind === 3 || e.kind === 5 || e.kind === 8 || e.kind === 9) && !seenResolve)
      fail(`${tag} comes before any Resolve entry`);
    if (e.kind === 9 && !seenClaim) fail(`${tag} (dust) comes before any Claim entry`);
    if ((e.kind === 3 || e.kind === 5 || e.kind === 8 || e.kind === 9) && resolveSide !== null && e.side !== resolveSide)
      fail(`${tag} has side ${e.side} but the Resolve entry says the winner is side ${resolveSide}`);
    if (e.kind === 2) seenResolve = true;
    if (e.kind === 3) seenClaim = true;
    if (e.kind === 6) {
      if (amount !== prefixPaidOut)
        fail(
          `entry #${seq} (SyncPaidOut) claims total paid out ${amount} but the payouts before it sum to ${prefixPaidOut}`
        );
    }
    if (e.kind === 3 || e.kind === 5 || e.kind === 7 || e.kind === 8) prefixPaidOut += amount;
  }
  // Share totals: the log's buys (per side) must explain the
  // market's share totals. A refund decrements the totals but its
  // kind-7 entry carries no side, so on a refunded market only the
  // TOTAL can be checked (buys − refunds == totals); on a
  // refund-free market the per-side check also catches a flipped
  // Buy side, which no aggregate can see.
  if (hasRefund) {
    if (buyYesShares + buyNoShares - refundShares !== totalShares)
      fail(
        `log buys (${buyYesShares + buyNoShares} shares) minus refunds (${refundShares}) do not match the market's ${totalShares} shares`
      );
  } else {
    if (buyYesShares !== market.totalYesShares.toNumber() || buyNoShares !== market.totalNoShares.toNumber())
      fail(
        `log buys (${buyYesShares} YES / ${buyNoShares} NO shares) do not match the market's ${market.totalYesShares.toNumber()} YES / ${market.totalNoShares.toNumber()} NO shares`
      );
  }
  // No-rotation cross-check: when the log shows no rotation, the
  // record (when supplied) must still name Market.authority — the
  // record is only written by accept_authority, which always logs
  // a kind-10, so a record naming another key with no rotation in
  // the log means the log is missing entries (or the caller passed
  // the wrong market's record). With rotations present there is no
  // sound cross-check: under old semantics the record names the
  // last rotation's incoming key, which the log never shows.
  if (!hasRotation && opts?.effectiveAuthority && !opts.effectiveAuthority.equals(market.authority))
    fail(
      `log shows no authority rotation but the on-chain record names ${shortKey(opts.effectiveAuthority)} instead of the market creator ${shortKey(market.authority)} — a rotation entry is missing`
    );
  const structuralOk = structuralFailures.length === 0;
  const structuralDetail = structuralOk ? null : structuralFailures.join("; ");
  const ok = replayOk && structuralOk && conservationOk !== false;
  const baseDetail =
    replayOk && structuralOk
      ? `Replayed ${entries.length} log entries: ${formatSol(grossBuys)} bought = ${formatSol(pools)} in pools + ${formatSol(feesAccrued + dust)} fees${dust > 0 ? ` (includes ${formatSol(dust)} dust)` : ""} + ${formatSol(paidOut)} paid out.`
      : !seqOk
        ? `Log sequence is not continuous — entries are missing or out of order, so the replay cannot be trusted.`
        : !structuralOk
          ? `Log structure is invalid — ${structuralDetail}.`
          : `Log does not reconcile: ${formatSol(grossBuys)} bought vs ${formatSol(pools + feesHeld + paidOutOnChain + feesWithdrawn)} accounted for.`;
  return {
    ok,
    /** Sequence numbers gapless 0..n-1 across pages — the log is
     * intact and ordered, so a payout-total mismatch is exactly what
     * sync_paid_out repairs (H4). */
    seqOk,
    structuralOk,
    structuralDetail,
    grossBuys,
    pools,
    feesAccrued,
    dust,
    paidOut,
    feesWithdrawn,
    conservationOk,
    conservationDetail,
    detail: conservationDetail !== null ? `${baseDetail} ${conservationDetail}` : baseDetail,
  };
}

/* ------------------------------------------------------------------ */
/* Status / time helpers                                               */
/* ------------------------------------------------------------------ */

export function statusOf(market: MarketAccount): MarketStatus {
  if ("resolvedYes" in market.status) return "resolvedYes";
  if ("resolvedNo" in market.status) return "resolvedNo";
  return "open";
}

export function isEnded(market: MarketAccount): boolean {
  return Date.now() / 1000 >= market.endTimestamp.toNumber();
}

/** Unix time when buyers of a never-resolved market may claim a net refund (end + 7 days). */
export function refundOpensAt(market: MarketAccount): number {
  return market.endTimestamp.toNumber() + 604800;
}

/** Unix time by which winners must claim (end + 24h + 30 days). */
export function claimDeadlineAt(market: MarketAccount): number {
  return market.endTimestamp.toNumber() + 2678400;
}

export function lamportsToSol(lamports: number | anchor.BN): number {
  const n = typeof lamports === "number" ? lamports : lamports.toNumber();
  return n / LAMPORTS_PER_SOL;
}

export function formatSol(lamports: number | anchor.BN): string {
  const sol = lamportsToSol(lamports);
  return `${sol.toLocaleString("en-US", { maximumFractionDigits: 4 })} SOL`;
}

export function formatUsd(value: number): string {
  return value.toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

export function shortKey(key: PublicKey | string): string {
  const s = typeof key === "string" ? key : key.toBase58();
  return `${s.slice(0, 4)}…${s.slice(-4)}`;
}

export function formatTime(unixSecs: number): string {
  return new Date(unixSecs * 1000).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** "2h 14m", "3d 5h", "45s" — for countdowns. */
export function formatCountdown(targetUnixSecs: number, nowMs = Date.now()): string {
  const diff = Math.max(0, targetUnixSecs * 1000 - nowMs);
  const s = Math.floor(diff / 1000);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s % 60}s`;
  return `${s}s`;
}

/* ------------------------------------------------------------------ */
/* Transaction sending with robust confirmation                        */
/* ------------------------------------------------------------------ */

/**
 * Confirms a signature by polling getSignatureStatus. The default
 * websocket confirmation can time out on flaky networks even when the
 * transaction landed — polling with searchTransactionHistory (as the
 * smoke client proved) is the reliable fallback.
 */
export async function confirmSignature(
  connection: Connection,
  signature: string,
  timeoutSecs = 90
): Promise<void> {
  const deadline = Date.now() + timeoutSecs * 1000;
  while (Date.now() < deadline) {
    const status = (
      await connection.getSignatureStatus(signature, {
        searchTransactionHistory: true,
      })
    ).value;
    if (status) {
      if (status.err) throw new Error(`Transaction failed on-chain: ${JSON.stringify(status.err)}`);
      if (status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized") {
        return;
      }
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error("Confirmation timed out — check the explorer link; the transaction may still have landed.");
}

/**
 * Human-readable message from an Anchor / wallet error.
 *
 * `action` makes the 6006 (MarketNotEnded) message action-aware (M9):
 * the same code means "already ended" for a buy and "not ended yet"
 * for a resolve. Without it the message is neutral.
 */
export function friendlyError(e: unknown, action?: "buy" | "resolve" | "create"): string {
  const msg = e instanceof Error ? e.message : String(e);
  if (msg.includes("User rejected")) return "You rejected the transaction in your wallet.";
  // I1: a same-millisecond market id collides with an existing
  // market's PDA — submit() regenerates the id on every attempt.
  if (msg.includes("already in use")) return "A market with this ID already exists — try again (a new ID will be used).";
  if (msg.includes("MarketNotEnded") || msg.includes("6006")) {
    // M9: buy.rs rejects with this code AFTER the end (buying is
    // closed forever); resolve.rs rejects with it BEFORE the end.
    if (action === "buy")
      return "This market has already ended — buying is closed. It can be resolved now.";
    if (action === "resolve")
      return "This market has not ended yet — resolving opens after the end time.";
    return "This market has ended for buying, or has not ended yet for resolving — check the market status.";
  }
  if (msg.includes("MarketAlreadyResolved") || msg.includes("6007")) return "This market is already resolved.";
  if (msg.includes("MarketNotOpen") || msg.includes("6005")) return "This market is no longer open for buying.";
  if (msg.includes("MarketNotResolved") || msg.includes("6008")) return "This market is not resolved yet.";
  if (msg.includes("AmountNotMultipleOfSharePrice") || msg.includes("6010")) return "The amount after the fee is not a whole number of shares. Try a whole SOL amount.";
  if (msg.includes("AmountTooSmall") || msg.includes("6009")) return "The amount is too small — at least 0.01 SOL must remain after the fee.";
  if (msg.includes("NoWinningShares") || msg.includes("6011")) return "Your position holds no winning shares to claim.";
  if (msg.includes("AlreadyClaimed") || msg.includes("6012")) return "This position has already claimed its payout.";
  if (msg.includes("NoFeesToCollect") || msg.includes("6013")) return "There are no fees to collect yet.";
  if (msg.includes("WinnersExist") || msg.includes("6014")) return "This market has winning shares, so the pool belongs to the winners — it cannot be swept to the creator.";
  if (msg.includes("NothingToSweep") || msg.includes("6015")) return "Both pools are already empty — there is nothing to sweep.";
  if (msg.includes("NothingToSync") || msg.includes("6016")) return "The payout total already matches the audit log — nothing to sync.";
  if (msg.includes("Unauthorized") || msg.includes("6000")) return "Only the market creator can do this.";
  if (msg.includes("InvalidQuestion") || msg.includes("6001")) return "The question must be between 1 and 128 characters.";
  if (msg.includes("InvalidFee") || msg.includes("6002")) return "The fee must be at most 10%.";
  if (msg.includes("InvalidThreshold") || msg.includes("6003")) return "The threshold price must be above $0.";
  if (msg.includes("InvalidEndTimestamp") || msg.includes("6004")) return "The end time must be in the future.";
  if (msg.includes("Overflow") || msg.includes("6022")) return "The calculation overflowed — try a smaller amount.";
  if (msg.includes("AuditLogFull") || msg.includes("6017")) return "This market's audit-log page is full — the app will open a new page and retry. If this keeps happening, try again in a moment.";
  if (msg.includes("PythBadFeed") || msg.includes("6018")) return "This market's price feed is not a valid Pyth feed — it cannot be resolved.";
  if (msg.includes("PythPriceStale") || msg.includes("6019")) return "The Pyth price is too old to settle on — try again in a moment.";
  if (msg.includes("PythPriceNonPositive") || msg.includes("6020")) return "The Pyth price feed is reporting an invalid price — try again in a moment.";
  if (msg.includes("PythConfidenceTooWide") || msg.includes("6021")) return "The Pyth confidence interval is too wide right now — try again in a moment.";
  if (msg.includes("InvalidAuditLogPage") || msg.includes("6023")) return "The audit-log page does not match this market — the app will re-read the log and retry.";
  if (msg.includes("AuditLogPageNotFull") || msg.includes("6024")) return "The previous audit-log page is not full yet — the app will re-read the log and retry.";
  if (msg.includes("AuditLogPagesIncomplete") || msg.includes("6025")) return "Not all audit-log pages were included — the app will re-read the log and retry.";
  if (msg.includes("QuoteFeedNotAllowlisted") || msg.includes("6039")) return "The quote feed is not the allowlisted ETH/BTC feed — it cannot be bound to this market.";
  if (msg.includes("QuoteFeedExponentMismatch") || msg.includes("6040")) return "The quote feed uses an unexpected price scale — it cannot be bound to this market.";
  if (msg.includes("FeedNotAllowlisted") || msg.includes("6026")) return "This market's price feed is not on the supported list (SOL/USD or BTC/USD on devnet) — it cannot be created or resolved.";
  if (msg.includes("FeedExponentMismatch") || msg.includes("6027")) return "This market's price feed uses an unexpected price scale — it cannot be resolved.";
  if (msg.includes("EndTooFar") || msg.includes("6028")) return "The end time must be within one year from now.";
  if (msg.includes("SettleWindowMissed") || msg.includes("6029")) return "The settlement price is too far from this market's end time — it can no longer be resolved. Buyers can claim a net refund 7 days after the end.";
  if (msg.includes("RefundTooEarly") || msg.includes("6030")) return "Refunds open 7 days after the market's end time.";
  if (msg.includes("NothingToRefund") || msg.includes("6031")) return "This position holds no shares to refund.";
  if (msg.includes("ClaimDeadlinePassed") || msg.includes("6032")) return "The 30-day claim deadline has passed — unclaimed winnings can now be swept to the market creator.";
  if (msg.includes("StaleSweepTooEarly") || msg.includes("6033")) return "Unclaimed winnings can only be swept 30 days after the latest possible settlement.";
  if (msg.includes("SyncPayoutExceedsBuys") || msg.includes("6034")) return "The audit log says more was paid out than buyers ever paid in — the log is inconsistent, so the payout total was not changed.";
  if (msg.includes("InsufficientMarketBalance") || msg.includes("6035")) return "The market does not hold enough to pay this while keeping its rent-exempt minimum — try again in a moment.";
  if (msg.includes("PositionNotCloseable") || msg.includes("6036")) return "This position still holds claimable winnings — claim first, or wait until the 30-day claim deadline has passed.";
  if (msg.includes("InvalidNewAuthority") || msg.includes("6037")) return "The new authority must be a real address, different from the current one.";
  if (msg.includes("InvalidCompositePair") || msg.includes("6038")) return "A composite ETH market must settle on BTC/USD × ETH/BTC — this market's base feed is not BTC/USD.";
  if (msg.includes("CompositeFeedLocked") || msg.includes("6041")) return "The composite feed can only be set before the first buy — this market already has shares outstanding.";
  if (msg.includes("ProposalExpired") || msg.includes("6042")) return "This authority proposal has expired (older than 7 days) — ask the market creator to propose again.";
  // M3: accepting without a waiting proposal fails in Anchor as
  // AccountNotInitialized (3012) — the proposal was cancelled,
  // already accepted, or never existed for this wallet.
  if (msg.includes("3012") || msg.includes("AccountNotInitialized") || msg.includes("not been initialized"))
    return "No authority proposal is waiting for your wallet — it may have been cancelled or already accepted. Ask the market creator to propose again.";
  if (msg.includes("Insufficient funds") || msg.includes("insufficient lamports")) return "Not enough SOL in your wallet (remember: devnet SOL is free test money from faucet.solana.com).";
  if (msg.includes("Blockhash not found") || msg.includes("blockhash")) return "The network was slow to confirm — try again.";
  return msg.length > 220 ? msg.slice(0, 220) + "…" : msg;
}

export { SystemProgram };
