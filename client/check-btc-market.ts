import * as anchor from "@coral-xyz/anchor";
import { Connection, PublicKey } from "@solana/web3.js";
import * as fs from "fs";
import * as path from "path";

const MARKET = new PublicKey("H6WAsRe49DFeJqMPiLL9EQd6jZxVkFt1LZ1PB1D2wRRE");

async function main() {
  const connection = new Connection("https://api.devnet.solana.com", "confirmed");
  const provider = new anchor.AnchorProvider(
    connection,
    new anchor.Wallet(anchor.web3.Keypair.generate()),
    { commitment: "confirmed" }
  );
  const idl = JSON.parse(
    fs.readFileSync(path.join(__dirname, "..", "target", "idl", "audit_market.json"), "utf-8")
  );
  const program: any = new anchor.Program(idl, provider);
  const m: any = await program.account.market.fetch(MARKET);
  console.log("question:", m.question);
  console.log("end:", new Date(m.endTimestamp.toNumber() * 1000).toISOString());
  console.log("status:", JSON.stringify(m.status));
  console.log("yesPool:", m.yesPool.toString(), "noPool:", m.noPool.toString());
  console.log("totalYesShares:", m.totalYesShares.toString(), "totalNoShares:", m.totalNoShares.toString());
  console.log("threshold:", m.thresholdPrice.toString());
  const sigs = await connection.getSignaturesForAddress(MARKET, { limit: 5 });
  for (const s of sigs) {
    console.log(
      s.signature,
      s.blockTime ? new Date(s.blockTime * 1000).toISOString() : "",
      s.confirmationStatus,
      s.err ? JSON.stringify(s.err) : "ok"
    );
  }
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
