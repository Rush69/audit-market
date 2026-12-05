import { AuditLog } from "./AuditLog";
import type { AuditLogAccount, MarketAccount } from "../lib/solana";

/** Right rail: the selected market's on-chain audit log + replay check. */
export function AuditRail({
  market,
  log,
  loading = false,
  logError = null,
  onRetryLog,
  onViewAll,
}: {
  market: MarketAccount;
  log: AuditLogAccount | null;
  loading?: boolean;
  logError?: string | null;
  onRetryLog?: () => void;
  onViewAll: () => void;
}) {
  return (
    <aside className="panel audit-rail" aria-label="Audit log">
      <div className="panel-head">
        <h2>Audit Log</h2>
        <button className="link-button rail-view-all" onClick={onViewAll}>
          View All →
        </button>
      </div>
      <p className="muted small rail-intro">
        All on-chain activity for this market ·{" "}
        <a
          href={`https://explorer.solana.com/address/${market.publicKey.toBase58()}?cluster=devnet`}
          target="_blank"
          rel="noreferrer"
        >
          Explorer ↗
        </a>
      </p>
      <AuditLog market={market} log={log} compact loading={loading} error={logError} onRetry={onRetryLog} />
    </aside>
  );
}
