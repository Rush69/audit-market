import { useEffect, useState } from "react";
import {
  formatCountdown,
  formatSol,
  formatUsd,
  isEnded,
  lamportsToSol,
  marketExplorerUrl,
  shortKey,
  statusOf,
  type MarketAccount,
} from "../lib/solana";
import { rawToDollars } from "../lib/pyth";
import { usePythPrice } from "../lib/usePythPrice";
import { assetForMarket } from "../lib/constants";

function StatusBadge({ market }: { market: MarketAccount }) {
  const status = statusOf(market);
  if (status === "resolvedYes") return <span className="badge badge-yes">Resolved · YES won</span>;
  if (status === "resolvedNo") return <span className="badge badge-no">Resolved · NO won</span>;
  if (isEnded(market)) return <span className="badge badge-ended">Ended · ready to resolve</span>;
  return <span className="badge badge-open">Open</span>;
}

export function MarketCard({
  market,
  onOpen,
}: {
  market: MarketAccount;
  onOpen: (market: MarketAccount) => void;
}) {
  const [, setNow] = useState(Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, []);

  // #7: a market with a composite record is an ETH market even
  // though its base feed is the BTC/USD account — assetForFeed alone
  // would call it BTC.
  const asset = assetForMarket(market.pythFeed, market.compositeFeed ?? null);
  // M7: never fall back to "SOL" for an unknown feed.
  const symbol = asset?.symbol ?? "Unknown feed";
  const settleLabel = asset
    ? asset.composite
      ? "ETH/USD via BTC/USD × ETH/BTC"
      : symbol
    : `the price on unknown feed ${shortKey(market.pythFeed)}`;
  // L10: for an unknown feed the live exponent is read from the feed
  // account itself (known feeds pass null, so no extra RPC is spent
  // on them — usePythPrice(null) never fetches). Without it the
  // threshold would be mis-scaled by 10^(exponent difference).
  const { price: feedPrice } = usePythPrice(asset ? null : market.pythFeed);
  const threshold = rawToDollars(market.thresholdPrice, feedPrice?.exponent ?? asset?.exponent ?? -8);
  const yesSol = lamportsToSol(market.yesPool);
  const noSol = lamportsToSol(market.noPool);
  const total = yesSol + noSol;
  const yesPct = total > 0 ? Math.round((yesSol / total) * 100) : 50;

  return (
    <article className="market-card" onClick={() => onOpen(market)} role="button" tabIndex={0}
      onKeyDown={(e) => { if (e.key === "Enter") onOpen(market); }}>
      <div className="card-top">
        <StatusBadge market={market} />
        <span className="asset-badge" title={asset ? (asset.composite ? `${asset.label} market — settles on the composite ETH/USD price (BTC/USD × ETH/BTC)` : `${asset.label} market — settles on the live ${symbol}/USD Pyth price`) : "Unknown settlement feed"}>
          {symbol}
        </span>
        <span className="card-fee">{(market.feeBps / 100).toFixed(market.feeBps % 100 === 0 ? 0 : 2)}% fee</span>
      </div>
      <h3 className="card-question">{market.question}</h3>
      <div className="card-threshold">
        Settles YES if {settleLabel} ≥ <strong>{formatUsd(threshold)}</strong> at the end
      </div>

      <div className="pool-bar" aria-label={`YES pool ${yesSol} SOL, NO pool ${noSol} SOL`}>
        <div className="pool-yes" style={{ width: `${yesPct}%` }} />
        <div className="pool-no" style={{ width: `${100 - yesPct}%` }} />
      </div>
      <div className="pool-labels">
        <span className="yes-text">YES · {formatSol(market.yesPool)}</span>
        <span className="no-text">NO · {formatSol(market.noPool)}</span>
      </div>

      <div className="card-bottom">
        <span className="card-time">
          {statusOf(market) === "open"
            ? isEnded(market)
              ? "Ended · waiting for resolve"
              : `Ends in ${formatCountdown(market.endTimestamp.toNumber())}`
            : "Closed"}
        </span>
        <a
          className="card-explorer"
          href={marketExplorerUrl(market.publicKey.toBase58())}
          target="_blank"
          rel="noreferrer"
          onClick={(e) => e.stopPropagation()}
        >
          Explorer ↗
        </a>
      </div>
    </article>
  );
}
