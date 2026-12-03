# Optimike Obsidian MCP Operations Guide

French version: [OPERATIONS.fr.md](OPERATIONS.fr.md)

![Optimike Obsidian MCP operating model with a lightweight client proxy and shared backend](docs/assets/readme/operations.en.svg)

This guide explains how the server actually runs, what it depends on, how Tasks and semantic search work, and what keeps the runtime memory footprint low.

## Ranked and hybrid search

`obsidian_global_search` defaults to substring or regex search, newest first.
Set `mode: "ranked"` for BM25 relevance over cached Markdown. Ranked search
folds case and accents, handles common French and English plurals, and boosts
titles, YAML aliases and headings. Folder and date filters still apply.

Set `hybrid: true` on `smart_semantic_search` to combine BM25, note vectors
and the best section vector per note by reciprocal rank fusion. Each path
appears once with contributing `signals`, their ranks and scores, and
`best_section` when a passage is available. A heading-free note can return its
whole Markdown body as a lexical section. The semantic signals are verified
against the vault cache. If the index or embedder is unavailable, or no
eligible vector is current, results use BM25 and `provenance` explains why.
An independently verified section can contribute when its whole-note vector
is missing or stale. Verified ranges are reused for the same semantic
snapshot and cached note hash. Semantic snippets are read only for returned
hits and only from the text with that hash.
Hybrid uses both granularities and overrides `granularity`. Tune `rrf_k`
(default 20) or set `short_note_floor` to apply a whole-note vector penalty
below the chosen number of prose characters. It defaults to 0 (off) after
positive floors lowered ranking quality in the replica evaluation. A
verified section keeps its own score. BM25 indexes code and links. The
prose floor counts visible link labels and excludes fenced code, inline
code and link destinations.

Each ranking supplies at least 60 candidates to fusion when available.
Above 20 requested hits, the budget grows with `top_k` up to 100
candidates per ranking.

The server prepares the in-memory BM25 index after the vault cache is ready.
An early caller joins the same build as startup. The build yields between
batches so other tools can continue. Subsequent searches rebuild only
the partitions whose cached note metadata changed. On a local read-only
replica of 8,818 notes, a cold build took 15.8 s under load, compared with
21.7 s in the previous implementation. The retained heap increase after GC
was 56 MB, compared with 217 MB. Typed arrays accounted for another 25 MB.
Process RSS rose by 177 MB in the build and GC measurement, compared
with 260 MB before. These are measurements from one replica.

## Runtime Model

The final runtime uses two layers:

1. `dist/stdio-proxy.js`
   - short-lived stdio wrapper for Codex and similar MCP clients
   - starts or reuses the local backend
   - keeps the MCP client side cheap
2. `dist/index.js` in HTTP mode
   - long-lived local backend
   - owns the shared SQLite store
   - owns cache refresh, degraded mode, and runtime health

This is the main reason the server now uses much less memory in Codex sessions: heavy vault state is no longer rebuilt inside every stdio child process.

## What Lives On Disk

Default shared store:

```text
<vault>/.obsidian/optimike-mcp/shared-cache.sqlite
```

The shared store contains:

- `file_cache`: persisted note content and metadata
- `task_file_cache`: parsed Tasks data reused by `list_all_tasks` and `query_tasks`
- `semantic_manifest`: semantic metadata used to avoid unnecessary `.smart-env` rescans
- `semantic_vectors`: persisted vector-side metadata
- `semantic_section_manifest`, `semantic_sections`, `semantic_section_tags`: section references for `granularity: sections` (note, block key, lines, vector row, content hash, note tags); no vectors, which are read again from `.smart-env/smart_blocks/<model fingerprint>`

What stays in RAM:

- only the active backend process
- a bounded hot content cache
- small runtime state for degraded mode, semantic readiness, and recent refreshes

## How Memory Is Kept Low

The final design reduces memory usage in four ways:

1. `stdio` is now cheap

   - Codex talks to `stdio-proxy.js`
   - the heavy backend is reused instead of respawned

2. note content is persisted

   - the server does not keep the whole vault hot in memory
   - note content is loaded from SQLite first, then from disk or REST only when needed

3. Tasks reuse the same persisted content

   - task parsing reads from shared cached note content
   - the server avoids a second brute-force scan path for a separate Tasks MCP

4. semantic refreshes are incremental
   - semantic metadata is persisted
   - warm refreshes consult SQLite first instead of fully rebuilding from `.smart-env`

Useful tuning:

- `OBSIDIAN_RUNTIME_MODE=live|hybrid|headless-readonly|headless-guarded|headless-filesystem`
- `OBSIDIAN_CONTENT_HOT_CACHE_LIMIT`
- `OBSIDIAN_SHARED_CACHE_DB_PATH`
- `OBSIDIAN_CACHE_SOURCE=auto|filesystem|rest`
- `OBSIDIAN_CACHE_CONCURRENCY`
- `OBSIDIAN_VAULT_EXCLUDE_PATTERNS`
- `MCP_WRITE_MODE=readonly|guarded|full`
- `MCP_GUARDED_MAX_WRITE_CHARS`
- `MCP_GUARDED_MAX_BATCH_OPERATIONS`
- `MCP_VAULT_INSTRUCTIONS=off|advise|enforce`, `MCP_VAULT_INSTRUCTIONS_MIN`, `MCP_VAULT_INSTRUCTIONS_FILES` ([vault agent instructions](docs/vault-instructions.md))
- `OBSIDIAN_STARTUP_BLOCKING=false` for faster non-blocking startup

Default write behavior is `MCP_WRITE_MODE=full`. Hosts that want a stricter public/runtime posture can explicitly set `MCP_WRITE_MODE=guarded` or `MCP_WRITE_MODE=readonly`; agents do not need to choose a mode per write.

For real-vault validation, keep `OBSIDIAN_SHARED_CACHE_DB_PATH` outside the synced vault. This lets you test readonly, hybrid, and guarded sandbox flows without adding validation databases to the vault itself.

## Vault exclusion policy

The server has a built-in exclusion policy for filesystem-backed runtime scans. It skips operational noise and unsafe validation material before indexing:

- Dot-prefixed files and directories at any depth, including `.obsidian`, `.trash`, `.git`, and `.tmp`
- `tmp` and `node_modules`
- screenshot folders, build/cache folders, SQLite/DB files, and log files

Hidden Markdown is omitted from headless note listings, searches, and reads by path. On startup, the shared cache removes previously indexed rows that the current policy excludes. This follows the default visibility of the [Obsidian Vault API](https://docs.obsidian.md/Plugins/Vault).

Add local rules with `OBSIDIAN_VAULT_EXCLUDE_PATTERNS`, using comma- or newline-separated gitignore-style patterns. A `!` rule can explicitly include a hidden path, for example `!.private/Shared.md`. Build the server before running the exclusion checker from a fresh checkout.

```bash
OBSIDIAN_VAULT_EXCLUDE_PATTERNS="tmp/**,**/tmp/**,Efforts/Archives/**"
npm run check:vault-exclusions -- --vault=/path/to/vault
```

This policy protects Optimike cache, search, Tasks, and local Bases fallback behavior. In headless modes the link scanner may inspect names in visible excluded paths to resolve references, while excluded content stays outside the cache. It does not stop Obsidian Headless/Sync from downloading files. For a durable server, use a pull-only copied vault first, then clean Sync-side content or use a server-specific vault/profile before any guarded write validation.

## Runtime Modes

- `live`: default full-power mode. Requires Obsidian Desktop + Local REST API + `OBSIDIAN_API_KEY`.
- `hybrid`: Local REST API is optional and non-blocking. If API credentials are configured, live tools are exposed; otherwise `OBSIDIAN_VAULT` is required and the server keeps the cache/filesystem read surface available.
- `headless-readonly`: requires `OBSIDIAN_VAULT`; does not require Obsidian Desktop, Local REST API, or `OBSIDIAN_API_KEY`; exposes read/list/search/tasks/semantic/runtime tools plus readonly local Bases fallback. With the shared cache enabled, this includes `obsidian_get_frontmatter` and `obsidian_note_links`. The link index lives in the shared SQLite cache and updates with the Markdown scan.
- `headless-guarded`: same headless read surface plus governed body and frontmatter patches, durable creation and the operation cockpit. Editing existing notes requires native atomic exchange by default. Governed dates require `OPTIMIKE_VAULT_TIMEZONE`. See the [headless server profile](docs/headless-server-profile.md).
- `headless-filesystem`: same as `headless-guarded`, plus governed whole-note replacement and revert, admin move/archive/delete with `expectedHash` or `expectedMtime`, minimal Bases writes and JSON Canvas helpers. It also includes the governed move and trash lifecycle with the shared cache in full write mode.

For the governed filesystem journal, date policy and cross-process locking,
see the [Headless Server Profile](docs/headless-server-profile.md#governed-markdown-writes).
The direct filesystem writer shared by `headless-guarded` and `headless-filesystem`
serializes mutations of the same resolved file within one server process.
An update that changes the content invalidates the previous `expectedHash`.
Concurrent appends within the writer preserve each caller's text even without
a precondition. Canvas handlers pass the hash of the Canvas they read to the
writer, even when the caller omits `expectedHash`. Canvas and Base creates
with `overwrite=false` require an absent target. Before replacing a file, the
writer rechecks the content hash it read, or that the target is still absent
for a new file. A mismatch returns
`CONFLICT` and discards the temporary file. Another process can still change
the target between the last check and the rename, so coordinate independent
writers separately.

Operational rule: headless modes mean Optimike MCP over a synchronized Markdown vault. They do not load Obsidian community plugins or provide active file, command palette, or Bases Bridge without Desktop.

Runtime smokes:

```bash
npm run test:runtime
npm run smoke:headless-readonly
npm run smoke:hybrid-unavailable
npm run smoke:hybrid-api-available
npm run smoke:headless-guarded
npm run smoke:headless-filesystem
npm run smoke:headless-status
npm run check:vault-exclusions -- --vault=/path/to/vault
npm run test:headless-long-run
npm run snapshot:vault
npm pack --dry-run
```

`npm run test:runtime` is the durable local gate for this runtime family. It runs `npm run build`, all mode smokes, and the HTTP health/status smoke on temporary vaults. The headless smokes also check that excluded `tmp/**` content is not indexed.

`npm run test:http-headless-multiclient` is the multi-client HTTP gate on a
disposable read-only vault. The field runbook and exact Desktop/plugin boundary
are documented in
[Linux Headless Multi-client Pilot](docs/headless-multiclient-pilot.md).

The detailed mode comparison lives in [Runtime Capability Matrix](docs/runtime-capability-matrix.md).
The dedicated server runbook lives in [Headless Server Profile](docs/headless-server-profile.md).
Agent routing guidance lives in [MCP Routing Guide](docs/mcp-routing-guide.md).

Use `obsidian_validate_format` before generated Markdown, `.base`, or `.canvas` content is written. It validates local syntax/shape; Desktop rendering, plugin behavior, and exact Bases UI semantics still require Obsidian Desktop.

## Required Dependencies

The final server can expose different capabilities depending on which Obsidian plugins and local services are available.

### Core Obsidian dependency

- Obsidian vault access through `OBSIDIAN_VAULT`

### Obsidian plugins

- Local REST API

  - used for most live Obsidian note operations
  - configured through `OBSIDIAN_BASE_URL` and `OBSIDIAN_API_KEY`

- Bases Bridge (REST)

  - required for live `.base` write support and full bridge-backed query behavior
  - exposes the Bases endpoints used by this MCP

- Optimike Atomic Write Bridge (bundled)

  - required for governed note writes, note/Base/Canvas creation, native move, deletion, Frontmatter and Canvas
  - MCP 3.19.x ships version 0.9.2 (0.9.0 or later is required for Base and Canvas creation); deploy and roll back both as one pair
  - 0.9.2 or later is required to date an undated note before a plan: an older Bridge cannot prove the creation date FDM writes, so the plan is refused before any change with `date_preparation_bridge_upgrade_required` (the note is not locked; update the Bridge, then plan again)
  - 0.10.0 or later lets `obsidian_validate_format` check Markdown against the open vault; with an older Bridge, or when Obsidian does not answer within 5 seconds, it keeps its static checks and reports `vaultCheck.status: not_checked` (see [Format validation](docs/mcp-routing-guide.md#format-validation))

- Optimike Operon Bridge (bundled)

  - required for the Operon tools; see [Operon MCP Contract](docs/operon-mcp-contract.md)

- Local Bases fallback

  - available in headless modes for `bases_list`, `bases_get_schema`, and `bases_query`
  - Base rows require Obsidian and the Bases Bridge, even for a filterless
    Base and regardless of `evaluate`. Without Obsidian REST, `bases_query`
    returns `SERVICE_UNAVAILABLE` unless `property_only: true` is set
  - `property_only: true` scans cached Markdown properties independently
    of the Base and its views. The Base file must exist
  - a scan reports `source: "local-fallback"`, `mode: "property-scan"`,
    `evaluate: false`, and `limitations`. Its rows and total describe the
    Markdown scan, with only the request's property filter, sort and pagination.
    Non-Markdown files are excluded
  - scan filters support direct equality, arrays, `eq`, `ne`, `contains`,
    `in`, `gt`, `gte`, `lt`, and `lte`. Both filters and sorts accept
    unprefixed frontmatter keys and `file.path`, `file.name`, `file.ctime`,
    `file.mtime`, and `file.size`. Combine conditions with
    `{"and":[...]}`, `{"or":[...]}`, or `{"not":...}`. Each group has a
    single logical key. Leaves can be local property maps, comparisons such
    as `type == "project"`, or bare truthy properties such as `active`.
    String leaves are limited to 1,024 characters. Date and timestamp
    properties retain their YAML text. Filters use vault-relative
    `file.path` values, and equality and membership also accept a leading slash.
    Unknown leaf forms, empty operator objects, and arrays of operator
    objects return `VALIDATION_ERROR`. Formula references in filters
    and sorts are rejected even with `property_only: true`

- Smart Connections
  - required for semantic search
  - expected semantic artifacts live under:

```text
<vault>/.smart-env
```

- Obsidian Tasks plugin
  - required for canonical Tasks parsing behavior
  - expected config file:

```text
<vault>/.obsidian/plugins/obsidian-tasks-plugin/data.json
```

## Bridge bundle upgrade and rollback

Optimike MCP `3.6.0` publishes one exact-SHA bundle for the Operon, Atomic
Write and Bases Bridges. Verify `SHA256SUMS`, extract the zip outside the
vault, close Obsidian and use the included PowerShell wrapper. The installer
validates the complete allowlist before mutation, stages on the vault volume,
backs up managed code outside the vault and never overwrites `data.json`,
grants, write gates or unknown plugin files.

After restart, use `obsidian_runtime_status` to verify Bridge availability and
versions. Keep its separate authorization projection authoritative. If the
upgrade must be reverted, close Obsidian and use the `backupPath` returned by
the install receipt; rollback refuses any managed file changed after install.

The full commands, failure states and release gate are in
[Bridge Bundle, Upgrade and Rollback](docs/bridge-packaging.md).

Upgrade the MCP and the Bridge bundle of the same release together. MCP 3.23.x
ships Atomic Write Bridge 0.10.0, Operon Bridge 0.9.9 and Bases Bridge 1.3.0.
Before switching or rolling back the pair, drain pending operations and date
preparation fences ([Closing uncertain operations](#closing-uncertain-operations)).

## Governed atomic note replacement

The live `obsidian_note_replace_*` tools expose the existing 2.5 atomic-note
adapter without adding a second transaction engine. One process-wide journal
is shared by stdio and every HTTP MCP session. Its default path is machine-local;
set `MCP_OBSIDIAN_NOTE_REPLACE_JOURNAL_PATH` only to an absolute path outside
the vault, repositories, synchronized folders and public diagnostics.
The default filename is namespaced by a non-secret digest of the configured
runtime mode, REST base URL and vault path. Set the optional stable
`MCP_OBSIDIAN_NOTE_REPLACE_PROFILE_ID` when deployment topology requires an
explicit logical backend identity.
Applying plans use a durable runtime-instance heartbeat lease. The default
`MCP_OBSIDIAN_NOTE_REPLACE_EXECUTION_LEASE_MS=30000` delays crash recovery by
up to 30 seconds so PID reuse or a briefly delayed heartbeat cannot authorize a
concurrent recovery. Lower it only for a controlled runtime with tighter
latency guarantees.

Client sequence:

1. Read the note with `obsidian_read_note` and retain its `sha256`.
2. Call `obsidian_note_replace_plan` with `path`, `nextContent`, `idempotencyKey` and the read hash as `expectedBeforeSha256`.
3. Call `obsidian_note_replace_apply(planRef, idempotencyKey)`.
4. After any timeout or lost response, call `obsidian_note_replace_status`.
5. Call `obsidian_note_replace_recover` only when the receipt authorizes
   exact-plan recovery.

`planRef` is opaque. Apply and recover never accept a new target, content or
hash. Recover reconciles or resumes the same sealed plan; it is not undo. The
current MCP write policy, protected frontmatter and the default-off Atomic Write
Bridge gate remain effective at planning and before every possible effect.

Before merge or release, enable the Atomic Write Bridge only in a disposable
Desktop vault, create one dedicated existing `.md` canary note, disable any
plugin that automatically changes modified-time frontmatter, then run:

```bash
OBSIDIAN_ATOMIC_NOTE_CANARY_PATH="Canary/Atomic Note.md" \
OBSIDIAN_ATOMIC_NOTE_CANARY_CONFIRM=I_UNDERSTAND_THIS_NOTE_WILL_BE_TEMPORARILY_REPLACED \
OBSIDIAN_API_KEY="<local-rest-api-key>" MCP_WRITE_MODE=guarded \
npm run smoke:atomic-note-mcp-live
```

The canary saves the original content before its first mutation, proves the four
MCP tools, a direct Bridge CAS rejection, nominal apply, replay, status,
deterministic conflict and restoration. A successful run writes the redacted
JSON proof directly under the operating system temporary root, prints its exact
`evidenceFile`, and deletes the private run directory that held the journal,
logs, and backup. A handled failure before mutation also removes that directory
after verifying the note is unchanged. An abrupt interruption or an unverified
restoration retains the private directory at the recovery path printed when the
script starts; restore only from its explicit backup metadata. Never point the
canary at an ordinary user note. The byte-exact canary refuses before mutation
when the Bridge advertises an active modified-time integration. Re-enable the
integration afterward and run the dedicated settlement canary below; the two
gates deliberately prove separate contracts.

Atomic Write Bridge `0.3.0` or later reports supported active creation, modification and
last-viewed properties. The MCP derives their structural protection without a
duplicate `MCP_PROTECTED_FRONTMATTER_KEYS` entry; that variable remains
additive for custom fields. The live gate deliberately uses a static sentinel
key so it proves the Bridge-derived property. It passes only when the receipt
is `committed`, records both the sealed target hash and the actual settled hash,
and an additional body or frontmatter change remains `outcome_unknown`.
This lost-response canary therefore verifies the derived contract rather than a
duplicate environment allowlist.

The repository provides that discriminating live gate for supported plugins:

```bash
OBSIDIAN_MODIFIED_TIME_CANARY_PATH="Canary/modified-time-settlement.md" \
OBSIDIAN_MODIFIED_TIME_CANARY_CONFIRM=I_UNDERSTAND_THIS_DISPOSABLE_NOTE_WILL_BE_MUTATED_AND_RESTORED \
OBSIDIAN_MODIFIED_TIME_CANARY_VAULT="operon-bridge-pilot-vault" \
OBSIDIAN_MODIFIED_TIME_CANARY_PLUGIN_ID="frontmatter-date-manager" \
OBSIDIAN_MODIFIED_TIME_CANARY_PROPERTY="modification" \
OBSIDIAN_API_KEY="<local-rest-api-key>" MCP_WRITE_MODE=guarded \
npm run smoke:modified-time-settlement-live
```

The default positive case keeps the successful CAS response and proves that the
MCP waits for the real plugin write before returning `committed`. The negative
case deliberately loses both the successful CAS response and the first
reconciliation read, then proves that the same timestamp behavior plus an
additional body drift remains `outcome_unknown`. Before each mutation the
script waits for the next timestamp tick that the configured minute- or
second-resolution format can represent, then crosses the supported plugin
freshness margin. It disables the date plugin only for exact restoration,
restores the original enabled state, writes a redacted JSON proof under the
operating-system temporary root, and retains private recovery material only if
exact restoration cannot be verified.

The deterministic operation fixture mirrors that normal-response path and also
proves custom creation/modification/last-viewed names, missing-creation refusal
and apply-time settings revalidation. It also proves that every active
date-property role whose configured name is not source-stable is surfaced as an
unsupported configuration and rejected before CAS, including when that setting
appears between plan and apply.

`Ctrl-C` and `SIGTERM` run that same guarded restoration before the process
exits. Maintainers can prove this interruption path deterministically by setting
`OBSIDIAN_MODIFIED_TIME_CANARY_SELF_SIGNAL=SIGTERM_DURING_POSITIVE_APPLY`; the
signal is injected after the Bridge accepts the CAS but before the MCP apply
settles. The expected process exit code is `143`, while the note hash and plugin
enabled state must both match their initial values.

## Governed frontmatter P1

P1 accepts bounded top-level `set`/`delete` intentions and compiles them without
globally serializing YAML. All non-target source bytes remain identical. The
safe client sequence is `obsidian_frontmatter_patch_plan → apply → status →
recover`; after an uncertain response, call status first. The P1 receipt is a
projection of the same P0 child operation and journal.

Run deterministic gates with:

```bash
npm run test:governed-frontmatter
```

The live gate requires an explicitly disposable note and reserved canary keys
that are absent before the run:

```bash
OBSIDIAN_FRONTMATTER_CANARY_PATH="Canary/Frontmatter P1.md" \
OBSIDIAN_FRONTMATTER_CANARY_CONFIRM=I_UNDERSTAND_THIS_NOTE_WILL_BE_TEMPORARILY_PATCHED \
OBSIDIAN_API_KEY="<local-rest-api-key>" MCP_WRITE_MODE=guarded \
npm run smoke:governed-frontmatter-live
```

The script announces an operating-system temporary recovery directory, writes
a private backup before mutation, proves add/set/delete, replay/status/stale
conflict and exact SHA restoration, then deletes the private run directory only
after restoration is verified.

If a supported date plugin advances the protected modified-time property after
the P1 child write, the same bounded P0 settlement applies. The P1 live gate
must still prove that the timestamp-only case commits and that any second YAML
or body drift does not.

## Governed Base formulas P2

P2 exposes `bases_formula_patch_plan → apply → status → recover` for named
top-level formulas in one existing `.base`. It preserves every byte outside
the authorized formula ranges and applies through Bases Bridge Atomic V1. In
the Bridge settings, enable **Allow atomic Base CAS** for the pilot; keep
**Legacy config writes** disabled so `bases_upsert_config` cannot bypass the
governed path.

Formula and configuration plans are checked by Obsidian's own Bases engine
before sealing when the Bases Bridge exposes its engine route and Obsidian is
running. A plan that breaks a formula is refused with the engine message; when
the engine is unavailable the plan proceeds with `engineCheck.status:
"unverified"` and its reason. See
[Obsidian engine check](docs/governed-base-formula-p2.md#obsidian-engine-check).
The read-only `bases_check` (one Base or every Base, at most 100) and
`bases_functions` (registry of the installed Obsidian) use the same route; they
are registered in live and hybrid-live modes only.

Deterministic gates:

```bash
npm run test:governed-base
```

The release canary must use the dedicated Operon Bridge pilot vault and an
exact disposable copy of `PROJETS.base`. Never target the canonical Base. Keep
the OS-temporary recovery directory until stale-plan conflict, exact backup
restoration, and final SHA equality are proven.

## Governed Canvas P3

P3 exposes `obsidian_canvas_patch_plan → apply → status → recover` for bounded
node and edge intentions in one existing `.canvas`. It preserves unknown JSON
values, validates the before/after graph, and applies through the separate
Atomic Write Bridge 0.4.0 Canvas CAS gate. Enable **Allow atomic Canvas writes**
only in the disposable pilot vault; the Markdown write gate is independent.

Deterministic gates:

```bash
npm run test:governed-canvas
```

The live release canary must use a disposable Canvas in the Operon Bridge pilot
vault, retain its OS-temporary private backup after interruption, and delete it
only after exact SHA-256 restoration. See
[the P3 contract](docs/governed-canvas-p3.md).

Run it from the exact candidate commit after enabling **Allow atomic Canvas
writes** in that pilot vault. The script proves rejection of an invalid graph,
recovery after a pre-dispatch interruption, reconciliation after a post-write
response loss, stale-plan conflict, and exact restoration. It prints the OS
temporary evidence JSON path; an interrupted run retains and prints its private
recovery directory.

```powershell
$env:OBSIDIAN_CANVAS_CANARY_PATH = "Canary/Governed Canvas P3.canvas"
$env:OBSIDIAN_CANVAS_CANARY_CONFIRM = "I_UNDERSTAND_THIS_DISPOSABLE_CANVAS_WILL_BE_MUTATED_AND_RESTORED"
$env:OBSIDIAN_API_KEY = "<pilot Local REST API key>"
$env:OBSIDIAN_BASE_URL = "http://127.0.0.1:27123"
$env:MCP_WRITE_MODE = "guarded"
npm run smoke:governed-canvas-live
```

## Tasks: How It Works Now

Tasks are no longer a separate MCP requirement for Codex.

The main MCP now exposes:

- `list_all_tasks`
- `query_tasks`

Execution path:

1. note content is synchronized into `file_cache`
2. Tasks parsing reuses that content
3. parsed task data is written into `task_file_cache`
4. task queries reuse the persisted layer instead of rescanning the whole vault on the hot path

This means:

- one MCP entry in Codex
- one local backend
- one shared persisted data model

The legacy `optimike-obsidian-tasks-mcp` repo can still exist, but Codex does not need it when this server is used.

## Semantic Search: What Is Persisted and What Is Not

Semantic search is faster and more stable than before, but one dependency still remains live at query time.

Persisted:

- semantic manifest
- semantic vector metadata
- dominant dimension and related semantic cache state
- in-process semantic snapshot during `SMART_ENV_CACHE_TTL_MS`
- vector norms for faster repeated ranking

Still live at query time:

- the query embedding provider

Examples:

- if your vault semantic setup relies on Ollama, Ollama still needs to be reachable for semantic queries
- if Ollama is down, the MCP now returns a clean error instead of silently hanging
- if your vault uses the Smart Connections built-in model, the optional `@huggingface/transformers` package must be installed next to the MCP (`npm install @huggingface/transformers`); the model (about 66 MB for BGE Micro) is downloaded from Hugging Face once, then runs locally on CPU

At startup, the backend prewarms semantic search by loading the semantic snapshot and sending a small embedding request to the configured provider. With the built-in model, this background prewarm is where the model is first downloaded and loaded, so the first agent query does not wait for it. Disable it with `SEMANTIC_SEARCH_PREWARM=false`; override the warmup text with `SEMANTIC_SEARCH_PREWARM_TEXT`.

The [standalone semantic index producer](docs/semantic-index-producer.md) builds
Smart Environment v3 generations outside the vault without Obsidian Desktop.

Optional [external generations](docs/semantic-vector-cache-encoding.md#external-smart-env-v3-generations)
use the pointer and generation identity for cache freshness. A cold source
load validates both vector files, including during notes-only search or prewarm.
Use one semantic mode per shared SQLite cache. Give external-pointer and
`SMART_ENV_DIR` backends separate `OBSIDIAN_SHARED_CACHE_DB_PATH` values to
avoid repeated cold reads as their snapshots replace each other.

### Section search

The loading behavior below applies to `SMART_ENV_DIR`.

`granularity: sections` or `both` loads the section vectors on the first such query, never at prewarm: a runtime that only searches notes keeps its previous memory footprint. The section vectors stay in memory as one float32 array for the life of the process. The first cold load reads the Smart Connections source records once for both notes and sections; afterwards, the section references come from the shared store and only the vectors are read again from `smart_blocks/<model fingerprint>`. The section cache is refreshed when the source records, the active model or that block vector file (modification time or size) change, with the same TTL as notes. Each section result reads its note to verify its lines, even without `with_snippets`. Finding a moved section is bounded per request (200,000 hashed lines); past that bound, the remaining moved sections report `lines_verified: false` (a section still at its indexed lines stays verified). The search never looks past the end of the note.

Local measurement on 16 November 2026 (not an SLA): a vault of 6,889 notes holding 44,924 section vectors of 640 dimensions. First cold load of notes and sections: 7.7 to 8.2 s (notes alone: 5.5 s). Load from the shared store in a new process: 0.45 to 0.56 s for sections, after 0.7 to 0.9 s for notes. Section ranking: 50 to 85 ms per query, besides the query embedding. Sections add about 123 MB of resident memory (110 MB of vectors, 13 to 15 MB of references).

## Headless Sync and semantic services

Use two jobs on the server. Schedule the Sync wrapper as a single-instance
one-shot job and keep the index producer in the foreground under its supervisor.
Use the same vault path for both jobs and the MCP reader. Place the heartbeat,
index and shared SQLite cache outside that vault. If clients need note reads to
reflect changes sooner, tune `OBSIDIAN_CACHE_REFRESH_INTERVAL_MIN` separately.

### systemd user units

Provide the paths and encoder settings in your own user environment file.
`SYNC_WRAPPER` is the absolute path to `scripts/obsidian-sync-heartbeat.mjs`
in the installed package, `OB_CLI` is the installed Obsidian Headless JavaScript
entry point declared by its package's `bin`, and `INDEX_CLI` is the absolute
path to `scripts/semantic-index-producer.mjs`. Set `VAULT`, `SYNC_HEARTBEAT`,
`INDEX`, `EMBED_ENDPOINT`, `EMBED_MODEL`, `EMBED_REVISION`, and
`EMBED_MODEL_SHA256` for this instance. Put the destination directories in
place and provision Obsidian authentication under the same account.

```ini
# optimike-sync.service
[Service]
Type=oneshot
EnvironmentFile=%h/.config/optimike/headless.env
ExecStart=node ${SYNC_WRAPPER} --ob-cli ${OB_CLI} --vault ${VAULT} --heartbeat ${SYNC_HEARTBEAT}
```

```ini
# optimike-sync.timer
[Timer]
OnBootSec=30s
OnUnitInactiveSec=60s

[Install]
WantedBy=timers.target
```

```ini
# optimike-semantic.service
[Service]
Type=simple
EnvironmentFile=%h/.config/optimike/headless.env
ExecStart=node ${INDEX_CLI} service --vault ${VAULT} --index ${INDEX} --endpoint ${EMBED_ENDPOINT} --model ${EMBED_MODEL} --revision ${EMBED_REVISION} --model-sha256 ${EMBED_MODEL_SHA256}
Restart=on-failure
RestartSec=35s

[Install]
WantedBy=default.target
```

Enable `optimike-sync.timer` and `optimike-semantic.service` under that user's
systemd manager. Set the MCP environment independently, with
`OBSIDIAN_SYNC_HEARTBEAT_FILE`, `SMART_ENV_GENERATION_POINTER` targeting the
index's `CURRENT`, and the matching `SMART_ENV_QUERY_FINGERPRINT` and query
encoder settings. Keep the producer index on a machine-local filesystem.
Shutdown cancels in-flight encoding. See the
[producer guide](docs/semantic-index-producer.md#publication-and-recovery)
for lease recovery after a forced stop.

### Windows Task Scheduler

Use an absolute path to `node.exe` in each action. Supply the absolute
package-script path and the same arguments as the systemd commands, quoting
each path value in the action's argument field. Run both tasks as the account
that owns the dedicated cache and has set up Obsidian Headless. For Sync, use
a repeating trigger every minute and **Do not start a new instance**. For the
producer, use an at-startup trigger, restart on failure, **Do not start a new
instance**, and disable the execution-time limit. Let an interactive foreground
producer stop with Ctrl+C. Use a restart interval of at least one minute to
allow the lease to expire after a forced stop.

See the [headless profile](docs/headless-server-profile.md#upstream-sync-evidence)
for upstream states and the [producer guide](docs/semantic-index-producer.md#service-mode)
for index freshness.

### Sync overwrite reconciler (experimental)

An Obsidian Sync upload carries no parent version. When two devices upload the
same note within seconds, the later upload can replace the earlier one without
a merge or a conflict copy. A governed write from this server can erase a
person's edit, and another device can erase a governed write. The reconciler
detects both cases after the fact. It never applies a repair.

- **Ledger.** Each verified governed publication records the replaced bytes
  (base) and the published bytes in `<governed journal>.sync-reconciler.sqlite`,
  outside the vault, in publication order. Before a governed write changes the
  note on disk, the governed journal records a publication intent with its
  publication rank; if that intent cannot be made durable, the publication is
  refused before the note changes. The rank decides the order, never the
  clock, and it is kept through a crash and a late import (entries recorded
  before ranks existed come first, without reordering ranked ones). An intent
  of a running owner (this process, or another one whose lease heartbeat
  changed within the last lease period, 30 s, measured with the reader's own
  clock) is a publication in flight: a check leaves it alone for 2 minutes,
  measured on a monotonic clock (a reader clock set back does not lengthen it).
  After that it is watched, but not judged while its owner lives and its bytes
  do not show it published: a slow legitimate write raises no alert. It is judged
  as unconfirmed once its owner has stopped, once its own publication returned
  without a confirmation (in that process), and in any case 30 minutes after it
  was first seen (the first sight is kept in the governed journal, so a reader
  that restarts does not start over): no intent stays silent for good. A confirmation that meets
  another process's lock is tried again (three attempts, each waiting the busy
  timeout); a plan its own process left `applying` is marked interrupted after a
  lease period, as after a crash. A writer whose clock runs ahead can hide a stopped publication for one lease
  period at most. Its confirmation moves with
  the governed receipt, in one transaction, so a confirmed publication is
  never left in flight. Each pending publication is imported on its own: a
  persistent error on one (counted in `pendingImportErrors`, its message kept
  in `lastPendingImportError` until that publication is imported) never blocks
  the next, and a publication already inscribed never extends its
  surveillance again. A proposal and its notification are recorded in one transaction; every
  notification stays visible by proposal. A check that saw an older head than
  one already recorded never replaces it. A surveillance ends only after a
  last check that completed (not failed, not truncated); while the history is
  unavailable, it goes on, and a loss is cited as soon as it can be. A check
  that keeps failing is tried again along the same intervals, at most every 30 minutes, so a loss is
  cited at most 30 minutes after the history returns, even when the wall clock
  went back (a due time further away than any interval is due at once). A check that succeeds
  elsewhere brings a failed one due at once, once per failure episode: a path
  that fails alone follows its own backoff (at most two attempts per hour once
  capped), and a local change of a failing note does not bypass it. A loss episode closes only after a complete check, per
  occurrence; an incomplete history gives no repair text. The intent is marked published when
  the publication is confirmed, and removed once the reconciler has inscribed
  it. An intent is removed without inscription only when the publication
  itself settled it unpublished (`failed` or `conflict`) before the exchange or
  the link put the server's bytes in place. A plan settled `failed` or
  `conflict` later (by the recovery after a crash, or after the exchange)
  proves nothing: its intent is watched as unconfirmed, then leaves the
  governed journal. After a crash at any point, the
  reconciler imports it from there. An intent never confirmed is imported too
  and stays in the governed journal until its publication is settled: its
  losses are reported as `check_unverified` with
  `reason: "publication_unconfirmed"`, never repaired, until the governed
  journal confirms it: the publication marked published (its own return), the
  publication acknowledgement, or a `committed` plan after the recovery's
  verified check of the published file's identity. Nothing else confirms a
  write. Equal bytes never do: the write's exact bytes (SHA-256) in a Sync
  version uploaded by a server device, or in the note on disk, can come from a
  tool of the server's device outside the governed journal (restoring them),
  and the history that could tell them apart may be purged or silent at the
  wrong moment. Those bytes only end "in flight": the write is judged at once
  and stays unconfirmed. When another write of the note left the same bytes, an
  earlier write found them (a revert puts them back), or Sync shows them before
  this write (from any device other than a server, or from a server more than
  30 s before the write's own time; the whole history is read for a write in
  flight), only a server upload of these bytes after the last upload of the
  write just before this one ends "in flight". The confirmation then replaces
  "unconfirmed", and a proven loss notifies. Until then, a loss of an
  unconfirmed write notifies like a proven loss, never grouped: the cost of
  this rule is extra `publication_unconfirmed` alerts for legitimate writes
  whose producer stopped before confirming (noise, never silence). A ledger
  written by an earlier build of this branch keeps as confirmed the writes it
  confirmed on equal bytes: the ledger never recorded how a write was
  confirmed, so they cannot be told apart (its dead table of young intents is
  removed when it is opened). Bodies up to 8 MiB are kept, above the 5 MiB Sync
  accepts for a note; a larger write keeps hashes only and every check of that
  note reports it as `check_unverified` with `reason: "ledger_body_missing"`.
  The governed journal keeps each publication until the reconciler has
  inscribed it: when that inscription fails, the reconciler imports it from the
  governed journal at its next pass, and the note is watched.
- **History.** After each write, the reconciler reads the note's Sync version
  history at increasing intervals (15 s, 45 s, 2 min, 5 min, 15 min, then
  every 30 min: a loss only Sync shows, the server's disk never receiving it,
  is cited at most 30 minutes later), and on a local change at most every 10 s, for
  `MCP_SYNC_RECONCILER_WATCH_HOURS` after the last server write (168 h, that is
  7 days, by default). A check reads at most the 400 newest versions and 16 MiB
  of text. Older versions are not judged, and the check says so (see
  **Unverified checks**).
- **Line endings.** A note entirely in CRLF and a leading byte order mark
  are normalised before comparison, so a note saved with CRLF on one device and
  LF on another is not a loss. The equivalence holds for the whole document,
  never line by line: in a note that mixes endings, a lone CR, a CRLF line
  turned LF or a U+FEFF removed inside the text is a change of a server line.
  A proposal keeps the head's bytes (its CRLF when the head is entirely CRLF).
- **Detection.** The reconciler rebuilds the document Sync should have
  produced, then compares it with the head. It replays each version onto the
  previous result by a three-way merge with that version's base, and counts
  lines per section.
  - A governed server write uses the exact bytes it replaced as its base.
  - Another version uses at least its own device's previous version. A version
    older than `MCP_SYNC_RECONCILER_WINDOW_SECONDS` (12 s) is assumed received.
    Inside that window, the closest version by content wins.
  - A pure merge by a Sync client brings nothing new and is skipped. A server
    version without a governed write is such a merge, and its removals are
    never replayed.
  - A second reading compares versions pairwise, as in the feasibility study.
    It catches a merge that dropped a line inside a chain the replay trusted.
    A device never overwrites its own earlier version.
  - A value is not lost when its own author replaced it later, starting from a
    version that still held it. A later edit made on a stale copy does not
    count as a replacement.
  - Repetition is counted only for lines that are repeatable by intent:
    present in the first version, or written twice by a governed write. Other
    lines count by presence, because Sync itself duplicates lines.
  - Lines kept in a conflict copy count as presented. A conflict copy whose
    edit removed a line still in the note is reported as
    `conflict_copy_pending`. A note deleted or moved less than the window after
    a server write is reported as `unknown`, unless the written lines exist in
    another note of the folder. Frontmatter Date Manager values are not
    content, but their presence still shows which version a device had.
- **Content written by the server.** The server also checks the note against
  the exact bytes of its own writes, not only against the Sync history.
  - A place is the gap between two neighbouring lines of the bytes the server
    wrote, ignoring blank lines and copies of the line itself. The neighbours
    are widened (more lines above and below, then the file edges, which are
    explicit anchors) until they identify a single gap: a repeated template
    ("## Tuesday / ### Morning" under every day) cannot match another day.
  - A place is followed from text to text by aligning the lines: the result
    of each server write, the bytes the next write started from (others'
    changes), and the head. When a neighbour changed, the run next to the other
    one is the place; when both changed, the unique neighbours found in the
    server's bytes locate it again. When the place is gone between two server
    writes, the line is counted anywhere in the next write's starting bytes, and
    a shortfall is a loss. A place that can no longer be located otherwise is
    reported as `check_unverified` with `reason: "place_not_found"`, never as
    present; only a governed write that removes the line ends it quietly.
  - The frontmatter is parsed as YAML and checked by full key path, value and
    type (the number `12` is not the string `"12"`), in any order and layout.
    Aliases count as what they decode to, a block value by its decoded value
    (`|` and `>` differ) and by its lines, an object of a list by its first
    field whose value is distinct across the list (`id: froid`; without one,
    the attachment is reported as not verifiable), and a quoted key is found
    for the repair. A construct
    the model does not cover (custom tag, complex or merge key) is reported as
    `check_unverified` with `reason: "yaml_unmodeled"` and its line: a plugin that sorts the keys, or rewrites
    `tags: [a, b]` as a block list, loses nothing, while a value moved under
    another key is lost (`workflow.qa` is not `workflow.prod`; a list written
    without indentation is read as such). A key whose value is a list, a map or
    a block counts too, and a block value counts line by line. A value the
    server wrote must stay in the next write's starting bytes and in the head
    (or a conflict copy). Only the real frontmatter delimiters and the managed
    date keys are excluded: a body line `---` or `updated: …` is content.
  - The expected number at a place is every occurrence the server's bytes hold
    there, not only the ones it inserted: a copy that was already there cannot
    stand in for a lost one. Between two server writes, the next write must
    start from as many occurrences as the previous one left, unless that write
    changes the count itself; the head must hold as many as the last write left.
    An occurrence restored later at its place cancels the loss.
  - When other occurrences shared the place, the lost one may be a person's:
    the finding carries `reason: "ambiguous_occurrence"`.
  - A Sync merge keeps a single copy of the same line inserted at the same
    place by two writers, and no version shows the other copy. This is
    reported with the same reason when the server copy merged a person's
    version before the next write, or when the server uploaded its result over
    a version it never received. When a person's version uploaded within the
    window after the server's (reception not proven) changed the neighbours of
    the server's line, and holds that line there (its previous version did not)
    but no more of it than the server's version, the finding carries `reason: "reception_not_proven"`. The bytes cannot tell
    this from a person adding a line next to the server's right after
    receiving it, so some of these are false alerts.
  - A value is superseded only when a governed write removed it (its own
    diff). Another value for the same key, even in the server's later bytes,
    proves nothing: it may be a person's.
  - Content written by the server that survives only in a conflict copy is
    reported too, with `reason: "kept_in_conflict_copy"`: it is not lost, but
    without this finding no alert would record it.
  - A disappearance is reported as `server_content_missing`, with
    `certainty: "intent_unknown"`: "a line added by the agent disappeared: was
    it intended?" The write's receipt moves to `content_missing` and links to
    the proposal.
  - This also fires when a person deleted the line on purpose: one extra alert
    costs a click, while a silent loss breaks the promise. Content written by
    people keeps the time-window rule and stays silent after a deliberate
    deletion.
- **Severity.** A finding is an `alert` unless the history proves a person
  received the line and then changed it: a version of that device held the
  line at its place, as the server left it, and that device's very next
  version, with nothing uploaded in between, holds fewer, and adds no line
  another device had uploaded before (otherwise it merged a version it
  received late, and the drop may be that merge's). It is then a `digest`
  entry, shown in the daily summary. A base inferred from content is never
  proof.
- **Ledger invariant.** Exact, from the server's journal alone, and never
  cancelled by the rules above. For each note, between the result of server
  write N and the base of write N+1, then from the last write to the final
  state, every occurrence of a token the server wrote that is gone must be
  covered by a finding. For a renamed note, the rename links are followed (up
  to 8), reading each destination's Sync head before its file. Tokens are exact: body lines with their repetitions,
  frontmatter values by full YAML path. Only a governed write's own removal
  stops counting an occurrence, and only once that write is confirmed: what an
  unconfirmed write would have removed is still counted. An unconfirmed write
  does not cut the timeline (its base is a past observation) and only owns what
  no other write already owns. An occurrence a
  governed write removed, then found again in a later server write's base (a
  tool put it back), is counted again for the write that added it. The
  deletion of a note whose server text reached Sync goes to the digest, even
  when the write that left that text is not confirmed. The final state is the Sync head; for a note
  renamed upstream, the note at the path Sync gives as related; for a note
  deleted upstream, nothing (the server's lines go to the digest with
  `reason: "ledger_invariant_deleted"`, an alert when the deletion came right
  after the write); with no Sync history, the server's copy. When the final
  state cannot be read (a renamed note not found, a head whose bytes are not
  valid UTF-8, no history and no copy), the note is reported as
  `check_unverified` (`renamed_target_unknown`, `head_bytes_unreadable`,
  `final_state_unknown`), never as checked. Writes still in their grace period
  are judged once Sync shows them. Coverage is counted by write and by
  occurrence: a finding of another write, or a `check_unverified` finding
  (such as `place_not_found`), never covers a loss. A loss no other finding
  covers is reported as `server_content_missing` with
  `reason: "ledger_invariant"`. Among identical occurrences,
  `max(0, occurrences the server wrote − occurrences left)` are certainly the
  server's: they are a proven loss, notified as such, and only a finding that
  is not uncertain covers them. Only the rest is `ledger_invariant_ambiguous`
  (still an alert, grouped notifications). The bound holds over several
  intervals: of the occurrences lost ambiguously, at most `final − still
  owned` can be another writer's copy, the rest become proven. An occurrence
  a person put back
  later, checked against the recorded shortfall, is a `digest` with
  `ledger_invariant_restored`. The heuristics may add context or lower the
  severity; they never remove these findings.
- **Raw floor.** After everything else, every raw line a governed write added
  counts by occurrence, whatever its role: YAML, YAML comment, code block,
  table, indentation line. An occurrence missing from the final state that no
  other finding cites is reported as `server_content_missing` with
  `reason: "raw_floor"` (an alert; `raw_floor_ambiguous`, `raw_floor_restored`,
  `raw_floor_deleted` as for the invariant). For a managed date of the real
  frontmatter, only its value is left out (a comment next to it counts); a
  blank line counts inside a code block. Nothing silences it: rewriting
  `tags: [a, b]` as a block list keeps every value but is reported, because the
  line the server wrote is gone. Its lines go into a conflict block of the
  proposal.
- **Notifications.** A notification is an alert recorded in the ledger and
  readable through the API (`notified` in `GET /sync-reconciler`; `/statusz`
  counts the open proposals). The reconciler sends no message itself: "notifies" never means
  that an alert was delivered or read; the alert notes below are its only
  delivery. Uncertain findings of a note (ambiguous occurrence,
  reception not proven, place not found, kept in a conflict copy, server copy
  different from the head, missing or unreadable) are grouped: at most one
  notification per note per 24 hours. A proven loss not notified yet always
  notifies, even when the note was notified earlier that day; so does a loss
  of a write whose publication is not confirmed (`publication_unconfirmed`):
  nothing proves it false. A digest-only
  proposal does not notify. A finding's reason, severity and certainty, and
  the proposed text, are part of its identity: when a loss kept in a conflict
  copy becomes a proven loss (the copy was deleted), the proposal is replaced
  and notifies. A check that finds the note whole closes the loss episode (a
  write whose publication is not confirmed never keeps it open): a
  later loss notifies again, even the same day. The episode is closed per
  loss: an occurrence restored then lost again notifies again while another
  loss stays open.
- **Alerts and alert notes.** Each finding that is not a digest is an alert.
  An alert that cites lines belongs to a **disappearance**: content of one
  note found lost together (the lines one alert cites, or the alerts of one
  governed write cite, in one check). A lost line order counts as a
  disappearance. A disappearance has one stable identifier (`sra-` and 24 hex
  digits) derived from the note's path and the lines it held when first
  recorded, never from the kind of alert, the Sync versions or what is still
  missing later: several kinds of alert citing its lines, or an overwrite whose
  Sync head moves, keep that identifier and give one note. Until its note is
  written, lines found lost together with its own join it, so one removal seen
  in stages stays one note. A line lost after the note is written is a new
  disappearance with its own note. An alert that cites no line (an unverified
  check, for example) has its own identifier, derived from the note's path,
  the kind and the governed operation. No spelling of the vault's path enters
  an identifier: a link, another drive-letter case or a moved vault give the
  same identifier. Renaming the watched note gives new alerts (the path is part
  of what defines them). The same alert seen again (a restart, a retry, a
  second pass) keeps its identifier and is never a second alert. Three words,
  three states:
  - **recorded**: the alert is in the ledger and readable at once through the
    MCP tool `obsidian_sync_alerts` (open alerts by default, closed ones with
    `state: "closed"` or `"all"`), with its identifier. Each list page holds up
    to 200 alerts in the order they were first recorded. Pass `nextCursor`
    unchanged as `cursor` with the same `state` until it is null. The walk
    returns each identifier at most once and includes every alert that
    matches the filter throughout. Each page uses the current state. An
    unread alert that closes is skipped by an open-only list, and an alert
    that starts matching after the cursor has passed it is visible on a new
    walk. Newly recorded alerts can join the remaining pages. The ledger
    assigns each alert's place when it is inserted, whichever server build
    inserts it, so a build still running during an upgrade never hides an
    alert from a walk. A cursor names the ledger that issued it: it resumes
    after a client or server restart on that ledger, and another ledger
    refuses it (`alerts_cursor_ledger_mismatch`). After upgrading from a
    previous cursor format, start a new walk without a cursor.

    The list previews up to 20 lines from each citation array. To read all
    citations, pass the note's `sync_alert_id` as `alertId`. Each page returns
    only that alert, open or closed, with up to 20 entries each in
    `missingLines` and `revivedLines`. Pass `nextCursor` with the same
    `alertId` until it is null. The list's `limit` and `state` do not affect
    a lookup. An unknown identifier returns an empty list;
  - **written in the note**: with `MCP_SYNC_RECONCILER_ALERT_FOLDER` set, an
    alert whose loss episode lasted `MCP_SYNC_RECONCILER_ALERT_STABLE_MINUTES`
    (30 by default, observed time: the server's downtime is not counted) is
    written as one note, `<folder>/<identifier>.md`, in French, through the
    governed path (exclusive creation keyed by the identifier, with its plan and
    receipt). Each alert belongs to an episode that holds its start, and
    every deadline counts from that start. A disappearance is its own episode:
    it starts when the disappearance is first recorded and keeps that start
    while it stays open, and when it reopens less than 30 observed minutes
    after it closed (lines of it alone lost again). An alert without cited
    lines, or the late part of an alert (below), joins the episode of an alert
    of the note that shares its operation or a cited line (lost or revived),
    open or closed less than 30 observed minutes ago, and keeps its start when
    it reopens within that time. After a closure of 30 observed minutes
    or more, or after a person deleted the alert note, a new episode waits its
    own delay. A real loss (below) is written at detection, without waiting.
    The note says which note, what disappeared, since when, and how to recover;
    Obsidian Sync carries it to every device. `note.state: "open"` (or
    `"closed"`), `note.operationId` and `note.receipt: "governed"` in the MCP
    tool are the receipt of that governed write: this is what "delivered" means
    here (`note.receipt: "existing"`: a note already there bore this
    identifier, an earlier attempt whose receipt was lost). Nothing tells
    whether a person read it;
  - **handled**: a disappearance closes only when all its content is back: no
    alert of the note cites its lines any more, and each of its lost lines is
    back in the server's copy (or a governed write of the server removed it
    itself). A partial return leaves it open, with the same note. An alert
    without cited lines closes when a later check no longer finds it. Its note is
    then patched (`sync_alert_state: closed`, `sync_alert_closed_at`) by a
    governed frontmatter patch that changes only these keys: a person's edits
    of the alert note are kept. Deleting the alert note also counts as handled:
    it is not written again, unless the loss comes back after closing (a new
    episode gets a new note). The alert stays listed with `state: "closed"`.
  An alert that closes before the delay (a Sync upload arriving late, a
  network outage of a few minutes) is never written in a note: it stays
  readable through MCP. A loss that stays is written at most
  `MCP_SYNC_RECONCILER_ALERT_STABLE_MINUTES` of observed time after its episode
  began, plus one pass, when the write succeeds. A real loss is written on the
  pass that records it, without the delay; nothing turns this off (the
  earlier `MCP_SYNC_RECONCILER_ALERT_LOSS_IMMEDIATE` setting is gone and
  ignored). A write that fails is shown in
  the MCP tool (`note.write: "retrying"`, then `"failing"` after three failures
  in a row, with `note.error`) and tried again after 30 s, doubling up to every
  30 minutes, for as long as the alert needs it. An attempt that ended without
  a commit (for example a conflict because a person edited the note meanwhile)
  never reuses its key: the next one plans again on the note as it is. A note
  keyed by the identifier is created once: a retry, a restart, or a crash
  between the governed commit and the ledger's update returns the same
  operation, and the exclusive creation by path never writes a second note.
  The folder must exist: governed creation never creates folders
  (`alert_folder_missing` until it does). It should hold alert notes only:
  the reconciler skips only its own alert notes (named by an identifier and
  bearing it in their frontmatter); any other note of that folder stays
  watched, and `/statusz` reports them as `alertNotes.otherEntries`.
  Failed history reads with no cited lines or operation share one incident
  note per vault and outage. The note lists the affected paths, is dated when
  the incident opens, is written after the same stability delay, and closes
  when history access returns. An incident that reopens less than 30 observed
  minutes after it closed keeps its identifier, its note and its deadline;
  after a longer closure, a new incident waits its own delay. Incomplete or
  oversized histories and disappearances have individual notes.
  With an alert folder configured, each line an alert cites is **late** or
  has **disappeared** (rule 1). A line is late only when the alert can come
  from a late upload (a never-published write, missing content of unknown
  intent, a server copy ahead of the Sync head, `reason:
  "server_copy_differs_from_sync_head"`, or an order that differs between the
  server copy and the Sync head, `reason: "local_copy_order_differs"`), the
  server copy still holds it in its place (as many occurrences as the
  server's last governed write left, in the same order), no Sync version of
  a complete check ever held it there, and no open disappearance holds it.
  Late lines share one Sync delay incident note per vault, under the
  identifier of the alert's late part; the MCP still lists each with its
  citations and `groupedIn` incident identifier. Every other cited line has
  disappeared: a lost line order, a loss made in Sync (even before the server
  receives it), a line the server copy lost. A line that turned out lost
  never goes back to the delay incident. A disappearance is a **real loss**
  (`realLoss: true`) when the bytes prove it: the server copy lost the line
  in its place (`localLoss: true`) or Sync lost it, a version held it there
  and the newest no longer does (`syncLoss: true`), and the alert can judge
  (not an unverified check, not an uncertain reading such as
  `ambiguous_occurrence` or `place_not_found`). A line both the server copy
  and the newest Sync version hold is never proven lost.
  Its note is written on the pass that records it. Other disappearances
  (an unreadable copy, an incomplete history, an uncertain reading) wait the
  stability delay from their own start. Between checks, every pass judges
  again the alerts of each note with a late line, or with a disappearance
  not yet proven and not yet noted, on its copy as it is now: a line the copy
  loses leaves the incident in the same pass, and a disappearance the copy
  now proves real is written in that pass, even while the history read is in
  backoff. When the history was not read in full, a line
  stays late only if it already was. The delay note is due once a member's
  episode has lasted 30 observed minutes. Like the history incident, the delay
  incident reopens within 30 observed minutes with its identifier and note.
  If a line is still late six observed hours after it was first found late
  (counted per line, never per episode), one more vault incident note says that Sync has been late for more than six
  hours (`reason: "sync_delay_exceeded"`, written at once, closed when no
  line has waited that long); no member leaves the delay incident, so the
  bound never writes a burst of notes.
  Without an alert folder there is no delay incident: every cited line
  belongs to a disappearance, and the reconciler drops the grouping when it
  starts, before the MCP tool can read it, so the first call after a restart
  lists no `groupedIn` member and no open delay incident.
  `/statusz` reports `openAlerts`,
  `alertNotesWritten` and `alertNotes`.
- **No digest without exact proof.** The exact finding is always kept. Without
  knowing who changed a line, the server cannot tell a wanted change from a
  loss: an upload time, two consecutive versions of one device or a "format"
  reading prove nothing (spaces, indentation, case and markers often carry
  meaning in Markdown). So every change of a server line notifies
  immediately: a value, a date, a negation, a task box, a link, a case,
  spaces, an indentation, a list marker, a rewrapped paragraph, a removed
  blank line. The only equivalences are document-wide line endings (CRLF/LF)
  and a byte order mark. When a close line stands at the same place, the
  proposal offers the choice between both versions and never puts the old
  line back beside the new one. An exact proof from the client save journal
  will later explain such a change (`retouchExplainedByClientJournal`); until
  then none is explained. A YAML list is ordered (by position), except
  `tags`, `aliases`, `cssclasses`; duplicated keys are not verifiable
  (`yaml_duplicate_keys`).
- **Unverified checks.** A check that cannot judge says so; it is never silent.
  When the history exceeds the version or byte budget, when the reader returns
  an incomplete history, or when a check fails, the reconciler opens an
  `unverified` proposal with a `check_unverified` finding (an alert) and its
  `reason`: `history_too_large`, `history_truncated`, `ledger_body_missing`,
  `renamed_target_unknown`, `head_bytes_unreadable`, `final_state_unknown`,
  `rename_chain_too_long`, `rename_chain_loop`, `related_bytes_unreadable`,
  `related_history_incomplete`, `head_body_missing`, `final_yaml_unparseable`,
  `publication_unconfirmed`, `yaml_unmodeled` or the error. When the final
  state cannot be checked, the proposal has no repair text. A check whose findings have no repair text still opens an
  `unverified` proposal.
- **Server copy.** When the server's own copy stays different from the Sync
  head, it is compared too and reported as `local_copy_diverged`, with the
  lines that differ (`reason: "server_copy_differs_from_sync_head"` when the
  replay explains nothing). The same lines in another order are reported with
  `local_copy_order_differs`; a missing copy with `local_copy_missing`; a copy
  whose bytes are not valid UTF-8 with `local_copy_unreadable` (its decoded
  text could match a line it does not hold). The server writes from that copy,
  so this matters.
  In `conflict` mode the `obsidian-headless` client can keep a local version of
  a file durably, on any device including the server, while Sync's remote state
  is consistent: replicas then never converge on that file.
- **Proposal.** The rebuilt document with the head's managed dates. A line
  that is not repeatable appears once. Pending conflict copies are merged in.
  When only server content is missing, the proposal is the head with the lost
  lines put back at their place. A frontmatter value goes back at its YAML
  path without removing anything present: a list item is added to the list
  (inline or block), a missing key is created under its parents, and a scalar
  replaces the head's value only when the head still holds the value the
  server's write replaced. Otherwise the value is presented in a conflict block
  and the proposal is a `conflict`. When the place is gone, the lines go at the
  end of the note and the proposal is a `conflict` (a person places them). A
  proposal whose frontmatter would not be valid YAML (a duplicated key) is not
  offered, even when the head is empty: the finding stays, as `unverified`,
  without a repair. A note whose final state cannot be read gets no repair text
  either. A proposal keeps the head's bytes: a head entirely in CRLF gets CRLF
  throughout; in a head that mixes endings, each restored line comes back with
  its own bytes. A later governed write that applies a
  proposal of this reconciler counts as that restoration.
  For a note deleted or moved right after a server write, the proposal is the
  content the server last wrote, as a `conflict`. A task a person changed
  while the server changed it too can appear twice in a proposal (both
  versions): read it before applying.
- **Cost.** Detection runs in a worker thread with a 60 s budget and a 512 MB
  heap, so a check never blocks the MCP event loop and a large note cannot
  exhaust the server's memory. Measured on a synthetic daily note: 0.4 s for
  2,000 lines and 30 versions, 2.0 s for 100 versions, about 6 to 8 s for
  5,000 lines.

  A note of about 900 KB with a long history used to exhaust the
  worker's memory; it is now checked on its newest 16 MiB and reported
  `history_too_large`.
- **Exposure.** `/statusz` reports `syncReconciler`, including
  `openUnverified`. A committed governed write reports
  `upstreamReconciliation.state`: `awaiting_upload`, `uploaded`,
  `overwritten`, `content_missing` or `never_published`, with its
  `proposalId`. A receipt read at commit time always says `awaiting_upload`;
  read it again with `status`. `GET /sync-reconciler?limit=50&offset=0` lists
  watched notes and open proposals, with `severity` (`alert`, `digest` or
  `unverified`), `notified` (the alert is recorded and readable here; not a
  delivery), the proposed text and `expectedBeforeSha256`.
  `POST /sync-reconciler/check` checks every watched note now. Both routes use
  `/statusz` authentication and return note content: grant them only to
  clients allowed to read the vault. Apply a proposal yourself through a
  governed plan bound to that hash.

The history API is internal to the proprietary `obsidian-headless` client. The
adapter (`scripts/obsidian-sync-history-adapter.mjs`) loads the installed client
only if its version and SHA-256 are qualified (0.0.14). It stops the client
before any file sync and refuses pushes. Any other client release reports
`historyClient.state: "refused"`, and no check runs. The reader needs its own
Sync device: run `ob sync-setup` for an empty directory outside the vault,
under a separate `HOME`. The client keeps one link per remote vault and `HOME`,
so sharing the server's `HOME` unlinks the server.

```bash
MCP_SYNC_RECONCILER=true
MCP_SYNC_RECONCILER_OB_CLI=/usr/local/lib/node_modules/obsidian-headless/cli.js
MCP_SYNC_RECONCILER_READER_PATH=/data/sync-history-reader
MCP_SYNC_RECONCILER_READER_HOME=/data/sync-history-home
MCP_SYNC_RECONCILER_SERVER_DEVICES=my-server-device
# Optional: one note per stable alert, in this existing vault folder.
MCP_SYNC_RECONCILER_ALERT_FOLDER=Agents/Sync alerts
MCP_SYNC_RECONCILER_ALERT_STABLE_MINUTES=30
```

Known behaviours to expect:

- **An alert can clear by itself.** Each check judges the current history. If
  a later check finds nothing (someone restored the line, or a conflict copy
  was merged), the open proposal is closed with `state: "cleared"` and stays
  listed. Read cleared proposals before concluding nothing happened.
- **Watching ends.** A note is watched for `MCP_SYNC_RECONCILER_WATCH_HOURS`
  after the last server write to it (7 days by default), or after that
  write's first upload Sync shows when it came later: a server that stayed
  off with its Sync client sends late, and the window then runs from that
  upload. It stays bounded: never beyond the upload (or the current time, if
  Sync dates it in the future) plus the setting. While Sync shows no upload of
  a write (nor of a later write of the note), the note stays watched, with the
  same capped checks, up to 30 days after that write; then the surveillance is
  abandoned and that is notified (`check_unverified` with
  `reason: "watch_abandoned_without_upload"`, citing the write's lines), at the
  first pass after the bound, whatever the timing of the last check. A
  surveillance ends only when both the wall clock and the observed time have
  reached its end. The observed time is the elapsed time the reconciler saw pass
  on both its monotonic and wall clocks, at most an hour per pass, kept across
  restarts (downtime is not counted), counted once when several server
  processes share the ledger (a pass adds at most the wall time since any of
  them last advanced it), and at least the window itself must have
  been observed. A clock jump either way therefore never ends a surveillance
  sooner: at worst it lasts longer. Sync stamps its versions with its own clock,
  on arrival: every time compared with a version (history read, upload proof,
  grace period, order of a write and a deletion) is taken on Sync's clock, as the
  wall clock corrected by the jumps the reconciler saw; when the readings
  disagree, the earliest wins (a learned correction never dates a write later
  than its wall time), so a doubtful clock reads more history and judges sooner,
  never later. When Sync shows nothing since the writes although the note
  changed, or when a write past its grace has no upload in what was read, the
  whole history is read and the writes are dated by Sync: moved back to the
  newest change when everything is older, and to their own upload when Sync
  shows it; the correction is kept. Proposals and notices are
  pruned only when both clocks call them old. A device that comes
  back online later and uploads a stale copy is not judged. Raise the setting
  if devices stay offline longer.
- **Deleted or renamed.** A note deleted upstream long after a server write is
  a deliberate act: the server's lines go to the digest
  (`ledger_invariant_deleted`), even when a note of the folder holds them.
- **Deleted or renamed right after a server write.** Sync may bring back a note
  deleted within seconds of a server write: the server's upload recreates it.
  A note renamed within seconds can leave the old path recreated as a
  duplicate. When the history shows the deletion followed by the server's
  upload, or another note of the folder holds a version of this one with the
  server's lines, the reconciler reports `deleted_note_restored` in the digest
  (`reason`: `deletion_undone` or `rename_left_duplicate`). When the person's
  device restored the note before its deletion reached Sync, no version shows
  the deletion and nothing is reported. Check the folder after deleting or
  renaming a note the agent just wrote.
- **Large notes.** A check reads at most 16 MiB of history (newest versions
  first) in a 512 MB worker. Beyond, older versions are not judged and the
  proposal is `unverified`.

Limits. For content written by people, the server sees only the Sync history
and its own copy:

- An edit lost on a person's device before any upload is in no version. For
  example, two people insert the same line at the same place within
  milliseconds, or a client in `conflict` mode replaces an unsent local edit
  with a downloaded version.
- The server cannot observe a person's device whose local copy diverges from
  the Sync head, while the head and the server copy are right.
- A person's device offline longer than the window may upload a stale merge
  that drops another person's line. The drop is taken as deliberate. If the
  dropped line was written by the server, it is reported.
- A device that deletes or retypes its own line. Inside the window, this is
  indistinguishable from Sync dropping it.
- A deliberate deletion of a person's line within the window after receiving
  it is reported as a loss (a false alert).

By design, a deliberate deletion of server content is always reported: as a
digest entry when the history proves the deletion, as an alert otherwise.

Values changed several times on one line can also yield false alerts, and the
proposal may place a restored line in another section than the original.

## Degraded Mode

If Obsidian REST is unavailable but the shared cache is warm, the backend can still serve read-only operations for:

- `obsidian_read_note`
- `obsidian_list_notes`

This is meant to keep the MCP useful when Obsidian is temporarily down, while still making the failure mode explicit.

In `headless-readonly`, `obsidian_read_note` can verify and serve an exact, case-sensitive Markdown path from disk during the initial cache build or a forced rebuild. Responses from disk include `readPath: "direct-filesystem"` and the `observedAt` timestamp for that note. Exclusions and link checks still apply. During periodic refresh, note reads wait for the cache, as do listings, searches, and case-insensitive lookups. Cache readiness describes the full inventory. Use `obsidian_runtime_maintenance` with `refresh_all` as a manual readiness gate on large vaults.

Direct reads report `provenance.partial: false` for the requested note even
while the inventory is refreshing. Their freshness starts at `observedAt`.
Cached reads continue to report the inventory checkpoint.

## Health and Maintenance

### HTTP health

```bash
curl http://127.0.0.1:3010/healthz
```

The public endpoint returns only minimal, path-free liveness. Use the
authenticated MCP runtime tools for:

- runtime mode
- runtime fingerprint: package version, git sha, Node.js version, `dist` paths, non-sensitive config hash
- degraded mode state
- cache stats
- semantic stats
- optional SQLite integrity result

### Runtime log files

Logs are JSON lines in `LOGS_DIR` (default `<release>/logs`). The `message` is always `Runtime <level> event.`: the text of a log call is never written, so the readable part of an event is its structured fields.

| File | Content |
| --- | --- |
| `combined.log` | every event at the active level; read this one first |
| `error.log`, `warn.log`, `info.log` | exactly one level each, created at the first event of that level |
| `debug.log` | only exists when `MCP_LOG_LEVEL=debug`, and holds only debug events |

No file is created empty. Rotated files are `name1.log`, `name2.log`, and so on.

| Variable | Default | Range | Meaning |
| --- | --- | --- | --- |
| `MCP_LOG_MAX_FILE_SIZE_MB` | `8` | 1–1024 | size at which a log file rotates |
| `MCP_LOG_MAX_FILES` | `10` | 1–200 | files kept per family (`combined`, `info`, ...) |
| `MCP_SQLITE_JOURNAL_SIZE_LIMIT_MB` | `64` | 0–4096 | size the shared cache WAL is truncated to after a complete checkpoint (`0` = SQLite default, no truncation) |
| `MCP_LOG_DEDUPE_WINDOW_MS` | `300000` | 0–3600000 | identical events of one request inside this window collapse into one line; `0` keeps every event |

Retention is a size budget, not an age: the defaults keep 80 MiB per family. The busiest day measured on a production runtime wrote 8.33 MB to `combined.log` (3.6 MB on a quiet day), so the defaults keep at least 8 days of context after allowing 25% for the fields described below, and about two weeks on an average day. Each family is capped separately; the worst case is the cap multiplied by the number of families that exist (`combined` and `info` carry most of the volume).

Fields that make an event readable, all closed vocabularies or bounded identifiers, never content:

| Field | Meaning |
| --- | --- |
| `toolName` | registered MCP tool being served; filled from the call in progress when the logging site did not set it |
| `operation`, `module` | developer-defined identifiers such as `ObsidianAPI_checkStatus`; anything that is not an identifier stays fingerprinted |
| `routeClass`, `method`, `status` | Local REST API route family (`status`, `vault`, `search`, `commands`, `active`, `open`, `extension`, `other`), HTTP method and status of the upstream call |
| `errorCode` | public error code (`SERVICE_UNAVAILABLE`, `NOT_FOUND`, ...) |
| `errorClass` | where the failure happened: `upstream_unreachable`, `upstream_timeout`, `upstream_reset`, `upstream_tls`, `upstream_http_4xx`, `upstream_http_5xx`, `request_setup`, `disk_full`, `filesystem_permission`, `filesystem_missing`, `resource_exhausted`, `database_busy`, `database_error`; read from the failure's system code or HTTP status, never from its message |
| `event` | closed label for operator events: `live_api_probe_unavailable`, `live_api_probe_recovered`, `log_events_suppressed` |
| `timestamp`, `requestTimestamp` | `timestamp` is when the line was written; `requestTimestamp` is the older creation time of the request context, when different |
| `suppressedRepeats`, `repeatWindowMs` | on a `log_events_suppressed` line: how many identical events were collapsed during the window |

A value outside these vocabularies is not dropped silently: it is replaced by `<field>Fingerprint`, a per-process HMAC that can be compared inside one process run but not read or reversed. Paths, note names, bodies, headers, tokens, exception messages and arbitrary context fields never appear.

Reading a failure: find the `requestId` returned in the error, then read its lines in `combined.log`. A refused connection to Local REST API looks like this (synthetic example):

```json
{"level":"error","message":"Runtime error event.","operation":"ObsidianAPI_checkStatus","toolName":"obsidian_read_note","routeClass":"status","method":"GET","errorClass":"upstream_unreachable","requestId":"<uuid>","timestamp":"<emission time>"}
```

Repeated events: a long-lived loop that reuses one request context (a probe, a retry) used to write the same event for as long as it ran. Identical events of the same request inside `MCP_LOG_DEDUPE_WINDOW_MS` are now written once, and a later `log_events_suppressed` line carries the count. Events of different requests never collapse, so a request ID in an error always resolves to its own line.

### Backend supervision

Nothing watches the backend after it starts, and a backend spawned by a client or a tunnel stops with it. [`scripts/supervise-backend.ps1`](scripts/supervise-backend.ps1) keeps the shared HTTP backend running on its own; see [Backend supervision](docs/backend-supervision.md).

### MCP runtime tools

- `obsidian_runtime_status`
- `obsidian_runtime_maintenance`

`obsidian_runtime_status` is also the canonical read-only capability doctor.
Its versioned `capabilityManifest` separates tool discoverability, backend
availability and authorization, then returns one stable reason code and safe
next action. It never repairs a runtime or grants a capability. See
[Runtime Capability Doctor](docs/capability-doctor.md).

Supported maintenance actions:

- `integrity_check`
- `run_maintenance` (checkpoint, `VACUUM`, `ANALYZE`; heavy)
- `checkpoint_wal` (non-destructive WAL checkpoint, no `VACUUM`; returns WAL size before/after and free pages)
- `refresh_vault_cache`
- `refresh_semantic_cache`
- `refresh_tasks_cache`
- `refresh_all`

### Closing uncertain operations

1. Install the Bridge and MCP of the same release, restart Obsidian, then the
   backend.
2. In Obsidian, Atomic Write Bridge settings, enable **Require a fence token for
   every write** (refuses writes from older MCP clients) and keep it on for at
   least 10 minutes.
3. Dry run: `node scripts/close-pending-operations.mjs --launcher <launch.mjs>`;
   read the JSON report (`would_close`, refusals and reasons).
4. After owner approval: same command with `--apply`. Refusals are never
   retried automatically; `closure_effect_settling` and other retryable reasons
   can be rerun later.
5. A `date_preparation_unverified` note is released with
   `obsidian_operation_close` and `datePreparationPaths`; offline fallback:
   `scripts/release-date-preparation-lock.mjs` with Obsidian and the backend
   stopped. See [Administrative closure](docs/administrative-closure.md).
6. `date_preparation_unverified` names its failed check in `preparationCheck`
   (closed list, no path or value), also logged as a warning. Notes locked
   before Bridge 0.9.2 when FDM wrote their real, earlier creation date stay
   locked after the update: follow
   [Notes locked by a date preparation](docs/administrative-closure.md#notes-locked-by-a-date-preparation).

### Orphan operation journals

Every runtime profile (`sha256({mode, baseUrl, vault})`) has its own durable journal files in the state directory. `npm run maintenance:foreign-journals` lists those of other profiles without opening, changing or deleting anything and flags the ones with no non-terminal operation as move candidates; see [audit follow-ups](docs/audit-followups-20261027.md#2-orphan-durable-journals). Tests that start the real runtime import `scripts/test-support/isolated-state.mjs` so they leave none behind.

### Automated local verification

The local smoke script checks the runtime exactly as Codex uses it:

```bash
npm run smoke:runtime
```

It verifies:

- minimal path-free `/healthz` liveness
- tool discovery through MCP HTTP
- tool discovery through `stdio-proxy`

`npm run smoke:headless-status`, included in `npm run test:runtime`, verifies
authenticated runtime status, process freshness, and shared-cache readiness.

To verify code before a PR or merge:

```bash
npm run test:runtime
npm run verify:code
```

`npm run test:runtime` runs:

- `npm run build`
- headless readonly smoke
- hybrid without API smoke
- hybrid with mocked API smoke
- headless guarded smoke
- headless filesystem smoke
- HTTP health/status smoke

`npm run verify:code` runs:

- `npm audit`
- `npm run build`

For supply-chain checks, also run:

```bash
npm audit signatures
```

Current expected result for the locked dependency tree: 0 known npm
vulnerabilities, verified npm registry signatures, and a successful TypeScript
build. Direct loopback HTTP is supported with limits. Any LAN or remote profile
remains pilot-only behind a reviewed TLS reverse proxy, real JWT/OAuth identity,
explicit origins, process supervision and network controls. Direct public
exposure of the Node process is unsupported; binding `0.0.0.0` is not a
deployment boundary.

Then restart the backend if the build changed `dist`, and run:

```bash
npm run smoke:runtime
```

The smoke intentionally fails when the backend process is older than the current `dist` files.

## Minimal Codex Setup

Codex should point to:

```toml
[mcp_servers.optimike-obsidian-mcp-stdio]
command = "node"
args = ["/path/to/optimike-obsidian-mcp/dist/stdio-proxy.js"]

[mcp_servers.optimike-obsidian-mcp-stdio.env]
# Optional: absolute path to a machine-local external-roots JSON file
MCP_EXTERNAL_ROOTS_FILE = "/home/you/.config/optimike/external-roots.json"
```

Important environment variables:

- `MCP_HTTP_HOST`
- `MCP_HTTP_PORT`
- `MCP_PROXY_START_TIMEOUT_MS`
- `OBSIDIAN_VAULT`
- `SMART_ENV_DIR`
- `SMART_ENV_GENERATION_POINTER` and `SMART_ENV_QUERY_FINGERPRINT` for an optional [external semantic index](docs/semantic-vector-cache-encoding.md#external-smart-env-v3-generations), configured on the backend
- `OBSIDIAN_BASE_URL`
- `OBSIDIAN_API_KEY`
- `MCP_EXTERNAL_ROOTS_FILE`
- `MCP_VAULT_INSTRUCTIONS`: this client's mode for the vault `AGENTS.md` files. `advise` (default) or `off` for an agent started at the vault root, which reads the root file itself; `enforce` for an agent that sees the vault only through MCP. The proxy sends it per request and never passes it to the backend it starts. See [vault agent instructions](docs/vault-instructions.md).

Recommended startup behavior:

```toml
OBSIDIAN_STARTUP_BLOCKING = "false"
```

That keeps Codex startup responsive while the backend health check completes in the background.

## External document roots runbook

External roots are an optional, default-deny, read-only boundary for files that
legitimately remain outside the vault. They are not an external index, a sync
engine, or a backup system.

1. Copy `docs/external-roots.example.json` to a machine-local path outside the
   repository.
2. Configure logical root IDs, capabilities, include/exclude policies, and
   limits. Never commit the real file.
3. Set its absolute path in `MCP_EXTERNAL_ROOTS_FILE` on the
   `dist/stdio-proxy.js` process.
4. Restart the MCP process. Configuration is not hot-reloaded.
5. Verify `external_runtime_status`, `external_roots_list`, a bounded listing,
   one UTF-8 read, and—only when needed—one explicit handoff.

For the complete schema, Windows and Unix examples, client compatibility,
security lifecycle, rollback, smoke-test levels, and troubleshooting, see
[External document roots — setup and operations](docs/external-roots-setup.md).

To disable the feature, remove `MCP_EXTERNAL_ROOTS_FILE`, restart, and confirm
that `external_runtime_status` reports `enabled: false`. This does not mutate
source documents.

## Troubleshooting

### Semantic search fails

Check:

- `SMART_ENV_DIR` or the [external generation pointer and fingerprint](docs/semantic-vector-cache-encoding.md#external-smart-env-v3-generations)
- query embedding provider availability
- runtime status via `obsidian_runtime_status`

### Tasks results look stale

Run:

- `obsidian_runtime_maintenance` with `refresh_tasks_cache`

### Notes can be read but live updates fail

Likely state:

- degraded read mode is active
- Obsidian REST is down or unreachable

Check:

- `OBSIDIAN_BASE_URL`
- Local REST API plugin
- `obsidian_runtime_status`

### An agent says Operon is not loaded

First inspect the stdio tool profile. An omitted profile defaults to `standard`,
which intentionally exposes no `operon_*` tools. That absence does not prove
that the Obsidian plugin is disabled. Use `--tool-profile tasks` or
`MCP_TOOL_PROFILE=tasks` for a task-focused client, reconnect the MCP client,
then call `operon_status` and `operon_get_configuration`. Starting Obsidian
after Codex is supported: tools selected by `tasks` remain visible and report a
structured unavailable/stale state until the live Bridge can be refreshed.

### One HTTP 503 closes unrelated stdio calls

This was a proxy defect fixed after 3.0.0. Verify the candidate with:

```bash
npm run test:stdio-proxy-reliability
```

The deterministic fixture requires the `503` calls to fail independently,
keeps admitted sibling reads alive, serializes session reconnection, drains the
retired generation, replays a proven read-only network loss once, and never
replays a mutation with an ambiguous network outcome.

The live gate is stricter. Build and start the dedicated backend first, then
run the client directly without rebuilding the active `dist`:

```bash
OBSIDIAN_STDIO_BACKPRESSURE_CANARY_PATH="path/to/disposable-or-non-sensitive-note.md" \
MCP_HTTP_PORT=39117 \
node scripts/smoke-stdio-backpressure-live.mjs
```

Point it at a dedicated temporary `readonly` backend with unique journals and
low admission limits. It must observe an exact admission rejection, zero
`Connection closed` siblings and a successful following read. A generic `503`
or rate-limit `429` fails the gate; the latter can persist for 15 minutes on a
shared development identity.
The canary requires that backend to exist and never auto-spawns a detached
replacement. Stop the tracked process, verify the port is free and delete its
private temporary state after the run.

### Memory usage climbs too high

Check:

- whether clients point to `dist/stdio-proxy.js` instead of `dist/index.js`
- hot cache limit via `OBSIDIAN_CONTENT_HOT_CACHE_LIMIT`
- whether another old MCP backend is still running

## Recommended Mental Model

Think of the server as:

- one MCP surface
- one reusable backend
- one shared persisted local state
- optional live semantic provider

That is the final intended shape of the product.

## More Documentation

- Documentation hub: [docs/README.md](docs/README.md)
- Product overview and install: [README.md](README.md)
- Security and deployment boundary: [SECURITY.md](SECURITY.md)
- Mode-by-mode capability matrix: [docs/runtime-capability-matrix.md](docs/runtime-capability-matrix.md)
- Dedicated headless server profile: [docs/headless-server-profile.md](docs/headless-server-profile.md)
- Release notes: [docs/releases/](docs/releases/)
- Agent routing guide: [docs/mcp-routing-guide.md](docs/mcp-routing-guide.md)
- External roots and handoff: [docs/external-roots-setup.md](docs/external-roots-setup.md)
- French operations guide: [OPERATIONS.fr.md](OPERATIONS.fr.md)


### Pin and batch update (Developer API V1)

- `operon_set_pinned`: `operonId`, `expectedRevision`, boolean `pinned`, `idempotencyKey`, `dryRun` (default `true`). The Bridge negotiates an exact first-use session with `tasks.read`, `tasks.pinned.preview` and `tasks.pinned.apply`; pins are never requested in the base session. `capability_pending_approval` means approve the Bridge pin capabilities in Operon settings, then retry the same request/key. Core reads and existing writes remain usable. Pins live in plugin data; native sealed postflight verifies the pinned package, and a live `tasks.get` read-back must confirm the requested `pinned` state. Read pins through `operon_query_saved_filter`.
- `operon_update_tasks`: `items` (2–64 unique exact ids), each with `operonId`, `expectedRevision` and `patch`. Managed patches follow `operon_update_task` rules; unmanaged properties, `dateScheduled`, relationships and recurrence fields are excluded. One `update-batch` plan uses existing `tasks.update.*` capabilities. Every revision is checked before preview and again before apply; one stale revision refuses the whole plan. A successful receipt includes `afterTasks` for every target. Native partial/uncertain outcomes require recovery of the same plan.

Use different idempotency keys for dry-run and apply; a dry-run key reused for apply returns `idempotency_key_reused`. Both tools are in the tasks and operational profiles, gated by write policy and vault instructions for all exact target ids. No Markdown fallback or new base grant is used.
