/**
 * Finish the live >128 proof for market AbFLsXJDvqVVUP1bh2qxqQLGaSbNmW3WDQNKsXMy2WP8
 * (created by prove-paged-log-live.ts; 128 buys landed, 129 entries
 * across 2 pages, pool 1.28 SOL all YES).
 *
 * Waits for the end, resolves (threshold was +10% above live, so NO is
 * expected), sweeps the winnerless YES pool, and verifies the final
 * state. The proof script's own tail does the same — this exists
 * because the proof script was stopped after its buy phase, once the
 * boundary was crossed on-chain.
 *
 * Run: npx tsx client/finish-paged-log-proof.ts
 */
import * as anchor from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey, SystemProgram, LAMPORTS_PER_SOL } from "@solana/web3.js";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { fetchPagedLog, prevPageMeta, compositeFeedPda } from "./paged-log";

const RPC_URL = process.env.RPC_URL ?? "https://api.devnet.solana.com";
const LIVE_FEED = new PublicKey("7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE");
const MARKET = new PublicKey("AbFLsXJDvqVVUP1bh2qxqQLGaSbNmW3WDQNKsXMy2WP8");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const keypairPath = path.join(os.homedir(), ".config", "solana", "id.json");
  const secret = JSON.parse(fs.readFileSync(keypairPath, "utf-8"));
  const creator = Keypair.fromSecretKey(Uint8Array.from(secret));

  const connection = new Connection(RPC_URL, { commitment: "confirmed", confirmTransactionInitialTimeout: 15_000 });
  const wallet = new anchor.Wallet(creator);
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
  console.log("creator:", creator.publicKey.toBase58());

  const m0: any = await program.account.market.fetch(MARKET);
  const paged0 = await fetchPagedLog(program, MARKET);
  console.log(`\nmarket ${MARKET.toBase58()}`);
  console.log("question:", m0.question);
  console.log("status:", JSON.stringify(m0.status));
  console.log("end:", new Date(m0.endTimestamp.toNumber() * 1000).toISOString());
  console.log(`log: ${paged0.entries.length} entries across ${paged0.pageCount} page(s)`);
  console.log("pools: YES", m0.yesPool.toString(), "NO", m0.noPool.toString());
  if (!("open" in m0.status)) {
    console.log("market is not open — nothing to finish (it may already be resolved/swept).");
    return;
  }

  const waitMs = (m0.endTimestamp.toNumber() - Math.floor(Date.now() / 1000)) * 1000 + 10_000;
  if (waitMs > 0) {
    console.log(`\n--- waiting for market end (~${Math.round(waitMs / 1000)}s) ---`);
    await sleep(waitMs);
  }

  console.log("\n--- resolve ---");
  const pagedR = await fetchPagedLog(program, MARKET);
  const sigResolve = await program.methods
    .resolve(m0.marketId, pagedR.currentPageIndex)
    .accounts({
      caller: creator.publicKey,
      market: MARKET,
      pythFeed: LIVE_FEED, compositeFeed: compositeFeedPda(MARKET, programId), quoteFeedAccount: LIVE_FEED,
      auditLog: pagedR.currentPagePda,
    })
    .remainingAccounts(prevPageMeta(MARKET, programId, pagedR.currentPageIndex))
    .rpc();
  console.log("resolve sig:", sigResolve);
  const m1: any = await program.account.market.fetch(MARKET);
  console.log("status:", JSON.stringify(m1.status));
  if (!("resolvedNo" in m1.status)) {
    throw new Error("expected NO to win — aborting sweep");
  }

  console.log("\n--- sweep_no_winner ---");
  const pagedS = await fetchPagedLog(program, MARKET);
  const balanceBefore = await connection.getBalance(creator.publicKey);
  const sigSweep = await program.methods
    .sweepNoWinner(m0.marketId, pagedS.currentPageIndex)
    .accounts({
      authority: creator.publicKey,
      market: MARKET,
      auditLog: pagedS.currentPagePda,
    })
    .remainingAccounts(prevPageMeta(MARKET, programId, pagedS.currentPageIndex))
    .rpc();
  console.log("sweep sig:", sigSweep);
  await sleep(3000);
  const m2: any = await program.account.market.fetch(MARKET);
  const balanceAfter = await connection.getBalance(creator.publicKey);
  const pagedF = await fetchPagedLog(program, MARKET);
  console.log("pools after sweep: YES", m2.yesPool.toString(), "NO", m2.noPool.toString());
  console.log("totalPaidOut:", m2.totalPaidOut.toString());
  console.log("total entries:", pagedF.entries.length, "pages:", pagedF.pageCount);
  const seqs = pagedF.entries.map((e: any) => e.seq.toNumber()).sort((a: number, b: number) => a - b);
  console.log("sequence gapless 0..n-1:", seqs.every((s: number, i: number) => s === i));
  console.log("creator balance change (sweep):", (balanceAfter - balanceBefore) / LAMPORTS_PER_SOL, "SOL");
  if (m2.yesPool.toString() !== "0" || m2.noPool.toString() !== "0") {
    throw new Error("pools are NOT zero after sweep — verification failed");
  }
  if (m2.totalPaidOut.toString() !== m0.yesPool.toString()) {
    throw new Error("totalPaidOut does not equal the swept pool — verification failed");
  }
  console.log("\nLIVE >128 PROOF COMPLETE: market with 129 log entries across 2 pages resolved + swept normally.");
  console.log("market:", MARKET.toBase58());
  console.log("explorer: https://explorer.solana.com/address/" + MARKET.toBase58() + "?cluster=devnet");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
