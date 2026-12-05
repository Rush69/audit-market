import { useEffect, useRef, useState } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import { WalletMultiButton } from "@solana/wallet-adapter-react-ui";
import { formatUsd, shortKey } from "../lib/solana";
import { isPriceStale, type AssetSymbol } from "../lib/constants";
import { useWalletBalance } from "../lib/useWalletBalance";
import { describeError } from "../lib/errors";
import { useToasts } from "../lib/toast";
import { Spinner } from "./Skeletons";
import type { PythState } from "../lib/usePythPrice";

export function TopBar({
  query,
  onQuery,
  pyth,
  symbol = "SOL",
  onMenu,
}: {
  query: string;
  onQuery: (q: string) => void;
  pyth: PythState;
  /** Settlement asset of the featured market — the chip shows its live price. */
  symbol?: string;
  onMenu: () => void;
}) {
  const { publicKey, connecting } = useWallet();
  const bal = useWalletBalance();
  const balance = bal.balance;
  const [netOpen, setNetOpen] = useState(false);
  const { push, dismiss } = useToasts();
  /** Track the last error already toasted, so the 5s price poll and the
   * 15s balance poll never spam the same outage. */
  const toastedPriceError = useRef<string | null>(null);
  const toastedBalanceError = useRef<string | null>(null);
  /** Ids of the price/balance error toasts, so a recovery dismisses
   * them at once instead of leaving them up until the 12 s
   * auto-dismiss. Null when no such toast is up. */
  const toastedPriceToastId = useRef<number | null>(null);
  const toastedBalanceToastId = useRef<number | null>(null);

  useEffect(() => {
    if (pyth.error && toastedPriceError.current !== pyth.error) {
      toastedPriceError.current = pyth.error;
      const info = describeError(new Error(pyth.error));
      toastedPriceToastId.current = push({
        kind: "error",
        title: "Price feed unavailable",
        message: `${info.message} Showing the last known price until the feed comes back.`,
        action: { label: "Retry", onClick: () => pyth.refresh() },
      });
    }
    if (!pyth.error) {
      toastedPriceError.current = null;
      if (toastedPriceToastId.current !== null) {
        dismiss(toastedPriceToastId.current);
        toastedPriceToastId.current = null;
      }
    }
  }, [pyth.error, pyth, push, dismiss]);

  useEffect(() => {
    if (bal.error && toastedBalanceError.current !== bal.error) {
      toastedBalanceError.current = bal.error;
      toastedBalanceToastId.current = push({
        kind: "error",
        title: "Could not read your balance",
        message: bal.error,
        action: { label: "Retry", onClick: () => bal.refresh() },
      });
    }
    if (!bal.error) {
      toastedBalanceError.current = null;
      if (toastedBalanceToastId.current !== null) {
        dismiss(toastedBalanceToastId.current);
        toastedBalanceToastId.current = null;
      }
    }
  }, [bal.error, bal, push, dismiss]);

  // M6: "fresh" follows each asset's real publish cadence (SOL ~120 s,
  // BTC ~300 s) — the program's 3600 s settle window would keep a
  // 30-minute-stalled BTC price on a green dot. M7: an unknown feed
  // falls back to the 120 s threshold (staleAgeThresholdSecs returns
  // 120 for any symbol it does not know).
  const fresh = pyth.price !== null && !isPriceStale(symbol as AssetSymbol, pyth.price.age);
  // M7: never render an unknown feed as "SOL/USD".
  const priceLabel = symbol === "Unknown feed" ? "Unknown feed" : `${symbol}/USD`;

  return (
    <header className="topbar">
      <button className="hamburger" onClick={onMenu} aria-label="Open navigation">
        <span aria-hidden="true">☰</span>
      </button>

      <div className="search-box">
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
          <circle cx="11" cy="11" r="7" />
          <path d="m20 20-3.5-3.5" />
        </svg>
        <input
          type="search"
          value={query}
          onChange={(e) => onQuery(e.target.value)}
          placeholder="Search markets…"
          aria-label="Search markets"
        />
      </div>

      <div className="topbar-right">
        <div
          className="price-chip"
          title={
            pyth.price && pyth.error
              ? "The last price refresh failed — this price may be out of date."
              : symbol === "Unknown feed"
                ? "Price feed not recognised — this market settles on an unknown feed"
                : `Live ${symbol}/USD price from the Pyth feed on devnet`
          }
        >
          {pyth.loading && !pyth.price && (
            <>
              <span className="price-label">{priceLabel}</span>
              <span className="skeleton-block" aria-label="Loading price" />
            </>
          )}
          {pyth.error && !pyth.price && (
            <>
              <span className="price-error">Price feed unavailable</span>
              <button className="link-button price-retry" onClick={() => pyth.refresh()}>
                Retry
              </button>
            </>
          )}
          {pyth.price && (
            <>
              <span className={`fresh-dot ${fresh && !pyth.error ? "fresh" : "stale"}`} aria-hidden="true" />
              <span className="price-label">{priceLabel}</span>
              <span className="price-value">{formatUsd(pyth.price.dollars)}</span>
              <span className="price-age">
                {pyth.price.age < 60 ? `${pyth.price.age}s ago` : `${Math.floor(pyth.price.age / 60)}m ago`}
              </span>
              {pyth.error && <span className="price-stale">Stale</span>}
            </>
          )}
        </div>

        <div className="network-select">
          <button
            className="network-button"
            onClick={() => setNetOpen((o) => !o)}
            aria-haspopup="listbox"
            aria-expanded={netOpen}
          >
            <span className="fresh-dot fresh" aria-hidden="true" />
            Solana
            <span className="network-badge">Devnet</span>
            <span aria-hidden="true">▾</span>
          </button>
          {netOpen && (
            <div className="network-menu" role="listbox">
              <div className="network-option network-option-active" role="option" aria-selected="true">
                <span className="fresh-dot fresh" aria-hidden="true" />
                Solana — Devnet
                <span className="muted small">current</span>
              </div>
              <div className="network-option network-option-disabled" role="option" aria-disabled="true">
                Solana — Mainnet
                <span className="muted small">not deployed</span>
              </div>
            </div>
          )}
        </div>

        {publicKey && bal.loading && balance === null && !bal.error && (
          <span className="balance-chip" title="Reading your wallet balance">
            <Spinner size={12} /> Balance…
          </span>
        )}
        {publicKey && balance !== null && (
          <span className="balance-chip" title={`Wallet balance: ${balance.toFixed(4)} SOL`}>
            {balance.toFixed(3)} SOL
          </span>
        )}
        {publicKey && bal.error && balance === null && (
          <span className="balance-chip balance-error" title={bal.error}>
            Balance unavailable{" "}
            <button className="link-button" onClick={() => bal.refresh()}>
              Retry
            </button>
          </span>
        )}
        {publicKey && (
          <span className="avatar" aria-hidden="true" title={publicKey.toBase58()}>
            {shortKey(publicKey).slice(0, 2).toUpperCase()}
          </span>
        )}
        {connecting && (
          <span className="connecting-chip">
            <Spinner size={14} /> Connecting…
          </span>
        )}
        <WalletMultiButton />
      </div>
    </header>
  );
}
