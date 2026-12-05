/**
 * Staged demo-market driver for the VeriOdds hackathon video (Dec 2026).
 *
 * One step per invocation so the app can be screen-recorded between steps:
 *   npx tsx drive-market.ts create     — create SOL/USD market, end +4 min,
 *                                         threshold 0.5% below live Pyth price,
 *                                         fee 1%. Creator seeds 10/10.
 *   npx tsx drive-market.ts buy-yes   — creator buys 1 SOL YES.
 *   npx tsx drive-market.ts resolve   — resolve after end (Pyth settlement).
 *   npx tsx drive-market.ts claim     — creator claims winning side + collects fees.
 *   npx tsx drive-market.ts status    — print market/position/log state.
 *
 * Wallet: demo-video/demo-wallet.json (FRESH throwaway, airdrop only).
 * NEVER Rico's creator keypair (~/.config/solana/id.json) or his main wallet.
 * State: demo-video/state.json (market address, marketId, end, threshold, sigs).
 *
 * Mirrors prove-feature-c-live.ts (same PDAs, same confirm fallback for the
 * flaky devnet RPC through this VM's egress proxy). Buy is 1 SOL YES only:
 * at 1% fee the net must be whole shares (1 SOL -> 99 shares); 0.5 SOL
 * would net 49.5 shares and fail. Total budget ~1.3 SOL (create 0.27 + buy 1.0).
 */
import * as anchor from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey, SystemProgram, LAMPORTS_PER_SOL } from "@solana/web3.js";
import * as fs from "fs";
import * as path from "path";

const RPC_URL = process.env.RPC_URL ?? "https://api.devnet.solana.com";
const LIVE_FEED = new PublicKey("7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE");
const RECEIVER_PROGRAM = new PublicKey("rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ");
const DIR = path.join(__dirname, "..", "..", "demo-video");
const WALLET_PATH = path.join(DIR, "demo-wallet.json");
const STATE_PATH = path.join(DIR, "state.json");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
function fail(msg: string): never { console.error("FAIL:", msg); process.exit(1); }

function marketPda(authority: PublicKey, marketId: anchor.BN, programId: PublicKey) {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("market"), authority.toBuffer(), marketId.toArrayLike(Buffer, "le", 8)], programId)[0];
}
function logPda(market: PublicKey, programId: PublicKey) {
  return PublicKey.findProgramAddressSync([Buffer.from("audit_log"), market.toBuffer()], programId)[0];
}
function positionPda(market: PublicKey, owner: PublicKey, programId: PublicKey) {
  return PublicKey.findProgramAddressSync([Buffer.from("position"), market.toBuffer(), owner.toBuffer()], programId)[0];
}
function compositeFeedPda(market: PublicKey, programId: PublicKey) {
  return PublicKey.findProgramAddressSync([Buffer.from("composite_feed"), market.toBuffer()], programId)[0];
}
function authorityRecordPda(market: PublicKey, programId: PublicKey) {
  return PublicKey.findProgramAddressSync([Buffer.from("authority_record"), market.toBuffer()], programId)[0];
}

async function readPythPrice(connection: Connection, feed: PublicKey) {
  const ai = await connection.getAccountInfo(feed);
  if (!ai) throw new Error("SOL/USD feed account not found");
  if (!ai.owner.equals(RECEIVER_PROGRAM)) throw new Error("feed not owned by Pyth receiver");
  const data = ai.data;
  if (data.subarray(0, 8).toString("hex") !== "22f123639d7ef4cd") throw new Error("feed is not a PriceUpdateV2 account");
  const price = data.readBigInt64LE(73);
  const exponent = data.readInt32LE(89);
  const publishTime = data.readBigInt64LE(93);
  const age = Math.floor(Date.now() / 1000) - Number(publishTime);
  return { price, exponent, age };
}

async function main() {
  const step = process.argv[2];
  if (!["create", "buy-yes", "resolve", "claim", "status"].includes(step)) {
    fail("usage: drive-market.ts <create|buy-yes|resolve|claim|status>");
  }
  const secret = JSON.parse(fs.readFileSync(WALLET_PATH, "utf-8"));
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
        try { s = (await connection.getSignatureStatus(sig, { searchTransactionHistory: true }))?.value ?? null; } catch { s = null; }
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
  const idl = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "target", "idl", "audit_market.json"), "utf-8"));
  const program: any = new anchor.Program(idl, provider);
  const programId = program.programId;
  console.log("program:", programId.toBase58());
  console.log("demo wallet:", creator.publicKey.toBase58());
  console.log("balance:", (await connection.getBalance(creator.publicKey)) / LAMPORTS_PER_SOL, "SOL");

  // No-WS sender: Node's WebSocket client bypasses the egress proxy and its
  // TLS handshake fails at the middlebox (EPROTO wrong version number), so
  // Anchor's sendAndConfirm hangs ~3 min per tx. sendRawTransaction +
  // getSignatureStatus polling are plain HTTPS and confirm in seconds.
  async function sendNoWs(builder: any): Promise<string> {
    const tx = await builder.transaction();
    tx.feePayer = creator.publicKey;
    tx.recentBlockhash = (await connection.getLatestBlockhash("confirmed")).blockhash;
    const signed = await wallet.signTransaction(tx);
    const sig = await connection.sendRawTransaction(signed.serialize(), { skipPreflight: false });
    console.log("sent:", sig);
    for (let i = 0; i < 60; i++) {
      let v: any = null;
      try { v = (await connection.getSignatureStatus(sig, { searchTransactionHistory: true }))?.value ?? null; } catch { v = null; }
      if (v && (v.confirmationStatus === "confirmed" || v.confirmationStatus === "finalized")) {
        if (v.err) throw new Error(`tx failed on-chain: ${JSON.stringify(v.err)}`);
        console.log(`confirmed (${v.confirmationStatus})`);
        return sig;
      }
      await sleep(5000);
    }
    throw new Error(`tx ${sig} not confirmed after 5 min (may still have landed — check on-chain)`);
  }

  const loadState = () => JSON.parse(fs.readFileSync(STATE_PATH, "utf-8"));
  const saveState = (s: any) => fs.writeFileSync(STATE_PATH, JSON.stringify(s, null, 2));

  if (step === "create") {
    const feedNow = await readPythPrice(connection, LIVE_FEED);
    const liveUsd = Number(feedNow.price) * Math.pow(10, feedNow.exponent);
    console.log(`live SOL/USD (Pyth): $${liveUsd} (age ${feedNow.age}s)`);
    // Threshold 0.5% below live, rounded to cents — inside the ±1% rule.
    const thresholdUsd = Math.round(liveUsd * 0.995 * 100) / 100;
    const threshold = BigInt(Math.round(thresholdUsd * Math.pow(10, -feedNow.exponent)));
    console.log(`threshold: $${thresholdUsd} (raw ${threshold})`);
    const marketId = new anchor.BN(Date.now() * 1000 + Math.floor(Math.random() * 1000));
    const end = new anchor.BN(Math.floor(Date.now() / 1000) + 600); // 10-minute window (recording needs slack)
    const market = marketPda(creator.publicKey, marketId, programId);
    const log = logPda(market, programId);
    const creatorPosition = positionPda(market, creator.publicKey, programId);
    const sig = await sendNoWs(program.methods
      .createMarket(
        marketId,
        `Will SOL be above $${thresholdUsd.toFixed(2)} in 10 minutes? (Hackathon demo)`,
        end, LIVE_FEED, new anchor.BN(threshold.toString()), 100)
      .accounts({ creator: creator.publicKey, market, auditLog: log, position: creatorPosition, feedAccount: LIVE_FEED, systemProgram: SystemProgram.programId }));
    console.log("create sig:", sig);
    console.log("market:", market.toBase58());
    const pos: any = await program.account.position.fetch(creatorPosition);
    console.log("seed position: yes", pos.yesShares.toString(), "no", pos.noShares.toString());
    if (pos.yesShares.toString() !== "10" || pos.noShares.toString() !== "10") fail("seed is not 10/10");
    saveState({ market: market.toBase58(), marketId: marketId.toString(), end: end.toNumber(), thresholdUsd, sigs: { create: sig } });
    console.log("CREATE OK — state saved. Market ends in ~4 min.");
    return;
  }

  const st = loadState();
  const marketId = new anchor.BN(st.marketId);
  const market = new PublicKey(st.market);
  const log = logPda(market, programId);
  const creatorPosition = positionPda(market, creator.publicKey, programId);

  if (step === "buy-yes") {
    const sig = await sendNoWs(program.methods
      .buy(marketId, { yes: {} }, new anchor.BN(1 * LAMPORTS_PER_SOL), 0)
      .accounts({ buyer: creator.publicKey, market, position: creatorPosition, auditLog: log, systemProgram: SystemProgram.programId }));
    console.log("buy YES 1 SOL sig:", sig);
    const m: any = await program.account.market.fetch(market);
    console.log("pools: YES", m.yesPool.toString(), "NO", m.noPool.toString(), "fees", m.feesCollected.toString());
    st.sigs.buyYes = sig; saveState(st);
    console.log("BUY OK");
    return;
  }

  if (step === "resolve") {
    const now = Math.floor(Date.now() / 1000);
    if (now < st.end) console.log(`market ends in ${st.end - now}s — resolve will fail until then`);
    const feedNow = await readPythPrice(connection, LIVE_FEED);
    console.log(`price at resolve: $${Number(feedNow.price) * Math.pow(10, feedNow.exponent)} (age ${feedNow.age}s), threshold $${st.thresholdUsd}`);
    const sig = await sendNoWs(program.methods
      .resolve(marketId, 0)
      .accounts({ caller: creator.publicKey, market, pythFeed: LIVE_FEED, compositeFeed: compositeFeedPda(market, programId), quoteFeedAccount: LIVE_FEED, auditLog: log }));
    console.log("resolve sig:", sig);
    const m: any = await program.account.market.fetch(market);
    const outcome = "resolvedYes" in m.status ? "YES" : "resolvedNo" in m.status ? "NO" : JSON.stringify(m.status);
    console.log("outcome:", outcome);
    st.sigs.resolve = sig; st.outcome = outcome; saveState(st);
    console.log("RESOLVE OK — outcome:", outcome);
    return;
  }

  if (step === "claim") {
    const sigClaim = await sendNoWs(program.methods
      .claim(marketId, 0)
      .accounts({ claimer: creator.publicKey, market, position: creatorPosition, auditLog: log }));
    console.log("claim sig:", sigClaim);
    const sigFees = await sendNoWs(program.methods
      .collectFees(marketId, 0)
      .accounts({ authority: creator.publicKey, market, authorityRecord: authorityRecordPda(market, programId), auditLog: log }));
    console.log("collect fees sig:", sigFees);
    const m: any = await program.account.market.fetch(market);
    console.log("final: pools", m.yesPool.toString(), "/", m.noPool.toString(), "fees", m.feesCollected.toString(), "paidOut", m.totalPaidOut.toString());
    const logFinal: any = await program.account.auditLog.fetch(log);
    console.log("log kinds:", JSON.stringify(logFinal.entries.map((e: any) => e.kind)), "entries:", logFinal.entryCount.toString());
    st.sigs.claim = sigClaim; st.sigs.collectFees = sigFees; saveState(st);
    console.log("CLAIM OK");
    return;
  }

  if (step === "status") {
    const m: any = await program.account.market.fetch(market);
    const pos: any = await program.account.position.fetch(creatorPosition);
    const logFinal: any = await program.account.auditLog.fetch(log);
    console.log("status:", JSON.stringify(m.status), "| pools YES", m.yesPool.toString(), "NO", m.noPool.toString(),
      "| fees", m.feesCollected.toString(), "| paidOut", m.totalPaidOut.toString());
    console.log("creator position: yes", pos.yesShares.toString(), "no", pos.noShares.toString(), "claimed", pos.claimed);
    console.log("log kinds:", JSON.stringify(logFinal.entries.map((e: any) => e.kind)), "entries:", logFinal.entryCount.toString());
    console.log("ends in:", st.end - Math.floor(Date.now() / 1000), "s | threshold $", st.thresholdUsd, "| outcome:", st.outcome ?? "unresolved");
    return;
  }
}

main().catch((e) => { console.error("DRIVER FAILED:", e.message ?? e); process.exit(1); });
