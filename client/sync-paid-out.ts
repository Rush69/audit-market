/**
 * Generic payout sync: run sync_paid_out on any market to correct its
 * total_paid_out from the audit log.
 *
 * The hardcoded two-market list is obsolete — both legacy markets
 * were already synced. This takes a single market address, checks the
 * preconditions (effective authority, log-derived total actually
 * diverges), sends raw + polls (no websocket — see paged-log.ts
 * sendRawAndConfirm), and verifies by polling until totalPaidOut
 * reads the log-derived total and the last entry is kind 6.
 *
 * Run: npx tsx client/sync-paid-out.ts <MARKET_ADDRESS>
 */
import * as anchor from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey, LAMPORTS_PER_SOL } from "@solana/web3.js";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { allPagesMeta, authorityRecordPda, fetchPagedLog, pollUntil, sendRawAndConfirm } from "./paged-log";

const RPC_URL = process.env.RPC_URL ?? "https://api.devnet.solana.com";
const MARKET = new PublicKey(process.argv[2] ?? "");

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

  const before: any = await program.account.market.fetch(MARKET);
  const logBefore = await fetchPagedLog(program, MARKET);
  console.log("\n--- before ---");
  console.log("question:", before.question);
  console.log("status:", JSON.stringify(before.status));
  console.log("totalPaidOut before:", before.totalPaidOut.toString());
  console.log("log entries before:", logBefore.entries.length, `(${logBefore.pageCount} page(s))`);
  // Pre-send assertions: this keypair must be the EFFECTIVE authority
  // (the record's authority after a rotation, else Market.authority),
  // and the log-derived total must actually diverge.
  const record: any = await program.account.authorityRecord.fetchNullable(
    authorityRecordPda(MARKET, programId)
  );
  const effectiveAuthority: PublicKey = record ? record.authority : before.authority;
  console.log("effective authority:", effectiveAuthority.toBase58());
  if (!effectiveAuthority.equals(authority.publicKey)) {
    throw new Error("this keypair is NOT the market's effective authority — refusing");
  }
  // Expected payout total from the log: Claim (3) + SweepNoWinner (5)
  // + Refund (7) + StaleClaimSweep (8) — all payout kinds. Kind 6 is
  // a snapshot, never a delta (L10); kind 9 (dust) and kind 11 (rent)
  // are not payouts.
  const expected = logBefore.entries
    .filter((e: any) => e.kind === 3 || e.kind === 5 || e.kind === 7 || e.kind === 8)
    .reduce((s: any, e: any) => s.add(e.amount), new anchor.BN(0));
  console.log("expected totalPaidOut from log:", expected.toString());
  if (before.totalPaidOut.toString() === expected.toString()) {
    console.log("already in sync, nothing to do");
    return;
  }

  const tx = await program.methods
    .syncPaidOut(before.marketId, logBefore.currentPageIndex)
    .accounts({
      authority: authority.publicKey,
      market: MARKET,
      authorityRecord: authorityRecordPda(MARKET, programId),
      auditLog: logBefore.currentPagePda,
    })
    .remainingAccounts(allPagesMeta(MARKET, programId, logBefore.pageCount))
    .transaction();
  const sig = await sendRawAndConfirm(connection, tx, [authority], "sync_paid_out");
  console.log("explorer: https://explorer.solana.com/tx/" + sig + "?cluster=devnet");

  const verified: any = await pollUntil(
    async () => {
      const m: any = await program.account.market.fetch(MARKET);
      if (m.totalPaidOut.toString() !== expected.toString()) return null;
      const log: any = await fetchPagedLog(program, MARKET);
      const last = log.entries[log.entries.length - 1];
      if (last.kind !== 6) return null;
      return { market: m, log };
    },
    { label: "totalPaidOut to match the log-derived total with a kind-6 entry" }
  );
  console.log("totalPaidOut after:", verified.market.totalPaidOut.toString());
  console.log("log entries after:", verified.log.entries.length);
  const last = verified.log.entries[verified.log.entries.length - 1];
  console.log("last entry: seq", last.seq.toString(), "kind", last.kind, "amount", last.amount.toString());
  console.log("\nSYNC VERIFIED.");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
