# Mutation calibration, 2026-12-03

Run this command from a full clone of the branch.

```sh
python3 scripts/mutant-calibration/run.py
```

The runner accepts suite letters or mutant IDs, e.g. `run.py B C1`, and an optional
`--output` pointing to a new directory. It prints the results directory. Each JSON
row identifies the production file and line in the pinned source. Logs and
generated failing seeds stay outside the checkout by default.

| Suite | Original | Budget |
| --- | --- | --- |
| A · Sync reconciler | `65f0d6245014010e20e85c0f1f7b9357373fa2c7` | All three `test-sync-reconciler*.mjs` scripts, including three SQLite race trials, then 4,096 seeds starting at 285 |
| B · Markdown publication | `3f3e83ea814f65a77573096979611fd9af48e86f` | Publication CI command, one trial and the default five race trials |
| C · Recovery and revert | `95d554963fd3e1791fdd45a90209a505ad5e53a0` | Recovery CI command, default one trial |

Each suite gets a disposable local clone, a detached checkout of the full
commit, a local `npm ci`, a build and an original-side control. Each mutation
changes one unique production-source fragment. The runner rebuilds TypeScript,
executes the original tests and restores the source and build before the next
mutation. A uses its full generator budget even after a deterministic kill.
For B and C, the upstream `--only` switch can run the relevant section first
and the remaining sections together if it passes. The runner checks deterministic failures against the assertion locations
observed on the pinned sources. It checks generated failures against the final
seed count and invariant counters. An unexpected failure aborts scoring. Additional assertions in the patches are tested separately
against both builds.

The pinned generator implements I1–I5. The deterministic corpus also checks
false alerts on intact content and identical insertions merged by Sync. The
macOS replay guards four writer-exclusion cases in B (Q10, Q10b, V7w, V7p)
which require a Linux read lease or Windows exclusive hold. The POSIX
directory-entry identity checks and all other applicable quarantine cases run.
Before each install, build and test process the runner waits for at least 2 GiB
of available memory.

The path witness first verifies that both spellings address the same file on
the actual test filesystem. The confirmation witness extends the pre-existing
independent-bytes fixture on C's tree and prints what the exported journal hook
does with those bytes. Both run on original production code.

## Observed on macOS arm64, Node 25.5.0

All original controls passed. A's original generator had zero failing scenarios
out of 4,096. B emitted 122 PASS records (18 crash trials) and C emitted 63 (24 crash
trials). The table gives the number of failing generated scenarios for A and
the decisive assertion or missing assertion for each mutant. A zero in the
generator column can accompany a kill by a deterministic test.

| ID | Production change | Pinned line | Original suite | Failing seeds | Evidence |
| --- | --- | --- | --- | ---: | --- |
| A1 | Inferring publication from observed bytes | `reconciler.ts:618` | killed | 2 | IF5 and the source guard. Seed 1744 violates I3 |
| A2 | Omitting the operation from the notice key | `reconciler.ts:784` | killed | 4 | I2, first seed 2463 |
| A3 | Repeating a previously notified loss | `reconciler.ts:740` | killed | 0 | Duplicate notice (unit line 342), and L08 |
| A4 | Undercounting an intact line | `detect.ts:843` | killed | 74 | Spurious finding (unit line 61), and W6 |
| A5 | Discarding identical merged insertions | `detect.ts:1020` | killed | 0 | Merged insertion (unit line 440) |
| A6 | Ordering by import sequence | `ledger.ts:201` | killed | 0 | V24, published rank after restart |
| B1 | Native rename overwrites the destination | `headlessMarkdownPublication.ts:311` | killed | — | Line 1083, foreign stage name |
| B2 | Skip final entry identity check | `headlessMarkdownPublication.ts:290` | killed | — | Line 1269, V6b outcome |
| B3 | Omit stage fsync | `headlessMarkdownPublication.ts:457` | killed | — | Line 392, fsync before effect |
| B4 | Discard a parked foreign file | `headlessMarkdownPublication.ts:626` | killed | — | Line 1164, Q1 foreign quarantine name |
| B5 | Remove Unicode NFC folding | `vaultPathIdentity.ts:9` | killed | — | Line 646, collision refusal reason |
| B6 | Leave the stage mode on the published note | `headlessMarkdownPublication.ts:456` | killed | — | Line 363, note mode |
| C1 | Confirm an unknown ID from another digest match | `headlessOperationJournal.ts:480` | survived | — | No unknown-ID assertion. C1.patch distinguishes the builds |
| C2 | Confirm a not-published intent | `headlessOperationJournal.ts:481` | killed | — | Line 518, unpublished intent |
| C3 | Confirm a mismatching digest | `headlessOperationJournal.ts:481` | killed | — | Line 503, digest mismatch |
| C4 | Leave dispatch recorded as unsent | `headlessOperationJournal.ts:433` | killed | — | Line 614, direct recovery after dispatch |
| C5 | Include the cursor row in the next page | `headlessOperationJournal.ts:543` | survived | — | No exclusive cursor assertion. C5.patch distinguishes the builds |
| C6 | Expose file identity as the witness digest | `headlessOperationJournal.ts:459` | killed | — | Line 481, retained witness SHA-256 |

### Original-side witnesses

* On the case- and normalization-insensitive test volume, `Café.md`, `café.md`
  and the NFD spelling of `Café.md` resolved to the same device and inode.
  After one `recordWrite` at the first spelling, `writesFor` returned the
  operation only at that spelling. This establishes a split ledger lookup.
* On C, the existing independent-bytes attribution fixture stops the producer
  after intent and before publication. Another writer supplies the sealed bytes.
  Recovery records `unconfirmed / matching_bytes_unattributed`. Calling the
  exported confirmation hook with **that operation's** ID and the observed digest
  returned true and changed the row to `published`, for both creation and
  replacement. This hook has no production caller at the pinned revision.
  C1 separately tests an **unknown** operation ID, which the original rejects.
