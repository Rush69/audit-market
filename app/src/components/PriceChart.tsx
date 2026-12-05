import { useMemo, useState } from "react";
import { formatSol, formatUsd, type AuditEntry, type MarketAccount } from "../lib/solana";
import { marketStats } from "../lib/marketStats";
import { assetForMarket } from "../lib/constants";
import type { PricePoint } from "../lib/usePriceHistory";

export interface ProbPoint {
  t: number;
  pct: number;
}

type Tab = "price" | "probability" | "stats";
type RangeKey = "5m" | "15m" | "1h" | "session";

const RANGES: { key: RangeKey; label: string; ms: number | null }[] = [
  { key: "5m", label: "5m", ms: 5 * 60_000 },
  { key: "15m", label: "15m", ms: 15 * 60_000 },
  { key: "1h", label: "1h", ms: 60 * 60_000 },
  { key: "session", label: "Session", ms: null },
];

function timeLabel(t: number): string {
  return new Date(t).toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", hour12: false });
}

function LineChart({
  points,
  formatY,
  yMin,
  yMax,
  color,
  midLine,
}: {
  points: { t: number; v: number }[];
  formatY: (v: number) => string;
  yMin: number;
  yMax: number;
  color: string;
  midLine?: number;
}) {
  const W = 640;
  const H = 220;
  const PAD_L = 52;
  const PAD_R = 12;
  const PAD_T = 14;
  const PAD_B = 24;
  const innerW = W - PAD_L - PAD_R;
  const innerH = H - PAD_T - PAD_B;
  const span = Math.max(yMax - yMin, 1e-9);
  const t0 = points[0].t;
  const t1 = points[points.length - 1].t;
  const tSpan = Math.max(t1 - t0, 1);

  const x = (t: number) => PAD_L + ((t - t0) / tSpan) * innerW;
  const y = (v: number) => PAD_T + (1 - (v - yMin) / span) * innerH;

  const line = points.map((p, i) => `${i === 0 ? "M" : "L"}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`).join(" ");
  const area = `${line} L${x(t1).toFixed(1)},${PAD_T + innerH} L${x(t0).toFixed(1)},${PAD_T + innerH} Z`;
  const last = points[points.length - 1];
  const gridVals = [yMin, yMin + span / 2, yMax];

  return (
    <svg className="chart-svg" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Live chart">
      <defs>
        <linearGradient id="chart-fill" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={color} stopOpacity="0.35" />
          <stop offset="100%" stopColor={color} stopOpacity="0" />
        </linearGradient>
      </defs>
      {gridVals.map((v) => (
        <g key={v}>
          <line x1={PAD_L} x2={W - PAD_R} y1={y(v)} y2={y(v)} stroke="#241d45" strokeWidth="1" />
          <text x={PAD_L - 8} y={y(v) + 4} textAnchor="end" className="chart-axis">
            {formatY(v)}
          </text>
        </g>
      ))}
      {midLine !== undefined && (
        <line
          x1={PAD_L}
          x2={W - PAD_R}
          y1={y(midLine)}
          y2={y(midLine)}
          stroke="#3a2f63"
          strokeWidth="1"
          strokeDasharray="4 4"
        />
      )}
      <path d={area} fill="url(#chart-fill)" />
      <path d={line} fill="none" stroke={color} strokeWidth="2" vectorEffect="non-scaling-stroke" strokeLinejoin="round" strokeLinecap="round" />
      <circle cx={x(last.t)} cy={y(last.v)} r="5" fill={color} stroke="#0b0714" strokeWidth="2" />
      <text x={PAD_L} y={H - 6} className="chart-axis">
        {timeLabel(t0)}
      </text>
      <text x={W - PAD_R} y={H - 6} textAnchor="end" className="chart-axis">
        {timeLabel(t1)}
      </text>
    </svg>
  );
}

/**
 * Chart panel for the featured market. All series are session-only:
 * the price line samples the live Pyth feed every ~5s while this page
 * is open, and the probability line samples the market's pool-implied
 * YES probability on each refresh. Nothing is backfilled or invented.
 */
export function PriceChart({
  market,
  pricePoints,
  probPoints,
  livePrice,
  liveStale = false,
  liveAgeSecs = null,
  thresholdUsd,
  entries,
}: {
  market: MarketAccount;
  pricePoints: PricePoint[];
  probPoints: ProbPoint[];
  livePrice: number | null;
  /** M6: true when the displayed price is too old to trust. */
  liveStale?: boolean;
  /** Seconds since the displayed price was published. */
  liveAgeSecs?: number | null;
  thresholdUsd: number;
  /** Audit-log entries for exact volume (gross buys); without them the
   * account-only volume undercounts withdrawn fees. */
  entries?: AuditEntry[];
}) {
  const [tab, setTab] = useState<Tab>("price");
  const [range, setRange] = useState<RangeKey>("1h");

  const rangeMs = RANGES.find((r) => r.key === range)?.ms ?? null;
  const priceInRange = useMemo(() => {
    if (rangeMs === null) return pricePoints;
    const cutoff = Date.now() - rangeMs;
    return pricePoints.filter((p) => p.t >= cutoff);
  }, [pricePoints, rangeMs]);
  const probInRange = useMemo(() => {
    if (rangeMs === null) return probPoints;
    const cutoff = Date.now() - rangeMs;
    return probPoints.filter((p) => p.t >= cutoff);
  }, [probPoints, rangeMs]);

  const stats = marketStats(market, entries);
  // I5: an unknown feed is labelled as such, never "?". #7: a
  // composite market is ETH (its price points are the synthesized
  // ETH/USD samples from usePriceHistory, not the BTC leg).
  const symbol = assetForMarket(market.pythFeed, market.compositeFeed ?? null)?.symbol ?? "Unknown feed";
  const priceVals = priceInRange.map((p) => p.dollars);
  const priceMin = priceVals.length ? Math.min(...priceVals) : 0;
  const priceMax = priceVals.length ? Math.max(...priceVals) : 0;
  const pricePad = Math.max((priceMax - priceMin) * 0.15, 0.05);

  const lastProb = probInRange.length ? probInRange[probInRange.length - 1].pct : stats.yesPct;
  // M6: the "Now" price is only live while the feed is fresh — once
  // stale it is labelled as such instead of being shown as current.
  const staleNote =
    liveStale && liveAgeSecs !== null
      ? ` · stale, ${liveAgeSecs < 60 ? `${liveAgeSecs}s` : `${Math.floor(liveAgeSecs / 60)}m`} ago`
      : liveStale
        ? " · stale"
        : "";

  return (
    <section className="panel chart-panel" aria-label="Market chart">
      <div className="chart-head">
        <div className="chart-tabs" role="tablist" aria-label="Chart view">
          <button className={tab === "price" ? "chart-tab chart-tab-active" : "chart-tab"} role="tab" aria-selected={tab === "price"} onClick={() => setTab("price")}>
            Price Chart
          </button>
          <button className={tab === "probability" ? "chart-tab chart-tab-active" : "chart-tab"} role="tab" aria-selected={tab === "probability"} onClick={() => setTab("probability")}>
            Probability
          </button>
          <button className={tab === "stats" ? "chart-tab chart-tab-active" : "chart-tab"} role="tab" aria-selected={tab === "stats"} onClick={() => setTab("stats")}>
            Stats
          </button>
        </div>
        <select
          className="chart-range"
          value={range}
          onChange={(e) => setRange(e.target.value as RangeKey)}
          aria-label="Time range"
        >
          {RANGES.map((r) => (
            <option key={r.key} value={r.key}>
              {r.label}
            </option>
          ))}
        </select>
      </div>

      {tab === "price" && (
        <>
          {priceInRange.length < 2 ? (
            <div className="chart-empty">
              <p className="chart-current">
                Live {symbol}/USD: <strong>{livePrice !== null ? formatUsd(livePrice) : "—"}</strong>
                {staleNote}
                {" · "}threshold <strong>{formatUsd(thresholdUsd)}</strong>
              </p>
              <p className="muted small">Collecting live data — the line fills in as new Pyth prices arrive (every ~5s).</p>
            </div>
          ) : (
            <>
              <LineChart
                points={priceInRange.map((p) => ({ t: p.t, v: p.dollars }))}
                formatY={(v) => `$${v.toFixed(2)}`}
                yMin={priceMin - pricePad}
                yMax={priceMax + pricePad}
                color="#a855f7"
              />
              <p className="chart-foot">
                <span className="chart-current-dot" aria-hidden="true" />
                Now {livePrice !== null ? formatUsd(livePrice) : "—"}
                {staleNote} · threshold {formatUsd(thresholdUsd)} ·{" "}
                {priceInRange.length} samples this session
              </p>
            </>
          )}
        </>
      )}

      {tab === "probability" && (
        <>
          {probInRange.length < 2 ? (
            <div className="chart-empty">
              <p className="chart-current">
                YES probability now: <strong>{stats.yesPct.toFixed(1)}%</strong>
              </p>
              <p className="muted small">
                The probability line samples this market's pool-implied YES chance on each refresh — it appears once
                the pools move.
              </p>
            </div>
          ) : (
            <>
              <LineChart
                points={probInRange.map((p) => ({ t: p.t, v: p.pct }))}
                formatY={(v) => `${Math.round(v)}%`}
                yMin={0}
                yMax={100}
                color="#22c55e"
                midLine={50}
              />
              <p className="chart-foot">
                <span className="chart-current-dot" aria-hidden="true" />
                YES {lastProb.toFixed(1)}% now · implied by the YES/NO pools · {probInRange.length} samples this session
              </p>
            </>
          )}
        </>
      )}

      {tab === "stats" && (
        <div className="chart-stats">
          <div className="chart-stat"><span>YES pool</span><strong className="yes-text">{formatSol(market.yesPool)}</strong></div>
          <div className="chart-stat"><span>NO pool</span><strong className="no-text">{formatSol(market.noPool)}</strong></div>
          {/* L8: the account-only volume undercounts withdrawn fees —
              show "—" unless the log-backed volume is exact, like
              HeroCard / MarketOverview do. */}
          <div className="chart-stat"><span>Total volume</span><strong>{stats.volumeExact ? `${stats.volumeSol.toLocaleString("en-US", { maximumFractionDigits: 2 })} SOL` : "—"}</strong></div>
          <div className="chart-stat"><span>Liquidity</span><strong>{stats.liquiditySol.toLocaleString("en-US", { maximumFractionDigits: 2 })} SOL</strong></div>
          <div className="chart-stat"><span>Total shares</span><strong>{stats.totalShares.toLocaleString()}</strong></div>
          <div className="chart-stat"><span>YES shares</span><strong>{market.totalYesShares.toNumber().toLocaleString()}</strong></div>
          <div className="chart-stat"><span>NO shares</span><strong>{market.totalNoShares.toNumber().toLocaleString()}</strong></div>
          <div className="chart-stat"><span>Fees accrued</span><strong>{formatSol(market.feesCollected)}</strong></div>
          <div className="chart-stat"><span>Paid out so far</span><strong>{formatSol(market.totalPaidOut)}</strong></div>
          <div className="chart-stat"><span>Fee on buys</span><strong>{(market.feeBps / 100).toFixed(market.feeBps % 100 === 0 ? 0 : 2)}%</strong></div>
          <div className="chart-stat"><span>Threshold</span><strong>{formatUsd(thresholdUsd)}</strong></div>
          <div className="chart-stat"><span>Live price</span><strong>{livePrice !== null ? formatUsd(livePrice) : "—"}{staleNote}</strong></div>
        </div>
      )}
    </section>
  );
}
