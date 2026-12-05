import { useCallback, useEffect, useRef, useState } from "react";
import { useConnection } from "@solana/wallet-adapter-react";
import { PublicKey } from "@solana/web3.js";
import {
  fetchAllCompositeFeeds,
  fetchAllMarkets,
  fetchAuditLogChecked,
  getReadonlyProgram,
  type AuditLogAccount,
  type MarketAccount,
} from "./solana";
import { describeError } from "./errors";
import { useToasts } from "./toast";
import { useRpcFailover } from "./rpcFailover";

export interface MarketsState {
  markets: MarketAccount[];
  logs: Map<string, AuditLogAccount>;
  /** Per-market audit-log fetch failures (key = market address). */
  logErrors: Map<string, string>;
  loading: boolean;
  /** True only while a manual refresh (Refresh / Retry button) is in flight. */
  refreshing: boolean;
  /** Human-readable phase of the current load, e.g. "Loading audit logs…". Empty when idle. */
  stage: string;
  error: string | null;
  refresh: () => void;
  refreshLog: (key: string) => void;
}

/** All on-chain markets + their audit logs, refreshed every 15s. */
export function useMarkets(pollMs = 15000): MarketsState {
  const { connection } = useConnection();
  const { push, dismiss } = useToasts();
  const { reportFailure } = useRpcFailover();
  const [markets, setMarkets] = useState<MarketAccount[]>([]);
  const [logs, setLogs] = useState<Map<string, AuditLogAccount>>(new Map());
  const [logErrors, setLogErrors] = useState<Map<string, string>>(new Map());
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [stage, setStage] = useState("");
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(true);
  /** Last markets-load error we already toasted about — background polls
   * must not re-toast the same outage every 15s. */
  const toastedError = useRef<string | null>(null);
  /** Id of the markets-load error toast, so a later successful load can
   * dismiss it at once instead of leaving it up until its 12 s
   * auto-dismiss. Null when no such toast is up. */
  const toastedErrorId = useRef<number | null>(null);
  /** L11: true while a load is in flight — the 15 s poll skips its
   * tick instead of stacking a second load on a slow RPC. */
  const loadInFlight = useRef(false);
  /** L11: generation counter — each load bumps it, and a load whose
   * generation is stale (a newer load started after it) drops its
   * results instead of overwriting newer state. */
  const loadGen = useRef(0);

  const refresh = useCallback(() => {
    void load(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const refreshLog = useCallback((key: string) => {
    void loadLog(key);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function loadLog(key: string) {
    if (!connection) return;
    try {
      const program = getReadonlyProgram(connection);
      // The key is the market's own address — no markets lookup needed
      // (this function is called from a memoized callback and must not
      // close over a stale markets array).
      const { log, error: logError } = await fetchAuditLogChecked(program, new PublicKey(key));
      if (!mounted.current) return;
      if (log) {
        setLogs((prev) => new Map(prev).set(key, log));
        setLogErrors((prev) => {
          const next = new Map(prev);
          next.delete(key);
          return next;
        });
      } else if (logError) {
        const info = describeError(new Error(logError));
        setLogErrors((prev) => new Map(prev).set(key, info.message));
        push({
          kind: "error",
          title: "Could not load the audit log",
          message: info.message,
          action: { label: "Retry", onClick: () => void loadLog(key) },
        });
      }
    } catch (e) {
      if (!mounted.current) return;
      const info = describeError(e);
      setLogErrors((prev) => new Map(prev).set(key, info.message));
      push({
        kind: "error",
        title: "Could not load the audit log",
        message: info.message,
        action: { label: "Retry", onClick: () => void loadLog(key) },
      });
    }
  }

  async function load(manual: boolean) {
    // L11: a manual refresh always runs (it bumps the generation, so
    // an older in-flight load's results are dropped below); a poll
    // tick never starts while one is already in flight.
    if (!manual && loadInFlight.current) return;
    const gen = ++loadGen.current;
    loadInFlight.current = true;
    if (manual) setRefreshing(true);
    try {
      if (!connection) {
        throw new Error("No Solana connection yet — please wait a moment and try Refresh.");
      }
      setStage("Loading markets…");
      const program = getReadonlyProgram(connection);
      const ms = await fetchAllMarkets(program);
      if (!mounted.current || loadGen.current !== gen) return;
      // #7: composite records, one batched call — the list labels
      // composite ETH markets (whose base feed is the BTC/USD
      // account) without one RPC call per market per poll.
      const compositeByMarket = await fetchAllCompositeFeeds(
        program,
        ms.map((m) => m.publicKey)
      );
      for (const m of ms) {
        m.compositeFeed = compositeByMarket.get(m.publicKey.toBase58()) ?? null;
      }
      setMarkets(ms);
      setError(null);
      toastedError.current = null;
      // The load recovered — clear the error toast at once, if it is
      // still up. (Dismissing an already auto-dismissed id is a no-op.)
      if (toastedErrorId.current !== null) {
        dismiss(toastedErrorId.current);
        toastedErrorId.current = null;
      }
      // Fetch audit logs for every market (small: ~9 markets on devnet).
      setStage("Loading audit logs…");
      const entries = await Promise.all(
        ms.map(async (m) => {
          const { log, error: logError } = await fetchAuditLogChecked(program, m.publicKey);
          return [m.publicKey.toBase58(), log, logError] as const;
        })
      );
      if (!mounted.current || loadGen.current !== gen) return;
      const next = new Map<string, AuditLogAccount>();
      const nextErrors = new Map<string, string>();
      for (const [key, log, logError] of entries) {
        if (log) next.set(key, log);
        else if (logError) nextErrors.set(key, describeError(new Error(logError)).message);
      }
      setLogs(next);
      setLogErrors(nextErrors);
    } catch (e) {
      if (!mounted.current || loadGen.current !== gen) return;
      const info = describeError(e);
      setError(info.message);
      // The load failed on the current endpoint — re-probe the chain
      // (cooldown-gated) and switch if another endpoint is healthy.
      // The endpoint switch re-runs this effect on the new connection.
      // No failover when there is no connection yet (startup): the
      // startup probe already picks a healthy endpoint.
      if (connection) reportFailure();
      // Toast once per failure episode, or every time the user asked for a refresh.
      if (manual || toastedError.current !== info.message) {
        toastedError.current = info.message;
        toastedErrorId.current = push({
          kind: "error",
          title: "Could not load markets",
          message: `${info.message} Check that the devnet RPC is reachable.`,
          action: { label: "Retry", onClick: () => void load(true) },
        });
      }
    } finally {
      loadInFlight.current = false;
      if (mounted.current) {
        setLoading(false);
        setRefreshing(false);
        setStage("");
      }
    }
  }

  useEffect(() => {
    mounted.current = true;
    setLoading(true);
    void load(false);
    const timer = window.setInterval(() => void load(false), pollMs);
    return () => {
      mounted.current = false;
      window.clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connection, pollMs]);

  return { markets, logs, logErrors, loading, refreshing, stage, error, refresh, refreshLog };
}
