import { PublicKey } from "@solana/web3.js";

const RECEIVER = new PublicKey("rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ");
const USDC_FEED_ID = "eaa020c61cc479712813461ce153894a96a6c00b21ed0cfc2798d1f9a9e9c94a";
const EXPECT = "Dpw1EAVrSB1ibxiDQyTAW6Zip3J4Btk2x4SgApQCeFbX";
const feedId = Buffer.from(USDC_FEED_ID, "hex");

const u16le = (n: number) => {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(n, 0);
  return b;
};
const u16be = (n: number) => {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(n, 0);
  return b;
};
const u32le = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n, 0);
  return b;
};

const variants: Record<string, Buffer[]> = {
  A: [Buffer.from("price_feed"), feedId, u16le(0)],
  B: [Buffer.from("price_feed"), u16le(0), feedId],
  C: [Buffer.from("price_feed"), feedId, Buffer.from("0")],
  D: [Buffer.from("price_feed"), feedId],
  E: [Buffer.from("price-feed"), feedId, u16le(0)],
  F: [Buffer.from("feed"), feedId, u16le(0)],
  G: [Buffer.from("price_feed"), feedId, u16be(0)],
  H: [Buffer.from("price_feed"), feedId, u32le(0)],
  I: [feedId, u16le(0)],
  J: [Buffer.from("price_feed"), feedId, Buffer.from([0])],
  K: [Buffer.from("price_feed"), feedId, u16le(1)],
};

for (const [name, seeds] of Object.entries(variants)) {
  const [pda] = PublicKey.findProgramAddressSync(seeds, RECEIVER);
  const hit = pda.toBase58() === EXPECT ? "  <== MATCH" : "";
  console.log(name, pda.toBase58(), hit);
}
