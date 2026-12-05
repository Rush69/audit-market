import { createContext, useContext } from "react";
import { RPC_FALLBACK_URL, RPC_HELIUS_URL, RPC_URL } from "./constants";

/**
 * Mid-session RPC failover (2026-12-06).
 *
 * The app picks one RPC endpoint at startup and pins it for the whole
 * session. If that endpoint stutters mid-session, every read fails
 * (price feed, market list, balance) until the page is reloaded — the
 * Retry buttons only re-try the SAME endpoint. This module is the
 * shared failover mechanism: when a data read fails, the failing hook
 * calls reportFailure(), which re-probes the endpoint chain and
 * switches the session to the first healthy one. The switch creates
 * a new Connection, so every hook re-reads on the new endpoint.
 *
 * Guardrails: at most one switch per 30 s (cooldown, owned by the
 * caller in App.tsx) and a single re-probe in flight, so a flapping
 * endpoint cannot cause a probe storm. If no other endpoint is
 * healthy, the session stays on the current one and the existing
 * error state shows — it never loops.
 */

/** Endpoints in preference order: primary, fallback, Helius. */
export const RPC_ENDPOINTS = [RPC_URL, RPC_FALLBACK_URL, RPC_HELIUS_URL] as const;

/** One getHealth probe, 5 s timeout — the same probe as the startup check. */
export async function probeEndpoint(url: string): Promise<boolean> {
  const ctrl = new AbortController();
  const timer = window.setTimeout(() => ctrl.abort(), 5000);
  try {
    const r = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getHealth" }),
      signal: ctrl.signal,
    });
    if (!r.ok) return false;
    const j = await r.json();
    return !j.error;
  } catch {
    return false;
  } finally {
    window.clearTimeout(timer);
  }
}

/**
 * First healthy endpoint other than `current`, in preference order.
 * Returns null when none of the others answers — the caller then
 * keeps the current endpoint.
 */
export async function findHealthyEndpoint(current: string): Promise<string | null> {
  for (const url of RPC_ENDPOINTS) {
    if (url === current) continue;
    if (await probeEndpoint(url)) return url;
  }
  return null;
}

export interface RpcFailoverApi {
  /**
   * A data read just failed on the current endpoint. Re-probe the
   * chain (cooldown-gated) and switch to the first healthy endpoint.
   * Safe to call from any hook; a no-op outside the providers.
   */
  reportFailure: () => void;
}

export const RpcFailoverContext = createContext<RpcFailoverApi>({
  reportFailure: () => {},
});

export function useRpcFailover(): RpcFailoverApi {
  return useContext(RpcFailoverContext);
}
