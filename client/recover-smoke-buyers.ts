// recover-smoke-buyers.ts — sweep leftover SOL from the deterministic smoke-test
// buyers (sha256("veriodds-smoke-buyer-a"/"-b")) back to the dev wallet.
// Run after a smoke test so the next deploy has enough SOL for the buffer rent.
// Usage: npx ts-node client/recover-smoke-buyers.ts
import { Connection, Keypair, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { sendRawAndConfirm } from "./paged-log";

const RPC_URL = "https://api.devnet.solana.com";

async function main() {
  const secret = JSON.parse(
    fs.readFileSync(path.join(os.homedir(), ".config", "solana", "id.json"), "utf-8")
  );
  const dev = Keypair.fromSecretKey(Uint8Array.from(secret));
  const connection = new Connection(RPC_URL, "confirmed");
  console.log("dev wallet:", dev.publicKey.toBase58());
  console.log("dev balance before:", (await connection.getBalance(dev.publicKey)) / 1e9, "SOL");

  for (const label of ["veriodds-smoke-buyer-a", "veriodds-smoke-buyer-b"]) {
    const buyer = Keypair.fromSeed(createHash("sha256").update(label).digest());
    const bal = await connection.getBalance(buyer.publicKey);
    console.log(`${label} (${buyer.publicKey.toBase58()}): ${bal / 1e9} SOL`);
    if (bal <= 10_000) {
      console.log("  skip: dust or empty");
      continue;
    }
    const amount = bal - 5_000; // leave one tx fee
    const tx = new Transaction().add(
      SystemProgram.transfer({ fromPubkey: buyer.publicKey, toPubkey: dev.publicKey, lamports: amount })
    );
    tx.feePayer = buyer.publicKey;
    tx.recentBlockhash = (await connection.getLatestBlockhash()).blockhash;
    const sig = await sendRawAndConfirm(connection, tx, [buyer], `sweep ${label}`);
    console.log(`  swept ${amount / 1e9} SOL: ${sig}`);
  }
  console.log("dev balance after:", (await connection.getBalance(dev.publicKey)) / 1e9, "SOL");
  console.log("DONE");
  process.exit(0);
}

main().catch((e) => {
  console.error("FAILED:", e);
  process.exit(1);
});
