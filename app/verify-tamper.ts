/**
 * Tamper run for the A3-L4 structural verifier + A3-L5 badge state —
 * run with:
 *   npx tsx verify-tamper.ts
 * from audit-market/app (uses the app's node_modules).
 *
 * Replays the 16 tamper cases from self-audit #3 (slice 4) against
 * the real `verifyAuditLog` / `fetchPagedAuditLog`, plus the actor
 * cases (A1–A9) from the ChatGPT review's P2 finding — every entry's
 * actor must be the wallet the program would have recorded. Before
 * the fix, T6/T7/T8/T9/T10/T14/T15 PASSED (bad — the aggregate-only
 * verifier was blind to them); T1/T2/T3/T4a/T4b/T5/T11/T13 FAILED
 * (good). After the fix every tamper case must FAIL (or, for T12,
 * surface as a pending badge, never full green), and the three
 * genuine fixtures must still PASS. Two actor tampers are DOCUMENTED
 * LIMITS that still pass (A1b, A8, A9) — the log alone cannot check
 * them; see the case comments.
 *
 * Fixtures are fabricated (same shapes as verify-replay.ts, plus a
 * 3-claimant dust market for T4a/T4b/T5 and a refunded market for
 * A4/A5). This does NOT replace a live check —
 * check-all-markets.ts runs the same verifier against all 31 live
 * markets.
 */
import * as anchor from "@coral-xyz/anchor";
import { PublicKey } from "@solana/web3.js";
import {
  fetchPagedAuditLog,
  refundBreakdownFor,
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
/** Distinct buyers/claimants for fixtures B/C — a shared actor for
 * all entries would let a strict one-claim-per-actor rule break the
 * genuine fixture, which is exactly the bug the actor check must
 * not introduce. */
const actorA = anchor.web3.Keypair.generate().publicKey;
const actorB = anchor.web3.Keypair.generate().publicKey;
const actorC = anchor.web3.Keypair.generate().publicKey;
const actorD = anchor.web3.Keypair.generate().publicKey;
/** A wallet that holds no position in any fixture. */
const stranger = anchor.web3.Keypair.generate().publicKey;
/** entry() with an explicit actor. */
function entryAs(who: PublicKey, seq: number, kind: number, amount: number, side = 0, price?: number): AuditEntry {
  const p =
    price !== undefined ? price : kind === 1 ? SHARE_PRICE_LAMPORTS : kind === 2 ? 6_900_000_000 : 0;
  return { seq: bn(seq), kind, actor: who, amount: bn(amount), side, price: bn(p), timestamp: bn(1_800_000_000) };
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
  entryAs(actorA, 1, 1, 10_000_000, 1),
  entryAs(actorB, 2, 1, 10_000_000, 1),
  entryAs(actorC, 3, 1, 10_000_000, 1),
  entryAs(actorD, 4, 1, 40_000_000, 2),
  entry(5, 2, 0, 1, 7_200_000_000),
  entryAs(actorA, 6, 3, 23_333_333, 1),
  entryAs(actorB, 7, 3, 23_333_333, 1),
  entryAs(actorC, 8, 3, 23_333_333, 1),
  entryAs(actorC, 9, 9, 1, 1),
];
const ownersB = new Set([actorA, actorB, actorC, actorD].map((k) => k.toBase58()));

// --- Fixture C: refunded market (fee 1%) ---
// A buys 1 SOL YES (99 shares), B buys 2 SOL NO (198 shares); the
// market never resolves, so each refunds their net (0.99 / 1.98
// SOL). The refunds zero the share totals and pools; the 0.03 SOL
// of fees stays with the creator.
const marketC: MarketAccount = {
  publicKey: marketKey,
  authority: actor,
  marketId: bn(3),
  question: "Tamper test market C",
  endTimestamp: bn(1_800_001_000),
  pythFeed: SOL_USD_FEED,
  thresholdPrice: bn(7_000_000_000),
  status: { open: {} } as Record<"open" | "resolvedYes" | "resolvedNo", object>,
  feeBps: 100,
  totalYesShares: bn(0),
  totalNoShares: bn(0),
  yesPool: bn(0),
  noPool: bn(0),
  feesCollected: bn(30_000_000),
  totalPaidOut: bn(2_970_000_000),
  claimedWinningShares: bn(0),
};
const entriesC: AuditEntry[] = [
  entry(0, 0, 0),
  entryAs(actorA, 1, 1, 1_000_000_000, 1),
  entryAs(actorB, 2, 1, 2_000_000_000, 2),
  entryAs(actorA, 3, 7, 990_000_000, 0),
  entryAs(actorB, 4, 7, 1_980_000_000, 0),
];
const ownersC = new Set([actorA, actorB].map((k) => k.toBase58()));

const RENT = 2_113_280;

async function main() {
  // --- Positive controls: genuine logs still pass ---
  const vA = verifyAuditLog(marketA, entriesA, {
    accountLamports: RENT + 10_000_000,
    rentLamports: RENT,
    effectiveAuthority: actor,
    positionOwners: new Set([actor.toBase58()]),
  });
  check("CTRL genuine swept log (A) replays OK", vA.ok === true && vA.structuralOk === true, vA.detail);
  const vB = verifyAuditLog(marketB, entriesB, {
    accountLamports: RENT + 1,
    rentLamports: RENT,
    effectiveAuthority: actor,
    positionOwners: ownersB,
  });
  check("CTRL genuine dust log (B) replays OK", vB.ok === true && vB.structuralOk === true, vB.detail);
  const vC = verifyAuditLog(marketC, entriesC, {
    accountLamports: RENT + 30_000_000,
    rentLamports: RENT,
    effectiveAuthority: actor,
    positionOwners: ownersC,
  });
  check("CTRL genuine refund log (C) replays OK", vC.ok === true && vC.structuralOk === true, vC.detail);
  // --- Fixture D: a position closed after claiming (fixture B +
  // actorA closes at seq 10). The closed account is gone, so the
  // position set the UI fetches no longer contains actorA — the
  // log must STILL pass (actorA "ever held a position" via the
  // kind-11 entry). This is the case a naive current-positions-only
  // check would false-fail.
  const ownersD = new Set([...ownersB].filter((k) => k !== actorA.toBase58()));
  const entriesD = [...entriesB, entryAs(actorA, 10, 11, RENT, 0)];
  const vD = verifyAuditLog(marketB, entriesD, {
    accountLamports: RENT + 1,
    rentLamports: RENT,
    effectiveAuthority: actor,
    positionOwners: ownersD,
  });
  check("CTRL closed position (D) still replays OK", vD.ok === true && vD.structuralOk === true, vD.detail);
  // --- Fixture E: authority rotated mid-log (fixture A + a
  // kind-10 at seq 3). The fees are collected AFTER the rotation
  // by the NEW authority — the timeline check must accept that,
  // and must reject a collection by the OLD authority after the
  // rotation. This is the live case: the two rotated markets
  // (BG8XTucS…, BkCkWhoa…) collected fees under their original
  // authority before rotating to 33Xu….
  const newAuth = anchor.web3.Keypair.generate().publicKey;
  const marketE: MarketAccount = { ...marketA, feesCollected: bn(0) };
  const entriesE: AuditEntry[] = [
    entry(0, 0, 0),
    entry(1, 1, 1_000_000_000, 1),
    entry(2, 2, 0, 2),
    entryAs(newAuth, 3, 10, 0, 0),
    entryAs(newAuth, 4, 4, 10_000_000, 0),
    entryAs(newAuth, 5, 5, 990_000_000, 2),
    entryAs(newAuth, 6, 6, 990_000_000, 0),
  ];
  const vE = verifyAuditLog(marketE, entriesE, {
    accountLamports: RENT,
    rentLamports: RENT,
    effectiveAuthority: newAuth,
    positionOwners: new Set([actor.toBase58()]),
  });
  check("CTRL rotated authority (E) replays OK", vE.ok === true && vE.structuralOk === true, vE.detail);

  // --- refundBreakdownFor: gross/fee/net replayed from the log ---
  const bdA = refundBreakdownFor(entriesC, actorA, 100);
  check(
    "refundBreakdownFor A: 1 SOL gross / 0.01 fee / 0.99 net / 99 shares",
    bdA !== null && bdA.grossLamports === 1_000_000_000 && bdA.feeLamports === 10_000_000 && bdA.netLamports === 990_000_000 && bdA.shares === 99,
    JSON.stringify(bdA)
  );
  const bdB = refundBreakdownFor(entriesC, actorB, 100);
  check(
    "refundBreakdownFor B: 2 SOL gross / 0.02 fee / 1.98 net / 198 shares",
    bdB !== null && bdB.grossLamports === 2_000_000_000 && bdB.feeLamports === 20_000_000 && bdB.netLamports === 1_980_000_000 && bdB.shares === 198,
    JSON.stringify(bdB)
  );
  check(
    "refundBreakdownFor stranger: null (no buys in the log)",
    refundBreakdownFor(entriesC, stranger, 100) === null
  );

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

  // --- Actor validation (ChatGPT review, P2): each entry's actor
  // must be the wallet the program would have recorded. ---
  // A1: a Buy relabelled to a stranger — caught only with the
  // position set. A Buy creates the position, so the log alone
  // cannot tell a stranger's Buy from a genuine one; that is why
  // the UI fetches the set from the chain (fetchPositionOwners).
  const a1 = entriesA.map((e) => (e.kind === 1 ? { ...e, actor: stranger } : e));
  const vA1 = verifyAuditLog(marketA, a1, {
    effectiveAuthority: actor,
    positionOwners: new Set([actor.toBase58()]),
  });
  check(
    "A1 Buy relabelled to a stranger fails (with position set)",
    vA1.ok === false && vA1.structuralOk === false,
    vA1.structuralDetail ?? "null"
  );
  const vA1b = verifyAuditLog(marketA, a1);
  check(
    "A1b Buy relabelled passes WITHOUT the position set (known limit — documented, not a bug)",
    vA1b.ok === true,
    vA1b.detail
  );
  // A2: a Claim by a wallet that never bought (log-internal
  // fallback, no position set supplied).
  const a2 = entriesB.map((e) => (e.seq.toNumber() === 7 ? { ...e, actor: stranger } : e));
  const vA2 = verifyAuditLog(marketB, a2);
  check(
    "A2 Claim by a non-buyer fails",
    vA2.ok === false && vA2.structuralOk === false,
    vA2.structuralDetail ?? "null"
  );
  // A3: the same wallet claims twice — amounts untouched, so the
  // aggregates still pass; only the actor check catches it.
  const a3 = entriesB.map((e) => (e.seq.toNumber() === 7 ? { ...e, actor: actorA } : e));
  const vA3 = verifyAuditLog(marketB, a3);
  check(
    "A3 duplicate claim by one wallet fails",
    vA3.ok === false && vA3.structuralOk === false,
    vA3.structuralDetail ?? "null"
  );
  // A4: a Refund by a wallet that never bought.
  const a4 = entriesC.map((e) => (e.seq.toNumber() === 4 ? { ...e, actor: stranger } : e));
  const vA4 = verifyAuditLog(marketC, a4, { effectiveAuthority: actor, positionOwners: ownersC });
  check(
    "A4 Refund by a non-buyer fails",
    vA4.ok === false && vA4.structuralOk === false,
    vA4.structuralDetail ?? "null"
  );
  // A5: a Refund amount that does not match the actor's bought shares.
  const a5 = entriesC.map((e) => (e.seq.toNumber() === 3 ? { ...e, amount: bn(980_000_000) } : e));
  const vA5 = verifyAuditLog(marketC, a5, { effectiveAuthority: actor, positionOwners: ownersC });
  check(
    "A5 Refund amount != actor's shares fails",
    vA5.ok === false && vA5.structuralOk === false,
    vA5.structuralDetail ?? "null"
  );
  // A6: CollectFees by a non-authority. Market with the fees
  // collected: feesCollected 0, account holds rent only.
  const entriesA6 = [...entriesA, entryAs(stranger, 5, 4, 10_000_000, 0)];
  const marketA6: MarketAccount = { ...marketA, feesCollected: bn(0) };
  const vA6 = verifyAuditLog(marketA6, entriesA6, {
    accountLamports: RENT,
    rentLamports: RENT,
    effectiveAuthority: actor,
  });
  check(
    "A6 CollectFees by a non-authority fails",
    vA6.ok === false && vA6.structuralOk === false,
    vA6.structuralDetail ?? "null"
  );
  // A6b: the same log, collected by the authority — genuine, must pass.
  const entriesA6b = [...entriesA, entryAs(actor, 5, 4, 10_000_000, 0)];
  const vA6b = verifyAuditLog(marketA6, entriesA6b, {
    accountLamports: RENT,
    rentLamports: RENT,
    effectiveAuthority: actor,
    positionOwners: new Set([actor.toBase58()]),
  });
  check("A6b CollectFees by the authority replays OK", vA6b.ok === true && vA6b.structuralOk === true, vA6b.detail);
  // A7: Create by a non-authority.
  const a7 = entriesA.map((e) => (e.seq.toNumber() === 0 ? { ...e, actor: stranger } : e));
  const vA7 = verifyAuditLog(marketA, a7, { effectiveAuthority: actor });
  check(
    "A7 Create by a non-authority fails",
    vA7.ok === false && vA7.structuralOk === false,
    vA7.structuralDetail ?? "null"
  );
  // A8: Resolve relabelled — DOCUMENTED LIMIT. The actor is the
  // transaction signer, which the program does not store in the log
  // entry; checking it would need one RPC fetch per Resolve entry.
  const a8 = entriesA.map((e) => (e.kind === 2 ? { ...e, actor: stranger } : e));
  const vA8 = verifyAuditLog(marketA, a8);
  check(
    "A8 Resolve relabelled passes (known limit — signer not stored in the log)",
    vA8.ok === true,
    vA8.detail
  );
  // A9: AuthorityTransferred relabelled — DOCUMENTED LIMIT. The
  // actor is the NEW authority at transfer time; no current-state
  // value can confirm a historical transfer.
  const a9 = [...entriesA, entryAs(stranger, 5, 10, 0, 0)];
  const vA9 = verifyAuditLog(marketA, a9);
  check(
    "A9 AuthorityTransferred relabelled passes (known limit — historical authority uncheckable)",
    vA9.ok === true,
    vA9.detail
  );
  // A10: Buy + its Claim + a kind-11 all relabelled to the same
  // stranger — DOCUMENTED LIMIT. The triple is self-consistent
  // (the stranger "bought", "claimed" and "closed"), so it is
  // indistinguishable from a genuine log where the stranger was the
  // buyer all along; only the Buy transaction's signer (or the
  // position account, now closed) could tell. Note a lone
  // relabelled Buy IS caught (A1), and relabelling the Buy without
  // its Claim is caught by the fallback (actorA's claim would lose
  // its supporting buy).
  const a10 = [
    ...entriesB.map((e) =>
      e.seq.toNumber() === 1 || e.seq.toNumber() === 6 ? { ...e, actor: stranger } : e
    ),
    entryAs(stranger, 10, 11, RENT, 0),
  ];
  const vA10 = verifyAuditLog(marketB, a10, {
    accountLamports: RENT + 1,
    rentLamports: RENT,
    effectiveAuthority: actor,
    positionOwners: ownersB,
  });
  check(
    "A10 Buy+Claim+close relabelled together passes (known limit — self-consistent triple)",
    vA10.ok === true,
    vA10.detail
  );
  // E1: after a rotation, the OLD authority collects fees —
  // DOCUMENTED LIMIT. The set check accepts any key that ever held
  // the role, because the Nov 27 upgrade changed what kind-10 logs
  // (see solana.ts): a former authority's post-rotation action is
  // indistinguishable from a pre-rotation one without the upgrade
  // instant baked into the verifier — which would break silently
  // on the next upgrade. The real threat (a stranger's entry) is
  // still caught (F1).
  const e1 = entriesE.map((e) => (e.seq.toNumber() === 4 ? { ...e, actor } : e));
  const vE1 = verifyAuditLog(marketE, e1, {
    accountLamports: RENT,
    rentLamports: RENT,
    effectiveAuthority: newAuth,
  });
  check(
    "E1 CollectFees by the old authority after rotation passes (known limit — former authorities are in the set)",
    vE1.ok === true,
    vE1.detail
  );
  // E2: a market whose log shows NO rotation, but the record names
  // another key — the no-rotation cross-check must reject it (the
  // record is only written by accept_authority, which always logs
  // a kind-10, so the log is missing entries).
  const vE2 = verifyAuditLog(marketA, entriesA, {
    accountLamports: RENT + 10_000_000,
    rentLamports: RENT,
    effectiveAuthority: newAuth,
    positionOwners: new Set([actor.toBase58()]),
  });
  check(
    "E2 record naming another key with no rotation in the log fails",
    vE2.ok === false && vE2.structuralOk === false,
    vE2.structuralDetail ?? "null"
  );
  // E3: the rotation entry itself is missing from the log (seqs
  // closed up) — with no kind-10 left, the record (newAuth) must
  // equal Market.authority, so the no-rotation cross-check fails.
  const e3 = entriesE.filter((e) => e.kind !== 10).map((e, i) => ({ ...e, seq: bn(i) }));
  const vE3 = verifyAuditLog(marketE, e3, {
    accountLamports: RENT,
    rentLamports: RENT,
    effectiveAuthority: newAuth,
  });
  check(
    "E3 log missing its rotation entry fails",
    vE3.ok === false && vE3.structuralOk === false,
    vE3.structuralDetail ?? "null"
  );
  // --- Fixture F: pre-upgrade rotation (BG8XTucS… shape) ---
  // Kind-10 entries written before the Nov 27 upgrade log the
  // OUTGOING authority: seq 4 rotates actor -> newAuth (logged as
  // the old key), seq 6 rotates newAuth -> actor (logged as
  // newAuth), and the record ends at actor (= Market.authority).
  // The kind-4 by newAuth at seq 5 must PASS: newAuth held the
  // role between the two rotations.
  const marketF: MarketAccount = { ...marketA, feesCollected: bn(0) };
  const entriesF: AuditEntry[] = [
    entry(0, 0, 0),
    entry(1, 1, 1_000_000_000, 1),
    entry(2, 2, 0, 2),
    entry(3, 5, 990_000_000, 2),
    entry(4, 10, 0, 0),
    entryAs(newAuth, 5, 4, 10_000_000, 0),
    entryAs(newAuth, 6, 10, 0, 0),
  ];
  const vF = verifyAuditLog(marketF, entriesF, {
    accountLamports: RENT,
    rentLamports: RENT,
    effectiveAuthority: actor,
    positionOwners: new Set([actor.toBase58()]),
  });
  check("CTRL pre-upgrade rotation (F) replays OK", vF.ok === true && vF.structuralOk === true, vF.detail);
  // F1: a CollectFees by a wallet that never held the role — the
  // set check must reject it.
  const f1 = entriesF.map((e) => (e.seq.toNumber() === 5 ? { ...e, actor: stranger } : e));
  const vF1 = verifyAuditLog(marketF, f1, {
    accountLamports: RENT,
    rentLamports: RENT,
    effectiveAuthority: actor,
    positionOwners: new Set([actor.toBase58()]),
  });
  check(
    "F1 CollectFees by a stranger fails",
    vF1.ok === false && vF1.structuralOk === false,
    vF1.structuralDetail ?? "null"
  );
  // --- Fixture G: rotation to a FRESH key (tests the skip) ---
  // The incoming key newAuth appears ONLY in the record and in the
  // post-rotation entries — never as a kind-10 actor (old
  // semantics) and never as Market.authority. With the record
  // supplied the set is complete and the log passes; WITHOUT it the
  // set is incomplete, so the authority-actor checks are skipped
  // and the log still passes (it must not false-fail on a read the
  // caller could not make).
  const marketG: MarketAccount = { ...marketA, feesCollected: bn(0) };
  const entriesG: AuditEntry[] = [
    entry(0, 0, 0),
    entry(1, 1, 1_000_000_000, 1),
    entry(2, 2, 0, 2),
    entry(3, 10, 0, 0),
    entryAs(newAuth, 4, 4, 10_000_000, 0),
    entryAs(newAuth, 5, 5, 990_000_000, 2),
    entryAs(newAuth, 6, 6, 990_000_000, 0),
  ];
  const vG = verifyAuditLog(marketG, entriesG, {
    accountLamports: RENT,
    rentLamports: RENT,
    effectiveAuthority: newAuth,
    positionOwners: new Set([actor.toBase58()]),
  });
  check("CTRL rotation to a fresh key (G) replays OK with the record", vG.ok === true && vG.structuralOk === true, vG.detail);
  const vG2 = verifyAuditLog(marketG, entriesG, {
    accountLamports: RENT,
    rentLamports: RENT,
    positionOwners: new Set([actor.toBase58()]),
  });
  check(
    "CTRL rotation to a fresh key (G) replays OK without the record (checks skipped)",
    vG2.ok === true && vG2.structuralOk === true,
    vG2.detail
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
