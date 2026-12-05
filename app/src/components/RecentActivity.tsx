import { useMemo } from "react";
import {
  addressExplorerUrl,
  formatSol,
  formatTime,
  shortKey,
  type AuditEntry,
  type AuditLogAccount,
  type MarketAccount,
} from "../lib/solana";
import { auditEntryTitle } from "./AuditLog";
import { LogRowSkeleton, Spinner } from "./Skeletons";

export interface ActivityItem {
  market: MarketAccount;
  entry: AuditEntry;
}

export function flattenActivity(
  markets: MarketAccount[],
  logs: Map<string, AuditLogAccount>
): ActivityItem[] {
  const items: ActivityItem[] = [];
  for (const m of markets) {
    const log = logs.get(m.publicKey.toBase58());
    if (!log) continue;
    for (const e of log.entries) items.push({ market: m, entry: e });
  }
  items.sort((a, b) => {
    const ta = a.entry.timestamp.toNumber();
    const tb = b.entry.timestamp.toNumber();
    if (tb !== ta) return tb - ta;
    return b.entry.seq.toNumber() - a.entry.seq.toNumber();
  });
  return items;
}

function KindIcon({ kind }: { kind: number }) {
  if (kind === 1)
    return (
      <span className="act-icon act-buy" aria-hidden="true">
        ↑
      </span>
    );
  if (kind === 2)
    return (
      <span className="act-icon act-resolve" aria-hidden="true">
        ✓
      </span>
    );
  if (kind === 3)
    return (
      <span className="act-icon act-claim" aria-hidden="true">
        ◉
      </span>
    );
  if (kind === 4)
    return (
      <span className="act-icon act-fees" aria-hidden="true">
        ⬇
      </span>
    );
  // L5: sweep/sync/refund/dust/transfer/close rows used to fall
  // through to the "+" create icon. Each kind gets its own icon now.
  if (kind === 5 || kind === 8)
    return (
      <span className="act-icon act-sweep" aria-hidden="true">
        ⇪
      </span>
    );
  if (kind === 6)
    return (
      <span className="act-icon act-sync" aria-hidden="true">
        ↻
      </span>
    );
  if (kind === 7)
    return (
      <span className="act-icon act-refund" aria-hidden="true">
        ↩
      </span>
    );
  if (kind === 9)
    return (
      <span className="act-icon act-fees" aria-hidden="true">
        ✦
      </span>
    );
  if (kind === 10)
    return (
      <span className="act-icon act-transfer" aria-hidden="true">
        ⇄
      </span>
    );
  if (kind === 11)
    return (
      <span className="act-icon act-close" aria-hidden="true">
        ✕
      </span>
    );
  return (
    <span className="act-icon act-create" aria-hidden="true">
      +
    </span>
  );
}

/** Latest audit-log entries across all markets, newest first. */
export function RecentActivity({
  markets,
  logs,
  live,
  limit = 8,
  loading = false,
}: {
  markets: MarketAccount[];
  logs: Map<string, AuditLogAccount>;
  live: boolean;
  limit?: number;
  loading?: boolean;
}) {
  const items = useMemo(() => flattenActivity(markets, logs).slice(0, limit), [markets, logs, limit]);

  return (
    <section className="panel activity-panel" aria-label="Recent activity">
      <div className="panel-head">
        <h2>Recent Activity</h2>
        <span className={`live-pill ${live ? "live-on" : "live-off"}`}>
          <span className="fresh-dot fresh" aria-hidden="true" />
          {live ? "Live" : "Stale"}
        </span>
      </div>
      {loading && items.length === 0 ? (
        <>
          <p className="muted small skeleton-stage">
            <Spinner size={14} />
            Loading activity…
          </p>
          <ul className="activity-list">
            <LogRowSkeleton />
            <LogRowSkeleton />
            <LogRowSkeleton />
          </ul>
        </>
      ) : items.length === 0 ? (
        <p className="muted">No on-chain activity yet — create a market or buy shares and it shows up here.</p>
      ) : (
        <ul className="activity-list">
          {items.map(({ market, entry: e }) => (
            <li key={`${market.publicKey.toBase58()}-${e.seq.toNumber()}`} className="activity-item">
              <KindIcon kind={e.kind} />
              <div className="activity-body">
                <div className="activity-title">
                  {auditEntryTitle(e)}
                  {e.kind === 1 && <span className="activity-amount"> · {formatSol(e.amount)}</span>}
                  {e.kind === 3 && <span className="activity-amount"> · {formatSol(e.amount)}</span>}
                  {e.kind === 4 && <span className="activity-amount"> · {formatSol(e.amount)}</span>}
                  {e.kind === 5 && <span className="activity-amount"> · {formatSol(e.amount)}</span>}
                  {e.kind === 7 && <span className="activity-amount"> · {formatSol(e.amount)}</span>}
                  {e.kind === 8 && <span className="activity-amount"> · {formatSol(e.amount)}</span>}
                  {e.kind === 9 && <span className="activity-amount"> · {formatSol(e.amount)}</span>}
                  {e.kind === 11 && <span className="activity-amount"> · {formatSol(e.amount)} rent</span>}
                </div>
                <div className="activity-meta">
                  <span>{formatTime(e.timestamp.toNumber())}</span>
                  <span>·</span>
                  <a href={addressExplorerUrl(e.actor.toBase58())} target="_blank" rel="noreferrer">
                    {shortKey(e.actor)}
                  </a>
                </div>
                <div className="activity-market muted small">{market.question}</div>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
