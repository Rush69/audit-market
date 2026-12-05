/**
 * Unit-level check for the H4/M4/M6/M8/M9 app fixes — run with:
 *   npx tsx verify-error-map.ts
 * from audit-market/app (uses the app's node_modules).
 *
 * Covers:
 * - M4: the exact confirmSignature timeout message is NOT retryable
 *   and says the tx may still have landed.
 * - M8: every program error code 6000-6042 maps to a plain-language
 *   message (verified against programs/audit-market/src/error.rs).
 * - #7: the composite ETH price synthesis (BTC x ETH/BTC at -8) and
 *   the composite registry entries (ETH is composite, BTC is not).
 * - M9: 6006 is action-aware (buy = already ended, resolve = not
 *   ended yet, unknown = neutral).
 * - M6: the display-stale thresholds per asset.
 * - M7: an unknown feed has no asset (never falls back to "SOL").
 * - I1: a same-millisecond market-id collision maps to plain language.
 *
 * This does NOT replace a live check: the rendered-app verification
 * (sweep button, stale badges, no-winner copy) is done in the browser.
 */
import { PublicKey } from "@solana/web3.js";
import { describeError } from "./src/lib/errors";
import { friendlyError } from "./src/lib/solana";
import {
  assetBySymbol,
  assetForFeed,
  assetForMarket,
  BTC_USD_FEED,
  ETH_BTC_FEED,
  isPriceStale,
  staleAgeThresholdSecs,
} from "./src/lib/constants";
import { synthesizePythPrice, type PythPrice } from "./src/lib/pyth";

let failures = 0;
function check(name: string, cond: boolean, got?: string) {
  if (cond) {
    console.log(`PASS  ${name}`);
  } else {
    failures++;
    console.log(`FAIL  ${name}${got !== undefined ? ` — got: ${got}` : ""}`);
  }
}

// --- M4: confirmation timeout (exact confirmSignature message) ---
const timeoutMsg =
  "Confirmation timed out — check the explorer link; the transaction may still have landed.";
const t = describeError(new Error(timeoutMsg));
check("M4 timeout is not retryable", t.retryable === false, String(t.retryable));
check("M4 timeout says it may have landed", t.message.includes("may still have landed"), t.message);
check(
  "M4 timeout does not say 'try again in a moment'",
  !t.message.includes("try again in a moment"),
  t.message
);
// A plain network timeout stays retryable.
const net = describeError(new Error("fetch failed: timed out after 30000ms"));
check("plain network timeout stays retryable", net.retryable === true, String(net.retryable));

// --- M8: every error code maps to plain language (name + number forms) ---
const cases: [number, string, RegExp][] = [
  [6000, "Unauthorized", /Only the market creator/],
  [6001, "InvalidQuestion", /between 1 and 128/],
  [6002, "InvalidFee", /at most 10%/],
  [6003, "InvalidThreshold", /above \$0/],
  [6004, "InvalidEndTimestamp", /in the future/],
  [6005, "MarketNotOpen", /no longer open for buying/],
  [6007, "MarketAlreadyResolved", /already resolved/],
  [6008, "MarketNotResolved", /not resolved yet/],
  [6009, "AmountTooSmall", /too small/],
  [6010, "AmountNotMultipleOfSharePrice", /whole number of shares/],
  [6011, "NoWinningShares", /no winning shares/],
  [6012, "AlreadyClaimed", /already claimed/],
  [6013, "NoFeesToCollect", /no fees to collect/],
  [6014, "WinnersExist", /belongs to the winners/],
  [6015, "NothingToSweep", /nothing to sweep/],
  [6016, "NothingToSync", /already matches the audit log/],
  [6017, "AuditLogFull", /audit-log page is full/],
  [6018, "PythBadFeed", /not a valid Pyth feed/],
  [6019, "PythPriceStale", /too old to settle/],
  [6020, "PythPriceNonPositive", /invalid price/],
  [6021, "PythConfidenceTooWide", /confidence interval is too wide/],
  [6022, "Overflow", /overflowed/],
  [6023, "InvalidAuditLogPage", /does not match this market/],
  [6024, "AuditLogPageNotFull", /not full yet/],
  [6025, "AuditLogPagesIncomplete", /Not all audit-log pages/],
  [6026, "FeedNotAllowlisted", /not on the supported list/],
  [6027, "FeedExponentMismatch", /unexpected price scale/],
  [6028, "EndTooFar", /within one year/],
  [6029, "SettleWindowMissed", /too far from this market's end time/],
  [6030, "RefundTooEarly", /Refunds open 7 days/],
  [6031, "NothingToRefund", /no shares to refund/],
  [6032, "ClaimDeadlinePassed", /30-day claim deadline has passed/],
  [6033, "StaleSweepTooEarly", /only be swept 30 days/],
  [6034, "SyncPayoutExceedsBuys", /more was paid out than buyers ever paid in/],
  [6035, "InsufficientMarketBalance", /keeping its rent-exempt minimum/],
  [6036, "PositionNotCloseable", /still holds claimable winnings/],
  [6037, "InvalidNewAuthority", /real address, different from the current/],
  [6038, "InvalidCompositePair", /must settle on BTC\/USD × ETH\/BTC/],
  [6039, "QuoteFeedNotAllowlisted", /not the allowlisted ETH\/BTC feed/],
  [6040, "QuoteFeedExponentMismatch", /unexpected price scale/],
  [6041, "CompositeFeedLocked", /only be set before the first buy/],
  [6042, "ProposalExpired", /expired/],
];
for (const [code, name, re] of cases) {
  const byName = friendlyError(new Error(`AnchorError: ${name}`));
  check(`M8 ${code} ${name} (by name)`, re.test(byName), byName);
  const byNum = friendlyError(new Error(`Error Number: ${code}`));
  check(`M8 ${code} ${name} (by number)`, re.test(byNum), byNum);
  // describeError must agree (it is what the toasts actually use) —
  // except 6019/6020/6021, which describeError deliberately collapses
  // into one retryable "stale or uncertain" message.
  const viaDescribe = describeError(new Error(`AnchorError: ${name}`));
  if (code === 6019 || code === 6020 || code === 6021) {
    check(
      `M8 ${code} via describeError (generic retryable pyth message)`,
      /stale or uncertain/.test(viaDescribe.message) && viaDescribe.retryable === true,
      viaDescribe.message
    );
  } else {
    check(`M8 ${code} via describeError`, re.test(viaDescribe.message), viaDescribe.message);
  }
}

// --- M9: 6006 action-aware ---
const buy6006 = friendlyError(new Error("MarketNotEnded"), "buy");
check("M9 buy 6006 = already ended", /already ended/.test(buy6006), buy6006);
check("M9 buy 6006 does not say 'not ended yet'", !buy6006.includes("not ended yet"), buy6006);
const res6006 = friendlyError(new Error("MarketNotEnded"), "resolve");
check("M9 resolve 6006 = not ended yet", /has not ended yet/.test(res6006), res6006);
const def6006 = friendlyError(new Error("Error Number: 6006"));
check("M9 default 6006 is neutral", /ended for buying/.test(def6006), def6006);

// --- M6: display-stale thresholds ---
check("M6 SOL 60s is fresh", isPriceStale("SOL", 60) === false);
check("M6 SOL 121s is stale", isPriceStale("SOL", 121) === true);
check("M6 BTC 299s is fresh", isPriceStale("BTC", 299) === false);
check("M6 BTC 301s is stale", isPriceStale("BTC", 301) === true);
check("M6 BTC 200s is fresh (slower cadence)", isPriceStale("BTC", 200) === false);
check("M6 null age is not stale", isPriceStale("SOL", null) === false);

// --- M7: an unknown feed has no asset — the UI must never fall back to "SOL" ---
check(
  "M7 unknown feed has no asset",
  assetForFeed(new PublicKey("4cSM2e6rvbGQUFiJbqytoVMi5GgghSMr8LwVrT9VPSPo")) === null
);
check(
  "M7 unknown feed falls back to the 120s staleness threshold, not SOL's label",
  staleAgeThresholdSecs("Unknown feed" as never) === 120
);

// --- #7: composite ETH synthesis (mirrors the program's synthesize_price) ---
function leg(price: bigint, age: number, publishTime: bigint): PythPrice {
  return { price, conf: 1000n, exponent: -8, publishTime, age, dollars: Number(price) * 1e-8 };
}
// BTC $60,000 x ETH/BTC 0.05 = ETH $3,000.00 at exponent -8.
const synth = synthesizePythPrice(leg(6_000_000_000_000n, 10, 1_000n), leg(5_000_000n, 20, 999n));
check("#7 synth price is $3,000 at -8", synth.price === 300_000_000_000n && synth.exponent === -8 && Math.abs(synth.dollars - 3000) < 1e-9, `${synth.price} exp ${synth.exponent} $${synth.dollars}`);
check("#7 synth publish time is the older leg", synth.publishTime === 999n, String(synth.publishTime));
check("#7 synth age is the older leg's age", synth.age === 20, String(synth.age));
// Non -8 legs still combine (exponents read live, never assumed).
const synth2 = synthesizePythPrice(
  { price: 6_000_000_000n, conf: 1n, exponent: -6, publishTime: 1n, age: 0, dollars: 6000 },
  { price: 500_000n, conf: 1n, exponent: -6, publishTime: 1n, age: 0, dollars: 0.05 }
);
check("#7 synth with -6 legs is $300 at -8", synth2.price === 30_000_000_000n && synth2.exponent === -8, `${synth2.price}`);

// --- #7: composite registry entries ---
check("#7 ETH entry is composite on the BTC base feed", assetBySymbol("ETH").composite?.quoteFeed.equals(ETH_BTC_FEED) === true);
check("#7 ETH entry's base feed is BTC/USD", assetBySymbol("ETH").feed?.equals(BTC_USD_FEED) === true);
check("#7 BTC entry is not composite", assetBySymbol("BTC").composite === undefined);
check(
  "#7 assetForMarket: BTC feed + record = ETH",
  assetForMarket(BTC_USD_FEED, { quoteFeed: ETH_BTC_FEED })?.symbol === "ETH"
);
check(
  "#7 assetForMarket: BTC feed + no record = BTC",
  assetForMarket(BTC_USD_FEED, null)?.symbol === "BTC"
);
check("#7 ETH display-stale threshold is 120s", isPriceStale("ETH", 119) === false && isPriceStale("ETH", 121) === true);

// --- I1: a same-millisecond market-id collision maps to plain language ---
const idCollision = friendlyError(
  new Error("Allocate: account Address { address: 11111111111111111111111111111111 } already in use")
);
check("I1 already-in-use maps to a retry hint", /new ID will be used/.test(idCollision), idCollision);

console.log(failures === 0 ? "\nALL CHECKS PASSED." : `\n${failures} CHECK(S) FAILED.`);
process.exit(failures === 0 ? 0 : 1);
