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
An omitted name selects the first view. List and schema reads keep their
existing behavior.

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
With direct reads, `obsidian_read_note` also returns a `.base` file as its text,
as Desktop does, up to 256 KiB, with the same case-insensitive lookup as notes.
The match with Desktop covers the text. Other non-Markdown files are reported
as not found, and the cache route keeps refusing `.base` files.
Direct reads refuse `format: "json"` with `note_json_requires_obsidian`:
Desktop's JSON note adds link lists, backlinks and metadata that the disk alone
does not match yet. With `includeStat: true`, `stats.createdTime` is the file's
birthtime, as Desktop reports it on the same disk, or the change time where the
filesystem reports no birthtime. Another Sync replica has its own birthtimes.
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
journal outside the vault. Without the publication opt-in below, each receipt
has `applyAllowed: false`. The existing
Frontmatter Date Manager settings and vault timezone are used to prepare dates
in the sealed content. The planner leaves every vault file unchanged. A missing,
expired or running Sync receipt refuses a new plan without a reference. A
previous receipt can still be consulted by reference. The seal records the
Sync receipt and its vault binding, client binding and pull start. A newer
receipt keeps a pending plan valid only when all of these hold at apply time:
same vault and same Sync client, state `ok` (never `running` or `error`), a last
successful pull within `OBSIDIAN_SYNC_WRITE_MAX_AGE_SECONDS` that started no
earlier than the sealed one, and an unchanged base note, policy, permissions
and vault root. Any other receipt refuses the plan with
`headless_markdown_seal_sync_receipt`. A receipt that shows Sync `running` at
apply time is not final: the note is not changed, the plan stays `planned`, and
the receipt returns `headless_markdown_sync_running_retry` with
`retryable: true`. Send the same apply again later, without a new plan or
validation. This holds until the worker records its publication intent; a Sync
run first seen right before the exchange or link ends the attempt as
`not_published`.
Offline body proposals can also bind the original vault fingerprint and base
SHA-256 through the text plan tool's `proposal` argument.

### Optional Markdown publication

Enable `note-create` in both `OBSIDIAN_HEADLESS_MARKDOWN_PLAN_FAMILIES` and
`OBSIDIAN_HEADLESS_MARKDOWN_APPLY_FAMILIES`. Set
`OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES=Agents/Inbox,Agents/Drafts`
to reserve existing vault-relative directories for agents. The planning scope also
applies. Missing or empty publication prefixes deny every creation, including
plans sealed before a restart. Separate directories with commas or newlines.
The check uses complete directory names, vault Unicode identity and the actual
filesystem's case rules. Each directory check refuses hidden directories and links already present in the path.
In this session existing notes require Desktop for edits and direct filesystem
writers are unavailable. Calling a disabled writer directly returns
`headless_publication_create_only`. A directory denial returns
`headless_markdown_publish_path_forbidden` at plan time or
`headless_markdown_seal_publish_path_forbidden` at apply time. A root grant
(`/`) is invalid configuration. A legacy apply family alone also closes
direct writes, even when no create family is enabled.

Apply first checks the seal and names the first reason it no longer holds, as
`headless_markdown_seal_<reason>`. A dedicated worker then takes the vault lock.
It checks the vault root, rereads the Sync receipt with the rule above, the
date policy, the note identity and its SHA-256. It stages the sealed bytes beside the private recovery database, outside the
vault and outside Obsidian Sync. Place private state on the same filesystem as
the vault. The only namespace change inside the vault is a hard link to a new
name. An existing name or a cross-volume link fails without replacement.
The exclusive link prevents overwriting an existing note. Cleanup uses the private staging name.
The worker checks the directory chain and the file version synchronously
inside the journal transaction, immediately before recording a commit.
A concurrent rename can still land after the last identity check and before
the journal transaction commits. A `committed` receipt is then possible for a
displaced note. This is the only window in which apply or status can confirm a
note that has left the publication scope. On macOS APFS, a process that
renamed the note's directory out of scope as soon as the worker passed its last
check obtained `committed` in 500 of 500 trials; it saw the COMMIT a median of
2.1 ms (95th percentile 13.7 ms) after that check. In 1,000 trials that started
the move earlier, the 988 moves completed before the last check began all
ended unconfirmed. The other 12 landed inside the window, and 5 of them ended
`committed`. On Windows, across 200 races per trigger point, the delay from
the last check to the journal commit was 9.8 ms at the median and 13.3 ms at
the 95th percentile.

Apply and status never read a note in the vault. Each decision rests on one
`fstat` of a descriptor opened without following links, compared with the
version the worker recorded for its stage before the link. A directory moved
out of scope between a directory check and that `fstat` therefore exposes no
byte of the note. The version is the stage's device, inode and birth time
(device and inode on Windows), its size and its modification time in
nanoseconds. A link, a rename or an unlink changes only the change time, so a
note displaced by a directory move keeps its version. Any write sets a new
modification time, even when it restores the same bytes. Before the link, the
worker waits until the filesystem clock has passed the stage's modification
time, so that a later write cannot reuse it where timestamps are coarse. On
Linux and macOS it resets the stage's mode until the change time overtakes
the modification time. On Windows it waits 32 ms past it on the system clock.
The version guarantee excludes vaults on network shares with coarse
modification timestamps.
A filesystem whose clock does not advance within about 200 attempts refuses
the publication with `headless_stage_clock_unavailable` before any change to
the vault. Metadata cannot distinguish the MCP's file from an in-place rewrite
of the same size whose writer then restores the exact modification time, for
example with `touch -r`. Such timestamp forgery requires a hostile local
process, which is outside this model. On Windows, file times can be set by any
writer and the identity has no birth time.

On NTFS, a Unicode spelling distinct to the filesystem can also appear after
the sibling-name check. These residual windows are accepted for the laboratory.
Filesystem-enforced confinement needs separate evaluation before use on a
personal vault.

Sync can apply a directory move made on another device. It does not create
symlinks. A detected move leaves the operation unconfirmed. Status checks the
sealed path first, then looks for the staged file at its recorded version
throughout the currently granted publication directories, including under a
different filename. For the original filename elsewhere in the vault, it checks
names and file identity only. All lookups respect the headless read exclusions,
including hidden directories, `.obsidian` and configured exclusions. A note
rewritten after publication, even with the same bytes, no longer has that
version and is not located in scope. An intent recorded by an earlier build
has no version: status never confirms it or locates it in scope, and it stays
unconfirmed.

A verified location in scope carries `observedVaultPath` and either
`published_at_sealed_path` or `published_at_displaced_path`. An inode found
outside the publication scope carries `observedVaultPath` with
`publication_outside_scope_content_unverified` and stays unconfirmed. Each
status call refreshes that observation. When the search reaches its directory
limit, `publication_displacement_search_incomplete` asks the caller to
request status again. The next call resumes the saved traversal, including
after a server restart. If a move places the file behind the saved cursor, a
new traversal can find it after the current pass ends. When a pass finishes
without a location, `publication_displacement_unresolved` clears the previous
observation. A remaining attributable private link keeps cleanup pending until
status verifies its removal. If status finds an out-of-scope location during
cleanup, `publication_private_cleanup_pending_outside_scope` reports its
identity-only observation and asks the caller to request status again.
A macOS APFS fixture measured 0.43–0.58 ms between starting the link and
finishing the next directory check across six calls. This sample is not a
latency bound. The twelve coordinated moves in the same fixture produced six
displaced creations, all reported, and no false commits.

Inspect the note before retrying. A hostile local process with write access to
the vault or private state is outside this model. Harden a server by restricting
its account to the agent directories and its private state.

Status settles an interrupted publication from the journal and the files,
without writing again and without reading the note. To confirm a publication,
the worker takes the identity and version from one `fstat` of the open note,
compares them with the recorded stage version, and rechecks inside the journal
transaction that its path still points to that version of the staged inode.
Any other file or version under the note's name ends as `failed` with reason
`aborted_external_change`, even when it holds the sealed bytes: another writer
such as Sync brought them, or the MCP published and another writer then
rewrote the note. Treat it as possibly published. Earlier builds reported the
sealed bytes in another file as `matching_bytes_unattributed`. Status removes
the worker's own stage file, even partial, recognized by its recorded identity.
That private file, outside the vault, is the only file whose content status
reads. The worker keeps a private stage when its identity was not recorded,
even if it is empty. Replacement and patch plans are unavailable in publication
sessions. The retained replacement implementation still compares the note's
bytes at apply and requires a future change in policy. If permission is denied before the rename, the private `.tmp` remains. After the rename, the remaining link has the quarantine name. Before removing a file, the
worker moves it to the private staging file’s sibling quarantine name with one native rename that never replaces an
existing name: `renameat2(RENAME_NOREPLACE)` on Linux, `renamex_np(RENAME_EXCL)`
on macOS, `MoveFileExW` without `MOVEFILE_REPLACE_EXISTING` on Windows, with
namespaced paths so that paths longer than 259 characters work. It then checks
the file again there: identity, link count, and size or SHA-256. It removes the
file only if it still matches, and only while the quarantine name still
designates the checked file. On Windows the worker first holds the file with a
handle that admits readers only: while that hold lasts, no other process can
rename a file onto the quarantine name, rename or delete it, or open it for
writing, and the worker deletes the file through that same handle, read-only
attribute included. A process that already holds the file open for writing
makes the hold fail. On Linux a read lease, which the kernel refuses while any
process holds the file open for writing, detects such a writer the same way; a
process that opens the file for writing during the lease waits, and the last
step sees that it waits and keeps the file. In both cases, and on any error
while moving a file into quarantine or removing it (access refused, read-only
folder or filesystem, busy, no space, I/O), the file stays under its name or in
quarantine and the publication stays unsettled: `outcome_unknown` with
`headless_transient_filesystem_error`, on apply as on status. The next status
tries again and judges the file by the same rules, so a file a writer changed
is kept and reported. One classification serves every removal path: only a
change seen on the names (another file under the quarantine name, a name that
changed during the checked move, a file gone from its name) settles a file as
not ours. The kernel grants the lease only to the owner of
the file or to a process with `CAP_LEASE`; otherwise the removal goes on
without writer detection, with no error. Run the server under the same uid as
the owner of the notes, or grant `CAP_LEASE` (Docker: `--cap-add LEASE`; a
container's root does not have it by default). `obsidian_runtime_status`
reports it under `headlessMarkdownPlans.removalWriterDetection` when
publication is enabled (`available: false` with a reason when the server does
not own the vault root and lacks `CAP_LEASE`); a note owned by another uid
than the vault root also lacks detection. Linux has no
call that removes a name only if it still designates a given file, so the last
identity check and the removal run back to back, synchronously. A file renamed
onto the quarantine name between those two calls is removed in place of ours:
Linux offers no way to prevent it, since an unlink always goes by name and
needs write access to the folder, so another process of the same user can
always rename a file onto that name in between. The worker detects it instead.
It arms an inotify watch on the folder before the last check and reads it right
after the unlink; the kernel queues the event inside the rename itself. The
removal counts only when the one change to that name is the unlink; any other
change to it (a rename onto it, a creation), a moved or removed folder, or a
dropped event means the unlink may have removed another file. The publication
then ends as `failed` with `removal_raced_external_change` and
`mutationMayHaveApplied: true`, never `committed`, whether the removal ran on
apply or on status, and even when the note itself was never published.
The checked fallback move (below) removes names too: the undo of its link and
a move back out of quarantine report a race the same way. The file our
publication wrote is in place; the foreign file may be lost. A rename that lands
just after the unlink is reported the same way, without loss. Checking the
link count of our own file instead would not see it: the foreign rename drops
that link exactly as the unlink would. `obsidian_runtime_status` reports the
mechanism under `headlessMarkdownPlans.removalRaceDetection`
(`windows_exclusive_hold`, `linux_inotify`, or `available: false` with a reason).
inotify sees only the changes made through this kernel, not those another
machine makes on a network filesystem. macOS, and Linux or Windows without the
FFI runtime, have no detection, so publication refuses there before any intent:
`rejected` with `headless_removal_race_detection_unavailable`,
`mutationMayHaveApplied: false`, not retryable. The note is not changed. To
publish without Obsidian, run the server on Linux or Windows with the optional
`koffi` dependency installed (`obsidian_runtime_status` then reports
`removalRaceDetection.available: true`), or apply the change through Obsidian
Desktop.
A watch that cannot be armed (for example when the inotify instance limit is
reached) is an error like any other: `outcome_unknown` with
`headless_transient_filesystem_error`, and status retries. A file that no longer matches is moved back to its name when
that name is free, or left under the quarantine name, and reported as
`displaced_external_change`; such a publication is never `committed`. A file
that cannot be moved is kept. Status also judges a file left under the
quarantine name by an interruption, with the same rules. Any other file found
under the stage name is kept and reported the same way. When the worker stops
before its exchange or link (for example the note changed at the last check)
and an error interrupts the removal of its stage, the same rule applies:
`outcome_unknown` with `headless_transient_filesystem_error`, and the next
status removes the stage and settles the publication as not published, with
the original reason and `mutationMayHaveApplied: false`. The same holds for an
error while a rolled-back exchange removes the staged file: status removes it.
On a Linux filesystem that refuses leases (for example a network or 9p mount)
the writer case stays open the same way. Without the native rename (no FFI
runtime, or a filesystem that lacks it), the worker records the file identity,
links the new name, and removes the old name only if it still designates that
file, through the same checked removal; if another file took the new name after
the link, it is left alone, and the worker undoes only a link that still
designates its own file. When a foreign file blocks the private quarantine name, it is preserved.
If an owned second link remains, status reports `publication_private_cleanup_pending`
and retries cleanup after the name becomes free. On a filesystem without hard links, creation is not possible and a
removal that falls back to linking leaves the hidden stage file in place.
On Linux and macOS the identity
includes the file birth time; a filesystem that reports none refuses
publication with `headless_stage_identity_unavailable`. Under Docker, keep the
vault on a named volume or on the Linux disk: a bind mount from a Windows path
reports no birth time and is refused, by design. A publication that cannot be confirmed ends as `failed`
with `mutationMayHaveApplied: true`. The intents stay readable in rank order for
a later Sync reconciler, with the stage identity, the admitted receipt and the
settlement reason. `not_published` is recorded only when the worker stopped
before its exchange or link.

If the private recovery database is blocked, status reports `outcome_unknown` with
`headless_recovery_database_blocked` and `retryable: false`. Request status again
after the operator restores access to the private journal.

## Opt-in note timestamp provenance

Set `OBSIDIAN_HEADLESS_NOTE_STAT_PROVENANCE=true` on the server to enable
verified filesystem statistics for `obsidian_read_note` in a `headless-*` mode.
The default is `false`. A JSON read (cache route only) or a Markdown read with
`includeStat: true` then verifies the cache-matched note against disk. If that observation fails,
the read returns a service-unavailable error.

`stats.modifiedTime` comes from the observed filesystem mtime. Numeric
`content.stat.ctime` reports the local birthtime, falling back to filesystem
change time when the birthtime is zero, on Windows too: only direct reads trust
a Windows epoch birthtime. `statProvenance` identifies it as local-only because Sync replicas
can have different birthtimes.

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
directory scope. Reports also exclude older inventory comparisons. Links and supported Operon list, query and saved-filter requests
refresh their private cache before each replay. Bases uses strict filesystem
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
