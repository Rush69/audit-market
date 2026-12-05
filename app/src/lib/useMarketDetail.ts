import { useEffect, useMemo, useRef, useState } from "react";
import * as anchor from "@coral-xyz/anchor";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { PublicKey, SystemProgram } from "@solana/web3.js";
import {
  authorityProposalPda,
  authorityRecordPda,
  claimDeadlineAt,
  compositeFeedPda,
  confirmSignature,
  effectiveAuthority,
  expectedPayout,
  fetchAuthorityProposal,
  fetchAuthorityRecord,
  fetchCompositeFeed,
  fetchPagedAuditLog,
  fetchPosition,
  formatSol,
  getProgram,
  getReadonlyProgram,
  isEnded,
  lamportsToSol,
  logPagePda,
  marketExplorerUrl,
  nearestValidAmount,
  positionPda,
  previewBuy,
  refundOpensAt,
  SimpleWallet,
  statusOf,
  type AuthorityProposalAccount,
  type AuthorityRecordAccount,
  type CompositeFeedAccount,
  type MarketAccount,
  type PositionAccount,
} from "./solana";
import { useUnconfirmed } from "./unconfirmed";
import { describeError } from "./errors";
import { rawToDollars } from "./pyth";
import {
  LAMPORTS_PER_SOL,
  MAX_AUDIT_ENTRIES,
  SHARE_PRICE_LAMPORTS,
  assetForMarket,
  isPriceStale,
} from "./constants";
import { usePythPrice } from "./usePythPrice";
import { useToasts } from "./toast";
import { txStageText, useTxProgress, type TxProgressState } from "./useTxProgress";

/**
 * All of one market's interactive state: buy form, position, and the
 * buy / resolve / claim / collect-fees transactions. This is the exact
 * logic that used to live inside the MarketDetail component — moved here
 * so the dashboard layout and the portfolio rows can share it without
 * duplicating the program calls or the pricing math.
 *
 * Must be called inside ConnectionProvider / WalletProvider /
 * WalletModalProvider / ToastProvider (see App.tsx).
 */
export function useMarketDetail(market: MarketAccount, onAction: () => void) {
  const { connection } = useConnection();
  const { publicKey, wallet, sendTransaction } = useWallet();
  /**
   * #7: the market's composite record, when it settles on the ETH
   * ratio oracle (null = plain base-feed market). Initialized from
   * the list's batched load (useMarkets attaches it) and re-fetched
   * on mount, like the authority record — the record can only appear
   * (never change), so a stale null would mislabel an ETH market as
   * BTC until the next list poll.
   */
  const [compositeFeed, setCompositeFeed] = useState<CompositeFeedAccount | null>(
    market.compositeFeed ?? null
  );
  // Live price of THIS market's settlement asset — for a composite
  // market the SYNTHESIZED ETH/USD price (both legs), not the BTC
  // base leg alone. The synth's age is the older leg's, so a stale
  // quote leg badges the price stale instead of showing a live ETH
  // price built on a 2024 quote.
  const { price: pyth, error: pythError } = usePythPrice(
    market.pythFeed,
    5000,
    compositeFeed?.quoteFeed ?? null
  );
  const { push } = useToasts();

  const [side, setSide] = useState<"yes" | "no">("yes");
  const [amountSol, setAmountSol] = useState("1");
  const [busy, setBusy] = useState<string | null>(null);
  const txProgress = useTxProgress();
  /**
   * M5 (self-audit #2): a transaction that was SENT but whose
   * confirmation timed out. The signature exists, so the tx may
   * already have landed — the Buy / Resolve / Claim / Collect /
   * Refund / Sweep buttons stay disabled until the user confirms on
   * the explorer that it did NOT land and clears this state.
   * Re-clicking blindly would double-buy or create a duplicate
   * market. App-level (keyed per market) so it survives view
   * switches — the old per-mount useState died on unmount.
   */
  const { unconfirmed, setUnconfirmed, clearUnconfirmed } = useUnconfirmed(
    `market:${market.publicKey.toBase58()}`
  );
  const [position, setPosition] = useState<PositionAccount | null>(null);
  const [positionLoading, setPositionLoading] = useState(false);
  const [positionError, setPositionError] = useState<string | null>(null);
  /**
   * M11: the market's authority record, when the authority has been
   * rotated (null = never rotated, `Market.authority` gates). The
   * effective authority decides which wallet sees the authority
   * buttons; a failed record read falls back to `Market.authority`
   * so a flaky RPC never hides them.
   */
  const [authorityRecord, setAuthorityRecord] = useState<AuthorityRecordAccount | null>(null);
  /**
   * M3: the market's pending authority proposal, when one is waiting
   * (null = no rotation proposed). Only the proposed key may accept
   * it; only the current effective authority may cancel it.
   */
  const [authorityProposal, setAuthorityProposal] = useState<AuthorityProposalAccount | null>(null);

  async function loadAuthorityRecord() {
    try {
      const program = getReadonlyProgram(connection);
      setAuthorityRecord(await fetchAuthorityRecord(program, market.publicKey));
    } catch {
      setAuthorityRecord(null);
    }
  }

  async function loadCompositeFeed() {
    try {
      const program = getReadonlyProgram(connection);
      setCompositeFeed(await fetchCompositeFeed(program, market.publicKey));
    } catch {
      // A failed read keeps the list's value (or null) — a flaky RPC
      // must never flip a composite market back to a plain BTC label.
    }
  }

  async function loadAuthorityProposal() {
    try {
      const program = getReadonlyProgram(connection);
      setAuthorityProposal(await fetchAuthorityProposal(program, market.publicKey));
    } catch {
      setAuthorityProposal(null);
    }
  }
  /** Set once a position-load failure has been toasted, so a flaky RPC
   * does not spam the same toast on every re-render. */
  const positionToasted = useRef(false);
  /** Ticking clock (1s) so refund/claim-deadline gating updates live. */
  const [nowMs, setNow] = useState(Date.now());

  const status = statusOf(market);
  const ended = isEnded(market);
  // L10: the threshold is scaled by the feed's LIVE exponent when the
  // feed can be read, falling back to the registry exponent for the
  // known feeds — never a bare -8 for an unknown feed. For a
  // composite market the registry entry is ETH (exponent -8) and the
  // live exponent is the synth's (-8).
  const thresholdUsd = rawToDollars(
    market.thresholdPrice,
    pyth?.exponent ?? assetForMarket(market.pythFeed, compositeFeed)?.exponent ?? -8
  );
  const liveUsd = pyth?.dollars ?? null;
  const liveWinningYes = liveUsd !== null && liveUsd >= thresholdUsd;
  // M6: thread the price AGE through, not just the dollars — a price
  // that stopped publishing must never be shown as live. The age is
  // recomputed from publishTime against the ticking clock, so it keeps
  // growing between the 5s polls instead of freezing at read time.
  // M7: the "SOL" fallback here only feeds the staleness threshold
  // (staleAgeThresholdSecs returns 120 s for any symbol it does not
  // know, so an unknown feed gets the same 120 s either way) — it is
  // never shown to the user as a label. A composite market counts as
  // ETH here, so its 120 s display threshold applies to the synth.
  const assetSymbol = assetForMarket(market.pythFeed, compositeFeed)?.symbol ?? "SOL";
  const pythAgeSecs =
    pyth !== null ? Math.max(0, Math.floor(nowMs / 1000) - Number(pyth.publishTime)) : null;
  const pythStale =
    pyth !== null && (isPriceStale(assetSymbol, pythAgeSecs) || pythError !== null);

  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, []);

  /** Ticking clock in seconds, and the claim deadline — defined early
   * because canClaim / expectedPayout need them (L9). */
  const nowSecs = Math.floor(nowMs / 1000);
  const claimDeadlineSecs = claimDeadlineAt(market);

  async function loadPosition() {
    if (!publicKey) {
      setPosition(null);
      setPositionError(null);
      return;
    }
    setPositionLoading(true);
    try {
      const program = getProgram(connection, new SimpleWallet(anchor.web3.Keypair.generate()));
      const p = await fetchPosition(program, market.publicKey, publicKey);
      setPosition(p);
      setPositionError(null);
      positionToasted.current = false;
    } catch (e) {
      // fetchPosition only throws on a real RPC failure (a missing
      // position returns null). Surface it — otherwise the UI would
      // wrongly claim "you hold no shares".
      const info = describeError(e);
      setPositionError(info.message);
      if (!positionToasted.current) {
        positionToasted.current = true;
        push({
          kind: "error",
          title: "Could not load your position",
          message: info.message,
          action: { label: "Retry", onClick: () => void loadPosition() },
        });
      }
    } finally {
      setPositionLoading(false);
    }
  }

  useEffect(() => {
    void loadAuthorityRecord();
    void loadAuthorityProposal();
    void loadCompositeFeed();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connection, market.publicKey]);

  useEffect(() => {
    if (!publicKey) {
      setPosition(null);
      setPositionError(null);
      return;
    }
    void loadPosition();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connection, market.publicKey, publicKey]);

  const amountLamports = useMemo(() => {
    const n = parseFloat(amountSol);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.round(n * LAMPORTS_PER_SOL);
  }, [amountSol]);
  const preview = useMemo(() => previewBuy(amountLamports, market.feeBps), [amountLamports, market.feeBps]);
  const nearestValid = useMemo(
    () => (amountLamports > 0 && !preview.valid ? nearestValidAmount(amountLamports, market.feeBps) : null),
    [amountLamports, preview.valid, market.feeBps]
  );

  const myWinningShares =
    position === null
      ? 0
      : status === "resolvedYes"
        ? position.yesShares.toNumber()
        : status === "resolvedNo"
          ? position.noShares.toNumber()
          : 0;
  const payout = position ? expectedPayout(market, myWinningShares, nowSecs) : 0;
  /** M11: the authority buttons follow the EFFECTIVE authority — the
   * record's authority after a rotation, else `Market.authority`. */
  const isAuthority =
    publicKey !== null && publicKey.equals(effectiveAuthority(market, authorityRecord));
  const canBuy = status === "open" && !ended;
  const canResolve = status === "open" && ended && publicKey !== null;
  // L9: past the claim deadline the program refuses every claim, so
  // the button must not offer a payout figure it cannot pay.
  const claimDeadlinePassed = status !== "open" && nowSecs >= claimDeadlineSecs;
  const canClaim =
    status !== "open" &&
    position !== null &&
    myWinningShares > 0 &&
    !position.claimed &&
    !claimDeadlinePassed &&
    publicKey !== null;
  const canCollect = isAuthority && market.feesCollected.toNumber() > 0;

  // H4: a resolved market whose winning side has zero shares leaves
  // its pool unclaimable by anyone — only the authority can release
  // it, by sweeping the pool to the creator. The program enforces the
  // same gates (WinnersExist / NothingToSweep), so a wrong click is
  // safe; the button is simply never offered when it cannot apply.
  const poolsLamports = market.yesPool.toNumber() + market.noPool.toNumber();
  const winningSharesTotal =
    status === "resolvedYes"
      ? market.totalYesShares.toNumber()
      : status === "resolvedNo"
        ? market.totalNoShares.toNumber()
        : 0;
  const noWinnerPool = status !== "open" && winningSharesTotal === 0 && poolsLamports > 0;
  const canSweep = isAuthority && noWinnerPool;

  // M4: after the 30-day claim deadline, unclaimed winnings sit in
  // the pools with claims refused and sweep_no_winner inapplicable
  // (winners exist) — only the authority + sweep_stale_claims can
  // release them to the creator.
  const canSweepStale = isAuthority && status !== "open" && claimDeadlinePassed && poolsLamports > 0;
  /** True when a stale-claim sweep applies at all (any wallet may see the explainer). */
  const stalePool = status !== "open" && claimDeadlinePassed && poolsLamports > 0;

  // H1 refund: a market that never resolves pays each buyer their net
  // back (shares x 0.01 SOL — the buy fee stays with the creator)
  // once 7 days have passed since the end time.
  const myTotalShares =
    position === null ? 0 : position.yesShares.toNumber() + position.noShares.toNumber();
  const refundAmount = myTotalShares * SHARE_PRICE_LAMPORTS;
  const refundOpensAtSecs = refundOpensAt(market);
  const canRefund =
    status === "open" &&
    ended &&
    nowSecs >= refundOpensAtSecs &&
    position !== null &&
    myTotalShares > 0 &&
    publicKey !== null;
  const refundOpensInSecs = Math.max(0, refundOpensAtSecs - nowSecs);
  // M3: after this deadline a winner's claim fails and the unclaimed
  // remainder can be swept to the creator.
  /**
   * L8: the position's rent (~0.0015 SOL) can be reclaimed once the
   * position can no longer pay out — already claimed, holds no
   * winning shares, or the 30-day claim deadline has passed. The
   * program enforces the same eligibility, so a wrong click is safe.
   */
  const canClosePosition =
    status !== "open" &&
    position !== null &&
    (position.claimed || myWinningShares === 0 || claimDeadlinePassed) &&
    publicKey !== null;

  async function runTx(label: string, build: (program: anchor.Program) => Promise<string>) {
    if (!publicKey || !wallet) {
      push({ kind: "error", title: "Wallet not connected", message: "Connect a wallet to do this." });
      return;
    }
    // M5: never start a second transaction while an earlier one is
    // sent-but-unconfirmed — the user must first check the explorer
    // and clear the state. (Buttons are disabled too; this is the
    // choke point so no call site can bypass it.)
    if (unconfirmed !== null) return;
    setBusy(label);
    txProgress.beginSigning();
    push({ kind: "info", title: `${label}…`, message: "Waiting for your wallet to approve the transaction." });
    let sig: string | undefined;
    try {
      const program = getProgram(connection, wallet.adapter as unknown as anchor.Wallet);
      try {
        sig = await build(program);
      } catch (e) {
        // The log page filled between the page read and the send —
        // retry once. The build re-resolves the append target, so it
        // creates the next page when the current one is full.
        const msg = e instanceof Error ? e.message : String(e);
        if (msg.includes("AuditLogFull") || msg.includes("6017")) {
          sig = await build(program);
        } else {
          throw e;
        }
      }
      txProgress.beginConfirming();
      push({ kind: "info", title: `${label} — sent`, message: "Confirming on devnet…", signature: sig });
      await confirmSignature(connection, sig);
      push({ kind: "success", title: `${label} confirmed`, message: "The on-chain audit log has the new entry.", signature: sig });
      onAction();
      await loadPosition();
    } catch (e) {
      // M9: the action matters for the message (6006 means "already
      // ended" for a buy, "not ended yet" for a resolve).
      const action = label.startsWith("Buy") ? "buy" : label.startsWith("Resolve") ? "resolve" : undefined;
      const info = describeError(e, action);
      // L13: the signature may live on the thrown error instead of
      // the local — resolveAppendTarget attaches the page-creation
      // sub-tx sig when THAT confirmation times out, so the toast
      // still gets an explorer link and the lockout still engages.
      const errSig = sig ?? (e as { signature?: string } | null)?.signature;
      // Retry is only safe before a signature exists. Once the
      // transaction was sent, a retry could double-spend — the toast
      // instead points at the explorer link (attached as `signature`).
      const retryable = info.retryable && errSig === undefined;
      // M5: a confirmation timeout with a signature means the tx may
      // already have landed. Remember it so the form buttons stay
      // disabled until the user checks the explorer and clears it.
      if (
        errSig !== undefined &&
        (e instanceof Error ? e.message : String(e)).includes("Confirmation timed out")
      ) {
        setUnconfirmed({ sig: errSig, label });
      }
      push({
        kind: "error",
        title: `${label} failed`,
        message: info.message,
        signature: errSig,
        ...(retryable
          ? { action: { label: "Retry", onClick: () => void runTx(label, build) } }
          : {}),
      });
    } finally {
      setBusy(null);
      txProgress.reset();
    }
  }

  /**
   * Create page `nextIndex` (previous page `prevPda` must be at least
   * 127 entries — the program allows creation at >= 127 since the M2
   * spill fix). Tolerates the page already existing (created by
   * another user in the meantime). On a confirmation timeout the
   * page-creation signature is attached to the thrown error (L13) so
   * runTx can surface it in the toast and the unconfirmed lockout.
   */
  async function ensureNextPage(
    program: anchor.Program,
    nextIndex: number,
    prevPda: PublicKey
  ): Promise<void> {
    if (!publicKey) throw new Error("Wallet not connected");
    const nextPda = logPagePda(market.publicKey, nextIndex);
    let pageSig: string | undefined;
    try {
      const tx = await (program.methods as any)
        .createAuditLogPage(market.marketId, nextIndex)
        .accounts({
          payer: publicKey,
          market: market.publicKey,
          prevPage: prevPda,
          newPage: nextPda,
          systemProgram: SystemProgram.programId,
        })
        .transaction();
      pageSig = await sendTransaction(tx, connection);
      await confirmSignature(connection, pageSig);
    } catch (e) {
      // Someone else may have created the page first — use it instead
      // of failing.
      // A3-I13: the existence re-check gets its OWN try/catch. If
      // the re-check itself throws (flaky RPC) instead of returning
      // null/a page, the original error — with pageSig attached —
      // must survive: without this the fetch error replaces it, runTx
      // sees no signature and sets no unconfirmed lockout.
      try {
        const existing = await (getReadonlyProgram(connection).account as any).auditLog.fetchNullable(nextPda);
        if (existing) return;
      } catch {
        // Re-check failed; fall through and rethrow the original
        // error (with pageSig attached below) instead of the
        // re-check's error.
      }
      if (pageSig !== undefined) {
        (e as { signature?: string }).signature = pageSig;
      }
      throw e;
    }
  }

  /**
   * Where the next audit-log entry must be appended. The program keeps
   * 128 entries per page; when the current page is full this creates
   * the next page first and returns it as the target. The caller pays
   * ~0.06 SOL rent for the new page account — that is the user whose
   * action fills the page.
   *
   * M2 spill (self-audit #2): some instructions append a SECOND entry
   * — the final claim's dust (kind 9) and the refund's position-rent
   * record (kind 11). When the current page holds exactly 127 entries
   * the first entry fills it and the second has nowhere to go, so the
   * whole instruction rolls back with AuditLogFull and the caller
   * cannot unblock themselves. Pass `spill: true` for those actions:
   * the next page is created first (allowed at >= 127 since the
   * program upgrade) and returned as `spillPda`, to be passed as an
   * extra WRITABLE remaining account after the page-sequence
   * predecessor. The append target itself stays on the current page —
   * the spill page only receives the second entry. (A readonly spill
   * account fails with ReadonlyDataModified — the program writes the
   * spilled entry back explicitly.)
   */
  async function resolveAppendTarget(
    program: anchor.Program,
    opts?: { spill?: boolean }
  ): Promise<{
    pageIndex: number;
    pagePda: PublicKey;
    prevPda: PublicKey | null;
    /** Next page, when `spill` was requested and the current page is at 127 entries. */
    spillPda: PublicKey | null;
  }> {
    if (!publicKey) throw new Error("Wallet not connected");
    const paged = await fetchPagedAuditLog(getReadonlyProgram(connection), market.publicKey);
    if (!paged) throw new Error("Could not read this market's audit log — try again in a moment.");
    const { currentPageIndex, currentPagePda, currentPageEntryCount } = paged;
    if (currentPageEntryCount >= MAX_AUDIT_ENTRIES) {
      const nextIndex = currentPageIndex + 1;
      await ensureNextPage(program, nextIndex, currentPagePda);
      return { pageIndex: nextIndex, pagePda: logPagePda(market.publicKey, nextIndex), prevPda: currentPagePda, spillPda: null };
    }
    if (opts?.spill && currentPageEntryCount === MAX_AUDIT_ENTRIES - 1) {
      const nextIndex = currentPageIndex + 1;
      await ensureNextPage(program, nextIndex, currentPagePda);
      return {
        pageIndex: currentPageIndex,
        pagePda: currentPagePda,
        prevPda: currentPageIndex > 0 ? logPagePda(market.publicKey, currentPageIndex - 1) : null,
        spillPda: logPagePda(market.publicKey, nextIndex),
      };
    }
    return {
      pageIndex: currentPageIndex,
      pagePda: currentPagePda,
      prevPda: currentPageIndex > 0 ? logPagePda(market.publicKey, currentPageIndex - 1) : null,
      spillPda: null,
    };
  }

  /** Remaining-accounts tail for an append to page N >= 1: the previous page. */
  function prevPageMeta(prevPda: PublicKey | null): { pubkey: PublicKey; isWritable: boolean; isSigner: boolean }[] {
    return prevPda ? [{ pubkey: prevPda, isWritable: false, isSigner: false }] : [];
  }

  /**
   * M2: the optional spill page, passed AFTER the page-sequence
   * predecessor — and WRITABLE, or the program's spill write fails.
   */
  function spillMeta(spillPda: PublicKey | null): { pubkey: PublicKey; isWritable: boolean; isSigner: boolean }[] {
    return spillPda ? [{ pubkey: spillPda, isWritable: true, isSigner: false }] : [];
  }

  async function doBuy() {
    if (!preview.valid || !publicKey) return;
    const marketId = market.marketId;
    const amount = amountLamports;
    const sideArg = side === "yes" ? { yes: {} } : { no: {} };
    await runTx(`Buy ${side.toUpperCase()} (${formatSol(amount)})`, async (program) => {
      const t = await resolveAppendTarget(program);
      const tx = await (program.methods as any)
        .buy(marketId, sideArg, new anchor.BN(amount), t.pageIndex)
        .accounts({
          buyer: publicKey,
          market: market.publicKey,
          position: positionPda(market.publicKey, publicKey),
          auditLog: t.pagePda,
          systemProgram: SystemProgram.programId,
        })
        .remainingAccounts(prevPageMeta(t.prevPda))
        .transaction();
      return sendTransaction(tx, connection);
    });
  }

  async function doResolve() {
    if (!publicKey) return;
    const marketId = market.marketId;
    await runTx("Resolve market", async (program) => {
      const t = await resolveAppendTarget(program);
      const tx = await (program.methods as any)
        .resolve(marketId, t.pageIndex)
        .accounts({
          caller: publicKey,
          market: market.publicKey,
          pythFeed: market.pythFeed,
          // #7: the composite record PDA must always be passed; the
          // quote account is the recorded ETH/BTC leg for a composite
          // market, and the base feed again for a plain market (the
          // program ignores it on the legacy path).
          compositeFeed: compositeFeedPda(market.publicKey),
          quoteFeedAccount: compositeFeed ? compositeFeed.quoteFeed : market.pythFeed,
          auditLog: t.pagePda,
        })
        .remainingAccounts(prevPageMeta(t.prevPda))
        .transaction();
      return sendTransaction(tx, connection);
    });
  }

  async function doClaim() {
    if (!publicKey) return;
    const marketId = market.marketId;
    await runTx(`Claim ${formatSol(payout)}`, async (program) => {
      // M2 + A3-L3: a final claim with dust appends a second (kind-9)
      // entry — at 127 entries it spills to the next page, created
      // here first. The spill is passed UNCONDITIONALLY (like
      // doRefund), not from a `claimNeedsSpill()` prediction: that
      // prediction read `market`/`position` from hook state (15 s
      // poll), so a competing winner's claim landing inside the poll
      // window could turn this claim into the final dusty one after
      // the prediction was made — and the AuditLogFull retry rebuilt
      // from the same stale state and failed identically. Passing
      // spill: true costs a possibly-empty page (~0.06 SOL) only when
      // the page is exactly at 127 entries, and it can never
      // mispredict.
      const t = await resolveAppendTarget(program, { spill: true });
      const tx = await (program.methods as any)
        .claim(marketId, t.pageIndex)
        .accounts({
          claimer: publicKey,
          market: market.publicKey,
          position: positionPda(market.publicKey, publicKey),
          auditLog: t.pagePda,
        })
        .remainingAccounts([...prevPageMeta(t.prevPda), ...spillMeta(t.spillPda)])
        .transaction();
      return sendTransaction(tx, connection);
    });
  }

  async function doCollect() {
    if (!publicKey) return;
    const marketId = market.marketId;
    await runTx(`Collect ${formatSol(market.feesCollected)} in fees`, async (program) => {
      const t = await resolveAppendTarget(program);
      const tx = await (program.methods as any)
        .collectFees(marketId, t.pageIndex)
        .accounts({
          authority: publicKey,
          market: market.publicKey,
          authorityRecord: authorityRecordPda(market.publicKey),
          auditLog: t.pagePda,
        })
        .remainingAccounts(prevPageMeta(t.prevPda))
        .transaction();
      return sendTransaction(tx, connection);
    });
  }

  async function doRefund() {
    if (!publicKey) return;
    const marketId = market.marketId;
    await runTx(`Claim ${formatSol(refundAmount)} refund`, async (program) => {
      // M2: every refund appends a second (kind-11 rent) entry — at
      // 127 entries it spills to the next page, created here first.
      const t = await resolveAppendTarget(program, { spill: true });
      const tx = await (program.methods as any)
        .refund(marketId, t.pageIndex)
        .accounts({
          buyer: publicKey,
          market: market.publicKey,
          position: positionPda(market.publicKey, publicKey),
          auditLog: t.pagePda,
        })
        .remainingAccounts([...prevPageMeta(t.prevPda), ...spillMeta(t.spillPda)])
        .transaction();
      return sendTransaction(tx, connection);
    });
  }

  /** H4: authority-only release of a no-winner pool to the creator. */
  async function doSweep() {
    if (!publicKey) return;
    const marketId = market.marketId;
    await runTx(`Sweep ${formatSol(poolsLamports)} pool to creator`, async (program) => {
      const t = await resolveAppendTarget(program);
      const tx = await (program.methods as any)
        .sweepNoWinner(marketId, t.pageIndex)
        .accounts({
          authority: publicKey,
          market: market.publicKey,
          authorityRecord: authorityRecordPda(market.publicKey),
          auditLog: t.pagePda,
        })
        .remainingAccounts(prevPageMeta(t.prevPda))
        .transaction();
      return sendTransaction(tx, connection);
    });
  }

  /**
   * M4: authority-only release of unclaimed winnings after the
   * 30-day claim deadline. Same resolveAppendTarget +
   * authorityRecord pattern as doSweep; the program enforces the
   * deadline and that the pools are non-empty, so a wrong click is
   * safe. Offered only when canSweepStale holds.
   */
  async function doSweepStaleClaims() {
    if (!publicKey) return;
    const marketId = market.marketId;
    await runTx(`Sweep ${formatSol(poolsLamports)} unclaimed winnings to creator`, async (program) => {
      const t = await resolveAppendTarget(program);
      const tx = await (program.methods as any)
        .sweepStaleClaims(marketId, t.pageIndex)
        .accounts({
          authority: publicKey,
          market: market.publicKey,
          authorityRecord: authorityRecordPda(market.publicKey),
          auditLog: t.pagePda,
        })
        .remainingAccounts(prevPageMeta(t.prevPda))
        .transaction();
      return sendTransaction(tx, connection);
    });
  }

  /**
   * H4: one-off repair that sets total_paid_out to exactly what the
   * audit log says. Sync reads ALL pages as remaining accounts, so
   * the append target is resolved first (creating a new page when the
   * current one is full) and the full page list is re-read before the
   * call. Only offered when the log is intact and its payout total
   * actually diverges (see DashboardView's needsSync).
   */
  async function doSync() {
    if (!publicKey) return;
    const marketId = market.marketId;
    await runTx("Sync payouts from the audit log", async (program) => {
      const t = await resolveAppendTarget(program);
      const paged = await fetchPagedAuditLog(getReadonlyProgram(connection), market.publicKey);
      if (!paged) throw new Error("Could not read this market's audit log — try again in a moment.");
      if (paged.currentPageIndex !== t.pageIndex) {
        throw new Error("The audit log changed while preparing the transaction — try again in a moment.");
      }
      const pages = [];
      for (let i = 0; i <= paged.currentPageIndex; i++) {
        pages.push({ pubkey: logPagePda(market.publicKey, i), isWritable: false, isSigner: false });
      }
      const tx = await (program.methods as any)
        .syncPaidOut(marketId, paged.currentPageIndex)
        .accounts({
          authority: publicKey,
          market: market.publicKey,
          authorityRecord: authorityRecordPda(market.publicKey),
          auditLog: paged.currentPagePda,
        })
        .remainingAccounts(pages)
        .transaction();
      return sendTransaction(tx, connection);
    });
  }

  /**
   * M3 (self-audit #2): authority rotation is now TWO steps — the
   * single-step `transfer_authority` was removed from the program
   * because a typo'd or lost new key irreversibly locked fees +
   * sweeps in one click.
   *
   * Step 1 — propose (current effective authority only). This changes
   * NOTHING yet: the old authority keeps gating until the proposed
   * key accepts. Proposing again overwrites the previous proposal.
   */
  async function doProposeAuthority(newAuthority: string) {
    if (!publicKey) return;
    let newAuthorityKey: PublicKey;
    try {
      newAuthorityKey = new PublicKey(newAuthority.trim());
    } catch {
      push({ kind: "error", title: "Invalid address", message: "That is not a valid Solana address." });
      return;
    }
    const marketId = market.marketId;
    await runTx("Propose new authority", async (program) => {
      const tx = await (program.methods as any)
        .proposeAuthority(marketId, newAuthorityKey)
        .accounts({
          authority: publicKey,
          market: market.publicKey,
          authorityRecord: authorityRecordPda(market.publicKey),
          proposal: authorityProposalPda(market.publicKey),
          systemProgram: SystemProgram.programId,
        })
        .transaction();
      return sendTransaction(tx, connection);
    });
    await loadAuthorityProposal();
  }

  /**
   * M3, step 2 — accept (only the PROPOSED key may sign; that
   * signature is the proof the recipient controls the key). The
   * proposal is checked on-chain first, so the Anchor 3012
   * "account not initialized" error for an accept without a proposal
   * almost never surfaces — and when it does, friendlyError explains
   * it in plain language.
   */
  async function doAcceptAuthority() {
    if (!publicKey) return;
    const fresh = await fetchAuthorityProposal(getReadonlyProgram(connection), market.publicKey);
    if (!fresh) {
      push({
        kind: "error",
        title: "No proposal waiting",
        message: "No authority proposal is waiting for your wallet — it may have been cancelled or already accepted.",
      });
      await loadAuthorityProposal();
      return;
    }
    if (!fresh.proposedAuthority.equals(publicKey)) {
      push({
        kind: "error",
        title: "Not the proposed authority",
        message: "This proposal is for a different wallet — only the proposed key can accept it.",
      });
      return;
    }
    // A3-L6: pre-check the F4 7-day expiry BEFORE sending anything.
    // The program rejects an expired proposal with 6042, so
    // accepting on day 8 would burn a fee for a guaranteed failure.
    // The boundary is inclusive (accept at exactly proposedAt +
    // 604800 still succeeds on-chain), so only strictly-past
    // expiry is refused here.
    if (Date.now() / 1000 > fresh.proposedAt.toNumber() + 604800) {
      push({
        kind: "error",
        title: "This proposal has expired",
        message:
          "This authority proposal expired 7 days after it was made — accepting it now would fail on-chain. Ask the market creator to propose again.",
      });
      await loadAuthorityProposal();
      return;
    }
    setAuthorityProposal(fresh);
    const marketId = market.marketId;
    await runTx("Accept market authority", async (program) => {
      const t = await resolveAppendTarget(program);
      const tx = await (program.methods as any)
        .acceptAuthority(marketId, t.pageIndex)
        .accounts({
          newAuthority: publicKey,
          market: market.publicKey,
          authorityRecord: authorityRecordPda(market.publicKey),
          proposal: authorityProposalPda(market.publicKey),
          systemProgram: SystemProgram.programId,
          auditLog: t.pagePda,
        })
        .remainingAccounts(prevPageMeta(t.prevPda))
        .transaction();
      return sendTransaction(tx, connection);
    });
    await loadAuthorityRecord();
    await loadAuthorityProposal();
  }

  /** M3 — withdraw a pending proposal (current effective authority only). */
  async function doCancelProposal() {
    if (!publicKey) return;
    const fresh = await fetchAuthorityProposal(getReadonlyProgram(connection), market.publicKey);
    if (!fresh) {
      push({ kind: "error", title: "No proposal waiting", message: "There is no pending authority proposal to cancel." });
      await loadAuthorityProposal();
      return;
    }
    const marketId = market.marketId;
    await runTx("Cancel authority proposal", async (program) => {
      const tx = await (program.methods as any)
        .cancelProposal(marketId)
        .accounts({
          authority: publicKey,
          market: market.publicKey,
          authorityRecord: authorityRecordPda(market.publicKey),
          proposal: authorityProposalPda(market.publicKey),
        })
        .transaction();
      return sendTransaction(tx, connection);
    });
    await loadAuthorityProposal();
  }

  /**
   * L8: close a settled position and return its rent (~0.0015 SOL)
   * to the owner. Only offered once the position can no longer pay
   * out (claimed, a loser, or past the claim deadline); the program
   * enforces the same eligibility.
   */
  async function doClosePosition() {
    if (!publicKey) return;
    const marketId = market.marketId;
    await runTx("Close position — recover rent", async (program) => {
      const t = await resolveAppendTarget(program);
      const tx = await (program.methods as any)
        .closePosition(marketId, t.pageIndex)
        .accounts({
          owner: publicKey,
          market: market.publicKey,
          position: positionPda(market.publicKey, publicKey),
          auditLog: t.pagePda,
        })
        .remainingAccounts(prevPageMeta(t.prevPda))
        .transaction();
      return sendTransaction(tx, connection);
    });
  }

  return {
    market,
    /** #7: the market's composite record (null = plain base-feed market). */
    compositeFeed,
    /** True when this market settles on the composite ETH oracle. */
    isComposite: compositeFeed !== null,
    side,
    setSide,
    amountSol,
    setAmountSol,
    busy,
    /** Live tx stage ("Waiting for signature…" / "Confirming… Ns") + slow flag. */
    txProgress,
    position,
    positionLoading,
    positionError,
    refreshPosition: () => void loadPosition(),
    status,
    ended,
    thresholdUsd,
    liveUsd,
    liveWinningYes,
    /** Seconds since the settlement price was published (M6). */
    pythAgeSecs,
    /** True when the displayed price is too old to trust (M6). */
    pythStale,
    pythError,
    amountLamports,
    preview,
    nearestValid,
    myWinningShares,
    payout,
    isAuthority,
    /** M11: the authority record's authority, when the market has
     * been rotated (null = never rotated). */
    authorityRecordAuthority: authorityRecord ? authorityRecord.authority : null,
    /** M3: the pending authority proposal, when one is waiting
     * (null = none). Only the proposed key may accept it. */
    authorityProposal,
    /** True when the connected wallet is the proposed new authority. */
    isProposedAuthority:
      publicKey !== null &&
      authorityProposal !== null &&
      publicKey.equals(authorityProposal.proposedAuthority),
    /** Live exponent of this market's settlement feed (L10) — the
     * threshold is scaled by it, not by the registry fallback. */
    pythExponent: pyth?.exponent ?? null,
    canBuy,
    canResolve,
    canClaim,
    canCollect,
    /** L8: the position's rent can be reclaimed (claimed, loser, or
     * past the claim deadline). */
    canClosePosition,
    /** H4: a resolved market with no winning shares and a non-empty pool. */
    noWinnerPool,
    canSweep,
    /** Lamports stranded in a no-winner pool (0 when it does not apply). */
    sweepAmountLamports: poolsLamports,
    /** M4: unclaimed winnings past the 30-day deadline, authority-only. */
    canSweepStale,
    /** True when a stale-claim sweep applies at all (any wallet may see the explainer). */
    stalePool,
    /** Lamports stranded as unclaimed winnings past the deadline. */
    sweepStaleAmountLamports: poolsLamports,
    myTotalShares,
    refundAmount,
    refundOpensAtSecs,
    refundOpensInSecs,
    claimDeadlineSecs,
    canRefund,
    claimDeadlinePassed,
    /** M5: the sent-but-unconfirmed transaction, if any — buttons stay
     * disabled until the user clears it. */
    unconfirmed,
    clearUnconfirmed,
    publicKey,
    doBuy,
    doResolve,
    doClaim,
    doCollect,
    doRefund,
    doSweep,
    doSweepStaleClaims,
    doSync,
    /** M3: two-step authority rotation — propose (current authority),
     * accept (proposed key only), cancel (current authority). */
    doProposeAuthority,
    doAcceptAuthority,
    doCancelProposal,
    doClosePosition,
    marketExplorerUrl,
  };
}

export type MarketDetailState = ReturnType<typeof useMarketDetail>;
export type { TxProgressState };
export { txStageText };
