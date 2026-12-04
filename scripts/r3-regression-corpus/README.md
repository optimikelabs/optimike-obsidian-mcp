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
**erreur**. The run ends with a verdict (see "Verdict and qualification" below) and exits with code 1 unless it is
**conforme**. Options are strict: an unknown or repeated option, or a value option without its value, exits with code 2
before anything runs. `selftest.mjs` checks this machinery itself (verdict and exit code, strict options, separate
counters, missing or unplayed calibrations, expectations that check nothing, lines an alert must cite, closed delay
members, unconfirmed writes, managed date keys, "non couvert" when nothing can be judged) with fake checkouts and a
synthetic corpus; it never looks at a head under test.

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

## Verdict and qualification

The verdict is **conforme** only when, for every comparator given, the comparator is present on the head, at least
one grounded executable witness ran, at least one calibration in its view ran and was caught, and every grounded
executable witness in its view passed (none in **échec**,
**erreur** or **non couvert**); every calibration listed in [`calibrations.json`](calibrations.json) is in the corpus,
runnable, and caught; and the whole corpus ran (no `--only`). Anything else is **non conforme**, with its reasons.
Pending witnesses are counted apart and documentary witnesses are never run: neither is ever counted as passed, and
the output gives their counters separately. A calibration witness missing from `calibrations.json` makes the corpus
invalid (exit 2); a listed calibration missing from the corpus also fails `--validate-only`.

A green corpus is not a qualification. The launcher always prints the qualification criteria the corpus does not
cover, each one "non couvert par le corpus": multi-device runs, mobile, 3,000 laboratory saves, and 300 real saves
including 30 on a phone.

## Format

Each file in [`corpus/`](corpus) is a JSON array of witnesses:

| Field | Meaning |
| --- | --- |
| `id`, `class`, `title` | Stable identifier, class (below), one-line description. |
| `sources` | Review, comment or report the witness comes from. |
| `decisions` | Identifiers in `decisions.json` that ground the verdict. |
| `pendingDecision`, `pendingTheme` | The question that the owner has not settled (never empty), and its theme (below). The expected verdict is then the reviewer's, and the witness is reported apart: its failures do not count against a head. |
| `calibration` | `true` for a loss introduced on purpose (`expect.alert` must be `true`): every comparator in view must catch it. Its id is listed in `calibrations.json`. |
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
| `alert` | `true`: the loss must be reported; `false`: nothing may be reported. Any other value is refused. |
| `lost`, `lines` | Versions whose contribution is lost; lines the alert must cite (`journal` and `reconciler` fail an alert that does not cite them; `[]` when the loss removes no line). |
| `recoverable` | Versions that must stay recoverable byte for byte after all events (never an empty list). |
| `timing` | `on-detection` (a real loss) or `after-confirmation` (a delay or an ambiguous case). |
| `grouping` | `{ "incidents", "individual" }` for Sync delays: incident notes and individual alert notes; each alert must stay reachable alone. |
| `alertsTotal` | `alerts`: number of individual alerts that may cite the lost lines (one identifier per loss). `journal`: number of distinct alerts, open or closed, over the whole run (a second loss after a handled first one needs its own). |
| `statement` | Documentary witnesses only: the verdict in words. |
| `closed` | On reappearance: `false` = the alert must stay open; `true` = it may close by itself, its trace kept. |

## Grounding of a verdict

An expected verdict counts against a head only when it follows from a decision in `decisions.json`, quoted word for
word. Otherwise the witness carries a `pendingDecision`.

- **An alert is grounded** when content (line, word, property value, link) or a change of line order carried by a save
  Obsidian accepted, or by a governed server write, is removed, undone or replaced (04/12: an unauthorized replacement
  of a value is a loss even when the text does not get shorter) by another author (another device, Sync, an external
  write, an extension outside pure formatting and managed date fields, an agent), with no newer save of the same
  author replacing it.
- **"No alert" is grounded** only when (1) the change is purely representational, whoever its author (04/12; the
  answer gives no list: the corpus grounds on it only line endings and a BOM, which leave the text identical), or a
  managed date field changed by an extension; or (2) nothing saved is gone and no significant ambiguity remains
  (04/12): all saved content is there with its multiplicity, the saved order is intact and is the only one readable (no
  copy of the former order beside it, no block moved under another section), and the other changes are additions; or
  (3) the change is voluntary and established, explicitly authorized governed changes included (04/12). What
  establishes it is not settled (theme `intention`): no witness is grounded on (3) yet.
- Everything else is pending. Intent is never inferred from the mere fact that a write comes from Obsidian, a human
  device or an extension (04/12, theme `intention`). Whether another author replacing a line the person never edited
  (`# T` to `# T2`, `m: 1` to `m: 2`) is an unauthorized replacement of a value or a voluntary change is not settled
  (theme `intention`). Python indentation, a heading level, a link change or a task state
  are not pure formatting by default (04/12, theme `significant-form`). Lost or ambiguous order and residual windows
  are under separate study (04/12: "to be reviewed structurally", "no agreement as it stands"): their witnesses stay
  pending without a verdict.

A calibration witness is a grounded loss introduced on purpose: every comparator in view must catch it.

## Pending decisions

| Theme | What is not settled |
| --- | --- |
| `order-ambiguous` | Both orders readable, a saved block surviving only under another section, a copy that undoes a move: lost order or not, and which signal. Under separate study (04/12: to be reviewed structurally). |
| `documented-limit` | Limits measured by pull requests (same bytes, moved anchor, previous version without the line, 12 s offline, split copies, a copy typed within the 12 s window, pre-image window). Under separate study (04/12: no agreement as it stands on residual windows). |
| `intention` | A removal or change whose voluntary character would only be inferred from its origin: an Obsidian gesture (file recovery, deletion, block id), a script or sort the person runs in an extension, a deletion from the person's other device, successive uploads of a human device, another author replacing a line the person never edited; and whether every governed server write is an explicitly authorized change (nothing in the ledger records the authorization). |
| `significant-form` | A change that may alter meaning without removing words: code indentation, a heading level, a link updated after a rename, a ticked task, case and accents rewritten by a linter; and whether YAML key order, quoting or list style are purely representational (the 04/12 answer names none of them). Pending a simple rule. |
| `extension-scope` | Whether a field such as `m`, not known to be a date, falls under the managed-date exclusion. |
| `reappearance-identity` | When a note that reappears has its identity sufficiently established to close the alert. |
| `retention-purge` | A purge on the Sync side, a purge of the headless journal while a Sync alert may concern the note, whether a deletion in Obsidian counts as confirmed. |
| `alert-shape` | A delay longer than 6 hours, one signal or one per write in an uncertain order state, where surveillance windows start. |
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
| `alert-identity` | A unique identifier that prevents duplicates (03/12); each loss keeps its own identity and trace inside a grouped incident (04/12). |
| `reappearance` | An alert closes by itself only if content and identity are established; its trace stays (02/12); proven losses keep a trace even after restoration (04/12). |
| `disappearance`, `sync-overwrite`, `retention` | Every accepted save is protected; the last version is kept; ordinary versions 30 days at least, and an unconfirmed deletion or an ignored alert is not a replacement (02/12, 03/12, 04/12). |

## Counts

297 witnesses: 81 `line-order`, 60 `disappearance`, 34 `extension-exclusion`, 24 `extension-removal`,
21 `identical-insertions`, 20 `reappearance`, 19 `retention`, 16 `sync-overwrite`, 7 `sync-delay`,
7 `confirmation-delay`, 5 `path-purge`, 3 `alert-identity`. 146 run with a grounded verdict (12 of them calibration
losses), 61 run with a verdict pending a decision of the owner, 90 are documentary (22 of them also pending). The
generators that turned the review extractions into these files are not part of the repository; the JSON files are the
source of truth.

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
