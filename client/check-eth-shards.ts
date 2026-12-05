import { Connection, PublicKey } from "@solana/web3.js";
const PUSH_ORACLE_PROGRAM = new PublicKey("pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT");
const ETH_ID = "ff61491a931112ddf1bd8147cd1b641a41a3cae423a5d0279a371b30b1a5a4";
async function main() {
  const connection = new Connection("https://api.devnet.solana.com", "confirmed");
  for (let shard = 6; shard <= 15; shard++) {
    const sb = Buffer.alloc(2); sb.writeUint16LE(shard, 0);
    const addr = PublicKey.findProgramAddressSync([sb, Buffer.from(ETH_ID, "hex")], PUSH_ORACLE_PROGRAM)[0];
    const ai = await connection.getAccountInfo(addr);
    console.log(`ETH shard${shard}: ${ai ? "ACCOUNT EXISTS" : "no account"}`);
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
