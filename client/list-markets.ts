/**
 * List all audit-market Market accounts on devnet with their state,
 * plus each market's audit-log entries. Used to reconstruct a smoke
 * run whose client output was lost (e.g. runtime restart).
 */
import * as anchor from "@coral-xyz/anchor";
import { Connection, PublicKey } from "@solana/web3.js";
import * as fs from "fs";
import * as path from "path";

const RPC_URL = "https://api.devnet.solana.com";
const PROGRAM_ID = new PublicKey("CcWqqUbEEiVEjFivCseF8jJHsYeZYP3AnDQsBjXdfTYs");

async function main() {
  const idl = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "target", "idl", "audit_market.json"), "utf-8"));
  const connection = new Connection(RPC_URL, { commitment: "confirmed" });
  const provider = new anchor.AnchorProvider(connection, new anchor.Wallet(anchor.web3.Keypair.generate()), {});
  const program = new anchor.Program(idl, provider);

  const markets: any[] = await (program.account as any).market.all();
  console.log(`markets: ${markets.length}`);
  for (const m of markets) {
    const a = m.account;
    const end = new Date(a.endTimestamp.toNumber() * 1000).toISOString();
    console.log(`\nmarket ${m.publicKey.toBase58()}`);
    console.log(`  id=${a.marketId.toString()} end=${end} status=${JSON.stringify(a.status)}`);
    console.log(`  yesPool=${a.yesPool.toString()} noPool=${a.noPool.toString()} fees=${a.feesCollected.toString()} resolved=${JSON.stringify(a.resolved)} outcome=${JSON.stringify(a.outcome)}`);
    try {
      const logPda = PublicKey.findProgramAddressSync([Buffer.from("audit_log"), m.publicKey.toBuffer()], PROGRAM_ID)[0];
      const log: any = await (program.account as any).auditLog.fetch(logPda);
      console.log(`  audit log ${logPda.toBase58()}: ${log.entries.length} entries`);
      for (const e of log.entries) {
        console.log(`    #${e.seq} kind=${e.kind} actor=${e.actor.toBase58().slice(0, 8)} amount=${e.amount.toString()} side=${JSON.stringify(e.side)} price=${e.price.toString()} ts=${new Date(e.timestamp.toNumber() * 1000).toISOString()}`);
      }
    } catch (e: any) {
      console.log(`  audit log: fetch failed (${e.message})`);
    }
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
