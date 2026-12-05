import { Connection, PublicKey } from "@solana/web3.js";

const RECEIVER_PROGRAM = new PublicKey("rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ");
const PUSH_ORACLE_PROGRAM = new PublicKey("pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT");

const FEEDS: Record<string, string> = {
  "BTC/USD": "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43",
  "ETH/USD": "ff61491a931112ddf1bd8147cd1b641a41a3cae423a5d0279a371b30b1a5a4",
};

function feedAccount(shardId: number, feedIdHex: string): PublicKey {
  const shardBuffer = Buffer.alloc(2);
  shardBuffer.writeUint16LE(shardId, 0);
  return PublicKey.findProgramAddressSync(
    [shardBuffer, Buffer.from(feedIdHex, "hex")],
    PUSH_ORACLE_PROGRAM
  )[0];
}

async function main() {
  const connection = new Connection("https://api.devnet.solana.com", "confirmed");
  for (const [name, feedId] of Object.entries(FEEDS)) {
    for (let shard = 0; shard <= 5; shard++) {
      const addr = feedAccount(shard, feedId);
      const ai = await connection.getAccountInfo(addr);
      if (!ai) {
        console.log(`${name} shard${shard}: ${addr.toBase58()} -> NO ACCOUNT`);
        continue;
      }
      const price = ai.data.readBigInt64LE(73);
      const exponent = ai.data.readInt32LE(89);
      const publishTime = ai.data.readBigInt64LE(93);
      const age = Math.floor(Date.now() / 1000) - Number(publishTime);
      const usd = Number(price) * Math.pow(10, exponent);
      console.log(`${name} shard${shard}: ${addr.toBase58()} -> $${usd} (age ${age}s)`);
    }
  }
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
