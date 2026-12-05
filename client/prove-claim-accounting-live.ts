/**
 * Live proof for the M1+M2 claim-accounting fix (2026-11-27).
 *
 * M1: a 2+ winner market must still reconcile MID-settlement — after
 * the first winner claims, the pools must show only what is left
 * (decremented by the payout), and gross = pools + fees + payouts +
 * fees withdrawn must hold. Before the fix the pools stayed full and
 * the app showed "Log does not reconcile" on the honest market.
 *
 * M2: the final claim's integer-division dust must be VISIBLE — a
 * kind-9 (DustToFees) entry in the log, booked to fees_collected.
 * Before the fix the dust was booked silently and the app's fee check
 * failed on every correct multi-winner market.
 *
 * Design (cheap, fee 0 so the numbers are exact): 3 YES winners +
 * 4 NO buyers, 0.01 SOL (1 share) each, distributable 70,000,000.
 * - YES wins: each winner gets floor(70,000,000 / 3) = 23,333,333;
 *   final claim leaves exactly 1 lamport of dust (kind 9).
 * - NO wins: each winner gets 17,500,000 exactly; no dust — M1
 *   still proves, M2 stays LiteSVM-only (test_final_claim_dust_logged).
 * Threshold is set 0.5% below the live price so YES is the likely
 * winner. After the proof, winners' leftover balances are sent back
 * to the creator; only position rents (~0.0015 SOL each, positions
 * are never closed) stay stranded — devnet only.
 *
 * Run: npx tsx client/prove-claim-accounting-live.ts   (takes ~4 min)
 * Prereqs: devnet keypair at ~/.config/solana/id.json with test SOL.
 */
import * as anchor from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey, SystemProgram, LAMPORTS_PER_SOL } from "@solana/web3.js";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { fetchPagedLog } from "./paged-log";

const RPC_URL = process.env.RPC_URL ?? "https://api.devnet.solana.com";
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

async function readPythPrice(connection: Connection, feed: PublicKey) {
  const ai = await connection.getAccountInfo(feed);
  if (!ai) throw new Error("SOL/USD feed account not found");
  if (!ai.owner.equals(RECEIVER_PROGRAM)) throw new Error("feed not owned by Pyth receiver");
  const data = ai.data;
  const price = data.readBigInt64LE(73);
  const exponent = data.readInt32LE(89);
  const publishTime = data.readBigInt64LE(93);
  const age = Math.floor(Date.now() / 1000) - Number(publishTime);
  return { price, exponent, age };
}

function assertIdentity(tag: string, m: any, log: any) {
  let gross = 0, feesAccrued = 0, dust = 0, paidOut = 0, withdrawn = 0;
  for (const e of log.entries) {
    const amount = e.amount.toNumber();
    if (e.kind === 1) { gross += amount; feesAccrued += Math.floor((amount * m.feeBps) / 10000); }
    else if (e.kind === 3 || e.kind === 5 || e.kind === 7 || e.kind === 8) paidOut += amount;
    else if (e.kind === 4) withdrawn += amount;
    else if (e.kind === 9) dust += amount;
  }
  const pools = m.yesPool.toNumber() + m.noPool.toNumber();
  const feesHeld = m.feesCollected.toNumber();
  const paidOutOnChain = m.totalPaidOut.toNumber();
  const seqs = log.entries.map((e: any) => e.seq.toNumber()).sort((a: number, b: number) => a - b);
  const seqOk = seqs.every((s: number, i: number) => s === i);
  const ok =
    gross === pools + feesHeld + paidOutOnChain + withdrawn &&
    paidOut === paidOutOnChain &&
    feesAccrued + dust === feesHeld + withdrawn &&
    seqOk;
  console.log(
    `[${tag}] gross=${gross} pools=${pools} feesHeld=${feesHeld} paidOut=${paidOutOnChain} ` +
    `withdrawn=${withdrawn} dust=${dust} logPaid=${paidOut} seqOk=${seqOk} => ${ok ? "RECONCILES" : "FAIL"}`
  );
  if (!ok) throw new Error(`identity failed at ${tag}`);
  return { gross, pools, feesHeld, paidOut: paidOutOnChain, dust };
}

async function main() {
  const keypairPath = path.join(os.homedir(), ".config", "solana", "id.json");
  const secret = JSON.parse(fs.readFileSync(keypairPath, "utf-8"));
  const creator = Keypair.fromSecretKey(Uint8Array.from(secret));

  const connection = new Connection(RPC_URL, { commitment: "confirmed", confirmTransactionInitialTimeout: 120_000 });
  const wallet = new anchor.Wallet(creator);
  const provider = new anchor.AnchorProvider(connection, wallet, { commitment: "confirmed" });
  anchor.setProvider(provider);

  // Devnet RPC confirmation flakes through this VM's egress proxy:
  // on timeout, poll getSignatureStatus instead of assuming failure.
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

  // --- create the proof market: fee 0, end in ~150s, threshold 0.5% below live ---
  const feedNow = await readPythPrice(connection, LIVE_FEED);
  const usd = Number(feedNow.price) * Math.pow(10, feedNow.exponent);
  const threshold = (feedNow.price * 995n) / 1000n;
  const thresholdUsd = Number(threshold) * Math.pow(10, feedNow.exponent);
  console.log(`live SOL/USD: $${usd} (age ${feedNow.age}s); threshold $${thresholdUsd.toFixed(2)}`);
  const marketId = new anchor.BN(Date.now() + 2);
  const endSecs = Math.floor(Date.now() / 1000) + 150;
  const market = marketPda(creator.publicKey, marketId, programId);
  const log = logPda(market, programId);
  const createSig = await program.methods
    .createMarket(
      marketId,
      `PROOF M1+M2 — SOL above $${thresholdUsd.toFixed(2)}?`,
      new anchor.BN(endSecs),
      LIVE_FEED,
      new anchor.BN(threshold.toString()),
      0
    )
    .accounts({
      creator: creator.publicKey,
      market,
      auditLog: log,
      feedAccount: LIVE_FEED,
      systemProgram: SystemProgram.programId,
    })
    .rpc();
  console.log("create sig:", createSig);
  console.log("market:", market.toBase58());
  console.log("end:", new Date(endSecs * 1000).toISOString());

  // --- buyers: creator YES+NO, B+C YES, D+E+F NO (0.01 SOL = 1 share each, fee 0) ---
  const fresh: Keypair[] = [Keypair.generate(), Keypair.generate(), Keypair.generate(), Keypair.generate(), Keypair.generate()];
  const [buyerB, buyerC, buyerD, buyerE, buyerF] = fresh;
  // Process note (self-audit #2): persist buyer keypairs to a
  // recoverable file (chmod 600), same pattern as prove-m1m2-setup.ts.
  const statePath = path.join(__dirname, "proof-claim-accounting-state.json");
  fs.writeFileSync(
    statePath,
    JSON.stringify(
      {
        market: market.toBase58(),
        marketId: marketId.toString(),
        buyers: fresh.map((k, i) => ({ label: ["B", "C", "D", "E", "F"][i], pubkey: k.publicKey.toBase58(), secret: Array.from(k.secretKey) })),
      },
      null,
      2
    )
  );
  fs.chmodSync(statePath, 0o600);
  console.log(`buyer keypairs saved to ${statePath} (mode 600)`);
  for (const b of fresh) {
    const sig = await connection.sendTransaction(
      new anchor.web3.Transaction().add(
        SystemProgram.transfer({ fromPubkey: creator.publicKey, toPubkey: b.publicKey, lamports: 13_000_000 })
      ),
      [creator]
    );
    console.log(`funded ${b.publicKey.toBase58().slice(0, 8)}… 0.013 SOL, sig ${sig.slice(0, 12)}…`);
    await sleep(2000);
  }

  async function buy(buyer: Keypair, side: "yes" | "no") {
    const sig = await program.methods
      .buy(marketId, side === "yes" ? { yes: {} } : { no: {} }, new anchor.BN(10_000_000), 0)
      .accounts({
        buyer: buyer.publicKey,
        market,
        position: positionPda(market, buyer.publicKey, programId),
        auditLog: log,
        systemProgram: SystemProgram.programId,
      })
      .signers([buyer])
      .rpc();
    console.log(`buy ${side} 0.01 SOL by ${buyer.publicKey.toBase58().slice(0, 8)}… sig ${sig.slice(0, 12)}…`);
    return sig;
  }
  await buy(creator, "yes");
  await buy(creator, "no");
  await buy(buyerB, "yes");
  await buy(buyerC, "yes");
  await buy(buyerD, "no");
  await buy(buyerE, "no");
  await buy(buyerF, "no");

  let m: any = await program.account.market.fetch(market);
  console.log(`pools before resolve: yes=${m.yesPool.toString()} no=${m.noPool.toString()} (want 30,000,000 / 40,000,000)`);

  // --- wait past end, resolve ---
  const waitMs = (endSecs + 10) * 1000 - Date.now();
  console.log(`waiting ${Math.round(waitMs / 1000)}s for the end time…`);
  await sleep(Math.max(0, waitMs));
  const resolveSig = await program.methods
    .resolve(marketId, 0)
    .accounts({ caller: creator.publicKey, market, pythFeed: LIVE_FEED, compositeFeed: compositeFeedPda(market, programId), quoteFeedAccount: LIVE_FEED, auditLog: log })
    .rpc();
  console.log("resolve sig:", resolveSig);
  for (let i = 0; i < 12; i++) {
    m = await program.account.market.fetch(market);
    if (JSON.stringify(m.status) !== JSON.stringify({ open: {} })) break;
    await sleep(5000);
  }
  const winner = JSON.stringify(m.status);
  console.log("status after resolve:", winner);
  if (winner === JSON.stringify({ open: {} })) throw new Error("market still open after resolve");
  const yesWon = winner === JSON.stringify({ resolvedYes: {} });
  console.log(yesWon ? "YES won — 3 winners, dust 1 expected at the final claim" : "NO won — 4 winners, exact split, no dust (M2 stays LiteSVM-only)");

  // --- M1: claim by ONE winner only, then verify mid-settlement ---
  async function claim(claimer: Keypair) {
    const sig = await program.methods
      .claim(marketId, 0)
      .accounts({
        claimer: claimer.publicKey,
        market,
        position: positionPda(market, claimer.publicKey, programId),
        auditLog: log,
      })
      .signers([claimer])
      .rpc();
    console.log(`claim by ${claimer.publicKey.toBase58().slice(0, 8)}… sig ${sig.slice(0, 12)}…`);
    return sig;
  }
  const winners = yesWon ? [creator, buyerB, buyerC] : [creator, buyerD, buyerE, buyerF];
  await claim(winners[0]);
  await sleep(3000);
  m = await program.account.market.fetch(market);
  let paged: any = await fetchPagedLog(program, market);
  const mid = assertIdentity("M1 mid-settlement (1 of " + winners.length + " claimed)", m, paged);
  const expectedPayout = yesWon ? 23_333_333 : 17_500_000;
  if (mid.paidOut !== expectedPayout) throw new Error(`first payout ${mid.paidOut} != expected ${expectedPayout}`);
  if (mid.pools !== 70_000_000 - expectedPayout) throw new Error(`pools ${mid.pools} not decremented by the payout`);

  // --- remaining winners claim; M2 dust check if YES won ---
  for (const w of winners.slice(1)) await claim(w);
  await sleep(3000);
  m = await program.account.market.fetch(market);
  paged = await fetchPagedLog(program, market);
  const fin = assertIdentity("final (all claimed)", m, paged);
  const kinds = paged.entries.map((e: any) => e.kind);
  console.log("log kinds:", JSON.stringify(kinds));
  if (yesWon) {
    if (fin.dust !== 1) throw new Error(`dust ${fin.dust} != 1 — M2 NOT proven live`);
    if (!kinds.includes(9)) throw new Error("no kind-9 entry in the log");
    console.log("M2 PROVEN LIVE: kind-9 dust entry, amount 1, fees_collected = 1");
  } else {
    console.log("NO won: exact split, dust 0 as designed — M2 proven in LiteSVM only");
  }
  if (m.yesPool.toNumber() !== 0 || m.noPool.toNumber() !== 0) throw new Error("pools not zero after all claims");

  // --- return fresh buyers' leftover balances to the creator ---
  for (const b of fresh) {
    const bal = await connection.getBalance(b.publicKey);
    if (bal > 10_000) {
      const sig = await connection.sendTransaction(
        new anchor.web3.Transaction().add(
          SystemProgram.transfer({ fromPubkey: b.publicKey, toPubkey: creator.publicKey, lamports: bal - 5_000 })
        ),
        [b]
      );
      console.log(`returned ${(bal - 5_000) / LAMPORTS_PER_SOL} SOL from ${b.publicKey.toBase58().slice(0, 8)}… sig ${sig.slice(0, 12)}…`);
      await sleep(1500);
    } else {
      console.log(`fresh buyer ${b.publicKey.toBase58().slice(0, 8)}… balance ${bal} — nothing to return`);
    }
  }
  console.log("creator balance now:", (await connection.getBalance(creator.publicKey)) / LAMPORTS_PER_SOL, "SOL");
  console.log("explorer: https://explorer.solana.com/address/" + market.toBase58() + "?cluster=devnet");
  console.log("\nLIVE PROOF DONE: M1 mid-settlement reconcile" + (yesWon ? " + M2 dust logged live." : "."));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
