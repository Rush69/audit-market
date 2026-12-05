import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";

/**
 * M5 (self-audit #2): the sent-but-unconfirmed transaction state,
 * lifted to app level so it survives view switches.
 *
 * It used to be a `useState` inside `useMarketDetail` and inside
 * `CreateMarket` — both unmount when the user switches views, wiping
 * the lockout and re-opening the double-buy / duplicate-market path
 * M5 was meant to close. The store is keyed per market/action
 * (`market:<address>` for market actions, `create-market` for market
 * creation), so a timeout on market A never blocks market B (the old
 * in-hook state over-blocked across featured-market switches, I6).
 *
 * Mounted once in App.tsx, above every view.
 */
export interface UnconfirmedTx {
  sig: string;
  label: string;
}

interface UnconfirmedStore {
  get: (key: string) => UnconfirmedTx | null;
  set: (key: string, tx: UnconfirmedTx) => void;
  clear: (key: string) => void;
}

const UnconfirmedContext = createContext<UnconfirmedStore | null>(null);

export function UnconfirmedProvider({ children }: { children: ReactNode }) {
  const [map, setMap] = useState<Record<string, UnconfirmedTx>>({});
  const get = useCallback((key: string) => map[key] ?? null, [map]);
  const set = useCallback((key: string, tx: UnconfirmedTx) => {
    setMap((prev) => ({ ...prev, [key]: tx }));
  }, []);
  const clear = useCallback((key: string) => {
    setMap((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }, []);
  const value = useMemo(() => ({ get, set, clear }), [get, set, clear]);
  return <UnconfirmedContext.Provider value={value}>{children}</UnconfirmedContext.Provider>;
}

/** The unconfirmed tx for one key, plus setters. Throws outside the provider. */
export function useUnconfirmed(key: string): {
  unconfirmed: UnconfirmedTx | null;
  setUnconfirmed: (tx: UnconfirmedTx) => void;
  clearUnconfirmed: () => void;
} {
  const store = useContext(UnconfirmedContext);
  if (!store) throw new Error("useUnconfirmed must be used inside <UnconfirmedProvider>");
  const unconfirmed = store.get(key);
  const setUnconfirmed = useCallback((tx: UnconfirmedTx) => store.set(key, tx), [store, key]);
  const clearUnconfirmed = useCallback(() => store.clear(key), [store, key]);
  return { unconfirmed, setUnconfirmed, clearUnconfirmed };
}
