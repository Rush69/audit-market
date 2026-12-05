import { useEffect, useState } from "react";
import { useConnection } from "@solana/wallet-adapter-react";
import type { PublicKey } from "@solana/web3.js";
import {
  fetchAuthorityRecord,
  fetchPositionOwners,
  getReadonlyProgram,
  type MarketAccount,
} from "./solana";

/**
 * Ground truth for verifyAuditLog's actor checks: the market's
 * effective authority (AuthorityRecord's authority when rotated,
 * else Market.authority) and the owners of its positions.
 *
 * The authority-actor check is set-based, not a timeline (see
 * solana.ts): the verifier accepts any key that ever held the role
 * — Market.authority, the log's kind-10 actors, and this hook's
 * effectiveAuthority, which supplies the last rotation's incoming
 * key when the log alone cannot show it.
 *
 * Returns null while loading (or when there is no market) — callers
 * pass the inputs once loaded and let verifyAuditLog run its
 * log-internal fallback checks meanwhile. A failed read omits that
 * input instead of failing the badge: without the authority record
 * the set may be incomplete on a rotated market, and without the
 * position set a relabelled Buy cannot be caught — both are skipped
 * rather than false-failing a genuine log.
 */
export interface ActorValidationInputs {
  effectiveAuthority?: PublicKey;
  positionOwners?: ReadonlySet<string>;
}

export function useActorValidationInputs(market: MarketAccount | null): ActorValidationInputs | null {
  const { connection } = useConnection();
  const [inputs, setInputs] = useState<ActorValidationInputs | null>(null);
  const keyStr = market?.publicKey.toBase58() ?? null;

  useEffect(() => {
    if (!market || !keyStr) {
      setInputs(null);
      return;
    }
    let cancelled = false;
    setInputs(null);
    (async () => {
      const program = getReadonlyProgram(connection);
      const next: ActorValidationInputs = {};
      try {
        next.positionOwners = await fetchPositionOwners(program, market.publicKey);
      } catch {
        // Fallback log-internal actor checks run instead.
      }
      try {
        const rec = await fetchAuthorityRecord(program, market.publicKey);
        next.effectiveAuthority = rec ? rec.authority : market.authority;
      } catch {
        // Unknown: authority-actor checks are skipped rather than
        // false-failing a rotated market.
      }
      if (!cancelled) setInputs(next);
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connection, keyStr]);

  return inputs;
}
