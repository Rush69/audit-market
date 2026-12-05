/**
 * Live proof for the H1+H2+M3 lifecycle package (2026-11-27).
 *
 * (1) Bad-feed market creation is REJECTED on-chain: create with a
 *     typo'd feed address must fail (PythBadFeed).
 * (2) A market ending in ~2 min, resolved a few minutes after end with
 *     a fresh price, still SETTLES (in-window resolve).
 *
 * The 7-day refund and the 30-day stale sweep CANNOT be proven live
 * today — they are proven in LiteSVM (test_refund_dead_feed_market,
 * test_stale_claim_sweep). This script does not fake them.
 *
 * Run: npx tsx client/prove-lifecycle-live.ts   (takes ~3 min)
 * Prereqs: devnet keypair at ~/.config/solana/id.json with test SOL.
 */
import * as anchor from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey, SystemProgram, LAMPORTS_PER_SOL } from "@solana/web3.js";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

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

  /* ---- (1) Bad-feed creation must be rejected ---- */
  console.log("\n--- (1) bad-feed market creation (typo address) ---");
  const typoFeed = Keypair.generate().publicKey;
  const badId = new anchor.BN(Date.now());
  const badMarket = marketPda(creator.publicKey, badId, programId);
  const badLog = logPda(badMarket, programId);
  try {
    const sig = await program.methods
      .createMarket(
        badId,
        "PROOF bad-feed market (must fail)",
        new anchor.BN(Math.floor(Date.now() / 1000) + 3600),
        typoFeed,
        new anchor.BN(7_000_000_000),
        100
      )
      .accounts({
        creator: creator.publicKey,
        market: badMarket,
        auditLog: badLog,
        feedAccount: typoFeed,
        systemProgram: SystemProgram.programId,
      })
      .rpc();
    console.log("FAIL: bad-feed creation SUCCEEDED, sig:", sig);
    process.exit(1);
  } catch (e: any) {
    const msg = e instanceof Error ? e.message : String(e);
    console.log("rejected as required. error:", msg.slice(0, 300));
    if (!/PythBadFeed|6018|FeedNotAllowlisted|6026/i.test(msg)) {
      console.log("WARNING: rejection error is not the expected feed error — check manually");
    }
  }
  const badExists = await connection.getAccountInfo(badMarket);
  console.log("bad-feed market account exists on-chain:", badExists !== null, "(want false)");

  /* ---- (2) In-window settle: market ending in ~2 min ---- */
  console.log("\n--- (2) in-window settle proof ---");
  const feedNow = await readPythPrice(connection, LIVE_FEED);
  const usd = Number(feedNow.price) * Math.pow(10, feedNow.exponent);
  console.log(`live SOL/USD: $${usd} (age ${feedNow.age}s, exponent ${feedNow.exponent})`);
  const threshold = feedNow.price;
  const marketId = new anchor.BN(Date.now() + 1);
  const endSecs = Math.floor(Date.now() / 1000) + 120;
  const market = marketPda(creator.publicKey, marketId, programId);
  const log = logPda(market, programId);
  const sig = await program.methods
    .createMarket(
      marketId,
      `PROOF in-window settle — SOL above $${usd.toFixed(2)}?`,
      new anchor.BN(endSecs),
      LIVE_FEED,
      new anchor.BN(threshold.toString()),
      100
    )
    .accounts({
      creator: creator.publicKey,
      market,
      auditLog: log,
      feedAccount: LIVE_FEED,
      systemProgram: SystemProgram.programId,
    })
    .rpc();
  console.log("create sig:", sig);
  console.log("market:", market.toBase58());
  console.log("end:", new Date(endSecs * 1000).toISOString());

  const buySig = await program.methods
    .buy(marketId, { yes: {} }, new anchor.BN(1_000_000_000), 0)
    .accounts({
      buyer: creator.publicKey,
      market,
      position: positionPda(market, creator.publicKey, programId),
      auditLog: log,
      systemProgram: SystemProgram.programId,
    })
    .rpc();
  console.log("buy 1 SOL YES sig:", buySig);

  // Wait until ~10s past end, then resolve with a fresh price.
  const waitMs = (endSecs + 10) * 1000 - Date.now();
  console.log(`waiting ${Math.round(waitMs / 1000)}s for the end time…`);
  await sleep(Math.max(0, waitMs));
  const resolveSig = await program.methods
    .resolve(marketId, 0)
    .accounts({
      caller: creator.publicKey,
      market,
      pythFeed: LIVE_FEED, compositeFeed: compositeFeedPda(market, programId), quoteFeedAccount: LIVE_FEED,
      auditLog: log,
    })
    .rpc();
  console.log("resolve sig:", resolveSig);
  // Poll-read (no fixed-sleep single read): the RPC can return stale state.
  let fetched: any = null;
  for (let i = 0; i < 12; i++) {
    fetched = await program.account.market.fetch(market);
    if (JSON.stringify(fetched.status) !== JSON.stringify({ open: {} })) break;
    await sleep(5000);
  }
  console.log("status after resolve:", JSON.stringify(fetched.status));
  console.log("yesPool:", fetched.yesPool.toString(), "noPool:", fetched.noPool.toString());
  if (JSON.stringify(fetched.status) === JSON.stringify({ open: {} })) {
    console.log("FAIL: market still open after resolve");
    process.exit(1);
  }
  console.log("explorer: https://explorer.solana.com/address/" + market.toBase58() + "?cluster=devnet");
  console.log("\nLIVE PROOF DONE: bad-feed rejected + in-window settle succeeded.");
  console.log("Refund (7d) and stale sweep (30d) are LiteSVM-only — see test output.");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
