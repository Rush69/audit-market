/**
 * Replay check for the L10 audit-log conventions — run with:
 *   npx tsx verify-replay.ts
 * from audit-market/app (uses the app's node_modules).
 *
 * Proves verifyAuditLog treats a kind-6 SyncPaidOut entry as a
 * SNAPSHOT (the new total paid out), not a delta: a naive replay
 * that adds kind-6 amounts double-counts the payouts it corrects
 * to. Also proves kind 10 (authority transferred) and kind 11
 * (position closed, rent returned) are ignored in every sum — the
 * rent was paid by the buyer outside the pools, so counting it
 * would break the identity.
 *
 * The market + entries are fabricated (same shape as a real swept
 * market: 1 SOL bought, resolved NO with no NO shares, 0.99 SOL
 * swept, then synced). This does NOT replace a live check.
 */
import * as anchor from "@coral-xyz/anchor";
import { PublicKey } from "@solana/web3.js";
import { verifyAuditLog, type AuditEntry, type MarketAccount } from "./src/lib/solana";
import { SHARE_PRICE_LAMPORTS, SOL_USD_FEED } from "./src/lib/constants";

let failures = 0;
function check(name: string, cond: boolean, got?: string) {
  if (cond) {
    console.log(`PASS  ${name}`);
  } else {
    failures++;
    console.log(`FAIL  ${name}${got !== undefined ? ` — got: ${got}` : ""}`);
  }
}

const bn = (n: number) => new anchor.BN(n);
const actor = new PublicKey("11111111111111111111111111111111");
// Price defaults match what the program writes: a Buy carries the
// share price, a Resolve carries the Pyth price it settled on
// (here $69.00, below the $70 threshold, so NO wins), every other
// kind carries 0. The structural checks in verifyAuditLog (A3-L4)
// enforce exactly this.
function entry(seq: number, kind: number, amount: number, side = 0, price?: number): AuditEntry {
  const p = price !== undefined ? price : kind === 1 ? SHARE_PRICE_LAMPORTS : kind === 2 ? 6_900_000_000 : 0;
  return {
    seq: bn(seq),
    kind,
    actor,
    amount: bn(amount),
    side,
    price: bn(p),
    timestamp: bn(1_800_000_000),
  };
}

// A swept market, post-sync: 1 SOL bought (YES, fee 1%), resolved
// NO with zero NO shares, 0.99 SOL swept to the creator, then the
// payout total synced to the log. On-chain: pools 0, fees held
// 0.01 SOL, total_paid_out 0.99 SOL.
const market: MarketAccount = {
  publicKey: new PublicKey("11111111111111111111111111111111"),
  authority: actor,
  marketId: bn(1),
  question: "Replay test market",
  endTimestamp: bn(1_800_001_000),
  pythFeed: SOL_USD_FEED,
  thresholdPrice: bn(7_000_000_000),
  status: { resolvedNo: {} } as Record<"open" | "resolvedYes" | "resolvedNo", object>,
  feeBps: 100,
  totalYesShares: bn(99),
  totalNoShares: bn(0),
  yesPool: bn(0),
  noPool: bn(0),
  feesCollected: bn(10_000_000),
  totalPaidOut: bn(990_000_000),
  claimedWinningShares: bn(0),
};

const baseEntries: AuditEntry[] = [
  entry(0, 0, 0), // Create
  entry(1, 1, 1_000_000_000, 1), // Buy 1 SOL YES
  entry(2, 2, 0, 2), // Resolve NO
  entry(3, 5, 990_000_000, 2), // SweepNoWinner 0.99 SOL
  entry(4, 6, 990_000_000, 0), // SyncPaidOut: NEW TOTAL 0.99 SOL
];

// --- L10: kind 6 is a snapshot, not a delta ---
const v = verifyAuditLog(market, baseEntries);
check("L10 kind-6 snapshot replays OK", v.ok === true, v.detail);
check("A3-L4 genuine log passes the structural checks", v.structuralOk === true, v.structuralDetail ?? "null");
check("L10 paidOut is 0.99 SOL, not 1.98 SOL", v.paidOut === 990_000_000, String(v.paidOut));
// The trap, stated plainly: a naive replay that adds kind 6 would
// count 990M (sweep) + 990M (sync) = 1.98B of payouts against a
// 1 SOL market — and the identity would fail.
const naivePaidOut = baseEntries
  .filter((e) => e.kind === 3 || e.kind === 5 || e.kind === 6 || e.kind === 7 || e.kind === 8)
  .reduce((sum, e) => sum + e.amount.toNumber(), 0);
check("L10 naive replay WOULD double-count kind 6", naivePaidOut === 1_980_000_000, String(naivePaidOut));

// --- L10: kinds 10 and 11 are ignored in every sum ---
const withNewKinds: AuditEntry[] = [
  ...baseEntries,
  entry(5, 10, 0, 0), // AuthorityTransferred (amount 0)
  entry(6, 11, 1_500_000, 0), // PositionClosed (rent returned)
];
const v2 = verifyAuditLog(market, withNewKinds);
check("L10 kind 10/11 entries still replay OK", v2.ok === true, v2.detail);
check("A3-L4 log with kind 10/11 still passes the structural checks", v2.structuralOk === true, v2.structuralDetail ?? "null");
check("L10 kind-11 rent is not counted as a payout", v2.paidOut === 990_000_000, String(v2.paidOut));
check("L10 kind-11 rent is not counted as dust", v2.dust === 0, String(v2.dust));
check("L10 kind-11 rent is not counted as fees withdrawn", v2.feesWithdrawn === 0, String(v2.feesWithdrawn));

// --- Percolator lesson 1: conservation (account lamports == rent + pools + fees) ---
// The fixture market holds pools 0 + fees 0.01 SOL; devnet rent for a
// 288-byte Market account is 2,113,280 lamports (audit #1, I1 —
// ~27% below LiteSVM's number, which is why the rent is always read
// from the live sysvar, never hardcoded in the app or scripts).
const RENT = 2_113_280;
const v3 = verifyAuditLog(market, baseEntries, {
  accountLamports: RENT + 10_000_000,
  rentLamports: RENT,
});
check("Conservation holds on a reconciled market", v3.ok === true, v3.detail);
check("Conservation reports ok (not null) when balance supplied", v3.conservationOk === true, String(v3.conservationOk));
check("Conservation detail states the identity", (v3.conservationDetail ?? "").includes("Conservation holds"), v3.conservationDetail ?? "null");

// One lamport short: the market cannot cover what its books say it
// owes — insolvent, must fail.
const v4 = verifyAuditLog(market, baseEntries, {
  accountLamports: RENT + 10_000_000 - 1,
  rentLamports: RENT,
});
check("Conservation fails when 1 lamport short", v4.ok === false && v4.conservationOk === false, v4.detail);
check("Shortfall detail says LESS", (v4.conservationDetail ?? "").includes("LESS"), v4.conservationDetail ?? "null");

// Surplus: lamports the books cannot explain (e.g. a donation to
// the PDA) — also a failure, with the delta named, not a silent pass.
const v5 = verifyAuditLog(market, baseEntries, {
  accountLamports: RENT + 10_000_000 + 5_000_000,
  rentLamports: RENT,
});
check("Conservation fails on unexplained surplus", v5.ok === false && v5.conservationOk === false, v5.detail);
check("Surplus detail says MORE", (v5.conservationDetail ?? "").includes("MORE"), v5.conservationDetail ?? "null");

// No balance supplied: conservation is null and the replay behaves
// exactly as before (backwards compatible for callers without RPC).
const v6 = verifyAuditLog(market, baseEntries);
check("No balance supplied: conservation null, replay still OK", v6.ok === true && v6.conservationOk === null, v6.detail);

console.log(failures === 0 ? "\nALL CHECKS PASSED." : `\n${failures} CHECK(S) FAILED.`);
process.exit(failures === 0 ? 0 : 1);
