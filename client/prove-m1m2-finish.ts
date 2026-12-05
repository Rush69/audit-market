/**
 * M1+M2 live proof — PHASE 2 (finish). Run after prove-m1m2-setup.ts.
 *
 * The setup run was cut short by the market's end time (D/E/F's NO
 * buys failed with MarketNotEnded after the end) — so this script
 * derives EVERYTHING from on-chain state instead of assuming the
 * planned 3-YES/4-NO layout: it reads the pools and each buyer's
 * position, computes the expected payouts and dust from the actual
 * numbers, then proves M1 (mid-settlement reconcile after the first
 * claim) and M2 (kind-9 dust entry at the final claim, when dust > 0).
 *
 * Actual landed layout (verified on-chain): YES 3 shares (creator,
 * B, C), NO 1 share (creator), distributable 40,000,000, fee 0.
 * - YES wins: payouts 13,333,333 x3, dust 1 (kind 9) — full proof.
 * - NO wins: creator is the only NO holder, exact 40,000,000 payout,
 *   no multi-winner case — M1/M2 stay LiteSVM-only (the script says
 *   so plainly and still cleans the market up).
 *
 * Run: npx tsx client/prove-m1m2-finish.ts
 */
import * as anchor from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey, SystemProgram, LAMPORTS_PER_SOL } from "@solana/web3.js";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { fetchPagedLog } from "./paged-log";

const RPC_URL = process.env.RPC_URL ?? "https://api.devnet.solana.com";
const LIVE_FEED = new PublicKey("7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE");
const STATE_PATH = path.join(__dirname, "proof-m1m2-state.json");
const LOG_PATH = path.join(__dirname, "proof-m1m2.log");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function log(line: string) {
  console.log(line);
  fs.appendFileSync(LOG_PATH, line + "\n");
}

function logPda(market: PublicKey, programId: PublicKey) {
  return PublicKey.findProgramAddressSync([Buffer.from("audit_log"), market.toBuffer()], programId)[0];
}
/** PDA for a market's composite-feed record: ["composite_feed", market]
 * (#7). Must be passed to every resolve, even for plain markets — the
 * program reads it manually and takes the legacy path when it holds
 * no data. For a plain market the quote account is the base feed
 * again (ignored on the legacy path). */
function compositeFeedPda(market: PublicKey, programId: PublicKey) {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("composite_feed"), market.toBuffer()],
    programId
  )[0];
}

function positionPda(market: PublicKey, owner: PublicKey, programId: PublicKey) {
  return PublicKey.findProgramAddressSync([Buffer.from("position"), market.toBuffer(), owner.toBuffer()], programId)[0];
}

function assertIdentity(tag: string, m: any, paged: any) {
  let gross = 0, feesAccrued = 0, dust = 0, paidOut = 0, withdrawn = 0;
  for (const e of paged.entries) {
    const amount = e.amount.toNumber();
    if (e.kind === 1) { gross += amount; feesAccrued += Math.floor((amount * m.feeBps) / 10000); }
    else if (e.kind === 3 || e.kind === 5 || e.kind === 7 || e.kind === 8) paidOut += amount;
    else if (e.kind === 4) withdrawn += amount;
    else if (e.kind === 9) dust += amount;
  }
  const pools = m.yesPool.toNumber() + m.noPool.toNumber();
  const feesHeld = m.feesCollected.toNumber();
  const paidOutOnChain = m.totalPaidOut.toNumber();
  const seqs = paged.entries.map((e: any) => e.seq.toNumber()).sort((a: number, b: number) => a - b);
  const seqOk = seqs.every((s: number, i: number) => s === i);
  const ok =
    gross === pools + feesHeld + paidOutOnChain + withdrawn &&
    paidOut === paidOutOnChain &&
    feesAccrued + dust === feesHeld + withdrawn &&
    seqOk;
  log(
    `[${tag}] gross=${gross} pools=${pools} feesHeld=${feesHeld} paidOut=${paidOutOnChain} ` +
    `withdrawn=${withdrawn} dust=${dust} logPaid=${paidOut} seqOk=${seqOk} => ${ok ? "RECONCILES" : "FAIL"}`
  );
  if (!ok) throw new Error(`identity failed at ${tag}`);
  return { gross, pools, feesHeld, paidOut: paidOutOnChain, dust };
}

async function main() {
  if (!fs.existsSync(STATE_PATH)) throw new Error("no state file — run prove-m1m2-setup.ts first");
  const state = JSON.parse(fs.readFileSync(STATE_PATH, "utf-8"));
  const keypairPath = path.join(os.homedir(), ".config", "solana", "id.json");
  const secret = JSON.parse(fs.readFileSync(keypairPath, "utf-8"));
  const creator = Keypair.fromSecretKey(Uint8Array.from(secret));
  const connection = new Connection(RPC_URL, { commitment: "confirmed", confirmTransactionInitialTimeout: 120_000 });
  const wallet = new anchor.Wallet(creator);
  const provider = new anchor.AnchorProvider(connection, wallet, { commitment: "confirmed" });
  anchor.setProvider(provider);

  const origSendAndConfirm = provider.sendAndConfirm.bind(provider);
  (provider as any).sendAndConfirm = async (tx: any, signers?: any, opts?: any): Promise<string> => {
    try {
      return await origSendAndConfirm(tx, signers, opts);
    } catch (e: any) {
      const sig = e?.signature;
      if (typeof sig !== "string") throw e;
      log(`confirm timed out for ${sig.slice(0, 8)}…, polling status (60s cap)…`);
      for (let i = 0; i < 12; i++) {
        let s: any = null;
        try {
          s = (await connection.getSignatureStatus(sig, { searchTransactionHistory: true }))?.value ?? null;
        } catch { s = null; }
        if (s && (s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized")) {
          if (s.err) throw new Error(`transaction ${sig} failed on-chain: ${JSON.stringify(s.err)}`);
          log(`…landed on-chain (${s.confirmationStatus})`);
          return sig;
        }
        await sleep(5000);
      }
      throw e;
    }
  };

  const idl = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "target", "idl", "audit_market.json"), "utf-8"));
  const program: any = new anchor.Program(idl, provider);
  const programId = program.programId;
  const market = new PublicKey(state.market);
  const marketId = new anchor.BN(state.marketId);
  const logAcct = logPda(market, programId);
  log(`market: ${market.toBase58()} end: ${new Date(state.endSecs * 1000).toISOString()}`);

  async function attempt(label: string, send: () => Promise<string>, landed: () => Promise<boolean>): Promise<string> {
    for (let n = 1; n <= 2; n++) {
      try {
        const sig = await send();
        log(`${label}: sent ${sig.slice(0, 16)}… (attempt ${n})`);
        return sig;
      } catch (e: any) {
        const msg = e instanceof Error ? e.message : String(e);
        log(`${label}: attempt ${n} failed: ${msg.slice(0, 200)}`);
        await sleep(3000);
        if (await landed()) {
          log(`${label}: effect already on-chain — NOT re-sending`);
          return "already-landed";
        }
        if (n === 2) throw new Error(`${label} failed twice, effect not on-chain — aborting`);
      }
    }
    throw new Error("unreachable");
  }

  // Read the ACTUAL layout from chain (setup may have been partial).
  let m: any = await program.account.market.fetch(market);
  log(`pre-resolve pools: yes=${m.yesPool.toString()} no=${m.noPool.toString()} totalYes=${m.totalYesShares.toString()} totalNo=${m.totalNoShares.toString()}`);
  const allBuyers: { label: string; keypair: Keypair }[] = [
    { label: "creator", keypair: creator },
    ...state.buyers.map((b: any) => ({ label: b.label, keypair: Keypair.fromSecretKey(Uint8Array.from(b.secret)) })),
  ];
  const positions = new Map<string, any>();
  for (const b of allBuyers) {
    const p: any = await (program.account as any).position.fetchNullable(positionPda(market, b.keypair.publicKey, programId));
    if (p) positions.set(b.label, { keypair: b.keypair, yes: p.yesShares.toNumber(), no: p.noShares.toNumber() });
  }
  log(`positions on-chain: ${JSON.stringify([...positions.entries()].map(([l, p]) => `${l}: YES ${p.yes} / NO ${p.no}`))}`);

  // Wait until end+10s, then resolve (end already passed — resolves immediately).
  const waitMs = (state.endSecs + 10) * 1000 - Date.now();
  if (waitMs > 0) {
    log(`waiting ${Math.round(waitMs / 1000)}s for the end time…`);
    await sleep(waitMs);
  }
  await attempt(
    "resolve",
    () =>
      program.methods
        .resolve(marketId, 0)
        .accounts({ caller: creator.publicKey, market, pythFeed: LIVE_FEED, compositeFeed: compositeFeedPda(market, programId), quoteFeedAccount: LIVE_FEED, auditLog: logAcct })
        .rpc(),
    async () => {
      const mm: any = await program.account.market.fetch(market);
      return JSON.stringify(mm.status) !== JSON.stringify({ open: {} });
    }
  );
  for (let i = 0; i < 12; i++) {
    m = await program.account.market.fetch(market);
    if (JSON.stringify(m.status) !== JSON.stringify({ open: {} })) break;
    await sleep(5000);
  }
  const winner = JSON.stringify(m.status);
  log(`status after resolve: ${winner}`);
  if (winner === JSON.stringify({ open: {} })) throw new Error("market still open after resolve");
  const yesWon = winner === JSON.stringify({ resolvedYes: {} });

  const distributable = m.yesPool.toNumber() + m.noPool.toNumber() + m.totalPaidOut.toNumber();
  const totalWinning = yesWon ? m.totalYesShares.toNumber() : m.totalNoShares.toNumber();
  const winners = [...positions.values()]
    .filter((p) => (yesWon ? p.yes : p.no) > 0)
    .map((p) => ({ keypair: p.keypair, label: [...positions.entries()].find(([, v]) => v === p)![0], shares: yesWon ? p.yes : p.no }));
  const payouts = winners.map((w) => Math.floor((w.shares * distributable) / totalWinning));
  const expectedDust = distributable - payouts.reduce((a: number, b: number) => a + b, 0);
  log(`distributable=${distributable} totalWinning=${totalWinning} winners=${winners.map((w) => `${w.label}(${w.shares})`).join(", ")} expected payouts=${JSON.stringify(payouts)} expected dust=${expectedDust}`);
  if (winners.length < 2) {
    log(`ONLY ${winners.length} winner — no multi-winner case on this market; M1/M2 stay LiteSVM-only. Cleaning up with a single claim.`);
  }

  async function claim(claimer: Keypair) {
    const pos = positionPda(market, claimer.publicKey, programId);
    await attempt(
      `claim by ${claimer.publicKey.toBase58().slice(0, 8)}…`,
      () =>
        program.methods
          .claim(marketId, 0)
          .accounts({ claimer: claimer.publicKey, market, position: pos, auditLog: logAcct })
          .signers([claimer])
          .rpc(),
      async () => {
        const p: any = await (program.account as any).position.fetchNullable(pos);
        return !!p && p.claimed === true;
      }
    );
  }

  if (winners.length >= 2) {
    await claim(winners[0].keypair);
    await sleep(3000);
    m = await program.account.market.fetch(market);
    const paged: any = await fetchPagedLog(program, market);
    const mid = assertIdentity(`M1 mid-settlement (1 of ${winners.length} claimed)`, m, paged);
    if (mid.paidOut !== payouts[0]) throw new Error(`first payout ${mid.paidOut} != expected ${payouts[0]}`);
    if (mid.pools !== distributable - payouts[0]) throw new Error(`pools ${mid.pools} not decremented by the payout`);
    log("M1 PROVEN LIVE: pools decremented by the first claim, market still reconciles mid-settlement");
    for (const w of winners.slice(1)) await claim(w.keypair);
  } else {
    await claim(winners[0].keypair);
  }
  await sleep(3000);
  m = await program.account.market.fetch(market);
  const paged: any = await fetchPagedLog(program, market);
  const fin = assertIdentity("final (all claimed)", m, paged);
  const kinds = paged.entries.map((e: any) => e.kind);
  log(`log kinds: ${JSON.stringify(kinds)}`);
  if (expectedDust > 0) {
    if (fin.dust !== expectedDust) throw new Error(`dust ${fin.dust} != expected ${expectedDust} — M2 NOT proven live`);
    if (!kinds.includes(9)) throw new Error("no kind-9 entry in the log");
    log(`M2 PROVEN LIVE: kind-9 dust entry, amount ${expectedDust}, fees_collected = ${expectedDust}`);
  } else {
    log("exact split, dust 0 as computed — M2 proven in LiteSVM only");
  }
  if (m.yesPool.toNumber() !== 0 || m.noPool.toNumber() !== 0) throw new Error("pools not zero after all claims");

  for (const b of state.buyers) {
    const kp = Keypair.fromSecretKey(Uint8Array.from(b.secret));
    const bal = await connection.getBalance(kp.publicKey);
    if (bal > 10_000) {
      const sig = await connection.sendTransaction(
        new anchor.web3.Transaction().add(
          SystemProgram.transfer({ fromPubkey: kp.publicKey, toPubkey: creator.publicKey, lamports: bal - 5_000 })
        ),
        [kp]
      );
      log(`returned ${(bal - 5_000) / LAMPORTS_PER_SOL} SOL from ${b.label} (${kp.publicKey.toBase58().slice(0, 8)}…) sig ${sig.slice(0, 12)}…`);
      await sleep(1500);
    } else {
      log(`buyer ${b.label} balance ${bal} — nothing to return`);
    }
  }
  log(`creator balance now: ${(await connection.getBalance(creator.publicKey)) / LAMPORTS_PER_SOL} SOL`);
  log(`explorer: https://explorer.solana.com/address/${market.toBase58()}?cluster=devnet`);
  state.phase = "done";
  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
  fs.chmodSync(STATE_PATH, 0o600);
  log("LIVE PROOF DONE" + (winners.length >= 2 ? ": M1 mid-settlement reconcile" + (expectedDust > 0 ? " + M2 dust logged live." : ".") : " (single winner — cleanup only)."));
}

main().catch((e) => {
  log(`FATAL: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
