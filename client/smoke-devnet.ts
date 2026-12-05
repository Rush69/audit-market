/**
 * Live smoke test: devnet (default) or a local validator.
 *
 * Creates a market on a SOL/USD Pyth feed, buys YES and NO, waits for
 * the end, resolves on the feed, claims as the winner, collects fees,
 * and prints the on-chain audit log.
 *
 * Devnet (default):
 *   npm run smoke
 *   Prereqs: `anchor build`, a devnet keypair at ~/.config/solana/id.json
 *   funded with test SOL (faucet.solana.com — the RPC faucet is closed),
 *   and the program deployed (`anchor deploy --provider.cluster devnet`).
 *   Uses the live SOL/USD feed 7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE.
 *
 * Local validator:
 *   solana-test-validator --url devnet --clone 7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE
 *   solana airdrop 10 --url http://127.0.0.1:8899
 *   anchor deploy                    # provider cluster is localnet
 *   RPC_URL=http://127.0.0.1:8899 CLUSTER=localnet npm run smoke
 *   (--clone copies the live feed account, with real PriceUpdateV2 data,
 *   into the local validator at startup; the price is fresh enough for
 *   the 3600s max-age check. The receiver program itself does not need
 *   to be deployed locally: resolve only reads the feed account data
 *   and checks its owner.)
 *
 * Env: RPC_URL (default https://api.devnet.solana.com),
 *      FEED (default the live devnet SOL/USD feed account),
 *      CLUSTER (default devnet; used in the explorer links).
 */
import * as anchor from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey, SystemProgram, LAMPORTS_PER_SOL } from "@solana/web3.js";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { createHash } from "node:crypto";

const RPC_URL = process.env.RPC_URL ?? "https://api.devnet.solana.com";
const CLUSTER = process.env.CLUSTER ?? "devnet";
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
/** PDA for a market's composite-feed record: ["composite_feed", market]
 * (#7). Must be passed to every resolve, even for plain markets — the
 * program reads it manually and takes the legacy path when it holds
 * no data. For a plain market the quote account is the base feed
 * again (ignored on the legacy path). */
function compositeFeedPda(market: PublicKey, programId: PublicKey) {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("composite_feed"), market.toBuffer()],
    programId
  )[0];
}

function positionPda(market: PublicKey, owner: PublicKey, programId: PublicKey) {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("position"), market.toBuffer(), owner.toBuffer()],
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
  const conf = data.readBigUInt64LE(81);
  const exponent = data.readInt32LE(89);
  const publishTime = data.readBigInt64LE(93);
  const age = Math.floor(Date.now() / 1000) - Number(publishTime);
  return { price, conf, exponent, publishTime, age };
}

async function main() {
  const keypairPath = path.join(os.homedir(), ".config", "solana", "id.json");
  const secret = JSON.parse(fs.readFileSync(keypairPath, "utf-8"));
  const creator = Keypair.fromSecretKey(Uint8Array.from(secret));

  // The VM's egress proxy breaks the wss subscription, so confirmations
  // fall back to HTTP polling; give them 120s instead of the 30s default.
  const connection = new Connection(RPC_URL, { commitment: "confirmed", confirmTransactionInitialTimeout: 120_000 });
  const wallet = new anchor.Wallet(creator);
  const provider = new anchor.AnchorProvider(connection, wallet, { commitment: "confirmed" });
  anchor.setProvider(provider);

  // The devnet RPC answers single requests fine, but its confirmation
  // polling flakes out through this VM's egress proxy: transactions
  // land on-chain while confirmTransaction times out (seen twice on
  // createMarket — both signatures later confirmed Finalized).
  // Patch the provider once so every send retries confirmation by
  // polling getSignatureStatus instead of failing on the timeout.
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
          // searchTransactionHistory is REQUIRED: without it the RPC
          // only checks its recent cache and returns null for a tx
          // that landed minutes ago (verified: curl with the flag
          // returns finalized, web3.js default returns null).
          s = (await connection.getSignatureStatus(sig, { searchTransactionHistory: true }))?.value ?? null;
        } catch {
          s = null; // RPC hiccup while polling: retry.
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

  // Feed: live devnet account (also cloned onto a local validator with
  // --clone, so the same address works there).
  const feed: PublicKey = process.env.FEED ? new PublicKey(process.env.FEED) : LIVE_FEED;

  // Live Pyth price, to set a threshold YES is expected to win.
  const feedNow = await readPythPrice(connection, feed);
  const decimals = Number(feedNow.price) * Math.pow(10, feedNow.exponent);
  console.log(`live SOL/USD: $${decimals} (age ${feedNow.age}s, exponent ${feedNow.exponent})`);
  const threshold = feedNow.price - feedNow.price / 10n; // 10% below current price -> YES wins
  console.log("threshold (raw):", threshold.toString(), `= $${Number(threshold) * Math.pow(10, feedNow.exponent)}`);

  // I1: ms timestamp + random 0-999 suffix — Date.now() alone collides on same-ms creates.
  const marketId = new anchor.BN(Date.now() * 1000 + Math.floor(Math.random() * 1000));
  // 10-minute window: confirmations on this flaky devnet RPC can take
  // minutes each (polling fallback), so a 45s window expired mid-run.
  const end = new anchor.BN(Math.floor(Date.now() / 1000) + 600);
  const market = marketPda(creator.publicKey, marketId, programId);
  const log = logPda(market, programId);

  console.log("\n--- create_market ---");
  const sig1 = await program.methods
    .createMarket(
      marketId,
      `Will SOL be above $${(Number(threshold) * Math.pow(10, feedNow.exponent)).toFixed(2)} in 10 minutes?`,
      end,
      feed,
      new anchor.BN(threshold.toString()),
      100 // 1% fee
    )
    .accounts({
      creator: creator.publicKey,
      market,
      auditLog: log,
      feedAccount: feed,
      systemProgram: SystemProgram.programId,
    })
    .rpc();
  console.log("create sig:", sig1);
  console.log("market:", market.toBase58());
  console.log("audit log:", log.toBase58());

  // Two buyers, funded from the creator (1.05 SOL each: 1 SOL buy +
  // position rent + fees). I5: buyers are DETERMINISTIC keypairs
  // (sha256 of a fixed label), so their leftover SOL is recoverable
  // — the earlier random-keypair runs stranded 3.2 SOL of devnet
  // funds in keypairs nobody can reconstruct. A is the YES buyer,
  // B is the NO buyer.
  const buyerA = Keypair.fromSeed(createHash("sha256").update("veriodds-smoke-buyer-a").digest());
  const buyerB = Keypair.fromSeed(createHash("sha256").update("veriodds-smoke-buyer-b").digest());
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
  console.log("\nbuyers funded: A", buyerA.publicKey.toBase58(), "B", buyerB.publicKey.toBase58());

  // Buy 1 SOL each: at the 1% fee the net is 0.99 SOL = 99 shares,
  // an exact multiple of the 0.01 SOL share price. (0.1 SOL fails:
  // net 0.099 SOL = 9.9 shares, rejected by AmountNotMultipleOfSharePrice.)
  console.log("\n--- buy YES 1 SOL (A) ---");
  const sig2 = await program.methods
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
  console.log("buy YES sig:", sig2);

  console.log("--- buy NO 1 SOL (B) ---");
  const sig3 = await program.methods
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
  console.log("buy NO sig:", sig3);

  const m1: any = await program.account.market.fetch(market);
  console.log("pools after buys: YES", m1.yesPool.toString(), "NO", m1.noPool.toString(), "fees", m1.feesCollected.toString());

  const waitMs = (end.toNumber() - Math.floor(Date.now() / 1000)) * 1000 + 10_000;
  console.log(`\n--- waiting for market end (~${Math.round(waitMs / 1000)}s) ---`);
  await sleep(waitMs);

  console.log("\n--- resolve ---");
  const feedAtResolve = await readPythPrice(connection, feed);
  console.log(`price at resolve: $${Number(feedAtResolve.price) * Math.pow(10, feedAtResolve.exponent)} (age ${feedAtResolve.age}s)`);
  const sig4 = await program.methods
    .resolve(marketId, 0)
    .accounts({
      caller: creator.publicKey,
      market,
      pythFeed: feed, compositeFeed: compositeFeedPda(market, programId), quoteFeedAccount: feed,
      auditLog: log,
    })
    .rpc();
  console.log("resolve sig:", sig4);
  // L13: claim as the ACTUAL winner — the threshold is 10% below
  // the live price, so YES is expected to win, but the claim must
  // follow the resolved status, not the assumption. (The old code
  // claimed blindly as A and "verified" only a balance change.)
  const m2: any = await program.account.market.fetch(market);
  console.log("status:", JSON.stringify(m2.status));
  const winner = "resolvedYes" in m2.status ? buyerA : "resolvedNo" in m2.status ? buyerB : null;
  if (!winner) throw new Error("market did not resolve to YES or NO — cannot claim");
  console.log(`\n--- claim (actual winner: ${winner === buyerA ? "A (YES)" : "B (NO)"}) ---`);
  const balBefore = await connection.getBalance(winner.publicKey);
  const sig5 = await program.methods
    .claim(marketId, 0)
    .accounts({
      claimer: winner.publicKey,
      market,
      position: positionPda(market, winner.publicKey, programId),
      auditLog: log,
    })
    .signers([winner])
    .rpc();
  console.log("claim sig:", sig5);
  const balAfter = await connection.getBalance(winner.publicKey);
  console.log("winner balance change:", (balAfter - balBefore) / LAMPORTS_PER_SOL, "SOL");
  // Assert the payout, not just a balance change (tx fees make an
  // exact balance assertion flaky): the winner takes the whole
  // 1.98 SOL distributable (2 x 0.99 SOL net pools) and their
  // position is marked claimed.
  const m3: any = await program.account.market.fetch(market);
  if (m3.totalPaidOut.toString() !== "1980000000") {
    throw new Error(`totalPaidOut is ${m3.totalPaidOut.toString()}, expected 1980000000 — claim verification failed`);
  }
  const winnerPosition: any = await program.account.position.fetch(
    positionPda(market, winner.publicKey, programId)
  );
  if (!winnerPosition.claimed) {
    throw new Error("winner position is not marked claimed — claim verification failed");
  }
  console.log("claim verified: totalPaidOut 1,980,000,000, winner position claimed");

  console.log("\n--- collect fees (creator) ---");
  const sig6 = await program.methods
    .collectFees(marketId, 0)
    .accounts({
      authority: creator.publicKey,
      market,
      authorityRecord: authorityRecordPda(market, programId),
      auditLog: log,
    })
    .rpc();
  console.log("collect sig:", sig6);

  console.log("\n--- audit log (on-chain) ---");
  const logAcct: any = await program.account.auditLog.fetch(log);
  console.log("entry count:", logAcct.entryCount.toString());
  for (const e of logAcct.entries) {
    console.log(
      `seq=${e.seq} kind=${e.kind} actor=${e.actor.toBase58().slice(0, 8)}… amount=${e.amount} side=${e.side} price=${e.price}`
    );
  }

  console.log("\n--- explorer ---");
  console.log(`https://explorer.solana.com/address/${market.toBase58()}?cluster=${CLUSTER}`);
  console.log(`https://explorer.solana.com/address/${programId.toBase58()}?cluster=${CLUSTER}`);
  console.log("\nSMOKE TEST DONE");
}

main().catch((e) => {
  console.error("SMOKE TEST FAILED:", e);
  process.exit(1);
});
