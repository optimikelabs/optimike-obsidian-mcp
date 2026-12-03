# Headless Server Profile

French version: [headless-server-profile.fr.md](headless-server-profile.fr.md)

Related docs: [README](../README.md), [Operations](../OPERATIONS.md), [Runtime Capability Matrix](runtime-capability-matrix.md), [MCP Routing Guide](mcp-routing-guide.md), [Linux Headless Multi-client Pilot](headless-multiclient-pilot.md)

This profile is for a dedicated server or copied Sync vault. It keeps the stable release posture: read-only first, guarded writes only after the read-only profile is proven.

## Optional filesystem Bases selection

Set `OBSIDIAN_HEADLESS_BASES_SELECTION=true` with `OBSIDIAN_RUNTIME_MODE=headless-readonly`
and a configured vault with the shared cache enabled to use strict disk
selection for `bases_query`. It reads the Base and inventory directly from
the vault. The row set follows the native `base:query` handler used by the live
Bases Bridge. Only Markdown files, including uppercase `.MD`, can be rows.
The Bases interface can also display attachments.
Give the exact vault-relative `.base` path and optionally an exact view name.
An omitted name selects the first view. List and schema reads keep their
existing behavior.

The disk selector supports table views, path and extension comparisons,
`file.inFolder()`, literal `file.path.startsWith("…")` and
`file.hasProperty("…")`, and simple saved property equality and inequality.
Property presence uses the exact key, including when its value is empty or null
and the frontmatter is supported. Filter groups support `and`, `or` and
single-operand `not`. Unary `!` can negate a supported file call directly,
or a supported expression in parentheses. Request filters can use the Bridge's
JSON property tables on supported file values and a restricted subset of YAML
frontmatter. Dates and links in saved comparisons require Desktop.

A stored view limit accepts a nonnegative safe integer. Zero leaves the view
unlimited. A positive limit keeps the first rows in the proven native view
order, before request filtering, sorting and pagination. A request's numeric
sort then takes precedence. Ties use the native order when it can be established. The selector checks natural path order and then the saved
view sort, or the default filename sort. Supported saved sorts use filenames,
paths or numeric properties with missing values last. The local selector
requires an unambiguous ASCII path order that agrees across the checked Desktop
collations shipped with Obsidian 1.15.1 when it relies on this ordering.
Without an explicit request page size, the service uses the stored limit,
clamped to 1–500, or 20 when the view has no limit.
If Node.js ICU lacks any of those locales, the selector returns
`base_order_locale_unavailable`. Pagination follows sorting.

Desktop parses all views, so a malformed view still causes a refusal.
Selection checks apply to the requested view. With formula evaluation disabled,
table, card and list presentation options and unused formula columns are
supported. Active formula sorts, grouped row selection, unsupported limit
values and ambiguous identities require Desktop.

The selector checks Obsidian's Excluded files setting in
`.obsidian/app.json` before and after the query. It applies path prefixes and
simple slash-delimited expressions. Unreadable settings (including an `app.json`
with a UTF-8 BOM), unsupported
expressions and detected alternate config directories require Desktop.
MCP path exclusions cause a refusal if a candidate can still be selected.
A regular file whose basename contains a colon can be set aside only if a
required, positive `file.inFolder()` or literal `file.path.startsWith()` on the
Base or active view proves its parent directory is disjoint from the selection.
A prefix must establish at least one complete folder component.
A change detected during the read is transient. Retry the query after the
vault settles.

Successful responses report `source: filesystem-selection`,
`freshness: local-disk`, `upstreamSync: unknown`, `warnings` and a
`baseSnapshot` bound to the local vault. This is a checked local
disk observation and upstream Sync freshness remains unknown. The setting is
off by default and has no effect in the other runtime modes.

### Experimental targeted configuration compiler

`OBSIDIAN_HEADLESS_BASES_TARGET=true` opts into compilation in
`headless-readonly` and takes precedence over strict Bases selection. It is
off by default. This stage never serves rows. An admitted configuration
returns `target_execution_unavailable` until public evaluation is enabled.

The compiler maps dependencies in global and selected view filters, stored
columns, sorts, grouping, configured properties and all emitted formulas.
It requires `evaluate:true` and refuses additional request filters and sorts.
Refusals identify the rejected construction using a structural position and,
where applicable, an expression offset. They omit the expression and view name.
An unconditional `file.ctime` or `file.mtime` dependency returns
`file_date_provenance` at compilation. Inside an `if` result branch, the
evaluator refuses only if that branch reads the file date. A row refusal
invalidates the entire view. A stored sort key absent from the view's
order is recorded as inactive.


The targeted evaluator is available internally for row filters and computed
formulas. Public requests still receive a refusal at this stage. Ordering,
pagination, result projection and snapshot confirmation are required before
public execution. The evaluator uses the Bridge's `base:query` contract.
The older BasesView API is outside its scope. A dedicated native control
confirmed that a hidden `file.mtime` sort is ignored across both Bridge pages.
Visible timestamp dependencies and timestamp dependencies of formulas remain
blocked. `columnSize` keys are mapped as display-only.

Formula dates accept validated ISO calendar days. Note properties also
admit ISO local date-times with explicit Paris or Los Angeles timezone
context when the local time maps to exactly one instant. Offset-bearing values remain
unqualified. Clock-dependent strings
such as `now` and `today` are refused. Link equality uses a proven target
from the same complete Markdown inventory. Missing targets, aliases as
targets, ambiguous suffixes and unproven formula link contexts are refused.
An alias used only as a display label does not change target identity.
Text `contains` ignores case for qualified characters, while list membership
is case sensitive. String comparisons keep text ordering. An empty value
stays empty during evaluation and renders as `null` at the Bridge boundary.


## Optional filesystem links

Set `OBSIDIAN_HEADLESS_LINK_INDEX=true` in `headless-readonly` with the
shared filesystem cache enabled to expose `obsidian_note_links`. The cache
stores the link index in its local SQLite database. A worker builds it after
the first filesystem cache refresh. The rest of the server can answer while
it builds. Later refreshes parse only new or changed notes and remove deleted
sources. Restarting with the same cache reuses the saved index. The setting is
off by default and has no effect on the Desktop tool or write admission.

The tool returns `link_index_building` while it builds the index for the
current schema. If the build fails, `link_index_refresh_failed` asks the
operator to refresh the filesystem cache. `link_snapshot_corrupt` calls for a
fresh cache database.
Servers of different versions can share one cache. A server never drops an
index written under a newer schema version: it leaves that index untouched,
logs a warning and answers `link_index_version_newer` (not retryable) until it
is updated or restarted on the current version. The newer server rebuilds once
when it finds an older index. After that, `indexFreshness` reports `current` or `lagging` with `lagNotes`.
Freshness is relative to the cache, whose own refresh state is reported
separately. Disk freshness and anchor validation remain unknown.
`incompleteSources` lists up to 100 paths and their reasons. The total is in
`incompleteSourcesTotal`. If a note exhausts the parser's memory, the index
records it as `parse_failed` and continues indexing the other notes. Editing
the note allows the next refresh to try it again. Treat sources marked
incomplete as unsuitable for link repair.

`backlinksComplete` is proven for the queried note, never estimated. It is
`true` when no incomplete source can hold a link to the note: the ASCII letters
and digits of its file name, and of its aliases, are absent from each incomplete
source, also after reversing percent encoding, character references and YAML
escapes. A longer name that contains them stays unproven. It is `false` when
the proof is impossible: the index is degraded, a name has no ASCII letter or
digit, an incomplete source exceeds 4 MiB or its cached text is not the whole
file, or more than 128 sources are incomplete.

The index reports `degraded` while a scan is incomplete or the configured vault
mount cannot be verified. Cached links remain visible as historical evidence.
The cache waits for a verified scan before pruning absent notes. If the vault
has intentionally moved to a different directory identity, use a fresh cache
database for that vault.

An ordinary Markdown note in the source directory outranks other basenames.
Attachments resolve by filename across the vault, preferring the source
directory and then the root and shortest matching path. The attachment
inventory refreshes with the full cache scan. It ignores symbolic links,
dot directories and configured cache exclusions. A dotted name alone does
not identify an attachment. Ambiguous links, incomplete attachment lookups and
broken links have separate statuses.

The query inventory supports 50,000 notes and 8 MiB of paths. Beyond those
limits, narrow the cache scope after `link_snapshot_capacity`. There is no
vault-wide reference count limit. Each note is bounded to 2 MiB of UTF-8 and
8,192 references. The attachment inventory scans at most 32,768 entries and
keeps up to 2 MiB of paths. There are at most 256 attachment lookups per query.
The query worker has an eight-second deadline and a timeout is non-retryable
at the same scope. Identical concurrent queries share a result and at most
eight distinct queries can be active or queued. Each worker limits the V8 old
generation to 96 MiB. Keep the shared cache private since the index also stores
vault-relative paths and extracted link text.

## Contract

- Use a dedicated or copied vault, not the live desktop vault.
- Keep Obsidian Headless Sync in `pull-only` for the first server validation.
- Keep Optimike MCP in `headless-readonly` until list/read/search/tasks/Bases/status are green.
- Keep MCP cache outside the synchronized vault.
- Use vault exclusions for operational noise, but do not rely on them to stop Obsidian Sync downloads.
- Do not claim Desktop parity. Move/delete, frontmatter or inline tags, batch frontmatter, minimal Bases writes, format validation, and minimal Canvas helpers exist as bounded filesystem/local features, not as Obsidian Desktop behavior.

## Optional direct note reads

Set `OBSIDIAN_HEADLESS_DIRECT_READS=true` in `headless-readonly` to have
`obsidian_read_note` and `obsidian_list_notes` read Markdown and directories
from the local filesystem. They work before the shared cache is ready. This
setting leaves search, Tasks and Bases on their existing backends.

Lookups normalize Unicode NFC, NBSP and narrow NBSP. Note reads try the full
case-sensitive path first, then accept a unique case-insensitive match. Multiple
matches return a conflict asking for the exact path. The shared cache silently
uses the first matching entry in its index. Directory lists include empty
folders and omit symbolic links, hidden entries and exclusions.
`omittedAmbiguousEntries` counts entries omitted for normalization collisions
across the directories visited, before response filters and pagination.

Direct reads, listings and runtime status report `headlessRead.source` as
`filesystem-direct` and `freshness` as `local-disk`. The local disk can be
behind Sync. The optional Sync receipt described below supplies the last observed
pull. With no valid evidence, `upstreamSync` is `unknown`.

Direct reads accept UTF-8 Markdown without NUL bytes, preserve the UTF-8 BOM
and line endings, and refuse notes over 16 MiB or with multiple hard links.
A hard-linked file may still appear in a directory listing. If a change is
detected during the read, the reader retries once and returns a conflict if
the change persists. A writer that pauses on a partial file can leave an
apparently stable snapshot. Recursive listings also retry each changed directory
once. A second detected change fails the entire listing with a conflict.
Directories are observed separately during traversal.

This setting is off by default and is ignored by live, hybrid and writable
headless modes.

## Optional read provenance

Set `OBSIDIAN_HEADLESS_READ_PROVENANCE=true` in a headless mode to add
`provenance` to `obsidian_read_note`, `obsidian_list_notes` and
`obsidian_global_search`, including compact responses, cache availability errors
and path normalization collisions. Live and hybrid ignore this setting.

- `source: "filesystem"` describes a local disk observation. Exact note reads
  verify the file identity and version during reading. With this setting, the
  cache route reads the file on disk without waiting for the inventory scan.
  The bounded reader rejects multiple hard links, files larger than 16 MiB,
  Markdown with invalid UTF-8 or NUL bytes, and ambiguous paths. A missing note
  still returns `SERVICE_UNAVAILABLE` on the cache route and `NOT_FOUND` with
  direct reads. Successful reads report `observedAt` and `mtime` in epoch
  milliseconds and keep the top-level `sha256` of the returned UTF-8 Markdown.
  Direct directory listings
  report a local traversal and flag omitted ambiguous entries.
- `source: "shared-cache"` describes the inventory or content served from the
  cache. `lastRefreshAt` is the last successful scan known before the read.
  `lastSuccessfulRefreshStartedAt` is its start or `null` for older stores.
  `refreshSource` is `filesystem` or `rest` when known. `refreshOrigin`
  distinguishes `startup-snapshot` from `process-refresh`. `partial: true`
  means the current read lacks a stable checkpoint, for example if a scan
  overlapped the request, another connection changed the shared note inventory,
  or the scan predates a known Sync pull. Writes only to derived caches, such as
  Tasks, leave the inventory proof intact. A successful local scan restores
  that proof after an inventory change. `refreshing: true` reports observed
  refresh activity. Even a complete scan describes a past observation of the
  local cache.
- When a Sync receipt is configured, the response ages the receipt sampled
  **before** the read. `syncRunning: true` marks an observed running pull.
  A recent pull is upstream evidence independent of the cache checkpoint.

### Operon reads from the local vault

Set `OBSIDIAN_HEADLESS_OPERON_READS=true` in a `headless-*` mode with the
shared cache enabled and `OBSIDIAN_CACHE_SOURCE=filesystem`. The `tasks`,
`full` and `operational` profiles can read Operon status, configuration,
tasks, validation, supported saved filters and stored or derived relationships.
Responses identify the filesystem source and report cache freshness and
incompleteness. The synchronized copy may lag behind Desktop. Operon settings
and mappings come from the copy's plugin data. Missing settings are reported
as degraded coverage, and queries that require those settings are refused.

Local saved-filter evaluation targets Operon 4.6.0. Saved filters reject unsupported fields, operators, sorts and
runtime-only expressions. Project-tree conditions can match tasks and their
descendants across a complete vault inventory. A project-tree condition with
an explicit path scope requires the Desktop Bridge. Ties use NFC path, source line and ID, so results
can differ from Desktop's order within a tied group. The API returns flat task
pages. Group and subgroup settings apply in the Operon UI. Stored appointments
use local wall time. Relative saved filters require an explicit `OPERON_TIMEZONE`.
The response identifies the fallback zone used for other reads. A malformed
appointment stays visible as stored and filters depending on it are refused.
Queries that depend on task-file dates derived from the synchronized copy are
refused. Duplicate task IDs require the Desktop Bridge for task listings and
saved filters. Text search can be refused if its scope includes a file task
with a filesystem-derived date. Path and source filters narrow that scope.
An ambiguous inline link with an angle-bracket destination is refused when it can affect the requested tasks
(`operon_filesystem_task_link_unsupported`). Task IDs, paths and source filters can
exclude affected tasks. A saved filter can use a path scope that excludes them.
Cached reads report `stale: true` and `freshness: "uncertain"` because they may miss
disk changes since `snapshotAt`. Set `forceRefresh: true` to rescan, including on saved filters.
Native ranking, inferred relationships, active timers and Operon writes
require the live Bridge. The opt-in is ignored by live and hybrid runtimes.

## Environment

An adaptable example is provided in `.env.server.example`.

```bash
OBSIDIAN_RUNTIME_MODE=headless-readonly
OBSIDIAN_VAULT=/path/to/dedicated-or-copied-vault
OBSIDIAN_CACHE_SOURCE=filesystem
OBSIDIAN_SHARED_CACHE_DB_PATH=/path/outside/vault/shared-cache.sqlite
OBSIDIAN_ENABLE_CACHE=true
MCP_WRITE_MODE=readonly
OBSIDIAN_VAULT_EXCLUDE_PATTERNS="tmp/**,**/tmp/**,**/screenshots/**,**/*screenshots*/**"
SEMANTIC_SEARCH_PREWARM=false
```

### Optional Sync evidence

Configure `OBSIDIAN_SYNC_HEARTBEAT_FILE` with the absolute path to a local
producer's JSON receipt outside the vault. In a headless mode,
`obsidian_runtime_status.headlessRead` then reports evidence from the last pull.
Version 2 and 3 receipts must be bound to the configured vault. The observation
uses the pull start for the age bound (180 seconds for `current`) and treats a
heartbeat older than 600 seconds as `stalled`. A pull in progress preserves the
last successful pull. An unreadable, invalid or slow receipt reports `unknown`.

Leaving the variable unset omits the observation. Live and hybrid modes ignore
it. This setting only adds diagnostic fields to runtime status. Existing write
policy, tool availability and HTTP readiness keep their current contracts.

### Sync write admission threshold

`OBSIDIAN_SYNC_WRITE_MAX_AGE_SECONDS` is the age bound for the internal Sync
write admission check, measured from the start of the last successful pull. It
has no default and is read only with `OBSIDIAN_RUNTIME_MODE=headless-filesystem`
and a write policy other than `MCP_WRITE_MODE=readonly`. Set a whole number of
seconds from 1 to 600 (for example 60). Any other value, including an empty
one, stops the server from starting in that mode. In every other mode the
variable is ignored, even when invalid. Admission also requires a version 3
receipt with both bindings, stored as a regular file outside the vault. A
symbolic link, a Windows junction, a link in a parent directory and a file with
several hard links are refused. The Markdown planner uses this check before
sealing each new plan.

### Optional sealed Markdown plans

In `headless-filesystem` with `MCP_WRITE_MODE=guarded`, set
`OBSIDIAN_HEADLESS_MARKDOWN_PLAN_FAMILIES` to a comma-separated selection of
`note-replace`, `text-patch`, `frontmatter-patch`, and `note-create`. Set
`OBSIDIAN_HEADLESS_MARKDOWN_PLAN_ALLOWED_PATHS` to case-sensitive vault-relative
files or directory prefixes, also comma-separated. A directory grant matches
only its descendants. Combined text and frontmatter plans require both families.
Using the exact on-disk spelling is required.

The selected families expose plan and status. A plan writes its seal to a private
journal outside the vault. Each receipt has `applyAllowed: false`. The existing
Frontmatter Date Manager settings and vault timezone are used to prepare dates
in the sealed content. The planner leaves every vault file unchanged. A missing,
expired or running Sync receipt refuses a new plan without a reference. A
previous receipt can still be consulted by reference. Each new Sync receipt
invalidates all pending plans, even when the pull leaves the vault unchanged.
This is intentional. A seal is valid only for the Sync receipt it recorded.
Offline body proposals can also bind the original vault fingerprint and base
SHA-256 through the text plan tool's `proposal` argument.

## Opt-in note timestamp provenance

Set `OBSIDIAN_HEADLESS_NOTE_STAT_PROVENANCE=true` on the server to enable
verified filesystem statistics for `obsidian_read_note` in a `headless-*` mode.
The default is `false`. A JSON read or a Markdown read with `includeStat: true`
then verifies the cache-matched note against disk. If that observation fails,
the read returns a service-unavailable error.

`stats.modifiedTime` comes from the observed filesystem mtime. Numeric
`content.stat.ctime` reports the local birthtime, falling back to filesystem
change time. `statProvenance` identifies it as local-only because Sync replicas
can have different birthtimes.

`stats.createdTime` uses an eligible Frontmatter Date Manager creation property
with minute or second precision. Set `OPTIMIKE_VAULT_TIMEZONE` and the process
timezone to the same zone. Missing settings, disabled tracking, excluded
notes and invalid or ambiguous dates produce `N/A` with a reason. The read
policy refreshes after two seconds.

The option applies to complete note reads with stats. The same cache path
matching and the same frontmatter and tag representation are used with or without
the option. Frontmatter key reads, search, Bases and writes retain their
existing contracts.

## Optional filesystem search

Set `OBSIDIAN_HEADLESS_SEARCH=true` in `headless-readonly` to use
`obsidian_global_search` on local UTF-8 Markdown. It works without the shared
cache or the direct note-read setting. With the opt-in unset, the historical
search remains in place. Live, hybrid and writable headless modes ignore this
setting.

- Default `mode: "exact"` searches for a literal substring. Set `useRegex: true`
  for JavaScript regex with line anchors (`^` and `$`) and without the `u` flag.
  Patterns can span lines with an explicit newline or a class such as `[\s\S]`.
  Set `caseSensitive: true` to preserve case. Results sort by modification time,
  then path.
- `mode: "ranked"` uses BM25F on text, filenames (without extension), YAML
  aliases and Markdown headings. It folds case and accents and applies light
  stemming. It refuses regex, case-sensitive matching and queries with only
  stop words or single letters. Equal scores sort by path. A match count
  includes indexed metadata terms, so a hit may have fewer snippets than matches.
- Obsidian query operators, quoted phrases and slash-delimited regex are
  refused. The literal parser also refuses punctuation in strings such as
  `10:30`, `https://…`, `[[Link]]`, `(note)` and `a/b`. Pass an escaped
  pattern directly with `useRegex` to look for these strings.
- Hidden and excluded paths and symbolic links are outside the search scope.
  `headlessRead.source` identifies the local filesystem. Where the physical
  spelling differs from the normalized result path, `diskPath` carries the
  vault-relative filesystem spelling. Each call checks inventory and file
  versions against disk. A matching version can reuse text for at most 60
  seconds from the read. Files whose modification or change time was within two
  seconds of the read are re-read and compared by content. A writer that
  preserves an older version's size and both timestamps (possible on Windows)
  can leave stale text eligible for reuse for up to 60 seconds from the read.
  A detected change during the search
  returns `headless_search_snapshot_changed` if a fresh scan cannot verify it.
  Notes are observed individually
  and can be behind Obsidian Sync. Stable pagination assumes unchanged content,
  paths and date filters between calls.
- When a request uses cached text, including for counts and empty results,
  `headlessRead.freshness` is `"cached"`. `maxCacheAgeSeconds` gives the
  greatest age at reuse, rounded up to seconds. With
  `OBSIDIAN_HEADLESS_READ_PROVENANCE=true`, `provenance.observedAt` reports
  the oldest reused observation in epoch milliseconds and
  `provenance.partial` is `true`. Searches that read all selected notes in
  the current request retain `headlessRead.freshness: "local-disk"`. Pass
  `freshRead: true` to reread the selected notes from local disk in either
  exact or ranked mode.
- The size preflight allows up to 12,000 visible entries, 128 MiB of Markdown
  per scope and 16 MiB per note. The page limit is 500 results and detailed
  snippets are capped at 256 Ki characters. A search has a 30-second deadline
  and regex evaluation has a separate one-second budget across batches of up
  to 4 Mi UTF-16 code units, or one whole note if larger. Two searches can run
  concurrently. Each worker caches up to 128 MiB of Markdown file bytes plus
  a 16 MiB estimated budget for reusable ranked indexes. Active scans and
  regex evaluation also need working memory. Excess requests receive
  `headless_search_busy`. A deadline, MCP cancellation or HTTP disconnect stops
  the scan and preserves completed reads for an immediate retry. A worker that
  fails to stop within 1.5 seconds is terminated. Idle workers release their
  caches after 10 seconds.

### Optional hybrid ranking

Set `OBSIDIAN_HEADLESS_HYBRID_SEARCH=true` alongside the filesystem search
opt-in in `headless-readonly`. It applies to ranked requests. Configure
`SMART_ENV_GENERATION_POINTER`, `SMART_ENV_QUERY_FINGERPRINT` and the matching
query encoder as described in [Semantic index producer](semantic-index-producer.md).

Shared-cache search, including hybrid mode without the API, refuses `mode: ranked`
with `headless_search_ranked_unavailable`. Use exact mode for lexical results. A disk read requested with `freshRead: true` requires direct filesystem search and otherwise returns `headless_search_fresh_read_unavailable`.

Hybrid ranking fuses the first 100 lexical, note-vector and best-section ranks
using reciprocal rank fusion, then paginates at most 100 results. On hybrid
responses, `totalFilesFound` counts the fused results and `hybridSearch.lexicalTotal`
counts all lexical matches in scope. `hybridSearch.lexicalTruncated` indicates that
at least one lexical match is outside the fused results. A semantic-only
hit has zero lexical matches. `hybridSearch` reports the generation used, or
reports lexical fallback and its reason. A still-loading generation or encoder
ordinarily reports `slow`. Semantic evidence is checked against the observed Markdown,
which may be cached as described by `headlessRead`. A generation change during
the request discards its semantic results. A separate worker keeps one validated
generation for up to 60 seconds of hybrid inactivity. Index loading runs
alongside the lexical scan. If the index is still loading when the scan
finishes, search returns lexical results with `slow` or the last known failure.
The readiness check and query encoder have up to 150 ms of additional grace.
The loader accepts at most 160 MiB of vectors, 48 MiB of generation metadata,
and 60,000 vector rows (up to 4,096 dimensions).
A generation that fails validation is refused until its identity changes. A
failed or stalled worker or encoder reports `unavailable` with its reason and
backs off for 30 seconds before another hybrid request can retry. The worker
has 30 seconds for index preparation and 10 seconds for encoding and scoring.
A timed-out worker is terminated even while requests continue.

`hybridSearch.freshness` reports `sha256` for producer byte digests matched to
the search observation. Older generations and vectors imported using the 32-bit
Smart Connections hash report `approximate`, with `partial` status and a reason.
SHA-256 mismatches exclude those vectors. `partial` also reports incomplete
coverage or missing verified sections. `headlessRead` describes how recently
the Markdown observation was made.

## Validation

```bash
npm run build
npm run test:runtime
npm run test:http-headless-multiclient
HEADLESS_SERVER_VAULT=/path/to/dedicated-or-copied-vault \
HEADLESS_SERVER_CACHE_DIR=.tmp/headless-server-profile-cache \
npm run smoke:headless-server-profile
```

For long-run validation:

```bash
HEADLESS_SERVER_VAULT=/path/to/dedicated-or-copied-vault \
HEADLESS_SERVER_CACHE_DIR=/path/outside/vault/cache \
HEADLESS_LONG_RUN_MINUTES=120 \
HEADLESS_LONG_RUN_INTERVAL_SECONDS=60 \
npm run test:headless-long-run
```

The report is written to `.tmp/headless-long-run` by default, or to `HEADLESS_LONG_RUN_OUTPUT_DIR`.

The server-profile smoke checks that:

- the server starts in `headless-readonly`;
- write/live tools are not registered;
- `obsidian_runtime_maintenance refresh_all` works;
- runtime status reports readonly write policy;
- list/read/tasks run against the vault;
- local Bases fallback is available.

## Guarded Writes

Only after the read-only server profile is green:

1. Switch a copied or dedicated vault to `OBSIDIAN_RUNTIME_MODE=headless-guarded`.
2. Keep `MCP_WRITE_MODE=guarded`.
3. Create a new sandbox draft only.
4. Require `expectedHash` or `expectedMtime` for follow-up edits.
5. Confirm stale hash and traversal writes are blocked.

Before a write test, snapshot the dedicated vault:

```bash
HEADLESS_SERVER_VAULT=/path/to/dedicated-or-copied-vault npm run snapshot:vault
```

The snapshot is not a full backup strategy, but it gives a fast local rollback point for server tests.

### Filesystem authority

The Markdown planner uses the filesystem authority to sample Sync admission. For
each physical vault, it uses one local directory for the lock and the journal,
shared across profiles and outside the vault. The default root is
`optimike-mcp/headless` under `LOCALAPPDATA`, `XDG_STATE_HOME`, or
`~/.local/state`. All processes allowed to govern the same vault need the same
physical authority root, including profiles that have separate application
state. Use a private local, nonsynchronized directory. A consumer supplying an
explicit root must give the same one to all profiles using that vault.

A dedicated process owns the lock. After 60 seconds by default, the supervisor
requests cooperative cancellation. The worker stops at a clean boundary.
Contending writes receive `headless_vault_lock_overdue` while the overdue worker
still owns the lock. A verified commit is reported as committed even if the
deadline passed during its completion. A lost response can be reconciled via
the durable operation state.

By default no process is killed at the deadline. A consumer can explicitly
configure `forceAfterMs` after the cooperative deadline, up to 30 minutes from
acquisition. This only applies after a durable before-write record exists. The
lock stays held until the OS stops the worker. Commands are fixed, single-file
Markdown replacement and recovery. They cannot run handlers, subprocesses or
plugins. Recovery can explicitly finish or abandon a non-terminal operation after
checking the observed digest. A divergent file is preserved and the operation
closes in conflict. A detected edit before rename removes the stage and
records `aborted_external_change`. The comparison is best effort across the
filesystem boundary between verification and rename. On Windows, host exit
can stop the worker as a forced interruption. When an adapter activates this
authority it runs `recoverOnStartup()` under the lock. A new replacement also
reconciles an inherited reservation. Recovery keeps a verified published file,
abandons an intact original, or closes an external edit in conflict.

If the private image is missing or fails verification, recovery releases the
vault with phase `conflict` and reason `recovery_image_unavailable`. It leaves
every vault file untouched. A staging file can remain because its path could
not be verified. Inspect any `.optimike-*.tmp` entries before resuming writes.
When a hard link, directory or junction blocks verified recovery,
`headless_recovery_path_blocked` names the vault-relative path and explains
what to fix before running recovery again.

If `images.sqlite` is corrupt with no pending reservation, the next write checks
that SQLite reports corruption in the image database itself. Under the vault
lock it discards the private file and its ordinary sidecars, records the last
discard time in the metadata journal, and retries preparation once. A locked or
temporarily inaccessible database is preserved. If the private state still
blocks recovery, the error names the affected file and the action to take.

The 8 MiB metadata journal purges terminal records after 30 days and retains
pending reservations. It excludes paths and bodies. A separate local SQLite
file holds the pending vault-relative path and before/after images, capped at
2 MiB per image and 5 MiB for the file, plus transient SQLite rollback files.
The reservation and images are committed before staging or replacing the note.
Settlement clears the images. Pending evidence is retained until verified
recovery. Keep the directory private and outside synchronization. Known OneDrive,
Dropbox, Google Drive and iCloud locations are refused. Operators must check
custom roots used by other sync clients.

Exclusion covers one OS user and state namespace. Windows and WSL cannot
coordinate writes to the same vault with this primitive. WSL refuses standard
Windows drive mounts under `/mnt/<drive>`. Other mount layouts, containers, and
different OS accounts require a single designated writer.

## Filesystem Features

Only after the `headless-guarded` step, switch a copied or dedicated vault to `OBSIDIAN_RUNTIME_MODE=headless-filesystem`.

1. For move/delete, require `expectedHash` or `expectedMtime`.
2. For tags, limit the contract to Markdown text: YAML frontmatter `tags`, inline `#tags`, and cache-backed local index.
3. For batch frontmatter, keep dry-run as the default and allow only `set`.
4. For Bases, limit the contract to `.base` YAML files and Markdown frontmatter properties.
   `bases_query.filter` accepts property tables such as `{"status":"open"}`,
   and `and`, `or`, and `not` groups with nested tables or simple expressions.
   An unsupported node or a bare string returns `VALIDATION_ERROR`.
   [See the filter syntax](obsidian_mcp_tools_spec.md#bases).
5. For Canvas, limit the contract to JSON Canvas structure: create, add text node, connect nodes, validate.
6. Validate with `npm run smoke:headless-filesystem`.

Never use this phase to edit existing production notes until the server profile has its own rollback and monitoring story.

## Server Go/No-Go

Go when `test:runtime`, `smoke:headless-server-profile`, a short then longer long-run validation, and `npm pack --dry-run` are green. No-go if the server vault still shares the live Desktop location, the cache lives inside the vault, or writes are enabled before snapshot/rollback.

## Sample live reads in the lab

Node 24.10 or later provides the SQLite authorizer used by this diagnostic.
Set `MCP_SHADOW_PARITY=true` and `MCP_SHADOW_SAMPLE_RATE` to a number greater
than 0 and at most 1 on a **live lab server** with `OBSIDIAN_VAULT` set. A zero,
missing or invalid rate leaves the diagnostic off. The client receives the usual
response: sampling happens after delivery, on a copy of the delivered result.

### What is measured

With `MCP_SHADOW_TARGET_URL` set, every sampled read is sent, with the same
arguments, to the **serving target** and its answer is compared with the live
answer. This is the only mode whose counters describe the target. Without a
target URL the server replays the read in a local sandboxed process instead.
That replay is a diagnostic: its campaign carries `measuredBy: "local-replay"`,
never pools with target counters and must not be published as the target's
figure.

Only the allowlisted read tools (`obsidian_read_note`,
`obsidian_get_frontmatter`, `obsidian_note_links`, `obsidian_list_notes`,
`obsidian_global_search`, `bases_query` and the four Operon reads) and the
read-only `obsidian_runtime_status` can leave the instrument. Any other tool is
refused before a request is sent. `MCP_SHADOW_TARGET_TOKEN` is sent only as the
bearer header; no journal row, count file, report or diagnostic contains it.
The target must be HTTPS or a loopback HTTP endpoint.

The reference target uses the Docker under WSL settings: `headless-guarded`,
the `operational` profile, cache enabled and `filesystem` as its source
(`profiles/guarded-read-target.env`). The profile may also declare `TZ`,
`LANG`, `LC_ALL` or `OPTIMIKE_VAULT_TIMEZONE`. The target profile omits
`obsidian_get_frontmatter` and `obsidian_note_links`. These calls remain in
`sampled` and count as `absentOnTarget`. An inventory with uncertain scope
counts as `scope`. An Operon read requiring a missing snapshot or the live
Bridge counts as a refusal. A guarded target keeps its Operon snapshot in its
cache database, so a target started with a fresh cache refuses Operon reads
for the whole campaign. A guarded target always evaluates Bases locally. Its
`bases_query` response differs from Desktop's (snapshot fields, `warnings`,
row properties), so these samples count as `engine`: the target figure
includes that divergence.

### Target identity

In `headless-guarded` mode, `obsidian_runtime_status` reports a
`shadowIdentity`: package version, build commit (`MCP_BUILD_COMMIT`), a digest
of the built code (line endings normalized), Node, ICU, Unicode and time zone
database versions, the effective time zone with two probe offsets, the vault
time zone setting, the default locale for formatting and collation, the number
and digest of the vault's file paths (hidden folders excluded) and a boot
identifier. At startup the instrument computes the same facts for the live
process and refuses to sample, with a reason on stderr, when any of them
differs:

| Reason | What to align |
| --- | --- |
| `the target runs different code from the live build` | Build the image from the live commit, from a clean `dist/`. |
| `the target was built from a different commit` | Same commit on both sides (`MCP_BUILD_COMMIT`). |
| `the target uses a different ICU version` (or Unicode, time zone database) | The same Node release on both sides. |
| `time zones differ (live …, target …)` | `TZ` of the target equal to the live time zone. |
| `vault time zones differ` | `OPTIMIKE_VAULT_TIMEZONE` (or the legacy `OPERON_TIMEZONE`) equal on both sides. |
| `locales differ (live …, target …)` | `LANG` of the target equal to the live locale. |
| `the target reads a different vault or copy (file sets differ)` | Mount the live vault, or declare the copy with `MCP_SHADOW_REPLICA`. |
| `the target does not match the qualified profile` | The read configuration and catalog of the qualification. |

A difference is never masked: nothing forces UTC or a locale on either side.
Collation follows the process locale in several read paths, including local
Bases ordering, so the locale is part of the identity rather than normalized.
Obsidian Desktop orders Bases rows with the collator of its own display
language (see the selection notes above), which the instrument cannot read:
choose the target locale to match it.

After **every** target call the instrument checks the identity again. A new
boot identifier, an unreachable target or a changed identity turns that sample
into `target-incident` or `target-mismatch` (under `otherInconclusiveReasons`).
A timeout counts as `budget`. The next sample is measured normally once the
identity is verified again, so one incident never contaminates the rest of
the campaign. A changed stable identity (code, time zone, locale, settings)
keeps every sample in `target-mismatch` until the target is restored.

### Revision evidence

On a difference the instrument checks every file referenced by either answer.
For search hits it uses the supplied disk spelling when it resolves to the same
vault path identity as the display path.
A file cited by the live answer that is missing or has an mtime after delivery
counts as `temporal`. When the target reads the live vault, a regular file with
an mtime at or before delivery makes the difference `engine`, including different
bytes with equal mtimes; a nonexistent path claimed only by the target is also
`engine`. When `MCP_SHADOW_REPLICA` declares a separate copy, the instrument
compares the SHA-256 of each referenced file in the live vault and in the copy
at measurement time. Identical files make the difference `engine`: a target
that answers wrong on an identical copy counts wrong. A differing or one-sided
file counts as `unknownRevision` with reason `replica-revision`. A copy file
modified after the target call started counts as `temporal`. The mtime check is
operational: an edit preserving the timestamp can go undetected.

### Qualify the instrument before starting a campaign

The qualification starts a guarded MCP server over loopback HTTP on a temporary
synthetic vault and runs the instrument against it, with faults injected into
the target's replies inside the qualification process only. One run must
classify all 750 controls, 100 wrong replies (25 each for altered text, missing
result, invented path and stable NOT_FOUND), 100 Operon refusals and 50 actual
file changes correctly. Each journal row is checked. The receipt records the
target's read configuration and catalog digests, its serving identity and the
instrument digest. It is authenticated with a private key
(`MCP_SHADOW_QUALIFICATION_KEY`, default
`<local state>/optimike-obsidian-mcp/shadow-qualification.key`): a hand-written
or edited receipt is refused. Anyone who can read that key can still forge a
receipt. A failed trial needs a new report and starts from zero. Run it on the
live host, in the live time zone and locale.

### Seven-day campaign on Windows with a Docker target

The live service, the qualification and the image must come from the same
commit. Keep the receipt, token, deadline and counters in a private folder
outside the vault and the repository; the commands below use `$Private`.

1. Prepare the private folder and the build on the Windows host (PowerShell 7,
   Node 24.17.0 as in the image):

   ```powershell
   $Private = Join-Path $env:LOCALAPPDATA 'optimike-shadow-campaign'
   New-Item -ItemType Directory -Force -Path $Private | Out-Null
   icacls $Private /inheritance:r /grant:r "$($env:USERNAME):(OI)(CI)F" | Out-Null
   git switch --detach <commit>
   Remove-Item -Recurse -Force dist -ErrorAction SilentlyContinue
   npm ci
   npm run build
   $Commit = git rev-parse HEAD
   ```

2. Qualify (new report each time):

   ```powershell
   $env:MCP_SHADOW_QUALIFICATION_KEY = Join-Path $Private 'qualification.key'
   $Report = Join-Path $Private ("qualification-" + (Get-Date -Format 'yyyyMMdd-HHmmss') + '.json')
   node scripts/qualify-shadow-parity.mjs --report $Report
   ```

3. Build the target image from the same commit, inside WSL, from a clean
   checkout of `$Commit`:

   ```sh
   docker build --build-arg MCP_BUILD_COMMIT="$(git rev-parse HEAD)" -t optimike-mcp-target:"$(git rev-parse --short HEAD)" .
   ```

4. Start the target with a fresh cache volume, the guarded preset, the live
   time zone and locale, the vault mounted read-only and a JWT secret kept
   outside the repository. Delete the cache volume before a new campaign so the
   target starts empty:

   ```sh
   docker volume rm optimike-shadow-cache 2>/dev/null; docker volume create optimike-shadow-cache
   docker run -d --name optimike-shadow-target --restart unless-stopped \
     --env-file profiles/guarded-read-target.env \
     -e TZ=Europe/Paris -e LANG=fr_FR.UTF-8 \
     -e OBSIDIAN_VAULT=/vault -e OBSIDIAN_SHARED_CACHE_DB_PATH=/cache/shared-cache.sqlite \
     -e MCP_TRANSPORT_TYPE=http -e MCP_HTTP_HOST=0.0.0.0 -e MCP_HTTP_PORT=3010 \
     -e MCP_AUTH_MODE=jwt -e MCP_AUTH_SECRET_KEY="$SHADOW_JWT_SECRET" -e MCP_WRITE_MODE=readonly \
     -e MCP_HTTP_IDENTITY_RATE_LIMIT_MAX=5000 -e MCP_HTTP_PREAUTH_RATE_LIMIT_MAX=5000 \
     -v <vault-or-copy>:/vault:ro -v optimike-shadow-cache:/cache \
     -p 127.0.0.1:3010:3010 optimike-mcp-target:<short-commit>
   ```

   Replace `Europe/Paris` and `fr_FR.UTF-8` with the live values. The startup
   check refuses any other combination. Each sample costs three authenticated
   requests (the read, `tools/list` and `obsidian_runtime_status`); the default
   limit of 100 requests per identity per 15 minutes would turn samples into
   `target-incident`, hence the raised limits.

5. Mint a bearer token for the instrument on the Windows host (HS256, same
   secret, valid past the deadline) and store it in `$Private`:

   ```powershell
   $env:SHADOW_JWT_SECRET = Read-Host -MaskInput 'JWT secret'
   node -e "import('jose').then(async ({SignJWT})=>process.stdout.write(await new SignJWT({cid:'shadow-instrument',scp:['vault:read']}).setProtectedHeader({alg:'HS256'}).setIssuedAt().setExpirationTime('9d').sign(new TextEncoder().encode(process.env.SHADOW_JWT_SECRET))))" | Set-Content -NoNewline (Join-Path $Private 'target.token')
   Remove-Item Env:SHADOW_JWT_SECRET
   ```

6. Fix the deadline once and reuse it on every restart:

   ```powershell
   if (-not (Test-Path (Join-Path $Private 'end-at.txt'))) {
     (Get-Date).ToUniversalTime().AddDays(7).ToString('o') | Set-Content -NoNewline (Join-Path $Private 'end-at.txt')
   }
   ```

7. Add these variables to the live service, then restart it:

   | Variable | Value |
   | --- | --- |
   | `MCP_SHADOW_PARITY` | `true` |
   | `MCP_SHADOW_SAMPLE_RATE` | `0.1` |
   | `MCP_SHADOW_QUALIFICATION` | the receipt path (`$Report`) |
   | `MCP_SHADOW_QUALIFICATION_KEY` | `$Private\qualification.key` |
   | `MCP_SHADOW_STATE_DIR` | a new folder, for example `$Private\state` |
   | `MCP_SHADOW_END_AT` | the content of `end-at.txt` |
   | `MCP_SHADOW_TARGET_URL` | `http://127.0.0.1:3010/mcp/operational` |
   | `MCP_SHADOW_TARGET_TOKEN` | the content of `target.token` |
   | `MCP_SHADOW_TARGET_INITIAL_CACHE` | `empty` (fresh volume in step 4) |
   | `MCP_BUILD_COMMIT` | `$Commit` |
   | `MCP_SHADOW_REPLICA` | only if the target reads a separate copy readable from Windows |

   Then confirm that the service's stderr contains no `Shadow parity could not
   start` line. A refusal names the reason from the table above.

   **Owner decision, optional:** the live service can also run read-only for
   the seven days (`MCP_WRITE_MODE=readonly`, `OPERON_MUTATIONS_ENABLED=false`,
   `MCP_ASSET_IMPORT_ENABLED=false`). Fewer writes mean fewer `temporal`
   samples, but the campaign then measures a traffic mix without writes. The
   instrument works either way.

8. Daily check (PowerShell, read-only):

   ```powershell
   $env:MCP_SHADOW_STATE_DIR = Join-Path $Private 'state'
   $r = node dist/shadow-parity.js report | ConvertFrom-Json
   $r.campaigns | ForEach-Object { [pscustomobject]@{ measuredBy = $_.target.measuredBy; eligible = $_.campaign.totals.eligible; delivered = $_.campaign.totals.delivered; sampled = $_.campaign.totals.sampled; exact = $_.campaign.totals.exact; engine = $_.campaign.totals.engine; reasons = ($_.campaign.totals.otherInconclusiveReasons | ConvertTo-Json -Compress) } }
   Get-PSDrive -Name (Split-Path $Private -Qualifier).TrimEnd(':') | Select-Object Used, Free
   Get-ChildItem $env:MCP_SHADOW_STATE_DIR | Measure-Object Length -Sum
   ```

   Look for: exactly one campaign, `measuredBy` = `target`, `sampled` equal
   to `delivered`; `sampled` grows every day (compare with yesterday's value); `cache-unverified` and
   `snapshot-unverified` stay at 0 in target mode; `budget`,
   `target-incident` and `target-mismatch` stay small (a growing
   `target-mismatch` means the target changed: stop and fix it); free disk
   space stays above a few hundred MB (the journal rotates at 4 MiB, count
   files stay small). A second campaign entry means the target was redeployed
   with a different identity. `campaign.publishable` stays false while the
   service runs (its coordinator is open); after the deadline, stop the service
   cleanly: the figure is publishable only once every coordinator closed cleanly.

### Compared fields

In local replay mode the worker reads the live vault from disk. An absolute
`MCP_SHADOW_REPLICA` can point at a separate copy. In that case the observation
requires a current `OBSIDIAN_SYNC_HEARTBEAT_FILE` bound to that copy and stable
across the replay. The coordinator reads the receipt outside the worker. A
running or changed receipt makes a sample inconclusive.
These observations describe a bounded replay, not an atomic snapshot across
Desktop and disk. The comparison starts from the whole response served to the
client, nested objects and arrays included, so a field added to a tool later is
compared by default. Only the fields below are left out. The list, with one
reason per field, is `shadowComparisonExclusions` in
`src/services/shadowParity/compare.ts`. A test fails when a replayed tool
serves a field that is neither compared nor listed there.

| Tool | Fields left out | Reason |
| --- | --- | --- |
| `obsidian_read_note` | `headlessRead`, `provenance` | Read source and observation time that only the filesystem reader emits. Partial reads are refused before comparison. |
| `obsidian_get_frontmatter` | `message` | Confirmation text that only the Desktop path emits. It restates the requested key. |
| `obsidian_note_links` | `backend`, `provenance`, `outgoing[].provenance`, `cache.freshness.observedAt`, `cache.freshness.reason`, `indexFreshness`, `indexCoverage` | Serving backend, observation time and notices of the filesystem link index. Lagging or incomplete indexes are refused before comparison. |
| `obsidian_global_search` | `message`, `headlessRead`, `provenance`, `scanStartedAt`, `mode`, `hybridSearch`, `results[].diskPath`, `results[].score` | Strategy text, filesystem notices and ranker details. Counts, pages, order and every result field are compared. Revision checks use `diskPath`. |
| `bases_query` | `source`, `freshness`, `upstreamSync`, `baseSnapshot.bindingFingerprint` | Serving engine and its binding. The snapshot path, hash and contract version are compared. |
| Operon list, query and saved filter | `source`, `capabilities`, `limitations`, `settingsSignature`, `generation`, `snapshotSchemaVersion`, versions, snapshot and refresh times, `freshness`, `cacheStatus`, `partial`, time-zone notices, and per task `revision`, `sourceKind`, `sourceMtime`, `operonVersion`, `bridgeVersion` | Read authority and freshness of each backend, as in the Operon headless parity check. Task fields and dates are compared. Partial answers are refused before comparison. |

Two normalizations remain: a note path is compared in its vault-relative NFC
spelling, and note tags as a set. Search results, Base rows and Operon tasks are
matched row by row, so a difference names the missing, extra, changed or
reordered row. `obsidian_list_notes` and `operon_find_tasks` are never compared.

### Rates and counters

The default minimum gap is 15 seconds (`MCP_SHADOW_MIN_INTERVAL_MS`). At a zero
gap the queue is bounded by `MCP_SHADOW_QUEUE_SIZE` (4 by default). The target
call is bounded by `MCP_SHADOW_BUDGET_MS` (5 seconds by default) and each
identity check by `MCP_SHADOW_COLD_BUDGET_MS` (30 seconds by default). The rate applies to requests with capacity, so the number
compared can be smaller than the requested fraction under load. Sampling is not
uniform over time: with the minimum gap, the first eligible call after a quiet
period is the most likely to be sampled, so bursts are under-represented.

Run `node dist/shadow-parity.js report` after a build. The private state lives
under the normal local application state or `MCP_SHADOW_STATE_DIR`, outside the
vault, replica and repository. Start each campaign, for example a seven-day run,
in a new, empty private state directory and keep it across server restarts.

Before a coordinator can sample, it writes the campaign manifest `campaign.json`
(campaign identifier and start date) if the directory has none, then its own
registration `coordinator-<id>.json`. Both files are flushed to disk before the
server serves traffic. A coordinator that cannot write them, for example in a
read-only directory, samples nothing. It prints `shadow-campaign-unavailable`
with its coordinator identifier on stderr at startup, and again with the number
of unmeasured calls at shutdown. The existing report then still describes its
own campaign. Each registered coordinator replaces its count file
`coordinator-<id>.counts.json` after each change and marks it closed at a clean
shutdown. The counts survive rotation of the detailed journal. Read
`campaign.id`, `campaign.startedAt` and `campaign.coordinators`, which lists the
`registered` coordinators with their start and clean-close times and those
`closedCleanly`. Read `campaign.totals` for the whole run and `campaign.tools`
for each allowlisted tool. An empty directory, or one with only legacy JSONL,
returns `campaign: null` because its eligible traffic is unknown. A coordinator
file that cannot be parsed or belongs to another campaign makes the report fail.

Each campaign report belongs to one measured target. With several target
cohorts (a local replay and a target campaign, or a target redeployed with a
different identity) the top-level `campaign` is null; read each entry of
`campaigns`, which carries its `fingerprint`, its `target` and its own
campaign report.

| Campaign count | What it measures |
| --- | --- |
| `eligible` | Allowlisted calls observed by the active diagnostic, including rate, capacity and minimum-gap misses and reservations cancelled before delivery. |
| `delivered` | Sampled live results delivered to the client. Each is counted at delivery, before any replay, pause, shutdown or error. |
| `sampled` | Delivered results in a terminal or unfinished measurement, including replays or target calls that fail, refuse or are paused. It equals `delivered` for each coordinator with consistent counts. |
| `comparable` | Exact projected results plus differences established on the same content revision. |
| `exact` | Complete public projections that agree on all compared fields. |
| `headlessRefused` | A recognized explicit refusal returned by the target. Coordinator skips, live errors and incomplete results are excluded. |
| `inconclusive` | Other sampled results, including unfinished measurements, incidents, temporal differences and differences with unknown revisions. |

Publish only when the report shows `campaign.publishable: true`. This requires
that every registered coordinator closed cleanly, that no save failed and that
`sampled` equals `delivered` for each coordinator. `campaign.unpublishableReasons`
names each missing condition: `no-coordinators`, `unclosed-coordinators`,
`save-failures` or `uncounted-deliveries`. A coordinator registers before it can
sample, so an active coordinator makes the report provisional from its start,
even before its first sample. A coordinator that is killed or loses power never
closes, so its campaign stays unpublishable. Start a new campaign in a new
directory after such an interruption.

Publish `agreementLowerBound = exact / sampled`. On the same sampled denominator,
publish the refused (`headlessRefusedRate`), wrong (`engineRate`) and indeterminate
(`indeterminateRate`) shares with reason counts. A target error, including NOT_FOUND
on a stable note, counts as `engine`. Frequently changed files can conceal engine
defects in `temporal`. The secondary `agreementRateAmongComparable = exact / (exact + engine)`
is computed among comparable responses only. Refusals, timeouts, crashes, missing
data, pauses and other inconclusive samples are excluded from it. They remain in
the `sampled` denominator of `agreementLowerBound`. Each rate is null when its
denominator is zero.

For note reads, `sha256` protects hash-based write preconditions. The note
path identifies the returned file and uses vault-relative NFC spelling. Raw
`stat` includes the byte size, modification time and creation time. Formatted
`stats` includes the dates as shown to the caller and the token estimate.
The creation-time provenance qualifies the claim made by the value. A
local-only or unavailable creation date cannot substitute for a live value
with a different provenance, even if the date strings or numbers coincide.
For search, the page fields, `hasMore`, `nextPage`, the off-page
`alsoFoundInFiles` and their total govern navigation. For Bases, `page`
identifies the requested slice, `evaluate` indicates whether formulas were
evaluated and `baseSnapshot` binds the rows to the path and hash of the Base
file. A missing or different served field is a value difference. Same-revision
differences count as `engine`.

On a difference, the worker checks files referenced by either response on the live
mount. For search hits it uses the supplied disk spelling when it resolves to
the same vault path identity as the display path. A missing live file or a live file with an mtime after delivery counts as `temporal`. A nonexistent path claimed only by the replay counts as an engine difference. If every
file is regular and its mtime is at or before delivery, the difference counts as
`engine`, including different bytes with equal mtimes. This is an operational
mtime check: an edit preserving the timestamp can go undetected. Off-page paths
in `alsoFoundInFiles` have no verified disk spelling, so the check skips them: a
difference confined to them counts as `engine`.
`unknownRevisionReasons` breaks down separate replicas, absent delivery times,
missing or unsafe paths, stat errors and legacy counts.

`unknownRevisionReasons` also names differing copies (`replica-revision`) and
separate copies in local replay (`replica`).

The `pause` command stops replays, not counting. A response delivered while the
campaign is paused stays in `sampled` as inconclusive with reason `paused`, and
it starts the minimum gap like any other sample. A setup failure after
registration, such as an unavailable vault, replica or state directory,
increments `setupFailures` for the delivered sample and prints
`shadow-setup-failure` with the coordinator identifier. An unexpected
coordinator error leaves the sample inconclusive with reason `coordinator-error`
and prints `shadow-coordinator-error`. Each failed save, including an append to
the detailed journal, prints `shadow-save-failure` with its stage and coordinator
identifier and increments that coordinator's `saveFailures`. The counts stay in
memory, and the next successful save writes them with the failure count. Any
failed save makes the campaign unpublishable. If the final save at shutdown
fails, the coordinator prints `shadow-campaign-unpublishable` and never records a
clean close. A shutdown that exceeds its budget prints `shadow-shutdown-timeout`
and also leaves the coordinator unclosed. While saves keep failing, the report
can show older counts and no save failure, but the coordinator stays unclosed.
Keep stderr for the campaign.

Top-level `tools`, `differences`, `inconclusive` and `replicaLagMs` are diagnostics
over the retained JSONL rows, including legacy rows. Their inconclusive counts include
refusals. The former `agreementRate` field is now `agreementRateAmongComparable`.
Share `campaign.id`, `campaign.publishable`, `campaign.unpublishableReasons`,
`campaign.saveFailures` and the relevant `campaign.totals` or `campaign.tools`
for campaign results. For a detailed
diagnostic, `shadow.jsonl` contains bounded shapes, outcome codes and keyed
request and path fingerprints. The containing folder also has
`fingerprint.key`, which must stay private. The `pause` and `resume` commands
use the same state directory and require `OBSIDIAN_VAULT` in their environment.
A paused campaign measures nothing; its calls still count in `eligible`.

### Local replay diagnostic

Without a target URL, the server replays eligible requests in a separate
read-only process. The launcher's filesystem allowlist grants it read access to
the selected vault or replica and the app's `dist/`, `node_modules/` and
`package.json`, and no writes. It skips dotenv and receives neither REST
settings nor the journal key. It uses guarded in-memory SQLite storage and runs
in the live time zone unless the target profile declares `TZ`. The
[Node 24 permission model](https://nodejs.org/docs/latest-v24.x/api/permissions.html)
does not restrict network access. To model an empty target cache, declare
`MCP_SHADOW_TARGET_INITIAL_CACHE=empty` (and `MCP_SHADOW_TARGET_INITIAL_SNAPSHOT=empty`);
otherwise dependent calls count as `stateUnreproduced`. After the replay process
is lost, reads depending on its previous cache remain indeterminate: this is one
reason the replay cannot stand for the target. A separate replica requires a
current `OBSIDIAN_SYNC_HEARTBEAT_FILE` bound to that copy, and its differences
count as `unknownRevision` (`replica`).

The separate [scheduled native judge](../scripts/native-oracle/host-judge/README.md)
remains available for the synthetic Sync bench.
