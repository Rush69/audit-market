import { useMemo } from "react";
import { formatSol, marketExplorerUrl, seedGrossPerSide, type AuditEntry, type MarketAccount } from "../lib/solana";
import { CREATOR_SEED_SHARES_PER_SIDE } from "../lib/constants";
import { marketStats } from "../lib/marketStats";

/** Real stats row for the featured market — every number from the chain. */
export function MarketOverview({ market, entries }: { market: MarketAccount; entries?: AuditEntry[] }) {
  const stats = marketStats(market, entries);
  // Feature C: a market created with the seed shows two Buy entries
  // at seq 1–2 by the market authority, YES then NO, each exactly the
  // seed gross at this market's fee. All four checks must hold — a
  // legacy (pre-seed) market whose creator happened to buy first
  // must not be mislabelled as seeded.
  const seed = useMemo(() => {
    if (!entries || entries.length < 3) return null;
    const [yes, no] = [entries[1], entries[2]];
    if (yes.kind !== 1 || no.kind !== 1) return null;
    if (!yes.actor.equals(market.authority) || !no.actor.equals(market.authority)) return null;
    if (yes.side !== 1 || no.side !== 2) return null;
    const gross = seedGrossPerSide(market.feeBps).grossLamports;
    if (BigInt(yes.amount.toString()) !== gross || BigInt(no.amount.toString()) !== gross) return null;
    return { yesAmount: yes.amount, noAmount: no.amount };
  }, [entries, market.authority, market.feeBps]);
  return (
    <section className="panel overview-panel" aria-label="Market overview">
      <div className="panel-head">
        <h2>Market Overview</h2>
        <a className="secondary-button overview-details" href={marketExplorerUrl(market.publicKey.toBase58())} target="_blank" rel="noreferrer">
          View Details →
        </a>
      </div>
      <div className="overview-stats">
        <div className="overview-stat">
          <span className="overview-value">{stats.yesPct.toFixed(0)}%</span>
          <span className="overview-label">YES Probability</span>
        </div>
        <div className="overview-stat">
          <span className="overview-value" title={stats.volumeExact ? undefined : "Volume is exact once the audit log loads"}>
            {stats.volumeExact ? `${stats.volumeSol.toLocaleString("en-US", { maximumFractionDigits: 2 })} SOL` : "—"}
          </span>
          <span className="overview-label">Total Volume</span>
        </div>
        <div className="overview-stat">
          <span className="overview-value">{stats.liquiditySol.toLocaleString("en-US", { maximumFractionDigits: 2 })} SOL</span>
          <span className="overview-label">Liquidity</span>
        </div>
        <div className="overview-stat">
          <span className="overview-value">{stats.totalShares.toLocaleString()}</span>
          <span className="overview-label">Total Shares</span>
        </div>
      </div>
      <p className="muted small overview-note">
        Volume = all SOL paid in (pools + fees + payouts). Liquidity = SOL currently in the pools. Probability is
        implied by the YES/NO pools.
      </p>
      {seed !== null && (
        <p className="muted small overview-note">
          Creator seed: the creator holds {CREATOR_SEED_SHARES_PER_SIDE} YES ({formatSol(seed.yesAmount)}) +{" "}
          {CREATOR_SEED_SHARES_PER_SIDE} NO ({formatSol(seed.noAmount)}) shares from creation, so this market
          never started one-sided.
        </p>
      )}
    </section>
  );
}
