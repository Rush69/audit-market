# Audit Market — audit-anchored prediction market on Solana

Binary YES/NO prediction markets settled by a **Pyth price feed**, with
every fill, fee, resolution and claim recorded **on-chain in an append-only
audit log** (plus an Anchor event), so anyone can verify fills, fees and
resolutions from chain data alone.

Built for the Solana Foundation **"Perps and Prediction Markets"**
hackathon (build week Dec 1–5, 2026). Idea A: the market for people who
have read one too many prediction-market post-mortems.

## What it is

- A market asks a YES/NO question, e.g. *"Will SOL close above $100 on
  Dec 31?"*, with an end time, a Pyth price feed and a threshold price.
- Users buy YES or NO shares with SOL (devnet for the demo).
- At/after the end time, anyone can call `resolve`, which reads the live
  Pyth price: `price >= threshold` → YES wins, otherwise NO wins.
- Winners claim their share of the whole pool; the market creator collects
  the fees.

## Design

### Pricing rule — parimutuel, fixed share price

- **1 share = 0.01 SOL** (10,000,000 lamports), always.
- A buy pays a fee of `fee_bps` (set at creation, max 1000 = 10%,
  **default 100 = 1%** — the fee shown in the buy preview is computed
  by the exact same formula as the program, `floor(amount * feeBps /
  10000)`, and the on-chain audit log re-derives it per buy, so the fee
  charged, the fee shown and the fee documented are one number —
  see `app/scripts/verify-fee.ts` and the `fee=OK` line of
  `client/check-all-markets.ts`).
- The net amount buys an exact number of shares; non-multiples are
  rejected (no dust, no rounding games).
- On resolution, winners split **the whole pool (YES pool + NO pool, net of
  fees) pro-rata** by winning shares. Integer-division dust is swept into
  fees on the final claim, so the accounting is exact: pools + fees +
  payouts always reconcile to total buys.

### Audit log — the differentiator

Every action appends one entry to the market's on-chain `AuditLog` PDA
(seeds `["audit_log", market]`) **and** emits an Anchor event with the
same data:

| kind | actor | amount | side | price |
|---|---|---|---|---|
| `CreateMarket` (0) | creator | 0 | — | 0 |
| `Buy` (1) | buyer | gross lamports | YES/NO | share price |
| `Resolve` (2) | caller | 0 | winning side | Pyth price |
| `Claim` (3) | claimer | payout | winning side | 0 |
| `CollectFees` (4) | authority | fees | — | 0 |
| `SweepNoWinner` (5) | authority | swept pools | — | 0 |
| `SyncPaidOut` (6) | caller | new total paid out (snapshot) | — | 0 |
| `Refund` (7) | buyer | refunded net | buyer side | 0 |
| `StaleClaimSweep` (8) | authority | swept remainder | — | 0 |
| `DustToFees` (9) | claimer | dust booked to fees | — | 0 |
| `AuthorityTransferred` (10) | old/new authority | 0 | — | 0 |
| `PositionClosed` (11) | position owner | 0 | — | 0 |

To verify a market, replay the log: re-derive the pools, the fee total
and each payout from the entries, and compare against the `Market`
account. The log is **paged**: page 0 is the legacy `["audit_log",
market]` account and further pages (`["audit_log_page", market, page]`)
are created on demand (`create_audit_log_page`), so a market never
bricks at an entry cap — the original 128-entry cap was the audit-#1
Critical (C1), fixed by paging.

### Settlement — Pyth (real feed, no admin price)

- Settlement reads the **live Pyth receiver price feed account** on devnet
  (e.g. SOL/USD `7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE`, shard 0).
  Feed accounts are PDAs under the push-oracle program
  (`pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT`), seeds
  `[shard_id as u16 LE, feed_id]`; they are owned by the receiver program
  (`rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ`).
- `resolve` verifies, in order: the account is the market's feed, it is
  owned by the receiver program, it deserializes as a `PriceUpdateV2`
  (Anchor discriminator), the price is **fully verified** (all guardian
  signatures) and **fresh** (≤ 3600 s old — devnet feeds update less
  often than mainnet), the price is positive, and its confidence interval
  is ≤ 5% of the price.
- **Settle window:** the price used must have been published in
  `[end − 1h, end + 24h]`, and `resolve` itself must be called within
  24h after the end (`MAX_SETTLE_DELAY_SECS = 86_400`). A price
  published outside that window, or a resolve called too late, fails
  rather than settling on a stale price. The exact source and window are
  shown on every market in the app (YeNo lesson: the settlement rule
  lives on the market itself, not just in the docs).
- The threshold is stored in **raw Pyth units** (the feed's own scale).
  SOL/USD has exponent -8, so $100.00 = `10_000_000_000`.
- There is deliberately **no admin/owner price override**: if Pyth is
  stale or the feed account is wrong, `resolve` fails rather than
  settling on a trusted price.

### Authority rotation — two-step, with expiry

Authority rotation is `propose_authority` → `accept_authority` (the new
authority signs) or cancel; the single-step transfer is gone. The
effective authority lives in the `AuthorityRecord` PDA and is checked
in-handler by the four authority-gated instructions. A proposal expires
after 7 days (`PROPOSAL_EXPIRY_SECS = 604_800`, error 6042
`ProposalExpired`).

### Authority rotation and composite-feed init — a deliberate gate

`init_composite_feed` gates on `Market.authority` (the market creator),
not on the effective authority (`Market.authority` or the current
`AuthorityRecord`). That is a conscious choice, not an oversight
(Cemong audit, F5, Info):

- Init is pre-buy only: `CompositeFeedLocked` (6041) rejects init after
  the first buy, so the composite record can only ever be set while the
  market is brand new.
- The effective authority only exists after a rotation, and a rotation
  happens on a market that already exists — by then buys have almost
  certainly happened and init is already locked. The window where the
  two gates would differ (a rotated authority on a market with zero
  buys) is vanishingly small, and a rotated authority that wants a
  composite market can simply create its own market instead.
- Keeping one gate keeps one code path: the init instruction does not
  need to read the authority record at all, and there is no second
  path that could drift out of sync with the rotation logic.

### Self-audit #3 limits, documented as designed (2026-11-28)

- **Donated surplus is permanently locked (A3-I2).** No instruction
  extracts lamports above `rent + pools + fees_collected` (sweeps take
  pools only, `collect_fees` takes `fees_collected` only, claims take
  payouts only). A direct SOL donation to a market PDA therefore
  strands forever; the app surfaces it — the conservation check
  reports the account holding MORE than the books, and the audit-log
  badge fails instead of passing.
- **Proposal expiry is per-proposal, not per-key (A3-I5).** A
  re-proposal overwrites the proposal PDA including a fresh
  `proposed_at`, so re-proposing the same authority restarts the
  7-day clock (`accept_authority` checks `now <= proposed_at +
  604800` against the CURRENT proposal). Only the current effective
  authority can re-propose, so a compromised *proposed* key cannot
  extend its own window.
- **App replay fee math is BigInt-exact up to 2^53 lamports
  (A3-I3).** `verifyAuditLog` recomputes buy fees with BigInt
  (`amount * feeBps / 10000`), matching the program's u128 math; the
  only remaining bound is `BN.toNumber()` itself, so the replay stays
  exact while a single amount is below 2^53 lamports (~9M SOL) —
  far above any realistic market.
- **Composite synthesis truncates by <1 raw unit (A3-I6).** The
  negative-`total_exp` branch of `synthesize_price` floors
  `product / divisor`, losing <1 raw unit (<$0.00000001). It can only
  flip a settle whose true synthesized price is within 1 unit of the
  threshold, and is not steerable via genuine Pyth prices.
- **Allowlist removal / exponent change bricks existing markets,
  fail-closed (A3-I8).** The feed allowlist and exponents are
  hardcoded constants, re-checked live at resolve and never stored in
  `Market`. If a feed is removed from the allowlist or Pyth changes
  its exponent, existing markets fail resolve
  (`FeedNotAllowlisted` / `FeedExponentMismatch`) and buyers' only
  exit is the 7-day refund. That is the safe direction (never a
  wrong-price settle), but there is no allowlist versioning or grace
  period; only the upgrade authority can change the constants.

### Denomination

SOL on devnet for the MVP. A production version would take a stablecoin
mint (e.g. devnet USDC) instead of native SOL; the program structure
(markets, positions, log) does not change.

## Program

- Program ID (devnet): `CcWqqUbEEiVEjFivCseF8jJHsYeZYP3AnDQsBjXdfTYs` (from
  `target/deploy/audit_market-keypair.json`; the IDL matches)
- Explorer (devnet, live after deploy):
  https://explorer.solana.com/address/CcWqqUbEEiVEjFivCseF8jJHsYeZYP3AnDQsBjXdfTYs?cluster=devnet
- **15 instructions:** `create_market`, `buy`, `resolve`, `claim`,
  `collect_fees`, `sweep_no_winner`, `sync_paid_out`,
  `create_audit_log_page`, `refund`, `sweep_stale_claims`,
  `propose_authority`, `accept_authority`, `close_position`,
  `init_composite_feed` (+ cancel proposal). **43 errors, 6000–6042.**
- Accounts: `Market` (PDA `["market", authority, market_id]`, holds the
  pools), `Position` (PDA `["position", market, owner]`), `AuditLog`
  (page 0 PDA `["audit_log", market]`, further pages
  `["audit_log_page", market, page]`), `AuthorityRecord` (73 B, the
  effective authority), `AuthorityProposal` (two-step rotation),
  `CompositeFeed` (73 B, seeds `["composite_feed", market]`).

### Upgrade authority policy

- Upgrade authority (verified on-chain 2026-12-05, read from the
  program's ProgramData account
  `8a6LMy16GRBHrmmBtS4hnzCLMo8b6pjhRsk8wT3oDebs`):
  `33XuGYTWfnzJgC8wrdKLAV26bRz8z9D8w9AEzNFryEnU` — the deployer key.
- Devnet demo only: a single key holds the upgrade authority. There
  is no multisig and no timelock on the demo.
- The program is frozen for the hackathon: no upgrades are planned
  during judging (submissions close Dec 9, 2026; judging runs through
  Dec 15). Any future mainnet deployment would move the upgrade
  authority to a multisig with a timelock first; revoking the upgrade
  authority outright is on the table once the protocol is final.
  Until then, the runtime immutability guarantees in this README
  (locked market rules, no admin price, PDA escrow) apply to the
  deployed program version as-is.

## Status (2026-12-05)

- `anchor build` green. **Tests: 70/70 pass** (`cargo test`, LiteSVM,
  no network) — incl. the audit-#3 round (ceiling-division confidence
  bound, canonical-feed pin at creation, sweep clamp, stored-owner
  claim check, base-leg freshness at composite init, append-entry
  cross-check).
- **Deployed + live on devnet** (program ID above). The deployed binary
  is byte-verified on-chain (F1–F6 round) and includes the C-feature
  upgrade (creator seeds both sides) + audit-#3 fixes, deployed Dec 1.
  **31 markets on devnet, all reconcile** (`client/check-all-markets.ts`:
  log replay + conservation + fee reconciliation).
- **Frontend live:** https://rush69.github.io/audit-market/ (Vite +
  React, SOL/BTC demo — the ETH tab is hidden while the ETH/BTC Pyth
  leg is dead; re-enable by adding `"ETH"` back to `DEMO_ASSETS`).
- **Audits:** three self-audits (audit #3: 0 Critical/High/Medium) + one
  external audit (Cemong, 2026-11-28: 1 latent High + 2 Low + 3 Info,
  all fixed + re-verified, F1 closed). Reports in the repo root
  (`SELF-AUDIT-*.md`, `CEMONG-RECHECK-V2-2026-11-28.md`).

## Build / test / deploy (devnet only)

```bash
export PATH="$HOME/.cargo/bin:$HOME/.avm/bin:$HOME/.local/share/solana/install/active_release/bin:$PATH"
export CARGO_HTTP_TIMEOUT=300 CARGO_NET_RETRY=10

anchor build
cargo test          # LiteSVM integration tests (no network needed)
```

Deploy (devnet only, free test SOL):

```bash
solana config set --url devnet
# Keypair already created at ~/.config/solana/id.json (devnet-only).
# Fund it FIRST: the RPC faucet is closed (HTTP 410) — use the web
# faucet https://faucet.solana.com (GitHub login, ~2 SOL for the
# 239 KB program). Check with: solana balance
anchor deploy --provider.cluster devnet
# Verify: solana program show CcWqqUbEEiVEjFivCseF8jJHsYeZYP3AnDQsBjXdfTYs --url devnet
```

Live smoke test against devnet (creates a market, buys both sides,
resolves on the live SOL/USD feed, claims, collects fees, prints the
audit log):

```bash
cd client && npm install && npm run smoke
```

## What remains for the Dec 1–5 build week

- [x] **C feature: creator holds shares on both sides from market
  creation** — shipped Dec 1, live on devnet (feature-C build).
- [x] Demo video (≤ 3 min) + submission packaging on
  hackathons.solana.com — submitted Dec 1.
- [x] OrbitFlare free RPC claim on 1 Dec (hackathon perk, 7 free days) — claimed Dec 1.
- [ ] ETH composite waits on Pyth reviving the ETH/BTC feed (dead since
  2024-05-06, also stale on mainnet) — live ETH settlement is
  LiteSVM-only until then; the demo stays SOL/BTC.
- [ ] Nice-to-haves: optional devnet-USDC denomination,
  `MarketNotEnded` → `MarketEnded` error rename.

Done already: deploy funded + live, full live smoke (buy/resolve/claim/
fees), frontend + redesign + Pages live, phone-tested, paged audit log,
BTC/USD feed choice, fee reconciliation checks, settlement source shown
per market (YeNo lessons, 2026-11-29).

## Rules note

No project-age or pre-build restriction is published for this hackathon
on the official pages (checked 2026-11-26: hackathon page and
hackathons.solana.com/how-it-works say "You have 14 days from launch to
submission deadline" with no rule against starting early). The on-chain
program was scaffolded Nov 26; the Dec 1–5 build week is for the demo
UI, video and submission packaging. If the organizers publish terms
with a project-age clause before Dec 1, re-check this.
