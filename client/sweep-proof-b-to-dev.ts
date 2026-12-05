// sweep-proof-b-to-dev.ts — sweep the M3 proof keypair B's leftover SOL back to dev.
// Reads client/proof-authority-transfer-state.json (mode 600, {b: secret, market}).
// Usage: npx ts-node client/sweep-proof-b-to-dev.ts
import { Connection, Keypair, SystemProgram, Transaction } from "@solana/web3.js";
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
  const state = JSON.parse(
    fs.readFileSync(path.join(__dirname, "proof-authority-transfer-state.json"), "utf-8")
  );
  const b = Keypair.fromSecretKey(Uint8Array.from(Object.values(state.b) as number[]));
  const connection = new Connection(RPC_URL, "confirmed");
  const bal = await connection.getBalance(b.publicKey);
  console.log("B:", b.publicKey.toBase58(), "balance:", bal / 1e9, "SOL");
  if (bal <= 10_000) {
    console.log("dust or empty, nothing to sweep");
    process.exit(0);
  }
  const amount = bal - 5_000;
  const tx = new Transaction().add(
    SystemProgram.transfer({ fromPubkey: b.publicKey, toPubkey: dev.publicKey, lamports: amount })
  );
  tx.feePayer = b.publicKey;
  tx.recentBlockhash = (await connection.getLatestBlockhash()).blockhash;
  const sig = await sendRawAndConfirm(connection, tx, [b], "sweep proof B to dev");
  console.log(`swept ${amount / 1e9} SOL: ${sig}`);
  console.log("dev balance:", (await connection.getBalance(dev.publicKey)) / 1e9, "SOL");
  console.log("DONE");
  process.exit(0);
}

main().catch((e) => {
  console.error("FAILED:", e);
  process.exit(1);
});
