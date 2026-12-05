import { useCallback, useEffect, useRef, useState } from "react";
import { useConnection } from "@solana/wallet-adapter-react";
import type { PublicKey } from "@solana/web3.js";
import { readCompositePythPriceWithLegs, readPythPrice, type PythPrice } from "./pyth";
import { useRpcFailover } from "./rpcFailover";
import { SOL_USD_FEED } from "./constants";

export interface PythState {
  price: PythPrice | null;
  loading: boolean;
  error: string | null;
  updatedAt: number | null;
  /** Re-read the feed immediately (used by the price chip's Retry). */
  refresh: () => void;
  /**
   * #7 composite legs, when a quote feed was passed: the synthesized
   * `price` is base x quote at exponent -8, and these are the two
   * legs it was built from — callers badge per-leg staleness from
   * them (a synth is only as fresh as its stalest leg).
   */
  legs?: { base: PythPrice; quote: PythPrice } | null;
}

/**
 * Live Pyth price from a feed account, refreshed every 5s.
 * A failed refresh keeps the last good price (the UI marks it stale)
 * instead of blanking it. No toasts here — several hook instances poll
 * the same feed, so the single TopBar instance owns the error toast.
 *
 * Pass null when the asset has no live feed on devnet (ETH): the hook
 * then reports "unavailable" instead of polling a dead account.
 *
 * #7 composite: pass the quote feed (ETH/BTC) as well and the hook
 * reads BOTH legs and returns the synthesized ETH/USD price at
 * exponent -8. The synth's age is the older leg's age, so a stale
 * quote leg shows as a stale price — never as a live ETH price.
 */
export function usePythPrice(
  feed: PublicKey | null = SOL_USD_FEED,
  pollMs = 5000,
  quoteFeed: PublicKey | null = null
): PythState {
  const { connection } = useConnection();
  const { reportFailure } = useRpcFailover();
  const [state, setState] = useState<Omit<PythState, "refresh">>({
    price: null,
    loading: true,
    error: null,
    updatedAt: null,
    legs: null,
  });
  const mounted = useRef(true);
  const tickRef = useRef<() => void>(() => {});
  /** Generation counter: each effect run (feed/connection change) bumps
   * it, so an in-flight read from the PREVIOUS feed can never overwrite
   * the new feed's state when it resolves late. */
  const genRef = useRef(0);

  useEffect(() => {
    mounted.current = true;
    const gen = ++genRef.current;
    // A new feed starts with NO price. Never show the previous feed's
    // price under the new feed's label: on 2026-11-27 the chip read
    // "BTC/USD $72.94" — the SOL price, sampled while markets were
    // still loading — because the BTC read then timed out and the
    // catch branch below spreads the old state, keeping the SOL price
    // alive under the BTC label. Resetting here means a failed first
    // read shows "Price feed unavailable" + Retry instead of a wrong
    // number, and a slow read shows the loading skeleton.
    setState({ price: null, loading: true, error: null, updatedAt: null, legs: null });
    let timer: number | undefined;
    const tick = async () => {
      if (feed === null) {
        if (!mounted.current || genRef.current !== gen) return;
        setState((s) => ({
          ...s,
          loading: false,
          error: "No live price feed for this asset on devnet yet.",
        }));
        return;
      }
      try {
        // #7 composite: both legs, synthesized at exponent -8. The
        // synth's age is the older leg's, so one stale leg badges
        // the whole price stale instead of showing a live ETH price
        // built on a 2024 quote.
        if (quoteFeed !== null) {
          const { price, base, quote } = await readCompositePythPriceWithLegs(
            connection,
            feed,
            quoteFeed
          );
          if (!mounted.current || genRef.current !== gen) return;
          setState({ price, loading: false, error: null, updatedAt: Date.now(), legs: { base, quote } });
          return;
        }
        const price = await readPythPrice(connection, feed);
        // The `mounted` check alone is NOT enough: the new effect run
        // sets mounted=true again before this old read resolves, so a
        // slow BTC read finishing after the user switched to the SOL
        // market would plant a ~$61,639 BTC point into the SOL chart
        // (seen 2026-11-27: chart axis -9,162…70,874 with 3 samples).
        // The generation check drops reads from a superseded feed.
        if (!mounted.current || genRef.current !== gen) return;
        setState({ price, loading: false, error: null, updatedAt: Date.now(), legs: null });
      } catch (e) {
        if (!mounted.current || genRef.current !== gen) return;
        // The read failed on the current endpoint — re-probe the
        // chain (cooldown-gated) and switch if another endpoint is
        // healthy. The next poll then reads on the new endpoint.
        reportFailure();
        setState((s) => ({
          ...s,
          loading: false,
          error: e instanceof Error ? e.message : "Could not read the Pyth feed",
        }));
      }
    };
    tickRef.current = tick;
    void tick();
    timer = window.setInterval(() => void tick(), pollMs);
    return () => {
      mounted.current = false;
      window.clearInterval(timer);
    };
  }, [connection, feed, pollMs, quoteFeed?.toBase58()]);

  const refresh = useCallback(() => void tickRef.current(), []);

  return { ...state, refresh };
}
