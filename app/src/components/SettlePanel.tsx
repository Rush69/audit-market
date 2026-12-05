import { useState } from "react";
import { PublicKey } from "@solana/web3.js";
import { formatCountdown, formatSol, formatTime, shortKey } from "../lib/solana";
import { txStageText } from "../lib/useTxProgress";
import { Spinner } from "./Skeletons";
import type { MarketDetailState } from "../lib/useMarketDetail";

/** Your position in this market + the settle actions (resolve / claim / collect fees / refund / sweep / sync). */
export function SettlePanel({
  detail,
  needsSync,
  refundBreakdown = null,
}: {
  detail: MarketDetailState;
  needsSync?: boolean;
  /**
   * The connected wallet's refund breakdown from the audit log
   * (gross deposited, fee paid, net refund). Shown next to the
   * refund button when it reconciles with the position-derived
   * refund amount; null when the wallet has no buys in this log.
   */
  refundBreakdown?: {
    grossLamports: number;
    feeLamports: number;
    netLamports: number;
    shares: number;
  } | null;
}) {
  const { market, position, positionLoading, positionError, refreshPosition, status, ended, payout, myWinningShares, isAuthority, authorityRecordAuthority, authorityProposal, isProposedAuthority, canResolve, canClaim, canCollect, canClosePosition, canRefund, refundAmount, refundOpensAtSecs, claimDeadlineSecs, claimDeadlinePassed, noWinnerPool, canSweep, sweepAmountLamports, canSweepStale, stalePool, sweepStaleAmountLamports, unconfirmed, busy, txProgress, publicKey, doResolve, doClaim, doCollect, doRefund, doSweep, doSweepStaleClaims, doSync, doProposeAuthority, doAcceptAuthority, doCancelProposal, doClosePosition } =
    detail;

  const isResolving = busy === "Resolve market";
  const isClaiming = busy !== null && busy.startsWith("Claim") && !busy.includes("refund");
  const isRefunding = busy !== null && busy.startsWith("Claim") && busy.includes("refund");
  const isCollecting = busy !== null && busy.startsWith("Collect");
  const isSweeping = busy !== null && busy.startsWith("Sweep") && !busy.includes("unclaimed");
  const isSweepingStale = busy !== null && busy.startsWith("Sweep") && busy.includes("unclaimed");
  const isSyncing = busy !== null && busy.startsWith("Sync");
  const isProposing = busy !== null && busy.startsWith("Propose");
  const isAccepting = busy !== null && busy.startsWith("Accept market authority");
  const isCancelling = busy !== null && busy.startsWith("Cancel authority proposal");
  const isClosing = busy !== null && busy.startsWith("Close position");
  const stageText = txStageText(txProgress);
  const anySettling = isResolving || isClaiming || isCollecting || isSweeping || isSweepingStale || isSyncing || isProposing || isAccepting || isCancelling;

  // M3: two-step authority rotation. The current authority proposes a
  // new address (typed twice — a typo'd address used to lock fees +
  // sweeps in one click under the old single-step transfer); nothing
  // changes until the PROPOSED wallet accepts, proving it controls
  // the key. The proposal can be withdrawn by the current authority.
  const [newAuthority, setNewAuthority] = useState("");
  const [confirmAuthority, setConfirmAuthority] = useState("");
  const currentAuthority = authorityRecordAuthority ?? market.authority;
  let newAuthorityValid = false;
  try {
    const parsed = new PublicKey(newAuthority.trim());
    newAuthorityValid =
      parsed.equals(new PublicKey(confirmAuthority.trim())) && !parsed.equals(currentAuthority);
  } catch {
    newAuthorityValid = false;
  }
  const pendingProposal = authorityProposal?.proposedAuthority ?? null;

  return (
    <section className="panel settle-panel" aria-label="Settle this market">
      <h2>Your position</h2>
      {!publicKey && <p className="muted">Connect your wallet to see your shares in this market.</p>}
      {publicKey && positionLoading && !position && (
        <p className="muted">
          <Spinner size={13} /> Loading your position…
        </p>
      )}
      {publicKey && positionError && (
        <div className="error-box" role="alert">
          <strong>Could not load your position.</strong>
          <p>{positionError}</p>
          <button className="secondary-button" onClick={() => refreshPosition()}>
            Retry
          </button>
        </div>
      )}
      {publicKey && !positionLoading && !positionError && !position && (
        <p className="muted">You hold no shares in this market yet.</p>
      )}
      {publicKey && position && (
        <>
          <div className="preview-row">
            <span>YES shares</span>
            <strong className="yes-text">{position.yesShares.toNumber().toLocaleString()}</strong>
          </div>
          <div className="preview-row">
            <span>NO shares</span>
            <strong className="no-text">{position.noShares.toNumber().toLocaleString()}</strong>
          </div>
          {status !== "open" && (
            <div className="preview-row">
              <span>Expected payout</span>
              <strong>{position.claimed ? "Already claimed ✓" : formatSol(payout)}</strong>
            </div>
          )}
          {status !== "open" && myWinningShares === 0 && (
            <p className="muted small">Your side did not win — nothing to claim.</p>
          )}
        </>
      )}

      <h2 className="settle-title">Settle this market</h2>
      <p className="muted small">
        Anyone can resolve a market after its end time. The live Pyth price decides the winner — there is no admin
        price.
      </p>
      <button className="action-button" disabled={!canResolve || busy !== null || unconfirmed !== null} onClick={() => void doResolve()}>
        {isResolving ? (
          <span className="btn-content">
            <Spinner size={15} />
            {stageText ?? "Resolving…"}
          </span>
        ) : (
          "Resolve market"
        )}
      </button>
      {!ended && status === "open" && <p className="muted small">Resolving opens after the end time.</p>}
      {!publicKey && <p className="muted small">Connect a wallet to resolve.</p>}

      <button className="action-button action-primary" disabled={!canClaim || busy !== null || unconfirmed !== null} onClick={() => void doClaim()}>
        {isClaiming ? (
          <span className="btn-content">
            <Spinner size={15} />
            {stageText ?? "Claiming…"}
          </span>
        ) : (
          `Claim ${payout > 0 ? formatSol(payout) : "payout"}`
        )}
      </button>
      {status !== "open" && !canClaim && position && position.claimed && (
        <p className="muted small">You have already claimed this payout.</p>
      )}
      {status !== "open" && !claimDeadlinePassed && (
        <p className="muted small">
          Winners must claim by {formatTime(claimDeadlineSecs)} — after that, unclaimed winnings go to the market
          creator.
        </p>
      )}
      {status !== "open" && claimDeadlinePassed && (
        <p className="muted small">
          The claim deadline ({formatTime(claimDeadlineSecs)}) has passed — unclaimed winnings go to the market
          creator.
        </p>
      )}

      {/* L8: close a settled position and get its rent (~0.0015 SOL)
          back. Only offered once the position can no longer pay out
          (claimed, a loser, or past the claim deadline). */}
      {status !== "open" && position !== null && canClosePosition && (
        <>
          <button className="action-button" disabled={busy !== null || unconfirmed !== null} onClick={() => void doClosePosition()}>
            {isClosing ? (
              <span className="btn-content">
                <Spinner size={15} />
                {stageText ?? "Closing…"}
              </span>
            ) : (
              "Close position — recover rent"
            )}
          </button>
          <p className="muted small">
            Your position can no longer pay out, so you can close it and get its rent (~0.0015 SOL) back.
          </p>
        </>
      )}

      {status === "open" && ended && position !== null && (position.yesShares.toNumber() + position.noShares.toNumber()) > 0 && (
        <>
          {/* Refund breakdown, replayed from the audit log (see
              refundBreakdownFor in solana.ts): gross deposited, fee
              paid, net refund. Shown only when the log's net
              reconciles with the position-derived refund amount —
              otherwise the button's figure stands alone rather than
              showing a number the log does not support. */}
          {refundBreakdown !== null && refundBreakdown.netLamports === refundAmount && (
            <div className="preview" role="group" aria-label="Refund breakdown">
              <div className="preview-row">
                <span>You deposited (gross)</span>
                <strong>{formatSol(refundBreakdown.grossLamports)}</strong>
              </div>
              <div className="preview-row">
                <span>Fee paid ({(market.feeBps / 100).toFixed(market.feeBps % 100 === 0 ? 0 : 2)}%)</span>
                <strong>{formatSol(refundBreakdown.feeLamports)}</strong>
              </div>
              <div className="preview-row preview-total">
                <span>Net refund ({refundBreakdown.shares} shares)</span>
                <strong>{formatSol(refundBreakdown.netLamports)}</strong>
              </div>
            </div>
          )}
          <button className="action-button" disabled={!canRefund || busy !== null || unconfirmed !== null} onClick={() => void doRefund()}>
            {isRefunding ? (
              <span className="btn-content">
                <Spinner size={15} />
                {stageText ?? "Refunding…"}
              </span>
            ) : (
              `Claim ${formatSol(refundAmount)} refund`
            )}
          </button>
          {canRefund ? (
            <p className="muted small">
              This market never resolved — get your net buy amount back. The buy fee stays with the creator.
              Claim it promptly: if you never refund, your funds stay locked in this market — there is no later
              sweep for a market that never resolves.
            </p>
          ) : (
            <p className="muted small">
              This market never resolved. Refunds open {formatTime(refundOpensAtSecs)} (7 days after the end —{" "}
              {formatCountdown(refundOpensAtSecs)} left). Once refunds open, claim yours promptly — if you never
              refund, your funds stay locked in this market with no later way to recover them.
            </p>
          )}
        </>
      )}

      {isAuthority && (
        <>
          <button className="action-button" disabled={!canCollect || busy !== null || unconfirmed !== null} onClick={() => void doCollect()}>
            {isCollecting ? (
              <span className="btn-content">
                <Spinner size={15} />
                {stageText ?? "Collecting…"}
              </span>
            ) : (
              `Collect ${formatSol(market.feesCollected)} in fees`
            )}
          </button>
          <p className="muted small">
            Only the market creator can collect fees. Fees may be collected any time — they are separate from the
            pools, so collecting early does not affect payouts.
          </p>
          {/* M3: two-step authority rotation. Proposing changes
              nothing — the old authority keeps gating until the
              proposed wallet accepts, proving it controls the key. */}
          <h3 className="settle-subtitle">Transfer authority</h3>
          <p className="muted small">
            Move fee collection, pool sweeps and payout syncs to a new wallet — in two steps, so a typo can never
            lock the market: you propose, the new wallet accepts. The rotation is written to the audit log when
            accepted.
          </p>
          {pendingProposal && (
            <p className="muted small">
              Pending proposal: <strong>{shortKey(pendingProposal)}</strong> (proposed{" "}
              {formatTime(authorityProposal!.proposedAt.toNumber())}, expires{" "}
              {formatTime(authorityProposal!.proposedAt.toNumber() + 604800)}).{" "}
              {isProposedAuthority
                ? "This proposal is for your wallet — accept below to take over."
                : "Nothing has changed yet — the current authority still gates this market."}
            </p>
          )}
          {isProposedAuthority && pendingProposal && (
            <button
              className="action-button action-primary"
              disabled={busy !== null || unconfirmed !== null}
              onClick={() => void doAcceptAuthority()}
            >
              {isAccepting ? (
                <span className="btn-content">
                  <Spinner size={15} />
                  {stageText ?? "Accepting…"}
                </span>
              ) : (
                "Accept market authority"
              )}
            </button>
          )}
          <input
            className="field-input"
            type="text"
            placeholder="New authority address"
            value={newAuthority}
            onChange={(e) => setNewAuthority(e.target.value)}
            disabled={busy !== null || unconfirmed !== null}
            aria-label="New authority address"
          />
          <input
            className="field-input"
            type="text"
            placeholder="Type the new authority address again to confirm"
            value={confirmAuthority}
            onChange={(e) => setConfirmAuthority(e.target.value)}
            disabled={busy !== null || unconfirmed !== null}
            aria-label="Confirm new authority address"
          />
          <button
            className="action-button"
            disabled={!newAuthorityValid || busy !== null || unconfirmed !== null}
            onClick={() => {
              void doProposeAuthority(newAuthority);
              setNewAuthority("");
              setConfirmAuthority("");
            }}
          >
            {isProposing ? (
              <span className="btn-content">
                <Spinner size={15} />
                {stageText ?? "Proposing…"}
              </span>
            ) : (
              "Propose new authority"
            )}
          </button>
          {pendingProposal && (
            <button
              className="action-button"
              disabled={busy !== null || unconfirmed !== null}
              onClick={() => void doCancelProposal()}
            >
              {isCancelling ? (
                <span className="btn-content">
                  <Spinner size={15} />
                  {stageText ?? "Cancelling…"}
                </span>
              ) : (
                "Cancel pending proposal"
              )}
            </button>
          )}
        </>
      )}

      {/* M3: the proposed wallet sees its accept button even when it is
          not the current authority. */}
      {isProposedAuthority && pendingProposal && !isAuthority && (
        <>
          <h3 className="settle-subtitle">Authority proposal for you</h3>
          <p className="muted small">
            The market creator proposed transferring authority to your wallet ({shortKey(pendingProposal)}). Accepting
            proves you control this key and moves fee collection, pool sweeps and payout syncs to you. The rotation
            is written to the audit log. This proposal expires{" "}
            {formatTime(authorityProposal!.proposedAt.toNumber() + 604800)} (7 days after it was proposed) — after
            that, ask the creator to propose again.
          </p>
          <button
            className="action-button action-primary"
            disabled={busy !== null || unconfirmed !== null}
            onClick={() => void doAcceptAuthority()}
          >
            {isAccepting ? (
              <span className="btn-content">
                <Spinner size={15} />
                {stageText ?? "Accepting…"}
              </span>
            ) : (
              "Accept market authority"
            )}
          </button>
        </>
      )}

      {/* H4: a resolved market with no winning shares strands its pool
          — nobody can claim it. Only the creator can release it, by
          sweeping the whole pool to the creator. */}
      {noWinnerPool && (
        <>
          {isAuthority ? (
            <>
              <button className="action-button" disabled={!canSweep || busy !== null || unconfirmed !== null} onClick={() => void doSweep()}>
                {isSweeping ? (
                  <span className="btn-content">
                    <Spinner size={15} />
                    {stageText ?? "Sweeping…"}
                  </span>
                ) : (
                  `Sweep ${formatSol(sweepAmountLamports)} pool to creator`
                )}
              </button>
              <p className="muted small">
                Nobody holds the winning side, so the whole pool goes to the market creator. This is the rule buyers
                agree to when they buy.
              </p>
            </>
          ) : (
            <p className="muted small">
              Nobody holds the winning side — the whole pool goes to the market creator.
            </p>
          )}
        </>
      )}

      {/* M4: after the 30-day claim deadline, unclaimed winnings
          strand in the pools — claims are refused and sweep_no_winner
          cannot apply (winners exist). Only the creator can release
          them, by sweeping the remainder to the creator. */}
      {stalePool && (
        <>
          {isAuthority ? (
            <>
              <button className="action-button" disabled={!canSweepStale || busy !== null || unconfirmed !== null} onClick={() => void doSweepStaleClaims()}>
                {isSweepingStale ? (
                  <span className="btn-content">
                    <Spinner size={15} />
                    {stageText ?? "Sweeping…"}
                  </span>
                ) : (
                  `Sweep ${formatSol(sweepStaleAmountLamports)} unclaimed winnings to creator`
                )}
              </button>
              <p className="muted small">
                The claim deadline has passed, so winners can no longer claim — the unclaimed remainder goes to the
                market creator. This is the rule buyers agree to when they buy.
              </p>
            </>
          ) : (
            <p className="muted small">
              The claim deadline has passed — unclaimed winnings go to the market creator.
            </p>
          )}
        </>
      )}

      {/* H4: one-off repair, offered only when the log is intact and its
          payout total actually diverges from the market account. On a
          correctly recorded market this never appears. */}
      {isAuthority && needsSync && (
        <>
          <button className="action-button" disabled={busy !== null || unconfirmed !== null} onClick={() => void doSync()}>
            {isSyncing ? (
              <span className="btn-content">
                <Spinner size={15} />
                {stageText ?? "Syncing…"}
              </span>
            ) : (
              "Sync payouts from the audit log"
            )}
          </button>
          <p className="muted small">
            The payout total on this market does not match its audit log — syncing sets it to exactly what the log
            says.
          </p>
        </>
      )}

      {anySettling && txProgress.slow && (
        <p className="muted small slow-note">
          Still waiting for confirmation — this can take a while on devnet. Check the toast's explorer link to see
          if it landed before trying again.
        </p>
      )}
    </section>
  );
}
