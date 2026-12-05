import { useEffect, useState } from "react";
import {
  addressExplorerUrl,
  formatSol,
  formatTime,
  shortKey,
  verifyAuditLog,
  verifyBadgeState,
  type AuditEntry,
  type AuditLogAccount,
  type MarketAccount,
} from "../lib/solana";
import { rawToDollars } from "../lib/pyth";
import { assetForFeed } from "../lib/constants";
import { useMarketConservation } from "../lib/useMarketConservation";
import { useActorValidationInputs } from "../lib/useActorValidation";
import { AuditLogSkeleton } from "./Skeletons";

const KIND_LABEL: Record<number, string> = {
  0: "Market created",
  1: "Shares bought",
  2: "Market resolved",
  3: "Payout claimed",
  4: "Fees collected",
  5: "Pool swept",
  6: "Payouts synced",
  7: "Refund issued",
  8: "Stale winnings swept",
  9: "Dust to fees",
  10: "Authority transferred",
  11: "Position closed",
};

const KIND_CLASS: Record<number, string> = {
  0: "log-create",
  1: "log-buy",
  2: "log-resolve",
  3: "log-claim",
  4: "log-fees",
  5: "log-sweep",
  6: "log-sync",
  7: "log-refund",
  8: "log-sweep",
  9: "log-fees",
  10: "log-transfer",
  11: "log-close",
};

function sideLabel(side: number): string {
  if (side === 1) return "YES";
  if (side === 2) return "NO";
  return "—";
}

export function auditEntryTitle(e: AuditEntry): string {
  if (e.kind === 1) return `Bought ${sideLabel(e.side)} shares`;
  // Framed as a market event, not a personal win: the row also shows
  // the resolver's address, so a bare "YES won" reads as if the
  // resolver won — even when they held the losing side (Rico's NO
  // position in the $72.71 market, 2026-11-27).
  if (e.kind === 2) return `Market resolved — ${sideLabel(e.side)} won`;
  return KIND_LABEL[e.kind] ?? `Action ${e.kind}`;
}

/**
 * Detail line for a log entry. The resolve entry's price is in the
 * market's feed scale, so callers pass the market's exponent
 * (SOL and BTC are both -8 today, but the scale belongs to the feed,
 * not to the UI).
 */
export function auditEntryDetail(e: AuditEntry, exponent = -8): string {
  if (e.kind === 0) return "Market opened for buying";
  if (e.kind === 1) {
    return `${formatSol(e.amount)} paid · ${formatSol(e.price)} per share`;
  }
  if (e.kind === 2) {
    return `Pyth price at resolve: $${rawToDollars(e.price, exponent).toFixed(2)}`;
  }
  if (e.kind === 3) return `${formatSol(e.amount)} paid to the winner`;
  if (e.kind === 4) return `${formatSol(e.amount)} withdrawn by the creator`;
  if (e.kind === 5)
    return `${formatSol(e.amount)} swept to the creator — no ${sideLabel(e.side)} shares held`;
  if (e.kind === 6) return `Total paid out synced to ${formatSol(e.amount)} from the log`;
  if (e.kind === 7)
    return `${formatSol(e.amount)} refunded to the buyer — net of the buy fee, which stays with the creator`;
  if (e.kind === 8)
    return `${formatSol(e.amount)} in unclaimed winnings swept to the creator after the claim deadline`;
  if (e.kind === 9)
    return `${formatSol(e.amount)} left over from the final claim's rounding, booked to fees`;
  if (e.kind === 10)
    // The entry carries the NEW (accepting) authority as actor
    // (accept_authority.rs logs `new_authority`), not the old one —
    // the old authority lives in the AuthorityTransferred event
    // only as context, not in the fixed 66-byte entry. Never show
    // market.authority here: only the latest transfer's authority
    // matches it.
    return "Authority transferred — see the transaction logs for the new authority";
  if (e.kind === 11) return `${formatSol(e.amount)} rent returned to the owner`;
  return "";
}

export function AuditLog({
  market,
  log,
  compact = false,
  /** True while the log is still being fetched (initial load or refetch). */
  loading = false,
  /** Plain-language fetch error for this market's log, or null. */
  error = null,
  /** Re-fetch this market's log (the Retry button). */
  onRetry,
}: {
  market: MarketAccount;
  log: AuditLogAccount | null;
  /** Compact mode for the dashboard's right rail: hides the intro text. */
  compact?: boolean;
  loading?: boolean;
  error?: string | null;
  onRetry?: () => void;
}) {
  const [retrying, setRetrying] = useState(false);

  // The retry finished once a log arrived or the error changed.
  useEffect(() => {
    setRetrying(false);
  }, [log, error]);

  // Conservation (Percolator lesson 1): the market account must hold
  // exactly rent + pools + fees. Called before the early returns
  // below (hooks cannot run after them); null while loading or when
  // the RPC read fails, in which case the replay runs without it.
  const conservation = useMarketConservation(market.publicKey);
  /** Ground truth for the audit-log actor check (see solana.ts):
   * position owners + effective authority. Null while loading —
   * verifyAuditLog then runs its log-internal fallback checks. */
  const actorInputs = useActorValidationInputs(market);

  if (!log && loading) {
    return (
      <div className="audit-log">
        {!compact && <h3>Audit log</h3>}
        <AuditLogSkeleton />
      </div>
    );
  }

  if (!log && error) {
    return (
      <div className="audit-log">
        {!compact && <h3>Audit log</h3>}
        <div className="error-box" role="alert">
          <strong>Could not load the audit log.</strong>
          <p>{error}</p>
          {onRetry && (
            <button
              className="secondary-button"
              disabled={retrying}
              onClick={() => {
                setRetrying(true);
                onRetry();
              }}
            >
              {retrying ? "Retrying…" : "Retry"}
            </button>
          )}
        </div>
      </div>
    );
  }

  if (!log) {
    return (
      <div className="audit-log">
        {!compact && <h3>Audit log</h3>}
        <p className="muted">No audit log found for this market yet.</p>
      </div>
    );
  }

  const verification = verifyAuditLog(market, log.entries, {
    ...(conservation ?? {}),
    ...(actorInputs ?? {}),
  });
  const entries = [...log.entries].sort((a, b) => a.seq.toNumber() - b.seq.toNumber());

  return (
    <div className="audit-log">
      <div className="audit-head">
        {!compact && <h3>On-chain audit log</h3>}
        <span className="audit-count">
          {log.entries.length} {log.entries.length === 1 ? "entry" : "entries"} · {log.pageCount}{" "}
          {log.pageCount === 1 ? "page" : "pages"}
        </span>
      </div>
      {!compact && (
        <p className="audit-intro">
          Every fill, fee, resolution and claim is written to this market's
          on-chain log — and emitted as an event. Anyone can replay it to
          check the market's math.
        </p>
      )}

      {/* A3-L5: the badge is three-state, not fail-open. When the
          replay passes but the conservation leg never ran
          (conservationOk === null — still loading, or the RPC read
          failed), the badge says so instead of showing full green
          over a balance that was never checked. A donation to the
          market PDA creates exactly the surplus conservation exists
          to catch; a green badge over an unchecked balance would
          hide it. */}
      {verifyBadgeState(verification) === "ok" ? (
        <div className="verify-badge verify-ok" role="status">
          <span aria-hidden="true">✓</span> Log reconciles with the market account
          <span className="verify-detail">{verification.detail}</span>
        </div>
      ) : verifyBadgeState(verification) === "pending" ? (
        <div className="verify-badge verify-pending" role="status">
          <span aria-hidden="true">◷</span> Log replays OK — balance check pending
          <span className="verify-detail">
            {verification.detail} The market-account balance has not been checked yet (still loading, or the
            balance read failed) — the conservation check will confirm the account holds exactly rent + pools
            + fees once it lands.
          </span>
        </div>
      ) : (
        <div className="verify-badge verify-bad" role="status">
          <span aria-hidden="true">⚠</span> Log does not reconcile
          <span className="verify-detail">{verification.detail}</span>
        </div>
      )}

      {entries.length === 0 ? (
        <p className="muted">No entries yet.</p>
      ) : (
        <ol className="log-timeline">
          {entries.map((e) => (
            <li key={e.seq.toNumber()} className="log-item">
              <span className={`log-dot ${KIND_CLASS[e.kind] ?? ""}`} aria-hidden="true" />
              <div className="log-body">
                <div className="log-title-row">
                  <span className="log-title">{auditEntryTitle(e)}</span>
                  <span className="log-seq">#{e.seq.toNumber()}</span>
                </div>
                <div className="log-detail">{auditEntryDetail(e, assetForFeed(market.pythFeed)?.exponent ?? -8)}</div>
                <div className="log-meta">
                  <a href={addressExplorerUrl(e.actor.toBase58())} target="_blank" rel="noreferrer">
                    {shortKey(e.actor)}
                  </a>
                  <span>·</span>
                  <span>{formatTime(e.timestamp.toNumber())}</span>
                </div>
              </div>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
