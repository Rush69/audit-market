import { Connection, PublicKey } from "@solana/web3.js";
import { PYTH_RECEIVER_PROGRAM_ID } from "./constants";

export interface PythPrice {
  /** Raw price in the feed's own scale. */
  price: bigint;
  /** Confidence interval, same scale. */
  conf: bigint;
  /** Exponent, e.g. -8 for SOL/USD. */
  exponent: number;
  /** Unix publish time (seconds). */
  publishTime: bigint;
  /** Seconds since the price was published. */
  age: number;
  /** Human-readable price, e.g. 71.48. */
  dollars: number;
}

/**
 * Reads a Pyth PriceUpdateV2 account directly from the RPC — the same
 * layout the smoke client uses. No Pyth SDK needed.
 *
 * Layout (PriceUpdateV2, 134 bytes): discriminator 8B @0, price i64 @73,
 * conf u64 @81, exponent i32 @89, publish_time i64 @93.
 */
export async function readPythPrice(
  connection: Connection,
  feed: PublicKey
): Promise<PythPrice> {
  const ai = await connection.getAccountInfo(feed);
  if (!ai) throw new Error("Price feed account not found on devnet");
  if (!ai.owner.equals(PYTH_RECEIVER_PROGRAM_ID)) {
    throw new Error("Feed account is not owned by the Pyth receiver program");
  }
  const data = ai.data;
  if (data.subarray(0, 8).toString("hex") !== "22f123639d7ef4cd") {
    throw new Error("Feed account is not a PriceUpdateV2 account");
  }
  const price = data.readBigInt64LE(73);
  const conf = data.readBigUInt64LE(81);
  const exponent = data.readInt32LE(89);
  const publishTime = data.readBigInt64LE(93);
  const age = Math.floor(Date.now() / 1000) - Number(publishTime);
  return {
    price,
    conf,
    exponent,
    publishTime,
    age,
    dollars: Number(price) * Math.pow(10, exponent),
  };
}

/** Raw Pyth units for a dollar value, given the feed exponent. */
export function dollarsToRaw(dollars: number, exponent: number): bigint {
  return BigInt(Math.round(dollars * Math.pow(10, -exponent)));
}

/** Dollar value of a raw Pyth price, given the feed exponent. */
export function rawToDollars(raw: bigint | number, exponent: number): number {
  return Number(raw) * Math.pow(10, exponent);
}

/**
 * Synthesize the #7 composite ETH/USD price from its two legs:
 * ETH/USD = ETH/BTC x BTC/USD. Mirrors the program's
 * `synthesize_price` (u128 math, exponent -8): the legs' exponents
 * are read live, never assumed -8.
 *
 * The synthesized price's publish time is the OLDER leg's (the ratio
 * is only as fresh as its stalest leg) and its age is the older
 * leg's age, so staleness badges and the settle window read the
 * worst leg. Confidence is the combined relative interval (display
 * only — the program checks each leg's own conf bound separately).
 */
export function synthesizePythPrice(base: PythPrice, quote: PythPrice): PythPrice {
  const dollars = quote.dollars * base.dollars;
  const price = BigInt(Math.round(dollars * Math.pow(10, 8)));
  const publishTime = base.publishTime < quote.publishTime ? base.publishTime : quote.publishTime;
  const age = Math.max(base.age, quote.age);
  const relConf =
    (Number(base.conf) / Number(base.price) || 0) + (Number(quote.conf) / Number(quote.price) || 0);
  const conf = BigInt(Math.round(Number(price) * relConf));
  return { price, conf, exponent: -8, publishTime, age, dollars };
}

/** Read both composite legs and synthesize ETH/USD (exponent -8). */
export async function readCompositePythPrice(
  connection: Connection,
  baseFeed: PublicKey,
  quoteFeed: PublicKey
): Promise<PythPrice> {
  return (await readCompositePythPriceWithLegs(connection, baseFeed, quoteFeed)).price;
}

/**
 * Read both composite legs and synthesize ETH/USD, keeping the legs
 * so the UI can badge WHICH leg is stale (the synth's age is the
 * older leg's, but the badge copy names the leg).
 */
export async function readCompositePythPriceWithLegs(
  connection: Connection,
  baseFeed: PublicKey,
  quoteFeed: PublicKey
): Promise<{ price: PythPrice; base: PythPrice; quote: PythPrice }> {
  const [base, quote] = await Promise.all([
    readPythPrice(connection, baseFeed),
    readPythPrice(connection, quoteFeed),
  ]);
  return { price: synthesizePythPrice(base, quote), base, quote };
}
