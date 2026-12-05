/**
 * Live proof of L8 (close_position) on devnet.
 *
 * Closes one buyer's already-claimed position on the M1+M2 proof
 * market and verifies the rent returns: the position account is
 * gone, a kind-11 entry is appended with the rent amount, the
 * buyer's balance rises by rent minus the tx fee, and
 * total_paid_out is unchanged (rent is not a payout).
 *
 * The buyer keypair comes from client/proof-m1m2-state.json (the
 * five fresh buyers of the M1+M2 proof market — mode 600).
 *
 * Sends raw + polls (no websocket — see paged-log.ts sendRawAndConfirm).
 *
 * Run: npx tsx client/prove-close-position.ts [BUYER_LABEL]
 *   Default buyer: B (a YES winner who claimed). Market is fixed:
 *   BQRjXyUWvgSWWv2DArXFfShyLQF9YEUU46CiNfRmduxY.
 */
import * as anchor from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey, SystemProgram, LAMPORTS_PER_SOL } from "@solana/web3.js";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { fetchPagedLog, pollUntil, prevPageMeta, sendRawAndConfirm } from "./paged-log";

const RPC_URL = process.env.RPC_URL ?? "https://api.devnet.solana.com";
const MARKET = new PublicKey("BQRjXyUWvgSWWv2DArXFfShyLQF9YEUU46CiNfRmduxY");
const LABEL = process.argv[2] ?? "B";

function positionPda(market: PublicKey, owner: PublicKey, programId: PublicKey) {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("position"), market.toBuffer(), owner.toBuffer()],
    programId
  )[0];
}

async function main() {
  const state = JSON.parse(
    fs.readFileSync(path.join(__dirname, "proof-m1m2-state.json"), "utf-8")
  );
  const buyerRec = state.buyers.find((b: any) => b.label === LABEL);
  if (!buyerRec) throw new Error(`no buyer labelled ${LABEL} in proof-m1m2-state.json`);
  const buyer = Keypair.fromSecretKey(Uint8Array.from(buyerRec.secret));
  console.log(`buyer ${LABEL}:`, buyer.publicKey.toBase58(), `(side ${buyerRec.side})`);

  const keypairPath = path.join(os.homedir(), ".config", "solana", "id.json");
  const secret = JSON.parse(fs.readFileSync(keypairPath, "utf-8"));
  const dev = Keypair.fromSecretKey(Uint8Array.from(secret));

  const connection = new Connection(RPC_URL, { commitment: "confirmed", confirmTransactionInitialTimeout: 120_000 });
  const wallet = new anchor.Wallet(dev);
  const provider = new anchor.AnchorProvider(connection, wallet, { commitment: "confirmed" });
  anchor.setProvider(provider);

  const idl = JSON.parse(
    fs.readFileSync(path.join(__dirname, "..", "target", "idl", "audit_market.json"), "utf-8")
  );
  const program: any = new anchor.Program(idl, provider);
  const programId = program.programId;
  console.log("program:", programId.toBase58());

  const market: any = await program.account.market.fetch(MARKET);
  console.log("question:", market.question);
  console.log("status:", JSON.stringify(market.status));
  console.log("totalPaidOut before:", market.totalPaidOut.toString());
  const position = positionPda(MARKET, buyer.publicKey, programId);
  const posBefore: any = await program.account.position.fetch(position);
  console.log("position claimed:", posBefore.claimed, "yes:", posBefore.yesShares.toString(), "no:", posBefore.noShares.toString());
  if (!posBefore.claimed) throw new Error("position has not claimed — pick a buyer who claimed (B, C) or a loser after resolve");
  const posInfo = await connection.getAccountInfo(position);
  const rent = posInfo ? posInfo.lamports : 0;
  console.log("position rent (lamports):", rent);
  const balBefore = await connection.getBalance(buyer.publicKey);
  console.log("buyer balance before:", balBefore / LAMPORTS_PER_SOL, "SOL");
  // The M1+M2 proof returned the buyers' leftovers to dev, so B holds
  // 0 SOL and cannot pay the close tx fee. Fund B with 0.001 SOL
  // from dev first; it is swept back to dev at the end.
  let funded = 0;
  if (balBefore < 5000) {
    funded = 0.001 * LAMPORTS_PER_SOL;
    const fundTx = new anchor.web3.Transaction().add(
      SystemProgram.transfer({ fromPubkey: dev.publicKey, toPubkey: buyer.publicKey, lamports: funded })
    );
    await sendRawAndConfirm(connection, fundTx, [dev], `fund buyer ${LABEL} for the close fee`);
  }

  const paged = await fetchPagedLog(program, MARKET);
  const tx = await program.methods
    .closePosition(market.marketId, paged.currentPageIndex)
    .accounts({
      owner: buyer.publicKey,
      market: MARKET,
      position,
      auditLog: paged.currentPagePda,
    })
    .remainingAccounts(prevPageMeta(MARKET, programId, paged.currentPageIndex))
    .transaction();
  const sig = await sendRawAndConfirm(connection, tx, [buyer], `close_position ${LABEL}`);
  console.log("explorer: https://explorer.solana.com/tx/" + sig + "?cluster=devnet");

  await pollUntil(
    async () => {
      const ai = await connection.getAccountInfo(position);
      return ai === null ? true : null;
    },
    { label: "position account to be gone" }
  );
  const balAfter = await connection.getBalance(buyer.publicKey);
  console.log("buyer balance after:", balAfter / LAMPORTS_PER_SOL, "SOL");
  console.log(`rent returned: ${balAfter - balBefore} lamports (rent ${rent} minus 5000 tx fee${funded ? `, plus ${funded} funding` : ""})`);
  if (balAfter - balBefore !== rent - 5000 + funded) {
    throw new Error(`balance delta ${balAfter - balBefore} != rent - 5000 + funding (${rent - 5000 + funded})`);
  }
  const marketAfter: any = await program.account.market.fetch(MARKET);
  console.log("totalPaidOut after:", marketAfter.totalPaidOut.toString());
  if (marketAfter.totalPaidOut.toString() !== market.totalPaidOut.toString()) {
    throw new Error("totalPaidOut changed — rent must not count as a payout");
  }
  const logAfter = await fetchPagedLog(program, MARKET);
  const last = logAfter.entries[logAfter.entries.length - 1];
  console.log("last entry: seq", last.seq.toString(), "kind", last.kind, "amount", last.amount.toString());
  if (last.kind !== 11) throw new Error("last audit entry is not kind 11 (PositionClosed)");
  if (last.amount.toString() !== String(rent)) throw new Error("kind-11 amount is not the rent");
  console.log(`\nCLOSE POSITION PROVEN LIVE: buyer ${LABEL}'s claimed position closed, ${rent} lamports of rent returned.`);

  // Sweep everything back to dev so nothing is stranded in the buyer
  // keypair: balance minus one tx fee.
  const balNow = await connection.getBalance(buyer.publicKey);
  if (balNow > 5000) {
    const sweepTx = new anchor.web3.Transaction().add(
      SystemProgram.transfer({ fromPubkey: buyer.publicKey, toPubkey: dev.publicKey, lamports: balNow - 5000 })
    );
    await sendRawAndConfirm(connection, sweepTx, [buyer], `sweep buyer ${LABEL} balance back to dev`);
    console.log(`swept ${balNow - 5000} lamports back to dev; buyer ${LABEL} balance now 0.`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
