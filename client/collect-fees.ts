/**
 * Generic fee collection: collect the 1% buy fees from any market to
 * the market's effective authority (the creator keypair on this VM,
 * or whoever a transfer moved the authority to).
 *
 * The hardcoded two-market list is obsolete — both legacy markets
 * were already collected. This takes a single market address, checks
 * the preconditions (effective authority, fees > 0), sends raw +
 * polls (no websocket — see paged-log.ts sendRawAndConfirm), and
 * verifies by polling until feesCollected reads 0 on-chain.
 *
 * Run: npx tsx client/collect-fees.ts <MARKET_ADDRESS>
 */
import * as anchor from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey, LAMPORTS_PER_SOL } from "@solana/web3.js";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { authorityRecordPda, fetchPagedLog, pollUntil, prevPageMeta, sendRawAndConfirm } from "./paged-log";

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
  const paged = await fetchPagedLog(program, MARKET);
  console.log("\n--- before ---");
  console.log("question:", before.question);
  console.log("status:", JSON.stringify(before.status));
  console.log("feesCollected:", before.feesCollected.toString());
  // Pre-send assertions: this keypair must be the EFFECTIVE authority
  // (the record's authority after a rotation, else Market.authority),
  // and there must be fees to collect.
  const record: any = await program.account.authorityRecord.fetchNullable(
    authorityRecordPda(MARKET, programId)
  );
  const effectiveAuthority: PublicKey = record ? record.authority : before.authority;
  console.log("effective authority:", effectiveAuthority.toBase58());
  if (!effectiveAuthority.equals(authority.publicKey)) {
    throw new Error("this keypair is NOT the market's effective authority — refusing");
  }
  if (before.feesCollected.toString() === "0") {
    console.log("no fees to collect, nothing to do");
    return;
  }
  const balanceBefore = await connection.getBalance(authority.publicKey);
  console.log("authority balance before:", balanceBefore / LAMPORTS_PER_SOL, "SOL");

  const tx = await program.methods
    .collectFees(before.marketId, paged.currentPageIndex)
    .accounts({
      authority: authority.publicKey,
      market: MARKET,
      authorityRecord: authorityRecordPda(MARKET, programId),
      auditLog: paged.currentPagePda,
    })
    .remainingAccounts(prevPageMeta(MARKET, programId, paged.currentPageIndex))
    .transaction();
  const sig = await sendRawAndConfirm(connection, tx, [authority], "collect_fees");
  console.log("explorer: https://explorer.solana.com/tx/" + sig + "?cluster=devnet");

  const after: any = await pollUntil(
    async () => {
      const m: any = await program.account.market.fetch(MARKET);
      return m.feesCollected.toString() === "0" ? m : null;
    },
    { label: "feesCollected to read 0 on-chain" }
  );
  console.log("feesCollected after:", after.feesCollected.toString());
  const balanceAfter = await connection.getBalance(authority.publicKey);
  console.log("authority balance after:", balanceAfter / LAMPORTS_PER_SOL, "SOL");
  console.log("balance delta:", (balanceAfter - balanceBefore) / LAMPORTS_PER_SOL, "SOL (includes tx fee)");
  console.log("\nFEES COLLECTED AND VERIFIED.");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
