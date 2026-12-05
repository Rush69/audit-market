import * as anchor from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
const RPC_URL = "https://api.devnet.solana.com";
const SOL_FEED = "7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE";
const BTC_FEED = "CQanas4srymHLigVyu56ynJhKZzKYJvBa45VAsTgXSvM";
async function main() {
  const secret = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".config", "solana", "id.json"), "utf-8"));
  const kp = Keypair.fromSecretKey(Uint8Array.from(secret));
  const connection = new Connection(RPC_URL, { commitment: "confirmed" });
  const provider = new anchor.AnchorProvider(connection, new anchor.Wallet(kp), { commitment: "confirmed" });
  const idl = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "target", "idl", "audit_market.json"), "utf-8"));
  const program: any = new anchor.Program(idl, provider);
  const all: any[] = await program.account.market.all();
  console.log("markets:", all.length);
  const feeds = new Map<string, number>();
  for (const m of all) {
    const f = (m.account.pythFeed as PublicKey).toBase58();
    feeds.set(f, (feeds.get(f) ?? 0) + 1);
  }
  for (const [f, n] of feeds) {
    const label = f === SOL_FEED ? "SOL" : f === BTC_FEED ? "BTC" : "UNKNOWN FEED";
    console.log(`${label}: ${f} x${n}`);
  }
  const unknown = [...feeds.keys()].filter((f) => f !== SOL_FEED && f !== BTC_FEED);
  console.log(unknown.length === 0 ? "M7 LIVE: no unknown-feed markets." : `M7 LIVE: ${unknown.length} unknown-feed market(s)!`);
}
main().catch((e) => { console.error(e); process.exit(1); });
