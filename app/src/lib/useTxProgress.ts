import { useCallback, useEffect, useRef, useState } from "react";

export type TxStage = "signing" | "confirming";

export interface TxProgressState {
  /** null when no transaction is in flight. */
  stage: TxStage | null;
  /** Seconds since the current stage started; ticks while a stage is active. */
  elapsedSecs: number;
  /** True once confirmation has taken 15s or more — the point where
   * devnet-over-a-proxy starts to look frozen, so the UI says so. */
  slow: boolean;
  beginSigning: () => void;
  beginConfirming: () => void;
  reset: () => void;
}

/**
 * Tracks which step of a transaction the UI is in, with a live elapsed
 * timer. Stages follow the real steps of a wallet-adapter send:
 * "signing" while the wallet popup is open and the transaction is being
 * signed and sent, "confirming" once the signature is back and the app
 * is polling for confirmation. There is no fake progress — the timer is
 * the progress, and after 15s of confirming the UI says plainly that
 * devnet can be slow.
 */
export function useTxProgress(): TxProgressState {
  const [stage, setStage] = useState<TxStage | null>(null);
  const [elapsedSecs, setElapsedSecs] = useState(0);
  const startedAt = useRef(0);

  useEffect(() => {
    if (stage === null) return;
    const t = window.setInterval(() => {
      setElapsedSecs(Math.floor((Date.now() - startedAt.current) / 1000));
    }, 500);
    return () => window.clearInterval(t);
  }, [stage]);

  const beginSigning = useCallback(() => {
    startedAt.current = Date.now();
    setElapsedSecs(0);
    setStage("signing");
  }, []);

  const beginConfirming = useCallback(() => {
    startedAt.current = Date.now();
    setElapsedSecs(0);
    setStage("confirming");
  }, []);

  const reset = useCallback(() => setStage(null), []);

  return {
    stage,
    elapsedSecs,
    slow: stage === "confirming" && elapsedSecs >= 15,
    beginSigning,
    beginConfirming,
    reset,
  };
}

/** Button label for the current tx stage, or null when idle. */
export function txStageText(progress: TxProgressState): string | null {
  if (progress.stage === "signing") return "Waiting for signature…";
  if (progress.stage === "confirming") return `Confirming… ${progress.elapsedSecs}s`;
  return null;
}
