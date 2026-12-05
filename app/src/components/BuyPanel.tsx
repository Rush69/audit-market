import { useMemo } from "react";
import {
  formatSol,
  lamportsToSol,
  nearestValidAmount,
  previewBuy,
  type MarketAccount,
} from "../lib/solana";
import { LAMPORTS_PER_SOL, SHARE_PRICE_LAMPORTS } from "../lib/constants";
import { marketStats } from "../lib/marketStats";
import { useWalletBalance } from "../lib/useWalletBalance";
import { txStageText } from "../lib/useTxProgress";
import { Spinner } from "./Skeletons";
import type { MarketDetailState } from "../lib/useMarketDetail";

const QUICK_PCTS = [25, 50, 75, 100];

/**
 * Snap an amount (lamports) to a valid buy: first try downward in
 * 0.01 SOL steps, then fall back to the nearest valid amount above
 * (the same suggestion the form already offers). Pure UI helper — the
 * program's validation (previewBuy) is the authority.
 */
function snapToValidAmount(amountLamports: number, feeBps: number): number | null {
  let a = Math.floor(amountLamports / SHARE_PRICE_LAMPORTS) * SHARE_PRICE_LAMPORTS;
  for (let i = 0; i <= 200 && a > 0; i++, a -= SHARE_PRICE_LAMPORTS) {
    if (previewBuy(a, feeBps).valid) return a;
  }
  return nearestValidAmount(amountLamports, feeBps);
}

export function BuyPanel({ detail }: { detail: MarketDetailState }) {
  const { market, side, setSide, amountSol, setAmountSol, preview, nearestValid, canBuy, busy, txProgress, publicKey, unconfirmed, doBuy } =
    detail;
  const bal = useWalletBalance();
  const balance = bal.balance;
  const stats = marketStats(market);
  const isBuying = busy !== null && busy.startsWith("Buy");
  const buyStageText = isBuying ? txStageText(txProgress) : null;

  // Leave a small buffer for the transaction fee itself.
  const sufficient =
    balance === null || detail.amountLamports <= 0
      ? null
      : balance >= lamportsToSol(detail.amountLamports) + 0.01;

  const quickLabel = useMemo(() => (side === "yes" ? "YES" : "NO"), [side]);

  function setQuick(pct: number) {
    if (balance === null) return;
    const spendable = Math.max(0, balance - 0.01);
    const targetSol = Math.floor(spendable * (pct / 100) * 100) / 100;
    const targetLamports = Math.round(targetSol * LAMPORTS_PER_SOL);
    const valid = snapToValidAmount(targetLamports, market.feeBps);
    if (valid !== null) {
      setAmountSol(String(lamportsToSol(valid)));
    } else {
      setAmountSol(String(targetSol));
    }
  }

  return (
    <section className="panel buy-panel" aria-label="Buy shares">
      <div className="panel-head">
        <h2>Buy Shares</h2>
        <span className="muted small">1 share = {formatSol(SHARE_PRICE_LAMPORTS)}</span>
      </div>

      {!canBuy && (
        <p className="muted">
          {detail.status !== "open"
            ? "This market is resolved — buying is closed."
            : "This market has ended — buying is closed. It can be resolved now."}
        </p>
      )}

      {canBuy && (
        <>
          <div className="side-toggle" role="tablist" aria-label="Choose a side">
            <button
              className={side === "yes" ? "side-btn side-yes active" : "side-btn side-yes"}
              onClick={() => setSide("yes")}
            >
              YES
              <span className="side-pct">({Math.round(stats.yesPct)}%)</span>
            </button>
            <button
              className={side === "no" ? "side-btn side-no active" : "side-btn side-no"}
              onClick={() => setSide("no")}
            >
              NO
              <span className="side-pct">({Math.round(100 - stats.yesPct)}%)</span>
            </button>
          </div>

          <label className="field-label" htmlFor="buy-amount">
            Amount (SOL)
          </label>
          <input
            id="buy-amount"
            className="field-input"
            type="number"
            min="0"
            step="0.01"
            inputMode="decimal"
            value={amountSol}
            onChange={(e) => setAmountSol(e.target.value)}
            placeholder="1"
          />
          <div className="quick-amounts" role="group" aria-label="Quick amounts as a share of your balance">
            {QUICK_PCTS.map((pct) => (
              <button
                key={pct}
                className="chip"
                disabled={balance === null || balance <= 0.01}
                onClick={() => setQuick(pct)}
                title={balance === null ? "Connect a wallet to use quick amounts" : `${pct}% of your balance`}
              >
                {pct === 100 ? "Max" : `${pct}%`}
              </button>
            ))}
          </div>

          <div className="preview">
            <div className="preview-row">
              <span>You pay</span>
              <strong>{formatSol(detail.amountLamports)}</strong>
            </div>
            <div className="preview-row">
              <span>Fee ({(market.feeBps / 100).toFixed(market.feeBps % 100 === 0 ? 0 : 2)}%)</span>
              <span>{formatSol(preview.feeLamports)}</span>
            </div>
            <div className="preview-row">
              <span>Goes into the pool</span>
              <span>{formatSol(preview.netLamports)}</span>
            </div>
            <div className="preview-row preview-total">
              <span>You&rsquo;ll receive</span>
              {/* L6: the share count is exact (1 share = 0.01 SOL net),
                  not approximate — the "≈" was wrong. */}
              <strong>
                {preview.valid ? `${preview.shares.toLocaleString()} ${quickLabel} shares` : "—"}
              </strong>
            </div>
            <p className="preview-note">
              Winners split the whole pool (both sides) in proportion to their winning shares. If nobody holds the
              winning side, the whole pool goes to the market creator. If a market never resolves, buyers can claim
              a net refund (minus the buy fee) 7 days after the end — and winners must claim within 30 days of the
              latest possible settlement, or unclaimed winnings go to the creator.
            </p>
          </div>

          {detail.amountLamports > 0 && !preview.valid && (
            <div className="field-error" role="alert">
              {preview.error}
              {nearestValid !== null && (
                <>
                  {" "}
                  <button
                    className="link-button"
                    onClick={() => setAmountSol(String(lamportsToSol(nearestValid)))}
                  >
                    Use {formatSol(nearestValid)} instead
                  </button>
                </>
              )}
            </div>
          )}

          <button
            className={`buy-button ${side === "yes" ? "buy-yes" : "buy-no"}`}
            disabled={!preview.valid || busy !== null || !publicKey || sufficient === false || unconfirmed !== null}
            onClick={() => void doBuy()}
          >
            {isBuying ? (
              <span className="btn-content">
                <Spinner size={15} />
                {buyStageText ?? "Waiting…"}
              </span>
            ) : !publicKey ? (
              "Connect wallet to buy"
            ) : (
              <>
                <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true">
                  <path d="M13 2 4.5 13.5H11L9.5 22 19 10h-6.5L13 2Z" />
                </svg>{" "}
                Buy {side.toUpperCase()} shares
              </>
            )}
          </button>

          {isBuying && txProgress.slow && (
            <p className="muted small slow-note">
              Still waiting for confirmation — this can take a while on devnet. Check the toast's explorer link to
              see if it landed before trying again.
            </p>
          )}

          <p className="balance-line">
            {publicKey === null && <span className="muted">Connect Phantom or Solflare (devnet) to buy.</span>}
            {publicKey !== null && bal.loading && balance === null && !bal.error && (
              <span className="muted">
                <Spinner size={12} /> Reading your balance…
              </span>
            )}
            {publicKey !== null && bal.error && (
              <span className="muted">
                Could not read your balance —{" "}
                <button className="link-button" onClick={() => bal.refresh()}>
                  Retry
                </button>
              </span>
            )}
            {publicKey !== null && balance !== null && (
              <>
                <span className="muted">Balance: {balance.toFixed(3)} SOL · </span>
                {sufficient === true && <span className="yes-text">Sufficient ✓</span>}
                {sufficient === false && <span className="no-text">Insufficient for this amount</span>}
                {sufficient === null && <span className="muted">enter an amount to check</span>}
              </>
            )}
          </p>
        </>
      )}
    </section>
  );
}

export type { MarketAccount };
