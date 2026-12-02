# Generated Sync reconciliation tests

Build with `npm ci` and `npm run build`. Run the fixed regressions first with
`node scripts/test-sync-reconciler-cases.mjs`. They include the v11–v15 cases
preserved on this branch, including the version-order and wall-clock regressions.

```sh
node scripts/sync-reconciler-generator/run.mjs --seed 285 --count 128 --output ./results
node scripts/sync-reconciler-generator/run.mjs --seed 285 --count 8192 --output ./long-results
node scripts/sync-reconciler-generator/run.mjs --replay ./results/<case>.json
```

The generated campaign covers occurrence citations (I1), the notification deadline
(I2) and deletion digests (I4). It cannot qualify all five invariants. The fixed
tests exercise I3 and I5. A fixed replay is separate from discovery by generation.

Each scenario uses a private note, two SQLite files, a simulated Sync history
and controlled time. Its server writer drives the journal at the publication
boundary. A restart closes and reopens both databases, discards unfinished calls
and retains the note and history. The fixed corpus also tests process death.
The lock event uses a second process and verifies that the journal reports
contention before the lock is released. No Sync service or vault is required.

A scenario varies one to three writes, one to three identical occurrences
per write, device edits, overwrites, note deletion, delivery delay, history
order, retention and outage. The oracle counts what the writer actually placed
on disk. A deadline uses the time of the remote loss or of history recovery.
The fixed IF6 rule groups an earlier notification for the same kind, operation
and occurrences in an episode that is still open. An intact read of both disk
and Sync ends this exception. The summary counts grouped episodes separately. For a late
deletion whose upload is still in history, the digest must cite the lost text.
With the upload purged, the implementation can also report uncertainty.
A retained episode has to remain cited in the open proposal.

Each seed identifies one scenario. The summary records checks **exercised** and
event counts by one-based position. Events discarded with the old call stack
do not count. A failing run exits 1. Its replay file contains the original
trace, the failed predicate and a shortest valid subsequence that still fails
the same predicate for the same operation. The search preserves event order
and parameters. A replay on corrected code exits 0 when all checks pass.
The elapsed time includes reduction and confirmation of failing witnesses.
