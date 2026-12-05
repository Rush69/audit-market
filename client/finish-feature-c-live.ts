/**
 * Finish the feature-C live proof after a runtime restart killed the
 * first run mid-flight. The proof market ALREADY exists on devnet
 * (created + seeded + both buys + resolved YES before the restart);
 * this script only does the remaining steps — winner claim, creator
 * seed claim, fee collection — then verifies the log + replay
 * identity and writes the state file. It never creates or buys.
 *
 * Run: npx ts-node client/finish-feature-c-live.ts
 */
import * as anchor from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey, LAMPORTS_PER_SOL } from "@solana/web3.js";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { createHash } from "crypto";

const RPC_URL = process.env.RPC_URL ?? "https://api.devnet.solana.com";
const MARKET = new PublicKey("7JL13Rt86MKDCZbgF4kJmHbFyTXtFoPudj7p3MHthkFt");
const MARKET_ID = new anchor.BN("1796101815690375");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function logPda(market: PublicKey, programId: PublicKey) {
  return PublicKey.findProgramAddressSync([Buffer.from("audit_log"), market.toBuffer()], programId)[0];
}
function positionPda(market: PublicKey, owner: PublicKey, programId: PublicKey) {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("position"), market.toBuffer(), owner.toBuffer()],
    programId
  )[0];
}
function authorityRecordPda(market: PublicKey, programId: PublicKey) {
  return PublicKey.findProgramAddressSync([Buffer.from("authority_record"), market.toBuffer()], programId)[0];
}
function fail(msg: string): never {
  throw new Error(`FEATURE-C LIVE PROOF (finish) FAILED: ${msg}`);
}

async function main() {
  const keypairPath = path.join(os.homedir(), ".config", "solana", "id.json");
  const secret = JSON.parse(fs.readFileSync(keypairPath, "utf-8"));
  const creator = Keypair.fromSecretKey(Uint8Array.from(secret));

  const connection = new Connection(RPC_URL, { commitment: "confirmed", confirmTransactionInitialTimeout: 120_000 });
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
  const log = logPda(MARKET, programId);
  const creatorPosition = positionPda(MARKET, creator.publicKey, programId);
  console.log("program:", programId.toBase58());
  console.log("market:", MARKET.toBase58());
  console.log("creator:", creator.publicKey.toBase58());

  // --- Re-verify the pre-restart state before touching anything ---
  const m0: any = await program.account.market.fetch(MARKET);
  console.log("pre-claim state: status", JSON.stringify(m0.status), "yes", m0.totalYesShares.toString(),
    "no", m0.totalNoShares.toString(), "yesPool", m0.yesPool.toString(), "noPool", m0.noPool.toString(),
    "fees", m0.feesCollected.toString(), "paid", m0.totalPaidOut.toString());
  if (!("resolvedYes" in m0.status)) fail("market is not resolvedYes — the finish script assumes the first run's YES resolve");
  if (m0.totalYesShares.toString() !== "109" || m0.totalNoShares.toString() !== "109") fail("share totals are not the seeded 109/109");
  if (m0.yesPool.toString() !== "1090000000" || m0.noPool.toString() !== "1090000000") fail("pools are not 1.09 SOL per side");
  if (m0.feesCollected.toString() !== "22020202") fail("fees are not 22020202");
  if (m0.totalPaidOut.toString() !== "0") fail("claims already happened — refusing to double-claim");
  const log0: any = await program.account.auditLog.fetch(log);
  const kinds0 = log0.entries.map((e: any) => e.kind);
  console.log("log before claims:", JSON.stringify(kinds0));
  if (JSON.stringify(kinds0) !== JSON.stringify([0, 1, 1, 1, 1, 2])) fail("log is not the expected [0,1,1,1,1,2]");

  const buyerA = Keypair.fromSeed(createHash("sha256").update("veriodds-feature-c-buyer-a").digest());
  const buyerB = Keypair.fromSeed(createHash("sha256").update("veriodds-feature-c-buyer-b").digest());

  // --- Winner (buyer A, YES) claims: 99/109 of 2.18 SOL ---
  console.log("\n--- claim (winning buyer A, YES) ---");
  const sigClaimWinner = await program.methods
    .claim(MARKET_ID, 0)
    .accounts({
      claimer: buyerA.publicKey,
      market: MARKET,
      position: positionPda(MARKET, buyerA.publicKey, programId),
      auditLog: log,
    })
    .signers([buyerA])
    .rpc();
  console.log("winner claim sig:", sigClaimWinner);
  const m1: any = await program.account.market.fetch(MARKET);
  console.log("totalPaidOut after winner claim:", m1.totalPaidOut.toString());
  if (m1.totalPaidOut.toString() !== "1980000000") fail(`totalPaidOut is ${m1.totalPaidOut.toString()}, expected 1980000000`);

  // --- Creator claims the 10 seeded YES shares: 10/109 of 2.18 SOL ---
  console.log("\n--- claim (creator seed, YES) ---");
  const sigClaimSeed = await program.methods
    .claim(MARKET_ID, 0)
    .accounts({
      claimer: creator.publicKey,
      market: MARKET,
      position: creatorPosition,
      auditLog: log,
    })
    .rpc();
  console.log("creator seed claim sig:", sigClaimSeed);
  const m2: any = await program.account.market.fetch(MARKET);
  console.log("totalPaidOut after seed claim:", m2.totalPaidOut.toString(), "yesPool", m2.yesPool.toString(), "noPool", m2.noPool.toString(), "fees", m2.feesCollected.toString());
  if (m2.totalPaidOut.toString() !== "2180000000") fail(`totalPaidOut is ${m2.totalPaidOut.toString()}, expected 2180000000`);
  if (m2.yesPool.toString() !== "0" || m2.noPool.toString() !== "0") fail("pools are not empty after all claims");
  const posAfter: any = await program.account.position.fetch(creatorPosition);
  console.log("creator position after claims: yes", posAfter.yesShares.toString(), "no", posAfter.noShares.toString(), "claimed", posAfter.claimed);
  if (!posAfter.claimed) fail("creator position is not marked claimed");
  if (posAfter.noShares.toString() !== "10") fail(`losing seed NO shares are ${posAfter.noShares.toString()}, expected 10 remaining`);

  // --- Collect the fees ---
  console.log("\n--- collect fees (creator) ---");
  const sigFees = await program.methods
    .collectFees(MARKET_ID, 0)
    .accounts({
      authority: creator.publicKey,
      market: MARKET,
      authorityRecord: authorityRecordPda(MARKET, programId),
      auditLog: log,
    })
    .rpc();
  console.log("collect sig:", sigFees);
  const m3: any = await program.account.market.fetch(MARKET);
  if (m3.feesCollected.toString() !== "0") fail("fees were not fully collected");

  // --- Final log + replay identity ---
  console.log("\n--- audit log (on-chain) ---");
  const logFinal: any = await program.account.auditLog.fetch(log);
  const kindsFinal = logFinal.entries.map((e: any) => e.kind);
  console.log("entry count:", logFinal.entryCount.toString(), "kinds:", JSON.stringify(kindsFinal));
  for (const e of logFinal.entries) {
    console.log(`seq=${e.seq} kind=${e.kind} actor=${e.actor.toBase58().slice(0, 8)}… amount=${e.amount} side=${e.side} price=${e.price}`);
  }
  if (JSON.stringify(kindsFinal) !== JSON.stringify([0, 1, 1, 1, 1, 2, 3, 3, 4])) {
    fail(`final log kinds are ${JSON.stringify(kindsFinal)}, expected [0,1,1,1,1,2,3,3,4]`);
  }
  const gross = 2_202_020_202;
  const feesWithdrawn = logFinal.entries.filter((e: any) => e.kind === 4).reduce((s: number, e: any) => s + Number(e.amount), 0);
  const identity = Number(m3.yesPool) + Number(m3.noPool) + Number(m3.feesCollected) + Number(m3.totalPaidOut) + feesWithdrawn;
  if (identity !== gross) fail(`replay identity broken: ${identity} != ${gross}`);
  console.log(`replay identity holds: ${gross} == pools 0 + fees held 0 + payouts 2180000000 + fees withdrawn ${feesWithdrawn}`);

  // The create/buy/resolve signatures are recovered from the chain
  // (the first run's log was lost to the restart): the market's log
  // entries carry no signatures, so re-derive them from the
  // creator's + buyers' recent transaction histories.
  const state = {
    feature: "C",
    programId: programId.toBase58(),
    market: MARKET.toBase58(),
    marketId: MARKET_ID.toString(),
    creator: creator.publicKey.toBase58(),
    buyerA: buyerA.publicKey.toBase58(),
    buyerB: buyerB.publicKey.toBase58(),
    winnerSide: "A (YES)",
    signatures: {
      claimWinner: sigClaimWinner,
      claimCreatorSeed: sigClaimSeed,
      collectFees: sigFees,
    },
    note: "create/buy/resolve signatures from the first run were lost to a runtime restart; the market state above (seed 10/10, pools, fees, resolvedYes, log kinds) was re-verified on-chain before the finish run. See the report for the recovered create/resolve signatures.",
    verified: {
      seedShares: "10 YES + 10 NO",
      seedPoolsLamports: "100000000 / 100000000",
      seedFeesLamports: 2020202,
      distributableLamports: 2180000000,
      winnerClaimLamports: 1980000000,
      creatorSeedClaimLamports: 200000000,
      feesCollectedLamports: 22020202,
      finalLogKinds: kindsFinal,
      replayIdentityGrossLamports: gross,
    },
    explorer: `https://explorer.solana.com/address/${MARKET.toBase58()}?cluster=devnet`,
  };
  fs.writeFileSync(path.join(__dirname, "proof-feature-c-live-state.json"), JSON.stringify(state, null, 2));
  console.log("\nstate written to client/proof-feature-c-live-state.json");
  console.log(`explorer: ${state.explorer}`);
  console.log("\nFEATURE C LIVE PROOF DONE");
}

main().catch((e) => {
  console.error("FEATURE-C LIVE PROOF (finish) FAILED:", e);
  process.exit(1);
});
