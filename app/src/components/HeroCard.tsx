import { useEffect, useState } from "react";
import {
  formatCountdown,
  formatSol,
  formatUsd,
  isEnded,
  marketExplorerUrl,
  shortKey,
  statusOf,
  type AuditEntry,
  type MarketAccount,
} from "../lib/solana";
import { rawToDollars } from "../lib/pyth";
import { assetForMarket } from "../lib/constants";
import { marketStats } from "../lib/marketStats";

function StatusBadge({ market }: { market: MarketAccount }) {
  const status = statusOf(market);
  if (status === "resolvedYes") return <span className="badge badge-yes">Resolved · YES won</span>;
  if (status === "resolvedNo") return <span className="badge badge-no">Resolved · NO won</span>;
  if (isEnded(market)) return <span className="badge badge-ended">Ended · ready to resolve</span>;
  return <span className="badge badge-open">● Active</span>;
}

/** "45s ago" / "3m ago" — same wording as the TopBar price chip. */
function ageLabel(ageSecs: number | null): string {
  if (ageSecs === null) return "";
  return ageSecs < 60 ? `${ageSecs}s ago` : `${Math.floor(ageSecs / 60)}m ago`;
}

/**
 * Featured-market hero: status + countdown, big question, real volume /
 * liquidity / total-shares stats, and the YES/NO split bar.
 */
export function HeroCard({
  market,
  sessionDeltaPct,
  liveUsd,
  liveWinningYes,
  liveStale = false,
  liveAgeSecs = null,
  pythExponent = null,
  entries,
}: {
  market: MarketAccount;
  /** Change in YES probability vs the first sample of this session, if known. */
  sessionDeltaPct: number | null;
  liveUsd: number | null;
  liveWinningYes: boolean;
  /** M6: true when the displayed price is too old to trust. */
  liveStale?: boolean;
  /** Seconds since the displayed price was published. */
  liveAgeSecs?: number | null;
  /** L10: live exponent of the market's feed — preferred over the
   * registry fallback so an unknown feed's threshold is not mis-scaled. */
  pythExponent?: number | null;
  /** Audit-log entries for exact volume (gross buys); without them the
   * account-only volume undercounts withdrawn fees. */
  entries?: AuditEntry[];
}) {
  const [, setNow] = useState(Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, []);

  const stats = marketStats(market, entries);
  // #7: a market with a composite record is an ETH market even
  // though its base feed is the BTC/USD account.
  const asset = assetForMarket(market.pythFeed, market.compositeFeed ?? null);
  // M7: never fall back to "SOL" for an unknown feed — the threshold
  // line names the feed address instead, so nobody reads the wrong
  // asset's price into this market.
  const symbol = asset?.symbol ?? "Unknown feed";
  const settleLabel = asset
    ? asset.composite
      ? "ETH/USD via BTC/USD × ETH/BTC"
      : symbol
    : `the price on unknown feed ${shortKey(market.pythFeed)}`;
  const threshold = rawToDollars(market.thresholdPrice, pythExponent ?? asset?.exponent ?? -8);
  const status = statusOf(market);
  const ended = isEnded(market);

  return (
    <section className="hero-card" aria-label="Featured market">
      <div className="hero-left">
        <div className="hero-badges">
          <StatusBadge market={market} />
          {status === "open" && !ended && (
            <span className="hero-countdown">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                <circle cx="12" cy="12" r="9" />
                <path d="M12 7v5l3 2" />
              </svg>
              Expires in {formatCountdown(market.endTimestamp.toNumber())}
            </span>
          )}
          {status === "open" && ended && <span className="hero-countdown">Ended · waiting for resolve</span>}
        </div>

        <h1 className="hero-question">{market.question}</h1>
        <p className="hero-threshold">
          Settles YES if {settleLabel} ≥ <strong>{formatUsd(threshold)}</strong> at the end ·{" "}
          {(market.feeBps / 100).toFixed(market.feeBps % 100 === 0 ? 0 : 2)}% fee on every buy ·{" "}
          <a href={marketExplorerUrl(market.publicKey.toBase58())} target="_blank" rel="noreferrer">
            Explorer ↗
          </a>
        </p>
        {/* YeNo lesson: the exact settlement source + rule text live on
            the market itself, not just in the docs. Window + guards are
            the program's own constants (resolve.rs / pyth.rs):
            publish_time in [end − 1h, end + 24h], resolve within 24h
            after the end, price fully verified, ≤ 1h old, confidence
            ≤ 5% — otherwise resolve fails instead of settling stale. */}
        <p className="muted small hero-settlement">
          Settlement source: Pyth {asset?.composite ? settleLabel : `${symbol}/USD`} live price feed (feed
          account {shortKey(market.pythFeed)}). The settle uses the price published between 1h before and 24h
          after the end, and resolve must happen within 24h after the end. The price must be fully verified,
          at most 1h old, with confidence ≤ 5% — otherwise resolve fails rather than settling on a stale price.
        </p>
        {status === "open" && liveUsd !== null && !liveStale && (
          <p className="hero-verdict">
            Live {symbol}/USD is <strong>{formatUsd(liveUsd)}</strong> — at the current price,{" "}
            <strong className={liveWinningYes ? "yes-text" : "no-text"}>
              {liveWinningYes ? "YES" : "NO"} is winning
            </strong>
            . The market settles on the price at resolve time, not now.
          </p>
        )}
        {status === "open" && liveUsd !== null && liveStale && (
          <p className="hero-verdict">
            Live {symbol}/USD was <strong>{formatUsd(liveUsd)}</strong> ({ageLabel(liveAgeSecs)}) — the price feed
            is stale, so this verdict may be out of date. The market settles on the price at resolve time, not now.
          </p>
        )}
        {status !== "open" && (
          <p className="hero-verdict">
            <strong className={status === "resolvedYes" ? "yes-text" : "no-text"}>
              {status === "resolvedYes" ? "YES won this market." : "NO won this market."}
            </strong>
          </p>
        )}

        <div className="hero-stats">
          <div className="hero-stat">
            <span className="hero-stat-label">Volume</span>
            <span className="hero-stat-value" title={stats.volumeExact ? undefined : "Volume is exact once the audit log loads"}>
              {stats.volumeExact ? `${stats.volumeSol.toLocaleString("en-US", { maximumFractionDigits: 2 })} SOL` : "—"}
            </span>
          </div>
          <div className="hero-stat">
            <span className="hero-stat-label">Liquidity</span>
            <span className="hero-stat-value">{stats.liquiditySol.toLocaleString("en-US", { maximumFractionDigits: 2 })} SOL</span>
          </div>
          <div className="hero-stat">
            <span className="hero-stat-label">Total Shares</span>
            <span className="hero-stat-value">{stats.totalShares.toLocaleString()}</span>
          </div>
        </div>
      </div>

      <div className="hero-prob">
        <div className="hero-prob-row">
          <div className="hero-prob-yes">
            <span className="hero-prob-pct">{Math.round(stats.yesPct)}%</span>
            <span className="hero-prob-label">YES</span>
            {sessionDeltaPct !== null && (
              <span className={sessionDeltaPct >= 0 ? "hero-delta up" : "hero-delta down"}>
                {sessionDeltaPct >= 0 ? "▲" : "▼"} {Math.abs(sessionDeltaPct).toFixed(1)}%
              </span>
            )}
          </div>
          <div className="hero-prob-no">
            <span className="hero-prob-pct">{Math.round(100 - stats.yesPct)}%</span>
            <span className="hero-prob-label">NO</span>
            {sessionDeltaPct !== null && (
              <span className={sessionDeltaPct >= 0 ? "hero-delta down" : "hero-delta up"}>
                {sessionDeltaPct >= 0 ? "▼" : "▲"} {Math.abs(sessionDeltaPct).toFixed(1)}%
              </span>
            )}
          </div>
        </div>
        <div className="pool-bar hero-bar" aria-label={`YES pool ${stats.yesSol} SOL, NO pool ${stats.noSol} SOL`}>
          <div className="pool-yes" style={{ width: `${stats.yesPct}%` }} />
          <div className="pool-no" style={{ width: `${100 - stats.yesPct}%` }} />
        </div>
        <div className="hero-pool-labels">
          <span className="yes-text">YES · {formatSol(market.yesPool)}</span>
          <span className="no-text">NO · {formatSol(market.noPool)}</span>
        </div>
      </div>
    </section>
  );
}
