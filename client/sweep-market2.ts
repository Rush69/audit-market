/**
 * One-off helper: sweep the no-winner pool of tight market #2 to the market
 * authority (the creator keypair on this VM).
 *
 * Market 9FCza9LHzmRt1EAriJe3oNK7SnYHUog5S8EuFJ1VGgfj resolved YES with
 * totalYesShares == 0, so the 0.99 SOL NO pool is unclaimable by anyone.
 * The new sweep_no_winner instruction moves the whole pool to the
 * authority and appends an audit entry (kind 5 = SweepNoWinner).
 *
 * Mirrors the connection setup of create-btc-market.ts (120s confirmation
 * timeout + getSignatureStatus polling with searchTransactionHistory)
 * because devnet RPC confirmation flakes out through this VM's egress
 * proxy. Verification is done by re-reading market state afterwards,
 * never by trusting the confirmation alone.
 *
 * Run: npx tsx client/sweep-market2.ts
 * Prereqs: devnet keypair at ~/.config/solana/id.json (the market
 * authority) with the upgraded program deployed.
 */
import * as anchor from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey, LAMPORTS_PER_SOL } from "@solana/web3.js";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { authorityRecordPda, fetchPagedLog, prevPageMeta } from "./paged-log";

const RPC_URL = process.env.RPC_URL ?? "https://api.devnet.solana.com";
const MARKET = new PublicKey("9FCza9LHzmRt1EAriJe3oNK7SnYHUog5S8EuFJ1VGgfj");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const keypairPath = path.join(os.homedir(), ".config", "solana", "id.json");
  const secret = JSON.parse(fs.readFileSync(keypairPath, "utf-8"));
  const authority = Keypair.fromSecretKey(Uint8Array.from(secret));

  const connection = new Connection(RPC_URL, { commitment: "confirmed", confirmTransactionInitialTimeout: 120_000 });
  const wallet = new anchor.Wallet(authority);
  const provider = new anchor.AnchorProvider(connection, wallet, { commitment: "confirmed" });
  anchor.setProvider(provider);

  const origSendAndConfirm = provider.sendAndConfirm.bind(provider);
  (provider as any).sendAndConfirm = async (tx: any, signers?: any, opts?: any): Promise<string> => {
    try {
      return await origSendAndConfirm(tx, signers, opts);
    } catch (e: any) {
      const sig = e?.signature;
      if (typeof sig !== "string") throw e;
      console.log(`confirm timed out for ${sig.slice(0, 8)}…, polling status…`);
      for (let i = 0; i < 60; i++) {
        let s: any = null;
        try {
          s = (await connection.getSignatureStatus(sig, { searchTransactionHistory: true }))?.value ?? null;
        } catch {
          s = null;
        }
        if (s && (s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized")) {
          if (s.err) throw new Error(`transaction ${sig} failed on-chain: ${JSON.stringify(s.err)}`);
          console.log(`…landed on-chain (${s.confirmationStatus})`);
          return sig;
        }
        await sleep(5000);
      }
      throw e;
    }
  };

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
  console.log("authority on market:", before.authority.toBase58());
  console.log("marketId:", before.marketId.toString());
  console.log("yesPool:", before.yesPool.toString(), "noPool:", before.noPool.toString());
  console.log("totalYesShares:", before.totalYesShares.toString(), "totalNoShares:", before.totalNoShares.toString());
  console.log("feesCollected:", before.feesCollected.toString());
  // Pre-send assertion: this keypair must be the EFFECTIVE authority
  // (the record's authority after a rotation, else Market.authority)
  // — mirroring collect-fees.ts / sync-paid-out.ts. Checking
  // Market.authority alone is stale after a rotation: the program
  // still enforces the effective authority, so the worst case of
  // the old check was a confusing Unauthorized failure, not a wrong
  // sweep — but the assert should name the key that can actually act.
  const record: any = await program.account.authorityRecord.fetchNullable(
    authorityRecordPda(MARKET, programId)
  );
  const effectiveAuthority: PublicKey = record ? record.authority : before.authority;
  console.log("effective authority:", effectiveAuthority.toBase58());
  if (!effectiveAuthority.equals(authority.publicKey)) {
    throw new Error("this keypair is NOT the market's effective authority — refusing to sweep");
  }
  const balanceBefore = await connection.getBalance(authority.publicKey);
  console.log("authority balance before:", balanceBefore / LAMPORTS_PER_SOL, "SOL");

  console.log("\n--- sweep_no_winner ---");
  const sig = await program.methods
    .sweepNoWinner(before.marketId, paged.currentPageIndex)
    .accounts({
      authority: authority.publicKey,
      market: MARKET,
      auditLog: paged.currentPagePda,
    })
    .remainingAccounts(prevPageMeta(MARKET, programId, paged.currentPageIndex))
    .rpc();
  console.log("sweep sig:", sig);
  console.log("explorer: https://explorer.solana.com/tx/" + sig + "?cluster=devnet");

  // Verify by re-reading state, not by trusting the confirmation.
  await sleep(3000);
  const after: any = await program.account.market.fetch(MARKET);
  const balanceAfter = await connection.getBalance(authority.publicKey);
  const logAfter = await fetchPagedLog(program, MARKET);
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
  if (after.yesPool.toString() !== "0" || after.noPool.toString() !== "0") {
    throw new Error("pools are NOT zero after sweep — verification failed");
  }
  if (last.kind !== 5) {
    throw new Error("last audit entry is not kind 5 (SweepNoWinner) — verification failed");
  }
  console.log("\nSWEEP VERIFIED: pools zeroed, audit entry kind 5 appended.");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
