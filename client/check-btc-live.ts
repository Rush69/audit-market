// Reads the live BTC/USD Pyth price (shard 1) + the BTC market state.
// Usage: node --experimental-strip-types ... or tsx check-btc-live.ts
import { Connection, PublicKey } from "@solana/web3.js";

const RPC = "https://api.devnet.solana.com";
const BTC_FEED = new PublicKey("CQanas4srymHLigVyu56ynJhKZzKYJvBa45VAsTgXSvM");
const MARKET = new PublicKey("H6WAsRe49DFeJqMPiLL9EQd6jZxVkFt1LZ1PB1D2wRRE");

async function main() {
  const connection = new Connection(RPC, "confirmed");
  const ai = await connection.getAccountInfo(BTC_FEED);
  if (!ai) {
    console.log("BTC feed account NOT FOUND");
    return;
  }
  const data = ai.data;
  const price = data.readBigInt64LE(73);
  const conf = data.readBigUInt64LE(81);
  const exponent = data.readInt32LE(89);
  const publishTime = data.readBigInt64LE(93);
  const dollars = Number(price) * Math.pow(10, exponent);
  const age = Math.floor(Date.now() / 1000) - Number(publishTime);
  console.log("BTC/USD live:", dollars.toFixed(2), "conf:", Number(conf) * Math.pow(10, exponent), "expo:", exponent);
  console.log("publishTime:", new Date(Number(publishTime) * 1000).toISOString(), "age:", age + "s");
  console.log("threshold: 61874.46  ->", dollars >= 61874.46 ? "YES would WIN" : "NO would WIN");
}
main().catch((e) => { console.error(e); process.exit(1); });
