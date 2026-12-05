import { lamportsToSol, type AuditEntry, type MarketAccount } from "./solana";

/** Presentation math over a market account's already-fetched values.
 * Every number here comes from the chain — nothing is estimated. */
export interface MarketStats {
  yesSol: number;
  noSol: number;
  /** YES + NO pools. */
  totalSol: number;
  /** YES share of the pools (50 when both pools are empty). */
  yesPct: number;
  /** Total SOL ever paid into the market (gross buys). */
  volumeSol: number;
  /**
   * L4: true only when the volume was summed from the audit log.
   * The account-only fallback silently undercounts once fees are
   * withdrawn (withdrawn fees have left the market account), so the
   * UI shows "—" instead of a wrong number when this is false.
   */
  volumeExact: boolean;
  /** SOL currently sitting in the YES + NO pools. */
  liquiditySol: number;
  totalShares: number;
}

export function marketStats(market: MarketAccount, entries?: AuditEntry[]): MarketStats {
  const yesSol = lamportsToSol(market.yesPool);
  const noSol = lamportsToSol(market.noPool);
  const feesSol = lamportsToSol(market.feesCollected);
  const paidSol = lamportsToSol(market.totalPaidOut);
  const totalSol = yesSol + noSol;
  // Volume must equal gross buys exactly. The account-only identity
  // (pools + fees held + payouts) undercounts once fees are withdrawn:
  // withdrawn fees have left the market account entirely, so only the
  // audit log still knows them. When the log is available, sum the Buy
  // entries; otherwise fall back to the account identity (exact for
  // markets whose fees have not been collected yet).
  const volumeSol =
    entries !== undefined
      ? lamportsToSol(
          entries
            .filter((e) => e.kind === 1)
            .reduce((sum, e) => sum + e.amount.toNumber(), 0)
        )
      : totalSol + feesSol + paidSol;
  return {
    yesSol,
    noSol,
    totalSol,
    yesPct: totalSol > 0 ? (yesSol / totalSol) * 100 : 50,
    volumeSol,
    volumeExact: entries !== undefined,
    liquiditySol: totalSol,
    totalShares: market.totalYesShares.toNumber() + market.totalNoShares.toNumber(),
  };
}
