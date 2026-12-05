import { useMemo, useState } from "react";
import * as anchor from "@coral-xyz/anchor";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { SystemProgram } from "@solana/web3.js";
import {
  compositeFeedPda,
  confirmSignature,
  formatSol,
  getProgram,
  logPda,
  marketPda,
  positionPda,
  seedTotalCost,
  txExplorerUrl,
} from "../lib/solana";
import { describeError } from "../lib/errors";
import { useTxProgress, txStageText } from "../lib/useTxProgress";
import { useUnconfirmed } from "../lib/unconfirmed";
import { useWalletBalance } from "../lib/useWalletBalance";
import { Spinner } from "./Skeletons";
import { dollarsToRaw, rawToDollars } from "../lib/pyth";
import {
  ASSET_FEEDS,
  DEMO_ASSETS,
  assetBySymbol,
  CREATOR_SEED_SHARES_PER_SIDE,
  isPriceStale,
  MAX_FEE_BPS,
  type AssetSymbol,
} from "../lib/constants";
import { usePythPrice } from "../lib/usePythPrice";
import { useToasts } from "../lib/toast";

function toDatetimeLocalInput(unixSecs: number): string {
  const d = new Date(unixSecs * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function CreateMarket({ onCreated }: { onCreated: () => void }) {
  const { connection } = useConnection();
  const { publicKey, wallet, sendTransaction } = useWallet();
  const [asset, setAsset] = useState<AssetSymbol>("SOL");
  const selected = assetBySymbol(asset);
  // #7: an ETH market reads BOTH composite legs — the price below is
  // the synthesized ETH/USD (BTC/USD x ETH/BTC) at exponent -8, and
  // `legs` names which leg is stale when the synth goes stale.
  const { price: pyth, error: pythError, legs } = usePythPrice(
    selected.feed,
    5000,
    selected.composite?.quoteFeed ?? null
  );
  const { push } = useToasts();

  const [open, setOpen] = useState(false);
  const [question, setQuestion] = useState("");
  const [thresholdUsd, setThresholdUsd] = useState("");
  const [endLocal, setEndLocal] = useState(() =>
    toDatetimeLocalInput(Math.floor(Date.now() / 1000) + 3600)
  );
  const [feePct, setFeePct] = useState("1");
  const [busy, setBusy] = useState(false);
  const txProgress = useTxProgress();
  const [error, setError] = useState<string | null>(null);
  // Feature C seed preview: the create tx also buys the creator
  // CREATOR_SEED_SHARES_PER_SIDE shares on each side, priced at the
  // fee the form currently shows. The balance preflight below needs
  // the seed + ~0.07 SOL for the market/log/position rents and the
  // tx fee; the on-chain tx is the final guard, this only gives a
  // plain-language error before the wallet is asked to sign.
  const feeBpsPreview = Number.isFinite(parseFloat(feePct)) ? Math.round(parseFloat(feePct) * 100) : 0;
  const seedCost = useMemo(
    () => seedTotalCost(Math.max(0, Math.min(MAX_FEE_BPS, feeBpsPreview))),
    [feeBpsPreview]
  );
  const seedNeededLamports = seedCost.grossLamports + 70_000_000n;
  const { balance: walletBalance } = useWalletBalance();
  const balanceShort =
    publicKey !== null &&
    walletBalance !== null &&
    BigInt(Math.floor(walletBalance * 1_000_000_000)) < seedNeededLamports;
  /**
   * M5/M6 (self-audit #2): market creation was SENT but confirmation
   * timed out — the market may already exist. The Create button stays
   * disabled until the user checks the explorer and confirms it did
   * not land. App-level (not per-mount) so a view switch — or
   * Cancel — cannot wipe the guard and mint a duplicate market.
   */
  const { unconfirmed, setUnconfirmed, clearUnconfirmed } = useUnconfirmed("create-market");

  // The live price only belongs to the selected asset — when ETH (no
  // live feed) is picked, the previous asset's price must not leak in.
  const livePrice = selected.feed !== null ? pyth : null;
  const liveExponent = livePrice?.exponent ?? selected.exponent;
  // M6: a stale price must never seed a threshold — the quick-fill is
  // disabled while the feed is stale, and the settle-now hint says so.
  const liveStale =
    livePrice !== null && (isPriceStale(asset, livePrice.age) || pythError !== null);
  const liveAgeSecs = livePrice?.age ?? null;

  // Tight threshold (Rico's rule, 2026-11-27): the quick-fill sets the
  // threshold AT the live price, not 10% below — a market 10% under
  // the live price is nearly free money for one side.
  const liveNow = useMemo(() => {
    if (!livePrice) return null;
    return livePrice.dollars;
  }, [livePrice]);

  function validate(): string | null {
    if (!selected.live || selected.feed === null) {
      return "This asset has no live price feed on devnet yet, so a market on it could never settle.";
    }
    // #7: an ETH market settles on the composite price, and the
    // program refuses to bind a stale quote leg (PythPriceStale) —
    // so creation is blocked while EITHER leg is stale instead of
    // minting a market that can never settle. The stale leg is named
    // so the user knows what to wait for (on devnet today it is the
    // ETH/BTC leg, last published 2024-05-06).
    if (selected.composite) {
      if (!livePrice) {
        return "The composite ETH price (BTC/USD × ETH/BTC) cannot be read right now — wait for the feeds to recover before creating an ETH market.";
      }
      if (liveStale) {
        const quoteStale = legs ? isPriceStale("ETH", legs.quote.age) : false;
        const baseStale = legs ? isPriceStale("BTC", legs.base.age) : false;
        const leg = quoteStale ? "ETH/BTC" : baseStale ? "BTC/USD" : "composite";
        const ageSecs = quoteStale ? legs!.quote.age : baseStale ? legs!.base.age : (liveAgeSecs ?? 0);
        const ageLabel = ageSecs < 3600 ? `${Math.floor(ageSecs / 60)}m` : ageSecs < 86400 ? `${Math.floor(ageSecs / 3600)}h` : `${Math.floor(ageSecs / 86400)}d`;
        return `ETH settles on the composite price (BTC/USD × ETH/BTC), but the ${leg} leg is stale (last published ${ageLabel} ago) — an ETH market created now could never settle. Try again when the feed recovers.`;
      }
    }
    // L1 + L3: the on-chain limit is 128 BYTES, and the program
    // measures the trimmed question — so does this check. 65 "é"
    // is 130 bytes and must fail here, not on-chain.
    const trimmed = question.trim();
    const questionBytes = new TextEncoder().encode(trimmed).length;
    if (questionBytes < 1) return "Write a question for the market.";
    if (questionBytes > 128)
      return `The question is ${questionBytes} bytes — the on-chain limit is 128 bytes (multi-byte characters count more than one).`;
    const t = parseFloat(thresholdUsd);
    if (!Number.isFinite(t) || t <= 0) return "Enter a threshold price greater than $0.";
    // L2: a threshold that rounds to zero raw units is rejected
    // on-chain (InvalidThreshold) — catch it here with a plain
    // message instead of a failed transaction.
    if (dollarsToRaw(t, liveExponent) <= 0)
      return "That threshold is too small — it rounds to $0 in the market's price units. Enter a larger price.";
    const endSecs = Math.floor(new Date(endLocal).getTime() / 1000);
    if (!Number.isFinite(endSecs)) return "Pick an end date and time.";
    if (endSecs <= Date.now() / 1000) return "The end time must be in the future.";
    // I4: the program caps the end at now + 1 year (EndTooFar, 6028)
    // — catch it here with a plain message instead of a failed tx.
    if (endSecs > Date.now() / 1000 + 31_536_000)
      return "The end time must be within one year from now — pick an earlier date.";
    const fee = parseFloat(feePct);
    if (!Number.isFinite(fee) || fee < 0 || fee > MAX_FEE_BPS / 100) {
      return `The fee must be between 0% and ${MAX_FEE_BPS / 100}%.`;
    }
    // Feature C: creating a market seeds it with 10 YES + 10 NO
    // shares for the creator — refuse plainly here when the wallet
    // cannot cover the seed + rents, instead of a failed tx.
    if (balanceShort) {
      return `Your wallet has ${(walletBalance ?? 0).toFixed(4)} SOL — creating this market needs about ${formatSol(Number(seedNeededLamports))} (seed + rent). Top up devnet SOL first.`;
    }
    return null;
  }

  async function submit() {
    const err = validate();
    if (err) {
      setError(err);
      return;
    }
    if (!publicKey || !wallet) {
      setError("Connect a wallet first.");
      return;
    }
    setError(null);
    setBusy(true);
    txProgress.beginSigning();
    push({ kind: "info", title: "Creating market…", message: "Waiting for your wallet to approve." });
    let sig: string | undefined;
    try {
      const program = getProgram(connection, wallet.adapter as unknown as anchor.Wallet);
      // I1: Date.now() alone collides when two markets are created
      // in the same millisecond (the market id is the PDA seed). The
      // millisecond timestamp plus a random 0–999 suffix keeps ids
      // unique while staying inside the JS safe-integer range.
      const marketId = new anchor.BN(Date.now() * 1000 + Math.floor(Math.random() * 1000));
      const endSecs = Math.floor(new Date(endLocal).getTime() / 1000);
      const thresholdRaw = dollarsToRaw(parseFloat(thresholdUsd), liveExponent);
      const feeBps = Math.round(parseFloat(feePct) * 100);
      const market = marketPda(publicKey, marketId);
      const tx = await (program.methods as any)
        .createMarket(
          marketId,
          question.trim(),
          new anchor.BN(endSecs),
          selected.feed,
          new anchor.BN(thresholdRaw.toString()),
          feeBps
        )
        .accounts({
          creator: publicKey,
          market,
          auditLog: logPda(market),
          // Feature C: the creator's position account — the seed
          // shares land here in the same transaction.
          position: positionPda(market, publicKey),
          feedAccount: selected.feed,
          systemProgram: SystemProgram.programId,
        })
        .transaction();
      sig = await sendTransaction(tx, connection);
      txProgress.beginConfirming();
      push({ kind: "info", title: "Market creation sent", message: "Confirming on devnet…", signature: sig });
      await confirmSignature(connection, sig);
      // #7: an ETH market needs a SECOND transaction —
      // init_composite_feed binds the ETH/BTC quote leg before the
      // first buy. It runs only after the create CONFIRMED, so a
      // failed bind never orphans the create (and a timed-out create
      // never starts a bind for a market that may not exist). If the
      // bind fails, the market already exists as a plain BTC/USD
      // market — the user is told so plainly instead of the form
      // pretending nothing happened.
      if (selected.composite) {
        let initSig: string | undefined;
        try {
          push({ kind: "info", title: "Binding the composite ETH feed…", message: "Waiting for your wallet to approve the second transaction." });
          const initTx = await (program.methods as any)
            .initCompositeFeed(marketId, selected.composite.quoteFeed)
            .accounts({
              authority: publicKey,
              market,
              compositeFeed: compositeFeedPda(market),
              // A3-I7: the base-leg account, for the freshness check.
              baseFeedAccount: selected.feed,
              quoteFeedAccount: selected.composite.quoteFeed,
              systemProgram: SystemProgram.programId,
            })
            .transaction();
          initSig = await sendTransaction(initTx, connection);
          txProgress.beginConfirming();
          push({ kind: "info", title: "Composite feed binding sent", message: "Confirming on devnet…", signature: initSig });
          await confirmSignature(connection, initSig);
          push({ kind: "success", title: "Composite ETH feed bound", message: "This market settles on ETH/USD via BTC/USD × ETH/BTC.", signature: initSig });
        } catch (e2) {
          const info2 = describeError(e2, "create");
          // M5: a timed-out bind may still have landed — lock the form
          // until the user checks, exactly like a timed-out create.
          if (
            initSig !== undefined &&
            (e2 instanceof Error ? e2.message : String(e2)).includes("Confirmation timed out")
          ) {
            setUnconfirmed({ sig: initSig, label: "Bind composite ETH feed" });
          }
          const marketUrl = `https://explorer.solana.com/address/${market.toBase58()}?cluster=devnet`;
          push({
            kind: "error",
            title: "Market created, but the composite feed could not be bound",
            message: `${info2.message} The market exists as a plain BTC/USD market and will settle on BTC — do not buy into it as an ETH market.`,
            signature: initSig,
          });
          setError(
            `Market created, but the ETH/BTC quote leg could not be bound (${info2.message}). The market exists as a plain BTC/USD market — see ${marketUrl}.`
          );
          onCreated();
          return;
        }
      }
      push({ kind: "success", title: "Market created", message: "Your market is live and open for buying.", signature: sig });
      setQuestion("");
      setThresholdUsd("");
      setFeePct("1");
      setOpen(false);
      onCreated();
    } catch (e) {
      const info = describeError(e, "create");
      // Same rule as useMarketDetail: no Retry once the transaction was
      // sent — it may have landed, and a retry could create a second market.
      const retryable = info.retryable && sig === undefined;
      // M5: remember a sent-but-unconfirmed creation so the Create
      // button stays disabled until the user checks the explorer.
      if (
        sig !== undefined &&
        (e instanceof Error ? e.message : String(e)).includes("Confirmation timed out")
      ) {
        setUnconfirmed({ sig, label: "Create market" });
      }
      push({
        kind: "error",
        title: "Market creation failed",
        message: info.message,
        signature: sig,
        ...(retryable ? { action: { label: "Retry", onClick: () => void submit() } } : {}),
      });
    } finally {
      setBusy(false);
      txProgress.reset();
    }
  }

  if (!open) {
    return (
      <div className="create-cta">
        <div>
          <h2>Have a question the market should answer?</h2>
          <p className="muted">
            Create a YES/NO market settled by a live Pyth price (SOL/USD or BTC/USD). Creating a market also
            seeds it with {CREATOR_SEED_SHARES_PER_SIDE} YES + {CREATOR_SEED_SHARES_PER_SIDE} NO shares for you
            (~0.2 SOL at the default 1% fee), plus a little rent (~0.06 SOL on devnet) to open the market and
            its audit log.
          </p>
        </div>
        <button className="primary-button" onClick={() => setOpen(true)}>
          + Create a market
        </button>
      </div>
    );
  }

  return (
    <section className="create-form card">
      <h2>Create a market</h2>
      <div className="field">
        <label className="field-label">Settlement asset</label>
        <div className="asset-picker" role="group" aria-label="Settlement asset">
          {/* Demo: only DEMO_ASSETS are offered (SOL/BTC). ETH stays in
              ASSET_FEEDS with its composite code intact — it is hidden
              here until the ETH/BTC leg recovers. */}
          {ASSET_FEEDS.filter((a) => DEMO_ASSETS.includes(a.symbol)).map((a) => (
            <button
              key={a.symbol}
              type="button"
              className={`asset-picker-btn${a.symbol === asset ? " asset-picker-active" : ""}`}
              disabled={!a.live}
              onClick={() => setAsset(a.symbol)}
              title={
                a.live
                  ? a.composite
                    ? `${a.label} — composite ETH/USD price (BTC/USD × ETH/BTC); settles only while both legs are fresh`
                    : `${a.label} — live Pyth feed on devnet`
                  : `${a.label} — no live price feed on devnet yet`
              }
            >
              {a.symbol}
            </button>
          ))}
        </div>
        <div className="field-hint">
          {selected.composite
            ? `Settles on the composite ETH/USD price (BTC/USD × ETH/BTC) at exponent -8. The ETH/BTC leg is stale on devnet, so ETH markets cannot settle until it recovers — creation is blocked while either leg is stale.`
            : selected.live
              ? `Settles on the live ${selected.symbol}/USD Pyth price.`
              : "This asset has no live price feed on devnet yet — a market on it could never settle, so it is disabled for now."}
        </div>
      </div>

      <div className="field">
        <label className="field-label" htmlFor="q">Question</label>
        <input
          id="q"
          className="field-input"
          type="text"
          maxLength={256}
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
          placeholder={`Will ${selected.symbol} be above $${selected.symbol === "BTC" ? "65,000" : "80"} tomorrow?`}
        />
        <div className="field-hint">{new TextEncoder().encode(question.trim()).length}/128 bytes</div>
      </div>

      <div className="form-grid">
        <div className="field">
          <label className="field-label" htmlFor="threshold">Threshold price (USD)</label>
          <input
            id="threshold"
            className="field-input"
            type="number"
            min="0"
            step="0.01"
            inputMode="decimal"
            value={thresholdUsd}
            onChange={(e) => setThresholdUsd(e.target.value)}
            placeholder="e.g. 75.00"
          />
          <div className="field-hint">
            YES wins if {selected.symbol} is at or above this price at resolve time.{" "}
            {liveNow !== null && !liveStale && (
              <button
                className="link-button"
                onClick={() => setThresholdUsd(liveNow.toFixed(2))}
              >
                Use live price (${liveNow.toFixed(2)})
              </button>
            )}
            {liveStale && liveAgeSecs !== null && (
              <span>
                The live price is stale (
                {liveAgeSecs < 60 ? `${liveAgeSecs}s` : `${Math.floor(liveAgeSecs / 60)}m`} ago) — the quick-fill
                is disabled until the feed recovers.
              </span>
            )}
          </div>
        </div>

        <div className="field">
          <label className="field-label" htmlFor="end">Buying ends</label>
          <input
            id="end"
            className="field-input"
            type="datetime-local"
            value={endLocal}
            onChange={(e) => setEndLocal(e.target.value)}
          />
          <div className="field-hint">
            <button className="link-button" onClick={() => setEndLocal(toDatetimeLocalInput(Math.floor(Date.now() / 1000) + 600))}>10 minutes</button>
            {" · "}
            <button className="link-button" onClick={() => setEndLocal(toDatetimeLocalInput(Math.floor(Date.now() / 1000) + 3600))}>1 hour</button>
            {" · "}
            <button className="link-button" onClick={() => setEndLocal(toDatetimeLocalInput(Math.floor(Date.now() / 1000) + 86400))}>1 day</button>
          </div>
        </div>

        <div className="field">
          <label className="field-label" htmlFor="fee">Fee on each buy (%)</label>
          <input
            id="fee"
            className="field-input"
            type="number"
            min="0"
            max="10"
            step="0.1"
            inputMode="decimal"
            value={feePct}
            onChange={(e) => setFeePct(e.target.value)}
          />
          <div className="field-hint">
            You collect this fee as the market creator. Max 10%.
            {/* L3: show the rounded value the chain actually stores —
                "1.005%" is stored as 100 bps (1.00%), not 101. */}
            {Number.isFinite(parseFloat(feePct)) && (
              <> Stored as {Math.round(parseFloat(feePct) * 100)} bps ({(Math.round(parseFloat(feePct) * 100) / 100).toFixed(2)}%).</>
            )}
          </div>
        </div>
      </div>

      {Number.isFinite(parseFloat(feePct)) && (
        <p className="muted small">
          Creator seed: creating this market automatically buys you {CREATOR_SEED_SHARES_PER_SIDE} YES +{" "}
          {CREATOR_SEED_SHARES_PER_SIDE} NO shares, so it never starts one-sided. Seed cost:{" "}
          <strong>{formatSol(Number(seedCost.grossLamports))}</strong> total ({formatSol(Number(seedCost.grossLamports / 2n))}{" "}
          per side, including {formatSol(Number(seedCost.feeLamports))} fee at {(feeBpsPreview / 100).toFixed(2)}% —
          you collect that fee back as the market creator). Plus ~0.06 SOL rent to open the market and its audit
          log.
        </p>
      )}
      {balanceShort && (
        <div className="field-error" role="alert">
          Your wallet has {(walletBalance ?? 0).toFixed(4)} SOL — creating this market needs about{" "}
          {formatSol(Number(seedNeededLamports))} (seed + rent). Top up devnet SOL first.
        </div>
      )}
      {livePrice && thresholdUsd && Number.isFinite(parseFloat(thresholdUsd)) && !liveStale && (
        <p className="muted small">
          At the current price of ${livePrice.dollars.toFixed(2)}, this market would settle{" "}
          <strong className={livePrice.dollars >= parseFloat(thresholdUsd) ? "yes-text" : "no-text"}>
            {livePrice.dollars >= parseFloat(thresholdUsd) ? "YES" : "NO"}
          </strong>
          {" "}if it resolved right now (threshold ${parseFloat(thresholdUsd).toFixed(2)}).
        </p>
      )}
      {livePrice && thresholdUsd && Number.isFinite(parseFloat(thresholdUsd)) && liveStale && (
        <p className="muted small">
          The live price is stale, so this preview may be out of date — wait for the feed to recover before
          trusting the threshold.
        </p>
      )}

      {error && <div className="field-error" role="alert">{error}</div>}

      <div className="form-actions">
        <button className="primary-button" disabled={busy || !publicKey || unconfirmed !== null || balanceShort} onClick={() => void submit()}>
          {busy ? (
            <span className="btn-content">
              <Spinner size={15} />
              {txStageText(txProgress) ?? "Creating…"}
            </span>
          ) : !publicKey ? (
            "Connect wallet to create"
          ) : (
            "Create market"
          )}
        </button>
        <button
          className="secondary-button"
          disabled={busy || unconfirmed !== null}
          onClick={() => setOpen(false)}
        >
          Cancel
        </button>
      </div>
      {unconfirmed !== null && (
        <div className="warning-box" role="alert">
          <strong>Market creation sent — status unknown.</strong>
          <p>
            Confirmation timed out. The market may already exist — check the explorer before creating another one.
          </p>
          <p>
            <a href={txExplorerUrl(unconfirmed.sig)} target="_blank" rel="noreferrer">
              View on Explorer ↗
            </a>
            {" · "}
            <button className="link-button" onClick={() => clearUnconfirmed()}>
              I checked, it didn&rsquo;t land
            </button>
          </p>
        </div>
      )}
      {busy && txProgress.slow && (
        <p className="muted small slow-note">
          Still waiting for confirmation — this can take a while on devnet. Check the toast's explorer link to see
          if it landed before trying again.
        </p>
      )}
      <p className="muted small">
        Threshold is stored in raw Pyth units (exponent {liveExponent}); ${thresholdUsd || "—"} ={" "}
        {thresholdUsd && Number.isFinite(parseFloat(thresholdUsd))
          ? rawToDollars(dollarsToRaw(parseFloat(thresholdUsd), liveExponent), liveExponent).toFixed(2)
          : "—"}{" "}
        USD on-chain.
      </p>
    </section>
  );
}
