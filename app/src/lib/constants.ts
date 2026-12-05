import { PublicKey } from "@solana/web3.js";

/** Devnet only — this is a hackathon demo. OrbitFlare devnet endpoint (Singapore license, claimed 2026-12-01); public devnet RPC stays as the session fallback below. */
export const RPC_URL = "https://devnet.rpc.orbitflare.com?api_key=ORBIT-YZEFQD-330455-372481";
/**
 * L12: session-level RPC fallback (probe 2026-11-28: the only public
 * no-key endpoint that passed getHealth/getSlot/burst besides the
 * primary). App.tsx probes the primary once at startup; if that
 * probe fails, the whole session runs on this endpoint instead.
 * Limitation: no mid-session failover — if the primary dies after
 * startup, the app keeps using it until the page is reloaded.
 */
export const RPC_FALLBACK_URL = "https://devnet.rpcpool.com";
/**
 * L12b: second fallback (Helius devnet, key from the hackathon sponsor
 * bounty — free Developer plan, claimed 2026-12-05). Tried only if BOTH
 * OrbitFlare and rpcpool fail the startup probe. Same exposure as the
 * OrbitFlare key above: this key is public in the repo by design
 * (devnet demo only, no funds behind it). Replace
 * PASTE_HELIUS_KEY_HERE with the real key — the app never reads it
 * from anywhere else.
 */
export const RPC_HELIUS_URL =
  "https://devnet.helius-rpc.com/?api-key=29768d65-9c52-44aa-aaaf-eb526a9ad0f8";
export const CLUSTER = "devnet" as const;
export const PROGRAM_ID = new PublicKey("CcWqqUbEEiVEjFivCseF8jJHsYeZYP3AnDQsBjXdfTYs");

/** Pyth Solana Receiver program — owns every price-feed account. */
export const PYTH_RECEIVER_PROGRAM_ID = new PublicKey(
  "rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ"
);

/** The settlement feed wired into the demo UI (SOL/USD, shard 0). */
export const SOL_USD_FEED = new PublicKey("7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE");
export const SOL_USD_EXPONENT = -8;
export const SOL_USD_FEED_ID =
  "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d";

/**
 * BTC/USD lives on shard 1 on devnet, NOT shard 0: the shard-0 account
 * is ~45h stale (last publish 2026-11-25), while shard 1 is pushed
 * about once a minute (verified live 2026-11-27: $61,559, age 78s).
 * Shard 2 is years stale. Always use shard 1 for BTC.
 */
export const BTC_USD_FEED = new PublicKey("CQanas4srymHLigVyu56ynJhKZzKYJvBa45VAsTgXSvM");
export const BTC_USD_EXPONENT = -8;
export const BTC_USD_FEED_ID =
  "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43";

/**
 * ETH/BTC Pyth feed id (32-byte hex, no 0x prefix). The quote leg of
 * the #7 composite ETH oracle: ETH/USD = ETH/BTC x BTC/USD. There is
 * NO ETH/USD push feed on devnet (checked shards 0–15, 2026-11-27),
 * so the ratio is the only way to settle an ETH market on-chain.
 */
export const ETH_BTC_FEED_ID =
  "c96458d393fe9deb7a7d63a0ac41e2898a67a7750dbd166673279e06c868df0a";
export const ETH_BTC_EXPONENT = -8;

/**
 * Pyth ETH/BTC price feed account on devnet (receiver shard 0).
 * WARNING — STALE ON DEVNET: last publish 2024-05-06 (shard 1:
 * 2024-04-22), so a composite ETH market cannot settle live today;
 * the program refuses with PythPriceStale until the feed recovers.
 * Verified live 2026-11-28: exponent -8, Full verification. The
 * quote leg is dead on mainnet too (shard 0 last publish
 * 2024-06-17) — the feature is LiteSVM-proven, not live-settling.
 */
export const ETH_BTC_FEED = new PublicKey("5JwbqPPMNpzE2jVAdobWo6m5gkhsDhRdGBo3FYbSfmaK");

/**
 * The #7 composite pair: an ETH market's `pyth_feed` is the BTC/USD
 * base leg, and its CompositeFeed record binds this ETH/BTC quote
 * leg. The synthesized settlement price is ETH/USD at exponent -8.
 */
export const COMPOSITE_ETH = {
  baseFeed: BTC_USD_FEED,
  baseFeedId: BTC_USD_FEED_ID,
  quoteFeed: ETH_BTC_FEED,
  quoteFeedId: ETH_BTC_FEED_ID,
  quoteExponent: ETH_BTC_EXPONENT,
} as const;

/**
 * ETH/USD has NO push-feed account on devnet (checked shards 0–15,
 * 2026-11-27): the feed is not sponsored/pushed there. ETH markets
 * settle on the #7 composite oracle instead — BTC/USD x ETH/BTC —
 * so ETH is listed with the BTC base feed and the composite quote
 * leg below. While the ETH/BTC leg is stale the market can be
 * created but cannot settle (the program refuses with
 * PythPriceStale), and the UI must never show ETH as live-settling.
 */
export const ETH_USD_FEED_ID =
  "ff61491a931112ddf1bd8147cd1b641a41a3cae423a5d0279a371b30b1a5a4";

export type AssetSymbol = "SOL" | "BTC" | "ETH";

export interface AssetFeed {
  symbol: AssetSymbol;
  label: string;
  /** Null when no live push feed exists on devnet (ETH). */
  feed: PublicKey | null;
  feedId: string;
  exponent: number;
  /** False when the asset cannot settle on devnet yet. */
  live: boolean;
  /**
   * #7 composite settlement: when set, the market's `pyth_feed` is
   * the BASE leg (here BTC/USD) and the record binds this quote leg
   * (here ETH/BTC). The settlement price is base x quote at -8.
   */
  composite?: {
    quoteFeed: PublicKey;
    quoteFeedId: string;
    quoteExponent: number;
  };
}

export const ASSET_FEEDS: AssetFeed[] = [
  { symbol: "SOL", label: "Solana", feed: SOL_USD_FEED, feedId: SOL_USD_FEED_ID, exponent: SOL_USD_EXPONENT, live: true },
  { symbol: "BTC", label: "Bitcoin", feed: BTC_USD_FEED, feedId: BTC_USD_FEED_ID, exponent: BTC_USD_EXPONENT, live: true },
  {
    symbol: "ETH",
    label: "Ethereum",
    feed: BTC_USD_FEED,
    feedId: BTC_USD_FEED_ID,
    exponent: BTC_USD_EXPONENT,
    live: true,
    composite: { quoteFeed: ETH_BTC_FEED, quoteFeedId: ETH_BTC_FEED_ID, quoteExponent: ETH_BTC_EXPONENT },
  },
];

/**
 * Assets offered in the create form and the market filter tabs.
 * ETH stays in ASSET_FEEDS (labeling of existing composite markets and
 * the composite code paths stay intact), but it is hidden from the demo
 * until the ETH/BTC leg recovers: the leg has been stale since
 * 2026-05-08 on devnet, so an ETH market can never settle live today
 * and a dead tab in the demo reads as broken, not as a roadmap.
 * Re-enable by adding "ETH" back here — nothing else needs to change.
 */
export const DEMO_ASSETS: AssetSymbol[] = ["SOL", "BTC"];

/** The registry entry for a market's settlement feed, if it is a known asset. */
export function assetForFeed(feed: PublicKey): AssetFeed | null {
  return ASSET_FEEDS.find((a) => a.feed !== null && a.feed.equals(feed)) ?? null;
}

/**
 * The registry entry for a MARKET: a market with a composite record
 * is an ETH market even though its base feed is the BTC/USD account
 * (assetForFeed alone would call it BTC). Without a record the
 * market settles on its plain base feed, so assetForFeed applies.
 * Pass the market's CompositeFeed record (null = none).
 */
export function assetForMarket(
  feed: PublicKey,
  compositeFeed: { quoteFeed: PublicKey } | null | undefined
): AssetFeed | null {
  if (compositeFeed) return assetBySymbol("ETH");
  return assetForFeed(feed);
}

/** True when the market settles on the composite ETH oracle. */
export function isCompositeMarket(compositeFeed: { quoteFeed: PublicKey } | null | undefined): boolean {
  return compositeFeed != null;
}

/** The registry entry for a symbol, or null. */
export function assetBySymbol(symbol: AssetSymbol): AssetFeed {
  return ASSET_FEEDS.find((a) => a.symbol === symbol) as AssetFeed;
}

/** 1 share = 0.01 SOL, always. */
export const SHARE_PRICE_LAMPORTS = 10_000_000;
/**
 * Feature C: at creation the creator automatically holds this many
 * shares on EACH side (YES and NO), so no new market ever starts
 * one-sided. The seed is two ordinary buys inside `create_market`,
 * charged the market's fee like any buy — see `seedGrossPerSide` in
 * lib/solana.ts. The fee is circular (the creator pays it to
 * themselves as fee recipient and recoups it via collect_fees), but
 * one uniform buy rule keeps the audit log and the verified replay
 * untouched: the seed shows as two Buy entries by the creator.
 */
export const CREATOR_SEED_SHARES_PER_SIDE = 10;
/** Net lamports the seed puts on each side (10 shares × 0.01 SOL). */
export const CREATOR_SEED_NET_LAMPORTS_PER_SIDE =
  CREATOR_SEED_SHARES_PER_SIDE * SHARE_PRICE_LAMPORTS;
/** Total net seed per new market, both sides (0.2 SOL before the fee). */
export const CREATOR_SEED_NET_LAMPORTS_TOTAL = CREATOR_SEED_NET_LAMPORTS_PER_SIDE * 2;
export const LAMPORTS_PER_SOL = 1_000_000_000;

/** Max fee a market creator can set (10%). */
export const MAX_FEE_BPS = 1000;
/** Max Pyth price age the program accepts at resolve time (1 hour). */
export const MAX_PRICE_AGE_SECS = 3600;
/**
 * A displayed price older than this is shown as STALE, per asset — the
 * program's 3600 s settle window is far too lax for display (M6). SOL
 * publishes every few seconds; BTC shard 1 about once a minute, so its
 * line is 5 missed publishes. Past this age the UI badges the price
 * instead of presenting it as live, and disables the "Use live price"
 * quick-fill.
 */
export const DISPLAY_STALE_SECS: Record<AssetSymbol, number> = { SOL: 120, BTC: 300, ETH: 120 };
export function staleAgeThresholdSecs(symbol: AssetSymbol): number {
  return DISPLAY_STALE_SECS[symbol] ?? 120;
}
export function isPriceStale(symbol: AssetSymbol, ageSecs: number | null): boolean {
  return ageSecs !== null && ageSecs > staleAgeThresholdSecs(symbol);
}
/** A settlement price must be published within 24h after the end time. */
export const MAX_SETTLE_DELAY_SECS = 86400;
/** Buyers of a market that never resolves may claim a net refund 7 days after the end. */
export const REFUND_GRACE_SECS = 604800;
/** Winners must claim within 24h + 30 days after the end time. */
export const CLAIM_DEADLINE_SECS = 2678400;
/** On-chain audit log capacity per market. */
export const MAX_AUDIT_ENTRIES = 128;

export const EXPLORER = (path: string) => `https://explorer.solana.com/${path}?cluster=devnet`;
export const marketExplorerUrl = (address: string) => EXPLORER(`address/${address}`);
export const txExplorerUrl = (sig: string) => EXPLORER(`tx/${sig}`);
export const addressExplorerUrl = (address: string) => EXPLORER(`address/${address}`);

/** The market from the first successful live smoke test (2026-11-26). */
export const SHOWCASE_MARKET = "BCmCSPKhBGfgEgTehpHqW9qbDaPyRU2EbfHoKPhasAN";
