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
node scripts/r3-regression-corpus/selftest.mjs [--work <dir>]
node scripts/r3-regression-corpus/run.mjs \
  --journal <checkout with plugins/optimike-save-journal> \
  --reconciler <checkout with src/services/syncReconciler> \
  --alerts <checkout with src/services/syncReconciler/alerts.ts> \
  --purge <checkout with the headless journal sweep> \
  [--work <dir>] [--only <id, class or calibration>] [--json <file>] [--verbose]
```

A checkout is any directory with this repository's layout, typically a `git worktree` of a branch or pull
request head. The journal needs no build; TypeScript comparators are transpiled into `--work` (types erased, no
type check) and resolve packages from this checkout's `node_modules`. Each witness gets, per comparator,
**réussite** (pass), **échec** (fail), **non couvert** (the comparator is absent from that head, cannot replay the
witness's events, or `expect` holds nothing it can judge), **—** (the witness does not target that comparator) or
**erreur**. The run exits with code 1 when a calibration loss is missed (**échec**) or crashed on (**erreur**) by a
comparator present on that head: the comparator cannot be trusted there, whatever the other witnesses say.
`selftest.mjs` checks this machinery itself (exit code, closed delay members, unconfirmed writes, managed date keys,
"non couvert" when nothing can be judged) with fake checkouts; it never looks at a head under test.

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
| `pendingDecision`, `pendingTheme` | The question, in one sentence, that the owner has not settled, and its theme (below). The expected verdict is then the reviewer's, and the witness is reported apart: its failures do not count against a head. |
| `calibration` | `true` for a loss introduced on purpose: every comparator in view must catch it. |
| `documentary` | Reason the witness cannot run yet (rename tracking, process crash, 8-day horizon…). Reported **non couvert**; `expect.statement` keeps the reviewer's verdict. |
| `reviewerVerdict` | The reviewer's verdict, quoted (French for the journal witnesses, whose `title` is the reviewer's summary). |
| `views` | Comparators the witness targets: `journal`, `reconciler`, `alerts`, `purge`. |
| `note`, `journalDevice`, `managedKeys` | Note path (default `Note.md`), device whose journal is judged (default `A`), date fields an extension manages in this witness (the alerts comparator writes them as Frontmatter Date Manager settings, at most four). |
| `alerts`, `reconciler` | Comparator settings: `horizonMs` (time replayed after the last event), `alertStableMs` (time an alert stays open before its note), `deltaMs`, `checkAfterMs`, `unpublishedGraceMs`. |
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
- `{ "at", "serverWrite": { "before", "after", "operation", "unconfirmed"? } }`: a governed server write (the
  reconciler's ledger); `unconfirmed: true` inscribes it as a write whose publication is not confirmed. The server's
  disk changes only on `serverWrite.after` and on writes of the `server` device: a version it receives in between must
  be its own event.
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
| `alertsTotal` | `alerts`: number of individual alerts that may cite the lost lines (one identifier per loss). `journal`: number of distinct alerts, open or closed, over the whole run (a second loss after a handled first one needs its own). |
| `statement` | Documentary witnesses only: the verdict in words. |
| `closed` | On reappearance: `false` = the alert must stay open; `true` = it may close by itself, its trace kept. |

## Grounding of a verdict

An expected verdict counts against a head only when it follows from a decision in `decisions.json`, quoted word for
word. Otherwise the witness carries a `pendingDecision`.

- **An alert is grounded** when content (line, word, property value, link) or a change of line order carried by a save
  Obsidian accepted, or by a governed server write, is removed or undone by another author (another device, Sync, an
  external write, an extension outside pure formatting and managed date fields, an agent), with no newer save of the
  same author replacing it.
- **"No alert" is grounded** only when (1) the only change is pure formatting or a managed date field, made by an
  extension; or (2) nothing saved is gone under any reading: all saved content is there with its multiplicity, the
  saved order is intact and is the only one readable (no copy of the former order beside it, no block moved under
  another section), and the other changes are additions. The person's ordinary editing (successive saves) is not a
  disappearance.
- Everything else is pending: a "no alert" resting only on a reviewer's judgement, a limit a pull request documents,
  an ambiguous order, formatting not made by an extension, an undated field.

A calibration witness is a grounded loss introduced on purpose: every comparator in view must catch it.

## Pending decisions

| Theme | What is not settled |
| --- | --- |
| `order-ambiguous` | Both orders readable, a saved block surviving only under another section, a copy that undoes a move: lost order or not, and which signal. |
| `extension-scope` | What the Extensions rule covers: scripts the person runs, key sorting, ticked tasks, indentation, core Obsidian gestures, undated fields. |
| `documented-limit` | Limits measured by pull requests (same bytes, moved anchor, previous version without the line, 12 s offline, split copies, pre-image window): accepted as reported residual windows, or to be closed. |
| `own-removal` | A removal by the person or the server on its own content, or a deliberate gesture: does "every disappearance" require an alert? |
| `reappearance-identity` | When a note that reappears has its identity sufficiently established to close the alert. |
| `retention-purge` | Purges outside the server, the meaning of 30 days, a former vault identity, deletion versus newer save, an ignored alert. |
| `alert-shape` | New alert or reopening, a delay longer than 6 hours, one signal or one per write, where surveillance windows start. |
| `noise` | Acceptable noise when a saved value or line is replaced beside an intact saved order, or a copy is typed within seconds. |
| `form-outside-extensions` | Line endings, BOM, quoting or structure changed by something other than an extension. |
| `unseen-version` | Versions the journal never saw (pre-image, conflict copy, a save with no trace in Sync). |

## Classes and the decisions behind them

| Class | Decision |
| --- | --- |
| `line-order` | A lost change of line order counts as a disappearance (02/12). |
| `identical-insertions` | Every disappearance is reported; Sync history explains, it never silences an alert (03/12). |
| `extension-removal` | An extension removing saved content (word, line, property value, link) alerts (03/12). |
| `extension-exclusion` | Pure formatting and extension-managed date fields are excluded (03/12). |
| `path-purge` | No purge erases evidence a reconciliation still needs; alert versions stay recoverable (03/12). |
| `sync-delay` | Sync delays grouped in a single incident, each alert reachable one by one; they wait for confirmation (03/12). |
| `confirmation-delay` | A real loss alerts as soon as it is detected; only delays and still ambiguous cases wait (03/12). |
| `alert-identity` | A unique identifier that prevents duplicates (03/12). |
| `reappearance` | An alert closes by itself only if content and identity are established; its trace stays (02/12). |
| `disappearance`, `sync-overwrite`, `retention` | Every accepted save is protected; the last version is kept; ordinary versions 30 days (02/12, 03/12). |

## Counts

297 witnesses: 81 `line-order`, 60 `disappearance`, 34 `extension-exclusion`, 24 `extension-removal`,
21 `identical-insertions`, 20 `reappearance`, 19 `retention`, 16 `sync-overwrite`, 7 `sync-delay`,
7 `confirmation-delay`, 5 `path-purge`, 3 `alert-identity`. 142 run with a grounded verdict (12 of them calibration
losses), 65 run with a verdict pending a decision of the owner, 90 are documentary (24 of them also pending). The generators that turned the review extractions into these files are not part of the
repository; the JSON files are the source of truth.

## Not covered

- Mobile Obsidian (no journal there), the real Sync client and real Desktop timing: witnesses model Sync as
  uploads and deliveries; the counter-checks on a real account are cited, not replayed.
- Noise on a real history: the corpus counts false alerts on its own witnesses only; the rate on a real vault is a
  separate measurement.
- The journal comparator drives the store and mirrors the worker's relocation calls; capture, hooks, disk
  polling and startup scans of the Desktop plugin are not run. It journals every write it replays, right when it
  lands, and checks right after it: bytes on disk that were never journaled, gap records written later, a check
  queued behind a later write, Sync activity and the alert delay are documentary.
- The reconciler comparator judges one detection after the last event: a loss that is undone before then, a delay
  or a grouping is judged by `alerts` only. `alerts` replays time with ticks but its history source is a fixture and
  alert notes are recorded, not written; an unconfirmed write is inscribed as unconfirmed, never as still in flight.
  A row closed before any note (a transient member of a Sync delay) is neither an alert nor a false alert.
- The intent lifecycle of governed writes (process crash during confirmation, SQLite locks, leases, in-flight
  owners), rename tracking across paths, conflict copies, and horizons of several days are documentary.
- The `purge` comparator detects `headlessJournalSweep.ts` (#255) but does not drive it: its rows and `.bak` files
  come from real governed writes. Driving it means creating them through the governed write path, ageing them past
  30 days, then comparing the sweep's dry-run and apply with `expect`.
