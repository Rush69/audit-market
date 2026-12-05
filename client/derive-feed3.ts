import { PublicKey } from "@solana/web3.js";

// Price feed accounts are PDAs under the PUSH ORACLE program (not the receiver),
// seeds = [shard_id as u16 LE, feed_id bytes]. Verified against the SDK source
// in node_modules/@pythnetwork/pyth-solana-receiver/dist/cjs/PythSolanaReceiver.cjs.
const PUSH_ORACLE = new PublicKey("pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT");

function derive(feedIdHex: string, shard: number): string {
  const shardBuf = Buffer.alloc(2);
  shardBuf.writeUInt16LE(shard, 0);
  const [pda] = PublicKey.findProgramAddressSync(
    [shardBuf, Buffer.from(feedIdHex, "hex")],
    PUSH_ORACLE
  );
  return pda.toBase58();
}

console.log(
  "USDC/USD shard 0:",
  derive("eaa020c61cc479712813461ce153894a96a6c00b21ed0cfc2798d1f9a9e9c94a", 0),
  "(expect Dpw1EAVrSB1ibxiDQyTAW6Zip3J4Btk2x4SgApQCeFbX)"
);
console.log(
  "SOL/USD shard 0:",
  derive("ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d", 0)
);
