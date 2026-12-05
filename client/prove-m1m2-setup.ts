/**
 * M1+M2 live proof — PHASE 1 (setup). Run first; then run
 * prove-m1m2-finish.ts after the end time passes.
 *
 * Creates the proof market (fee 0, end now+600s, threshold 0.5%
 * below live SOL), funds 5 fresh buyers in ONE transfer tx, and
 * places 7 buys: 3 YES winners + 4 NO buyers, 0.01 SOL (1 share)
 * each, distributable 70,000,000. YES wins => each winner gets
 * floor(70,000,000 / 3) = 23,333,333 and the final claim leaves
 * exactly 1 lamport of dust (kind 9). NO wins => 17,500,000 each,
 * exact, no dust (M2 stays LiteSVM-only).
 *
 * Robustness lessons from the first attempt (killed by its 600s
 * timeout with all output lost): every line is logged to
 * client/proof-m1m2.log via fs.appendFileSync (survives a kill),
 * state is persisted to client/proof-m1m2-state.json (mode 600)
 * after each step, and every tx is sent with a 60s confirmation cap
 * plus a chain-state landed-check before any retry — never a blind
 * re-send (a blind re-send would double-buy).
 *
 * Run: npx tsx client/prove-m1m2-setup.ts
 */
import * as anchor from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey, SystemProgram, LAMPORTS_PER_SOL } from "@solana/web3.js";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const RPC_URL = process.env.RPC_URL ?? "https://api.devnet.solana.com";
const LIVE_FEED = new PublicKey("7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE");
const RECEIVER_PROGRAM = new PublicKey("rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ");
const STATE_PATH = path.join(__dirname, "proof-m1m2-state.json");
const LOG_PATH = path.join(__dirname, "proof-m1m2.log");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function log(line: string) {
  console.log(line);
  fs.appendFileSync(LOG_PATH, line + "\n");
}

function marketPda(authority: PublicKey, marketId: anchor.BN, programId: PublicKey) {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("market"), authority.toBuffer(), marketId.toArrayLike(Buffer, "le", 8)],
    programId
  )[0];
}
function logPda(market: PublicKey, programId: PublicKey) {
  return PublicKey.findProgramAddressSync([Buffer.from("audit_log"), market.toBuffer()], programId)[0];
}
function positionPda(market: PublicKey, owner: PublicKey, programId: PublicKey) {
  return PublicKey.findProgramAddressSync([Buffer.from("position"), market.toBuffer(), owner.toBuffer()], programId)[0];
}

async function readPythPrice(connection: Connection, feed: PublicKey) {
  const ai = await connection.getAccountInfo(feed);
  if (!ai) throw new Error("SOL/USD feed account not found");
  if (!ai.owner.equals(RECEIVER_PROGRAM)) throw new Error("feed not owned by Pyth receiver");
  const data = ai.data;
  return {
    price: data.readBigInt64LE(73),
    exponent: data.readInt32LE(89),
    age: Math.floor(Date.now() / 1000) - Number(data.readBigInt64LE(93)),
  };
}

async function main() {
  const keypairPath = path.join(os.homedir(), ".config", "solana", "id.json");
  const secret = JSON.parse(fs.readFileSync(keypairPath, "utf-8"));
  const creator = Keypair.fromSecretKey(Uint8Array.from(secret));
  const connection = new Connection(RPC_URL, { commitment: "confirmed", confirmTransactionInitialTimeout: 120_000 });
  const wallet = new anchor.Wallet(creator);
  const provider = new anchor.AnchorProvider(connection, wallet, { commitment: "confirmed" });
  anchor.setProvider(provider);

  // 60s confirmation cap: on timeout, poll getSignatureStatus up to
  // 60s; if still unknown, throw — the caller checks chain state
  // before any retry (never a blind re-send).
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

  if (fs.existsSync(STATE_PATH)) {
    const prev = JSON.parse(fs.readFileSync(STATE_PATH, "utf-8"));
    if (prev.market) throw new Error(`state file already has a market ${prev.market} — delete ${STATE_PATH} to start over`);
  }

  log(`program: ${programId.toBase58()}`);
  log(`creator: ${creator.publicKey.toBase58()}`);
  log(`creator balance: ${(await connection.getBalance(creator.publicKey)) / LAMPORTS_PER_SOL} SOL`);

  const feedNow = await readPythPrice(connection, LIVE_FEED);
  const usd = Number(feedNow.price) * Math.pow(10, feedNow.exponent);
  const threshold = (feedNow.price * 995n) / 1000n;
  const thresholdUsd = Number(threshold) * Math.pow(10, feedNow.exponent);
  log(`live SOL/USD: $${usd} (age ${feedNow.age}s); threshold $${thresholdUsd.toFixed(2)}`);
  const marketId = new anchor.BN(Date.now() + 3);
  const endSecs = Math.floor(Date.now() / 1000) + 600;
  const market = marketPda(creator.publicKey, marketId, programId);
  const logAcct = logPda(market, programId);

  // attempt(): try the rpc up to 2 times; between attempts, check the
  // chain state — if the effect already landed, do NOT re-send.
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
        if (n === 2) throw new Error(`${label} failed twice, effect not on-chain — aborting, state saved`);
      }
    }
    throw new Error("unreachable");
  }

  const state: any = { market: market.toBase58(), marketId: marketId.toString(), endSecs, threshold: threshold.toString(), question: `PROOF M1+M2 — SOL above $${thresholdUsd.toFixed(2)}?`, buyers: [], phase: "created" };
  const saveState = () => {
    fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
    fs.chmodSync(STATE_PATH, 0o600);
  };

  await attempt(
    "createMarket",
    () =>
      program.methods
        .createMarket(marketId, state.question, new anchor.BN(endSecs), LIVE_FEED, new anchor.BN(threshold.toString()), 0)
        .accounts({ creator: creator.publicKey, market, auditLog: logAcct, feedAccount: LIVE_FEED, systemProgram: SystemProgram.programId })
        .rpc(),
    async () => (await connection.getAccountInfo(market)) !== null
  );
  log(`market: ${market.toBase58()} end: ${new Date(endSecs * 1000).toISOString()}`);
  saveState();

  // 5 fresh buyers, funded in ONE tx (13,000,000 lamports each).
  const fresh: Keypair[] = [Keypair.generate(), Keypair.generate(), Keypair.generate(), Keypair.generate(), Keypair.generate()];
  const labels = ["B", "C", "D", "E", "F"];
  const sides: ("yes" | "no")[] = ["yes", "yes", "no", "no", "no"];
  state.buyers = fresh.map((k, i) => ({ label: labels[i], side: sides[i], pubkey: k.publicKey.toBase58(), secret: Array.from(k.secretKey) }));
  saveState();
  const fundTx = new anchor.web3.Transaction();
  for (const b of fresh) {
    fundTx.add(SystemProgram.transfer({ fromPubkey: creator.publicKey, toPubkey: b.publicKey, lamports: 13_000_000 }));
  }
  await attempt(
    "fundBuyers",
    async () => {
      const sig = await connection.sendTransaction(fundTx, [creator], { skipPreflight: false });
      // sendTransaction returns after send; wait for confirmation via status poll.
      for (let i = 0; i < 12; i++) {
        const s: any = (await connection.getSignatureStatus(sig, { searchTransactionHistory: true }))?.value ?? null;
        if (s && (s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized")) return sig;
        await sleep(5000);
      }
      const err: any = new Error("funding tx confirmation timed out");
      err.signature = sig;
      throw err;
    },
    async () => (await connection.getBalance(fresh[0].publicKey)) > 0
  );
  log(`funded 5 fresh buyers (0.013 SOL each)`);
  state.phase = "funded";
  saveState();

  async function buy(buyer: Keypair, side: "yes" | "no") {
    const pos = positionPda(market, buyer.publicKey, programId);
    await attempt(
      `buy ${side} by ${buyer.publicKey.toBase58().slice(0, 8)}…`,
      () =>
        program.methods
          .buy(marketId, side === "yes" ? { yes: {} } : { no: {} }, new anchor.BN(10_000_000), 0)
          .accounts({ buyer: buyer.publicKey, market, position: pos, auditLog: logAcct, systemProgram: SystemProgram.programId })
          .signers([buyer])
          .rpc(),
      async () => {
        const p: any = await (program.account as any).position.fetchNullable(pos);
        if (!p) return false;
        return side === "yes" ? p.yesShares.toNumber() >= 1 : p.noShares.toNumber() >= 1;
      }
    );
  }
  await buy(creator, "yes");
  await buy(creator, "no");
  for (let i = 0; i < fresh.length; i++) await buy(fresh[i], sides[i]);

  const m: any = await program.account.market.fetch(market);
  log(`pools after buys: yes=${m.yesPool.toString()} no=${m.noPool.toString()} (want 30,000,000 / 40,000,000)`);
  if (m.yesPool.toString() !== "30000000" || m.noPool.toString() !== "40000000") {
    throw new Error("pools do not match the expected 30M/40M — aborting before resolve");
  }
  state.phase = "bought";
  saveState();
  log("SETUP DONE. Run prove-m1m2-finish.ts after the end time passes.");
}

main().catch((e) => {
  log(`FATAL: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
