# R3 regression corpus

One corpus of witnesses for R3 (changing the user's notes without Obsidian): what must be reported, when, and
which bytes must stay recoverable. Every expected verdict comes from a written decision of the vault owner
([`decisions.json`](decisions.json)), never from the code under test. The witnesses come from the reviews of
#255, #285, #320, #321, #323, #324, #330, #331, #333, #334, #335, #337, #345 and #346 and from the counter-checks
on a real Sync account; each one names its source. All notes are synthetic.

What `main` can be judged on: the save journal and its retention rules are there, in `plugins/optimike-save-journal`, so the `journal` and `purge` comparators run against a checkout of `main`. The Sync reconciler and its alert notes are not (they live on `exp/headless-autonomy`): against `main`, every witness of the `reconciler` and `alerts` comparators is reported **non couvert**, and a run that asks for them is **non conforme**.

On `main` at `0a0526ba` (2026-12-29, Linux, Node 22):

| Comparator | Verdict | Grounded witnesses | Pending a decision, apart | Documentary, never run |
| --- | --- | --- | --- | --- |
| `--journal` | conforme | 153 réussites, 0 échec | 4 réussites | 64 |
| `--purge` | conforme | 19 réussites, 0 échec | 3 réussites | 8 |
| `--reconciler` | non conforme (absent) | 49 non couverts | 5 | 21 |
| `--alerts` | non conforme (absent) | 56 non couverts | 6 | 23 |

The campaign that counts saves against the real server is in [`../r3-qualification-campaign`](../r3-qualification-campaign/README.md).

```sh
node scripts/r3-regression-corpus/run.mjs --validate-only
node scripts/r3-regression-corpus/selftest.mjs [--work <dir>]
node scripts/r3-regression-corpus/run.mjs \
  --journal <checkout with plugins/optimike-save-journal> \
  --reconciler <checkout with src/services/syncReconciler> \
  --alerts <checkout with src/services/syncReconciler/alerts.ts> \
  --purge <checkout with plugins/optimike-save-journal or headlessJournalSweep.ts> \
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

For example, `main` for the journal and a worktree of the branch that holds the reconciler:

```sh
git worktree add --detach ../wt/journal origin/main
git worktree add --detach ../wt/reconciler origin/exp/headless-autonomy
node scripts/r3-regression-corpus/run.mjs --journal ../wt/journal --purge ../wt/journal --work ../work --json ../work/journal.json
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
the output gives their counters separately. A pending decision never covers a conservation failure: a pending witness
whose purge run loses an accepted event, misses a receipt, leaves a refusal unsignalled or errs (conservation never
verified) makes the run **non conforme**, named in the reasons, like a grounded failure. A calibration witness missing from `calibrations.json` makes the corpus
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
| `pendingDecision`, `pendingTheme` | The question that the owner has not settled (never empty), and its theme (below). The expected verdict is then the reviewer's, and the witness is reported apart: its failures on the open question do not count against a head, but a conservation failure in the purge view (contract (a) below) always does. |
| `pendingRelease`, `awaitsRelease`, `replay` | Two contracts, checked apart (`comparators/purge.mjs`). **(a) Conservation today, with no purge**, makes the verdict for every purge witness, pending release or pending decision alike: the launcher writes each intention down before the call (logical identity, vault, path, origin, bytes, digest); a capture with bytes, or the deletion of a note that was on disk, must get a receipt, and a receipt must carry its `seq`; every accepted event is bound to its own entry (same path, same origin, a local write stored as external with `localWrite`, same event type) and to its exact bytes through the store's reader, reread after each success, refusal, restart, prune, alert resolution, deletion confirmation and time step, and at the end; two distinct saves of the same bytes stay two events, and a `"replay": true` event (the last write sent again with the same identity) stays one; alerts are compared open **and** closed; each `JOURNAL_CAPACITY` refusal must leave a journal-capacity alert open right after it (an alert an earlier episode left closed does not cover a new refusal); the store's monotonic oracle (`test/monotonic-oracle.cjs`), when the head has one, rereads the file after every call; no data or coverage is **non couvert**, never a pass. **(b) Future release** (`expect.purgeable`, and the recovery of a capture refused at an event marked `"awaitsRelease": true`) is **not qualified**: each run reports it apart as `non qualifiée`, never counted as passed and with no effect on (a), alongside what the retired v3.3 judge would have said (`comparators/purge-v33.mjs`, kept as a historical witness). `pendingRelease` keeps its fixed value and needs `expect.purgeable`, never on a `calibration`; a refusal at an event not marked `awaitsRelease` (nor `expectCapacityRefusal`) is **erreur**. `faulty-stores.mjs --purge <checkout> --check` replays the launcher against twelve faulty stores wrapping that checkout's store (`faulty/wrap.cjs`: five earlier faults and seven from the counter-review of 2026-12-05) and the four P6 stores of the second Neon review; each must fail conservation (the counter-review faults with their own cause, two of them on pending-decision witnesses), and the real store must pass every probe witness. |
| `calibration` | `true` for a loss introduced on purpose (`expect.alert` must be `true`): every comparator in view must catch it. Its id is listed in `calibrations.json`. |
| `documentary` | Reason the witness cannot run yet (rename tracking, process crash, 8-day horizon, observation limit…). Reported **non couvert**; `expect.statement` keeps the verdict. Never counted as passed. |
| `observationLimit` | Required for witnesses classified as an experiment limit or observation impossibility (`{ "category": "limite-experience" \| "impossibilite-observation", "frontier", "retryCondition" }`). Must be `documentary` and never `calibration`: the launcher never runs or counts it as passed. |
| `reviewerVerdict` | The reviewer's verdict, quoted (French for the journal witnesses, whose `title` is the reviewer's summary). |
| `views` | Comparators the witness targets: `journal`, `reconciler`, `alerts`, `purge`. |
| `note`, `journalDevice`, `managedKeys` | Note path (default `Note.md`), device whose journal is judged (default `A`), date fields an extension manages in this witness (the alerts comparator writes them as Frontmatter Date Manager settings, at most four). |
| `alerts`, `reconciler`, `purge` | Comparator settings: `horizonMs`, `alertStableMs`, `deltaMs`, `checkAfterMs`, `unpublishedGraceMs`; for `purge`: `maxBytes`, `retentionDays`, `faultyJudge` (`"throw"` \| `"silent"` \| `"blind"`), `padToBytes`. |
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
  `{ "at", "confirmDeletion": true }`, `{ "at", "clockJump" }` (wall-clock jump in `purge` without advancing monotonic elapsed time),
  `{ "at", "historyOutage": true | false }`, `{ "at", "clockJumpMs" }`.

Expectations:

| Field | Meaning |
| --- | --- |
| `alert` | `true`: the loss must be reported; `false`: nothing may be reported. Any other value is refused. |
| `order` | `journal`: `"ambiguite"` (checked on `details.orderAmbiguous`) or `"perte"` (checked on `details.reordered`). |
| `alertKind`, `alertReason` | `journal` / `purge`: required alert kind (`"disappearance"` \| `"verification-impossible"`) and reason code (`"journal-capacity"`). |
| `capacityRefusal` | `purge`: `true` requires at least one `JOURNAL_CAPACITY` refusal observed during replay. |
| `recovered` | `journal` / `purge`: `true` requires the alert to record `recoveredAt` (content recovered, distinct from human acknowledgement). |
| `lost`, `lines` | Versions whose contribution is lost; lines the alert must cite (`journal` and `reconciler` fail an alert that does not cite them; `[]` when the loss removes no line). |
| `recoverable` | Versions that must stay recoverable byte for byte after all events (never an empty list; in `purge`, requires both the version's own entry kept and its bytes restorable). |
| `purgeable` | `purge`: versions whose entry must have expired after a verified replacement or confirmed deletion past 30 days (never empty, disjoint from `recoverable`). |
| `humanSaveIntact` | Expresses that human-saved disk files must stay intact during storage saturation; reported `untested` by the store-only `purge` comparator. |
| `timing` | `on-detection` (a real loss) or `after-confirmation` (a delay or an ambiguous case). |
| `grouping` | `{ "incidents", "individual" }` for Sync delays: incident notes and individual alert notes; each alert must stay reachable alone. |
| `alertsTotal` | `alerts`: number of individual alerts that may cite the lost lines (one identifier per loss). `journal`: number of distinct alerts, open or closed, over the whole run (a second loss after a handled first one needs its own). |
| `statement` | Documentary witnesses only: the verdict in words. |
| `closed` | On reappearance: `false` = the alert must stay open; `true` = it may close by itself, its trace kept. |

## Grounding of a verdict

An expected verdict counts against a head only when it follows from a decision in `decisions.json`, quoted word for
word. Otherwise the witness carries a `pendingDecision`.

- **An alert is grounded** when content (line, word, property value, link, task checkbox, code block or heading level)
  or a change of line order carried by a save Obsidian accepted (the whole saved version is protected, 04/12 05:05 Q3),
  or by a governed server write, is removed, undone or replaced (04/12: an unauthorized replacement of a value, including
  inline word additions or whole-line additions that mask content via comments or alter code-block structure, is a loss
  even when characters are preserved) by another author (another device, Sync, an external write, an extension without
  a named exception for that field, an agent), with no proof of voluntary gesture covering that exact change.
  When both orders remain readable or a saved block is moved out of its section/context, it is an ambiguity grouped per
  note (04/12 05:05 Q3 & Q7).
- **"No alert" is grounded** only when (1) two versions give the same Markdown reading (04/12 05:05 Q2: same blocks,
  headings and levels, checkboxes, full links, code, property values and types — including line endings, BOM, YAML
  quoting, list style, YAML key order per choice F, and blank lines that do not change structure), or a named exempt
  extension updates only its own configured managed date fields (choice C); or (2) nothing saved is gone and no
  significant ambiguity remains (04/12); or (3) a voluntary gesture is established for that specific change (04/12 05:05
  Q1, choices D, E, H): attested editor typing on the desktop journal, a recognized Obsidian action triggered by the
  person, or a governed write whose approved plan and application are recorded in the ledger — never inferred from
  origin alone, never covering unrelated edits in the same save or plan, and never inferred from successive Sync
  uploads (choices A and E).
- **Retention, purge and saturation (04/12 05:05 Q6, choices G & H):** ordinary versions whose replacement was
  completely verified without loss become purgeable after 30 verified days; an incomplete comparison, a judge failure,
  an unresolved ambiguity, an ignored alert or the mere absence of an alert never validates purging (tested at 31 days,
  60 days and 12 months). Deletions made elsewhere or by an extension in Obsidian keep the last version without limit
  until an explicit confirmation distinct from "Ignore"; a person-triggered Obsidian deletion starts the 30-day window.
  Proven losses keep their history permanently even after recovery, and storage saturation raises a persistent alert,
  keeps existing versions, suspends agentic writes and leaves native human saves undisturbed.
- **Observation limits (04/12 05:05 Q5, choice B):** witnesses classified as `limite-experience` (e.g. mobile journal)
  or `impossibilite-observation` (e.g. two offline devices typing identical bytes, 22–41 ms direct disk race, rename
  before pre-image read, invisible Sync order divergence) carry `observationLimit` (`frontier`, `retryCondition`) and
  stay documentary, never counted as passed.

A calibration witness is a grounded loss or refusal introduced on purpose: every comparator in view must catch it.

## Pending decisions

| Theme | What is not settled |
| --- | --- |
| `reappearance-identity` | When identical bytes at another path (unrelated copy, external copy, two identical notes, empty template) establish identity enough to close an alert, and whether Sync bringing back identical content 60 days after an unconfirmed Obsidian deletion should raise a grouped ambiguity. |
| `documented-limit` | Residual Sync reconciler noise/window tradeoffs awaiting real-vault noise measurements (including an identical copy typed 8 s after a server line, 12 s offline window, moved anchor, `previous > 0`). |
| `unseen-version` | Versions the journal or Sync never saw (first save on an unjournaled note, headless Sync conflict copy reuse). |
| `alert-shape` | A Sync delay longer than 6 hours (one vs two incident notes) and where 8-day/30-day surveillance windows start. |
| `significant-form` | Whether a whole line added directly above a saved paragraph without a blank line (merging into one Markdown paragraph) counts as a harmless addition or a structural change. |
| `extension-scope` | Whether the managed date-field exemption (`managedKeys`) applies by field regardless of author (other extension or Sync) or must be restricted. |
| `retention-purge` | Whether to extend ordinary retention beyond 30 days once storage cost is measured (blind judge risk), whether external-over-external replacements never judged locally should stay protected past 30 days, and whether a history purge on Obsidian Sync's own server side falls under the local evidence-retention rule. |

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

331 witnesses: 82 `line-order`, 65 `disappearance`, 36 `retention`, 34 `extension-exclusion`, 27 `extension-removal`,
25 `reappearance`, 21 `identical-insertions`, 16 `sync-overwrite`, 8 `confirmation-delay`, 7 `path-purge`,
7 `sync-delay`, 3 `alert-identity`. 225 run with a grounded verdict (13 of them calibration losses/refusals), 13 run
with a verdict pending a decision of the owner, 93 are documentary (8 of them also pending, and 7 classified as
`observationLimit`). The generators that turned the review extractions into these files are not part of the repository;
the JSON files are the source of truth.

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
- The `purge` comparator drives `plugins/optimike-save-journal/store.cjs` and `reader.cjs` directly with Node alone
  (ageing across 31 days, 60 days and 12 months, faulty judges, incomplete comparisons, unconfirmed deletions, verified
  clean replacements, and storage saturation). On heads that only carry `headlessJournalSweep.ts` (#255), it detects
  the sweep and reports store-level purge witnesses **non couvert**.
