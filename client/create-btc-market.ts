/**
 * One-off helper (NOT part of the smoke test): create a single OPEN
 * BTC market on devnet so the redesigned UI's buy panel can be
 * verified in a real browser check. Creates the market and stops —
 * no buys, no resolve.
 *
 * The market settles on the BTC/USD Pyth feed
 * (CQanas4srymHLigVyu56ynJhKZzKYJvBa45VAsTgXSvM, receiver shard 1)
 * with the question "Will BTC be above $… in 30 minutes?" — the
 * BTC twin of create-open-market.ts, which creates a SOL market on
 * the SOL/USD feed instead.
 *
 * Mirrors the smoke client's connection setup (120s confirmation timeout
 * + getSignatureStatus polling with searchTransactionHistory) because the
 * devnet RPC confirmation flakes out through this VM's egress proxy.
 *
 * Run: npx tsx client/create-btc-market.ts
 * Prereqs: devnet keypair at ~/.config/solana/id.json with a little test SOL.
 */
import * as anchor from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey, SystemProgram, LAMPORTS_PER_SOL } from "@solana/web3.js";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const RPC_URL = process.env.RPC_URL ?? "https://api.devnet.solana.com";
const LIVE_FEED = new PublicKey("CQanas4srymHLigVyu56ynJhKZzKYJvBa45VAsTgXSvM");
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

async function readPythPrice(connection: Connection, feed: PublicKey) {
  const ai = await connection.getAccountInfo(feed);
  if (!ai) throw new Error("BTC/USD feed account not found");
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
  console.log("program:", programId.toBase58());
  console.log("creator:", creator.publicKey.toBase58());
  console.log("creator balance:", (await connection.getBalance(creator.publicKey)) / LAMPORTS_PER_SOL, "SOL");

  const feedNow = await readPythPrice(connection, LIVE_FEED);
  const decimals = Number(feedNow.price) * Math.pow(10, feedNow.exponent);
  console.log(`live BTC/USD: $${decimals} (age ${feedNow.age}s)`);
  // Tight-threshold rule (Rico, 2026-11-27): threshold sits AT the live price,
  // not 10% below — a market must be a genuine 50/50, otherwise YES is free money.
  const threshold = feedNow.price;
  const thresholdUsd = Number(threshold) * Math.pow(10, feedNow.exponent);
  console.log("threshold:", threshold.toString(), `= $${thresholdUsd}`);

  // I1: ms timestamp + random 0-999 suffix — Date.now() alone collides on same-ms creates.
  const marketId = new anchor.BN(Date.now() * 1000 + Math.floor(Math.random() * 1000));
  const end = new anchor.BN(Math.floor(Date.now() / 1000) + 1800); // 30-minute window
  const market = marketPda(creator.publicKey, marketId, programId);
  const log = logPda(market, programId);

  console.log("\n--- create_market (open market for UI verification) ---");
  const sig = await program.methods
    .createMarket(
      marketId,
      `Will BTC be above $${thresholdUsd.toFixed(2)} in 30 minutes?`,
      end,
      LIVE_FEED,
      new anchor.BN(threshold.toString()),
      100 // 1% fee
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
  console.log("audit log:", log.toBase58());
  console.log("explorer: https://explorer.solana.com/address/" + market.toBase58() + "?cluster=devnet");
  console.log("creator balance now:", (await connection.getBalance(creator.publicKey)) / LAMPORTS_PER_SOL, "SOL");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
