# VeriOdds v2 — Re-check of fixes F1–F6 (2026-11-28)

Reviewer: Cemong. Package: `veriodds-audit-package-2026-11-28-v2.zip`.
Method: full source diff v1 ↔ v2 (7 program files changed, all
fix-scoped; nothing else in the program moved), line-level review of
each fix, IDL/hash/test-count verification. Static only — no Rust
toolchain on the audit machine, so the claimed 58/58 was not re-run;
the new tests were read instead.

## Verdict: all six fixes are correctly implemented. F1 is closed.

- **F1 — CLOSED, verified in code.** `resolve.rs` now pins
  `composite_feed` with `seeds = [COMPOSITE_FEED_SEED,
  market.key().as_ref()], bump` — the exact pattern prescribed.
  Substitution now dies in Anchor's account validation before the
  handler runs; `composite_quote_feed`'s manual checks remain as
  defense-in-depth. Regression tests are the right ones:
  `test_f1_composite_market_resolve_with_dummy_composite_feed_fails`
  builds a real composite market, buys both sides, resolves with a
  random pubkey in the record slot, and asserts error 2006
  (ConstraintSeeds) **and** that the market stays Open;
  `test_f1_plain_market_resolves_with_empty_composite_pda` proves the
  plain path still works with the nonexistent PDA. The known trap was
  handled: the test helper now passes `composite_feed_pda(&fx.market)`.
- **F2 — FIXED as prescribed.** `sweep_stale_claims` prices from
  reality: `amount = min(pools_field, lamports − rent −
  fees_collected)` (saturating), fields zeroed regardless, and the
  rent formula is shared with the solvency guard via the new
  `market_rent_minimum` helper, so a clamped amount always passes
  6035. Honest-path behaviour is unchanged (field == reality → same
  amount as before), and booking the true swept amount keeps the
  replay identity exact on legacy markets too.
- **F3 — FIXED, math checked.** Combined bound in the composite
  branch of `resolve`: `(q.conf·b.price + b.conf·q.price) · 10⁴ /
  (q.price · b.price)` — algebraically `(q.conf/q.price +
  b.conf/b.price)` in bps with a single final division, required
  ≤ 500 bps, reusing error 6021. Tests cover both sides (800 bps
  combined rejected, 400 bps accepted).
- **F4 — FIXED.** `accept_authority` rejects proposals older than
  `PROPOSAL_EXPIRY_SECS = 604_800` (7 days, inclusive boundary) with
  the new error 6042 `ProposalExpired`, appended at the end of
  `error.rs` so no existing code shifted. App maps 6042 in both
  `solana.ts` and `errors.ts`.
- **F5 — DOCUMENTED as prescribed.** README.md carries a dedicated
  section ("Authority rotation and composite-feed init — a deliberate
  gate") stating the choice and its reasons.
- **F6 — FIXED.** Counts corrected everywhere checked: README-FOR-
  AUDITOR header + contents (43 errors, 6000–6042), error.rs, IDL.

## Package consistency (v2)

- `audit_market.so` SHA-256 = `b4701941…c67` — matches the FIXES
  report; differs from v1 as expected for a new binary.
- IDL: 15 instructions, 43 errors (6000–6042, last = ProposalExpired).
  Vendored app IDL is **semantically identical** (instructions,
  errors, types, events all equal after JSON normalization; the raw
  byte difference is formatting only — the project's `check-idl`
  deep-compare is the right gate and it passes on this).
- Test file: 58 `#[test]` functions (51 + 7 new), matching the claim.
- The v1 → v2 program diff touches ONLY: resolve.rs (F1+F3),
  sweep_stale_claims.rs (F2), accept_authority.rs (F4), guards.rs
  (shared rent helper), constants.rs (expiry const + comment),
  error.rs (6042 appended), tests. No unrelated changes, no layout
  changes.

## Remaining honest limits

- The F1 attack itself remains LiteSVM-provable only (no composite
  market can exist while the ETH/BTC leg is dead) — unchanged from
  the original audit, and now moot: the hole is closed in code before
  the feed can revive.
- Deploy claims (upgrade sig, slot, live smoke, 27/27 reconcile) are
  the team's own records in `reports/FIXES-F1-F6-2026-11-28.md` and
  the proof log; the code-side verification above is consistent with
  all of them.

No new findings from the v2 diff.
