// Check whether Pyth cross feeds (ETH/BTC, SOL/ETH) have live push
// accounts on devnet, shards 0-15. Parses PriceUpdateV2 enough to
// report price / exponent / publish_time / verification level.
// Read-only. Run: npx tsx client/check-cross-feeds.ts
import { Connection, PublicKey } from "@solana/web3.js";

const PUSH_ORACLE_PROGRAM = new PublicKey("pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT");
const RECEIVER = "rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ";

const FEEDS: Record<string, string> = {
  "ETH/BTC": "c96458d393fe9deb7a7d63a0ac41e2898a67a7750dbd166673279e06c868df0a",
  "SOL/ETH": "de87506dabfadbef89af2d5d796ebae80ddaea240fc7667aa808fce3629cd8fb",
  "BTC/USD": "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43",
  "SOL/USD": "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d",
};

function parsePriceUpdateV2(data: Buffer) {
  // PriceUpdateV2 borsh layout (SDK 2.0.0, LEN 126):
  // discriminator 8 | write_authority 32 | verification_level enum
  // (1 byte discriminant; Full=1, Partial=0 + 1 byte num_signatures) |
  // price_message: feed_id 32 | price i64 | conf u64 | exponent i32 |
  // publish_time i64 | prev_price i64 | prev_conf u64 |
  // prev_publish_time i64 | posted_slot u64
  const verifDisc = data[40];
  const msgOff = verifDisc === 1 ? 41 : 42; // Full = 1 byte, Partial = 2 bytes
  const feedId = data.subarray(msgOff, msgOff + 32).toString("hex");
  const price = data.readBigInt64LE(msgOff + 32);
  const conf = data.readBigUInt64LE(msgOff + 40);
  const exponent = data.readInt32LE(msgOff + 48);
  const publishTime = data.readBigInt64LE(msgOff + 52);
  const verificationLevel = verifDisc === 1 ? "Full" : `Partial(${data[41]})`;
  return { feedId, price, conf, exponent, publishTime, verificationLevel };
}

async function main() {
  const connection = new Connection("https://api.devnet.solana.com", "confirmed");
  const now = Math.floor(Date.now() / 1000);
  console.log(`now (unix): ${now} = ${new Date(now * 1000).toISOString()}`);
  for (const [name, feedIdHex] of Object.entries(FEEDS)) {
    console.log(`\n== ${name} (${feedIdHex.slice(0, 12)}...) ==`);
    for (let shard = 0; shard <= 15; shard++) {
      const sb = Buffer.alloc(2);
      sb.writeUint16LE(shard, 0);
      const addr = PublicKey.findProgramAddressSync(
        [sb, Buffer.from(feedIdHex, "hex")],
        PUSH_ORACLE_PROGRAM
      )[0];
      const ai = await connection.getAccountInfo(addr);
      if (!ai) continue;
      const ownerOk = ai.owner.toBase58() === RECEIVER;
      let parsed = "";
      try {
        const p = parsePriceUpdateV2(ai.data as Buffer);
        const age = now - Number(p.publishTime);
        parsed = `price=${p.price} exp=${p.exponent} conf=${p.conf} publish=${new Date(Number(p.publishTime) * 1000).toISOString()} age=${age}s verif=${p.verificationLevel} feedIdMatch=${p.feedId === feedIdHex}`;
      } catch (e: any) {
        parsed = `parse failed: ${e.message}`;
      }
      console.log(`shard ${shard}: EXISTS ${addr.toBase58()} owner=${ai.owner.toBase58()} ownerOk=${ownerOk} lamports=${ai.lamports} ${parsed}`);
    }
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
