/**
 * One-off: list every market's status, pools, and winning shares, so a
 * sweepable (resolved, zero winning shares, non-empty pool) market can
 * be found for UI verification. Read-only.
 * Run: npx tsx client/list-markets-state.ts
 */
import * as anchor from "@coral-xyz/anchor";
import { Connection, Keypair } from "@solana/web3.js";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const RPC_URL = process.env.RPC_URL ?? "https://api.devnet.solana.com";

async function main() {
  const keypairPath = path.join(os.homedir(), ".config", "solana", "id.json");
  const secret = JSON.parse(fs.readFileSync(keypairPath, "utf-8"));
  const authority = Keypair.fromSecretKey(Uint8Array.from(secret));
  const connection = new Connection(RPC_URL, { commitment: "confirmed", confirmTransactionInitialTimeout: 120_000 });
  const wallet = new anchor.Wallet(authority);
  const provider = new anchor.AnchorProvider(connection, wallet, { commitment: "confirmed" });
  anchor.setProvider(provider);
  const idl = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "target", "idl", "audit_market.json"), "utf-8"));
  const program: any = new anchor.Program(idl, provider);
  const markets: any[] = await program.account.market.all();
  console.log(`${markets.length} markets`);
  for (const m of markets) {
    const a: any = m.account;
    const status = "resolvedYes" in a.status ? "resolvedYes" : "resolvedNo" in a.status ? "resolvedNo" : "open";
    const pools = a.yesPool.toNumber() + a.noPool.toNumber();
    const winShares = status === "resolvedYes" ? a.totalYesShares.toNumber() : status === "resolvedNo" ? a.totalNoShares.toNumber() : -1;
    const sweepable = status !== "open" && winShares === 0 && pools > 0;
    console.log(
      `${m.publicKey.toBase58()} | ${status} | yesPool=${a.yesPool.toString()} noPool=${a.noPool.toString()} | yesShares=${a.totalYesShares.toString()} noShares=${a.totalNoShares.toString()} | paidOut=${a.totalPaidOut.toString()} | fees=${a.feesCollected.toString()} | authority=${a.authority.toBase58().slice(0, 6)}… | ${sweepable ? "SWEEPABLE" : ""} | ${a.question}`
    );
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
