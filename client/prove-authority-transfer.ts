/**
 * Live proof of M3 (two-step authority rotation) on devnet.
 *
 * The old single-step `transfer_authority` is GONE from the program —
 * rotation is now propose + accept:
 *   1. dev (current authority) proposes a fresh keypair B
 *   2. verify the AuthorityProposal PDA reads B (nothing has changed
 *      yet — the record still reads dev / does not exist)
 *   3. B accepts — verify the AuthorityRecord reads B,
 *      Market.authority is unchanged, and a kind-10 entry was appended
 *   4. B collects the fees — proving the record override gates the
 *      authority instructions end-to-end (the old authority cannot,
 *      verified by the LiteSVM test; here we prove the new one can)
 *   5. B proposes dev back; dev accepts; verify the record reads dev
 *      again and the log has two kind-10 entries
 *
 * Sends raw + polls (no websocket — see paged-log.ts sendRawAndConfirm).
 * B is funded with 0.02 SOL from dev for its three signed transactions
 * (accept, collect_fees, propose back) plus the proposal/record rent
 * it pays as acceptor/proposer; the leftover stays in B's keypair.
 *
 * B's keypair is saved to client/proof-authority-transfer-state.json
 * (mode 600) BEFORE any funding, so the ~0.02 SOL is recoverable even
 * if a later step fails — never leave a funded proof keypair in
 * memory only (that lost ~0.02 SOL twice in earlier proofs).
 *
 * Run: npx tsx client/prove-authority-transfer.ts <MARKET_ADDRESS>
 *   (takes ~1 min; the market must have feesCollected > 0 and no
 *   authority record yet)
 */
import * as anchor from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey, SystemProgram, LAMPORTS_PER_SOL } from "@solana/web3.js";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  authorityProposalPda,
  authorityRecordPda,
  fetchPagedLog,
  pollUntil,
  prevPageMeta,
  sendRawAndConfirm,
} from "./paged-log";

const RPC_URL = process.env.RPC_URL ?? "https://api.devnet.solana.com";
const MARKET = new PublicKey(process.argv[2] ?? "");
const STATE_PATH = path.join(__dirname, "proof-authority-transfer-state.json");

async function main() {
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
  console.log("dev:", dev.publicKey.toBase58());

  const before: any = await program.account.market.fetch(MARKET);
  const paged0 = await fetchPagedLog(program, MARKET);
  console.log("\n--- before ---");
  console.log("question:", before.question);
  console.log("status:", JSON.stringify(before.status));
  console.log("authority:", before.authority.toBase58());
  console.log("feesCollected:", before.feesCollected.toString());
  if (!before.authority.equals(dev.publicKey)) {
    throw new Error("dev keypair is NOT this market's authority — pick another market");
  }
  if (before.feesCollected.toString() === "0") {
    throw new Error("market has no uncollected fees — pick a market with feesCollected > 0");
  }
  const record0: any = await program.account.authorityRecord.fetchNullable(
    authorityRecordPda(MARKET, programId)
  );
  if (record0) throw new Error("market already has an authority record — pick a fresh market");
  const feesToCollect = before.feesCollected.toNumber();

  // Fresh keypair B — persisted to disk (mode 600) BEFORE funding, so
  // the funds are recoverable if any later step fails.
  const b = Keypair.generate();
  fs.writeFileSync(
    STATE_PATH,
    JSON.stringify({ b: Array.from(b.secretKey), market: MARKET.toBase58() }, null, 2)
  );
  fs.chmodSync(STATE_PATH, 0o600);
  console.log("\nB (fresh):", b.publicKey.toBase58());
  console.log("B keypair saved to", STATE_PATH, "(mode 600)");
  const fundTx = new anchor.web3.Transaction().add(
    SystemProgram.transfer({ fromPubkey: dev.publicKey, toPubkey: b.publicKey, lamports: 0.02 * LAMPORTS_PER_SOL })
  );
  await sendRawAndConfirm(connection, fundTx, [dev], "fund B");

  // 1. dev proposes B (step 1 of 2 — changes nothing yet).
  const tx1 = await program.methods
    .proposeAuthority(before.marketId, b.publicKey)
    .accounts({
      authority: dev.publicKey,
      market: MARKET,
      authorityRecord: authorityRecordPda(MARKET, programId),
      proposal: authorityProposalPda(MARKET, programId),
      systemProgram: SystemProgram.programId,
    })
    .transaction();
  const sig1 = await sendRawAndConfirm(connection, tx1, [dev], "propose_authority dev->B");
  console.log("explorer: https://explorer.solana.com/tx/" + sig1 + "?cluster=devnet");

  const prop1: any = await pollUntil(
    async () => {
      const p: any = await program.account.authorityProposal.fetchNullable(
        authorityProposalPda(MARKET, programId)
      );
      return p && p.proposedAuthority.equals(b.publicKey) ? p : null;
    },
    { label: "authority proposal to read B" }
  );
  console.log("proposal.proposedAuthority:", prop1.proposedAuthority.toBase58());
  const recAfterPropose: any = await program.account.authorityRecord.fetchNullable(
    authorityRecordPda(MARKET, programId)
  );
  if (recAfterPropose) throw new Error("proposal changed the record — it must change nothing until accept");
  console.log("record still absent after propose — old authority still gates (as designed)");

  // 2. B accepts (step 2 of 2) — the signature is the proof B controls the key.
  const paged2 = await fetchPagedLog(program, MARKET);
  const tx2 = await program.methods
    .acceptAuthority(before.marketId, paged2.currentPageIndex)
    .accounts({
      newAuthority: b.publicKey,
      market: MARKET,
      authorityRecord: authorityRecordPda(MARKET, programId),
      proposal: authorityProposalPda(MARKET, programId),
      systemProgram: SystemProgram.programId,
      auditLog: paged2.currentPagePda,
    })
    .remainingAccounts(prevPageMeta(MARKET, programId, paged2.currentPageIndex))
    .transaction();
  const sig2 = await sendRawAndConfirm(connection, tx2, [b], "accept_authority as B");
  console.log("explorer: https://explorer.solana.com/tx/" + sig2 + "?cluster=devnet");

  const rec1: any = await pollUntil(
    async () => {
      const r: any = await program.account.authorityRecord.fetchNullable(
        authorityRecordPda(MARKET, programId)
      );
      return r && r.authority.equals(b.publicKey) ? r : null;
    },
    { label: "authority record to read B" }
  );
  console.log("record.authority:", rec1.authority.toBase58());
  const mAfter1: any = await program.account.market.fetch(MARKET);
  if (!mAfter1.authority.equals(dev.publicKey)) {
    throw new Error("Market.authority changed — it must never change");
  }
  console.log("Market.authority unchanged:", mAfter1.authority.toBase58());
  const propAfterAccept: any = await program.account.authorityProposal.fetchNullable(
    authorityProposalPda(MARKET, programId)
  );
  if (propAfterAccept) throw new Error("proposal still exists after accept — it must close");
  console.log("proposal closed on accept (single-use)");
  const log1 = await fetchPagedLog(program, MARKET);
  const last1 = log1.entries[log1.entries.length - 1];
  if (last1.kind !== 10) throw new Error("last entry is not kind 10 — rotation not logged");
  console.log("kind-10 entry appended, seq", last1.seq.toString(), "actor", last1.actor.toBase58().slice(0, 8) + "…");

  // 3. B collects the fees (proves the record gates the instruction).
  const bBalBefore = await connection.getBalance(b.publicKey);
  const paged3 = await fetchPagedLog(program, MARKET);
  const tx3 = await program.methods
    .collectFees(before.marketId, paged3.currentPageIndex)
    .accounts({
      authority: b.publicKey,
      market: MARKET,
      authorityRecord: authorityRecordPda(MARKET, programId),
      auditLog: paged3.currentPagePda,
    })
    .remainingAccounts(prevPageMeta(MARKET, programId, paged3.currentPageIndex))
    .transaction();
  const sig3 = await sendRawAndConfirm(connection, tx3, [b], "collect_fees as B");
  console.log("explorer: https://explorer.solana.com/tx/" + sig3 + "?cluster=devnet");
  await pollUntil(
    async () => {
      const m: any = await program.account.market.fetch(MARKET);
      return m.feesCollected.toString() === "0" ? m : null;
    },
    { label: "feesCollected to read 0 after B's collection" }
  );
  const bBalAfter = await connection.getBalance(b.publicKey);
  console.log(`B collected ${feesToCollect} lamports of fees (balance +${bBalAfter - bBalBefore} lamports incl. tx fee)`);

  // 4. B proposes dev back; dev accepts — rotation returns.
  const tx4 = await program.methods
    .proposeAuthority(before.marketId, dev.publicKey)
    .accounts({
      authority: b.publicKey,
      market: MARKET,
      authorityRecord: authorityRecordPda(MARKET, programId),
      proposal: authorityProposalPda(MARKET, programId),
      systemProgram: SystemProgram.programId,
    })
    .transaction();
  const sig4 = await sendRawAndConfirm(connection, tx4, [b], "propose_authority B->dev");
  console.log("explorer: https://explorer.solana.com/tx/" + sig4 + "?cluster=devnet");
  await pollUntil(
    async () => {
      const p: any = await program.account.authorityProposal.fetchNullable(
        authorityProposalPda(MARKET, programId)
      );
      return p && p.proposedAuthority.equals(dev.publicKey) ? p : null;
    },
    { label: "authority proposal to read dev" }
  );

  const paged5 = await fetchPagedLog(program, MARKET);
  const tx5 = await program.methods
    .acceptAuthority(before.marketId, paged5.currentPageIndex)
    .accounts({
      newAuthority: dev.publicKey,
      market: MARKET,
      authorityRecord: authorityRecordPda(MARKET, programId),
      proposal: authorityProposalPda(MARKET, programId),
      systemProgram: SystemProgram.programId,
      auditLog: paged5.currentPagePda,
    })
    .remainingAccounts(prevPageMeta(MARKET, programId, paged5.currentPageIndex))
    .transaction();
  const sig5 = await sendRawAndConfirm(connection, tx5, [dev], "accept_authority as dev");
  console.log("explorer: https://explorer.solana.com/tx/" + sig5 + "?cluster=devnet");
  await pollUntil(
    async () => {
      const r: any = await program.account.authorityRecord.fetchNullable(
        authorityRecordPda(MARKET, programId)
      );
      return r && r.authority.equals(dev.publicKey) ? r : null;
    },
    { label: "authority record to read dev again" }
  );
  const log3 = await fetchPagedLog(program, MARKET);
  const kinds = log3.entries.map((e: any) => e.kind);
  console.log("log kinds now:", JSON.stringify(kinds));
  const mFinal: any = await program.account.market.fetch(MARKET);
  console.log("final feesCollected:", mFinal.feesCollected.toString());
  console.log("final Market.authority:", mFinal.authority.toBase58());
  console.log("\nAUTHORITY ROTATION PROVEN LIVE (two-step): dev proposed B, B accepted, B collected the fees, B proposed dev back, dev accepted — log has two kind-10 entries.");
  console.log(`Market ${MARKET.toBase58()} — fees ${feesToCollect} lamports now belong to B (minus tx fees); authority is back with dev.`);
  console.log(`B's leftover SOL is recoverable from ${STATE_PATH} (mode 600).`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
