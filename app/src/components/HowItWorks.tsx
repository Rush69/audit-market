import { SHOWCASE_MARKET, marketExplorerUrl } from "../lib/constants";

export function HowItWorks() {
  return (
    <section className="how card">
      <h2>How it works</h2>
      <ol className="how-steps">
        <li>
          <strong>Ask a YES/NO question</strong>
          <span>
            A market asks something like “Will SOL be above $80 tomorrow?” with an end time and a threshold price.
          </span>
        </li>
        <li>
          <strong>Buy YES or NO shares</strong>
          <span>
            1 share always costs 0.01 SOL. Winners split the whole pool — both sides — in proportion to their winning
            shares, so a winning share can pay far more than it cost. If nobody holds the winning side, the whole
            pool goes to the market creator.
          </span>
        </li>
        <li>
          <strong>Pyth settles it</strong>
          <span>
            After the end time, anyone can resolve the market. The live Pyth price of the market's asset (SOL or BTC) decides the winner. There
            is no admin price and no trusted settler.
          </span>
        </li>
        <li>
          <strong>Claim your winnings</strong>
          <span>
            Winners claim their share of the pool. The market creator collects the small fee on each buy. Winners
            must claim within 30 days of the latest possible settlement — after that, unclaimed winnings go to the
            creator. If a market never resolves, buyers can claim a net refund (minus the buy fee) 7 days after the
            end — claim it promptly once refunds open, because if you never refund, your funds stay locked in the
            market forever: there is no later sweep for a market that never resolves.
          </span>
        </li>
      </ol>

      <div className="audit-explainer">
        <h3>Why verifiable odds?</h3>
        <p>
          Every action — creating a market, every buy, every resolution, every claim, every fee collection,
          every pool sweep — is appended to an <strong>on-chain audit log</strong> for that market, and emitted as an event. Open any
          market and scroll to the audit log: the app replays the log and checks that the buys, pools, fees and
          payouts add up exactly. If a market ever paid out wrong, the log would show it.
        </p>
        <p>
          Verified live on devnet (26 Nov 2026): a market resolved YES at $71.48, the winner claimed 1.98 SOL and the
          creator collected 0.02 SOL in fees — all six steps in the log.{" "}
          <a href={marketExplorerUrl(SHOWCASE_MARKET)} target="_blank" rel="noreferrer">
            See that market on the Explorer ↗
          </a>
        </p>
      </div>
    </section>
  );
}
