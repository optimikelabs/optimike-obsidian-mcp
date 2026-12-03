# R3 regression corpus

One corpus of witnesses for R3 (changing the user's notes without Obsidian): what must be reported, when, and
which bytes must stay recoverable. Every expected verdict comes from a written decision of the vault owner
([`decisions.json`](decisions.json)), never from the code under test. The witnesses come from the reviews of
#255, #285, #320, #321, #323, #324, #330, #331, #333, #334, #335, #337, #345 and #346 and from the counter-checks
on a real Sync account; each one names its source. All notes are synthetic.

The comparators are not on `main` yet: the save journal lives on `feat/optimike-save-journal`, the Sync reconciler
on `exp/headless-autonomy`, its alert notes and delay incidents from #331 on, and the headless journal sweep in
#255. Run against `main`, every witness is reported **non couvert**.

```sh
node scripts/r3-regression-corpus/run.mjs --validate-only
node scripts/r3-regression-corpus/run.mjs \
  --journal <checkout with plugins/optimike-save-journal> \
  --reconciler <checkout with src/services/syncReconciler> \
  --alerts <checkout with src/services/syncReconciler/alerts.ts> \
  --purge <checkout with the headless journal sweep> \
  [--work <dir>] [--only <id or class>] [--json <file>] [--verbose]
```

A checkout is any directory with this repository's layout, typically a `git worktree` of a branch or pull
request head. The journal needs no build; TypeScript comparators are transpiled into `--work` (types erased, no
type check) and resolve packages from this checkout's `node_modules`. Each witness gets, per comparator,
**réussite** (pass), **échec** (fail), **non couvert** (the comparator is absent from that head or cannot read the
witness's events), **—** (the witness does not target that comparator) or **erreur**.

For example, with worktrees of the branches and pull requests:

```sh
git worktree add --detach ../wt/journal origin/feat/optimike-save-journal
git worktree add --detach ../wt/reconciler origin/exp/headless-autonomy
node scripts/r3-regression-corpus/run.mjs --journal ../wt/journal --work ../work --json ../work/journal.json
node scripts/r3-regression-corpus/run.mjs --reconciler ../wt/reconciler --alerts ../wt/reconciler --work ../work
```

The reconciler's modules check the runtime environment when imported; the launcher sets
`OBSIDIAN_RUNTIME_MODE=headless-filesystem`, a synthetic `OBSIDIAN_VAULT` and `OPTIMIKE_VAULT_TIMEZONE=UTC` under
`--work` when they are unset. A "FATAL: Unable to determine the application root" line printed at import is harmless.

## Format

Each file in [`corpus/`](corpus) is a JSON array of witnesses:

| Field | Meaning |
| --- | --- |
| `id`, `class`, `title` | Stable identifier, class (below), one-line description. |
| `sources` | Review, comment or report the witness comes from. |
| `decisions` | Identifiers in `decisions.json` that ground the verdict. |
| `pendingDecision` | Set when the verdict needs a decision the owner has not taken. The expected verdict is then the reviewer's, and the witness is reported apart. |
| `calibration` | `true` for a loss introduced on purpose: every comparator in view must catch it. |
| `documentary` | Reason the witness cannot run yet (rename tracking, process crash, 8-day horizon…). Reported **non couvert**; `expect.statement` keeps the reviewer's verdict. |
| `reviewerVerdict` | The reviewer's verdict, quoted (French for the journal witnesses, whose `title` is the reviewer's summary). |
| `views` | Comparators the witness targets: `journal`, `reconciler`, `alerts`, `purge`. |
| `note`, `journalDevice`, `managedKeys` | Note path (default `Note.md`), device whose journal is judged (default `A`), extension-managed date fields. |
| `versions` | Version id → exact text. |
| `events` | Ordered by `at` (ms from the start). See below. |
| `expect` | Expected verdict. See below. |

Events:

- `{ "at", "device", "write": <version or null>, "by" }`: the version reaches that device's disk (`null` deletes;
  `path` and `from` express a rename). `by` is the author of that disk write: the device's own person (`A` on `A`,
  a save Obsidian accepted), `B`, `server`, `sync` (Sync delivered it; `author` may name its origin),
  `extension:<name>`, or `obsidian:<gesture>` (an intentional Obsidian action such as a link update).
  `editorBase` names the version the editor displayed when it differs from the disk; `programmatic: true` marks an
  editor change with no attested user input.
- `{ "at", "upload": <version or null>, "device" }`: the version enters the note's Sync history from that device.
- `{ "at", "serverWrite": { "before", "after", "operation" } }`: a governed server write (the reconciler's ledger).
- `{ "at", "purge": true }`, `{ "at", "restart": true }`, `{ "at", "resolve": "ignored" | "restored" }`,
  `{ "at", "historyOutage": true | false }`, `{ "at", "clockJumpMs" }`.

Expectations:

| Field | Meaning |
| --- | --- |
| `alert` | `true`: the loss must be reported; `false`: nothing may be reported. |
| `lost`, `lines` | Versions whose contribution is lost; lines the alert must cite. |
| `recoverable` | Versions that must stay recoverable byte for byte after all events. |
| `timing` | `on-detection` (a real loss) or `after-confirmation` (a delay or an ambiguous case). |
| `grouping` | `{ "incidents", "individual" }` for Sync delays: incident notes and individual alert notes; each alert must stay reachable alone. |
| `alertsTotal` | Number of individual alerts that may cite the lost lines (one identifier per loss). |
| `statement` | Documentary witnesses only: the verdict in words. |
| `closed` | On reappearance: `false` = the alert must stay open; `true` = it may close by itself, its trace kept. |

## Classes and the decisions behind them

| Class | Decision |
| --- | --- |
| `line-order` | A lost change of line order counts as a disappearance (02/12). |
| `identical-insertions` | Every disappearance is reported; Sync history explains and never silences (03/12). |
| `extension-removal` | An extension removing saved content (word, line, property value, link) alerts (03/12). |
| `extension-exclusion` | Pure formatting and extension-managed date fields are excluded (03/12). |
| `path-purge` | No purge erases evidence a reconciliation still needs; alert versions stay recoverable (03/12). |
| `sync-delay` | Delay alerts are grouped in one incident, each alert reachable; they wait for confirmation (03/12). |
| `confirmation-delay` | A real loss alerts at detection; only delays and ambiguous cases wait (03/12). |
| `alert-identity` | Every alert has a unique identifier that prevents duplicates (03/12). |
| `reappearance` | An alert closes by itself only if content and identity are established; its trace stays (02/12). |
| `disappearance`, `sync-overwrite`, `retention` | Every accepted save is protected; the last version is kept; ordinary versions 30 days (02/12, 03/12). |

## Counts

297 witnesses: 81 `line-order`, 60 `disappearance`, 35 `extension-exclusion`, 23 `extension-removal`,
21 `identical-insertions`, 20 `reappearance`, 19 `retention`, 16 `sync-overwrite`, 7 `sync-delay`,
7 `confirmation-delay`, 5 `path-purge`, 3 `alert-identity`. 12 are calibration losses, 76 wait for a decision of the
owner, 80 are documentary. The generators that turned the review extractions into these files are not part of the
repository; the JSON files are the source of truth.

## Not covered

- Mobile Obsidian (no journal there), the real Sync client and real Desktop timing: witnesses model Sync as
  uploads and deliveries; the counter-checks on a real account are cited, not replayed.
- Noise on a real history: the corpus counts false alerts on its own witnesses only; the rate on a real vault is a
  separate measurement.
- The journal comparator drives the store and mirrors the worker's relocation calls; capture, hooks, disk
  polling and startup scans of the Desktop plugin are not run.
- The reconciler comparator judges one detection after the last event; `alerts` replays time with ticks but its
  history source is a fixture and alert notes are recorded, not written.
- The intent lifecycle of governed writes (process crash during confirmation, SQLite locks, leases, in-flight
  owners), rename tracking across paths, conflict copies, and horizons of several days are documentary.
- The `purge` comparator detects `headlessJournalSweep.ts` (#255) but does not drive it: its rows and `.bak` files
  come from real governed writes. Driving it means creating them through the governed write path, ageing them past
  30 days, then comparing the sweep's dry-run and apply with `expect`.
