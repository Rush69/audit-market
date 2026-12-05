import { useMemo } from "react";
import {
  addressExplorerUrl,
  formatSol,
  formatTime,
  shortKey,
  type AuditLogAccount,
  type MarketAccount,
} from "../lib/solana";
import { auditEntryDetail, auditEntryTitle } from "./AuditLog";
import { flattenActivity } from "./RecentActivity";
import { assetForFeed } from "../lib/constants";
import { LogRowSkeleton, Spinner } from "./Skeletons";

/** Every audit-log entry across all markets, newest first. */
export function HistoryView({
  markets,
  logs,
  loading = false,
}: {
  markets: MarketAccount[];
  logs: Map<string, AuditLogAccount>;
  loading?: boolean;
}) {
  const items = useMemo(() => flattenActivity(markets, logs), [markets, logs]);

  return (
    <section>
      <div className="section-head">
        <h2>History</h2>
        <span className="muted small">
          {items.length} {items.length === 1 ? "entry" : "entries"} across {markets.length}{" "}
          {markets.length === 1 ? "market" : "markets"}
        </span>
      </div>
      <p className="muted">
        Every fill, fee, resolution and claim ever written to any market's on-chain audit log, newest first.
      </p>
      {loading && items.length === 0 ? (
        <>
          <p className="muted small skeleton-stage">
            <Spinner size={14} />
            Loading history…
          </p>
          <ol className="log-timeline history-timeline">
            <LogRowSkeleton />
            <LogRowSkeleton />
            <LogRowSkeleton />
          </ol>
        </>
      ) : items.length === 0 ? (
        <div className="empty-state">
          <p className="empty-title">No history yet</p>
          <p className="muted">No market has any audit-log entries yet.</p>
        </div>
      ) : (
        <ol className="log-timeline history-timeline">
          {items.map(({ market, entry: e }) => (
            <li key={`${market.publicKey.toBase58()}-${e.seq.toNumber()}`} className="log-item">
              <span className={`log-dot ${e.kind === 0 ? "log-create" : e.kind === 1 ? "log-buy" : e.kind === 2 ? "log-resolve" : e.kind === 3 ? "log-claim" : e.kind === 5 ? "log-sweep" : e.kind === 6 ? "log-sync" : e.kind === 7 ? "log-refund" : e.kind === 8 ? "log-sweep" : e.kind === 10 ? "log-transfer" : e.kind === 11 ? "log-close" : "log-fees"}`} aria-hidden="true" />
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
                  <span>·</span>
                  <span>{market.question}</span>
                  {e.kind === 1 && (
                    <>
                      <span>·</span>
                      <span>{formatSol(e.amount)}</span>
                    </>
                  )}
                </div>
              </div>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
