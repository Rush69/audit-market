# VeriOdds — Release Snapshot (submission version)

**Frozen submission version. Recorded 2026-12-06 ~00:30 WIB. No code changes to the
submission after this snapshot without recording a new one.**

This file pins the exact version judges should evaluate: the deployed program,
the IDL, the source commit, and the verification evidence. Everything below was
checked live on 2026-12-06, not copied from older notes.

## Evaluated version

| Item | Value |
|---|---|
| Repository | https://github.com/Rush69/audit-market |
| Source commit (frozen) | `3aee5ba3c5bba738670d0466e2eac0bf98173bd3` |
| Live demo commit (frozen) | `d16c3dfafd1c06c7869cfdea0a4b1516f69c44bd` |
| Live demo | https://rush69.github.io/audit-market/ |
| Network | Solana devnet |

## Deployed program (devnet)

| Item | Value |
|---|---|
| Program ID | `CcWqqUbEEiVEjFivCseF8jJHsYeZYP3AnDQsBjXdfTYs` |
| ProgramData account | `8a6LMy16GRBHrmmBtS4hnzCLMo8b6pjhRsk8wT3oDebs` |
| Upgrade authority | `33XuGYTWfnzJgC8wrdKLAV26bRz8z9D8w9AEzNFryEnU` (deployer key; single key, no multisig/timelock on this demo — see README "Upgrade authority policy") |
| Last deploy | slot `528195320`, 2026-12-01 12:07 WIB (Feature C build) |
| Deployed binary (on-chain) | 416,416 bytes, SHA-256 `c2053b2e5c77dbc50e56e95be78657ce758531f623861a754a6207f4d8d5dc7e` |

### Honest note: local build ≠ deployed binary

The repo's local build artifact `target/deploy/audit_market.so` is 416,256 bytes,
SHA-256 `62bca7890bf89534679b675210346b73bfb010b7ea8938990ad2dac1356127b1` — it does
**not** reproduce the deployed binary byte-for-byte (160-byte difference). The
deployed binary was built at deploy time; the local file was rebuilt afterwards
from the same source. **Judges should verify against the on-chain hash above,
not the local file.** Program behaviour is verified independently by the test
suite and the live market reconciliation below.

## IDL

| Item | Value |
|---|---|
| File | `app/src/idl/audit_market.json` |
| SHA-256 | `d507816cb4caf82a00b99840770c68e98066a6a6a8f5371f52567a08b75698b2` |
| Program ID in IDL | `CcWqqUbEEiVEjFivCseF8jJHsYeZYP3AnDQsBjXdfTYs` (matches deployed program) |
| Instructions / errors | 15 / 43 |
| Freshness | `npm run check:idl` passes — app IDL matches `target/idl/audit_market.json` |

## Verification evidence (all re-run 2026-12-06)

- **Anchor tests: 70 passed, 0 failed** (`anchor test`, LiteSVM, 2026-12-06 ~00:25 WIB).
- **Live reconciliation: 31/31 markets reconcile** (`client/check-all-markets.ts`,
  including the audit-log actor validation; 2026-12-06 ~00:20 WIB).
- **Refund math verified live:** 1 SOL gross / 0.01 fee / 0.99 net (99 shares);
  1.202 SOL gross / 0.012 fee / 1.19 net (119 shares) — exact on-chain values.
- **IDL check:** pass (see above).

## Full-lifecycle evidence on devnet

Market 2 (`6c1GnSVtc8LPPjfAHcXSiAubDps3cATK2Ejnw357FV8T`, SOL/USD, threshold
$73.33, resolved YES at Pyth $73.68, claim 1.19 SOL). Instruction names decoded
from the on-chain discriminators against the IDL. All transactions succeeded.

| Step | Transaction (devnet explorer) |
|---|---|
| create_market | https://explorer.solana.com/tx/4ikAqhMR88wtbReN4o8DmfcXQ7MYaiKphedcE8fQqZLRcNEUjevKVsHViAjjFA9hGNh6mpyfCbmEMVXChLvPmQtQ?cluster=devnet |
| buy | https://explorer.solana.com/tx/53vvnSezi1RgPvLH4s3fgkAKLPQfPJ8L1Ky6mSnc9ag3qiwy6yzikBaC1aDj8MmXqTZQYrg3xarRXRbmXVaRXBWy?cluster=devnet |
| resolve | https://explorer.solana.com/tx/4Yg9YM3nvFNe8DigD2CKLEKKppb3hee6uRzL7SQ2DkiUPKksV5BK134ugwKwVdedC2BqbvUiGpB5A8Jm44kXkRz8?cluster=devnet |
| claim | https://explorer.solana.com/tx/4wZfU96zdxbVjq5XkjE8NRqddU1yJoeukCJk9KZ8mU3FACk3D8sFFRUS39VQQ8AHAFvjTsQUrgJTig2uyJoUmoXs?cluster=devnet |
| collect_fees | https://explorer.solana.com/tx/5WWwTXGaZMn8yvmj7UzqqNBcAysmMDQMV9pcDKkMsPoMr64wMC5mPhDtWnLHXrLsEa7QuoMzqTvMEmJzKZ96uhqM?cluster=devnet |

## How to re-verify

```sh
# Program + authority (devnet)
solana program show CcWqqUbEEiVEjFivCseF8jJHsYeZYP3AnDQsBjXdfTYs --url devnet
# IDL freshness
cd app && npm run check:idl
# Test suite
anchor test
# Live reconciliation of every market (needs the audit-market client)
npx tsx client/check-all-markets.ts
```

## Freeze statement

The submission is frozen at the commits above. This snapshot file is
documentation only and changes no code. Any later change to the submission
requires a new snapshot file recording the new hashes and re-run evidence.
