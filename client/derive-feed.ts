import { PublicKey } from "@solana/web3.js";

const RECEIVER = new PublicKey("rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ");

function derive(feedIdHex: string, shard: number): string {
  const shardBuf = Buffer.alloc(2);
  shardBuf.writeUInt16LE(shard, 0);
  const [pda] = PublicKey.findProgramAddressSync(
    [Buffer.from("price_feed"), Buffer.from(feedIdHex, "hex"), shardBuf],
    RECEIVER
  );
  return pda.toBase58();
}

// Sanity check: USDC/USD shard 0 must equal the documented address.
console.log(
  "USDC/USD shard 0:",
  derive("eaa020c61cc479712813461ce153894a96a6c00b21ed0cfc2798d1f9a9e9c94a", 0),
  "(expect Dpw1EAVrSB1ibxiDQyTAW6Zip3J4Btk2x4SgApQCeFbX)"
);
console.log(
  "SOL/USD shard 0:",
  derive("ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d", 0)
);
