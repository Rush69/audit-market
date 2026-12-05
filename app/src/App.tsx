import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ConnectionProvider, WalletProvider } from "@solana/wallet-adapter-react";
import { WalletModalProvider } from "@solana/wallet-adapter-react-ui";
import { PhantomWalletAdapter } from "@solana/wallet-adapter-phantom";
import { SolflareWalletAdapter } from "@solana/wallet-adapter-solflare";
import { Sidebar, type View } from "./components/Sidebar";
import { BottomNav } from "./components/BottomNav";
import { TopBar } from "./components/TopBar";
import { DashboardView } from "./components/DashboardView";
import { MarketsView } from "./components/MarketsView";
import { PortfolioView } from "./components/PortfolioView";
import { HistoryView } from "./components/HistoryView";
import { SettingsView } from "./components/SettingsView";
import { AuditRail } from "./components/AuditRail";
import { CreateMarket } from "./components/CreateMarket";
import { HowItWorks } from "./components/HowItWorks";
import { DashboardSkeleton, Spinner } from "./components/Skeletons";
import { ToastProvider, ToastViewport, useToasts } from "./lib/toast";
import { UnconfirmedProvider } from "./lib/unconfirmed";
import { useMarkets } from "./lib/useMarkets";
import { usePriceHistory } from "./lib/usePriceHistory";
import { describeError } from "./lib/errors";
import { PROGRAM_ID, RPC_URL, RPC_FALLBACK_URL, RPC_HELIUS_URL, SOL_USD_FEED, assetForMarket } from "./lib/constants";
import { findHealthyEndpoint, probeEndpoint, RpcFailoverContext } from "./lib/rpcFailover";
import { isEnded, marketExplorerUrl, statusOf, type MarketAccount } from "./lib/solana";

/**
 * Everything that uses the wallet-adapter hooks (useMarkets, usePythPrice
 * via usePriceHistory, useConnection/useWallet in the views) MUST live
 * inside the providers below. Calling useConnection() outside
 * <ConnectionProvider> returns the default context value — an empty
 * object — so `connection` is undefined and Anchor's
 * program.account.market.all() throws "Cannot read properties of
 * undefined (reading 'getProgramAccounts')". That is exactly the bug
 * Rico hit on his phone: the price worked (the old header was inside the
 * providers) while the market list failed (useMarkets ran in App
 * itself, outside the providers). Never call a wallet-adapter hook in
 * the component that renders the providers — use AppContent.
 *
 * ToastProvider wraps everything (not just AppContent) so the
 * WalletProvider onError handler below can push toasts.
 */
function AppContent() {
  const data = useMarkets();

  const [view, setView] = useState<View>("dashboard");
  const [query, setQuery] = useState("");
  const [featuredKey, setFeaturedKey] = useState<string | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);

  // Default featured market: the first still-open market on a known
  // feed (M7 — an unknown-feed market must never be the default
  // featured market, or the top bar would show its price under the
  // wrong label), else any still-open market, else the newest.
  const defaultFeatured = useMemo<MarketAccount | null>(() => {
    if (data.markets.length === 0) return null;
    return (
      data.markets.find((m) => statusOf(m) === "open" && !isEnded(m) && assetForMarket(m.pythFeed, m.compositeFeed ?? null) != null) ??
      data.markets.find((m) => statusOf(m) === "open" && !isEnded(m)) ??
      data.markets[0]
    );
  }, [data.markets]);

  const featured =
    data.markets.find((m) => m.publicKey.toBase58() === featuredKey) ?? defaultFeatured;

  // The top-bar price chip and the dashboard chart follow the featured
  // market's settlement asset (SOL, BTC, or composite ETH); with no
  // market yet, SOL. M7: an unknown feed must NEVER fall back to
  // "SOL" — a market on an unknown feed would show that feed's price
  // under a SOL label. #7: a composite featured market samples the
  // SYNTHESIZED ETH/USD price (both legs), never the BTC leg alone.
  const featuredFeed = featured?.pythFeed ?? SOL_USD_FEED;
  const featuredSymbol = featured
    ? (assetForMarket(featuredFeed, featured.compositeFeed ?? null)?.symbol ?? "Unknown feed")
    : "SOL";
  const priceHistory = usePriceHistory(
    featuredFeed,
    featured?.compositeFeed?.quoteFeed ?? null
  );

  useEffect(() => {
    if (featuredKey === null && defaultFeatured) {
      setFeaturedKey(defaultFeatured.publicKey.toBase58());
    }
  }, [featuredKey, defaultFeatured]);

  function onQuery(q: string) {
    setQuery(q);
    if (q.trim() !== "" && view !== "markets") setView("markets");
  }

  function onOpenMarket(m: MarketAccount) {
    setFeaturedKey(m.publicKey.toBase58());
    setView("dashboard");
    window.scrollTo({ top: 0 });
  }

  const systemState: "loading" | "ok" | "degraded" =
    data.loading || priceHistory.loading
      ? "loading"
      : data.error !== null || priceHistory.error !== null || priceHistory.price === null
        ? "degraded"
        : "ok";

  const featuredLog = featured ? (data.logs.get(featured.publicKey.toBase58()) ?? null) : null;
  const featuredLogError = featured
    ? (data.logErrors.get(featured.publicKey.toBase58()) ?? null)
    : null;

  return (
    <div className={`app-shell ${sidebarOpen ? "sidebar-open" : ""}`}>
      {sidebarOpen && <div className="sidebar-overlay" onClick={() => setSidebarOpen(false)} aria-hidden="true" />}
      <Sidebar
        view={view}
        onNavigate={(v) => setView(v)}
        onClose={() => setSidebarOpen(false)}
      />

      <div className="main-col">
        <TopBar query={query} onQuery={onQuery} pyth={priceHistory} symbol={featuredSymbol} onMenu={() => setSidebarOpen(true)} />

        <div className="content-wrap">
          <main className="page">
            {view === "dashboard" &&
              (featured ? (
                <DashboardView
                  market={featured}
                  log={featuredLog}
                  markets={data.markets}
                  logs={data.logs}
                  pricePoints={priceHistory.points}
                  loading={data.loading}
                  onAction={data.refresh}
                />
              ) : (
                <section>
                  <div className="section-head">
                    <h2>Dashboard</h2>
                  </div>
                  {data.loading ? (
                    <DashboardSkeleton stage={data.stage} />
                  ) : data.error ? (
                    <div className="error-box" role="alert">
                      <strong>Could not load markets.</strong>
                      <p>{data.error}</p>
                      <p className="muted small">
                        Check your connection and that the devnet RPC is reachable, then
                        try again.
                      </p>
                      <button className="secondary-button" onClick={data.refresh} disabled={data.refreshing}>
                        {data.refreshing ? (
                          <span className="btn-content">
                            <Spinner size={14} />
                            Retrying…
                          </span>
                        ) : (
                          "Retry"
                        )}
                      </button>
                    </div>
                  ) : (
                    <>
                      <div className="empty-state">
                        <p className="empty-title">No markets yet</p>
                        <p className="muted">
                          Nobody has created a market on this program yet. Be the first — create one below.
                        </p>
                      </div>
                      <CreateMarket onCreated={data.refresh} />
                      <HowItWorks />
                    </>
                  )}
                </section>
              ))}

            {view === "markets" && (
              <MarketsView data={data} query={query} onClearQuery={() => setQuery("")} onOpen={onOpenMarket} />
            )}

            {view === "portfolio" && (
              <PortfolioView markets={data.markets} onAction={data.refresh} onOpen={onOpenMarket} />
            )}

            {view === "history" && (
              <HistoryView markets={data.markets} logs={data.logs} loading={data.loading} />
            )}

            {view === "settings" && <SettingsView />}
          </main>

          {view === "dashboard" && featured && (
            <AuditRail
              market={featured}
              log={featuredLog}
              loading={data.loading}
              logError={featuredLogError}
              onRetryLog={() => data.refreshLog(featured.publicKey.toBase58())}
              onViewAll={() => setView("history")}
            />
          )}
        </div>

        <footer className="site-footer">
          <span>
            Powered by Solana · VeriOdds v1.2 · Program{" "}
            <a href={marketExplorerUrl(PROGRAM_ID.toBase58())} target="_blank" rel="noreferrer">
              CcWq…fTYs
            </a>{" "}
            · Settled by Pyth price feeds
          </span>
          <span
            className={`status-pill ${
              systemState === "ok" ? "status-ok" : systemState === "degraded" ? "status-bad" : "status-loading"
            }`}
            role="status"
          >
            <span className="fresh-dot fresh" aria-hidden="true" />
            {systemState === "ok"
              ? "All Systems Operational"
              : systemState === "degraded"
                ? "Connection issues — RPC or price feed unreachable"
                : "Connecting to devnet…"}
          </span>
        </footer>

        {/* Mobile bottom nav (YeNo-style): the four daily views. It also
            closes the drawer, so a tap from the open menu lands cleanly. */}
        <BottomNav
          view={view}
          onNavigate={(v) => {
            setView(v);
            setSidebarOpen(false);
          }}
        />
      </div>

      <ToastViewport />
    </div>
  );
}

export default function App() {
  return (
    <ToastProvider>
      <UnconfirmedProvider>
        <WalletProviders />
      </UnconfirmedProvider>
    </ToastProvider>
  );
}

function WalletProviders() {
  const { push } = useToasts();
  const wallets = useMemo(() => [new PhantomWalletAdapter(), new SolflareWalletAdapter()], []);
  const lastError = useRef<{ message: string; at: number } | null>(null);
  /**
   * L12: session-level RPC failover. The primary endpoint is probed
   * once at startup (getHealth, 5 s timeout); if it fails, the whole
   * session runs on the next healthy endpoint in the chain
   * (OrbitFlare → rpcpool → Helius). The primary is never replaced
   * as the default — a healthy primary stays primary.
   *
   * Mid-session failover (2026-12-06): if the pinned endpoint
   * stutters mid-session, a failing data read calls reportFailure()
   * (via RpcFailoverContext), which re-probes the chain and switches
   * the session to the first healthy endpoint. The switch creates a
   * new Connection, so every hook re-reads on the new endpoint.
   * Guardrails: at most one switch per 30 s, one re-probe in flight,
   * and if no other endpoint is healthy the session stays put.
   */
  const [endpoint, setEndpoint] = useState(RPC_URL);
  const endpointRef = useRef(endpoint);
  endpointRef.current = endpoint;
  /** Last mid-session switch, ms since epoch — the 30 s cooldown. */
  const lastFailoverAt = useRef(0);
  const failoverInFlight = useRef(false);
  const reportFailure = useCallback(() => {
    const now = Date.now();
    if (now - lastFailoverAt.current < 30000) return;
    if (failoverInFlight.current) return;
    failoverInFlight.current = true;
    lastFailoverAt.current = now;
    void findHealthyEndpoint(endpointRef.current)
      .then((url) => {
        if (url !== null) setEndpoint(url);
      })
      .finally(() => {
        failoverInFlight.current = false;
      });
  }, []);
  const failoverApi = useMemo(() => ({ reportFailure }), [reportFailure]);
  useEffect(() => {
    let cancelled = false;
    // Try endpoints in order: primary, fallback, Helius. The first
    // one that answers getHealth wins; the session runs on it.
    (async () => {
      if (await probeEndpoint(RPC_URL)) return;
      if (cancelled) return;
      if (await probeEndpoint(RPC_FALLBACK_URL)) {
        if (!cancelled) setEndpoint(RPC_FALLBACK_URL);
        return;
      }
      if (!cancelled) setEndpoint(RPC_HELIUS_URL);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const onError = useCallback(
    (e: Error) => {
      const msg = e instanceof Error ? e.message : String(e);
      // No wallet extension installed is the normal state for most
      // visitors — the Connect button handles it, so never toast it.
      if (/walletnotfound|not installed|not detected|extension/i.test(msg)) return;
      // The same failure twice in a row (e.g. autoConnect retries) → toast once.
      const now = Date.now();
      if (lastError.current && lastError.current.message === msg && now - lastError.current.at < 30000) {
        return;
      }
      lastError.current = { message: msg, at: now };
      const info = describeError(e);
      push({ kind: "error", title: "Wallet connection failed", message: info.message });
    },
    [push]
  );

  return (
    <RpcFailoverContext.Provider value={failoverApi}>
      <ConnectionProvider endpoint={endpoint}>
        <WalletProvider wallets={wallets} autoConnect onError={onError}>
          <WalletModalProvider>
            <AppContent />
          </WalletModalProvider>
        </WalletProvider>
      </ConnectionProvider>
    </RpcFailoverContext.Provider>
  );
}
