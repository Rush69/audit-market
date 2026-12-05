/**
 * Clean up the orphaned M1/M2 proof market HAsJR6eHDpuryR1AESGzHcYBGmkPLqweNUtD2R9fxKML.
 *
 * The first proof run was killed by its 600s timeout after only the
 * creator's YES buy landed (create + 1 buy = 2 entries, 0.01 SOL in
 * the pool). The market is past its end time and can no longer take
 * buys, so it cannot prove M1/M2 — but its 0.01 SOL pool must not be
 * left stranded: resolve it, then claim (YES wins: creator is the
 * only winner) or sweep (NO wins: winnerless pool to the authority).
 *
 * Run: npx tsx client/finish-orphan-m1m2.ts
 */
import * as anchor from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey, SystemProgram, LAMPORTS_PER_SOL } from "@solana/web3.js";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { fetchPagedLog } from "./paged-log";

const RPC_URL = process.env.RPC_URL ?? "https://api.devnet.solana.com";
const LIVE_FEED = new PublicKey("7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE");
const MARKET = new PublicKey("HAsJR6eHDpuryR1AESGzHcYBGmkPLqweNUtD2R9fxKML");
const MARKET_ID = new anchor.BN("1795793900357");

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
  return PublicKey.findProgramAddressSync([Buffer.from("position"), market.toBuffer(), owner.toBuffer()], programId)[0];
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
      for (let i = 0; i < 40; i++) {
        let s: any = null;
        try {
          s = (await connection.getSignatureStatus(sig, { searchTransactionHistory: true }))?.value ?? null;
        } catch { s = null; }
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
  const log = logPda(MARKET, programId);

  let m: any = await program.account.market.fetch(MARKET);
  console.log("status:", JSON.stringify(m.status), "yesPool:", m.yesPool.toString(), "noPool:", m.noPool.toString());
  if (JSON.stringify(m.status) === JSON.stringify({ open: {} })) {
    const sig = await program.methods
      .resolve(MARKET_ID, 0)
      .accounts({ caller: creator.publicKey, market: MARKET, pythFeed: LIVE_FEED, compositeFeed: compositeFeedPda(MARKET, programId), quoteFeedAccount: LIVE_FEED, auditLog: log })
      .rpc();
    console.log("resolve sig:", sig);
    for (let i = 0; i < 12; i++) {
      m = await program.account.market.fetch(MARKET);
      if (JSON.stringify(m.status) !== JSON.stringify({ open: {} })) break;
      await sleep(5000);
    }
  }
  console.log("status after resolve:", JSON.stringify(m.status));
  const yesWon = JSON.stringify(m.status) === JSON.stringify({ resolvedYes: {} });
  if (yesWon) {
    const sig = await program.methods
      .claim(MARKET_ID, 0)
      .accounts({
        claimer: creator.publicKey,
        market: MARKET,
        position: positionPda(MARKET, creator.publicKey, programId),
        auditLog: log,
      })
      .rpc();
    console.log("claim sig (creator is the only winner, 0.01 SOL):", sig);
  } else {
    const sig = await program.methods
      .sweepNoWinner(MARKET_ID, 0)
      .accounts({ authority: creator.publicKey, market: MARKET, auditLog: log })
      .rpc();
    console.log("sweep sig (NO won, winnerless 0.01 SOL pool to creator):", sig);
  }
  await sleep(3000);
  m = await program.account.market.fetch(MARKET);
  const paged: any = await fetchPagedLog(program, MARKET);
  console.log(`final: pools=${m.yesPool.toString()}/${m.noPool.toString()} paidOut=${m.totalPaidOut.toString()} entries=${paged.entries.length}`);
  console.log("creator balance:", (await connection.getBalance(creator.publicKey)) / LAMPORTS_PER_SOL, "SOL");
  console.log("ORPHAN CLEANED.");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
