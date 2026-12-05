/**
 * LIVE proof for the C1 paged-log fix: drive a real devnet market past
 * 128 audit-log entries and show it still resolves and sweeps.
 *
 * 1 create + 127 buys fill page 0 (128 entries); the remaining buys
 * land on page 1 (created on demand); then resolve + sweep complete
 * normally. Under the old single-log binary the resolve would fail
 * with AuditLogFull and the 1.3 SOL pool would lock forever.
 *
 * Setup: fee 0, threshold 10% ABOVE the live SOL price (so NO is
 * near-certain — this is a test market, not a trading market; the
 * tight-threshold rule is deliberately not applied here), end +12 min.
 * 10 fresh buyers, 0.16 SOL each, 13 buys of 0.01 SOL (1 share) each
 * = 130 buys. Buyer keypairs are persisted to
 * proof-paged-log-state.json (chmod 600) so their leftovers are
 * recoverable — never leave random keypairs unrecorded.
 *
 * Run: npx tsx client/prove-paged-log-live.ts
 * Prereqs: devnet keypair at ~/.config/solana/id.json (creator, ~2 SOL
 * free), upgraded program deployed. Expect ~20-30 min (buys + 12-min
 * wait + resolve/sweep). Safe to re-run if it fails mid-way ONLY after
 * checking on-chain state — a second run creates a NEW market.
 */
import * as anchor from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey, SystemProgram, LAMPORTS_PER_SOL } from "@solana/web3.js";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { fetchPagedLog, logPagePda, prevPageMeta, compositeFeedPda, MAX_AUDIT_ENTRIES, type PagedLog } from "./paged-log";

const RPC_URL = process.env.RPC_URL ?? "https://api.devnet.solana.com";
const LIVE_FEED = new PublicKey("7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE");
const RECEIVER_PROGRAM = new PublicKey("rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ");

const BUYERS = 10;
const BUYS_PER_BUYER = 13;
const TOTAL_BUYS = BUYERS * BUYS_PER_BUYER; // 130
const ONE_SHARE = 10_000_000; // 0.01 SOL
const FUND_PER_BUYER = 0.16 * LAMPORTS_PER_SOL;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function marketPda(authority: PublicKey, marketId: anchor.BN, programId: PublicKey) {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("market"), authority.toBuffer(), marketId.toArrayLike(Buffer, "le", 8)],
    programId
  )[0];
}
function positionPda(market: PublicKey, owner: PublicKey, programId: PublicKey) {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("position"), market.toBuffer(), owner.toBuffer()],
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
  return { price, exponent, publishTime, age };
}

async function main() {
  const keypairPath = path.join(os.homedir(), ".config", "solana", "id.json");
  const secret = JSON.parse(fs.readFileSync(keypairPath, "utf-8"));
  const creator = Keypair.fromSecretKey(Uint8Array.from(secret));

  // The VM's egress proxy breaks the wss subscription, so confirmations
  // fall back to HTTP polling. The websocket wait is capped at 15s
  // (not the 120s default): every tx would otherwise burn 2 minutes
  // waiting on a subscription that can never deliver, and this script
  // sends ~140 transactions.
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
  const creatorBalanceBefore = await connection.getBalance(creator.publicKey);
  console.log("creator balance:", creatorBalanceBefore / LAMPORTS_PER_SOL, "SOL");

  const feedNow = await readPythPrice(connection, LIVE_FEED);
  const liveUsd = Number(feedNow.price) * Math.pow(10, feedNow.exponent);
  // Threshold 10% above live: NO is near-certain over 12 minutes.
  const threshold = (feedNow.price * 11n) / 10n;
  const thresholdUsd = Number(threshold) * Math.pow(10, feedNow.exponent);
  console.log(`live SOL/USD: $${liveUsd.toFixed(2)} (age ${feedNow.age}s) — threshold $${thresholdUsd.toFixed(2)} (+10%)`);

  // I1: ms timestamp + random 0-999 suffix — Date.now() alone collides on same-ms creates.
  const marketId = new anchor.BN(Date.now() * 1000 + Math.floor(Math.random() * 1000));
  const end = new anchor.BN(Math.floor(Date.now() / 1000) + 720); // +12 min
  const market = marketPda(creator.publicKey, marketId, programId);
  const log0 = logPagePda(market, programId, 0);

  console.log("\n--- create_market (fee 0) ---");
  const sig1 = await program.methods
    .createMarket(
      marketId,
      `Will SOL be above $${thresholdUsd.toFixed(2)} in 12 minutes? (paged-log proof)`,
      end,
      LIVE_FEED,
      new anchor.BN(threshold.toString()),
      0 // 0% fee: 1-share buys land exactly on the share price
    )
    .accounts({
      creator: creator.publicKey,
      market,
      auditLog: log0,
      feedAccount: LIVE_FEED,
      systemProgram: SystemProgram.programId,
    })
    .rpc();
  console.log("create sig:", sig1);
  console.log("market:", market.toBase58());
  console.log("audit log page 0:", log0.toBase58());

  // Fund 10 fresh buyers in ONE transaction (10 transfers) — 10
  // sequential funding txs would each burn a confirmation round-trip
  // on this flaky RPC.
  const buyers: Keypair[] = Array.from({ length: BUYERS }, () => Keypair.generate());
  // Process note (self-audit #2): persist buyer keypairs to a
  // recoverable file (chmod 600), same pattern as prove-m1m2-setup.ts.
  const statePath = path.join(__dirname, "proof-paged-log-state.json");
  fs.writeFileSync(
    statePath,
    JSON.stringify(
      {
        market: market.toBase58(),
        marketId: marketId.toString(),
        buyers: buyers.map((k, i) => ({ index: i, pubkey: k.publicKey.toBase58(), secret: Array.from(k.secretKey) })),
      },
      null,
      2
    )
  );
  fs.chmodSync(statePath, 0o600);
  console.log(`buyer keypairs saved to ${statePath} (mode 600)`);
  const fundTx = new anchor.web3.Transaction();
  for (const b of buyers) {
    fundTx.add(
      SystemProgram.transfer({
        fromPubkey: creator.publicKey,
        toPubkey: b.publicKey,
        lamports: FUND_PER_BUYER,
      })
    );
  }
  await provider.sendAndConfirm(fundTx);
  console.log(`\nbuyers funded: ${BUYERS} x 0.16 SOL (one tx)`);

  // Create the next log page when the current one is full. Returns the
  // fresh paged log. Tolerates a rival creation (page already exists).
  // NOTE: the buy that failed may have used a STALE page index while a
  // newer page already exists with room — then nothing is created.
  async function ensureNextPage(): Promise<PagedLog> {
    const fresh = await fetchPagedLog(program, market);
    if (fresh.currentPageEntryCount < MAX_AUDIT_ENTRIES) return fresh;
    const nextIndex = fresh.currentPageIndex + 1;
    const nextPda = logPagePda(market, programId, nextIndex);
    console.log(`page ${fresh.currentPageIndex} full — creating page ${nextIndex} (${nextPda.toBase58().slice(0, 8)}…)`);
    try {
      const sig = await program.methods
        .createAuditLogPage(marketId, nextIndex)
        .accounts({
          payer: creator.publicKey,
          market,
          prevPage: fresh.currentPagePda,
          newPage: nextPda,
          systemProgram: SystemProgram.programId,
        })
        .rpc();
      console.log("create page sig:", sig);
    } catch (e: any) {
      console.log("create page failed (may already exist):", String(e?.message ?? e).slice(0, 160));
    }
    const refetched = await fetchPagedLog(program, market);
    if (refetched.currentPageIndex < nextIndex) {
      throw new Error(`page ${nextIndex} still missing after create attempt`);
    }
    return refetched;
  }

  // One 1-share YES buy. Retries on AuditLogFull (creates the next
  // page first) and once on any other transient failure.
  async function buyOne(buyer: Keypair, wavePage: PagedLog): Promise<void> {
    let paged = wavePage;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await program.methods
          .buy(marketId, { yes: {} }, new anchor.BN(ONE_SHARE), paged.currentPageIndex)
          .accounts({
            buyer: buyer.publicKey,
            market,
            position: positionPda(market, buyer.publicKey, programId),
            auditLog: paged.currentPagePda,
            systemProgram: SystemProgram.programId,
          })
          .remainingAccounts(prevPageMeta(market, programId, paged.currentPageIndex))
          .signers([buyer])
          .rpc();
        return;
      } catch (e: any) {
        const msg = String(e?.message ?? e);
        if (msg.includes("6017") || msg.includes("AuditLogFull")) {
          paged = await ensureNextPage();
          continue;
        }
        if (attempt < 2) {
          console.log(`buy retry ${attempt + 1} for ${buyer.publicKey.toBase58().slice(0, 8)}: ${msg.slice(0, 120)}`);
          paged = await fetchPagedLog(program, market);
          await sleep(2000);
          continue;
        }
        throw e;
      }
    }
    throw new Error("buyOne exhausted retries");
  }

  // Waves of 10 parallel buys until 130 succeed.
  const buysPerBuyer = new Array(BUYERS).fill(0);
  let totalBuys = 0;
  for (let wave = 0; totalBuys < TOTAL_BUYS && wave < 25; wave++) {
    const paged = await fetchPagedLog(program, market);
    const active = buyers.map((b, i) => ({ b, i })).filter(({ i }) => buysPerBuyer[i] < BUYS_PER_BUYER);
    const results = await Promise.allSettled(active.map(({ b }) => buyOne(b, paged)));
    let waveOk = 0;
    results.forEach((r, k) => {
      if (r.status === "fulfilled") {
        buysPerBuyer[active[k].i]++;
        totalBuys++;
        waveOk++;
      } else {
        console.log(`wave ${wave} buy failed for buyer ${active[k].i}: ${String(r.reason?.message ?? r.reason).slice(0, 160)}`);
      }
    });
    const after = await fetchPagedLog(program, market);
    console.log(`wave ${wave}: +${waveOk} buys → ${totalBuys}/${TOTAL_BUYS} (pages=${after.pageCount}, entries=${after.entries.length})`);
  }
  if (totalBuys < TOTAL_BUYS) {
    throw new Error(`only ${totalBuys}/${TOTAL_BUYS} buys landed — aborting proof`);
  }

  const paged = await fetchPagedLog(program, market);
  const page0: any = await program.account.auditLog.fetch(logPagePda(market, programId, 0));
  const page1: any = await program.account.auditLog.fetch(logPagePda(market, programId, 1));
  console.log(`\n--- page counts after ${TOTAL_BUYS} buys ---`);
  console.log(`page 0 entries: ${page0.entryCount.toString()} (expected 128)`);
  console.log(`page 1 entries: ${page1.entryCount.toString()} (expected ${TOTAL_BUYS - 127})`);
  console.log(`total entries: ${paged.entries.length} (expected ${1 + TOTAL_BUYS})`);
  const seqs = paged.entries.map((e: any) => e.seq.toNumber()).sort((a: number, b: number) => a - b);
  const seqOk = seqs.every((s: number, i: number) => s === i);
  console.log("sequence gapless 0..n-1:", seqOk);
  if (page0.entryCount.toNumber() !== 128 || !seqOk) {
    throw new Error("page counts / sequence check failed — aborting proof");
  }
  console.log("PAGED LOG PROVEN ON-CHAIN: 131 entries across 2 pages.");

  // Wait for the end, then resolve + sweep.
  const waitMs = (end.toNumber() - Math.floor(Date.now() / 1000)) * 1000 + 10_000;
  console.log(`\n--- waiting for market end (~${Math.round(waitMs / 1000)}s) ---`);
  await sleep(waitMs);

  console.log("\n--- resolve ---");
  const pagedBeforeResolve = await fetchPagedLog(program, market);
  const sigResolve = await program.methods
    .resolve(marketId, pagedBeforeResolve.currentPageIndex)
    .accounts({
      caller: creator.publicKey,
      market,
      pythFeed: LIVE_FEED, compositeFeed: compositeFeedPda(market, programId), quoteFeedAccount: LIVE_FEED,
      auditLog: pagedBeforeResolve.currentPagePda,
    })
    .remainingAccounts(prevPageMeta(market, programId, pagedBeforeResolve.currentPageIndex))
    .rpc();
  console.log("resolve sig:", sigResolve);
  const mAfter: any = await program.account.market.fetch(market);
  console.log("status:", JSON.stringify(mAfter.status));
  if (!("resolvedNo" in mAfter.status)) {
    throw new Error("expected NO to win (threshold was +10%) — resolve outcome unexpected, aborting sweep");
  }

  console.log("\n--- sweep_no_winner (YES pool has no winners) ---");
  const pagedBeforeSweep = await fetchPagedLog(program, market);
  const balanceBeforeSweep = await connection.getBalance(creator.publicKey);
  const sigSweep = await program.methods
    .sweepNoWinner(marketId, pagedBeforeSweep.currentPageIndex)
    .accounts({
      authority: creator.publicKey,
      market,
      auditLog: pagedBeforeSweep.currentPagePda,
    })
    .remainingAccounts(prevPageMeta(market, programId, pagedBeforeSweep.currentPageIndex))
    .rpc();
  console.log("sweep sig:", sigSweep);
  await sleep(3000);
  const mFinal: any = await program.account.market.fetch(market);
  const balanceAfterSweep = await connection.getBalance(creator.publicKey);
  const pagedFinal = await fetchPagedLog(program, market);
  console.log("pools after sweep: YES", mFinal.yesPool.toString(), "NO", mFinal.noPool.toString());
  console.log("totalPaidOut:", mFinal.totalPaidOut.toString(), "(expected 1300000000)");
  console.log("total entries:", pagedFinal.entries.length, "pages:", pagedFinal.pageCount);
  console.log("creator balance change (sweep):", (balanceAfterSweep - balanceBeforeSweep) / LAMPORTS_PER_SOL, "SOL");
  console.log("creator balance overall:", balanceAfterSweep / LAMPORTS_PER_SOL, "SOL (was", creatorBalanceBefore / LAMPORTS_PER_SOL, "SOL)");
  if (mFinal.yesPool.toString() !== "0" || mFinal.noPool.toString() !== "0") {
    throw new Error("pools are NOT zero after sweep — verification failed");
  }
  if (mFinal.totalPaidOut.toString() !== "1300000000") {
    throw new Error("totalPaidOut is not 1.3 SOL — verification failed");
  }
  console.log("\nLIVE >128 PROOF COMPLETE: market with 131 log entries resolved + swept normally.");
  console.log("market:", market.toBase58());
  console.log("explorer: https://explorer.solana.com/address/" + market.toBase58() + "?cluster=devnet");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
