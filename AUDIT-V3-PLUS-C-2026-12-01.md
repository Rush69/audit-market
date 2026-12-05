# VeriOdds — Independent Audit: v3 (self-audit #3) + Feature C

Date: 2026-12-01. Auditor: Cemong (independent, static).
Program: `CcWqqUbEEiVEjFivCseF8jJHsYeZYP3AnDQsBjXdfTYs` (Solana devnet; no mainnet deployment, no real funds).
Package audited: `veriodds-audit-package-2026-12-01-v3-plus-C.zip` (131 files), received 2026-12-01.
Prior rounds: v1 audit 2026-11-28 (F1 High-latent, F2/F3 Low, F4–F6 Info) and v2 recheck 2026-11-28 (all six verified fixed).

## Verdict

**No Critical, High, Medium, or Low findings.** Feature C is sound as
designed and as coded; the self-audit #3 fixes are real; the F1–F6 fixes
all still hold on the final deployed code. What remains is a short list
of Info items — one of them (stale IDL copies inside this package) is
worth fixing before the package is treated as the record for the
hackathon submission.

Method and limits, stated plainly: this was a **static** audit — source
read line-by-line in three passes (audit-#3 verification, feature C,
money-path regression), diffs checked against the v2 baseline, and the
seed-fee function replicated independently over its whole input range.
The audit machine has no Rust/Solana toolchain, so the claimed test
runs (70/70) were read, not re-executed. Live devnet state was not
re-queried; deployment facts below are the package's own, with the two
binary hashes verified against the files in the package.

## 1. Package and deployment state

- Both binaries in the package hash exactly as documented:
  `audit_market-C-deployed.so` SHA-256 `62bca789…6127b1` (416,256 B)
  and `audit_market-deployed-f1f6.so` SHA-256 `b4701941…c67`
  (399,808 B). ✔ verified by the auditor.
- Per `CHANGELOG-C.md`, the C binary (audit-#3 fixes + feature C) was
  deployed to devnet on 2026-12-01 (upgrade tx `5JVU27Sm…`, proof
  market `7JL13Rt…`). The audited "final code" is therefore:
  `programs/audit-market/src/` with four files replaced by
  `feature-C/program-current/` (`constants.rs`, `create_market.rs`,
  `init_composite_feed.rs`, `test_audit_market.rs`).
- The v3 pre-C binary (`audit_market.so`, SHA-256 `eec84a1f…`) is
  deliberately not in this package, so it cannot be hash-checked from
  it; source verification is unaffected.

## 2. Self-audit #3 — fix verification (20 items)

**16 VERIFIED in code, 0 PARTIAL, 0 NOT FOUND, 0 REGRESSED.
4 items (A3-I2, A3-I5, A3-I6, A3-I8) are CANNOT VERIFY as "fixes"**
because self-audit #3 itself prescribes no code change for them
(design/observation/documentation items). "All 20 fixed" is accurate
for the 16 code items; for the other four, "dispositioned" is the
honest word. None of the four changed behaviour, and none regressed.

Priority items:

- **A3-L1 VERIFIED.** The F3 combined-confidence bound now uses ceiling
  division, in the right direction (`resolve.rs:134-151`): a true
  500.5 bps now computes as 501 and fails the ≤500 check instead of
  flooring to 500 and passing.
- **A3-L2 VERIFIED, including survival through feature C.** The feed
  pin lives in the shared validator (`pyth.rs:258-281`): the feed
  account must be the canonical `[shard, feed_id]` PDA under the
  push-oracle program, with `canonical_feed_shard()` fail-closed for
  unlisted feeds. `create_market` calls it in the v3 source (:77) and
  still calls it after the feature-C rewrite
  (`feature-C/program-current/create_market.rs:89`).
- **A3-L4 VERIFIED.** `verifyAuditLog` (app `solana.ts:595`) is
  genuinely per-entry now: per-kind field rules, kind-6 checked against
  the prefix payout sum at its own seq, whole-share BigInt check on
  buys, lifecycle ordering, payout-side == resolve-side, per-side share
  totals; `ok` ANDs the structural result (:812), and fetched pages are
  bound to the market (`:372-384`). All seven of audit #3's
  previously-passing tamper cases map to an identifiable new check.
  Residual (Info, §5): the per-entry `actor` field is still not
  validated — it was not in audit #3's prescribed fix list.
- A3-L3, L5, L6, L7 and Infos I1, I3, I4, I7, I9–I13: VERIFIED with
  file:line evidence (detail in the working notes).

Delta check: the v2→v3 program diff is **exactly 7 files, every change
mapped to a named audit-#3 item — nothing unexplained.** One wording
nuance: A3-I7 adds a required `base_feed_account` to
`init_composite_feed`, so the README's "same instruction/error surface
as v2" holds for instruction/error *counts*, not for account lists.
The packaged IDL and both in-package callers are consistent with the
new account.

Fee reconciliation: VERIFIED at code level. The program's fee is
`floor(amount × feeBps / 10000)` in u128 (`buy.rs:56-60`);
`app/scripts/verify-fee.ts:60` recomputes exactly that in BigInt
against the real `previewBuy`. The "359/359 PASS" run itself cannot be
re-executed under static-only, but the count is structurally
consistent with the script.

## 3. Feature C — creator seeds both sides (deep audit)

Design as documented in `CHANGELOG-C.md`, verified claim by claim:

- **Q1 Seed math — CLEAN (+ Info).** `seed_buy_gross` (ceiling-division
  start + bounded ±1 correction loop, all u128 checked, fail-closed)
  is exact for **every** allowed fee: fee range 0..=1000 bps enforced
  at creation (`create_market.rs`, `fee_bps <= MAX_FEE_BPS`). The
  auditor independently replicated the function over all 1,001 fees:
  `gross − floor(gross·bps/10000) == 100_000_000` always, and the
  booked fee equals the recomputed floor fee. The unit test
  (`seed_buy_gross_exact_for_all_fees`, in `constants.rs`) genuinely
  enumerates `0..=MAX_FEE_BPS`. Info: the doc comment's "smallest
  gross" is off by exactly 1 lamport at 68 of 1,001 fees (e.g. 77 bps)
  — the returned gross is 1 above the true minimum there; net and
  pools are still exact, and the extra lamport simply books into
  `fees_collected`. Zero accounting impact; a wording fix only.
- **Q2 Atomicity & funding — CLEAN.** Both seed payments move in ONE
  system transfer of 2×gross to the market account inside the same
  instruction that initialises the market, the audit log, and the
  creator's position; an underfunded creator fails the transfer and
  the whole creation rolls back (the test suite's insufficient-balance
  case asserts no market/log/position survives). Accounting identity
  is exact: 2×gross = (yes_pool + no_pool) + fees_collected.
- **Q3 Audit log — CLEAN.** The seed appends exactly two kind-1 Buy
  entries (seq 1 = YES, seq 2 = NO) with gross amount, creator actor,
  and share-price fields exactly as the replay expects; cross-checked
  against the app's per-entry verifier — whole-share rule, per-side
  totals (10/10), BigInt fee accrual (2×seed_fee), and the replay
  identity all reconcile a seeded market with no special case.
- **Q4 Composite-feed lock — Info (semantics understood, inert).**
  The pre-buy lock is now an equality check (totals == 10/10,
  `init_composite_feed.rs:81-83`) behind a status == Open gate (:69).
  The equality *can* be re-satisfied after trading: `refund` is the
  only total-decreasing path in the program, and refunding every
  non-creator position while the seed stays returns totals to exactly
  10/10 with the market still Open. This does **not** resurrect the
  v1 F1 shape, for a timing reason: any refund requires
  clock ≥ end + 7 days, while `resolve` dies at end + 24 h — a rebound
  feed can never be consumed by a payout. `close_position` adds no
  vector: it is callable only post-resolution, never writes the
  totals, and the init side's Open gate independently excludes every
  market it could have touched. Two refinements worth knowing:
  re-opening additionally requires a market with no prior
  CompositeFeed record (the record account is init-only), and the
  absence of a clock gate on `init_composite_feed` predates C.
  Recommendation: leave the code as is, but keep the invariant
  "refund grace (7 d) > settle delay (24 h)" guarded — if the refund
  grace is ever shortened below the settle window, this re-open
  becomes live and the lock should be re-examined. (There is also a
  stale "(zero-shares lock)" comment nit in the same area.)
- **Q5 Economics — CLEAN.** The seed is an ordinary position in every
  path: it claims and refunds like any other, the sole-participant
  boundary returns the full 0.2 SOL with zero dust, and no payout is
  distorted beyond ordinary parimutuel dilution (every share,
  including seed shares, contributes exactly SHARE_PRICE net).
  `sweep_no_winner` is unreachable on seeded markets by design (the
  winning side always holds ≥10 seed shares); seed winnings are
  stale-sweepable only under the same claim-deadline rule as
  everyone's; `cancel_proposal` touches no market funds; a creator
  refunding their own market recovers the 0.2 SOL net plus the seed
  fee via `collect_fees`, with position closure preventing any
  double-pay. No stuck funds found.
- **Q6 Guard bypass — CLEAN.** The internal seed does not skip
  anything that matters: creation enforces end-in-future (and the
  1-year cap), fee ≤ 1000 bps, threshold > 0, and the full feed
  validation including the A3-L2 canonical-PDA pin, before the seed
  transfer; every invariant `buy` enforces on the normal path (Open
  status, pre-end timing, floor-fee formula, whole-share net, full
  gross transfer, position fields, log-page validity) holds for the
  seed by construction. `buy` has no position/market caps to bypass.
- **Q7 Rest of the diff — CLEAN (+ Info).** The constants diff is
  additions-only — no existing constant changed value. The
  create_market / init_composite_feed diffs are exactly the seed and
  the lock predicate. Tests went 65 → 70 functions, none removed, and
  every changed assertion is an exact seed-adjusted value — no
  assertion was weakened. IDL: see §5 item 1.

## 4. Money-path regression (final deployed code)

- **F1–F6: all STILL FIXED.** F1 pin in `resolve.rs:44-48`; F2 reality
  clamp in `sweep_stale_claims.rs:118-124`; F3 bound tightened by
  A3-L1; F4 proposal expiry (`accept_authority.rs:97-110`,
  `PROPOSAL_EXPIRY_SECS`); F5 gate unchanged as documented; F6 error
  count 43 (6000–6042) in the authoritative IDL.
- **Conservation is exact** on the final code: seed gross in =
  0.1 SOL × 2 pools + 2×seed_fee in `fees_collected`; the seed fee is
  collectable exactly once by the effective authority (the field is
  zeroed in `collect_fees`). Claims are pro-rata over the whole pool
  from frozen share totals, floor-rounded, with final-claim dust
  booked to fees and pools zeroed. `sync_paid_out` moves no lamports
  and is a no-op error on any current-binary market.
- **No on-chain equivalent** of the client checker's `==` → `>=`
  relaxation exists: every payout derives from state fields and both
  sweeps clamp with `min(field, lamports − rent − fees)`. A lamport
  surplus in a market account (e.g. the +1,042,080 rent-change
  lamports, or a direct donation to the market PDA) is extractable by
  nobody through claim/refund/collect/sweep/sync — the safe direction,
  though it also means surplus lamports are permanently locked
  (Info, §5).

## 5. Info items (the complete list)

1. **Stale IDL copies inside this package.** `feature-C/idl-current/
   audit_market.json` matches the final source exactly (15
   instructions, 43 errors, `create_market` includes the new
   `position` account, seed constants present). But the package's root
   `idl/audit_market.json` and the vendored `app/src/idl/
   audit_market.json` are still **pre-C** — no `position` account, no
   seed constants. This contradicts CHANGELOG-C's "vendored IDL
   updated" for the packaged copies (the live repo may well be
   updated; the package of record is ambiguous). Fix the package
   assembly so all IDL copies are the same file.
2. **Packaged app snapshot vs patch drift (client-side only).** The
   packaged `app/src/lib/solana.ts:660` still uses strict `===` for
   conservation while `diff-app-src.patch` carries the real
   `delta >= 0` change; `client/check-all-markets.ts` also contradicts
   itself (header says a surplus passes, a body comment says it
   fails). Same class as item 1: the snapshots in the package lag the
   patches. No on-chain effect.
3. **`seed_buy_gross` "smallest" wording** — off by 1 lamport at 68 of
   1,001 fees (§3 Q1). Doc-comment fix only.
4. **Composite-lock semantics after C** (§3 Q4) — inert today by the
   7 d vs 24 h timing gap; keep that gap guarded if constants ever
   change. Plus a stale "(zero-shares lock)" comment in the area.
5. **Surplus lamports are permanently locked** in market accounts
   (§4) — safe direction, no recovery path exists. Worth a line in
   the README so it is a known property, not a surprise.
6. **`verifyAuditLog` does not validate the per-entry `actor` field**
   (§2) — outside audit #3's prescribed fix list; noted for
   completeness, not a regression.

## 6. Bottom line for the submission

The program that is live on devnet today is, on static audit, exactly
what the team says it is: the F1–F6 fixes hold, the audit-#3 fixes are
real in code, and feature C does what its changelog claims — atomic
seeding, exact math at every allowed fee, honest log entries, no new
attack surface found. The only pre-submission housekeeping is §5
items 1–2: ship one consistent IDL/app snapshot in the package of
record. Submission closes 6 Dec 2026 04:00 WIB; nothing in this audit
blocks it.
