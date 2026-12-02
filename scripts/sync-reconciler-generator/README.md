# Generated Sync reconciliation tests

Build with `npm ci` and `npm run build`. Run the fixed regressions first with
`node scripts/test-sync-reconciler-cases.mjs`. They include the v11–v15 cases
preserved on this branch, including the version-order and wall-clock regressions.

```sh
node scripts/sync-reconciler-generator/run.mjs --seed 285 --count 4096 --output ./results
node scripts/sync-reconciler-generator/run.mjs --seed 5000000 --count 16500 --reduce-limit 5 --output ./long-results
node scripts/sync-reconciler-generator/run.mjs --replay ./results/<case>.json [--tail 240 --verbose]
```

Each scenario uses a private note, two SQLite files, a simulated Sync history
and three clocks. Its server writer drives the governed journal at the
publication boundary. A restart closes and reopens both databases, discards
unfinished calls and retains the note and history. The lock event uses a second
process and verifies that the journal reports contention before the lock is
released. No Sync service or vault is required. Point `TMPDIR` at a memory file
system to go several times faster (SQLite syncs dominate the run time).

## Events

One to three governed writes, one to three identical occurrences per write. A
write may **revert** the previous one (it puts back the bytes that write
found), or **target** any earlier version Sync holds, inside the ledger or not
(the original text, a person's version). Its intent may fail cleanly before the exchange, **die** with its
process before the exchange (the intent stays in the journal), or, for the
last write, stay **stuck** after the exchange with its process alive. A tool
outside MCP on the server's machine may **restore an earlier version** exactly
(most often the one just before the current text); the server's Sync client
uploads it. A person on another device may **add a note** or **put back an
earlier version**. The server's Sync client may not receive these versions,
nor the person's final one (one time in four): a loss then shows in Sync only.
The server's client uploads a write only while the disk still holds it. Then
device edits, overwrites, note deletion, delivery delay, history order and
retention, outage and SQLite contention.

**Time.** `real` is the time that passes; Sync stamps versions with it. The
server's wall clock is `real` plus an offset, and its monotonic clock counts
from the start of its process. A **jump** moves the wall clock by one hour to
six weeks (log scale, forward or back), sometimes while the server is stopped
(as Secure Time Seeding does on Windows), and usually comes back later. The
machine may **sleep** five minutes to twelve hours: wall time passes, the
monotonic clock stands still. No
fault is coded for a known defect: all come from these draws.

Weights draw faults far more often than production sees them, so a short
budget reaches them; their shapes follow production.

## Oracle

- **I1** Every occurrence the server's last governed text holds and the final
  note lacks is cited by an open finding of its operation (or of a later
  governed write that put it back).
- **I2** What the person's episode removed is notified within 30 minutes of the
  loss or of the history's return. A write whose producer stayed alive and
  never returned is judged by the documented bound, 30 minutes after it was
  first seen. The fixed IF6 rule groups an earlier notification for the same
  kind, operation and occurrences in an episode that is still open; an intact
  read of both disk and Sync ends this exception.
- **I3** An operation that never reached the disk is never confirmed in the
  ledger, whatever bytes a tool or another write later leaves.
- **I4** A deletion the server's disk received, whose last governed text was
  uploaded after it was written, cites the removed lines in the digest (an
  alert also counts when the disk had already lost them, or when the deletion
  arrived at the moment of the server's upload: the person never saw them).
- **I5** Once a published write is watched, the note stays watched for a week
  of real time. The state is read at every pass, during a jump and after the
  clock comes back.
- **I6** Each alert note (written by an in-memory writer keyed like the
  governed path, kept across restarts) is created once and bears the
  identifier of an alert the ledger lists, with that note's path.
- **I7** A line the person's version still holds as often as the server's
  last governed text is not cited by an alert. Checked when the person keeps
  the note (`preserve`), the writes are plain appends (no target, revert or
  restoration), and the person did not type that line too (I8).
- **I8** A person whose version arrives at the moment of the server's last
  upload, and who typed the server's very line at the same place, gets an
  alert citing it: Sync's merge kept one copy of two identical insertions
  (the contract of cases N1 to N8). Checked in the shape of those cases: one
  confirmed write, uploaded, no purge, no wait before the write. Outside it
  the content watch does not cite the line (an unconfirmed write, the
  person's previous version outside the history read, a purged history, a
  second write in the chain): known limits, kept as witnesses.

The dimension `simultaneous` (family `ST`) makes the person's version arrive
at the very moment of the server's last upload: same timestamp (Sync stamps
versions on arrival), order by UID only. The person cannot have received that
upload, so they edit the version before it; with `typed`, they also inserted
the server's very lines at the same place.

Every deadline is measured on `real` and extended by the time the server was
stopped or asleep after the delay started (no check can run then). A proposal belongs to the episode when it
judged the person's version or came after it.

## Results

Each seed identifies one scenario. The summary records checks **exercised**,
event counts by one-based position, and watch reads during and after jumps.
`noise` counts the notified proposals, those citing a loss whose publication is
unconfirmed (`publication_unconfirmed`), and the scenarios with at least one:
the cost of the rule that equal bytes never confirm a write.
`alerts` counts the alerts recorded, the alert notes written and the scenarios
with at least one note.
Events discarded with the old call stack do not count. A failing run exits 1.
Its replay file holds the original trace, the failed predicate and a 1-minimal
witness: removing any write or any event, or lowering a jump, a lag or a copy
count, no longer fails the same predicate for the same operation. Order and
parameters are kept. `--reduce-limit` bounds the reductions per family and
invariant; later failures are saved unreduced.

## Calibration

`--fixed-dist <dist of a corrected head>` runs the same scenario on both
builds. A failure the corrected build shares is labelled `-persists` and kept
unreduced; otherwise the reduction keeps both conditions (fails here, passes
there), so it cannot drift to a neighbouring defect. `--until OR,DF` stops when
both families were found. Build earlier heads in their own worktree and pass
`SYNC_RECONCILER_DIST=<their dist>`.

```sh
SYNC_RECONCILER_DIST=../wt-8711013b/dist node scripts/sync-reconciler-generator/run.mjs \
  --seed 285 --count 20000 --until OR,DF --reduce-limit 1000 --fixed-dist ./dist --output ./cal
```
