/**
 * Finish the H4 sweep-UI live proof with NO websockets.
 *
 * The first attempt (prove-sweep-ui.ts) created its market but its
 * `.rpc()` confirmation hung on the broken devnet websocket and the
 * 420s shell timeout killed it before the buy — leaving an orphaned
 * open market (GJtMnh44aSNr8r6VReGNF2u2joCxU1kp8DSGccM6PkaN, 0 buys,
 * already ended, harmless). That market can no longer be bought, so
 * this script creates a FRESH market and drives it end-to-end with
 * raw send + getSignatureStatus polling only (the finish-proof-live.ts
 * pattern that works through this VM's egress proxy).
 *
 * Flow: create (2-min end, threshold 2% above live SOL) → buy YES
 * 1 SOL → wait past end → resolve. NO is near-certain to win, so the
 * 0.99 SOL YES pool becomes winnerless and sweepable — the state the
 * new "Sweep pool to creator" button is built for. Does NOT sweep.
 *
 * Run: npx tsx client/finish-sweep-ui.ts   (takes ~3 min)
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
  return PublicKey.findProgramAddressSync([Buffer.from("audit_log"), market.toBuffer()], programId)[0];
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

/** Send a built tx by RPC only (no websocket) and poll its status. */
async function sendAndPoll(
  connection: Connection,
  tx: anchor.web3.Transaction,
  signer: Keypair,
  label: string
): Promise<string> {
  const sig = await connection.sendTransaction(tx, [signer], { skipPreflight: false });
  console.log(`${label} sent: ${sig}`);
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    let s: any = null;
    try {
      s = (await connection.getSignatureStatus(sig, { searchTransactionHistory: true }))?.value ?? null;
    } catch {
      s = null;
    }
    if (s) {
      if (s.err) throw new Error(`${label} failed on-chain: ${JSON.stringify(s.err)}`);
      if (s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized") {
        console.log(`${label} confirmed (${s.confirmationStatus})`);
        return sig;
      }
    }
    await sleep(2000);
  }
  throw new Error(`${label} confirmation timed out for ${sig} — check the explorer before retrying`);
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
  const connection = new Connection(RPC_URL, { commitment: "confirmed" });
  const provider = new anchor.AnchorProvider(connection, new anchor.Wallet(creator), { commitment: "confirmed" });
  const idl = JSON.parse(
    fs.readFileSync(path.join(__dirname, "..", "target", "idl", "audit_market.json"), "utf-8")
  );
  const program: any = new anchor.Program(idl, provider);
  const programId = program.programId;
  console.log("program:", programId.toBase58());
  console.log("creator balance:", (await connection.getBalance(creator.publicKey)) / LAMPORTS_PER_SOL, "SOL");

  const feedNow = await readPythPrice(connection, LIVE_FEED);
  const liveUsd = Number(feedNow.price) * Math.pow(10, feedNow.exponent);
  const thresholdRaw = (feedNow.price * 102n) / 100n;
  const thresholdUsd = Number(thresholdRaw) * Math.pow(10, feedNow.exponent);
  console.log(`live SOL/USD: $${liveUsd} (age ${feedNow.age}s) — threshold $${thresholdUsd.toFixed(2)} (+2%)`);

  const marketId = new anchor.BN(Date.now());
  const endSecs = Math.floor(Date.now() / 1000) + 120;
  const market = marketPda(creator.publicKey, marketId, programId);
  const log = logPda(market, programId);

  const createTx = await program.methods
    .createMarket(
      marketId,
      `PROOF H4 sweep UI — SOL above $${thresholdUsd.toFixed(2)}?`,
      new anchor.BN(endSecs),
      LIVE_FEED,
      new anchor.BN(thresholdRaw.toString()),
      100
    )
    .accounts({
      creator: creator.publicKey,
      market,
      auditLog: log,
      feedAccount: LIVE_FEED,
      systemProgram: SystemProgram.programId,
    })
    .transaction();
  await sendAndPoll(connection, createTx, creator, "create market");
  console.log("market:", market.toBase58());
  console.log("end:", new Date(endSecs * 1000).toISOString());

  const buyTx = await program.methods
    .buy(marketId, { yes: {} }, new anchor.BN(1_000_000_000), 0)
    .accounts({
      buyer: creator.publicKey,
      market,
      position: positionPda(market, creator.publicKey, programId),
      auditLog: log,
      systemProgram: SystemProgram.programId,
    })
    .transaction();
  await sendAndPoll(connection, buyTx, creator, "buy 1 SOL YES");

  const waitMs = (endSecs + 10) * 1000 - Date.now();
  console.log(`waiting ${Math.round(waitMs / 1000)}s for the end time…`);
  await sleep(Math.max(0, waitMs));
  const resolveTx = await program.methods
    .resolve(marketId, 0)
    .accounts({ caller: creator.publicKey, market, pythFeed: LIVE_FEED, compositeFeed: compositeFeedPda(market, programId), quoteFeedAccount: LIVE_FEED, auditLog: log })
    .transaction();
  await sendAndPoll(connection, resolveTx, creator, "resolve");

  let fetched: any = null;
  for (let i = 0; i < 12; i++) {
    fetched = await program.account.market.fetch(market);
    if (JSON.stringify(fetched.status) !== JSON.stringify({ open: {} })) break;
    await sleep(5000);
  }
  console.log("status after resolve:", JSON.stringify(fetched.status));
  console.log("yesPool:", fetched.yesPool.toString(), "noPool:", fetched.noPool.toString());
  console.log("totalYesShares:", fetched.totalYesShares.toString(), "totalNoShares:", fetched.totalNoShares.toString());
  if (JSON.stringify(fetched.status) !== JSON.stringify({ resolvedNo: {} })) {
    console.log("PROOF FAILED: expected resolvedNo — no winnerless pool to verify the sweep UI against.");
    process.exit(1);
  }
  console.log("explorer: https://explorer.solana.com/address/" + market.toBase58() + "?cluster=devnet");
  console.log("\nSWEEPABLE MARKET READY — do NOT sweep yet; verify the UI first, then sweep via the CLI.");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
