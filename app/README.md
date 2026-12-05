# VeriOdds — demo frontend

A polished single-page app for **VeriOdds**: YES/NO
prediction markets on Solana, settled by the Pyth SOL/USD price feed,
with every fill, fee, resolution and claim recorded in an **on-chain
audit log** you can replay and verify.

- Program (devnet): [`CcWqqUbEEiVEjFivCseF8jJHsYeZYP3AnDQsBjXdfTYs`](https://explorer.solana.com/address/CcWqqUbEEiVEjFivCseF8jJHsYeZYP3AnDQsBjXdfTYs?cluster=devnet)
  (the on-chain program is still called `audit-market` — only the
  user-facing display name is VeriOdds; the program ID, IDL and
  on-chain data are unchanged)
- 1 share = 0.01 SOL, parimutuel pricing, fee on each buy (set at creation, max 10%)
- Settlement: Pyth SOL/USD feed `7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE`
- Stack: Vite 5 + React 19 + TypeScript, `@solana/web3.js`, `@coral-xyz/anchor`,
  `@solana/wallet-adapter` (Phantom + Solflare). No Tailwind — hand-written CSS.

## Layout

Dashboard-style shell (desktop-first, fully responsive):

- **Sidebar** — VeriOdds logo, nav (Dashboard / Markets / Portfolio /
  History / Settings), and a “Transparent. On-chain. Trustless.” card.
  On phone widths it collapses into a hamburger drawer.
- **Top bar** — market search (filters the list by question text),
  live SOL/USD price chip, Solana devnet network selector, wallet
  balance + avatar, wallet connect.
- **Dashboard view** — featured-market hero (status badge, countdown,
  question, Volume / Liquidity / Total Shares, YES/NO split bar),
  price chart (Price Chart / Probability / Stats tabs), Buy Shares
  panel (YES/NO toggle, amount, 25%/50%/75%/Max quick amounts,
  share preview, validation + nearest-valid suggestion), Market
  Overview stats, Recent Activity feed, and the Audit Log rail on the
  right with the replay-check result. Footer: “Powered by Solana ·
  VeriOdds v1.2” + a system-status pill (green when the RPC and the
  Pyth feed are reachable, red otherwise).
- **Markets** — the same market cards as a list, filtered by the
  search box. **Portfolio** — the connected wallet's positions across
  markets (YES/NO shares, claimable payout, Claim button) with a
  “connect your wallet” empty state. **History** — every audit-log
  entry across markets, newest first. **Settings** — read-only
  deployment info (network, RPC, program ID, Pyth feed).
- **Mobile (390px)** — sidebar becomes a hamburger drawer, the audit-log
  rail moves below the main content, and the dashboard stacks
  hero → chart → buy panel → overview → activity → audit log. No
  horizontal scrolling; all interactive controls are ≥44px touch
  targets. Verified at 1440×900 and 390×844 in headless Chromium
  (`node ../verify-app-browser.mjs [width height label]`).

Where the numbers come from: **every number is real** — market
pools, fees, shares, probabilities and volumes come from the on-chain
market accounts; prices come from the live Pyth SOL/USD feed; the
price chart plots Pyth prices sampled every 5s during the session
only (no invented history). The only illustrative numbers ever shown
were in the design mockup, never in the app.

## What you can do in the UI

- **Top bar** — live SOL/USD price from Pyth (with freshness indicator), wallet
  connect, devnet badge.
- **Market list** — every on-chain market as a card: question, YES/NO pools,
  fee, countdown, status (Open / Resolved YES / Resolved NO), Explorer link.
- **Market detail** — live price vs threshold with a YES/NO verdict, buy form
  (side toggle, amount with fee + share preview, friendly validation when the
  net is not a whole number of shares), your position, and Resolve / Claim /
  Collect-fees buttons that only appear when they apply to you.
- **Audit log** — the market's on-chain entries as a timeline, plus a replay
  check: the app recomputes buys, pools, fees and payouts from the log and
  shows whether they reconcile with the market account.
- **Create a market** — question, threshold (with a “live price −10%” helper),
  end time, fee — with validation.
- **Toasts** — every transaction reports pending → confirmed/failed with an
  Explorer link. Confirmations poll `getSignatureStatus` with
  `searchTransactionHistory` (the same fallback the smoke client proved),
  so a flaky network does not report a landed transaction as failed.

## Run it

```bash
cd app
npm install
npm run dev      # http://127.0.0.1:5173 — hot reload
npm run build    # type-check + production build → dist/
npm run preview  # serve the production build on http://127.0.0.1:4173
```

No environment variables needed — the app is hardcoded to devnet and the
deployed program (see `src/lib/constants.ts`).

## Verify the data layer without a browser

```bash
npm run verify:data
```

Runs the app's own read code against devnet: Pyth price, all markets,
audit-log fetch and the replay check for the showcase market. Last run
(2026-11-26): Pyth ~$71 (live), 9 markets, replay **PASS** —
“2 SOL bought = 0 SOL in pools + 0.02 SOL fees + 1.98 SOL paid out”.

## Test the full flow on devnet (needs a browser + Phantom)

1. Install Phantom (or Solflare), switch it to **Devnet**, and fund it with
   free test SOL at https://faucet.solana.com (GitHub login gives a larger amount).
2. `npm run dev`, open http://127.0.0.1:5173, connect the wallet.
3. Create a market: question, threshold = live price −10% (one click),
   end = 10 minutes, fee 1%. Approve in the wallet.
4. Buy 1 SOL of YES and 1 SOL of NO (whole SOL amounts keep the net a whole
   number of shares at a 1% fee — the form tells you when an amount is invalid
   and offers the nearest valid one).
5. Wait for the end time, then click **Resolve market** — the live Pyth price
   decides the winner. Then **Claim** as the winner, and **Collect fees** as
   the creator. Each step appears in the audit-log timeline with a fresh
   replay check.

Expected result (mirrors the smoke test of 2026-11-26): YES wins, the winner
claims ~1.98 SOL, the creator collects ~0.02 SOL in fees, and the log shows
all six entries (Create, Buy, Buy, Resolve, Claim, CollectFees).

> The showcase market from that smoke test is
> [`BCmCSPKhBGfgEgTehpHqW9qbDaPyRU2EbfHoKPhasAN`](https://explorer.solana.com/address/BCmCSPKhBGfgEgTehpHqW9qbDaPyRU2EbfHoKPhasAN?cluster=devnet)
> — open it in the app to see a resolved market with a complete audit log.

## Loading progress + error notifications

The app never shows a blank page or a silent failure:

- **Boot:** a branded VeriOdds splash ("Connecting to Solana devnet…") shows before the JS bundle loads; while the first markets load, the dashboard renders as skeletons with a live stage line ("Loading markets…" → "Loading audit logs…").
- **Every transaction** (buy, resolve, claim, collect fees, create market) shows its real stage on the button: "Waiting for signature…" → "Confirming… Ns". After 15s of confirming, a note says devnet can be slow and points at the toast's explorer link. Buttons stay disabled while busy.
- **Every failure surfaces a toast** (markets, audit log, price feed, balance, position, wallet connect, transactions) in plain language with what to do next — and a Retry button wherever a retry is safe. A Retry is never offered after a transaction was sent (it may have landed; the toast links the explorer instead). Background polls never re-toast the same outage.
- **Stale data stays visible:** a failed price refresh keeps the last price with a "Stale" badge; a failed balance read keeps the last balance.

## Notes / known limits

- Devnet only; the program is not deployed to mainnet.
- Only the SOL/USD feed is wired into the UI. The program accepts any Pyth
  feed account; adding BTC/USD or ETH/USD is a feed-selector change in
  `src/lib/constants.ts` + the create form.
- The audit log holds max 128 entries per market (on-chain cap); a paged log
  is the production design.
- Wallet-connected flows (buy / resolve / claim / collect / create) were
  **not** tested in a browser on this VM (no browser + Phantom here) — they
  use the standard wallet-adapter + Anchor method-call pattern, and the
  read path plus the exact on-chain math were verified live (see above).
  Test them with the steps above before the demo video.
