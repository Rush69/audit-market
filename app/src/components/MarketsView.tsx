import { useState } from "react";
import { MarketCard } from "./MarketCard";
import { CreateMarket } from "./CreateMarket";
import { HowItWorks } from "./HowItWorks";
import { Spinner } from "./Skeletons";
import type { MarketsState } from "../lib/useMarkets";
import type { MarketAccount } from "../lib/solana";
import { ASSET_FEEDS, DEMO_ASSETS, assetForMarket, type AssetSymbol } from "../lib/constants";

type AssetTab = "ALL" | AssetSymbol;

function SkeletonCard() {
  return (
    <div className="market-card skeleton-card" aria-hidden="true">
      <div className="skeleton-line skeleton-short" />
      <div className="skeleton-line" />
      <div className="skeleton-line" />
      <div className="skeleton-line skeleton-short" />
    </div>
  );
}

/** All on-chain markets as cards, filtered by the top-bar search box. */
export function MarketsView({
  data,
  query,
  onClearQuery,
  onOpen,
}: {
  data: MarketsState;
  query: string;
  onClearQuery: () => void;
  onOpen: (m: MarketAccount) => void;
}) {
  const { markets, loading, refreshing, stage, error, refresh } = data;
  const [tab, setTab] = useState<AssetTab>("ALL");
  const q = query.trim().toLowerCase();
  const countFor = (t: AssetTab) =>
    t === "ALL"
      ? markets.length
      : markets.filter((m) => assetForMarket(m.pythFeed, m.compositeFeed ?? null)?.symbol === t).length;
  const visible = markets.filter((m) => {
    if (tab !== "ALL" && assetForMarket(m.pythFeed, m.compositeFeed ?? null)?.symbol !== tab) return false;
    if (q && !m.question.toLowerCase().includes(q)) return false;
    return true;
  });
  const busy = loading || refreshing;

  return (
    <section>
      <div className="section-head">
        <h2>Markets</h2>
        <button className="secondary-button" onClick={refresh} disabled={busy}>
          {busy ? (
            <span className="btn-content">
              <Spinner size={14} />
              Refreshing…
            </span>
          ) : (
            "Refresh"
          )}
        </button>
      </div>
      {q && (
        <p className="muted small">
          {visible.length} of {markets.length} markets match “{query.trim()}” —{" "}
          <button className="link-button" onClick={onClearQuery}>
            clear
          </button>
        </p>
      )}

      <div className="asset-tabs" role="tablist" aria-label="Filter markets by asset">
        <button
          type="button"
          role="tab"
          aria-selected={tab === "ALL"}
          className={`asset-tab${tab === "ALL" ? " asset-tab-active" : ""}`}
          onClick={() => setTab("ALL")}
        >
          All <span className="asset-tab-count">{countFor("ALL")}</span>
        </button>
        {/* Demo: only DEMO_ASSETS get tabs (SOL/BTC). The ETH tab and its
            explainer below stay in the code, unreachable until ETH is
            added back to DEMO_ASSETS. */}
        {ASSET_FEEDS.filter((a) => DEMO_ASSETS.includes(a.symbol)).map((a) => (
          <button
            key={a.symbol}
            type="button"
            role="tab"
            aria-selected={tab === a.symbol}
            className={`asset-tab${tab === a.symbol ? " asset-tab-active" : ""}`}
            onClick={() => setTab(a.symbol)}
            title={a.live ? `${a.label} markets` : `${a.label} — no live price feed on devnet yet`}
          >
            {a.symbol} <span className="asset-tab-count">{countFor(a.symbol)}</span>
            {!a.live && <span className="asset-tab-soon">soon</span>}
          </button>
        ))}
      </div>

      {tab === "ETH" && (
        <p className="muted small">
          ETH has no live Pyth price feed on devnet, so no ETH market can settle yet — that is why the
          create form disables ETH. SOL and BTC settle on live feeds.
        </p>
      )}

      {loading && markets.length === 0 && (
        <>
          <p className="muted small skeleton-stage">
            <Spinner size={14} />
            {stage || "Loading markets…"}
          </p>
          <div className="cards-grid">
            <SkeletonCard />
            <SkeletonCard />
            <SkeletonCard />
          </div>
        </>
      )}

      {error && markets.length === 0 && (
        <div className="error-box" role="alert">
          <strong>Could not load markets.</strong>
          <p>{error}</p>
          <p className="muted small">
            Check your connection and that the devnet RPC (api.devnet.solana.com) is reachable, then try Refresh.
          </p>
          <button className="secondary-button" onClick={refresh} disabled={refreshing}>
            {refreshing ? (
              <span className="btn-content">
                <Spinner size={14} />
                Retrying…
              </span>
            ) : (
              "Retry"
            )}
          </button>
        </div>
      )}

      {!loading && !error && markets.length === 0 && (
        <div className="empty-state">
          <p className="empty-title">No markets yet</p>
          <p className="muted">
            Nobody has created a market on this program yet. Be the first — create one below and it will show up here.
          </p>
        </div>
      )}

      {!loading && !error && markets.length > 0 && visible.length === 0 && (
        <div className="empty-state">
          <p className="empty-title">
            {tab === "ETH"
              ? "No ETH markets — and none can settle yet"
              : `No markets match${q ? ` “${query.trim()}”` : ""}${tab !== "ALL" ? ` in ${tab}` : ""}`}
          </p>
          <p className="muted">
            {tab === "ETH"
              ? "ETH has no live price feed on devnet, so ETH markets cannot settle. Try the SOL or BTC tabs."
              : "Try a different search, or another asset tab."}
          </p>
        </div>
      )}

      {visible.length > 0 && (
        <div className="cards-grid">
          {visible.map((m) => (
            <MarketCard key={m.publicKey.toBase58()} market={m} onOpen={onOpen} />
          ))}
        </div>
      )}

      <CreateMarket onCreated={refresh} />
      <HowItWorks />
    </section>
  );
}
