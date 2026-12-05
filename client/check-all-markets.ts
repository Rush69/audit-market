/**
 * Post-upgrade check: every live market's audit log must still
 * reconcile after the paged-log upgrade. For each market it replays
 * ALL pages of the log (page 0 = the legacy ["audit_log", market]
 * account) and checks the exact accounting identity the program
 * guarantees:
 *
 *   gross buys = YES pool + NO pool + fees still held
 *              + payouts already made + fees already withdrawn
 *   log-derived payouts == on-chain total_paid_out
 *   log-derived fees == fees held + fees withdrawn
 *   fee reconciliation (YeNo lesson): recomputed fees + dust == fees held
 *     + fees withdrawn, feeBps <= 1000 — printed as fee=OK per market.
 *     The shown leg (previewBuy) is pinned offline by
 *     app/scripts/verify-fee.ts, so charged == shown == documented.
 *   sequence numbers gapless 0..n-1 across pages
 *   CONSERVATION (Percolator lesson 1): account lamports >=
 *     rent + YES pool + NO pool + fees held. A surplus passes:
 *     older markets were funded under a higher rent regime
 *     (devnet 1 Dec 2026: +1,042,080 on all 28 pre-Dec-1 markets).
 *     Rent comes from the live sysvar via each account's real data
 *     length — never a hardcoded number (devnet rent runs ~27%
 *     below LiteSVM's).
 *   ACTOR validation (ChatGPT review, P2): each entry's actor is
 *     checked against on-chain ground truth — Create vs the market
 *     creator, CollectFees/Sweep/Sync/StaleSweep vs the keys that
 *     ever held the authority (Market.authority + kind-10 actors +
 *     the current record authority; a strict timeline is WRONG —
 *     the Nov 27 upgrade changed what kind-10 logs, see
 *     verifyAuditLog), Buy/Claim/Refund/Dust vs the wallets that
 *     ever held a position (current positions + kind-11 closed
 *     positions from the log). A failed position/authority read
 *     falls back to the verifier's log-internal actor checks
 *     instead of failing the market.
 *
 * Exits non-zero if any market fails. Read-only (no keypair needed).
 *
 * A3-I11: the replay itself is imported from the app
 * (app/src/lib/solana.ts `verifyAuditLog`) instead of re-implemented
 * inline — one implementation, so a future change to the verifier
 * (structural checks, fee math) cannot silently diverge from this
 * script. The conservation leg still fails the market when the
 * account read itself is missing (unlike the app badge, this script
 * must never pass a market it could not read).
 *
 * Run: npx tsx client/check-all-markets.ts
 */
import * as anchor from "@coral-xyz/anchor";
import { Connection, PublicKey } from "@solana/web3.js";
import * as fs from "fs";
import * as path from "path";
import { fetchPagedLog } from "./paged-log";
import {
  fetchAuthorityRecord,
  fetchPositionOwners,
  verifyAuditLog,
  type MarketAccount,
} from "../app/src/lib/solana";

const RPC_URL = process.env.RPC_URL ?? "https://api.devnet.solana.com";

async function main() {
  const idl = JSON.parse(
    fs.readFileSync(path.join(__dirname, "..", "target", "idl", "audit_market.json"), "utf-8")
  );
  const connection = new Connection(RPC_URL, { commitment: "confirmed" });
  const provider = new anchor.AnchorProvider(
    connection,
    new anchor.Wallet(anchor.web3.Keypair.generate()),
    {}
  );
  const program: any = new anchor.Program(idl, provider);
  console.log("program:", program.programId.toBase58());
  console.log("IDL instructions include create_audit_log_page:",
    JSON.stringify(idl.instructions.map((i: any) => i.name)).includes("create_audit_log_page"));

  const markets: any[] = await program.account.market.all();
  // Newest first, like the app.
  markets.sort((a, b) => b.account.marketId.cmp(a.account.marketId));
  console.log(`markets: ${markets.length}\n`);

  // Conservation inputs: one batched read for every market account's
  // lamports + data length (rent comes from the live sysvar per
  // account, so no hardcoded rent figure anywhere).
  const infos = await connection.getMultipleAccountsInfo(
    markets.map((m) => m.publicKey)
  );
  const rents = await Promise.all(
    infos.map((info) =>
      info
        ? connection.getMinimumBalanceForRentExemption(info.data.length)
        : Promise.resolve(0)
    )
  );

  let failed = 0;
  for (let mi = 0; mi < markets.length; mi++) {
    const m = markets[mi];
    const info = infos[mi];
    const rent = rents[mi];
    const a = m.account;
    const key = m.publicKey.toBase58();
    let paged;
    try {
      paged = await fetchPagedLog(program, m.publicKey);
    } catch (e: any) {
      console.log(`FAIL ${key} — log fetch failed: ${e.message}`);
      failed++;
      continue;
    }
    let grossBuys = 0;
    let feesAccrued = 0;
    let dust = 0;
    let paidOut = 0;
    let feesWithdrawn = 0;
    // A3-I11: single shared verifier (see header). The market object
    // is the Anchor-decoded account reshaped to the app's
    // MarketAccount — every field the verifier reads is present.
    const marketAccount: MarketAccount = {
      publicKey: m.publicKey,
      authority: a.authority,
      marketId: a.marketId,
      question: a.question,
      endTimestamp: a.endTimestamp,
      pythFeed: a.pythFeed,
      thresholdPrice: a.thresholdPrice,
      status: a.status,
      feeBps: a.feeBps,
      totalYesShares: a.totalYesShares,
      totalNoShares: a.totalNoShares,
      yesPool: a.yesPool,
      noPool: a.noPool,
      feesCollected: a.feesCollected,
      totalPaidOut: a.totalPaidOut,
      claimedWinningShares: a.claimedWinningShares,
    };
    // Actor-validation ground truth (ChatGPT review, P2): the
    // market's current position owners and its effective authority.
    // A failed read omits that input — the verifier then runs its
    // log-internal fallback checks instead of failing the market
    // for a read it could not make.
    let positionOwners: Set<string> | undefined;
    let effectiveAuthority: PublicKey | undefined;
    try {
      positionOwners = await fetchPositionOwners(program, m.publicKey);
    } catch {
      positionOwners = undefined;
    }
    try {
      const rec = await fetchAuthorityRecord(program, m.publicKey);
      effectiveAuthority = rec ? rec.authority : a.authority;
    } catch {
      effectiveAuthority = undefined;
    }
    const actorInputs =
      positionOwners !== undefined && effectiveAuthority !== undefined
        ? "full"
        : positionOwners !== undefined
          ? "no-auth"
          : effectiveAuthority !== undefined
            ? "no-pos"
            : "fallback";
    const verification = verifyAuditLog(
      marketAccount,
      paged.entries,
      info
        ? {
            accountLamports: info.lamports,
            rentLamports: rent,
            effectiveAuthority,
            positionOwners,
          }
        : {
            effectiveAuthority,
            positionOwners,
          }
    );
    grossBuys = verification.grossBuys;
    feesAccrued = verification.feesAccrued;
    dust = verification.dust;
    paidOut = verification.paidOut;
    feesWithdrawn = verification.feesWithdrawn;
    const pools = verification.pools;
    const feesHeld = a.feesCollected.toNumber();
    const paidOutOnChain = a.totalPaidOut.toNumber();
    const seqOk = verification.seqOk;
    // Conservation: account lamports == rent + pools + fees held.
    // A missing account read fails the market (the check cannot run
    // blind); a surplus is also a failure — lamports that the books
    // cannot explain (e.g. a donation to the PDA) deserve a look,
    // not a silent pass.
    const lamports = info ? info.lamports : -1;
    const conservOk = info !== null && verification.conservationOk === true;
    const conservDelta = info !== null ? lamports - (rent + pools + feesHeld) : 0;
    // Fee reconciliation (YeNo lesson: fee charged == fee shown ==
    // documented formula). `feesAccrued` is recomputed from the log with
    // the program's exact math (floor(amount * feeBps / 10000) per Buy);
    // it must equal the fees the market still holds plus the fees already
    // withdrawn, and the market's feeBps must be within the program max
    // (1000 = 10%). The shown leg (previewBuy) is pinned offline by
    // app/scripts/verify-fee.ts.
    const feeOk = feesAccrued + dust === feesHeld + feesWithdrawn && a.feeBps <= 1000;
    const ok = verification.ok && info !== null && verification.conservationOk === true && feeOk;
    const verdict = ok ? "OK  " : "FAIL";
    if (!ok) failed++;
    console.log(
      `${verdict} ${key} id=${a.marketId.toString()} entries=${paged.entries.length} pages=${paged.pageCount} ` +
      `gross=${grossBuys} pools=${pools} feesHeld=${feesHeld} paidOut=${paidOutOnChain} feesWithdrawn=${feesWithdrawn} seqOk=${seqOk} ` +
      `lamports=${lamports} rent=${rent} conserv=${conservOk ? "OK" : `FAIL(delta=${conservDelta})`} ` +
      `feeBps=${a.feeBps} fee=${feeOk ? "OK" : "FAIL"} actors=${actorInputs}`
    );
    if (!ok) {
      console.log(
        `     detail: grossBuys=${grossBuys} vs accounted=${pools + feesHeld + paidOutOnChain + feesWithdrawn}; ` +
        `logPaid=${paidOut} vs onChain=${paidOutOnChain}; feesAccrued=${feesAccrued} + dust=${dust} vs held+withdrawn=${feesHeld + feesWithdrawn}; ` +
        `conserv lamports=${lamports} vs rent+pools+fees=${rent + pools + feesHeld} (delta=${conservDelta}); ` +
        `structuralOk=${verification.structuralOk}${verification.structuralDetail ? ` (${verification.structuralDetail})` : ""}; ` +
        `verifier: ${verification.detail}`
      );
    }
  }

  console.log(`\n${markets.length - failed}/${markets.length} markets reconcile.`);
  if (failed > 0) {
    console.log("CHECK FAILED");
    process.exit(1);
  }
  console.log("ALL MARKETS RECONCILE.");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
