import * as anchor from "@coral-xyz/anchor";
import { Connection, PublicKey } from "@solana/web3.js";
import * as fs from "fs";
import * as path from "path";
async function main() {
  const connection = new Connection("https://api.devnet.solana.com", "confirmed");
  const provider = new anchor.AnchorProvider(connection, new anchor.Wallet(anchor.web3.Keypair.generate()), { commitment: "confirmed" });
  const idl = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "target", "idl", "audit_market.json"), "utf-8"));
  const program: any = new anchor.Program(idl, provider);
  const m: any = await program.account.market.fetch(new PublicKey("H6WAsRe49DFeJqMPiLL9EQd6jZxVkFt1LZ1PB1D2wRRE"));
  console.log("question:", m.question);
  console.log("pythFeed on-chain:", m.pythFeed.toBase58());
  console.log("expected BTC shard1: CQanas4srymHLigVyu56ynJhKZzKYJvBa45VAsTgXSvM");
  console.log("SOL feed:            7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE");
  console.log("match BTC:", m.pythFeed.toBase58() === "CQanas4srymHLigVyu56ynJhKZzKYJvBa45VAsTgXSvM");
}
main().catch((e) => { console.error(e); process.exit(1); });
