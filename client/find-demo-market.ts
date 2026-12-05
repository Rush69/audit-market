import { BorshCoder } from "@coral-xyz/anchor";
import { Connection, PublicKey } from "@solana/web3.js";
import * as fs from "fs";

async function main() {
  const connection = new Connection("https://api.devnet.solana.com", "confirmed");
  const idl = JSON.parse(fs.readFileSync(process.env.HOME + "/workspace/solana-perps-prediction/audit-market/target/idl/audit_market.json", "utf-8"));
  const programId = new PublicKey(idl.address);
  const coder = new BorshCoder(idl);
  const accts = await connection.getProgramAccounts(programId, { filters: [{ dataSize: 288 }] });
  console.log("market-sized accounts:", accts.length);
  for (const a of accts) {
    let m: any;
    try { m = coder.accounts.decode("market", a.account.data); } catch { continue; }
    const q = m.question as string;
    if (q.includes("Hackathon demo")) {
      console.log("FOUND:", a.pubkey.toBase58());
      console.log("  marketId:", m.marketId.toString(), "| end:", m.end.toString(), "| threshold:", m.threshold.toString(), "| feeBps:", m.feeBps);
      console.log("  question:", q);
      console.log("  status:", JSON.stringify(m.status), "| totalYes:", m.totalYesShares.toString(), "totalNo:", m.totalNoShares.toString());
      const now = Math.floor(Date.now() / 1000);
      console.log("  ends in:", Number(m.end) - now, "s");
      fs.writeFileSync(process.env.HOME + "/workspace/solana-perps-prediction/demo-video/state.json", JSON.stringify({
        market: a.pubkey.toBase58(), marketId: m.marketId.toString(), end: Number(m.end),
        thresholdUsd: Number(m.threshold) * 1e-8, sigs: { create: "recovered-from-chain" },
      }, null, 2));
      console.log("state.json written");
    }
  }
}
main().catch((e) => { console.error("FIND FAILED:", e.message); process.exit(1); });
