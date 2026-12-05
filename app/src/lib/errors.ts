import { friendlyError } from "./solana";

export interface ErrorInfo {
  /** Plain-language message, including what to do next where it helps. */
  message: string;
  /** True when offering a Retry button for this error is safe and useful. */
  retryable: boolean;
}

/**
 * Turns any thrown value into a plain-language error a non-technical
 * user can act on, plus whether a Retry button makes sense.
 *
 * Retryable: network/RPC reachability, blockhash expiry, a stale or
 * low-confidence Pyth feed, and insufficient funds (the user can fund
 * the wallet and retry — the action itself is harmless to repeat).
 *
 * Not retryable: the user cancelling in their wallet, a confirmation
 * that timed out (the transaction may still have landed — retrying
 * could double-spend), and program errors that would fail the same
 * way again (already resolved / already claimed / no winning shares).
 */
export function describeError(e: unknown, action?: "buy" | "resolve" | "create"): ErrorInfo {
  const raw = e instanceof Error ? e.message : String(e);
  const lower = raw.toLowerCase();

  // M4: this check MUST come first. confirmSignature throws
  // "Confirmation timed out — …", which contains "timed out" — the
  // generic network branch below would catch it first and call it
  // retryable ("try again"), hiding that the transaction may already
  // have landed. A confirmation timeout is never retryable: the toast
  // points at the explorer link instead.
  if (lower.includes("confirmation timed out")) {
    return {
      message:
        "Confirmation timed out — the transaction may still have landed. Check the explorer link before trying again.",
      retryable: false,
    };
  }
  if (
    lower.includes("failed to fetch") ||
    lower.includes("networkerror") ||
    lower.includes("network request failed") ||
    lower.includes("load failed") ||
    lower.includes("fetch failed") ||
    lower.includes("timed out") ||
    lower.includes("timeout") ||
    lower.includes("econnrefused") ||
    lower.includes("enotfound") ||
    lower.includes("econnreset") ||
    lower.includes("429") ||
    lower.includes("too many requests") ||
    lower.includes("rate limit")
  ) {
    return {
      // Do NOT blame the user's connection: the public devnet RPC times
      // out and rate-limits (429) on its own, even on a good connection
      // (friend's phone, 2026-11-27: "koneksi aman, ora mati"). Say the
      // network is slow/busy instead.
      message:
        "The Solana network is slow or busy right now — try again in a moment.",
      retryable: true,
    };
  }
  if (lower.includes("user rejected") || lower.includes("user denied")) {
    return { message: "You cancelled the transaction in your wallet.", retryable: false };
  }
  if (lower.includes("insufficient funds") || lower.includes("insufficient lamports")) {
    return {
      message:
        "Not enough SOL in your wallet. Get free devnet SOL at faucet.solana.com, then try again.",
      retryable: true,
    };
  }
  if (lower.includes("blockhash not found") || lower.includes("blockhash")) {
    return { message: "The network was slow to confirm — try again.", retryable: true };
  }
  if (
    lower.includes("pythpricestale") ||
    lower.includes("pythconfidencetoowide") ||
    lower.includes("pythpricenonpositive") ||
    lower.includes("6019") ||
    lower.includes("6020") ||
    lower.includes("6021")
  ) {
    return {
      message: "The Pyth price feed is stale or uncertain right now — try again in a moment.",
      retryable: true,
    };
  }
  if (
    lower.includes("feednotallowlisted") ||
    lower.includes("feedexponentmismatch") ||
    lower.includes("endtoofar") ||
    lower.includes("settlewindowmissed") ||
    lower.includes("refundtooearly") ||
    lower.includes("nothingtorefund") ||
    lower.includes("claimdeadlinepassed") ||
    lower.includes("stalesweeptooearly") ||
    lower.includes("invalidcompositepair") ||
    lower.includes("quotefeednotallowlisted") ||
    lower.includes("quotefeedexponentmismatch") ||
    lower.includes("compositefeedlocked") ||
    lower.includes("proposalexpired") ||
    lower.includes("6026") ||
    lower.includes("6027") ||
    lower.includes("6028") ||
    lower.includes("6029") ||
    lower.includes("6030") ||
    lower.includes("6031") ||
    lower.includes("6032") ||
    lower.includes("6033") ||
    lower.includes("6038") ||
    lower.includes("6039") ||
    lower.includes("6040") ||
    lower.includes("6041") ||
    lower.includes("6042")
  ) {
    // Lifecycle errors (H1/H2/M3): the action cannot succeed by
    // retrying — the plain-language message comes from friendlyError.
    return { message: friendlyError(e, action), retryable: false };
  }
  // Program / Anchor errors and everything else: friendlyError already
  // translates the known program codes into plain language.
  return { message: friendlyError(e, action), retryable: false };
}
