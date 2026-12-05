import { useWallet } from "@solana/wallet-adapter-react";
import { formatSol, txExplorerUrl, type MarketAccount } from "../lib/solana";
import { useMarketDetail } from "../lib/useMarketDetail";
import { txStageText } from "../lib/useTxProgress";
import { Spinner } from "./Skeletons";

function PortfolioRow({
  market,
  onAction,
  onOpen,
}: {
  market: MarketAccount;
  onAction: () => void;
  onOpen: (m: MarketAccount) => void;
}) {
  const detail = useMarketDetail(market, onAction);
  const { position, status, payout, myWinningShares, canClaim, busy, txProgress, unconfirmed, clearUnconfirmed, doClaim } = detail;
  const isClaiming = busy !== null && busy.startsWith("Claim");

  if (!position) return null;
  const yes = position.yesShares.toNumber();
  const no = position.noShares.toNumber();
  if (yes === 0 && no === 0) return null;

  return (
    <article className="panel portfolio-row">
      <div className="portfolio-main">
        <button className="link-button portfolio-question" onClick={() => onOpen(market)}>
          {market.question}
        </button>
        <div className="portfolio-shares">
          <span>
            YES shares <strong className="yes-text">{yes.toLocaleString()}</strong>
          </span>
          <span>
            NO shares <strong className="no-text">{no.toLocaleString()}</strong>
          </span>
        </div>
        <div className="muted small">
          {status === "open" ? "Market open" : status === "resolvedYes" ? "Resolved · YES won" : "Resolved · NO won"}
          {status !== "open" && (
            <>
              {" · "}
              {position.claimed
                ? "Payout claimed ✓"
                : myWinningShares > 0
                  ? `Claimable: ${formatSol(payout)}`
                  : "Your side did not win"}
            </>
          )}
        </div>
        {/* L7: the same unconfirmed warning as the Dashboard — a claim
            timeout here used to leave the button looking live while
            clicks were silently swallowed, with no record of the tx
            once the toast dismissed. */}
        {unconfirmed && (
          <div className="warning-box" role="alert">
            <strong>Transaction sent — status unknown.</strong>
            <p>
              “{unconfirmed.label}” was sent, but confirmation timed out. It may already have landed — do not
              send it again until you have checked.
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
      </div>
      {canClaim && (
        <button
          className="primary-button"
          disabled={busy !== null || unconfirmed !== null}
          onClick={() => void doClaim()}
        >
          {isClaiming ? (
            <span className="btn-content">
              <Spinner size={15} />
              {txStageText(txProgress) ?? "Claiming…"}
            </span>
          ) : (
            `Claim ${formatSol(payout)}`
          )}
        </button>
      )}
    </article>
  );
}

/** The connected wallet's positions across all markets. */
export function PortfolioView({
  markets,
  onAction,
  onOpen,
}: {
  markets: MarketAccount[];
  onAction: () => void;
  onOpen: (m: MarketAccount) => void;
}) {
  const { publicKey } = useWallet();

  return (
    <section>
      <div className="section-head">
        <h2>Portfolio</h2>
      </div>
      {!publicKey && (
        <div className="empty-state">
          <p className="empty-title">Connect your wallet</p>
          <p className="muted">
            Connect Phantom or Solflare (devnet) to see your YES/NO shares, claimable payouts and claimed positions.
          </p>
        </div>
      )}
      {publicKey && markets.length === 0 && (
        <div className="empty-state">
          <p className="empty-title">No markets yet</p>
          <p className="muted">There are no markets on this program yet, so there is nothing to hold.</p>
        </div>
      )}
      {publicKey && markets.length > 0 && (
        <div className="portfolio-list">
          {markets.map((m) => (
            <PortfolioRow key={m.publicKey.toBase58()} market={m} onAction={onAction} onOpen={onOpen} />
          ))}
        </div>
      )}
      {publicKey && markets.length > 0 && (
        <p className="muted small">
          Markets where you hold no shares are hidden. Positions are read from the on-chain position accounts.
        </p>
      )}
    </section>
  );
}
