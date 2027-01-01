# Headless Server Profile

French version: [headless-server-profile.fr.md](headless-server-profile.fr.md)

Related docs: [README](../README.md), [Operations](../OPERATIONS.md), [Runtime Capability Matrix](runtime-capability-matrix.md), [MCP Routing Guide](mcp-routing-guide.md), [Linux Headless Multi-client Pilot](headless-multiclient-pilot.md)

This profile is for a dedicated server or copied Sync vault. It keeps the stable release posture: read-only first, guarded writes only after the read-only profile is proven.

## Filesystem Bases selection

Without Obsidian, `bases_query` reads the Base and its inventory directly from
the configured vault in `headless-readonly`, `headless-guarded` and
`headless-filesystem`. The row set follows the native `base:query` handler used
by the live Bases Bridge. Only Markdown files, including uppercase `.MD`, can be
rows. The Bases interface can also display attachments.
Give the exact vault-relative `.base` path and optionally an exact view name.
An omitted name selects the first view. `bases_list` keeps its existing
listing.

`bases_get_schema` is served only by the Bases Bridge. In every headless mode
it returns `base_schema_requires_obsidian` (`SERVICE_UNAVAILABLE`,
`retryable: false`) for any Base, without reading the file: a schema rebuilt
from the `.base` YAML would differ from the Desktop answer. Open Obsidian
Desktop with the live runtime to read a schema.

The shared cache never serves Base rows. A reply carries the selector's exact
page, total and values, or a refusal. A query the selector cannot prove returns
`base_query_requires_obsidian`. In `headless-readonly`, set
`OBSIDIAN_HEADLESS_BASES_SELECTION=true` to receive the selector's own
refusal, `base_row_selection_requires_desktop`, instead.

The disk selector supports table views, path and extension comparisons,
`file.inFolder()`, literal `file.path.startsWith("…")` and
`file.hasProperty("…")`, and simple saved property equality and inequality.
Property presence uses the exact key, including when its value is empty or null
and the frontmatter is supported. Filter groups support `and`, `or` and
single-operand `not`. Unary `!` can negate a supported file call directly,
or a supported expression in parentheses. Request filters can use the Bridge's
JSON property tables on supported file values and a restricted subset of YAML
frontmatter. Dates and links in saved comparisons require Desktop.

`props` also holds the columns of the view, as with Obsidian. They are read for
the returned page only and never cause a refusal: `warnings` names the columns
that are not returned (file size and dates, unusual property names) and counts
the notes whose header cannot be read exactly as Obsidian reads it.

Saved filters recognize ASCII space, tab, LF and CR as separators.
Other Unicode separators, format characters and controls outside strings
require Desktop. String arguments retain their literal spelling before the
individual operator interprets them. The tokens `true`, `false` and `null`
cannot be used as bare property names, including after `note.`.

A stored view limit accepts a nonnegative safe integer. Zero leaves the view
unlimited. A positive limit keeps the first rows in the proven native view
order, before request filtering, sorting and pagination. A request's numeric
sort then takes precedence. Ties use the native order when it can be established. The selector checks natural path order and then the saved
view sort, or the default filename sort. Supported saved sorts use filenames,
paths or numeric properties with missing values last. The local selector
requires an unambiguous ASCII path order that agrees across the checked Desktop
collations shipped with Obsidian 1.15.1 when it relies on this ordering.
Tied rows whose paths contain a run of four or more digits below the folder
they share also require Desktop.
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
`freshness: local-disk`, `upstreamSync`, `warnings` and a
`baseSnapshot` bound to the local vault. This is a checked local
disk observation. `upstreamSync` is `unknown` unless the optional Sync receipt
described below is configured; then the response carries the same Sync
evidence as the direct reads. The setting is
off by default and has no effect in the other runtime modes.

### Declared Bases tier

`OBSIDIAN_HEADLESS_BASES_DECLARED=true` lets `bases_query` answer, in
`headless-readonly`, `headless-guarded` and `headless-filesystem`, the Bases the
strict selector refuses. It is off by default, so the default route still
returns either the strict selector's exact page or a refusal. The strict
selector keeps priority: when it can prove a page, the reply is unchanged. The
targeted configuration compiler, when enabled, takes precedence and still
serves no rows.

The declared tier reads the Base's global filter and the active view's filter
in a closed grammar: `and`, `or` and `not` groups (`not` is true when no item
is), `!`, `&&`, `||`, parentheses, `==`, `!=`, `<`, `<=`, `>`, `>=`,
`.contains()`, `.startsWith()`, `.endsWith()`, `file.inFolder()`,
`file.hasProperty()`, `file.name` (without its extension, as in Obsidian), `file.basename`,
`file.path`, `file.folder`, `file.ext`, `link()`, `list()` and note properties,
bare or as `note.<name>`, including accented names. Property values come from
the raw YAML frontmatter. Links are compared by note name, so a `#` or `[` in a
file name does not matter; an unquoted `- [[X]]` item, which YAML reads as a
nested list, is a link to `X`. Text `contains` ignores case; list membership
and other text comparisons keep it.

These constructions refuse with `base_row_selection_requires_desktop` (or
`base_query_requires_obsidian` without `OBSIDIAN_HEADLESS_BASES_SELECTION`),
naming `declaredBaseFeature` and a structural `declaredBaseConstruction`
without the expression or the view name: `formula.*` in a filter, `this`,
`file.links`, `file.backlinks`, `file.hasLink()`, `file.hasTag()`, `file.tags`,
`file.ctime`, `file.mtime`, `today()`, `now()`, `date()`, regular expressions,
`.map()`, `.filter()`, `.isType()`, `.split()`, `.replace()`, indexing, and a
grouping that selects rows (`groupOrder`). Formulas used only in `formulas`,
`order`, `sort` or `properties` are omitted and listed. `bases_get_schema`
still returns `base_schema_requires_obsidian`.

A reply carries `source: filesystem-declared`, `selectionTier: declared`,
`freshness: local-disk`, the same `upstreamSync` evidence as the direct reads,
and `evaluate: false`, even when the request kept `evaluate: true`. Its
`declared` object says what was not proven or applied: `desktopIdentical:
false`, `order` (`path`, or the request sort then the path; the saved view sort
is not applied), `omittedFormulas`, `omittedColumns`, `viewLimitIgnored` (the
request's `limit` and `page` apply), `groupingIgnored`, and counters when they
are not zero. A note whose value the filters cannot compare (a YAML mapping, a
malformed frontmatter, a value of another type) does not match, does not make
the view fail, and is counted in `atypicalNotes` (`malformedFrontmatter` for
the frontmatter that does not parse). Notes excluded by Obsidian's Excluded files setting are not listed. Hidden entries (such as `.obsidian`) are ignored as in Obsidian; paths excluded by `OBSIDIAN_VAULT_EXCLUDE_PATTERNS`, symbolic links and junctions are never read or followed and are counted. `warnings` repeats these labels in sentences.

The tier has no 500-note limit. It decides each note on its file values first
and reads properties only when the result still depends on them. Properties
are kept in a bounded in-memory index; an entry is reused only while the note
keeps the same size, modification time, change time and inode, so an edited
note is read again by the next query. On Windows 11 with Node 24, over a vault
of about 9,000 notes, 49 views of 8 Bases were served:
48 returned the same row sets as Obsidian Desktop and the view with a saved
limit returned a superset, as described above. The other 21 views refused. The
first query took 2 to 3.3 seconds and later queries 0.23 to 1.5 seconds,
against 0.05 to 0.8 seconds for Desktop.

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
`obsidian_read_note`, `obsidian_get_frontmatter` and `obsidian_list_notes` read
from the local filesystem before the shared cache is ready.

Lookups normalize Unicode NFC, NBSP and narrow NBSP. Note reads try the full
case-sensitive path first, then accept a unique case-insensitive match. Multiple
matches return a conflict asking for the exact path. The shared cache silently
uses the first matching entry in its index. Local REST lists paths from
`Vault.getFiles()`, including attachments of any extension and files without
an extension. Folder entries come from descendant file paths, so a folder
without a file at any depth is omitted, even at depth zero. Direct listings
apply the same rule. Dot-prefixed entries, including `.obsidian`, are hidden on
both routes.

A direct listing is served only for a folder path written exactly as Desktop's
file index keys it: no empty, `.` or `..` segment, no space or dot at the start
or end of a segment, no control character, `:` or `\`, and the exact case and
Unicode form of the folder (NFC, NBSP as a space). One trailing slash is
accepted, and the root is `""` or `"/"`. Any other spelling, such as
`" Space"`, `"Space "`, `"/Space"`, `"Scope/."` or `"../vault"`, returns
`listing_requires_obsidian`: the live route lists descendants from the raw
request, so only a canonical path lists the same folders on both routes. A
canonical path absent from the disk returns `NOT_FOUND`, the error for Local
REST's HTTP 404; the live MCP route turns that 404 into an empty listing.

The direct listing refuses the whole listing with `listing_requires_obsidian`,
whatever the filters, when the requested scope, down to the requested depth,
holds an entry it cannot show as Desktop does:

- a symbolic link or junction;
- a name containing `:`, `\` or a control character (U+0000 to U+001F,
  U+007F to U+009F);
- a path covered by a pattern added in `OBSIDIAN_VAULT_EXCLUDE_PATTERNS`;
- two names that differ only by letter case (compared lower-cased, so `ẞ`
  and `ß` too), NFC/NFD form or NBSP, in one listed folder or along the
  requested path: Desktop may index only one of them;
- a folder, in the scope or just below it, in which the reader finds no file
  at any depth but finds such entries: Desktop may or may not list it.

Names matched by the built-in MCP exclusions (`tmp`, `dist`, `build`,
`*screenshots*`, `*.log`, `*.db`, `*.sqlite` and the other default patterns)
are listed, as Local REST lists them. A listing reads names only. The patterns
the user adds keep the refusal, since they can express a privacy expectation.
Dot-prefixed entries stay hidden on both routes.

To decide whether Desktop lists a folder below the requested depth, the reader
looks for a file under it. This check has a budget of 65,536 directory entries
per request. Every directory read counts, including the reads that resolve a
folder from the vault root. A folder is read whole before its entries count, so
the last read can pass the budget by the size of that folder; the listing then
returns `listing_requires_obsidian`. Folders within the requested depth are
listed rather than probed and do not count.

Obsidian's **Excluded files** and **Show all file types** settings affect its UI
and search features. Local REST does not apply those settings to its listing.

`obsidian_read_note`, `obsidian_list_notes` and runtime status report `headlessRead.source` as
`filesystem-direct` and `freshness` as `local-disk`. The local disk can be
behind Sync. The optional Sync receipt described below supplies the last observed
pull. With no valid evidence, `upstreamSync` is `unknown`. A direct
`obsidian_read_note` that returns `NOT_FOUND` carries the same `headlessRead`
as a successful read: a note absent from this disk may not have been pulled yet.

Direct reads accept UTF-8 Markdown and preserve NUL characters (U+0000), the
UTF-8 BOM and line endings. They refuse notes over 16 MiB or with multiple hard links.
`obsidian_get_frontmatter` returns the Desktop key-read shape from Markdown.
The requested path is first prepared by the same code as the Local REST
request: surrounding whitespace and slashes are removed, and `.` and `..`
segments are resolved. Local REST then looks the path up exactly in Desktop's
file index, so the direct read answers only for the indexed spelling: same
case, NFC, NBSP and narrow NBSP as spaces, `/` separators. Other spellings and
absent files are not found, as on Desktop. An existing file Desktop indexes
but the direct reader does not serve (another extension, an excluded path, a
name with `:`, a file behind a link out of the vault) returns
`frontmatter_requires_obsidian`, as do folders. So does a YAML block over
8 KiB, or one past the structural limits checked by the YAML lexer before any
parsing: 128 map keys, 512 collection entries, 16 nested flow collections,
16 aliases, 32 anchors and tags, 1,024 tokens. These limits bound the cost of
the parse, which runs twice and grows quadratically with the keys of a map.
Plain YAML dates stay strings, and explicit or implicit null values stay null.
An absent frontmatter or key yields a success response with no `value` field.
The key input must be nonempty and `position` is reserved by Local REST.
Malformed or unsupported YAML, unclosed frontmatter, and syntax for which the
text and Desktop cache interpretations differ return `frontmatter_requires_obsidian`.
Desktop can report `metadataCacheStale` when its cache lags the file. A disk-only
read has no observation of that cache.

With direct reads, `obsidian_read_note` also returns a `.base` file as its text,
as Desktop does, up to 256 KiB, with the same case-insensitive lookup as notes.
The match with Desktop covers the text. Other non-Markdown files are reported
as not found, and the cache route keeps refusing `.base` files.
Larger `.base` files return `VALIDATION_ERROR` with reason
`headless_base_file_too_large` and a message that states the 256 KiB limit.
Direct reads refuse `format: "json"` with `note_json_requires_obsidian`:
Desktop's JSON note adds link lists, backlinks and metadata that the disk alone
does not match yet. With `includeStat: true`, `stats.createdTime` is the file's
birthtime, as Desktop reports it on the same disk, or the change time where the
filesystem reports no birthtime. Another Sync replica has its own birthtimes.
On Linux, this includes reported birthtimes before 1970. A zero value falls
back to the change time.
On Windows, the reported birthtime is used even when it is the epoch itself.
The cache route keeps reporting the change time. With
`OBSIDIAN_HEADLESS_NOTE_STAT_PROVENANCE=true`, `stats.createdTime` comes from
the Frontmatter Date Manager property instead, in direct reads too (see below).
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
  Markdown with invalid UTF-8, and ambiguous paths. A missing note
  still returns `SERVICE_UNAVAILABLE` on the cache route and `NOT_FOUND` with
  direct reads. A direct-read `NOT_FOUND` keeps `source: "filesystem"` and the
  same Sync state and receipt age as a successful read, without `observedAt` or
  `mtime`; without a receipt it reports no pull. Successful reads report `observedAt` and `mtime` in epoch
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
tasks, validation and stored or derived relationships.
Responses identify the filesystem source and report cache freshness and
incompleteness. The synchronized copy may lag behind Desktop. Operon settings
and mappings come from the copy's plugin data. Missing settings are reported
as degraded coverage, and queries that require those settings are refused. A
`statuses` filter still answers from the stored values, with a warning in
`limitations`. `statusIds`, `pipelines` and `pipelineIds` are refused without them.
When the settings are present but do not know a requested status or pipeline, the
query answers with a warning, because the copy may be older than the notes.
Task lists, queries, single-task reads and relationships return
`operon_filesystem_cache_partial` (`retryable: true`) while the cache is still
building or changes during the read. A note the cache failed to read returns
`operon_filesystem_note_unreadable` (`retryable: true`, with `affectedNoteCount`)
only for reads whose scope can include it; retry with `forceRefresh: true`, and
run `operon_validate` (`unreadable_note`) if it persists. When the list of failed
paths is unknown or truncated, every read is refused this way. Permanent
inventory gaps in scope (invalid frontmatter or unsupported task syntax) return
`operon_filesystem_inventory_incomplete` (`retryable: false`, with
`affectedNoteCount`); run `operon_validate` or `operon_status` to inspect and
fix the affected notes, or narrow the request scope to exclude them. A custom
`OBSIDIAN_VAULT_EXCLUDE_PATTERNS` (any pattern beyond the defaults) cannot be
compared with a request scope: while one is set, every Operon task read returns
`operon_filesystem_inventory_incomplete` (`retryable: false`).
`operon_get_relationships` can follow links across the whole vault, so any of
these gaps anywhere in the vault refuses it, and `affectedNoteCount` then counts
the whole vault. Task lists and queries break ties by `operonId` as Desktop does.
Task reads expose normalized recurrence in `recurrence`. As on Desktop, `fields`
holds no empty string or empty list, and blank dates are `null`. Internal stored
keys (graph counters, raw recurrence keys, runtime duration/estimate/tracker
fields, internal reminders and timezone) appear neither in `fields` nor in
file-task `properties`; filtering and search run after this projection. A
`fieldEquals`, `fieldIncludes` or `propertyEquals` filter on one of these keys
returns `operon_filesystem_filter_unsupported` instead of an empty result. A custom field mapped to one of these names stays
readable and filterable. File-task `properties` omit, as the Bridge does, the
canonical key and the visible name of every field mapping. Desktop-only reads
return `operon_filesystem_desktop_required` (`retryable: false`). Without the
live Bridge, Operon mutations (dry-run or apply), semantic transitions and
mutation recovery return the same code, before any dispatch.

Saved filters always require the Desktop Bridge. Native Operon cuts
saved-filter pages itself, and its order among tasks that tie on every sort key
is not known, so a page read from disk could hold other tasks than the Desktop
page. Without Obsidian, `operon_query_saved_filter` returns
`operon_filesystem_desktop_required` (`retryable: false`) before any cache
read, whatever the filter contains: unknown conditions or sorts, an unknown
filter ID and other Operon versions get the same refusal. Only malformed
arguments keep their `VALIDATION_ERROR`. Use `operon_query_tasks` for local
reads: like the Bridge, it sorts the whole inventory and breaks ties by
`operonId` before cutting the page. The native filter captures stay in
`scripts/native-oracle/fixtures` for later work.
Stored appointments use local wall time. The response reports the time zone
used (`timeZone`, `timeZoneSource`). A malformed appointment stays visible as stored and queries depending on
it are refused.
Queries that depend on task-file dates derived from the synchronized copy are
refused. Duplicate task IDs require the Desktop Bridge for task listings.
Text search can be refused if its scope includes a file task with a
filesystem-derived date. Path and source filters narrow that scope.
An ambiguous inline link with an angle-bracket destination is refused when it can affect the requested tasks
(`operon_filesystem_task_link_unsupported`). Task IDs, paths and source filters can
exclude affected tasks.
Cached reads report `stale: true` and `freshness: "uncertain"` because they may miss
disk changes since `snapshotAt`. Set `forceRefresh: true` to rescan.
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
uses the pull start for the age bound (180 seconds for `current`, older is
`lagging`). A receipt whose last state is `error` reports `error`. `stalled`
means that the producer itself stopped writing: the receipt's `heartbeatAt` is
more than 600 seconds old, whatever its state. A first run that fails before
any successful pull reports `unknown` while it runs, then `error` with
`lagSecondsUpperBound: null`. A network outage alone does not lead to
`stalled`: while the producer keeps running, each failed run rewrites the
receipt (`running`, then `error`). After at least one successful pull, and while
the receipt is at most 600 seconds old, the state therefore alternates between
`lagging` (or `current`) during a run and `error` after it, while
`lagSecondsUpperBound` keeps growing from the last successful pull. `stalled` appears when the scheduler or its host
stops, or when a single run outlasts 600 seconds (for example
`--timeout-seconds` above 600). A pull in progress preserves the last
successful pull. An unreadable, invalid or slow receipt reports `unknown`.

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

### Files the owner keeps read-only

`OBSIDIAN_READ_ONLY_FILES` lists file names that no agent may write without
Obsidian, in whatever folder they are. It is empty by default, and then nothing
changes. It is meant for the files that tell agents how to work: an agent that
can rewrite them changes the rules the next ones follow.

```dotenv
OBSIDIAN_READ_ONLY_FILES=AGENTS.md, CLAUDE.md, _INSTRUCTIONS.md, README.md
```

- One to eight plain Markdown file names (ending in `.md`, no folder), separated
  by commas. The same format as `MCP_VAULT_INSTRUCTIONS_FILES`, whose names
  (`AGENTS.md` by default) are protected too as soon as this setting is set.
- The last segment of the path is compared, without letter case, Unicode form
  (NFC, NFD) or invisible characters. `My AGENTS.md` is an ordinary note.
- Refused at the plan or the dry run, and again at the application: changing or
  replacing the note, setting a property or a tag, a composed change, a Base
  row, creating such a file, moving or renaming from or to such a name, and
  deleting it.
- A plan sealed before the setting was turned on answers `applyAllowed: false`,
  and its application is refused without any effect.
- The refusal is `read_only_file`, with `nextAction: "stop"`: the owner
  protected the file, and retrying does not help. Reading stays allowed.
- `obsidian_runtime_status` then holds `readOnlyFiles`: the names, and
  `active: true`. While Obsidian is open (`live`, `hybrid`), the setting is not
  applied: the status says `active: false`, and the server writes
  `read_only_files_not_applied` on its error output at startup.
- When the server already holds the vault's file list (its cache is on and
  ready), `namesWithoutFile` gives the protected names that no note it knows has.
  It is information, not an alert: a name may be misspelled, or protected before
  its file exists.
- A value the server cannot read stops it at startup
  (`read_only_files_invalid`), rather than protect nothing.

Protect the variants your agents read too, such as `AGENTS.override.md` and
`CLAUDE.local.md`: an agent that cannot change `AGENTS.md` could otherwise
create one of them, and the next agents would follow it.

The name is protected, not the content it leads to. When a protected name is a
symbolic link, its target can still be written under its own name: add that name
to the list as well.

The setting covers this server's tools. It does not stop a person, Obsidian,
Sync or another program from changing these files.

### Optional sealed Markdown plans

In `headless-filesystem` with `MCP_WRITE_MODE=guarded`, set
`OBSIDIAN_HEADLESS_MARKDOWN_PLAN_FAMILIES` to a comma-separated selection of
`note-replace`, `text-patch`, `frontmatter-patch`, and `note-create`. Set
`OBSIDIAN_HEADLESS_MARKDOWN_PLAN_ALLOWED_PATHS` to case-sensitive vault-relative
files or directory prefixes, also comma-separated. A directory grant matches
only its descendants. Combined text and frontmatter plans require both families.
Using the exact on-disk spelling is required.

The selected families expose plan and status. A plan writes its seal to a private
journal outside the vault. Each receipt has `applyAllowed: false`, unless the
plan's family is also published for application: `note-create` (see
[Creating new notes](#creating-new-notes-without-obsidian-laboratory)),
`note-replace` (see [Replacing a note](#replacing-a-note-without-obsidian-laboratory-linux)),
`text-patch` and `frontmatter-patch` (see
[Changing part of a note](#changing-part-of-a-note-without-obsidian-laboratory-linux)).
The existing Frontmatter Date Manager settings and vault timezone are used to
prepare dates in the sealed content. Those date
values are a preview: the application sets them again at its own time (see
[Dates of a write without Obsidian](#dates-of-a-write-without-obsidian)). The
planner leaves every vault file unchanged. A missing,
expired or running Sync receipt refuses a new plan without a reference. A
previous receipt can still be consulted by reference. A newer receipt from the
same vault and the same Sync client keeps a plan valid when its last pull
started no earlier than the sealed one. An older pull, a running Sync, another
vault or another client invalidates the plan.
Offline body proposals can also bind the original vault fingerprint and base
SHA-256 through the text plan tool's `proposal` argument.

### Dates of a write without Obsidian

Creation and modification take the time of the application, as Obsidian
with Frontmatter Date Manager does when it saves; the plan seals everything
else. This holds for `obsidian_note_create_*`, `obsidian_note_replace_*`,
`obsidian_text_patch_*` and `obsidian_frontmatter_patch_*` (all described below;
a patch follows what is said of a replacement):

- the plan seals the content without the values of the date policy's fields:
  its seal binds the SHA-256 of the sealed content once the lines of those
  fields are left out. The date values in the plan are a preview, and its
  receipt says so (`dateRewrite.datesSetAt: "apply"`, no `appliedAt`);
- the application sets at the server's time only the fields the date policy
  dates at that moment: for a creation, both fields; for a replacement, the
  modification field when the hash mode and `minSecondsBetweenSaves`, judged
  then, call for it;
- the server never writes a creation date it does not know. An existing note
  without a creation date (field absent or empty) stays as it is, and
  `dateRewrite.rewrittenFields` does not name that field: on a Sync copy, the
  file's birth time is the time Sync downloaded it, not the creation of the
  note. A plan sealed by 4.1.0 or earlier that adds one is refused before any
  effect (`headless_markdown_seal_dates`): plan the change again with a new key;
- every other date value stays sealed: a field the application does not set
  holds exactly the entry of the replaced note, read at the application and
  bound by the seal's base (a creation has none). The application refuses any
  other difference between the bytes it would publish and the sealed plan,
  date lines included (`headless_markdown_seal_seal`, or
  `headless_markdown_seal_dates` when a field the seal dated is no longer due,
  as after a clock set back), before any effect: the note is unchanged;
- the dates are set by the write worker, under the vault lock, after the
  checks of the base, Sync, date policy and seal, and just before the save
  journal keeps the bytes. Two refusals remain possible after dating: the save
  journal itself (`save_journal_prepare_refused`) and, for a creation, Sync
  read again just before the link (`dated_attempt_stopped` when it runs);
  neither writes anything, and the plan is refused: plan it again. The worker
  records the dates in its own journal; the plan stays as sealed until it is
  `committed`, and its receipt (`appliedAt`, `resultSha256`, `afterProof`,
  `expectedContentSha256`) is then copied from what the worker published. A
  refusal before dating (for example `Sync was running`) dates nothing: the
  same plan is applied again later, at its own time;
- a plan is dated once. A worker that stops after dating and before its effect
  (a crash, a lost server) leaves the plan `outcome_unknown`; `recover` then
  proves under the vault lock that nothing was written, abandons the dated copy
  in the save journal (restorable, never published) and refuses the plan with
  `dated_attempt_stopped` (`mutationMayHaveApplied: false`): plan it again. A
  replacement's worker that stops after its durable exchange mark also leaves
  the plan `outcome_unknown`. If its recovery then finds the note still holding
  the replaced version and the new version proven kept in the save journal,
  nothing tells whether the exchange ran: the plan settles `conflict` with
  `replacement_effect_unproven` (`mutationMayHaveApplied: true`). Nothing was
  displaced or lost, so the save journal reports no loss. This settlement
  neither confirms nor abandons the save journal's copy of the new version:
  15 minutes after that copy was prepared, `obsidian_save_journal_alerts` lists
  it under `publicationsToVerify` (`publication:<planId>`, no version of it
  observed), an uncertainty to check, not a loss. Compare the note with the
  versions the save journal keeps before any other change. A
  worker that stops before dating is given back to apply by `recover` only
  (`publication_not_started_retry`), once the lock proves that nothing
  started; status never gives a plan back from a read made without the lock.
  A worker admitted before such a recover refuses under the lock, before
  dating; its apply gives the plan back to apply
  (`publication_not_started_retry`) unless the plan changed since;
- `planDigest` does not change when the application sets the dates.

**Breaking for clients that read the expected bytes in the plan.** Whenever
the application sets a date in a different second than the plan, which is
nearly always for a creation, the plan's `expectedContentSha256` (creation),
`afterSha256` and `dateRewrite.resultSha256` (replacement) name the preview,
not the published file. Read them in the receipt of the application or of a
later status (`dateRewrite.appliedAt` present): the creation's
`expectedContentSha256`, the replacement's `afterProof.details.sha256` and
`dateRewrite.resultSha256` then name the published bytes.

Plans sealed before this rule have no `datesSetAt` and keep the former
behaviour: their dates were set at the seal and are published as they are,
unless they add a creation date to a note that has none (refused, see above). A
text or frontmatter patch sealed by 4.1.0 or earlier is the exception: no server
could apply it. Its status answers `applyAllowed: false` with
`headless_markdown_plan_outdated`, and its apply is refused, the note unchanged.
Plan the same change again with a new key.
`node scripts/test-headless-dates-at-apply.mjs` checks this rule (Linux for the
publication).

### Creating new notes without Obsidian (laboratory)

This mode publishes sealed `note-create` plans while Obsidian is closed. It
creates new notes only. It never edits, moves or deletes a note.

| Variable | Value |
| --- | --- |
| `OBSIDIAN_HEADLESS_MARKDOWN_APPLY_FAMILIES` | `note-create` |
| `OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES` | Comma-separated directories where agents may create notes |
| `OBSIDIAN_HEADLESS_CREATE_PROTECTION` | `unprotected-lab` or `linux-mount`; the server refuses to start without it |
| `OBSIDIAN_HEADLESS_CREATE_STAGING_DIRECTORY` | Absolute private directory on the vault's volume, outside the vault |

**How a note is created.** In this session, `obsidian_note_create_apply` is
the only tool that can add a file to the vault. `obsidian_note_create_plan`,
`obsidian_note_create_status` (which settles a creation without any new effect
on the vault) and the read tools stay available. Every other writing tool is
hidden, and a call to one is refused with `headless_publication_create_only`.
Under the vault lock,
the server checks Sync, the date policy, the parent directory, the absence of
the name, names that Obsidian treats as the same note, the allowed directory
and the protection. It writes the sealed bytes to a private file in the staging
directory, checks all of that again, and then links the private file to the new
note name. Just before each write in the staging directory and before the link,
it checks that directory again: an ordinary directory, not a link or junction,
outside the vault and outside every allowed directory and its source, and on
Linux not shown inside the vault by another mount. Just before the link, it also
checks that the private file is still the one it wrote, with no other name;
otherwise nothing is linked. That link is its only operation on a vault path. The server never
removes, renames, truncates or opens for writing any vault path; it opens the
new note for reading only, to check it. After the link, it checks the note,
removes the private file only after confirming that it is still the file it
created, and checks the note again before it answers `committed`. Both checks
are the same: under the sealed path, the file the server linked (same device
and inode), the sealed bytes (size, modification time and SHA-256 of the
content), the same directories, and no other name in the directory that
Obsidian treats as the same note (letter case, NFC or NFD form, non-breaking
space). The journal records the path as spelled on disk, so a parent folder
named in NFD or with a non-breaking space is found again.

**What the outcome means.**

| Outcome | Meaning |
| --- | --- |
| `committed` | The note is at its sealed path. It is the file the server created, with the sealed bytes and an unchanged version, and the kernel counts exactly one name for it: the note's own. This was checked after the private name was removed, by a link count of 1 read on the note path and on its opened descriptor, both with the recorded device and inode. |
| `conflict` or `rejected` | The server made no link, and the private file it wrote, if any, has no name left: it was never written, or the server removed it from the staging directory and the kernel then reported a link count of 0 on its still-open descriptor. This covers that one file only. It does not say that the vault is unchanged: other writers (Sync, other devices, other processes) may have changed it, and a name that the private file had for a while before its removal is not excluded. |
| `failed` | The note may exist, but it is not certified. Its `refusal.reasonCode` says why: `publication_moved_after_create` or `publication_directory_moved` (published, then moved, and the kernel counts no name of the note's file that the server cannot account for), `publication_modified_before_verification`, `publication_name_collision`, `publication_unconfirmed`, `publication_removed_or_replaced`, `publication_private_file_missing` (the private file left the staging directory: the server cannot prove where it is), `publication_private_file_unidentified` (stopped before the private file's identity was recorded: the server cannot prove where that file is, if it was written), `publication_private_file_unexpected` (before any link, the file under the private name was replaced or had a second name outside the vault; it is kept), `publication_private_file_in_vault` (the private file was found in the vault by its device and inode, or, for a creation stopped before that identity was recorded, as a file holding the sealed bytes), `publication_other_name_unaccounted` (the note's file has another name that the server could not account for: outside the vault, reached through a symbolic link, or missed by the vault search; `effectProof` (`kind: headless-note-create-other-name`) gives a vault path of that file found by identity, if any, and nothing is to be removed by hand), `publication_private_file_other_name` (before any link, the private file was given another name before the server removed its private name; that name may be in the vault) or `publication_private_file_not_removed` (the private file was moved away before it could be removed). For `publication_private_file_in_vault`, `publication_private_file_other_name` and `publication_private_file_not_removed`, `effectProof` (`kind: headless-note-create-private-file`) gives the private file's name, its vault path when it is in the vault, and its SHA-256: remove it by hand. Nothing is removed from the vault. |
| `outcome_unknown` | Request status. `publication_private_cleanup_pending` means that the private file could not be removed yet (busy or access denied). `publication_unverified` means that the creation was interrupted. `publication_private_file_search_incomplete` means that a vault directory could not be read while the server looked for the private file there. |

Status settles an interrupted creation from the private journal. It never runs
the creation again and never writes to the vault. A settled idempotency key
returns its recorded outcome, even if the note was deleted since.
`committed` requires a kernel proof that the note's file has exactly one name:
after the private cleanup, the link count read on the note path and on its
opened descriptor (both with the recorded device and inode) is 1. Any other
name, wherever it is (in the vault, outside it, reached through a symbolic
link), means the answer is never `committed`. The server then searches the
vault for that name by the note's file identity (device and inode), under any
path other than the note's own, only to report it: a second name found that
way gives `publication_private_file_in_vault` with its path in `effectProof`,
whatever it is called. A name that the walk does not find (outside the vault,
behind a symbolic link, or missed because the walk is not a snapshot) gives
`failed` with `publication_other_name_unaccounted`, or
`publication_private_file_not_removed` when the private name was moved away
before the server could remove it. A file that only has the same bytes (another
inode) is never taken for the private file once its identity is recorded.

`publication_moved_after_create` requires that the server proved its link
(recorded as done) and that the kernel count is fully accounted for: the search
by identity finds the note's file under exactly one other vault path, and its
link count equals the names accounted for (that path, plus the private name
while it still holds the file). Otherwise the answer is not "moved": two other
vault names, or a name the search cannot find, give
`publication_other_name_unaccounted`; no vault name at all and no other name
counted gives `publication_removed_or_replaced`. While the link is only
recorded as started (interrupted around the link), a second name outside the
vault gives `publication_unconfirmed`, never "moved".

Before any link, `conflict` or `rejected` requires a kernel proof about the
server's own file, never a search: the server opens the private file in the
staging directory, checks that it is the recorded file (device and inode) with
a single name, removes that name, and reads the link count on the descriptor
it still holds. Only a count of 0 proves that the file has no name left on its
volume, in the vault or elsewhere, and none can be given to it again. Without
that proof (the private file is not in the staging directory, it is another
file, it gained another name, or its identity was never recorded), the answer
is `failed` or `outcome_unknown`, never `conflict` or `rejected`. The server
then walks the vault for the private file by its device/inode identity (by
name and sealed content SHA-256, up to 16 MiB, only for a creation stopped
before that identity was recorded), only to report where it was seen
(`publication_private_file_in_vault` with its path in `effectProof`). That walk
is not a snapshot: a file moved from a directory not yet read to one already
read is not seen, without any read error. Not finding the file proves nothing,
so it never leads to `rejected`. If a vault directory or entry cannot be read
during the walk, the answer stays `outcome_unknown`
(`publication_private_file_search_incomplete`) until a later status.
If Sync is running when the server checks it, before or after writing the
private file, nothing is linked and the plan stays valid: send the same apply
again once Sync is idle (`headless_markdown_sync_running_retry`).

**What the server refuses at startup.** `headless_create_protection_unset`
when no protection is set; `headless_create_protection_unavailable` for
`windows-handle`, or for `linux-mount` outside Linux;
`headless_create_protection_missing` when a `linux-mount` directory is not a
first-level mount point that the server sees, or when its mount source no
longer exists; `headless_create_staging_invalid` for a staging directory inside
the vault or inside an allowed directory, including its mount source and any
other name of it (symbolic link, junction, second bind mount), compared by
device and inode after links are resolved and before anything is created there,
or, on Linux in either mode, a staging directory that another mount shows
inside the vault (read from `/proc/self/mountinfo` as a tree; checked again
before each write in it);
`headless_create_allowed_directory_unresolved` when an allowed directory cannot
be resolved to a single directory of the vault (two names that Obsidian treats
as the same, a link, an unreadable parent), so the staging directory cannot be
checked against it (checked again before each creation);
`headless_create_source_mounted_twice` with `linux-mount` when the source of an
allowed directory, or a part of it, is mounted a second time elsewhere in the
vault (read from `/proc/self/mountinfo` as a tree, so a mount hidden by a
later mount is not counted; checked again before each creation);
and
`headless_create_staging_other_volume` when the staging directory is not on the
same volume, or Linux mount, as every allowed directory. The default staging
directory is under `%LOCALAPPDATA%` or `$XDG_STATE_HOME`, so a vault on
another drive needs `OBSIDIAN_HEADLESS_CREATE_STAGING_DIRECTORY`. Do not put it
in a folder that a sync tool copies.

**Protection.**

- `unprotected-lab` is for laboratory vaults. Another process can still move
  the note or one of its directories between the link and the check. The
  server detects it and reports "published, then moved"; it cannot prevent it.
- `linux-mount` requires each allowed directory to be a mount point at the
  first level of the vault, for example a bind mount. Moving the note or a
  subdirectory out of it then fails with `EXDEV`, and renaming the mount point
  fails with `EBUSY`. The server links through the mount source, then checks
  the note through its vault path. The staging directory must be on the mount
  that holds that source.
- `windows-handle` is reserved. This version refuses it. Windows and macOS can
  run only the laboratory mode.

**Retained Linux deployment (`linux-mount`): two containers, one UID.**

The server and Obsidian Sync run under the **same** non-root UID, in two
containers, so in separate mount and PID namespaces. The boundary comes from
what each container mounts, not from distinct UIDs. A distinct UID for Sync is
not required. With notes created `0600` by the server, a distinct UID even
stops Sync: it cannot read the note, so the note is never uploaded and every
Sync pass fails on it.

- **Server container.** Same UID as Sync; `--cap-drop ALL`,
  `no-new-privileges`, the default seccomp profile. The vault is mounted
  read-only (`ro`). Each allowed directory (for example `Agents` and `Boite`)
  is a first-level bind mount, writable, of a directory of a dedicated work
  volume. The work root (allowed-directory sources and the `0700` staging
  directory) and the server's state directory are writable. The Sync receipt
  (`OBSIDIAN_SYNC_HEARTBEAT_FILE`) is mounted read-only. Sync's configuration
  directory (account token, encryption key) is not mounted.
- **Sync container.** Same UID. The vault is writable, with each allowed
  directory mounted from the same source at the same vault path, so Sync sees
  every published note. It mounts its own configuration directory and the
  receipt directory, which its heartbeat writer updates. It does not mount the
  work root, the staging directory or the server's state.
- **Separate PID namespaces.** Never `--pid host` and never
  `--pid container:<the other one>`. Two processes of the same UID that see
  each other can read each other's files through `/proc/<pid>/root`.
- Run the effective-rights check on the live server PID (`/proc/<pid>/status`
  and `/proc/<pid>/mountinfo`): `CapEff`, `CapPrm` and `CapBnd` are zero,
  `NoNewPrivs` is 1, `Seccomp` is 2, and the mounts are as above.

What protects what. "Played" means observed in a laboratory with the real
Obsidian Sync headless client 0.0.14 (three devices on a test vault, Docker
Desktop, Linux kernel 6.18 under WSL2); "deduced" means not played.

| (a) Enforced by the system (mounts, namespaces, capabilities) | Status |
| --- | --- |
| The server cannot write, create, rename, hard-link or delete anything in the vault outside the allowed directories (`EROFS`), nor rename an allowed directory's mount point. | Played |
| The server cannot move or hard-link a note out of an allowed directory (`EROFS`: the rest of the vault is read-only). | Played |
| The server cannot write the Sync receipt (`EROFS`). | Played |
| The server cannot read Sync's configuration (not mounted). | Played |
| The server sees no Sync process and cannot reach one through `/proc/<pid>/root`. Control: a probe of the same UID placed in Sync's PID namespace reads Sync's token through `/proc/1/root`. | Played |
| `ptrace` of Sync by the server. | Refused in both namespaces on the test kernel by Yama (`ptrace_scope=1`), so the laboratory does not show what the PID namespace adds for `ptrace`; with `ptrace_scope=0`, a shared PID namespace would allow it (deduced). |
| Sync cannot see the staging directory or the server's state (not mounted). | Played |
| The server process runs with no capability, `NoNewPrivs 1`, `Seccomp 2`. | Played (live PID) |
| **Not enforced:** inside an allowed directory, the server UID can modify, replace by rename, or delete any note, including notes received from other devices; Sync then propagates the change. | Played |
| **Not enforced:** the server and Sync share a UID; a compromised process of either can do whatever the other can on the mounts they share. | Deduced |

| (b) Guaranteed only by the server code | Mechanism | Status |
| --- | --- | --- |
| Never overwrites or modifies an existing note. | The only vault operation is `link(private file, new name)`, which fails with `EEXIST` when the name exists; the private file is created with `O_CREAT|O_EXCL` (`wx`) in the staging directory; nothing in the vault is opened for writing, renamed, truncated or removed. | Played: a note created by another device and already received gives `conflict` (`headless_create_target_exists`), its bytes unchanged on every device; the system-call audit of `scripts/test-headless-note-create.mjs` |
| Never adds a name that Obsidian treats as the same note as an existing sibling (letter case, NFC or NFD). | Sibling check before and after the link. | Played: `note_name_case_collision` (case) and `headless_create_target_exists` (NFD name received from another device) |
| Never answers `conflict` or `rejected` while its private file may have a name. | Link count 0 on the private file's descriptor after its removal (see above). | Played: A4 replayed in this configuration, 0 of 16 by MCP tools and 0 of 200 races without hooks |
| Never answers `committed` unless the note held the sealed bytes, as the server's file, when checked. | The check described above. | Played: every `committed` was seen by the verifier with the sealed bytes on the server's device, then on the other devices |

**What `committed` does not cover with Obsidian Sync.** The checks in (b) see
only the local vault. A note that another device created at the same path, and
that this device has not pulled yet, is invisible to them. Played with the
headless client and the `merge` conflict strategy:

- The server's device is between two Sync passes; another device creates the
  same path and uploads it; the server creates the note (`committed`, true when
  checked). At the next pass, Sync writes the remote version into the server's
  note, in place. The server's version is lost on every device: it was never
  uploaded, so the remote holds no copy of it. Seen with the same name, with a
  name in NFD on the other device and NFC on the server's, in `Boite/`, and
  when the other device renamed another note to that path.
- Conversely, a device that created the same path while offline loses its own
  version when it reconnects, if the server's note reached the remote first.
- Two names that differ only by letter case are kept as two notes on every
  Linux device. A case-insensitive filesystem (Windows, macOS) was not tested.
- With both devices online and Sync running continuously, seven creations
  aimed within 1.5 s of the other device's write gave `conflict` (the other
  note arrived first) or `committed` followed by a normal edit from the other
  device; the window where both are new to each other was not hit.
- A later rename or deletion on another device propagates normally; status
  still returns the recorded `committed`. Re-creating a path just deleted or
  renamed on another device works once the change has reached this device.
- Notes written by two other devices during a series of creations were not
  disturbed, and every creation was `committed`.

So `committed` means "published and verified on this device at that moment",
never "kept after the next Sync pass". Creation-only does not prevent a loss
by collision when other devices can create the same paths.

**Optional copy before publication: `OBSIDIAN_HEADLESS_CREATE_SAVE_JOURNAL_DIR`.**
Absent by default; without it, nothing below applies. Set to an absolute
directory outside the vault, it makes the server keep the exact bytes of each
creation in this device's save journal, and read that copy back, before any
effect on the vault. The journal module is this repository's
`plugins/optimike-save-journal/store.cjs`; it cannot be configured.

- If the journal cannot open (for example the directory is inside the vault),
  is full, or refuses the plan, the creation is `rejected` with
  `save_journal_prepare_refused` and nothing is written. The write worker
  prepares the copy under the vault lock, once it dated the bytes; if the
  journal's answer is uncertain, the worker abandons that copy and the
  creation is `rejected` the same way: nothing is written.
- A refused preparation the journal's size limit or the free disk space
  explains ends by itself once there is room. A refusal neither explains (class `error`)
  suspends every agent write in the journal until a proof tied to the refused
  plan ends it. The server keeps the exact bytes of its own plan the journal
  refused this way (in its operation journal, up to 1 MiB each and 4 plans at
  most, with at least 1 MiB of that journal left free for its operations; a
  plan already kept is never dropped for a newer one, and a copy is forgotten
  once the journal that refused it shows its cause lifted, or after 30 days;
  another journal of the same vault never makes it forget a copy), and before its next
  preparation, under the vault lock, runs the
  journal's controlled recovery with them (proof `plan-bytes`): the cause is
  lifted with no person and no write to the vault, and the refused plan stays
  unpublished. If the server no longer has those bytes, or they differ, the
  cause stays active and the recovery marks it unattested (a copy whose digest
  is not the one recorded with it, or that is no longer stored as bytes, counts
  as differing). The server never lifts it without that proof: a person's
  decision in the journal lifts it, unless a later recovery, before a next
  preparation, finds the exact refused bytes again. Causes of
  refused captures keep their own proof (the exact version captured again).
- `obsidian_save_journal_alerts` lists these causes in `refusalCauses`:
  `active` (kind, class, `refusedAt`, plan or path, `humanDecisionNeeded`)
  and the `history` of the 10 most recently lifted, with what lifted each one
  (`liftedBy`, `proof`). A lifted cause shows its `attestation` only when a
  person lifted it, and a person's `resolution` only as a known code
  (`accepted-unattested`), any other value as `other`. The receipts of plan,
  apply and status do not change.
- A version the journal could not copy from the vault at a reconciliation (a
  refused capture) opens a notice in `losses`: `loss:0:-<number>`, with
  `suspendsAgentWrites: true`. It refuses every agent write until a person
  closes it, even once there is room again: a version may be missing from the
  journal. So does `loss:0:-999999999999`, the count of the alerts a full
  journal could not record in full. Give the room back, check the notes the
  notice names, then close it on the journal's host with the command the tool
  gives (`operatorCommand`):

  ```sh
  node plugins/optimike-save-journal/resolve.cjs ignore <journal-dir> loss:0:-1 --reason "<reason>" --vault <vault-path>
  ```

  The command asks for the `alertId` again and adds one line to its registry.
  `ignore` is the only action: the notice keeps no bytes. It refuses if one
  more refusal arrived since it was shown, and it lifts no cause: a journal
  still full, or an active `error` cause, keeps refusing agent writes. It
  does not check whether the refused version was copied since. No server tool
  closes these notices, and the command refuses an input that is not a terminal
  (a pipe, a file, no input): a person runs it in their own terminal (`ssh -t`,
  `docker exec -it`). This is a deliberate act, not an authentication: an agent
  with a shell on that host can simulate a terminal.
- The server passes no sync folders to the journal: it refuses a directory
  inside the vault, but does not detect other synced folders. Do not put the
  directory in a synced folder.
- With it, `committed` means "published and verified on this device; a copy
  is kept in this device's save journal", never "synchronized".
  `effectProof.details` gives the copy's `saveJournalPlanId` and
  `saveJournalSha256`.
- Status still returns `committed` after a Sync collision: the receipt
  does not change. The loss is signalled by a reconciliation: the server
  records in the journal what the paths of its creations (the plans it
  prepared there) hold now, then runs the journal's own loss check. A creation
  replaced, removed or renamed away since `committed` then opens a loss alert
  that names its plan (`report.planId`) and path. A move of the creation's own
  file, even one its file identity could prove, is never recorded as a move:
  the alert at the creation's path opens, keeps its bytes and stays open until
  a person handles it (Confirm deletion, Ignore); no run closes it. Equal
  content found elsewhere in the journal is shown on it, unproven
  (`identicalContentAt`, `identicalContentProven: false`), and never closes
  it. The reconciliation reads and records one watched path at a time and
  never walks the vault; one path that cannot be recorded never stops the
  others nor the loss check. `obsidian_save_journal_alerts`
  lists it, and gives back its bytes (`alertId`, `includeBytes`) with the plan's
  SHA-256. It writes the save journal only, never the vault, and runs only at
  server startup and at each `obsidian_note_create_plan` and
  `obsidian_note_create_apply` (and, while note replacements are published, at
  each `obsidian_note_replace_plan` and `obsidian_note_replace_apply`), never
  in the background and never during a read: `obsidian_note_create_status` and `obsidian_save_journal_alerts` record
  nothing. The server does not see Sync passes, so a loss after `committed`
  appears at the latest after the next of these events (startup, plan or
  apply), not when it happens. Each alerts read gives
  `serverReconciliation.last`: when and by which event (`startup`,
  `obsidian_note_create_plan`, `obsidian_note_create_apply` and, while note
  replacements are published, `obsidian_note_replace_plan` and
  `obsidian_note_replace_apply`) this server last reconciled, or `null` if not since it started; an empty list means nothing
  was found then, not that the vault was checked now. A reconciliation that
  fails is logged and reported there (`done: false`), and the answer of the
  call is unchanged. The `bound` sentence beside it is worked out at each read:
  it names the replacement events only while replacements are published at
  that moment (the test vault still marked). The description of the tool in
  `tools/list` is fixed when the server registers it and cannot follow a marker
  added or removed later without `tools/list_changed`.
- No timer runs the reconciliation, so the delay before a loss is signalled is
  the time until the next of these events. A server whose tool profile has no
  note creation (`tasks`), or whose clients neither plan nor apply one, records
  a loss at its next startup only. If such a server must signal losses, restart
  it at the interval you accept, then read `obsidian_save_journal_alerts`.
- Set, change or remove the variable only when no creation is in flight. First
  call `obsidian_note_create_status` on every plan already applied, until each
  is final: `committed`, `conflict`, `rejected` or `failed`. A creation published
  without the variable but not yet `committed` stays
  `outcome_unknown` on a server that has it: the journal holds no copy of it and
  invents none. A creation prepared with the variable stays `outcome_unknown`
  (`save_journal_publication_pending`) on a server without it, until a server
  with the same journal confirms it. In both cases the note in the vault is
  untouched and the creation is never attempted again.
- Creations `committed` before the variable was set are not watched: the journal
  has no copy of them, and signals no loss of them.
- What enters the journal from the vault (at a reconciliation, or when a
  publication is confirmed) comes only from the file that the kernel, once
  the note is open, resolves as exactly the note's real path in the vault
  (`/proc/self/fd`, checked after the open and again after the read). The
  note is opened once without following a final symbolic link; it must be a
  regular file with a single link, and its version (device, inode, size,
  mtime and ctime in nanoseconds) must not change during the read. A note
  that does not pass is skipped until the next event, never read elsewhere:
  `last.unread` counts the skipped paths, `last.unreadPaths` names the first 50
  with their reason, and `last.skipped` counts them by reason (`identity-mismatch`, `identity-unavailable`, `not-regular-file`,
  `link-count`, `too-large`, `recent-write`, `changed-while-read`,
  `unreadable`). A skip that lasts (every reason but `recent-write` and
  `changed-while-read`) is also kept in the journal, across restarts, until a
  run reads the note, finds it absent or no longer watches it (its plan was
  abandoned): each alerts read lists these paths in
  `unreadNotes` (`total`, first 50 `paths`). Such a note is not verified: a loss
  there would not be seen. It is an uncertainty, never counted as a loss, and it
  does not suspend agent writes. Give the note back its folder, type or rights,
  and the next event reads it. A publication whose note is skipped stays unconfirmed. This
  check needs Linux: on another system the identity cannot be read, every
  note is skipped (`identity-unavailable`), no loss is recorded and no
  publication is confirmed.
- Each reconciliation reads every watched note again, so its cost grows with
  the number of creations (laboratory measurement, 2 KiB notes: about 0.4 s at
  1,000 creations). The journal keeps a copy of every version it records and
  nothing is purged: about the size of the note plus 1 to 2 KiB each. At
  `maxBytes` (512 MiB by default) it refuses new creations; raise `maxBytes` in
  the journal's `settings.json` before that.
- The journal excuses the normal update of the date fields it knows: `création`
  and `modification` by default. If Frontmatter Date Manager uses other names
  (`headerCreated`, `headerUpdated`), list them in `managedDateFields` in the
  journal's `settings.json`, for example
  `{"managedDateFields": ["created_at", "updated_at"]}`. The server does not
  copy these names by itself. Without them, the normal update of a date in
  a note an agent wrote can open an alert for the old date alone: no text is
  missing. A date that goes back or disappears always alerts.
- A note changed less than 2 seconds (mtime or ctime) before a
  reconciliation is not judged at it (`recent-write`): an in-place write can
  be caught half-way. A loss that happens less than 2 seconds before an event
  is therefore recorded at the next event, not at that one; nothing is lost
  meanwhile, since the journal keeps the creation's copy and records the
  version that replaced it once judged.
  A note rewritten continually, less than 2 seconds apart, is skipped at every
  event (`recent-write`, counted): no loss is recorded for it while the
  rewriting lasts, and the versions that replace each other meanwhile are not
  read. Once a version stays 2 seconds in place, the next event reads it.
- With this variable, `obsidian_save_journal_alerts` is available, and reads
  this journal unless `MCP_SAVE_JOURNAL_DIR` names another one. A loss of a
  version the server never received (another device's version, replaced
  before it reached this device) cannot be signalled here.
- The npm package includes the journal files the server and its operator command
  load (`store.cjs`, `reader.cjs`, `resolve.cjs` and their modules), not the
  Obsidian extension itself. Up to 3.23.5 it included none: with this variable
  set, a server installed from such a package refuses every creation.

**Also required with `linux-mount`.**

- Dedicate the work volume to the allowed-directory sources and the server's
  staging directory; keep unrelated files and secrets off it. A compromised
  server can still write everything on that volume, existing notes in the
  allowed directories, its state directory (journal, caches, locks) and its
  writable temporary or log directories.
- Do not show the staging directory or an allowed directory's source inside the
  vault again through another device or layer (FUSE, overlayfs, a network or
  proxy filesystem, or another mount).
- Use private mount propagation (`rprivate`) if host mounts must not propagate
  into the containers (runtimes can default to `master:<id>`).

**What is not protected.**

- With `linux-mount`, renaming the vault itself or the mount source directory
  is not prevented, and `rm -rf` on an allowed directory deletes its files
  before it fails on the mount point.
- **Mount-detection limit.** The server inspects only `/proc/self/mountinfo` in
  its own mount namespace and matches mounts by kernel device number
  (`major:minor`). A second view of staging or an allowed directory's source
  through a different device number (for example FUSE, overlayfs, or a proxy
  filesystem) or in another mount namespace is not detected by the server;
  preventing it is an operator prerequisite above. A second view of an allowed
  directory's source is checked only with `linux-mount`, on Linux; with
  `unprotected-lab`, on any system, the server does not look for one. A
  staging directory shown inside the vault by another same-device mount is
  refused on Linux in either mode; on Windows and macOS, only links and
  junctions are looked for.
- The staging directory is checked just before each write, not held open. It is
  created non-recursively at startup only (never recreated during apply or
  status, and never through missing or symlinked parent directories). A process
  that can still replace it (same UID or root) between the check and the write
  can make the private file land in an allowed directory. The server never
  answers `conflict` or `rejected` unless the kernel reported no name left for
  its private file (see above); otherwise the answer is `failed` or
  `outcome_unknown`. Where the private file is reported
  (`publication_private_file_in_vault`) depends on a vault walk that can miss
  it; when it is missed, the answer is still `failed`
  (`publication_private_file_missing`), never `rejected`. A renamed private
  file whose content was also modified before status runs, or larger than the
  16 MiB content-hash search cap without a recorded `dev:ino` identity, cannot
  be matched by sealed SHA-256. Any process
  that shares write access to an allowed directory (or runs as the same UID or
  root) can still cause name collisions (`C6`/`C7`), subdirectory symlink swaps
  (`C9`), post-link renames out of the allowed directory (`C11`, reported as
  `publication_other_name_unaccounted` when the new name is outside the vault), or transient
  scan errors (`outcome_unknown`): those are detected afterwards, not prevented
  by the server.
- Just before the link, the server checks that the private file is still the
  one it wrote, with one name. A process that can write in the staging
  directory (same UID or root) can still replace that file or give it another
  name between this check and the link. The answer is then never `committed`: a
  second name in the vault, under the private name or any other name (found by
  device and inode), gives `publication_private_file_in_vault`, and a
  replaced file gives `failed` with `publication_private_file_missing`. A
  second name made in the vault after the link cannot be told apart from one
  made just before it, so it gives the same answer. While a creation is only
  recorded as linking (interrupted around the link), a second name in the
  vault is reported the same way, never as published then moved. In that
  last case the replacing file may be the one linked at the sealed path: read
  the path before planning again.
- A private file can stay outside the vault, in the staging directory, when
  that directory was moved aside and put back during a creation. The answer is
  then `failed` or `outcome_unknown`, and the server does not remove such a
  file later. Its name is `create-<uuid>.tmp`; remove it by hand once no
  creation is in progress.
- `committed` describes the note at the last check, made after the private
  file is removed (after an interruption, when status settles the creation).
  A change after that check, such as an edit, a move or a sibling name that
  Obsidian confuses with the note, is not detected: it is a later change to an
  existing note. The check reads the file, then its directories, then the
  names beside it. A change made during that check and undone before the
  matching read ends is not detected either.
- The confinement laboratory (`scripts/headless-create-confinement/`) is not
  an independent qualification. Its judge trusts `results.json`, which is
  written inside the container under test; a raw fact missing from a row
  passes; the host inventory (`work-after.txt`) is not compared with the
  declared effects; a race whose racer ran without hitting the creation's
  window counts as prevented; and the effective-rights check is lenient. Its
  `QUALIFIED` therefore means that the run agrees with `expected.json` as
  reported from inside the container, not that an independent verifier
  observed it. See the laboratory's
  [README](../scripts/headless-create-confinement/README.md).
- No real host has been qualified. The evidence comes from Docker Desktop with
  a Linux kernel under WSL2 and from the CI runners.
- The kernel link-count proof (`conflict`, `rejected`, the search for another
  name of the note's file) assumes a local filesystem that reports link counts
  and device/inode identities coherently. Network filesystems and FUSE, where
  these values can come from a cache, are not covered.
- R2 cannot undo a creation. Remove an unwanted note by hand or in Obsidian.
- On Windows, the new directory entry is not flushed with the directory
  (Windows refuses it); it relies on the NTFS journal.
- The vault lock lives under the home directory of the operating system
  account, in `AppData\Local\optimike-mcp\headless` on Windows and
  `~/.local/state/optimike-mcp/headless` elsewhere. It ignores `LOCALAPPDATA`
  and `XDG_STATE_HOME`, so all instances of one account share one lock per
  vault. Two instances run by different accounts do not share it. An account
  without a passwd entry, such as a container started with an unmapped UID,
  uses `HOME`. A container with a read-only root filesystem must mount that
  directory as writable.

`node scripts/test-headless-note-create.mjs` runs this mode on a synthetic
vault, with an interruption at each step and an audit of every system call that
names a vault path.

### Replacing a note without Obsidian (laboratory, Linux)

Off by default. With `note-replace` in `OBSIDIAN_HEADLESS_MARKDOWN_PLAN_FAMILIES`
and `OBSIDIAN_HEADLESS_MARKDOWN_APPLY_FAMILIES`, and its directory in
`OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES`, the server publishes
`obsidian_note_replace_apply` and `obsidian_note_replace_recover` for complete
replacements of existing notes, on Linux only (`renameat2` exchange). It needs:

- `OBSIDIAN_HEADLESS_CREATE_SAVE_JOURNAL_DIR`, or the server refuses to start
  (`headless_replace_save_journal_unset`). The save journal keeps both
  versions before the effect; recovery removes a staging file only after the
  save journal reads its exact bytes back, and keeps it otherwise.
- An authorized vault: either the vault whose identity the server's
  configuration names (see "Authorizing one vault by its identity" below), or a
  test vault. A test vault's root holds `.optimike-headless-test-vault`,
  containing the identity the server computes for that vault (`vaultIdentity` in
  `dist/services/operations/filesystemVaultIdentity.js`: path, device, inode,
  birth time). A copy in another vault does not match: the tools are not
  published, and the worker refuses (`headless_replace_vault_unmarked`).
- The worker state (`$LOCALAPPDATA`, else `$XDG_STATE_HOME`, else
  `~/.local/state`, then `optimike-mcp/headless`) on a persistent volume, never
  in a container layer: it holds the reservation recovery settles. If it is
  lost, the staging file of an interrupted replacement (`.optimike-<uuid>.tmp`
  next to the note) is never removed, and each startup lists it on stderr.

`obsidian_note_replace_status` only reads. After a lost response or a stopped
worker, `obsidian_note_replace_recover` settles the replacement without writing
the note again. A receipt that keeps a file names it in `refusal.keptFile`.

A replacement overwritten or removed after `committed`, for example by Sync,
opens a loss alert naming its plan through the reconciliation of creations
above. It runs at startup, at each `obsidian_note_replace_plan` (after the
plan, whether it succeeds or not) and at each `obsidian_note_replace_apply`
(before the apply, never after it), never at `obsidian_note_replace_status`
or `obsidian_note_replace_recover`. It writes the save journal only, never the
vault, and never changes the answer of the call. Without published
replacements (the default, plans only, or a vault that is not authorized), neither
tool reconciles and the description of `obsidian_save_journal_alerts` is
unchanged.

A version another writer saves between the last check and the exchange leaves
the note. The plan then settles `conflict` with `displaced_version_kept`, and
the save journal opens a loss alert on that version, not on the agent's: at the
apply, or at the recovery when the worker stopped right after the exchange.
`obsidian_save_journal_alerts` lists it under `losses`
(`reasonCode: displaced-by-agent-write`; `report.displacedByPlanId` names the
plan whose exchange took it out, whoever settles that plan), gives its
exact bytes back with `includeBytes`, and keeps it open until a person closes it
(`resolve.cjs ignore` or `restored`). No alert opens when the displaced bytes
are the ones the plan published, or when the note holds them again at that
moment.

While the save journal cannot record the version and its alert (journal locked
for more than 5 seconds, unreadable, full, on a full disk, or not the one that
prepared the plan), nothing is settled. The plan stays `outcome_unknown` with
`displaced_version_kept_on_disk`, and the file named by `refusal.keptFile` is
the only copy to rely on: neither it nor the note is changed. Every other note
replacement is refused before any effect with
`headless_replace_previous_unsettled`. Once the journal works again,
`obsidian_note_replace_recover`, the next replacement or a restart records the
version, opens its one alert and settles the plan as above. A journal that
reached `maxBytes` also opens its refused-capture alert, which names the note
and suspends agent writes until a person closes it; a locked journal or a full
disk may hold no alert until then, and only the receipt and the listing at
startup (stderr) name the file.

If someone removes or moves that file before the version is recorded, the
server cannot tell what it held. When the note still holds the plan's version,
the plan settles `conflict` with `displaced_file_missing`, never `committed`. No
loss alert opens, but the publication stays listed under `publicationsToVerify`.
The server marks its own removals durably before making them, so a stop right
after one still ends `committed`. One narrow case escapes this rule: the server
stops between that mark and the removal, a program that still held the old note
open then writes into the file, and someone removes the file before the server
settles the plan. The plan then ends `committed`, with no alert.

If the journal that prepared the plan is lost for good, note replacements stay
refused: no tool lifts the reservation, and putting the journal back is the
first choice. The only other way out is manual. Without that journal, the
displaced version will never have an alert:

1. Call `obsidian_note_replace_recover` first: it names the file in
   `refusal.keptFile`, which `status` can omit after a restart. When no version
   was displaced, only the startup listing (stderr) names it. Copy that file
   outside the vault, check the copy byte for byte, and compare it with the note.
2. Point the server at a new, empty save journal directory, then restart it.
3. Move the kept file out of the vault. Your copy is then the only one.
4. Call `obsidian_note_replace_recover`, restart, or apply another replacement:
   the plan settles as a conflict and replacements start again. Put the
   displaced text back by hand if it is the right one. Nothing else tells the
   person who wrote it: give them your copy.

A creation cannot displace a version: it publishes with one `link`, which fails
when the name exists.

Known limits, not closed. Before removing a staging file, the server re-reads its
bytes to check them, and the file can change between the opening of that re-read
and the `unlink`. The window exists on recovery and also on apply, right after
the exchange. A writer that held the note open by descriptor before the exchange
then writes into the staging file, which now holds the displaced note: what it
writes after the re-read, or after the removal, is lost unseen. Only a race can
show it. On apply, after the exchange, the result of that removal is also not
read: a staging file kept because it changed stays on disk but appears in no
receipt; only the listing at startup (stderr) names it. If the note became a
folder or its parent folder was renamed after an interrupted exchange, the plan
stays `outcome_unknown` and no alert opens until the note's path is back. Until
then, replacements of other notes are blocked too, and they answer
`outcome_unknown` with `publication_unverified` although those notes were not
touched: put the renamed folder back, then call
`obsidian_note_replace_recover`. After a restart, `obsidian_note_replace_status`
can also answer `publication_unverified` without `keptFile` until
`obsidian_note_replace_recover` has run.

#### Changing part of a note without Obsidian (laboratory, Linux)

Off by default. Two more families of
`OBSIDIAN_HEADLESS_MARKDOWN_APPLY_FAMILIES` publish a targeted change of an
existing note, so that an agent does not send a whole note back to change one
line. Each is named on its own, also in
`OBSIDIAN_HEADLESS_MARKDOWN_PLAN_FAMILIES`:

| Family | Tools published | Change |
| --- | --- | --- |
| `text-patch` | `obsidian_text_patch_apply`, `obsidian_text_patch_recover` | The body |
| `frontmatter-patch` | `obsidian_frontmatter_patch_apply`, `obsidian_frontmatter_patch_recover` | The properties |

Without Obsidian, only an ordinary checkbox can be ticked: see
[Ticking a task](governed-text-patch-p4.md#ticking-a-task).

A text patch that also carries `frontmatterOperations` needs both families. With
one of them only, its plan has `applyAllowed: false` and its apply is refused
with `headless_markdown_plan_forbidden`, without any effect.

The plan seals the complete next version of the note, and the server publishes
it exactly as a replacement: everything above applies, with the same settings
(allowed directories, Sync receipt, save journal, authorized vault, worker
state), the same atomic exchange, the same refusals, and the same recovery by
the family's own `recover` tool. So:

- a note that changed since the plan is refused before any effect
  (`headless_markdown_seal_basis`), even when the change is elsewhere in the
  note: read it and plan again;
- outside the lines the patch names and the date fields the application sets,
  the published bytes are those of the note (line endings, decomposed accents,
  other properties as written, missing final line break);
- a second apply of the same plan changes nothing;
- the limits of a replacement remain: Linux only, and the note is at most 2 MiB
  before and after. `MCP_GUARDED_MAX_WRITE_CHARS` (100,000 by default) counts the
  whole note after the change, not the size of the patch: a longer note is
  refused at the plan with `write_content_too_large`;
- the reconciliation described above for `obsidian_note_replace_plan` and
  `obsidian_note_replace_apply` also runs at the plan and apply of each published
  patch family.

A configuration that already named `text-patch` or `frontmatter-patch` in
`OBSIDIAN_HEADLESS_MARKDOWN_APPLY_FAMILIES` published nothing for them up to
4.1.0. It now publishes them, and the server refuses to start without the save
journal: remove the names to keep patches at the plan.

`node scripts/test-headless-targeted-patch-publication.mjs` checks these families
on a synthetic vault, with a stop at each step of the publication (Linux).

#### Authorizing one vault by its identity

`OBSIDIAN_HEADLESS_REPLACE_VAULT_IDENTITY` names the one vault where this
server may publish note replacements and patches without the test vault marker. It is empty
by default. When it is set, it decides alone: the marker is ignored. It lives in
the server's configuration, so nothing that writes in the vault can grant it,
and a copy of the vault does not carry it.

Compute the identity with a command that only reads, as the server's account,
in the server's environment (same container, same `OBSIDIAN_VAULT`), from the
installation directory:

```bash
node --input-type=module -e 'const { realpathSync } = await import("node:fs"); const { vaultIdentity } = await import("./dist/services/operations/filesystemVaultIdentity.js"); console.log(vaultIdentity(realpathSync.native(process.env.OBSIDIAN_VAULT)))'
```

Copy its 64 characters into the setting. The server never prints the identity
or the vault's path at startup.

With the setting and `note-replace`, `text-patch` or `frontmatter-patch`
published, the server refuses to start unless all of these hold. These checks write nothing in the vault:

| Checked at startup | Reason of the refusal |
| --- | --- |
| The setting is empty or a well-formed identity | `headless_replace_vault_identity_invalid` |
| It is this vault's identity | `headless_replace_vault_identity_mismatch` |
| The allowed directories are named | `headless_replace_directories_unset` |
| The Sync receipt and its maximum age are configured | `headless_replace_sync_receipt_unset` |
| The save journal is configured | `headless_replace_save_journal_unset` |
| It opens and accepts a write | `headless_replace_save_journal_unavailable` |
| The system has the native exchange call (Linux `renameat2`) | `headless_atomic_exchange_unavailable` |

The start does not prove that the vault's filesystem can exchange two files. The
first replacement does, or is refused with
`headless_atomic_exchange_unavailable`: the note is not changed and no file is
left in the vault. Every later one is refused the same way. A filesystem that
answers with another error, such as a permission error, leaves the result
unknown and a staging file next to the note, which is not changed: `recover` or
a restart settles it. After enabling the setting, make a first replacement on a
note without value.

Two conditions do not prevent the start, but refuse each write while they last:
a stale Sync receipt, and a saturated save journal. The server then starts,
settles an interrupted replacement, and `obsidian_save_journal_alerts` shows
what a person has to close.

The identity covers the vault's path, device number, inode and birth time. A
moved vault, one restored into a new directory, or a disk that comes back under
another device number, has another identity, and the server refuses to start
until a person computes it again. Restarting or recreating a container over the same mount keeps it. A
restart of the machine or of the virtual machine can change the device number.
Before relying on the setting, run the command above and
`stat -c '%d %i %W' "$OBSIDIAN_VAULT"` before and after a full restart, and
compare. The worker state is named after the same identity: if it changes,
earlier interrupted operations are not found again.

To stop publishing replacements, empty this setting only, and restart. The tools
disappear. Keep the family names and both directory lists until a start prints no
`headless_replace_unsettled`. That line means a replacement was interrupted
just before: it is neither written nor settled, the line names the file kept
next to the note, and the save journal still holds the version before and the
replacement. Put the setting back and restart to settle it without writing the
note again, then empty the setting once more. After a start without that line,
remove those families from both family lists. When no family is left in either
list, no start can print it. While the authorization is removed, a call to
`obsidian_note_replace_apply` or `obsidian_note_replace_recover` (or those of a
patch family) may answer that the tool requires Obsidian Desktop: opening Obsidian does not settle that
replacement. Restore the authorization and restart the server.

#### Reverting a note to a save journal version

There is no dedicated revert tool. A revert is an ordinary governed
replacement whose content is a version the save journal kept:

1. Read the exact bytes of the chosen version from the save journal
   (`reader.cjs get <journal-dir> <sha256>`; for the copy kept by an alert,
   `obsidian_save_journal_alerts` with `alertId` and `includeBytes`) and keep
   its SHA-256: it names the target.
2. In those bytes, replace the lines of the date policy's fields (the
   Frontmatter Date Manager `headerCreated` and `headerUpdated`, and the
   last-viewed field when it is enabled) with the same lines of the current
   note. The planner refuses any other value for these fields
   (`headless_markdown_plan_protected_key`): the journal bytes sent as they are
   are refused whenever their dates differ from the current note's. The keys
   of `MCP_PROTECTED_FRONTMATTER_KEYS` follow the same rule, so a version whose
   protected property differs from the current note cannot be restored this
   way.
3. Plan with `obsidian_note_replace_plan` (`expectedBeforeSha256` of the
   current note), then apply.

The contract of the result:

- the body and every other frontmatter property are those of the chosen
  version, byte for byte;
- the creation field keeps its current value, and stays absent when the current
  note has none;
- the modification field takes the server's time at the application, if the
  date policy dates this change (a changed body, or a changed frontmatter in
  `frontmatter` or `both` hash mode, and `minSecondsBetweenSaves` elapsed since
  the current value, both judged at the application); otherwise it keeps its
  current value. A plan applied long after it was sealed is dated when it is
  applied, not when it was planned;
- line endings and BOM follow the current note. A version with other line
  endings does not come back byte for byte, and the receipt says so
  (`unchangedOtherwise: false`).

A revert therefore never gives back the exact bytes of a version whose date
fields differ from the current note: "byte for byte" holds outside the lines
of the date fields only. The save journal keeps the exact bytes of every
version.

Every receipt of a note replacement sealed without Obsidian
(`obsidian_note_replace_plan`, `_status`, `_apply`, `_recover`; compact and
detailed) carries `dateRewrite`:

| Field | Meaning |
| --- | --- |
| `requestedSha256` | SHA-256 of `nextContent` as sent: the chosen version with the current date lines |
| `resultSha256` | Until the plan is `committed`, SHA-256 of the sealed preview. Once `committed` (`appliedAt` present), SHA-256 of the bytes the worker published, the file on disk (equal to `afterProof.details.sha256`) |
| `rewrittenFields` | Exact list of the date fields whose value differs between `nextContent` and that result, as spelled in the result; empty when none does |
| `unchangedOtherwise` | `true` only when `nextContent` and that result are byte-identical outside the lines of the date fields |
| `datesSetAt` | `"apply"`: the seal leaves the date values to the application. Absent on plans sealed before this rule, which publish their sealed bytes as they are |
| `appliedAt` | When the write worker set the date values under the vault lock (ISO 8601, server time); present once `committed`, absent while the receipt shows the preview |

The receipt does not name the chosen version: the server does not read the
save journal when it plans. The caller keeps that SHA-256 and checks that the
journal bytes and `nextContent` differ only in the lines of the date fields;
`dateRewrite` covers the step from `nextContent` to the result. Plans sealed
before this field existed have no `dateRewrite`.

`node scripts/test-headless-revert-contract.mjs` checks this contract on a
synthetic vault.

## Opt-in note timestamp provenance

Set `OBSIDIAN_HEADLESS_NOTE_STAT_PROVENANCE=true` on the server to enable
verified filesystem statistics for `obsidian_read_note` in a `headless-*` mode.
The default is `false`. A JSON read (cache route only) or a Markdown read with
`includeStat: true` then verifies the cache-matched note against disk. If that observation fails,
the read returns a service-unavailable error.

`stats.modifiedTime` comes from the observed filesystem mtime. Numeric
`content.stat.ctime` reports the local birthtime, falling back to filesystem
change time when the birthtime is zero, on Windows too: only direct reads and
search trust a Windows epoch birthtime. `statProvenance` identifies it as
local-only because Sync replicas can have different birthtimes.

`stats.createdTime` uses an eligible Frontmatter Date Manager creation property
with minute or second precision, in direct reads and on the cache route alike. Set `OPTIMIKE_VAULT_TIMEZONE` and the process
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
  stop words or single letters. It accepts sentence punctuation that Obsidian's
  query language does not interpret, `, . ; ! ? …` and the quotation marks
  `« » “ ” ‘ ’`, with ordinary or no-break spaces, and ranks such a question
  like the same words without punctuation. A query made only of punctuation
  returns `headless_search_no_indexable_terms`. Other symbols, such as `#`,
  `*`, `&`, `|` or `@`, stay refused, and an operator next to punctuation, as
  in `“-word”`, `word OR?` or `‘NOT’`, is still an operator. An apostrophe
  inside a word, as in `l’éclair`, stays part of the word; at the edge of a
  word, `’` and `'` are quotation marks. Hybrid ranking sends the
  query unchanged to the semantic encoder. Equal scores sort by path. A match count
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
  preserves an older version's size, birthtime, modification time and change
  time (possible on Windows) can leave stale text eligible for reuse for up to
  60 seconds from the read.
  When a note or folder changes during the search, including a folder date moved
  by Obsidian Sync, the server scans once more within the same 30 seconds. If
  that scan also meets a change, the search returns
  `headless_search_snapshot_changed`. A cancelled search is not scanned again.
  Notes are observed individually
  and can be behind Obsidian Sync. Stable pagination assumes unchanged content,
  paths and date filters between calls.
- Search `createdTime` uses the same local creation-time observation as a direct
  note read. It uses the filesystem birthtime, including the Unix epoch on
  Windows, and falls back to the change time when birthtime is unavailable.
  `modifiedTime` uses the filesystem modification time. If either timestamp is
  outside the supported date range, both fields for that result show `N/A`.
  `OBSIDIAN_HEADLESS_NOTE_STAT_PROVENANCE` applies to note reads, so search
  continues to report filesystem dates when that option is enabled.
- When a request uses cached text, including for counts and empty results,
  `headlessRead.freshness` is `"cached"`. `maxCacheAgeSeconds` gives the
  greatest age at reuse, rounded up to seconds. With
  `OBSIDIAN_HEADLESS_READ_PROVENANCE=true`, `provenance.observedAt` reports
  the oldest reused observation in epoch milliseconds and
  `provenance.partial` is `true`. Searches that read all selected notes in
  the current request retain `headlessRead.freshness: "local-disk"`. Pass
  `freshRead: true` to reread the selected notes from local disk in either
  exact or ranked mode.
- The size preflight allows up to 50,000 visible entries, 128 MiB of Markdown
  per scope and 16 MiB per note. The page limit is 500 results and detailed
  snippets are capped at 256 Ki characters. A search has a 30-second deadline,
  counted from its admission, and regex evaluation has a separate one-second budget across batches of up
  to 4 Mi UTF-16 code units, or one whole note if larger. Two searches can run
  concurrently. Each worker caches up to 128 MiB of Markdown file bytes. Ranked
  searches store per-note indexes in a compact packed UTF-8 representation
  (one `ArrayBuffer` per non-empty note with sorted unique keys, byte offsets
  and uint32 counts; empty notes share a zero-allocation singleton), replacing
  per-note JavaScript `Map` instances and duplicated string keys. The primary
  worker, which a search takes whenever it is free, keeps a 256 MiB estimated
  budget for reusable compact ranked indexes by default.
  `OBSIDIAN_HEADLESS_LEXICAL_CACHE_MAX_MB` (an integer from 16 to 1,024, at
  most four digits; unset keeps 256) adjusts the primary worker's retained
  index budget; compact indexes live in external `ArrayBuffer` memory outside
  the V8 heap (fixed at 640 MiB), so a worker's total memory envelope can reach
  its V8 heap plus retained cache budget plus the per-request guard. An invalid
  value stops startup with `lexical_cache_budget_invalid`, without echoing the
  value. The overflow worker, used only while two searches overlap, keeps up
  to 16 MiB (capped at the primary budget), so overlapping searches do not
  double the retained indexes. A search that finds the primary worker busy
  first waits for it: up to 4 seconds behind a search of a warm worker, up to
  20 seconds behind the first search of a new worker, which a cold overflow
  worker could only repeat. Only then does it take the overflow worker, which
  reads and tokenizes its whole scope next to the primary one. The wait counts
  toward the 30-second deadline. When an index does not fit, the worker first
  releases the indexes of the least recently used notes outside the running
  search and keeps their text. A search never evicts the indexes of its own
  notes: a scope above the cache budget reuses the part already cached and
  retokenizes the rest. A single search whose live compact indexes exceed the
  per-request memory guard (at least 128 MiB, or the configured cache budget
  when higher) fails closed with `headless_search_budget` instead of risking a
  worker out-of-memory error. Results do not depend on the cache. Active scans and
  regex evaluation also need working memory. Excess requests receive
  `headless_search_busy`. A deadline, MCP cancellation or HTTP disconnect stops
  the scan and preserves completed reads for an immediate retry. A worker that
  fails to stop within 1.5 seconds is terminated. An idle worker stops and
  releases its caches, retained indexes included: the primary worker after
  60 seconds without a search, the overflow worker after 10 seconds. A search
  that held the overflow worker only while waiting, then took the primary
  worker or was cancelled, does not restart that delay.
  `OBSIDIAN_HEADLESS_SEARCH_IDLE_SECONDS` (an integer from 60 to 3,600, at
  most four digits; unset keeps 60) lengthens the delay of the primary worker and of the hybrid
  semantic worker; an invalid value stops startup with
  `headless_search_idle_invalid`, without echoing the value. No
  worker stops for inactivity while a search runs; a worker whose delay ends
  during a search on the other worker stops once no search is running. A
  search that follows more than this delay of inactivity therefore
  retokenizes its scope.

### Freshness of `smart_semantic_search`

In both `live` and `headless-readonly`, this tool ranks the vectors stored by Smart Connections. With Desktop closed, the query encoder can remain available while document vectors retain their previous values.

- `indexFreshness.latestVectorAt` is the latest recorded UTC vector timestamp in the loaded note index, including sections when requested. `storeModifiedAt` is the latest modification of the observed store files. A recent store write alone cannot establish that all vectors are current.
- `indexFreshness.staleNotes` is a timestamp-based lower bound (`staleNotesBasis: "mtime_lower_bound"`). It counts authorized indexed Markdown files modified **more than one second** after their note vector (excluding hidden, MCP-excluded, non-Markdown, linked or invalid paths). Same-second edits and edits with a restored timestamp can escape the count. Touching a file can add it to the count even if the text is unchanged. The block includes the model, `indexedNotes`, the method and the end of the count (`countedAt`). Missing authorized files (`missingNotes`) and indeterminate comparisons (`unknownNotes`) have separate counts. Searches share a Markdown count for up to 60 seconds from the start of its observation, independently of the vector-cache TTL. A new vector snapshot or a shared inventory revision causes a new count. External edits can appear at expiry if the inventory has yet to record them. `timings_ms.index_freshness` measures time spent obtaining the summary.
- Each Smart Connections hit reports `vector_provenance` (store, store-relative vector file and recorded model fingerprint), `vector_freshness` and `vector_compatibility`. V3 vector files (`smart_sources/<fingerprint>`, `smart_blocks/<fingerprint>`) contain no note names. In legacy stores, `vector_provenance.file` returns only generic store filenames (such as `vectors.json`) or filenames derived from the returned note's own path; unrelated filenames are redacted to their subdirectory (or `null` at the store root) so excluded or hidden note names are never disclosed.
- Every queried response includes `freshness_basis: "smart_connections_read_hash32_low_byte"`. A matching recorded read hash is required for `read_hash_match_unverified`, and a modification time more than one second newer than `vector_at` downgrades a hash match to `unknown`. A hash mismatch gives `stale`, and missing or inconclusive evidence gives `unknown`. A section is `read_hash_match_unverified` when both the section and whole-note hashes match and neither match is downgraded by its timestamp. A completed section lookup with no matching range gives `stale`. Other cases, including a matching section range with a changed whole note or a lookup stopped by the budget, give `unknown`. `read_hash_match_unverified` records a matching Smart Connections 32-bit read hash with no observed timestamp more than one second newer than the vector. It is the strongest freshness signal available, **not** a verification of the stored vector itself: no receipt ties the stored vector to the current text, so a vector computed on another input still carries this label. No Smart Connections hit is ever labelled plain `fresh`. Hybrid ranking over a pinned generation keeps its own basis (`hybridSearch.freshness`: `sha256` or `approximate`). The hash uses only the low byte of each UTF-16 code unit, so replacing `中` (U+4E2D) with `札` (U+672D) always leaves the hash unchanged. An observed timestamp more than one second newer than the vector still downgrades a match to `unknown`.
- `vector_compatibility` and `compatibility_basis` report encoder compatibility together with what it rests on. A copyable setting never attests it (`SMART_ENV_QUERY_FINGERPRINT` remains reserved for pinned external semantic generations and never excludes or attests Smart Connections vectors), and no basis is a cryptographic proof. Sources in order of strength: (1) `canary_vector_match`: with `SMART_ENV_COMPATIBILITY_CANARY=true`, the server can re-encode the document input for one authorized note whose recorded read hash matches and whose observed timestamp does not veto the match. On a recognized BitNet bridge it requests document encoding explicitly. Other supported canary paths use the selected embedder's generic call with document input. A cosine of at least 0.995 yields `canary_vector_match`; a lower cosine can exclude candidates tied to the same store record with `canary_vector_mismatch`. The verdict may be reused while cached; (2) `encoder_health_fingerprint`: metadata declared by the active Ollama-compatible encoder on `GET /health` yield the stored model fingerprint, using zero if `max_tokens` is absent. This is a configuration match declared by the encoder, not a measurement: on bridges that encode queries and documents on separate devices or weight files (for example CPU and GPU), nothing measures that both paths produce the same vector space; (3) `builtin_profile_fingerprint`: the stored fingerprint matches the built-in Transformers profile and observed query dimension; otherwise `compatibility_basis: "unverified"` and `vector_compatibility: "unknown"`. These checks do not compare the query and document vector spaces. The response-level `compatibility_basis` is the strongest observed among returned hits. Equivalent model labels (such as Ollama `model:latest` and `model`) normalize to the same name. The other compatibility checks still apply. The tool excludes candidates that fail its compatibility checks before ranking (`dimension_mismatch`, `provider_mismatch`, `model_mismatch`, `max_tokens_mismatch`, `fingerprint_mismatch`, `canary_vector_mismatch`) and counts them in `incompatible_vectors_excluded` (covering authorized, filter-matching candidates only, including vectors of another dimension). Partial exclusions report `incompatible_exclusion_reasons` and `compatibility_warning` naming the count, reasons and text-search complement; when all matching candidates are excluded, the tool refuses with `SERVICE_UNAVAILABLE` and `reasonCode: "semantic_vectors_incompatible"`, pointing to text search instead of returning an empty list.
- `result_freshness` counts returned hits by status (`read_hash_match_unverified`, `stale`, `unknown`). When any hit is stale or unknown, `freshness_warning` tells clients to verify the current note or complement semantic results with text search.
- Every hit includes `vector_at`, `changed_since_vector` and `change_method`. Notes compare the current text's 32-bit hash to the vector's `read_hash`. When the hashes match and the file is more than one second newer than the vector, the comparison is inconclusive (`null`, `read_hash_match_mtime_newer`). With timestamps alone, only a file beyond that threshold produces a positive change signal. A note snippet with a different hash carries `snippet_freshness: "current_text_changed_since_vector"`.
- Sections compare the indexed or relocated lines. The independent `note_changed_since_vector`, `note_vector_at` and `note_change_method` describe the whole note. The section lines can still be located after an edit elsewhere in the note, while `vector_freshness` stays `unknown` (inconclusive) and triggers `freshness_warning`.
- In every mode (including `live`), each result is a note that a direct note read would serve. Before the final `top_k`, the tool withholds indexed paths that are not existing Markdown notes inside the vault: dot-prefixed or MCP-excluded paths (defaults and `OBSIDIAN_VAULT_EXCLUDE_PATTERNS`, normalized with NFC and non-breaking spaces), symbolic links, junctions and hard links, absolute, `file:` or `..` paths, other file types (including `.canvas`, even though `live` mode reads Canvas files), deleted files, and notes whose read fails or whose identity changes during the read. Linked files never supply snippets. Lower-ranked notes take the freed ranks. Withheld candidate counts are logged only on the server and are never returned to the client; withheld paths, titles and text are never returned. An unreadable vault fails the search with `semantic_vault_unavailable`. Without a Smart Connections store (`SMART_ENV_DIR` unset, or a store without usable vectors), the search refuses with `SERVICE_UNAVAILABLE` and `reasonCode: "semantic_index_unavailable"`, whose message names what is missing; with `SMART_ENV_DIR` unset it adds `retryable: false`.
- `folders` matches whole path segments (`Projects` covers `Projects/a.md`, not `ProjectsOld/a.md`) with vault path identity normalization (NFC and non-breaking spaces).
- With `with_snippets: false`, a file above the 16 MiB direct-read limit is skipped when checking its text, yielding `change_method: "unavailable"`.

`freshness: "approximate"` identifies a dated observation. Smart Connections' `hash32` uses only the low byte of each UTF-16 code unit. Replacing `i` (U+0069) with `ũ` (U+0169), for example, leaves the hash unchanged. A collision can still go undetected when timestamps do not signal the edit. Unknown timestamps or comparisons are `null`. Search errors include `error.details.indexFreshness.status: "unavailable"` and continue to carry `indexFreshness.freshness: "unavailable"`.

### Optional hybrid ranking

`obsidian_runtime_status` describes two separate stores. `semanticCache` is the
Smart Connections cache read by `smart_semantic_search`; without Obsidian it is
usually not configured, and `sharedCache.dbSemanticVectorCount` is then `0`.
`headlessSearch.semanticIndex.configured` tells only that the setting naming the
separate index of hybrid ranking is present, not that the index exists or works.
When hybrid ranking is enabled, `hybridSearch` reports that in each ranked search
answer.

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
hit has zero lexical matches. `hybridSearch` reports the generation used
(`generationId`, the build time its producer recorded in `generationBuiltAt`, and
its age in whole seconds at the reply in `generationAgeSeconds`), or
reports lexical fallback and its reason. Every hybrid response also carries
`hybridSearch.coverage`: `indexedNotes`, `indexedSections`, `candidateNotes`,
`coveragePercent` (rounded down to a tenth), `minCoveragePercent` (the threshold
in force, `SMART_ENV_GENERATION_MIN_COVERAGE_PERCENT`), `defaultMinCoveragePercent`,
`excludedNotes` (distinct notes per exclusion reason, from the producer's `skipped`
list, counts only and never paths; section entries are not notes) and
`unexplainedExcludedNotes` (`candidateNotes - indexedNotes` minus the explained
exclusions, always present, never clamped). `skipped` is read for display only:
if it is absent or malformed, `excludedNotes` is absent, the whole gap is
unexplained and admission is unchanged. A generation that covers fewer notes than the
threshold is refused with `reasonCode: semantic_coverage_insufficient`, the same
`coverage` object and the `generationId`, `generationBuiltAt` and
`generationAgeSeconds` of the refused generation (the age is measured when the
reply is returned). A refusal remembered while a newer generation loads is served
as the refusal of its own generation, never as the current one. Other validation
failures keep a generic reason. A still-loading generation or encoder
ordinarily reports `slow`. Semantic evidence is checked against the observed Markdown,
which may be cached as described by `headlessRead`. A generation change during
the request discards its semantic results. A separate worker keeps one validated
generation for up to 60 seconds of hybrid inactivity, or
`OBSIDIAN_HEADLESS_SEARCH_IDLE_SECONDS`. Index loading runs
alongside the lexical scan. If the index is still loading when the scan
finishes, search returns lexical results with `slow` or the last known failure.
The readiness check and query encoder have up to 150 ms of additional grace per
request, even when the search scans again after a vault change.
The loader accepts at most 160 MiB of vectors, 48 MiB of generation metadata,
4,096 dimensions and 60,000 vector rows, and the hybrid search worker runs with
a 256 MiB old-generation heap limit. `SMART_ENV_GENERATION_MAX_ROWS` (an integer
from 1 to 88,000) changes the row limit and
`OBSIDIAN_HEADLESS_HYBRID_SEARCH_HEAP_MB` (an integer from 256 to 1,024) the
heap limit; the byte and dimension limits do not change. A row limit above
60,000 requires a heap of at least 640 MiB. An invalid value or combination
stops the server at startup with `semantic_budget_invalid`, which names the
setting and its bounds, never the value. A generation over a limit returns
lexical results with `semanticStatus: "unavailable"` and the reason
`The external semantic generation exceeds the hybrid search memory budget.`
It stays refused until its identity changes.
With the local e5-small query encoder and a 640 MiB heap, on Windows and in a
Linux container, generations of 73,000
and 88,000 rows were served cold, warm and after a generation change; the
worker heap stayed below 340 MiB. Vectors live outside the V8 heap and the
encoder's native memory is not counted in it: size the host or container from
the process resident memory, not from the heap setting.

On Windows 11 (Node 24), a separate test used 8,832 notes, a 59,462-row
generation, the local multilingual-e5-small encoder and a 640 MiB semantic
worker heap limit. With the primary lexical worker idle timeout set to
60 seconds, the server process peaked at 1,572 MiB for sequential searches
and 2,002 MiB for two overlapping hybrid searches (Windows
`PeakWorkingSet64`, including startup). The primary lexical worker and the
semantic worker can both retain memory during a minute of inactivity.
An earlier run with a 10-second primary timeout and the same index budget
estimated 226.7 MiB of retained lexical indexes after a warm search.
In a Linux container, only a synthetic vault (8,921 notes, 73,887-row
generation) was measured, with the results given in the changelog. Real vaults
and adversarial overlap, such as a slow primary search during a generation
change that starts the overflow worker, remain unverified.

A generation that fails validation is refused until its identity changes. A
failed or stalled worker or encoder reports `unavailable` with its reason and
backs off for 30 seconds before another hybrid request can retry. The worker
has 30 seconds for index preparation and 30 seconds for encoding and scoring.
The first encoding also loads the model. Searches answer from lexical results
meanwhile.
A timed-out worker stops even while requests continue. If it is inside an
encoder call, it stops when that call returns; until then searches stay lexical
and no second semantic worker starts.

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

The Markdown planner uses the filesystem authority to sample Sync admission.
For each physical vault, the journal lives in one local directory, shared
across profiles and outside the vault. The default root is
`optimike-mcp/headless` under `LOCALAPPDATA`, `XDG_STATE_HOME`, or
`~/.local/state`. All processes allowed to govern the same vault need the same
physical authority root, including profiles that have separate application
state. Use a private local, nonsynchronized directory. A consumer supplying an
explicit root must give the same one to all profiles using that vault. The
vault lock does not follow that root: it lives under the home directory of the
operating system account (`AppData\Local\optimike-mcp\headless` on Windows,
`~/.local/state/optimike-mcp/headless` elsewhere), so instances of one account
with different state directories still share one lock per vault.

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

The 8 MiB metadata journal purges terminal records on the first committed
transaction after 30 days and retains pending reservations. It holds no note
body, except the bytes of a plan the save journal refused for an error, kept
until that journal shows its cause lifted or until purged on the first
committed transaction after 30 days (see creating new notes without Obsidian). It
excludes paths too, except the vault-relative path of each note created
without Obsidian, which status needs to settle that creation. Rows it deletes
or purges are overwritten in the SQLite file (`secure_delete`); a rollback
file SQLite deletes after each transaction, and the disk sectors it used, are
not overwritten, nor what a version before this one deleted. A separate local SQLite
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
   Renaming a tag in the whole vault (`operation: "rename"`) does not work without Obsidian: the dry run lists the
   notes, but the application is refused and changes none. Add or remove the tag note by note, or rename it in Obsidian.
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
missing or invalid rate leaves the diagnostic off. The server samples delivered
MCP results and replays eligible requests in a separate read-only process.
The client receives the usual response. The launcher's filesystem allowlist
grants the worker read access to the selected vault or replica and the app's
`dist/`, `node_modules/` and `package.json`. It grants no filesystem writes,
and the worker skips dotenv and receives neither REST settings nor the journal
key. The live SQLite connection stays in the server. The worker's cache and
link index share a single guarded in-memory SQLite connection. Keep secrets
outside the readable locations and any symlink targets reachable from them.
The [Node 24 permission model](https://nodejs.org/docs/latest-v24.x/api/permissions.html)
does not restrict network access or extend these process-level permissions to
worker threads. The replay process and its search threads run trusted
application code and dependencies.

Notes use direct reads and the worker projects typed frontmatter from
Markdown. `obsidian_list_notes` samples are inconclusive (`scope`).
Live inventories can include files and directories that the Markdown-only
replay omits. A Markdown extension filter alone cannot establish equal
directory scope. Reports also exclude older inventory comparisons. Links and supported Operon list and query requests
refresh their private cache before each replay. Without Desktop, saved filters
are refused and recorded as refusals. Bases uses strict filesystem
selection. Search defaults to lexical with fresh reads. For an offline hybrid
run, also set `OBSIDIAN_HEADLESS_HYBRID_SEARCH=true`,
`SMART_ENV_GENERATION_POINTER`, `SMART_ENV_QUERY_FINGERPRINT` and the absolute
`MCP_SHADOW_MODEL_ROOT` for a preloaded Transformers model matching the index.
Keep the model and semantic index, including its generation pointer, within
the selected vault or replica. Install the optional Transformers package and
its native inference dependency from a trusted source. The model loader disables remote models and
filesystem caching. A lexical fallback for a hybrid attempt is inconclusive.
Operon finder and opaque continuation cursors are also inconclusive.

By default the worker reads the live vault from disk. An absolute
`MCP_SHADOW_REPLICA` can point at a separate copy. In that case the observation
requires a current `OBSIDIAN_SYNC_HEARTBEAT_FILE` bound to that copy and stable
across the replay. The coordinator reads the receipt outside the worker. A
running or changed receipt makes a sample inconclusive.
These observations describe a bounded replay, not an atomic snapshot across
Desktop and disk. Comparisons cover response fields such as note text,
properties, link neighborhoods, members and order, ignoring backend-specific
receipts, timestamps and other provenance fields. Missing data, refused reads,
crashes and timeouts are excluded from the agreement rate.

The default minimum gap is 15 seconds (`MCP_SHADOW_MIN_INTERVAL_MS`). At a zero
gap the queue is bounded by `MCP_SHADOW_QUEUE_SIZE` (4 by default). Cold and warm
budgets default to 30 and 5 seconds (`MCP_SHADOW_COLD_BUDGET_MS` and
`MCP_SHADOW_BUDGET_MS`). The rate applies to requests with capacity, so the
number compared can be smaller than the requested fraction under load. A
worker is reused across samples and stops after five minutes idle.

In an independent one-hour Windows run on 8,800 synthetic notes at 10% and
the default gap, the previous 30-second idle limit caused 33 starts for 139
samples. Worker CPU totaled at least 74 seconds, with a median of 2.0 seconds
per worker and a peak working set of 155 MiB. The live server used about 1.1
extra CPU seconds over the hour. The five-minute idle limit trades longer
memory retention between samples for fewer cold starts. CPU use varies with
sample spacing, tool mix and vault size.

Run `node dist/shadow-parity.js report` after a build. The private state lives
under the normal local application state or `MCP_SHADOW_STATE_DIR`, outside the
vault, replica and repository. Use a user-private directory. The report counts
agreements, differences and inconclusive reads. The journal contains bounded
shapes, outcome codes and keyed request and path fingerprints. Share only the
`shadow.jsonl` journal when needed. The containing folder also has
`fingerprint.key`, which must stay private. The `pause` and `resume` commands
use the same state directory and require `OBSIDIAN_VAULT` in their environment.
The separate [scheduled native judge](../scripts/native-oracle/host-judge/README.md)
remains available for the synthetic Sync bench.
