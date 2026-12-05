/**
 * Shared helpers for the paged audit log (C1 fix).
 *
 * Page 0 is the legacy ["audit_log", market] account every market
 * already has; pages >= 1 are ["audit_log_page", market, index as
 * u16 LE]. Every appending instruction takes `page_index` as its last
 * argument, the current page as `auditLog`, and — for page N >= 1 —
 * the previous page as a read-only remaining account.
 */
import { Connection, Keypair, PublicKey, Transaction } from "@solana/web3.js";

export const MAX_AUDIT_ENTRIES = 128;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** PDA for a market's authority record: ["authority_record", market]
 * (M11). Must be passed to every authority-gated instruction, even
 * when no record exists yet — the program reads it manually and
 * falls back to `Market.authority` when it holds no data. */
export function authorityRecordPda(market: PublicKey, programId: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("authority_record"), market.toBuffer()],
    programId
  )[0];
}

/** PDA for a market's pending authority proposal:
 * ["authority_proposal", market] (M3, self-audit #2). Written by
 * `propose_authority`, closed by `accept_authority` / `cancel_proposal`. */
export function authorityProposalPda(market: PublicKey, programId: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("authority_proposal"), market.toBuffer()],
    programId
  )[0];
}

/** PDA for a market's composite-feed record: ["composite_feed", market]
 * (#7). Must be passed to every resolve, even for plain markets — the
 * program reads it manually and takes the legacy path when it holds
 * no data. For a plain market the quote account is the base feed
 * again (ignored on the legacy path). */
export function compositeFeedPda(market: PublicKey, programId: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("composite_feed"), market.toBuffer()],
    programId
  )[0];
}

/**
 * Send a built (unsigned) transaction by RPC only — no websocket —
 * and poll its signature status until confirmed/finalized or the
 * timeout (~90s). `.rpc()` hangs on the broken websocket through
 * this VM's egress proxy; this is the pattern every live script
 * must use (L12). Throws when the transaction fails on-chain or
 * the confirmation times out (a timeout does NOT mean it failed —
 * check the explorer before retrying).
 */
export async function sendRawAndConfirm(
  connection: Connection,
  tx: Transaction,
  signers: Keypair[],
  label: string,
  timeoutMs = 90_000
): Promise<string> {
  const sig = await connection.sendTransaction(tx, signers, { skipPreflight: false });
  console.log(`${label} sent: ${sig}`);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let s: any = null;
    try {
      s = (await connection.getSignatureStatus(sig, { searchTransactionHistory: true }))?.value ?? null;
    } catch {
      s = null;
    }
    if (s) {
      if (s.err) throw new Error(`${label} failed on-chain: ${JSON.stringify(s.err)}`);
      if (s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized") {
        console.log(`${label} confirmed (${s.confirmationStatus})`);
        return sig;
      }
    }
    await sleep(2000);
  }
  throw new Error(
    `${label} confirmation timed out for ${sig} — check the explorer before retrying (it may have landed)`
  );
}

/**
 * Poll `fn` until it returns a truthy value, or the timeout (~60s).
 * Replaces the old `sleep(3000)` + single-read verification, which
 * reported false "verification failed" on the flaky devnet RPC (L12).
 * `fn` should return the verified value, or null/undefined/false
 * while the expected state has not appeared yet.
 */
export async function pollUntil<T>(
  fn: () => Promise<T | null | undefined | false>,
  opts: { timeoutMs?: number; intervalMs?: number; label: string }
): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const intervalMs = opts.intervalMs ?? 3000;
  const deadline = Date.now() + timeoutMs;
  let last: T | null | undefined | false = null;
  while (Date.now() < deadline) {
    last = await fn();
    if (last) return last;
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for: ${opts.label} (last: ${JSON.stringify(last)})`);
}

export function logPda(market: PublicKey, programId: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("audit_log"), market.toBuffer()],
    programId
  )[0];
}

export function logPagePda(
  market: PublicKey,
  programId: PublicKey,
  pageIndex: number
): PublicKey {
  if (pageIndex === 0) return logPda(market, programId);
  const index = Buffer.alloc(2);
  index.writeUInt16LE(pageIndex, 0);
  return PublicKey.findProgramAddressSync(
    [Buffer.from("audit_log_page"), market.toBuffer(), index],
    programId
  )[0];
}

export interface PagedLog {
  entries: any[];
  pageCount: number;
  currentPageIndex: number;
  currentPagePda: PublicKey;
  currentPageEntryCount: number;
}

/** Fetches all pages of a market's log and concatenates the entries. */
export async function fetchPagedLog(
  program: any,
  market: PublicKey
): Promise<PagedLog> {
  const programId: PublicKey = program.programId;
  const pages: any[][] = [];
  let pageIndex = 0;
  for (;;) {
    const page: any = await program.account.auditLog.fetchNullable(
      logPagePda(market, programId, pageIndex)
    );
    if (!page) break;
    // A3-L4: verify every fetched page actually belongs to THIS
    // market (mirrors app/src/lib/solana.ts fetchPagedAuditLog).
    // Entries carry no market field, so without this check a log
    // transplanted from another market with identical sums would
    // replay green. The program enforces the same binding on-chain
    // (assert_audit_log_page).
    if (!page.market.equals(market)) {
      throw new Error(
        `Audit-log page ${pageIndex} belongs to a different market (${page.market.toBase58()}) — refusing to replay a transplanted log.`
      );
    }
    pages.push(page.entries);
    // A page that is not full cannot have a successor.
    if (page.entryCount.toNumber() < MAX_AUDIT_ENTRIES) break;
    pageIndex++;
    if (pageIndex > 1000) break; // sanity cap, never expected
  }
  if (pages.length === 0) {
    throw new Error("audit log account not found for market " + market.toBase58());
  }
  const entries = pages.flat();
  const currentPageIndex = pages.length - 1;
  return {
    entries,
    pageCount: pages.length,
    currentPageIndex,
    currentPagePda: logPagePda(market, programId, currentPageIndex),
    currentPageEntryCount: pages[currentPageIndex].length,
  };
}

/** Remaining-accounts tail for an append to page N >= 1: the previous page. */
export function prevPageMeta(
  market: PublicKey,
  programId: PublicKey,
  pageIndex: number
): { pubkey: PublicKey; isWritable: boolean; isSigner: boolean }[] {
  return pageIndex > 0
    ? [
        {
          pubkey: logPagePda(market, programId, pageIndex - 1),
          isWritable: false,
          isSigner: false,
        },
      ]
    : [];
}

/** All pages of a market as read-only remaining accounts (for sync_paid_out). */
export function allPagesMeta(
  market: PublicKey,
  programId: PublicKey,
  pageCount: number
): { pubkey: PublicKey; isWritable: boolean; isSigner: boolean }[] {
  const metas: { pubkey: PublicKey; isWritable: boolean; isSigner: boolean }[] = [];
  for (let i = 0; i < pageCount; i++) {
    metas.push({
      pubkey: logPagePda(market, programId, i),
      isWritable: false,
      isSigner: false,
    });
  }
  return metas;
}
