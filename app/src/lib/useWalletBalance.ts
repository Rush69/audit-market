import { useCallback, useEffect, useRef, useState } from "react";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { LAMPORTS_PER_SOL } from "./constants";
import { describeError } from "./errors";

export interface WalletBalanceState {
  /** SOL balance, or null while disconnected / not yet loaded / failed. */
  balance: number | null;
  /** True while the first balance read is in flight. */
  loading: boolean;
  /** Plain-language error from the last failed read, or null. */
  error: string | null;
  /** Re-read the balance immediately (used by the Retry buttons). */
  refresh: () => void;
}

/**
 * The connected wallet's SOL balance (devnet), refreshed every 15s.
 * A failed read keeps the last good balance and reports the error
 * instead of silently showing nothing. No toasts here — two hook
 * instances read the same balance, so the single TopBar instance owns
 * the error toast.
 */
export function useWalletBalance(pollMs = 15000): WalletBalanceState {
  const { connection } = useConnection();
  const { publicKey } = useWallet();
  const [balance, setBalance] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  const mounted = useRef(true);

  const refresh = useCallback(() => setNonce((n) => n + 1), []);

  useEffect(() => {
    mounted.current = true;
    if (!publicKey) {
      setBalance(null);
      setLoading(false);
      setError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    const fetchBalance = async () => {
      try {
        const lamports = await connection.getBalance(publicKey);
        if (cancelled || !mounted.current) return;
        setBalance(lamports / LAMPORTS_PER_SOL);
        setError(null);
      } catch (e) {
        if (cancelled || !mounted.current) return;
        setError(describeError(e).message);
      } finally {
        if (!cancelled && mounted.current) setLoading(false);
      }
    };
    void fetchBalance();
    const timer = window.setInterval(() => void fetchBalance(), pollMs);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [connection, publicKey, pollMs, nonce]);

  return { balance, loading, error, refresh };
}
