import { useEffect, useMemo, useRef, useState } from "react";
import { HeroCard } from "./HeroCard";
import { PriceChart, type ProbPoint } from "./PriceChart";
import { BuyPanel } from "./BuyPanel";
import { SettlePanel } from "./SettlePanel";
import { MarketOverview } from "./MarketOverview";
import { RecentActivity } from "./RecentActivity";
import { useMarketDetail } from "../lib/useMarketDetail";
import { useMarketConservation } from "../lib/useMarketConservation";
import { useActorValidationInputs } from "../lib/useActorValidation";
import { marketStats } from "../lib/marketStats";
import { refundBreakdownFor, txExplorerUrl, verifyAuditLog } from "../lib/solana";
import type { PricePoint } from "../lib/usePriceHistory";
import type { AuditLogAccount, MarketAccount } from "../lib/solana";

/**
 * Dashboard for one featured market: hero, live price chart, buy +
 * settle panels, overview stats, and recent activity across markets.
 */
export function DashboardView({
  market,
  log,
  markets,
  logs,
  pricePoints,
  loading = false,
  onAction,
}: {
  market: MarketAccount;
  log: AuditLogAccount | null;
  markets: MarketAccount[];
  logs: Map<string, AuditLogAccount>;
  pricePoints: PricePoint[];
  /** True while the first markets + logs load is in flight. */
  loading?: boolean;
  onAction: () => void;
}) {
  const detail = useMarketDetail(market, onAction);
  /**
   * #7: the cards read the market's composite record for their asset
   * label, and the detail re-fetches it on mount — use the detail's
   * fresher value when it has one, so the label can never lag the
   * detail's synthesized price (which already uses the same record).
   * The record can only appear, never change, so this is a one-way
   * upgrade from the list's value.
   */
  const marketForCards: MarketAccount =
    detail.compositeFeed !== null ? { ...market, compositeFeed: detail.compositeFeed } : market;

  // Sample the featured market's pool-implied YES probability whenever
  // it moves (markets refresh every 15s). Session-only history.
  const [probPoints, setProbPoints] = useState<ProbPoint[]>([]);
  const lastPct = useRef<number | null>(null);
  const marketKey = market.publicKey.toBase58();
  const yesPct = marketStats(market).yesPct;

  useEffect(() => {
    setProbPoints([]);
    lastPct.current = null;
  }, [marketKey]);

  useEffect(() => {
    if (lastPct.current === null || Math.abs(yesPct - lastPct.current) > 0.001) {
      lastPct.current = yesPct;
      setProbPoints((prev) => [...prev.slice(-239), { t: Date.now(), pct: yesPct }]);
    }
  }, [yesPct]);

  const sessionDeltaPct =
    probPoints.length >= 2
      ? probPoints[probPoints.length - 1].pct - probPoints[0].pct
      : null;

  // Conservation (Percolator lesson 1): same check as the AuditLog
  // badge, so the dashboard's sync gating reads the same
  // verification everywhere. Null while loading — the replay runs
  // without the conservation leg until the balance arrives.
  const conservation = useMarketConservation(market.publicKey);
  /** Ground truth for the audit-log actor check (see solana.ts):
   * position owners + effective authority. Null while loading —
   * verifyAuditLog then runs its log-internal fallback checks. */
  const actorInputs = useActorValidationInputs(market);
  /** The connected wallet's refund breakdown from the audit log
   * (gross deposited, fee paid, net refund), shown next to the
   * refund button. Null when the wallet has no buys in this log. */
  const refundBreakdown = useMemo(
    () =>
      detail.publicKey && log
        ? refundBreakdownFor(log.entries, detail.publicKey, market.feeBps)
        : null,
    [detail.publicKey, log, market.feeBps]
  );

  // H4: offer the one-off payout sync only when the log is intact and
  // ordered but its payout total diverges from the market account —
  // exactly what sync_paid_out repairs. On a correctly recorded market
  // this never appears (sync would error NothingToSync).
  const verification = log
    ? verifyAuditLog(market, log.entries, {
        ...(conservation ?? {}),
        ...(actorInputs ?? {}),
      })
    : null;
  const needsSync =
    detail.isAuthority &&
    verification !== null &&
    verification.seqOk &&
    verification.paidOut !== market.totalPaidOut.toNumber();

  return (
    <div className="dashboard">
      <HeroCard
        market={marketForCards}
        sessionDeltaPct={sessionDeltaPct}
        liveUsd={detail.liveUsd}
        liveWinningYes={detail.liveWinningYes}
        liveStale={detail.pythStale}
        liveAgeSecs={detail.pythAgeSecs}
        pythExponent={detail.pythExponent}
        entries={log?.entries}
      />

      {/* M5: a transaction was sent but its confirmation timed out — it
          may already have landed. The form buttons stay disabled until
          the user checks the explorer and confirms it did not land. */}
      {detail.unconfirmed && (
        <div className="warning-box" role="alert">
          <strong>Transaction sent — status unknown.</strong>
          <p>
            “{detail.unconfirmed.label}” was sent, but confirmation timed out. It may already have landed — do not
            send it again until you have checked.
          </p>
          <p>
            <a href={txExplorerUrl(detail.unconfirmed.sig)} target="_blank" rel="noreferrer">
              View on Explorer ↗
            </a>
            {" · "}
            <button className="link-button" onClick={() => detail.clearUnconfirmed()}>
              I checked, it didn&rsquo;t land
            </button>
          </p>
        </div>
      )}

      <div className="dash-mid">
        <PriceChart
          market={marketForCards}
          pricePoints={pricePoints}
          probPoints={probPoints}
          livePrice={detail.liveUsd}
          liveStale={detail.pythStale}
          liveAgeSecs={detail.pythAgeSecs}
          thresholdUsd={detail.thresholdUsd}
          entries={log?.entries}
        />
        <div className="dash-side">
          <BuyPanel detail={detail} />
          <SettlePanel detail={detail} needsSync={needsSync} refundBreakdown={refundBreakdown} />
        </div>
      </div>

      <div className="dash-bottom">
        <MarketOverview market={market} entries={log?.entries} />
        <RecentActivity markets={markets} logs={logs} live={true} loading={loading} />
      </div>
    </div>
  );
}
