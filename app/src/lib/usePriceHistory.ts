import { useEffect, useRef, useState } from "react";
import type { PublicKey } from "@solana/web3.js";
import { usePythPrice, type PythState } from "./usePythPrice";
import { SOL_USD_FEED } from "./constants";

export interface PricePoint {
  /** Wall-clock time the sample was taken (ms). */
  t: number;
  /** Price in dollars. */
  dollars: number;
  /** Feed publish time, used to dedupe identical feed values. */
  publishTime: bigint;
}

export interface PriceHistory extends PythState {
  /** Session-only price samples, oldest first. Starts empty and grows one
   * point per new Pyth publish (the feed is polled every 5s). Nothing here
   * is historical data — it is only what this page has observed live. */
  points: PricePoint[];
}

/** Live Pyth price plus a session-only history of its samples. */
export function usePriceHistory(
  feed: PublicKey | null = SOL_USD_FEED,
  /** #7 composite quote leg (ETH/BTC): when set, the history samples the synthesized ETH/USD price. */
  quoteFeed: PublicKey | null = null
): PriceHistory {
  const pyth = usePythPrice(feed, 5000, quoteFeed);
  const [points, setPoints] = useState<PricePoint[]>([]);
  const lastPublish = useRef<bigint | null>(null);

  // A new feed starts a fresh history — SOL points must never mix
  // into a BTC chart (and vice versa).
  useEffect(() => {
    setPoints([]);
    lastPublish.current = null;
  }, [feed?.toBase58(), quoteFeed?.toBase58()]);

  useEffect(() => {
    if (!pyth.price) return;
    if (lastPublish.current !== null && pyth.price.publishTime === lastPublish.current) return;
    lastPublish.current = pyth.price.publishTime;
    const point: PricePoint = {
      t: Date.now(),
      dollars: pyth.price.dollars,
      publishTime: pyth.price.publishTime,
    };
    setPoints((prev) => [...prev.slice(-239), point]);
  }, [pyth.price]);

  return { ...pyth, points };
}
