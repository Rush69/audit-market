import { useEffect, useState } from "react";
import { useConnection } from "@solana/wallet-adapter-react";
import type { PublicKey } from "@solana/web3.js";

export interface MarketConservation {
  /** Lamports actually held by the market account. */
  accountLamports: number;
  /** Rent-exempt minimum for this account, from the live sysvar. */
  rentLamports: number;
}

/**
 * Fetches a market account's lamports + its rent-exempt minimum for
 * the conservation check (Percolator lesson 1): the account must hold
 * exactly rent + pools + fees. The rent comes from the live sysvar
 * via the account's REAL data length — never a hardcoded number,
 * since devnet rent runs ~27% below LiteSVM's (audit #1, I1).
 * Returns null while loading, when the account is missing, or when
 * the RPC call fails (the replay check then runs without the
 * conservation leg instead of failing the whole badge).
 */
export function useMarketConservation(marketKey: PublicKey | null): MarketConservation | null {
  const { connection } = useConnection();
  const [value, setValue] = useState<MarketConservation | null>(null);
  const keyStr = marketKey?.toBase58() ?? null;
  useEffect(() => {
    if (!marketKey || !keyStr) {
      setValue(null);
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const info = await connection.getAccountInfo(marketKey);
        if (!info) {
          if (!cancelled) setValue(null);
          return;
        }
        const rent = await connection.getMinimumBalanceForRentExemption(info.data.length);
        if (!cancelled) setValue({ accountLamports: info.lamports, rentLamports: rent });
      } catch {
        if (!cancelled) setValue(null);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connection, keyStr]);
  return value;
}
