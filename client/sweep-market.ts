/**
 * Generic one-off sweep: sweep the no-winner pool of any resolved
 * market to the market authority (the creator keypair on this VM).
 * Verifies on-chain (pools zero, last entry kind 5) before exiting.
 *
 * Run: npx tsx client/sweep-market.ts <MARKET_ADDRESS>
 * Prereqs: devnet keypair at ~/.config/solana/id.json (the market
 * authority) with the upgraded program deployed.
 */
import * as anchor from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey, LAMPORTS_PER_SOL } from "@solana/web3.js";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { authorityRecordPda, fetchPagedLog, pollUntil, prevPageMeta, sendRawAndConfirm } from "./paged-log";

const RPC_URL = process.env.RPC_URL ?? "https://api.devnet.solana.com";
const MARKET = new PublicKey(process.argv[2] ?? "");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const keypairPath = path.join(os.homedir(), ".config", "solana", "id.json");
  const secret = JSON.parse(fs.readFileSync(keypairPath, "utf-8"));
  const authority = Keypair.fromSecretKey(Uint8Array.from(secret));

  const connection = new Connection(RPC_URL, { commitment: "confirmed", confirmTransactionInitialTimeout: 120_000 });
  const wallet = new anchor.Wallet(authority);
  const provider = new anchor.AnchorProvider(connection, wallet, { commitment: "confirmed" });
  anchor.setProvider(provider);

  const idl = JSON.parse(
    fs.readFileSync(path.join(__dirname, "..", "target", "idl", "audit_market.json"), "utf-8")
  );
  const program: any = new anchor.Program(idl, provider);
  const programId = program.programId;
  console.log("program:", programId.toBase58());
  console.log("authority:", authority.publicKey.toBase58());

  const paged = await fetchPagedLog(program, MARKET);
  const before: any = await program.account.market.fetch(MARKET);
  console.log("\n--- before ---");
  console.log("question:", before.question);
  console.log("status:", JSON.stringify(before.status));
  console.log("yesPool:", before.yesPool.toString(), "noPool:", before.noPool.toString());
  console.log("totalYesShares:", before.totalYesShares.toString(), "totalNoShares:", before.totalNoShares.toString());
  console.log("feesCollected:", before.feesCollected.toString());
  // Pre-send assertions: this keypair must be the EFFECTIVE authority
  // (the record's authority after a rotation, else Market.authority),
  // the market must be resolved, the winning side must hold zero
  // shares, and the pools must be non-empty — otherwise the sweep
  // would fail on-chain (WinnersExist / NothingToSweep).
  const record: any = await program.account.authorityRecord.fetchNullable(
    authorityRecordPda(MARKET, programId)
  );
  const effectiveAuthority: PublicKey = record ? record.authority : before.authority;
  console.log("effective authority:", effectiveAuthority.toBase58());
  if (!effectiveAuthority.equals(authority.publicKey)) {
    throw new Error("this keypair is NOT the market's effective authority — refusing to sweep");
  }
  const winner = "resolvedYes" in before.status ? "yes" : "resolvedNo" in before.status ? "no" : null;
  if (!winner) throw new Error("market is not resolved — refusing to sweep");
  const winningShares = winner === "yes" ? before.totalYesShares : before.totalNoShares;
  if (winningShares.toString() !== "0") {
    throw new Error(`winning side (${winner}) holds ${winningShares.toString()} shares — the pool belongs to the winners, refusing to sweep`);
  }
  const pools = before.yesPool.add(before.noPool);
  if (pools.toString() === "0") throw new Error("both pools are already empty — nothing to sweep");
  const balanceBefore = await connection.getBalance(authority.publicKey);
  console.log("authority balance before:", balanceBefore / LAMPORTS_PER_SOL, "SOL");

  console.log("\n--- sweep_no_winner ---");
  const tx = await program.methods
    .sweepNoWinner(before.marketId, paged.currentPageIndex)
    .accounts({
      authority: authority.publicKey,
      market: MARKET,
      authorityRecord: authorityRecordPda(MARKET, programId),
      auditLog: paged.currentPagePda,
    })
    .remainingAccounts(prevPageMeta(MARKET, programId, paged.currentPageIndex))
    .transaction();
  const sig = await sendRawAndConfirm(connection, tx, [authority], "sweep_no_winner");
  console.log("explorer: https://explorer.solana.com/tx/" + sig + "?cluster=devnet");

  const verified: any = await pollUntil(
    async () => {
      const m: any = await program.account.market.fetch(MARKET);
      if (m.yesPool.toString() !== "0" || m.noPool.toString() !== "0") return null;
      const log: any = await fetchPagedLog(program, MARKET);
      const last = log.entries[log.entries.length - 1];
      if (last.kind !== 5) return null;
      return { market: m, log };
    },
    { label: "pools to read 0 with a kind-5 entry on-chain" }
  );
  const after = verified.market;
  const balanceAfter = await connection.getBalance(authority.publicKey);
  const logAfter = verified.log;
  console.log("\n--- after (verified on-chain) ---");
  console.log("status:", JSON.stringify(after.status));
  console.log("yesPool:", after.yesPool.toString(), "noPool:", after.noPool.toString());
  console.log("feesCollected:", after.feesCollected.toString());
  console.log("authority balance after:", balanceAfter / LAMPORTS_PER_SOL, "SOL");
  console.log(
    "balance delta:",
    (balanceAfter - balanceBefore) / LAMPORTS_PER_SOL,
    "SOL (includes tx fee)"
  );
  console.log("audit log entries:", logAfter.entries.length, `(${logAfter.pageCount} page(s))`);
  const last = logAfter.entries[logAfter.entries.length - 1];
  console.log(
    "last entry: seq", last.seq.toString(),
    "kind", last.kind,
    "actor", last.actor.toBase58(),
    "amount", last.amount.toString(),
    "side", last.side
  );
  console.log("\nSWEEP VERIFIED: pools zeroed, audit entry kind 5 appended.");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
