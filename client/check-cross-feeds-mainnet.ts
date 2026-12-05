// Read-only: check ETH/BTC + SOL/ETH push accounts on MAINNET (shards 0-1).
// Same parser as check-cross-feeds.ts. No writes, no keypair.
import { Connection, PublicKey } from "@solana/web3.js";

const PUSH_ORACLE_PROGRAM = new PublicKey("pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT");
const RECEIVER = "rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ";

const FEEDS: Record<string, string> = {
  "ETH/BTC": "c96458d393fe9deb7a7d63a0ac41e2898a67a7750dbd166673279e06c868df0a",
  "SOL/ETH": "de87506dabfadbef89af2d5d796ebae80ddaea240fc7667aa808fce3629cd8fb",
  "BTC/USD": "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43",
};

function parsePriceUpdateV2(data: Buffer) {
  const verifDisc = data[40];
  const msgOff = verifDisc === 1 ? 41 : 42;
  const feedId = data.subarray(msgOff, msgOff + 32).toString("hex");
  const price = data.readBigInt64LE(msgOff + 32);
  const conf = data.readBigUInt64LE(msgOff + 40);
  const exponent = data.readInt32LE(msgOff + 48);
  const publishTime = data.readBigInt64LE(msgOff + 52);
  const verificationLevel = verifDisc === 1 ? "Full" : `Partial(${data[41]})`;
  return { feedId, price, conf, exponent, publishTime, verificationLevel };
}

async function main() {
  const connection = new Connection("https://api.mainnet-beta.solana.com", "confirmed");
  const now = Math.floor(Date.now() / 1000);
  console.log(`now (unix): ${now} = ${new Date(now * 1000).toISOString()}`);
  for (const [name, feedIdHex] of Object.entries(FEEDS)) {
    console.log(`\n== ${name} (${feedIdHex.slice(0, 12)}...) ==`);
    for (let shard = 0; shard <= 1; shard++) {
      const sb = Buffer.alloc(2);
      sb.writeUint16LE(shard, 0);
      const addr = PublicKey.findProgramAddressSync(
        [sb, Buffer.from(feedIdHex, "hex")],
        PUSH_ORACLE_PROGRAM
      )[0];
      const ai = await connection.getAccountInfo(addr);
      if (!ai) { console.log(`shard ${shard}: MISSING ${addr.toBase58()}`); continue; }
      const ownerOk = ai.owner.toBase58() === RECEIVER;
      let parsed = "";
      try {
        const p = parsePriceUpdateV2(ai.data as Buffer);
        const age = now - Number(p.publishTime);
        parsed = `price=${p.price} exp=${p.exponent} conf=${p.conf} publish=${new Date(Number(p.publishTime) * 1000).toISOString()} age=${age}s verif=${p.verificationLevel} feedIdMatch=${p.feedId === feedIdHex}`;
      } catch (e: any) {
        parsed = `parse failed: ${e.message}`;
      }
      console.log(`shard ${shard}: EXISTS ${addr.toBase58()} ownerOk=${ownerOk} lamports=${ai.lamports} ${parsed}`);
    }
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
