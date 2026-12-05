/**
 * Verifies the app's read-only data layer against devnet using the
 * app's own lib code (no browser needed):
 *   - Pyth SOL/USD price read
 *   - program.account.market.all()
 *   - audit-log fetch + replay verification for the showcase market
 *
 * Run: npm run verify:data
 */
import { Connection } from "@solana/web3.js";
import { RPC_URL, SOL_USD_FEED, SHOWCASE_MARKET } from "../src/lib/constants";
import { readPythPrice } from "../src/lib/pyth";
import {
  fetchAllMarkets,
  fetchAuditLog,
  getReadonlyProgram,
  verifyAuditLog,
  formatSol,
  formatUsd,
} from "../src/lib/solana";

async function main() {
  const connection = new Connection(RPC_URL, { commitment: "confirmed" });

  const pyth = await readPythPrice(connection, SOL_USD_FEED);
  console.log(`Pyth SOL/USD: ${formatUsd(pyth.dollars)} (age ${pyth.age}s, exponent ${pyth.exponent})`);

  const program = getReadonlyProgram(connection);
  const markets = await fetchAllMarkets(program);
  console.log(`Markets on-chain: ${markets.length}`);
  for (const m of markets) {
    console.log(
      `  - ${m.publicKey.toBase58().slice(0, 8)}… "${m.question.slice(0, 60)}" ` +
        `YES ${formatSol(m.yesPool)} / NO ${formatSol(m.noPool)} ` +
        `status=${JSON.stringify(m.status)}`
    );
  }

  const showcase = markets.find((m) => m.publicKey.toBase58() === SHOWCASE_MARKET);
  if (!showcase) {
    console.log("Showcase market not found in the list — FAIL");
    process.exit(1);
  }
  const log = await fetchAuditLog(program, showcase.publicKey);
  if (!log) {
    console.log("Showcase audit log fetch failed — FAIL");
    process.exit(1);
  }
  console.log(`Showcase audit log: ${log.entries.length} entries`);
  const v = verifyAuditLog(showcase, log.entries);
  console.log(`Replay check: ${v.ok ? "PASS ✓" : "FAIL ✗"} — ${v.detail}`);
  if (!v.ok) process.exit(1);
  console.log("VERIFY DATA: ALL OK");
}

main().catch((e) => {
  console.error("VERIFY DATA FAILED:", e);
  process.exit(1);
});
