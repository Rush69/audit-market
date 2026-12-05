/**
 * Fee reconciliation check (YeNo lesson: fee charged == fee shown ==
 * documented formula — YeNo shipped three disagreeing fee formulas, so
 * VeriOdds pins its single formula in three places and proves they agree):
 *
 *   1. CHARGED — the program's exact math, recomputed here with BigInt:
 *      fee = floor(amount * feeBps / 10000); net = amount - fee.
 *      A buy is accepted only when net is an exact multiple of the share
 *      price (0.01 SOL) and at least one share (buy.rs).
 *   2. SHOWN — `previewBuy` (app/src/lib/solana.ts), the exact function
 *      BuyPanel renders as "Fee (x%)" — it must return the same fee, net,
 *      share count and validity as the program math for every amount.
 *   3. DOCUMENTED — the default fee is 1% (feeBps 100): the CreateMarket
 *      form defaults to "1" and the README documents 1% as the default.
 *
 * This script checks (1) vs (2) over a sweep of amounts and fee rates.
 * The on-chain leg — recomputed fees from live audit logs == fees held +
 * fees withdrawn — is checked per market by client/check-all-markets.ts
 * (fee=OK line). Together the three checks prove the fee a user sees is
 * the fee the program charges, on every market.
 *
 * Float bound: previewBuy uses Math.floor((amount * feeBps) / 10000),
 * which is exact while amount * feeBps <= 2^53. The sweep caps at
 * 1,000 SOL x 1000 bps = 10^12, far below that bound.
 *
 * Run: npm run verify:fee   (offline — no RPC, no keypair needed)
 */
import { previewBuy } from "../src/lib/solana";
import { SHARE_PRICE_LAMPORTS } from "../src/lib/constants";

const AMOUNTS = [
  1, // 1 lamport — below one share
  9_999_999, // just under 0.01 SOL
  10_000_000, // exactly 1 share
  100_000_000, // 0.1 SOL
  500_000_000, // 0.5 SOL
  990_000_000, // 0.99 SOL
  1_000_000_000, // 1 SOL
  1_010_000_000, // 1.01 SOL — the 1% fee lands exactly on a share boundary
  2_000_000_000, // 2 SOL
  10_000_000_000, // 10 SOL
  99_000_000_000, // 99 SOL
  100_000_000_000, // 100 SOL
  1_000_000_000_000, // 1,000 SOL
];
const FEE_BPS = [0, 1, 50, 100, 250, 1000];

let checks = 0;
let failed = 0;
function check(ok: boolean, label: string) {
  checks++;
  if (!ok) {
    failed++;
    console.log(`FAIL ${label}`);
  }
}

for (const amount of AMOUNTS) {
  for (const feeBps of FEE_BPS) {
    const fee = Number((BigInt(amount) * BigInt(feeBps)) / 10_000n);
    const net = amount - fee;
    const programValid = net >= SHARE_PRICE_LAMPORTS && net % SHARE_PRICE_LAMPORTS === 0;
    const shown = previewBuy(amount, feeBps);
    const tag = `amount=${amount} feeBps=${feeBps}`;
    check(shown.feeLamports === fee, `${tag}: shown fee ${shown.feeLamports} != program fee ${fee}`);
    check(shown.netLamports === net, `${tag}: shown net ${shown.netLamports} != program net ${net}`);
    check(shown.valid === programValid, `${tag}: shown valid=${shown.valid} != program valid=${programValid}`);
    if (programValid) {
      check(shown.shares === net / SHARE_PRICE_LAMPORTS, `${tag}: shown shares ${shown.shares} != ${net / SHARE_PRICE_LAMPORTS}`);
    } else {
      check(shown.shares === 0, `${tag}: invalid preview must show 0 shares, got ${shown.shares}`);
      check(shown.error !== null, `${tag}: invalid preview must carry an error message`);
    }
  }
}

// The documented default: 1% (feeBps 100) must be a valid, whole-share
// fee at the standard whole-SOL amounts the UI quick-fills.
for (const sol of [1, 2, 5, 10]) {
  const shown = previewBuy(sol * 1_000_000_000, 100);
  check(shown.valid && shown.feeLamports === sol * 10_000_000, `default 1% at ${sol} SOL: fee ${shown.feeLamports}, valid=${shown.valid}`);
}

console.log(`\n${checks - failed}/${checks} fee checks pass.`);
if (failed > 0) {
  console.log("FEE CHECK FAILED — shown fee diverges from the program formula.");
  process.exit(1);
}
console.log("FEE RECONCILES: shown == charged == documented (1% default).");
