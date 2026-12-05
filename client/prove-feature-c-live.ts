/**
 * Live proof for feature C (build week, Dec 2026): the creator seeds
 * both sides at market creation. Creates ONE real market on devnet,
 * verifies the seed on-chain (creator position 10/10, pools, fees,
 * log entries), runs a full buy -> resolve -> claim cycle with two
 * real buyers, claims the creator's seeded winning shares, collects
 * the fees, and asserts the replay identity at every step.
 *
 * Deterministic buyers (sha256 seeds, like smoke-devnet.ts) so no
 * devnet SOL is stranded in unrecoverable keypairs.
 *
 * Run: npx ts-node client/prove-feature-c-live.ts
 * Prereqs: devnet keypair at ~/.config/solana/id.json with ~0.5 SOL
 * (create ~0.27 SOL + 2 x 1.05 SOL buyer funding, most of it
 * reclaimed by the claims).
 *
 * State (market address + signatures) is written to
 * client/proof-feature-c-live-state.json for the report.
 */
import * as anchor from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey, SystemProgram, LAMPORTS_PER_SOL } from "@solana/web3.js";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { createHash } from "crypto";

const RPC_URL = process.env.RPC_URL ?? "https://api.devnet.solana.com";
const CLUSTER = "devnet";
const LIVE_FEED = new PublicKey("7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE");
const RECEIVER_PROGRAM = new PublicKey("rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function marketPda(authority: PublicKey, marketId: anchor.BN, programId: PublicKey) {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("market"), authority.toBuffer(), marketId.toArrayLike(Buffer, "le", 8)],
    programId
  )[0];
}
function logPda(market: PublicKey, programId: PublicKey) {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("audit_log"), market.toBuffer()],
    programId
  )[0];
}
function positionPda(market: PublicKey, owner: PublicKey, programId: PublicKey) {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("position"), market.toBuffer(), owner.toBuffer()],
    programId
  )[0];
}
function compositeFeedPda(market: PublicKey, programId: PublicKey) {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("composite_feed"), market.toBuffer()],
    programId
  )[0];
}
function authorityRecordPda(market: PublicKey, programId: PublicKey) {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("authority_record"), market.toBuffer()],
    programId
  )[0];
}

async function readPythPrice(connection: Connection, feed: PublicKey) {
  const ai = await connection.getAccountInfo(feed);
  if (!ai) throw new Error("SOL/USD feed account not found");
  if (!ai.owner.equals(RECEIVER_PROGRAM)) throw new Error("feed not owned by Pyth receiver");
  const data = ai.data;
  if (data.subarray(0, 8).toString("hex") !== "22f123639d7ef4cd") {
    throw new Error("feed is not a PriceUpdateV2 account");
  }
  const price = data.readBigInt64LE(73);
  const exponent = data.readInt32LE(89);
  const publishTime = data.readBigInt64LE(93);
  const age = Math.floor(Date.now() / 1000) - Number(publishTime);
  return { price, exponent, age };
}

function fail(msg: string): never {
  throw new Error(`FEATURE-C LIVE PROOF FAILED: ${msg}`);
}

async function main() {
  const keypairPath = path.join(os.homedir(), ".config", "solana", "id.json");
  const secret = JSON.parse(fs.readFileSync(keypairPath, "utf-8"));
  const creator = Keypair.fromSecretKey(Uint8Array.from(secret));

  const connection = new Connection(RPC_URL, { commitment: "confirmed", confirmTransactionInitialTimeout: 120_000 });
  const wallet = new anchor.Wallet(creator);
  const provider = new anchor.AnchorProvider(connection, wallet, { commitment: "confirmed" });
  anchor.setProvider(provider);

  // Same confirmation fallback as smoke-devnet.ts: the devnet RPC
  // flakes through this VM's egress proxy; a timed-out confirm must
  // poll getSignatureStatus (with searchTransactionHistory) instead
  // of failing a transaction that already landed.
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
  console.log("creator balance:", (await connection.getBalance(creator.publicKey)) / LAMPORTS_PER_SOL, "SOL");

  const feedNow = await readPythPrice(connection, LIVE_FEED);
  const liveUsd = Number(feedNow.price) * Math.pow(10, feedNow.exponent);
  console.log(`live SOL/USD: $${liveUsd} (age ${feedNow.age}s)`);
  const threshold = feedNow.price - feedNow.price / 10n; // 10% below -> YES expected
  console.log("threshold (raw):", threshold.toString(), `= $${Number(threshold) * Math.pow(10, feedNow.exponent)}`);

  const marketId = new anchor.BN(Date.now() * 1000 + Math.floor(Math.random() * 1000));
  const end = new anchor.BN(Math.floor(Date.now() / 1000) + 600); // 10-minute window
  const market = marketPda(creator.publicKey, marketId, programId);
  const log = logPda(market, programId);
  const creatorPosition = positionPda(market, creator.publicKey, programId);

  console.log("\n--- create_market (feature C: creator seeds both sides) ---");
  const sigCreate = await program.methods
    .createMarket(
      marketId,
      `Will SOL be above $${(Number(threshold) * Math.pow(10, feedNow.exponent)).toFixed(2)} in 10 minutes? (Feature C proof)`,
      end,
      LIVE_FEED,
      new anchor.BN(threshold.toString()),
      100 // 1% fee
    )
    .accounts({
      creator: creator.publicKey,
      market,
      auditLog: log,
      position: creatorPosition,
      feedAccount: LIVE_FEED,
      systemProgram: SystemProgram.programId,
    })
    .rpc();
  console.log("create sig:", sigCreate);
  console.log("market:", market.toBase58());
  console.log("creator position PDA:", creatorPosition.toBase58());

  // --- Verify the seed on-chain ---
  const pos: any = await program.account.position.fetch(creatorPosition);
  console.log("creator position: yes_shares", pos.yesShares.toString(), "no_shares", pos.noShares.toString(), "claimed", pos.claimed);
  if (pos.yesShares.toString() !== "10" || pos.noShares.toString() !== "10") fail(`seed shares are ${pos.yesShares}/${pos.noShares}, expected 10/10`);
  if (pos.claimed) fail("seed position must start unclaimed");
  const m0: any = await program.account.market.fetch(market);
  console.log("market after create: totalYes", m0.totalYesShares.toString(), "totalNo", m0.totalNoShares.toString(),
    "yesPool", m0.yesPool.toString(), "noPool", m0.noPool.toString(), "fees", m0.feesCollected.toString());
  if (m0.totalYesShares.toString() !== "10" || m0.totalNoShares.toString() !== "10") fail("market share totals are not the seed");
  if (m0.yesPool.toString() !== "100000000" || m0.noPool.toString() !== "100000000") fail("seed pools are not 0.1 SOL per side");
  if (m0.feesCollected.toString() !== "2020202") fail(`seed fees are ${m0.feesCollected.toString()}, expected 2020202`);
  const log0: any = await program.account.auditLog.fetch(log);
  const kinds0 = log0.entries.map((e: any) => e.kind);
  console.log("log after create:", JSON.stringify(kinds0), "entries:", log0.entryCount.toString());
  if (JSON.stringify(kinds0) !== JSON.stringify([0, 1, 1])) fail(`log kinds after create are ${JSON.stringify(kinds0)}, expected [0,1,1]`);
  if (log0.entries[1].amount.toString() !== "101010101" || log0.entries[2].amount.toString() !== "101010101") {
    fail(`seed log amounts are ${log0.entries[1].amount}/${log0.entries[2].amount}, expected 101010101 each`);
  }
  if (log0.entries[1].side !== 1 || log0.entries[2].side !== 2) fail("seed log sides are not YES then NO");
  console.log("SEED VERIFIED: creator holds 10 YES + 10 NO, pools 0.1/0.1 SOL, seed fees 2,020,202");

  // --- Two deterministic buyers, 1 SOL each side ---
  const buyerA = Keypair.fromSeed(createHash("sha256").update("veriodds-feature-c-buyer-a").digest());
  const buyerB = Keypair.fromSeed(createHash("sha256").update("veriodds-feature-c-buyer-b").digest());
  for (const b of [buyerA, buyerB]) {
    const tx = new anchor.web3.Transaction().add(
      SystemProgram.transfer({
        fromPubkey: creator.publicKey,
        toPubkey: b.publicKey,
        lamports: 1.05 * LAMPORTS_PER_SOL,
      })
    );
    await provider.sendAndConfirm(tx);
  }
  console.log("buyers funded: A", buyerA.publicKey.toBase58(), "B", buyerB.publicKey.toBase58());

  console.log("\n--- buy YES 1 SOL (A) ---");
  const sigBuyA = await program.methods
    .buy(marketId, { yes: {} }, new anchor.BN(1 * LAMPORTS_PER_SOL), 0)
    .accounts({
      buyer: buyerA.publicKey,
      market,
      position: positionPda(market, buyerA.publicKey, programId),
      auditLog: log,
      systemProgram: SystemProgram.programId,
    })
    .signers([buyerA])
    .rpc();
  console.log("buy YES sig:", sigBuyA);

  console.log("--- buy NO 1 SOL (B) ---");
  const sigBuyB = await program.methods
    .buy(marketId, { no: {} }, new anchor.BN(1 * LAMPORTS_PER_SOL), 0)
    .accounts({
      buyer: buyerB.publicKey,
      market,
      position: positionPda(market, buyerB.publicKey, programId),
      auditLog: log,
      systemProgram: SystemProgram.programId,
    })
    .signers([buyerB])
    .rpc();
  console.log("buy NO sig:", sigBuyB);

  const m1: any = await program.account.market.fetch(market);
  console.log("pools after buys: YES", m1.yesPool.toString(), "NO", m1.noPool.toString(), "fees", m1.feesCollected.toString());
  if (m1.yesPool.toString() !== "1090000000" || m1.noPool.toString() !== "1090000000") fail("pools after buys are not 1.09 SOL per side");
  if (m1.feesCollected.toString() !== "22020202") fail(`fees after buys are ${m1.feesCollected.toString()}, expected 22020202`);

  const waitMs = (end.toNumber() - Math.floor(Date.now() / 1000)) * 1000 + 10_000;
  console.log(`\n--- waiting for market end (~${Math.round(waitMs / 1000)}s) ---`);
  await sleep(waitMs);

  console.log("\n--- resolve ---");
  const feedAtResolve = await readPythPrice(connection, LIVE_FEED);
  console.log(`price at resolve: $${Number(feedAtResolve.price) * Math.pow(10, feedAtResolve.exponent)} (age ${feedAtResolve.age}s)`);
  const sigResolve = await program.methods
    .resolve(marketId, 0)
    .accounts({
      caller: creator.publicKey,
      market,
      pythFeed: LIVE_FEED, compositeFeed: compositeFeedPda(market, programId), quoteFeedAccount: LIVE_FEED,
      auditLog: log,
    })
    .rpc();
  console.log("resolve sig:", sigResolve);
  const m2: any = await program.account.market.fetch(market);
  console.log("status:", JSON.stringify(m2.status));
  const yesWon = "resolvedYes" in m2.status;
  const noWon = "resolvedNo" in m2.status;
  if (!yesWon && !noWon) fail("market did not resolve to YES or NO");
  const winner = yesWon ? buyerA : buyerB;
  const winnerSide = yesWon ? "A (YES)" : "B (NO)";
  console.log(`winner: ${winnerSide}`);

  // The winning buyer claims first: 99/109 of the 2.18 SOL pool.
  console.log(`\n--- claim (winning buyer ${winnerSide}) ---`);
  const sigClaimWinner = await program.methods
    .claim(marketId, 0)
    .accounts({
      claimer: winner.publicKey,
      market,
      position: positionPda(market, winner.publicKey, programId),
      auditLog: log,
    })
    .signers([winner])
    .rpc();
  console.log("winner claim sig:", sigClaimWinner);
  const m3: any = await program.account.market.fetch(market);
  console.log("totalPaidOut after winner claim:", m3.totalPaidOut.toString());
  if (m3.totalPaidOut.toString() !== "1980000000") fail(`totalPaidOut is ${m3.totalPaidOut.toString()}, expected 1980000000`);

  // The creator claims the 10 seeded winning shares: 10/109 of 2.18 SOL.
  console.log("\n--- claim (creator seed, winning side) ---");
  const sigClaimSeed = await program.methods
    .claim(marketId, 0)
    .accounts({
      claimer: creator.publicKey,
      market,
      position: creatorPosition,
      auditLog: log,
    })
    .rpc();
  console.log("creator seed claim sig:", sigClaimSeed);
  const m4: any = await program.account.market.fetch(market);
  console.log("totalPaidOut after seed claim:", m4.totalPaidOut.toString(), "yesPool", m4.yesPool.toString(), "noPool", m4.noPool.toString(), "fees", m4.feesCollected.toString());
  if (m4.totalPaidOut.toString() !== "2180000000") fail(`totalPaidOut is ${m4.totalPaidOut.toString()}, expected 2180000000`);
  if (m4.yesPool.toString() !== "0" || m4.noPool.toString() !== "0") fail("pools are not empty after all claims");
  const posAfter: any = await program.account.position.fetch(creatorPosition);
  console.log("creator position after claims: yes", posAfter.yesShares.toString(), "no", posAfter.noShares.toString(), "claimed", posAfter.claimed);
  if (!posAfter.claimed) fail("creator position is not marked claimed");
  const losingShares = yesWon ? posAfter.noShares.toString() : posAfter.yesShares.toString();
  if (losingShares !== "10") fail(`losing seed shares are ${losingShares}, expected 10 remaining`);

  console.log("\n--- collect fees (creator) ---");
  const sigFees = await program.methods
    .collectFees(marketId, 0)
    .accounts({
      authority: creator.publicKey,
      market,
      authorityRecord: authorityRecordPda(market, programId),
      auditLog: log,
    })
    .rpc();
  console.log("collect sig:", sigFees);
  const m5: any = await program.account.market.fetch(market);
  if (m5.feesCollected.toString() !== "0") fail("fees were not fully collected");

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
  // Replay identity: gross buys 2,202,020,202 == pools + fees held + payouts + fees withdrawn (from the kind-4 log entry).
  const gross = 2_202_020_202;
  const feesWithdrawn = logFinal.entries.filter((e: any) => e.kind === 4).reduce((s: number, e: any) => s + Number(e.amount), 0);
  const identity = Number(m5.yesPool) + Number(m5.noPool) + Number(m5.feesCollected) + Number(m5.totalPaidOut) + feesWithdrawn;
  if (identity !== gross) fail(`replay identity broken: ${identity} != ${gross}`);
  console.log(`replay identity holds: ${gross} == pools 0 + fees held 0 + payouts 2180000000 + fees withdrawn ${feesWithdrawn}`);

  const state = {
    feature: "C",
    programId: programId.toBase58(),
    market: market.toBase58(),
    marketId: marketId.toString(),
    creator: creator.publicKey.toBase58(),
    buyerA: buyerA.publicKey.toBase58(),
    buyerB: buyerB.publicKey.toBase58(),
    winnerSide,
    signatures: {
      create: sigCreate,
      buyYes: sigBuyA,
      buyNo: sigBuyB,
      resolve: sigResolve,
      claimWinner: sigClaimWinner,
      claimCreatorSeed: sigClaimSeed,
      collectFees: sigFees,
    },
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
    explorer: `https://explorer.solana.com/address/${market.toBase58()}?cluster=devnet`,
  };
  fs.writeFileSync(path.join(__dirname, "proof-feature-c-live-state.json"), JSON.stringify(state, null, 2));
  console.log("\nstate written to client/proof-feature-c-live-state.json");
  console.log(`explorer: ${state.explorer}`);
  console.log("\nFEATURE C LIVE PROOF DONE");
}

main().catch((e) => {
  console.error("FEATURE-C LIVE PROOF FAILED:", e);
  process.exit(1);
});
