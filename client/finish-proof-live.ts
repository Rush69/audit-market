/**
 * Finish the live in-window settle proof (part 2 of prove-lifecycle-live.ts).
 *
 * The proof script's create landed but its `.rpc()` confirmation hung on
 * the broken devnet websocket (ws EPROTO errors through the egress
 * proxy) and the 400s shell timeout killed it before buy/resolve.
 * This script takes over the already-created proof market and finishes
 * it WITHOUT websockets: raw send + getSignatureStatus polling only.
 *
 * Market: BkCkWhoaYj4txHeC3DoYFf4rEUPkCY2brzg5U5Jtir4X (created by the
 * proof script, ends ~2 min after creation).
 *
 * Run: npx tsx client/finish-proof-live.ts
 */
import * as anchor from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const RPC_URL = process.env.RPC_URL ?? "https://api.devnet.solana.com";
const MARKET = new PublicKey("BkCkWhoaYj4txHeC3DoYFf4rEUPkCY2brzg5U5Jtir4X");
const MARKET_ID = new anchor.BN("1795790741593");
const LIVE_FEED = new PublicKey("7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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

  let m: any = await program.account.market.fetch(MARKET);
  console.log("market:", MARKET.toBase58());
  console.log("question:", m.question);
  console.log("status:", JSON.stringify(m.status), "end:", new Date(m.endTimestamp.toNumber() * 1000).toISOString());
  console.log("threshold:", m.thresholdPrice.toString(), "yesPool:", m.yesPool.toString());

  const log = logPda(MARKET, programId);

  // Buy 1 SOL YES (only if the market is still open and un-bought).
  if (JSON.stringify(m.status) === JSON.stringify({ open: {} }) && m.totalYesShares.toNumber() === 0) {
    const buyTx = await program.methods
      .buy(MARKET_ID, { yes: {} }, new anchor.BN(1_000_000_000), 0)
      .accounts({
        buyer: creator.publicKey,
        market: MARKET,
        position: positionPda(MARKET, creator.publicKey, programId),
        auditLog: log,
        systemProgram: SystemProgram.programId,
      })
      .transaction();
    await sendAndPoll(connection, buyTx, creator, "buy 1 SOL YES");
  } else {
    console.log("buy skipped (market not open or already bought)");
  }

  // Wait until ~10s past end, then resolve with a fresh price.
  m = await program.account.market.fetch(MARKET);
  const endSecs = m.endTimestamp.toNumber();
  const waitMs = (endSecs + 10) * 1000 - Date.now();
  if (waitMs > 0) {
    console.log(`waiting ${Math.round(waitMs / 1000)}s for the end time…`);
    await sleep(waitMs);
  }
  const resolveTx = await program.methods
    .resolve(MARKET_ID, 0)
    .accounts({ caller: creator.publicKey, market: MARKET, pythFeed: LIVE_FEED, compositeFeed: compositeFeedPda(MARKET, programId), quoteFeedAccount: LIVE_FEED, auditLog: log })
    .transaction();
  await sendAndPoll(connection, resolveTx, creator, "resolve");

  // Poll-read until the resolved status shows (no fixed-sleep single read).
  let fetched: any = null;
  for (let i = 0; i < 12; i++) {
    fetched = await program.account.market.fetch(MARKET);
    if (JSON.stringify(fetched.status) !== JSON.stringify({ open: {} })) break;
    await sleep(5000);
  }
  console.log("status after resolve:", JSON.stringify(fetched.status));
  console.log("yesPool:", fetched.yesPool.toString(), "noPool:", fetched.noPool.toString());
  if (JSON.stringify(fetched.status) === JSON.stringify({ open: {} })) {
    console.log("FAIL: market still open after resolve");
    process.exit(1);
  }
  // If YES won, the creator (sole YES buyer) claims the 0.99 SOL pool.
  if (JSON.stringify(fetched.status) === JSON.stringify({ resolvedYes: {} })) {
    const claimTx = await program.methods
      .claim(MARKET_ID, 0)
      .accounts({
        claimer: creator.publicKey,
        market: MARKET,
        position: positionPda(MARKET, creator.publicKey, programId),
        auditLog: log,
      })
      .transaction();
    await sendAndPoll(connection, claimTx, creator, "claim winnings");
    const after: any = await program.account.market.fetch(MARKET);
    console.log("totalPaidOut after claim:", after.totalPaidOut.toString());
  } else {
    console.log("NO won — nobody holds NO shares; pool sweepable by the authority (not part of this proof).");
  }
  console.log("explorer: https://explorer.solana.com/address/" + MARKET.toBase58() + "?cluster=devnet");
  console.log("\nIN-WINDOW SETTLE PROVEN LIVE.");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
