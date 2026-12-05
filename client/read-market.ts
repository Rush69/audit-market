/** One-off read: print a market's log kinds + status (no writes). */
import * as anchor from "@coral-xyz/anchor";
import { Connection, PublicKey } from "@solana/web3.js";
import * as fs from "fs";
import * as path from "path";
import { fetchPagedLog } from "./paged-log";

async function main() {
  const addr = process.argv[2];
  if (!addr) throw new Error("usage: npx tsx client/read-market.ts <market-address>");
  const idl = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "target", "idl", "audit_market.json"), "utf-8"));
  const connection = new Connection("https://api.devnet.solana.com", { commitment: "confirmed" });
  const provider = new anchor.AnchorProvider(connection, new anchor.Wallet(anchor.web3.Keypair.generate()), {});
  const program: any = new anchor.Program(idl, provider);
  const market = new PublicKey(addr);
  const m: any = await program.account.market.fetch(market);
  const paged: any = await fetchPagedLog(program, market);
  console.log("status:", JSON.stringify(m.status));
  console.log("pools:", m.yesPool.toString(), "/", m.noPool.toString(), "paidOut:", m.totalPaidOut.toString(), "fees:", m.feesCollected.toString());
  console.log("kinds:", JSON.stringify(paged.entries.map((e: any) => e.kind)));
  console.log("amounts:", JSON.stringify(paged.entries.map((e: any) => e.amount.toString())));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
