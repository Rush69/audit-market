/**
 * Live proof for #7 (composite ratio oracle): the devnet ETH/BTC
 * quote leg is stale (last publish 2024-05-06), so binding it must
 * fail on-chain with PythPriceStale (6019) — the guard working, not
 * a broken feature.
 *
 * 1. Creates a fresh BTC/USD market (threshold at the live BTC price,
 *    30-minute window, 0 buys) — the vehicle for the init attempt.
 * 2. Sends init_composite_feed with the ETH/BTC shard-0 account
 *    (5JwbqPPMNpzE2jVAdobWo6m5gkhsDhRdGBo3FYbSfmaK) via raw send +
 *    getSignatureStatus polling (devnet websocket is broken).
 * 3. Expects rejection with PythPriceStale (6019) — either as a
 *    FAILED on-chain transaction (logs fetched from the tx) or as a
 *    preflight-simulation rejection (the RPC refuses before any
 *    signature exists; the simulation logs are the evidence then).
 *    Asserts the 6019 error, then verifies on-chain that no
 *    CompositeFeed record was created and the market is still Open
 *    with 0 shares (a failed init changes nothing).
 *
 * Read the devnet keypair from ~/.config/solana/id.json (never printed).
 * Run: npx tsx client/prove-composite-init-live.ts
 */
import * as anchor from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey, SystemProgram, LAMPORTS_PER_SOL } from "@solana/web3.js";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const RPC_URL = process.env.RPC_URL ?? "https://api.devnet.solana.com";
const BTC_FEED = new PublicKey("CQanas4srymHLigVyu56ynJhKZzKYJvBa45VAsTgXSvM");
const ETH_BTC_FEED = new PublicKey("5JwbqPPMNpzE2jVAdobWo6m5gkhsDhRdGBo3FYbSfmaK");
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
function compositeFeedPda(market: PublicKey, programId: PublicKey) {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("composite_feed"), market.toBuffer()],
    programId
  )[0];
}

async function readPythPrice(connection: Connection, feed: PublicKey) {
  const ai = await connection.getAccountInfo(feed);
  if (!ai) throw new Error("feed account not found");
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

/** Raw send + getSignatureStatus polling (no websocket). Returns the
 * on-chain result: { ok, err, logs } — a failed tx still returns its
 * status instead of throwing, so the caller can assert the error.
 * A preflight-simulation rejection ALSO returns (sig "" — no
 * signature exists, no on-chain failed tx): the simulation logs are
 * returned as the failure evidence. */
async function sendAndPoll(
  connection: Connection,
  tx: anchor.web3.Transaction,
  signers: Keypair[]
): Promise<{ sig: string; ok: boolean; err: unknown; logs: string[] }> {
  tx.recentBlockhash = (await connection.getLatestBlockhash("confirmed")).blockhash;
  tx.feePayer = signers[0].publicKey;
  tx.sign(...signers);
  const skipPreflight = process.env.SKIP_PREFLIGHT === "1";
  let sig: string;
  try {
    sig = await connection.sendRawTransaction(tx.serialize(), { skipPreflight });
  } catch (e: any) {
    const logs: string[] = Array.isArray(e?.logs) ? e.logs : [];
    const msg = e?.message ?? String(e);
    console.log("rejected in preflight simulation (no signature):", msg.split("\n")[0]);
    return { sig: "", ok: false, err: msg, logs };
  }
  console.log("sent:", sig);
  for (let i = 0; i < 45; i++) {
    const s = (await connection.getSignatureStatus(sig, { searchTransactionHistory: true }))?.value ?? null;
    if (s && (s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized")) {
      let logs: string[] = [];
      try {
        const txInfo = await connection.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
        logs = (txInfo?.meta?.logMessages ?? []) as string[];
      } catch {
        // logs unavailable — the status error is the evidence
      }
      return { sig, ok: !s.err, err: s.err ?? null, logs };
    }
    await sleep(2000);
  }
  throw new Error(`confirmation timed out for ${sig} — check the explorer before retrying`);
}

async function main() {
  const keypairPath = path.join(os.homedir(), ".config", "solana", "id.json");
  const secret = JSON.parse(fs.readFileSync(keypairPath, "utf-8"));
  const creator = Keypair.fromSecretKey(Uint8Array.from(secret));

  const connection = new Connection(RPC_URL, { commitment: "confirmed", confirmTransactionInitialTimeout: 120_000 });
  const wallet = new anchor.Wallet(creator);
  const provider = new anchor.AnchorProvider(connection, wallet, { commitment: "confirmed" });
  anchor.setProvider(provider);

  const idl = JSON.parse(
    fs.readFileSync(path.join(__dirname, "..", "target", "idl", "audit_market.json"), "utf-8")
  );
  const program: any = new anchor.Program(idl, provider);
  const programId = program.programId;
  console.log("program:", programId.toBase58());
  console.log("creator:", creator.publicKey.toBase58());
  console.log("creator balance:", (await connection.getBalance(creator.publicKey)) / LAMPORTS_PER_SOL, "SOL");
  console.log("idl has init_composite_feed:", typeof program.methods.initCompositeFeed === "function");

  const btcNow = await readPythPrice(connection, BTC_FEED);
  console.log(`live BTC/USD: $${Number(btcNow.price) * Math.pow(10, btcNow.exponent)} (age ${btcNow.age}s)`);
  const ethBtc = await readPythPrice(connection, ETH_BTC_FEED);
  console.log(
    `live ETH/BTC: ${Number(ethBtc.price) * Math.pow(10, ethBtc.exponent)} BTC (age ${ethBtc.age}s, publish ${new Date(Number(ethBtc.publishTime) * 1000).toISOString()})`
  );

  // --- 1. Vehicle BTC market: reuse MARKET/MARKET_ID when given, else create ---
  let market: PublicKey;
  let marketId: anchor.BN;
  if (process.env.MARKET && process.env.MARKET_ID) {
    market = new PublicKey(process.env.MARKET);
    marketId = new anchor.BN(process.env.MARKET_ID);
    console.log("\n--- reusing vehicle market", market.toBase58(), "---");
  } else {
    marketId = new anchor.BN(Date.now() * 1000 + Math.floor(Math.random() * 1000));
    const end = new anchor.BN(Math.floor(Date.now() / 1000) + 1800);
    market = marketPda(creator.publicKey, marketId, programId);
    const log = logPda(market, programId);
    const thresholdUsd = Number(btcNow.price) * Math.pow(10, btcNow.exponent);
    console.log("\n--- create_market (BTC vehicle, 30-min window) ---");
    const createTx = await program.methods
      .createMarket(
        marketId,
        `PROOF #7 composite-init — Will BTC be above $${thresholdUsd.toFixed(2)} in 30 minutes?`,
        end,
        BTC_FEED,
        new anchor.BN(btcNow.price.toString()),
        100
      )
      .accounts({
        creator: creator.publicKey,
        market,
        auditLog: log,
        feedAccount: BTC_FEED,
        systemProgram: SystemProgram.programId,
      })
      .transaction();
    const created = await sendAndPoll(connection, createTx, [creator]);
    if (!created.ok) throw new Error(`create_market failed: ${JSON.stringify(created.err)}`);
    console.log("create sig:", created.sig);
    console.log("market:", market.toBase58());
  }
  const composite = compositeFeedPda(market, programId);
  console.log("composite record PDA:", composite.toBase58());

  // --- 2. Attempt init_composite_feed — expect PythPriceStale ---
  console.log("\n--- init_composite_feed (expect PythPriceStale 6019) ---");
  const initTx = await program.methods
    .initCompositeFeed(marketId, ETH_BTC_FEED)
    .accounts({
      authority: creator.publicKey,
      market,
      compositeFeed: composite,
      // A3-I7: the base-leg account, for the freshness check.
      baseFeedAccount: BTC_FEED,
      quoteFeedAccount: ETH_BTC_FEED,
      systemProgram: SystemProgram.programId,
    })
    .transaction();
  const attempted = await sendAndPoll(connection, initTx, [creator]);
  console.log("init sig:", attempted.sig === "" ? "(none — rejected in preflight simulation)" : attempted.sig);
  console.log("init ok (should be false):", attempted.ok);
  console.log("init err:", JSON.stringify(attempted.err));
  for (const line of attempted.logs) {
    if (/6019|PythPriceStale|Error Code/i.test(line)) console.log("log:", line);
  }
  const saw6019 =
    JSON.stringify(attempted.err).includes("6019") ||
    JSON.stringify(attempted.err).includes("0x1783") || // 6019 in hex
    attempted.logs.some((l) => l.includes("6019") || l.includes("PythPriceStale"));
  if (attempted.ok) throw new Error("UNEXPECTED: init_composite_feed SUCCEEDED live — the quote feed must have recovered; re-check the feed state");
  if (!saw6019) throw new Error("init failed, but NOT with PythPriceStale 6019 — investigate before calling this a proof");

  // --- 3. Verify on-chain: no record, market untouched ---
  const recordInfo = await connection.getAccountInfo(composite);
  console.log("\ncomposite record exists (should be null):", recordInfo !== null);
  const m: any = await (program.account as any).market.fetch(market);
  const status = "open" in m.status ? "Open" : "resolved";
  console.log(`market status=${status} yesShares=${m.totalYesShares.toString()} noShares=${m.totalNoShares.toString()}`);
  if (recordInfo !== null) throw new Error("a composite record exists after a failed init — impossible, investigate");
  if (status !== "Open" || m.totalYesShares.toNumber() !== 0 || m.totalNoShares.toNumber() !== 0) {
    throw new Error("market changed after the failed init — investigate");
  }
  console.log("\nPROOF COMPLETE: live init_composite_feed rejected with PythPriceStale (6019); no record created; market untouched.");
  console.log("market explorer: https://explorer.solana.com/address/" + market.toBase58() + "?cluster=devnet");
  if (attempted.sig !== "") {
    console.log("init tx explorer: https://explorer.solana.com/tx/" + attempted.sig + "?cluster=devnet");
  } else {
    console.log("init tx explorer: (none — the rejection happened in preflight simulation, before any signature existed)");
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
