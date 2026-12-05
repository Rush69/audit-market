import {
  ASSET_FEEDS,
  DEMO_ASSETS,
  CLUSTER,
  MAX_AUDIT_ENTRIES,
  MAX_FEE_BPS,
  PROGRAM_ID,
  PYTH_RECEIVER_PROGRAM_ID,
  RPC_URL,
  RPC_FALLBACK_URL,
  SHARE_PRICE_LAMPORTS,
  addressExplorerUrl,
  marketExplorerUrl,
} from "../lib/constants";
import { formatSol } from "../lib/solana";

/** Read-only facts about this demo deployment — nothing here is editable. */
export function SettingsView() {
  const rows: { label: string; value: React.ReactNode; hint?: string }[] = [
    {
      label: "Network",
      value: "Solana — Devnet",
      hint: "This demo only runs on devnet. Mainnet is not deployed.",
    },
    { label: "RPC endpoint", value: <code>{RPC_URL}</code> },
    {
      label: "RPC fallback",
      value: <code>{RPC_FALLBACK_URL}</code>,
      hint: "Session-level failover only: the app probes the primary once at startup and switches the whole session to this endpoint if the probe fails. There is no mid-session failover — if the primary dies later, reload the page.",
    },
    {
      label: "Cluster",
      value: CLUSTER,
    },
    {
      label: "Program ID",
      value: (
        <a href={marketExplorerUrl(PROGRAM_ID.toBase58())} target="_blank" rel="noreferrer">
          <code>{PROGRAM_ID.toBase58()}</code> ↗
        </a>
      ),
      hint: "The audit-market program deployed on devnet.",
    },
    // Demo: only DEMO_ASSETS get a feed row (SOL/BTC). The ETH row below
    // ("Not available on devnet") stays as honest documentation.
    ...ASSET_FEEDS.filter((a) => DEMO_ASSETS.includes(a.symbol)).map((a) => ({
      label: `Pyth ${a.symbol}/USD feed`,
      value: (
        <a href={addressExplorerUrl(a.feed!.toBase58())} target="_blank" rel="noreferrer">
          <code>{a.feed!.toBase58()}</code> ↗
        </a>
      ),
      hint: `${a.label} settlement feed (shard ${a.symbol === "BTC" ? 1 : 0}). The program accepts any Pyth feed account.`,
    })),
    {
      label: "Pyth ETH/USD feed",
      value: "Not available on devnet",
      hint: "No ETH/USD push-feed account exists on devnet (checked shards 0–15), so ETH markets cannot settle yet. ETH is listed but disabled until pull-update settlement lands.",
    },
    {
      label: "Pyth receiver program",
      value: (
        <a href={addressExplorerUrl(PYTH_RECEIVER_PROGRAM_ID.toBase58())} target="_blank" rel="noreferrer">
          <code>{PYTH_RECEIVER_PROGRAM_ID.toBase58()}</code> ↗
        </a>
      ),
      hint: "Owns every Pyth price-feed account; the program checks the feed's owner and discriminator at resolve time.",
    },
    { label: "Share price", value: `1 share = ${formatSol(SHARE_PRICE_LAMPORTS)}` },
    { label: "Max fee on buys", value: `${MAX_FEE_BPS / 100}% (set by the market creator)` },
    { label: "Audit-log capacity", value: `${MAX_AUDIT_ENTRIES} entries per page — new pages open automatically, so a market's log never fills up` },
    { label: "App version", value: "VeriOdds v1.2" },
  ];

  return (
    <section>
      <div className="section-head">
        <h2>Settings</h2>
      </div>
      <p className="muted">
        Read-only deployment info. Nothing on this page changes the program, the markets, or your wallet.
      </p>
      <div className="panel settings-panel">
        {rows.map((r) => (
          <div key={r.label} className="settings-row">
            <span className="settings-label">{r.label}</span>
            <span className="settings-value">{r.value}</span>
            {r.hint && <span className="settings-hint muted small">{r.hint}</span>}
          </div>
        ))}
      </div>
    </section>
  );
}
