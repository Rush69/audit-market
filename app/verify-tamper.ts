/**
 * Tamper run for the A3-L4 structural verifier + A3-L5 badge state —
 * run with:
 *   npx tsx verify-tamper.ts
 * from audit-market/app (uses the app's node_modules).
 *
 * Replays the 16 tamper cases from self-audit #3 (slice 4) against
 * the real `verifyAuditLog` / `fetchPagedAuditLog`. Before the fix,
 * T6/T7/T8/T9/T10/T14/T15 PASSED (bad — the aggregate-only verifier
 * was blind to them); T1/T2/T3/T4a/T4b/T5/T11/T13 FAILED (good).
 * After the fix every tamper case must FAIL (or, for T12, surface
 * as a pending badge, never full green), and the two genuine
 * fixtures must still PASS.
 *
 * Fixtures are fabricated (same shapes as verify-replay.ts, plus a
 * 3-claimant dust market for T4a/T4b/T5). This does NOT replace a
 * live check — check-all-markets.ts runs the same verifier against
 * all 28 live markets.
 */
import * as anchor from "@coral-xyz/anchor";
import { PublicKey } from "@solana/web3.js";
import {
  fetchPagedAuditLog,
  verifyAuditLog,
  verifyBadgeState,
  type AuditEntry,
  type MarketAccount,
} from "./src/lib/solana";
import { SHARE_PRICE_LAMPORTS, SOL_USD_FEED } from "./src/lib/constants";

let failures = 0;
let passes = 0;
function check(name: string, cond: boolean, got?: string) {
  if (cond) {
    passes++;
    console.log(`PASS  ${name}`);
  } else {
    failures++;
    console.log(`FAIL  ${name}${got !== undefined ? ` — got: ${got}` : ""}`);
  }
}

const bn = (n: number) => new anchor.BN(n);
const actor = new PublicKey("11111111111111111111111111111111");
const marketKey = anchor.web3.Keypair.generate().publicKey;
const otherMarketKey = anchor.web3.Keypair.generate().publicKey;
function entry(seq: number, kind: number, amount: number, side = 0, price?: number): AuditEntry {
  const p =
    price !== undefined ? price : kind === 1 ? SHARE_PRICE_LAMPORTS : kind === 2 ? 6_900_000_000 : 0;
  return { seq: bn(seq), kind, actor, amount: bn(amount), side, price: bn(p), timestamp: bn(1_800_000_000) };
}
/** Same entries with sequence numbers reassigned 0..n-1 (keeps seqOk
 * while removing/reordering content, so the failure — if any — is
 * the content check, not the sequence check). */
function reseq(entries: AuditEntry[]): AuditEntry[] {
  return entries.map((e, i) => ({ ...e, seq: bn(i) }));
}

// --- Fixture A: swept market, post-sync (as in verify-replay.ts) ---
// 1 SOL bought YES (fee 1% -> 99 shares), resolved NO with zero NO
// shares, 0.99 SOL swept, payout total synced to the log.
const marketA: MarketAccount = {
  publicKey: marketKey,
  authority: actor,
  marketId: bn(1),
  question: "Tamper test market A",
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
const entriesA: AuditEntry[] = [
  entry(0, 0, 0),
  entry(1, 1, 1_000_000_000, 1),
  entry(2, 2, 0, 2),
  entry(3, 5, 990_000_000, 2),
  entry(4, 6, 990_000_000, 0),
];

// --- Fixture B: 3-claimant dust market (fee 0) ---
// YES 0.01 SOL x3 (A/B/C, 1 share each) + NO 0.04 SOL (4 shares);
// resolved YES; each YES claimant gets floor(70M/3) = 23,333,333;
// dust = 70,000,000 - 69,999,999 = 1 lamport, logged as kind 9.
const marketB: MarketAccount = {
  publicKey: marketKey,
  authority: actor,
  marketId: bn(2),
  question: "Tamper test market B",
  endTimestamp: bn(1_800_001_000),
  pythFeed: SOL_USD_FEED,
  thresholdPrice: bn(7_000_000_000),
  status: { resolvedYes: {} } as Record<"open" | "resolvedYes" | "resolvedNo", object>,
  feeBps: 0,
  totalYesShares: bn(3),
  totalNoShares: bn(4),
  yesPool: bn(0),
  noPool: bn(0),
  feesCollected: bn(1),
  totalPaidOut: bn(69_999_999),
  claimedWinningShares: bn(3),
};
const entriesB: AuditEntry[] = [
  entry(0, 0, 0),
  entry(1, 1, 10_000_000, 1),
  entry(2, 1, 10_000_000, 1),
  entry(3, 1, 10_000_000, 1),
  entry(4, 1, 40_000_000, 2),
  entry(5, 2, 0, 1, 7_200_000_000),
  entry(6, 3, 23_333_333, 1),
  entry(7, 3, 23_333_333, 1),
  entry(8, 3, 23_333_333, 1),
  entry(9, 9, 1, 1),
];

const RENT = 2_113_280;

async function main() {
  // --- Positive controls: genuine logs still pass ---
  const vA = verifyAuditLog(marketA, entriesA, {
    accountLamports: RENT + 10_000_000,
    rentLamports: RENT,
  });
  check("CTRL genuine swept log (A) replays OK", vA.ok === true && vA.structuralOk === true, vA.detail);
  const vB = verifyAuditLog(marketB, entriesB, {
    accountLamports: RENT + 1,
    rentLamports: RENT,
  });
  check("CTRL genuine dust log (B) replays OK", vB.ok === true && vB.structuralOk === true, vB.detail);

  // --- T1: sequence gap (was FAIL, must stay FAIL) ---
  const t1 = entriesA.map((e, i) => (i === 3 ? { ...e, seq: bn(4) } : i === 4 ? { ...e, seq: bn(5) } : e));
  check("T1 seq gap fails", verifyAuditLog(marketA, t1).ok === false);
  // --- T2: duplicate sequence (was FAIL, must stay FAIL) ---
  const t2 = entriesA.map((e, i) => (i === 4 ? { ...e, seq: bn(3) } : e));
  check("T2 duplicate seq fails", verifyAuditLog(marketA, t2).ok === false);
  // --- T3: pools mismatch (was FAIL, must stay FAIL) ---
  const marketT3: MarketAccount = { ...marketA, yesPool: bn(1_000_000_000) };
  check("T3 pools mismatch fails", verifyAuditLog(marketT3, entriesA).ok === false);
  // --- T4a: a claim entry removed, seqs closed up (was FAIL, must stay FAIL) ---
  const t4a = reseq(entriesB.filter((e) => e.seq.toNumber() !== 6));
  check("T4a missing claim fails", verifyAuditLog(marketB, t4a).ok === false);
  // --- T4b: dust entry removed, seqs closed up (was FAIL, must stay FAIL) ---
  const t4b = reseq(entriesB.filter((e) => e.kind !== 9));
  check("T4b missing dust fails", verifyAuditLog(marketB, t4b).ok === false);
  // --- T5: dust relabelled as a payout (was FAIL, must stay FAIL) ---
  const t5 = entriesB.map((e) => (e.kind === 9 ? { ...e, kind: 3 } : e));
  check("T5 dust-as-payout fails", verifyAuditLog(marketB, t5).ok === false);
  // --- T6: kind-6 snapshot amount corrupted to 1 lamport (was PASS — bad, must now FAIL) ---
  const t6 = entriesA.map((e) => (e.kind === 6 ? { ...e, amount: bn(1) } : e));
  const v6 = verifyAuditLog(marketA, t6);
  check(
    "T6 kind-6 snapshot 1 lamport fails",
    v6.ok === false && v6.structuralOk === false,
    v6.structuralDetail ?? "null"
  );
  // --- T7: duplicate Resolve appended gaplessly (was PASS — bad, must now FAIL) ---
  const t7 = [...entriesA, entry(5, 2, 0, 2)];
  const v7 = verifyAuditLog(marketA, t7);
  check(
    "T7 duplicate Resolve fails",
    v7.ok === false && v7.structuralOk === false,
    v7.structuralDetail ?? "null"
  );
  // --- T8: Create relabelled as Resolve (was PASS — bad, must now FAIL) ---
  const t8 = entriesA.map((e) => (e.seq.toNumber() === 0 ? { ...e, kind: 2, side: 2, price: bn(6_900_000_000) } : e));
  const v8 = verifyAuditLog(marketA, t8);
  check(
    "T8 Create relabelled as Resolve fails",
    v8.ok === false && v8.structuralOk === false,
    v8.structuralDetail ?? "null"
  );
  // --- T9: kind-11 rent inflated to 999 SOL (was PASS — bad, must now FAIL) ---
  const t9 = [...entriesA, entry(5, 11, 999_000_000_000, 0)];
  const v9 = verifyAuditLog(marketA, t9);
  check(
    "T9 kind-11 rent 999 SOL fails",
    v9.ok === false && v9.structuralOk === false,
    v9.structuralDetail ?? "null"
  );
  // --- T10: entries transplanted onto a different market (was PASS — bad, must now FAIL) ---
  // The check lives in fetchPagedAuditLog (page.market binding), so
  // this case drives the real fetcher with a fake program whose page
  // belongs to another market.
  const fakePageOther = { market: otherMarketKey, entryCount: bn(1), entries: [entry(0, 0, 0)] };
  const fakeProgramOther = {
    account: { auditLog: { fetchNullable: async () => fakePageOther } },
  };
  let t10Threw = false;
  try {
    await fetchPagedAuditLog(fakeProgramOther as never, marketKey);
  } catch (e) {
    t10Threw = /different market/.test(e instanceof Error ? e.message : String(e));
  }
  check("T10 transplanted page is refused", t10Threw === true);
  // Positive control for the same path: a page that DOES belong to
  // the market fetches fine.
  const fakePageOwn = { market: marketKey, entryCount: bn(1), entries: [entry(0, 0, 0)] };
  const fakeProgramOwn = {
    account: { auditLog: { fetchNullable: async () => fakePageOwn } },
  };
  let t10bOk = false;
  try {
    const log = await fetchPagedAuditLog(fakeProgramOwn as never, marketKey);
    t10bOk = log !== null && log.entries.length === 1;
  } catch {
    t10bOk = false;
  }
  check("T10b own page still fetches", t10bOk === true);
  // --- T11: inflated claim amount (was FAIL, must stay FAIL) ---
  const t11 = entriesA.map((e) => (e.kind === 5 ? { ...e, amount: bn(1_000_000_000) } : e));
  check("T11 inflated claim fails", verifyAuditLog(marketA, t11).ok === false);
  // --- T12: conservation never ran (was full-green badge — bad, must now be pending, never ok) ---
  const v12 = verifyAuditLog(marketA, entriesA);
  check(
    "T12 conservation null is a pending badge, not green",
    v12.ok === true && v12.conservationOk === null && verifyBadgeState(v12) === "pending",
    `ok=${v12.ok} conservationOk=${v12.conservationOk} badge=${verifyBadgeState(v12)}`
  );
  check(
    "T12b conservation holding is a green badge",
    verifyBadgeState(verifyAuditLog(marketA, entriesA, { accountLamports: RENT + 10_000_000, rentLamports: RENT })) === "ok"
  );
  check(
    "T12c conservation failing is a bad badge",
    verifyBadgeState(verifyAuditLog(marketA, entriesA, { accountLamports: RENT + 10_000_000 - 1, rentLamports: RENT })) === "bad"
  );
  // --- T13: conservation 1-lamport shortfall (was FAIL, must stay FAIL) ---
  const v13 = verifyAuditLog(marketA, entriesA, {
    accountLamports: RENT + 10_000_000 - 1,
    rentLamports: RENT,
  });
  check("T13 conservation 1-lamport shortfall fails", v13.ok === false && v13.conservationOk === false, v13.detail);
  // --- T14: kind-10 with nonzero amount (was PASS — bad, must now FAIL) ---
  const t14 = [...entriesA, entry(5, 10, 5_000_000, 0)];
  const v14 = verifyAuditLog(marketA, t14);
  check(
    "T14 kind-10 nonzero amount fails",
    v14.ok === false && v14.structuralOk === false,
    v14.structuralDetail ?? "null"
  );
  // --- T15: Buy side flipped YES->NO (was PASS — bad, must now FAIL) ---
  const t15 = entriesA.map((e) => (e.kind === 1 ? { ...e, side: 2 } : e));
  const v15 = verifyAuditLog(marketA, t15);
  check(
    "T15 Buy side flipped YES->NO fails",
    v15.ok === false && v15.structuralOk === false,
    v15.structuralDetail ?? "null"
  );

  // --- Extra structural checks beyond the audit's 16 ---
  const x1 = entriesA.map((e) => (e.kind === 1 ? { ...e, price: bn(20_000_000) } : e));
  check("X1 Buy price tampered (not the share price) fails", verifyAuditLog(marketA, x1).ok === false);
  const x2 = [...entriesA, entry(5, 99, 0, 0)];
  check("X2 unknown kind 99 fails", verifyAuditLog(marketA, x2).ok === false);

  console.log(`\n${passes} passed, ${failures} failed.`);
  console.log(failures === 0 ? "ALL CHECKS PASSED." : `${failures} CHECK(S) FAILED.`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
