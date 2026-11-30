# Headless Server Profile

French version: [headless-server-profile.fr.md](headless-server-profile.fr.md)

Related docs: [README](../README.md), [Operations](../OPERATIONS.md), [Runtime Capability Matrix](runtime-capability-matrix.md), [MCP Routing Guide](mcp-routing-guide.md), [Linux Headless Multi-client Pilot](headless-multiclient-pilot.md)

This profile is for a dedicated server or copied Sync vault. It keeps the stable release posture: read-only first, guarded writes only after the read-only profile is proven.

## Contract

- Use a dedicated or copied vault, not the live desktop vault.
- Keep Obsidian Headless Sync in `pull-only` for the first server validation.
- Keep Optimike MCP in `headless-readonly` until list/read/search/tasks/Bases/status are green.
- With the shared cache enabled, `obsidian_get_frontmatter` reads one YAML key and `obsidian_note_links` reads outgoing references, unresolved counts, and backlinks. The index covers wikilinks, local Markdown links and embeds, and quoted YAML wikilinks. It skips links inside code, inline or block math, and HTML blocks and comments. Wikilinks in inline HTML stay visible to the index, as verified by the Desktop fixture for InlineHtml.md.
- Verified with [obsidian-1.15.1.json](../scripts/native-oracle/fixtures/obsidian-1.15.1.json), `Comments.md`. Desktop MetadataCache includes links in paired and unclosed `%%` comments, and the headless index includes them too. Reading View rendering is outside this fixture.
- Verified with the same fixture, `Properties.md`. A YAML string or list item enclosed by `[[` and `]]` contributes one property reference spanning the whole value. Surrounding prose prevents a match. List links carry indexed keys such as `items.0`. Links in nested objects carry their full key, such as `obj.inner` or `objlist.0.a`, as captured in `ObjectProperties.md`. An empty property wikilink points to its own note, and property embeds are ignored. A date-only property remains a string like `2026-02-03` in note JSON, single-key reads, and local Bases rows.
- In headless wikilinks, an unescaped `[[` starts a new link if the current alias is unfinished. Single square brackets may appear in aliases. Source spans refer to the original note. Unresolved counts group Markdown targets with and without the `.md` extension.
- Without an alias, heading and block fragments use labels such as `Target > fragment`. Nested fragments use one separator per heading, and a fragment in the current note uses the heading alone. These labels also apply to YAML property links. Verified with `fragment-labels.json` and `rename-links-1.15.1.json`.
- The link index builds on a separate worker after the text cache is ready. Note reads, listings, search, and frontmatter are available while it builds. During that time `obsidian_note_links` returns `SERVICE_UNAVAILABLE` with `reasonCode: headless_link_index_building` and `retryable: true`.
- Large notes are parsed in bounded sections at paragraph boundaries when possible. On a parse timeout, the worker tries smaller sections. A fallback that finishes keeps its usable references, including when coverage is limited. A fallback timeout or an isolated note that exhausts its worker's memory is eligible for a retry in smaller sections after one minute. Reaching the configured attempt cap leaves the source marked `region` until its content changes. Storage errors delay indexing and leave existing references intact.
- When a limited source affects a response, `indexCoverage.sourceComplete` describes its outgoing and unresolved links. `backlinksComplete` is false when a limited source is known or could link to the requested note. Limited sources may yield missing or extra links. Their returned entries carry `confidence: "uncertain"`. `limitedSourceCount` counts the sources relevant to the response and `limitedSources` lists up to 20 vault-relative note paths with a reason (`cap`, `region`, `timeout`, or `oom`). The `region` reason includes unsafe sections and other extraction failures.

Tune the filesystem link index with `OBSIDIAN_LINK_LARGE_NOTE_BYTES` (default 262144), `OBSIDIAN_LINK_SECTION_BYTES` (65536), `OBSIDIAN_LINK_MAX_REFERENCES` (8192 per bounded source), and `OBSIDIAN_LINK_BATCH_BYTES` (262144 of source data per batch). Changes to extraction limits cause the link index to rebuild after the text cache is ready.
Set `OBSIDIAN_LINK_PARSE_TIMEOUT_MS` to tune the initial parse budget (10000 by default). The budget grows with source size. The fallback allows up to 32768 references for notes below the large-note threshold.
Set `OBSIDIAN_LINK_MAX_RETRY_ATTEMPTS` to cap the attempts per content hash after a timeout or out-of-memory failure (2 by default, from 1 to 10). The initial failure counts toward the cap, so a value of 3 allows up to two delayed retries.
Pass `requireComplete: true` to `obsidian_note_links` for a filesystem read that refuses incomplete coverage with `headless_link_coverage_incomplete` and its source diagnostics.
Use the same `OBSIDIAN_LINK_*` settings for processes sharing a cache database, since different extraction settings cause the processes to re-index each other's notes.
- When a process sharing the text cache is reconciling it, the link tool returns a retryable reason for the cache itself. `headless_link_cache_refreshing` means a full or periodic refresh is running. `headless_link_cache_events_pending` means file events are still being processed. `headless_link_cache_uncertain` means the cache needs a successful refresh.
- When several Markdown paths match, the filesystem resolver prefers the source folder, then the shortest path, then alphabetical order. It sets `resolution.ambiguous: true` when it chooses among several candidates. The tie-break remains unverified against Desktop. Explicit relative and vault-root paths select that location. The scanner resolves attachment names and user-excluded paths without caching their contents. Technical exclusions such as `node_modules`, `dist`, `build`, `tmp`, and `coverage` stay outside the inventory. Dot-prefixed paths require an explicit gitignore-style reinclusion.
- The counts group references by destination path, including links with different fragments. Heading and block fragments have validation `unknown`. It follows the [Pandoc dollar delimiter rule](https://pandoc.org/MANUAL.html#extension-tex_math_dollars) for inline math and preserves dollar signs inside link destinations, autolinks, and wikilinks. The exact Desktop metadata rules for dollar delimiters remain unverified.
- The filesystem backend reads the shared cache, which may contain Markdown refreshed through Local REST. After a REST update it reindexes changed rows by content hash without reopening vault notes. A change to the vault root or exclusion scope requires a new filesystem inventory.
- Keep MCP cache outside the synchronized vault.
- Use vault exclusions for operational noise, but do not rely on them to stop Obsidian Sync downloads.
- Move/delete, minimal Bases writes, format validation and minimal Canvas helpers have bounded filesystem contracts.

## Unicode path identity

Filesystem inventory, note reads, global search, Tasks and local Bases rows
use vault-relative identities in NFC. Obsidian Desktop 1.15.1 on WSL ext4
displays U+00A0 and U+202F as ordinary spaces and preserves U+2007 and U+3000. The oracle
verified that the composed and decomposed spellings of the same path appear
once under the composed identity. A single decomposed path from Sync is read
at its original disk spelling and displayed in NFC.

When multiple disk spellings share an identity, reads show one canonical
path and report the competing spellings with `path_normalization_collision`.
A direct read returns `CONFLICT` with the canonical path and competing spellings in
`error.details.normalizationCollision`. That path can be an ambiguous ancestor directory.
Each headless note read checks the path on disk for competing spellings. The server
serves cached bytes when the file identity, size and full-precision modification
and change timestamps match the last verified read.
It rereads and updates the cache for a new or changed file. If an indexed note was
deleted or moved, reading its old path removes the stale entry and returns `NOT_FOUND`.
The directory listing is reused while its device, inode, mtime and ctime match.
When the file or directory changes during verification, the reader briefly retries.
If it still cannot verify the file, it returns a retryable `SERVICE_UNAVAILABLE`.
On Windows, Node opens the file with delete sharing and closes it before the
final path check. Some external tools that replace a file by renaming a temporary
file can still receive `EPERM` or `EBUSY` under concurrent reads and need to retry.
Search, Tasks, and
filtered local Bases queries leave ambiguous content out of their results
and report the collision. An unfiltered local Bases query can show the
identity with empty properties. A collision on an ancestor directory also
makes its descendants ambiguous.

The Desktop content choice was observed only on ext4 and may vary by
filesystem. Headless withholds the content of every competing entry.
Governed filesystem writes, including move, delete, recover and revert, recheck the target and every ancestor and refuse
with `path_normalization_collision` until the disk entries are disambiguated.
The same check runs for governed plan, publication, recovery and revert
with vault instructions disabled. A unique decomposed file can be edited
through its NFC path and keeps its original disk spelling.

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

## Note read provenance

In all three headless modes, `obsidian_runtime_status` identifies the runtime
mode and reports `headlessRead.source: "filesystem"`. The server reads
from its local filesystem cache without a live Obsidian connection.
`headlessRead.refreshing` shows whether a scan is queued or running.
`headlessRead.newestFileMtimeMs` is the latest modification time among indexed
Markdown files in this process's index, or `null` for an empty index.
`sharedCache.lastRefreshAt` is the completion time of the last successful
refresh known to that index. `headlessRead.lastSuccessfulRefreshStartedAt`
records when that scan began. It is `null` when start evidence is unavailable,
including older SQLite snapshots. `headlessRead.refreshOrigin` identifies the evidence as
`"process-refresh"` or `"startup-snapshot"`, loaded from SQLite at startup.
Each process keeps its own checkpoint across other servers' scans.
Timestamps use milliseconds since the Unix epoch.

`obsidian_read_note`, `obsidian_list_notes` and `obsidian_global_search`
include one `provenance` object on successful reads and cache availability
errors when the headless cache is enabled, including in compact mode.
It contains `source: "filesystem"`, `refreshOrigin` when known,
`lastSuccessfulRefreshStartedAt`, and `lastRefreshAt`. `partial: true`
means results may be incomplete. It also appears when a cold-cache request
waits for a full scan. `refreshing: true` flags refresh activity during the
request, including a scan that finishes before the reply.

Use `now − lastSuccessfulRefreshStartedAt` for the window of disk changes
a scan may have missed because of timing, including immediately after a
restart that reuses its SQLite snapshot. A file can change after its own
read and before the scan completes. Files may be observed at different times,
and this window describes scan timing only.

## Upstream Sync evidence

Runtime status, note provenance and both HTTP status endpoints expose
`upstreamSync`, `lastSuccessfulPullAt`, `lagSecondsUpperBound` and
`evidenceSource`. Existing HTTP `freshnessScope: "local-cache"` and readiness
codes still describe the local serving path. A successful Sync run does not
imply the MCP cache has refreshed. Compare the last pull with the start of the
local scan. `lagSecondsUpperBound` rounds up the elapsed seconds since the
successful run **started**, bounding the age of the observation of the remote
vault. It cannot bound the time for unsent changes from a user's devices,
excluded files or a disconnected device.

| Evidence | What the adapter can use |
| --- | --- |
| One-shot `ob sync` process | A normal zero exit records completion of a sync pass, including passes with no downloads. Nonzero exit, termination and timeout record failure. |
| `ob sync --continuous` | Process liveness only. Its exit does not attest to a successful pull. |
| `ob sync-status --json` | Machine-readable configuration, without a documented last successful pull or remote watermark. |
| CLI and Sync logs | Diagnostic output without a stable correlation, completion or timestamp schema for ingestion. |
| Internal state files and file mtimes | No documented stable state schema or pull timestamp. Replicated files can preserve source times. |

See [Obsidian Headless Sync](https://obsidian.md/help/sync/headless),
[CLI reference](https://github.com/obsidianmd/obsidian-headless#commands) and
[Sync conflicts](https://obsidian.md/help/sync/troubleshoot).

Set `OBSIDIAN_SYNC_HEARTBEAT_FILE` to an absolute path outside the vault, in an
operator-controlled directory. The reader supports the following versioned
receipt. Write a sibling temporary file and atomically replace the configured
file. The bundled wrapper creates a private receipt. Run it and MCP under the
same dedicated account, or use platform permissions that allow the MCP
account to read each replacement.

```json
{
  "version": 2,
  "vaultBinding": "<64 lowercase hex digits: SHA-256 of the UTF-8 real vault path>",
  "heartbeatAt": "2026-01-02T03:04:07.000Z",
  "state": "ok",
  "lastSuccessfulPull": {
    "startedAt": "2026-01-02T03:04:00.000Z",
    "completedAt": "2026-01-02T03:04:07.000Z"
  }
}
```

Compute `vaultBinding` from the canonical absolute path returned by `realpath`,
with no trailing newline. Receipts for another vault and legacy unbound receipts
yield `unknown`. Use UTC ISO timestamps with milliseconds. State is `running` at the start,
`ok` after success or `error` after failure. Retain the previous successful
pull during a run and after a failure, or use `null` until the first success.
The backend reports `unknown` for missing, malformed, future or out-of-order
evidence, and when a healthy wrapper has no successful pull yet. A heartbeat
older than `OBSIDIAN_SYNC_STALL_SECONDS` (600 by default) yields `stalled`.
A fresh heartbeat reporting failure yields `error`. Otherwise a recorded pull
within `OBSIDIAN_SYNC_CURRENT_SECONDS` (180 by default) yields `current`.
An older pull yields `lagging`. A running sync can retain the state established
by its previous successful pass.

Set `OBSIDIAN_SYNC_WRITE_MAX_AGE_SECONDS` to enable the optional headless
write guard. A filesystem write refuses with `upstream_sync_write_blocked`
when the evidence is `unknown`, `stalled`, `error`, or past that age limit.
The error details include `upstreamSync` and a `syncWriteRefusal` code.
Reads and dry runs continue, and existing write permission and preconditions
still apply. Runtime status and authenticated `/statusz` list indexed,
vault-relative `syncConflictFiles` matching Obsidian's dated Markdown conflict
names, capped at 100, and `syncConflictCount` for the full indexed count.
Obsidian's default automatic merge does not create conflict files. An empty
list only means the cache contains no matching files. Public `/readyz` contains
no filenames.

The packaged `scripts/obsidian-sync-heartbeat.mjs` runs the configured Obsidian CLI
once, with a timeout, and writes this receipt. Schedule it for the vault
under the account that has already completed `ob sync-setup`. Run only one
Sync service per vault. Use pull-only for a read-only replica. Follow the
[service deployment examples](../OPERATIONS.md#headless-sync-and-semantic-services).

## Governed note durability after Sync

Keep **one writing device per synchronized folder** while Sync can accept uploads
prepared against an older version. Keep MCP in read-only mode for folders that
people edit from other devices. Run the supplied one-shot heartbeat on the same
host clock and mount as the server, with a private heartbeat file outside the
vault for each replica. Durability requires the wrapper's replica binding
(canonical path, device and inode). A path-only legacy receipt still serves the
existing freshness contract. Use separate heartbeat locations across hosts or
replicas, including containers with the same internal mount path. The clock
comparison assumes the writer and Sync runner share a clock. It does not
estimate clock skew.

`committed` / `verified` continues to describe the local write and reread.
For up to **24 hours after the commit**, the monitor samples completed successful
Sync passes that started strictly after the commit. A status lookup reads the
recorded observation. There is no final confirmation. A later pass can show a
reversion after an earlier observation accurately reported presence.

| `durability` | Meaning |
| --- | --- |
| `pending_upstream` | Tracked write awaiting its first observation. |
| `present_after_sync_pass` | The last evidence shows the effect on this server replica after a successful pass. |
| `degraded_after_sync_pass` | The monitor found partial or conflicting evidence, such as a duplicated added segment or a removed segment returning alongside its replacement. |
| `evicted_upstream` | A successful pass was followed by evidence of a reversion at the observed path. The receipt retains this observation. |
| `unknown` | Evidence is unavailable or inconclusive. A missing path is unknown because the note could have been renamed or deleted. |

`durabilityObservation` gives the last evaluated pass, the pass that supplied
the evidence, and the cumulative number of observed passes that reported
presence. A transient read failure preserves the previous evidence and can be
retried. `durabilityReason` distinguishes a missing path, inconclusive effect,
budget limits and a governed rollback (`reverted_by_server`). After
`durabilityMonitoringEndsAt`, an observation other than a retained eviction
becomes `unknown` with reason `observation_window_expired`. The recorded pass
timestamps remain available as history.

Never make an automatic decision based on `present_after_sync_pass`. It
describes the local copy after the recorded pass. Evidence of remote upload,
agreement between copies and note integrity would require separate checks. A
human can intentionally restore old text. The monitor records the reversion
without attributing it to a device or to Sync.

The comparison replays the published change on the observed copy using three
versions: the sealed before image, the published image, and the current copy.
It merges Markdown line edits against the same base and can retry an overlapping
line at word granularity. If the replay leaves the affected region unchanged,
the effect is present. A clean replay that would restore absent changes is
evidence of reversion. An overlapping edit that cannot be reconciled returns
`unknown` with reason `modified_by_other`. The reason describes the conflict
without identifying an editor or device. Duplicated or partially retained edits
and different insertions at the same position can report degradation. For
example, the three versions cannot establish whether an unrelated insertion at
the same position replaced a server line or came from a stale copy.

For creations, the base is absent. The monitor compares non-managed properties by
key and checks for distinctive lines or recognizable edits to them. Headings,
rules, empty placeholders, and callout blocks are insufficient body evidence.
Markdown bytes do not carry the origin of arbitrary template prose. A matching
creation can establish presence when substantive content or comparable properties
remain. For replacements, line-ending, trailing-space and unordered-list marker
formatting is normalized. A relocated paragraph may still be identified by its
unique text. A moved list item can be ambiguous because position can matter.

Successive sealed writes use their recorded before images, including intervening
edits. A governed rollback is identifiable as a cancellation. Moves and trash
use a separate journal. The monitor checks at most eight operations per batch and
samples the heartbeat before and after. A worker compares the versions and writes
one metadata transaction per batch. The pair of before and published images and
the current note each have a 256 KiB budget. Exceeding a budget produces
`unknown` with a specific reason.

The private journal keeps up to 512 ordinary tracked images, with up to
128 MiB of additional published bytes. Confirmed evictions keep their metadata
outside that limit until normal plan expiry (30 days from commit by default).
The newest 2,048 eviction images keep their published bytes (up to 512 MiB).
At capacity the oldest recovery bytes expire early. Their receipts and counters
still show the eviction, with reason `recovery_image_expired`, and the recovery
query excludes those images. `/statusz` and `/readyz` report
`upstreamDurability.recentEvictions`, `recentDegradations` and `windowSeconds`
for retained first detections within the preceding 24 hours.

### Recover an evicted edit

Use a read-only connection to the owned headless journal. Keep exported
images private and use the evicted receipt's `operationId`.

```sql
SELECT json_extract(p.payload_json, '$.filesystem.beforeContent') AS before_content,
       i.written AS published_content, i.after_hash AS published_sha256
FROM obsidian_note_replace_plans p
JOIN obsidian_upstream_images i USING (operation_id)
JOIN obsidian_upstream_observations o USING (operation_id)
WHERE p.operation_id = :operation_id AND o.status = 'evicted_upstream'
  AND i.recovery_expired = 0;
```

Read the current note and review the before, published, and current versions.
Reapply only the intended missing edits, preserving intervening work and
managed date properties. Seal the reviewed merge with
`obsidian_note_replace_plan`, the current read's `expectedBeforeSha256`, and a
fresh idempotency key. Review and apply that plan separately. A concurrent edit
makes the plan stale. If the path is absent, first verify whether the note was
renamed or deliberately deleted. To recreate it after review, use
`obsidian_note_create_plan` with the exclusive create precondition and let the
date policy supply the managed fields. The monitor observes and records.

## Operon without Desktop

Set `MCP_TOOL_PROFILE=tasks` (or use `operational` or `full`). In all three headless modes, `operon_list_tasks`, `operon_query_tasks`, `operon_get_task`, `operon_find_tasks`, `operon_get_relationships`, `operon_get_configuration`, `operon_status`, `operon_resolve_task`, and `operon_validate` read the synchronized copy. `operon_query_saved_filter` takes an exact ID from `operon_get_configuration`.

The reader scans cached Markdown for inline checkboxes with an `operonId` and `{{key:: value}}` fields, and file tasks identified by YAML frontmatter. A folder such as `_Operon` is a creation destination. An identified file task can live elsewhere. Task IDs, dates, recurrence rules and occurrence IDs, stored relationships, and managed fields come from those two formats. The reader ignores fenced examples and comments. Indentation alone does not assign a parent.

Sync `.obsidian/plugins/operon/data.json` as well as the notes. It supplies workflow pipelines, status IDs and terminal flags, priorities, key mappings, excluded folders, creation settings, and saved filters. Both flat settings and versioned packages (2 and 3) are supported. Without this file the reader can decode canonical fields, and the configuration and saved-filter tools report `operon_filesystem_configuration_missing`. The plugin manifest supplies the version when present. Pins can be read from the data package or the older `state/pinned-tasks.json` sidecar. Runtime indexes, active trackers, recurrence-series automation, reminder delivery, serial allocation, and calendar caches stay with the plugin.

The upstream [storage specification](https://www.operon.cc/docs/docs-046-plugin-data-and-state-files/) describes the plugin-side state, including separate recurrence and tracker JSON files, reminder delivery records, and the rebuildable runtime index.

Every filesystem read reports `source: "filesystem"`, `freshness`, `cacheStatus`, `lastRefreshAt`, `lastRefreshCompletedAt`, and `partial`. Treat `partial: true` as an incomplete index during startup, refresh, or a cache error. Where exposed, `forceRefresh` updates the shared index from disk. A completed refresh describes the local copy. Older settings without a pipeline list still allow task reads and report that workflow resolution is unavailable.

Set `OPERON_TIMEZONE` to the Desktop vault's IANA zone if the server uses a different zone. The reader checks this override and the plugin setting if present. A nonempty invalid `OPERON_TIMEZONE` prevents startup. Process `TZ` affects the server default and still produces a warning. It applies the same zone to file timestamps and relative date filters. Responses include `timeZone` and `timeZoneSource`. They include `timeZoneWarning` when the reader uses the server's default zone or falls back to UTC because that zone is unavailable.

The finder uses local ranking and stored dates. Relationship reads expose stored edges and their derived inverses and hierarchy. Validation, finder scores, revision tokens and configuration metadata can differ from Desktop. The capability doctor reports Operon reads as ready when the cache is ready and `data.json` is valid. Native mutation authority, runtime relationship inference, folder-template discovery and active timers require Desktop. The compatibility timer tool returns `operon_filesystem_live_required`. Saved filters support nested groups, folder trees alongside common checkbox, text, date, list, tag and persisted pin conditions. `thisWeek` follows Operon 4.6's Monday-to-Sunday rule. Ascending date sorts put empty values first. Empty statuses come last in either direction. A folder sort leaves the order to the next criterion. Once all saved keys tie, headless compares the NFC vault-relative path in ordinal order, then the numeric source line (zero for file tasks), then the Operon ID. If those also tie, it compares the original path spelling in ordinal order. This order is applied before pagination. The Desktop Operon 4.6.0 bundle was observed to preserve its index insertion order within ties, so the raw sequence inside a tie is outside the Desktop parity contract. Runtime-dependent fields and unsupported operators or sorts return `operon_filesystem_filter_unsupported`.

The task list uses the Developer API V1 Bridge's `warm` tier and canonical priority IDs, and omits native checklist progress. File-task creation falls back to filesystem birthtime when available. A limitation warns that this can reflect the arrival of a synchronized file. A file task uses the later of its stored modification time and its file mtime in the configured zone, as Operon 4.6 does. An inline task uses its own stored modification time. The index skips dot paths and applies Operon exclusions over the available shared-cache files. A configured cache exclusion produces a warning that the two scopes may differ. Grouped and dynamic saved filters return an explicit unsupported error, and continuation cursors bind to the generation that produced them.

Headless `operon_get_configuration` reports known differences and their reasons in `configurationDifferences`. It adds the seven fixed Developer API fields and derives minimal file templates from the pipelines. The response marks Desktop's folder-template candidates as `unknown`. It retains stored sync directions, language, parent targets, index settings, and documentation settings. Headless reads saved filters directly from disk, including when Bridge 0.9.9 reads the catalog's top-level `filters` while Operon 4.6 publishes its definitions under `policies.filters`.

### Governed Operon mutations

`headless-filesystem` supports the existing `operon_create_task`,
`operon_update_task`, `operon_transition_task`, `operon_list_pending_recoveries`
and `operon_recover_mutation` schemas. Use Operon 4.6.0, canonical scalar
field names, a complete shared-cache view and the governed Markdown date
policy. Operon writes require an atomic exchange even when the transient-absence
fallback for other notes is configured. Apply requires
`OPERON_MUTATIONS_ENABLED=true` and a writable MCP policy.

| Tool | Accepted filesystem scope |
| --- | --- |
| `operon_create_task` | Append a standalone inline task to an existing note named by `task.targetPath` |
| `operon_update_task` | Inline description or tags. Priority, due date and earliest start date on canonical inline or simple scalar file tasks. Clear a supported scalar with an empty string |
| `operon_transition_task` | Configured status, stable status ID or intent from the task's pipeline. A terminal status sets the matching checkbox and local completion or cancellation date |
| `operon_resolve_task` | Filesystem ID, exact locator, path or name and local text match. Ambiguity is reported explicitly |
| `operon_list_pending_recoveries` / `operon_recover_mutation` | Same-plan reconciliation of the filesystem journal. Recovery uses `recovery.kind="developer-api"` and requires full write policy. Both calls require an empty Operon mutation path allowlist |

Run a dry-run first and use a different idempotency key for apply. A dry-run
can seal a preview under `MCP_WRITE_MODE=readonly` without changing the vault.
A same-status transition or a clear on an absent field returns `noChange` with
empty `fieldValues`. For an update or transition, pass the filesystem revision
from the current task read.
It binds the note bytes and settings. A concurrent edit causes `CONFLICT`.
The writer seals the exact bytes in the shared note journal and writes task
timestamps in `OPTIMIKE_VAULT_TIMEZONE`. Set it to the timezone of the devices
running Obsidian, where Operon uses the process's local time. The note's own modification stamp
follows the governed date policy. Receipts use `source: "filesystem"`.
If the acknowledgement is lost, repeat the identical request with its apply
key to read the established result or reconcile the returned recovery reference.
If another device edits the note after an interruption before staging, recovery
records a terminal `CONFLICT` and preserves the edit.
Before staging, a change to Operon settings or runtime state also closes recovery with `CONFLICT`, while an unavailable atomic exchange leaves it pending.

The filesystem writer refuses repeating, tracked or related tasks and
transitions that can unpin, move or archive a task or update project serials. File creation, automatic inline
routing, templates, rich fields and unmanaged properties require Desktop.
Start/end datetimes, estimates and any update to a task with stored start or end
times require Desktop because Operon can derive scheduled dates, end times and
additional workflow effects. See the [Operon 4.6.0 scheduling rules](https://github.com/hasanyilmaz/operon/blob/4.6.0/src/core/scheduling-rules.ts).
Compatibility profiles retain explicit Desktop-required refusals for adoption
(Tasks metadata conversion), periodic creation and scheduling (Daily/Weekly
routes), batch updates (multiple sources), pinning (plugin data), relationships
(reciprocal edges and aggregates), recurrence (series state and next
instances), relocation and conversion (multiple sources).

Run `node scripts/test-operon-headless-writes.mjs` after the build to compare
the produced bytes with synthetic captures of the Operon 4.6.0 source writer
and inline serializer. The file-task captures use the upstream test adapter's
YAML stub. Obsidian's `stringifyYaml` and end-to-end Desktop/Bridge writes remain
unverified. Like Operon, headless refuses a BOM before file-task frontmatter
with `malformed-frontmatter`. Headless preserves inline BOM and original line
endings. Desktop can rewrite edited lines or frontmatter with LF.

### Operon parity harness

Run `npm run build` and `npm run test:operon-headless` to exercise MCP against a synthetic vault and a stubbed Local REST Bridge. For a manual comparison, open a disposable copy in Desktop, enable Operon and its read-only Bridge, and wait for its index. Put a file named `operon-parity-copy.md` at the copy's root with a single line `operon-parity-copy: <new UUID>`. Set `OPERON_PARITY_LOCAL_REST_URL` to the loopback endpoint and `OPERON_PARITY_LOCAL_REST_KEY` to its key, then run:

```bash
node scripts/operon-headless-parity.mjs /path/to/disposable-vault-copy
```

Use `OPERON_PARITY_VERIFY_SSL=false` only for a self-signed loopback endpoint. The harness checks the marker through REST, uses private temporary caches, pages both versions of `operon_list_tasks`, and compares configuration and validation. It checks the first finder page, depth-one relationships for up to ten tasks, and all pages of each saved filter. Saved-filter parity compares the order of distinct sort groups and the member IDs of each tied group. A separate check requires the exact headless sequence to match across page sizes. The output reports separate aggregate counts for known configuration differences and unavailable comparisons. Runtime versions, revision tokens, the source kind and the `sourceMtime` transport field are excluded. Unexpected differences give a nonzero exit status. Keep the copy unchanged for the comparison.

## Shadow parity on a live server

Set `MCP_SHADOW_PARITY=true` on an `OBSIDIAN_RUNTIME_MODE=live` backend with
an explicit `OBSIDIAN_VAULT`. The default is disabled. Enabling the mirror
requires Node 24.10 or later with SQLite's native authorizer. Startup fails
if the authorizer is unavailable. Node 22 mirror tests use synthetic vaults.
`MCP_SHADOW_REPLICA` can point to an absolute replica path. By default the
mirror reads the live vault's files. The regular response goes to the client
first. A separate read-only process replays sampled note, frontmatter, link,
listing, global search, Bases and Operon reads with an in-memory filesystem
cache. Node permissions restrict ordinary filesystem calls to reads of the
app, vault copy and optional heartbeat. A symbolic link or directory junction
inside an allowed directory can still let the mirror read outside that
directory. Check the vault or replica for links to private data before using it.

SQLite has its own protections because its native file I/O falls outside
Node's filesystem permission checks. A guard loads before the read services,
opens only `:memory:` connections, keeps temporary storage in memory, and
blocks SQL for attachment, detachment, vacuuming, extensions and unrestricted
PRAGMAs. Startup refuses unexpected Node preloads or earlier SQLite loading
and checks the guarded SQLite export before opening the read services.
The guard disables file backups and extension loading. SQLite's authorizer
also denies `ATTACH`, `DETACH` and PRAGMAs outside the same allowlist. The
guard enables SQLite defensive mode and sets the attachment limit to zero
when the runtime exposes those controls (both are active on Node 24.17).
Native Bases views and filesystem-unsupported
Operon filters can produce a refusal. Opaque Desktop continuations are refusals.
Operon compares order between groups and membership within complete ties.
A page containing only a truncated tie is excluded from the agreement rate.

| Setting | Default |
| --- | --- |
| `MCP_SHADOW_SAMPLE_RATE` | `0.05` probability per eligible call |
| `MCP_SHADOW_QUEUE_SIZE` | `4` retained requests, including the active replay |
| `MCP_SHADOW_BUDGET_MS` | `5000` ms per replay with a warm worker |
| `MCP_SHADOW_COLD_BUDGET_MS` | `120000` ms when starting a worker and its first scan |
| `MCP_SHADOW_MIN_INTERVAL_MS` | `15000` ms between replay starts |

One worker runs at a time. A replay deadline records a budget error, abandons
the comparison and keeps the worker warm. An in-progress cache refresh can
settle before another replay starts. Consecutive deadlines cause exponential
backoff. A separate hard watchdog stops a worker that fails to settle.
The worker refreshes its index at most once per minute unless a tool
requests a refresh. Large payloads and samples that exceed capacity may be
skipped. A cold full scan on a large vault may need a larger budget.

Run `npm run shadow:parity -- pause` or `npm run shadow:parity -- resume` with
the backend's `OBSIDIAN_VAULT`, replica setting and app state environment to
toggle it while running. `npm run shadow:parity -- report` prints aggregate
agreement by tool among comparable calls, discrepancy frequencies and p50,
p95 and maximum upstream lag bounds. Lag requires an
`OBSIDIAN_SYNC_HEARTBEAT_FILE` bound to the replica. When evidence is absent,
the lag is unknown.

The private journal lives in the app state directory under
`optimike-obsidian-mcp/shadow-parity`, with one 4 MiB active file and one
archive. The journal uses a locally generated key for argument fingerprints
and hashes up to four vault-relative paths per discrepancy by default.
`MCP_SHADOW_PATHS=omit` omits paths and `MCP_SHADOW_PATHS=clear` stores them
in plain text. Agreement records carry an empty path list. The report
distinguishes compared, never comparable and unsampled tools. It also counts
journal locks recovered after a dead owner or stale ownerless lock.
The shareable files are `shadow.jsonl` and its rotated archive
`shadow.1.jsonl`, provided all their records were produced with hashed or
omitted paths. Keep any journal produced with `MCP_SHADOW_PATHS=clear` private,
including records in the archive. Keep the containing directory and its
`fingerprint.key` private.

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
- local Bases list and schema inspection are available. Base rows require
  Obsidian and the Bases Bridge. In headless mode, `bases_query` requires
  `property_only: true` for a [Markdown property scan](../OPERATIONS.md#required-dependencies).

## Guarded Writes

Only after the read-only server profile is green:

1. Switch a copied or dedicated vault to `OBSIDIAN_RUNTIME_MODE=headless-guarded`.
2. Keep `MCP_WRITE_MODE=guarded`.
3. Create a new sandbox draft only.
4. Seal follow-up body and frontmatter edits with the governed patch tools.
5. Confirm stale hash and traversal writes are blocked.

Before a write test, snapshot the dedicated vault:

```bash
HEADLESS_SERVER_VAULT=/path/to/dedicated-or-copied-vault npm run snapshot:vault
```

The snapshot is not a full backup strategy, but it gives a fast local rollback point for server tests.

## Filesystem Features

Only after the `headless-guarded` step, switch a copied or dedicated vault to `OBSIDIAN_RUNTIME_MODE=headless-filesystem`.

1. For move/delete, require `expectedHash` or `expectedMtime`.
2. For Bases, the filesystem tools create and configure `.base` YAML files. Use [governed Base row patches](base-row-patch-m5.md#writable-headless-modes) to edit several existing notes selected by an eligible table. `bases_upsert_rows` remains a live-only compatibility tool.
3. For Canvas, limit the contract to JSON Canvas structure: create, add text node, connect nodes, validate.
4. Validate with `npm run smoke:headless-filesystem`.

See [Runtime Modes](../OPERATIONS.md#runtime-modes) for same-file write ordering,
conflict detection, and the remaining race with other processes.

Never use this phase to edit existing production notes until the server profile has its own rollback and monitoring story.

## Governed Markdown writes

`headless-guarded` exposes `obsidian_text_patch_*`, `obsidian_frontmatter_patch_*`,
`obsidian_note_create_*` and `obsidian_list_pending_operations` in authoring
profiles. `headless-filesystem` adds `obsidian_note_replace_*` and
`obsidian_operation_revert_*`. Use the same plan, apply, status and recover
calls as live for supported note families. Creation uses plan, apply and status.
Direct append/prepend, search/replace, frontmatter and tag editors are live-only.
Use governed text and frontmatter patches for those edits. Headless omits the
direct batch frontmatter tool.

Plans bind the vault and the SHA-256 of the bytes read from disk, or path
absence for creation. Apply uses the sealed reference and idempotency key.
The filesystem authority serializes cooperating processes on the same host. For
an existing note it fsyncs the stage and exchanges its name with the target in
one filesystem call. This uses `renameat2(RENAME_EXCHANGE)` on supported Linux
filesystems and `renamex_np(RENAME_SWAP)` on supported macOS filesystems. Readers
always have a path to open during that exchange. Creation uses an exclusive
hard link and never replaces an existing note.

The plan probes atomic exchange with two empty temporary files in the target
directory and removes them before returning. If the host or filesystem cannot
exchange names atomically, replacement is refused by default. Windows `ReplaceFileW` with a backup exposed a missing
path to a concurrent reader, so Windows also defaults to refusal. For a vault
without active bidirectional synchronization, you can explicitly set
`MCP_HEADLESS_ALLOW_TRANSIENT_ABSENCE=true` to allow the legacy move-aside and
exclusive-link sequence. **Do not use this option with active bidirectional
synchronization.** That sequence has an observable absent path. Its Windows
sharing-violation retries take about three seconds and recheck the sealed hash.

Postflight verifies the displaced bytes against the sealed hash and re-reads the published file. Receipts
identify `headless-filesystem`. If an external edit was displaced and the target
still contains the unchanged staged inode, a second atomic exchange restores the
edit and ends in `conflict`. The journal retains the staged version. If the
second exchange races with another write, the journal retains the available
versions. `headless_displaced_edit` identifies an `outcome_unknown` receipt
when the initial stage is still in place or when the second exchange itself
displaced a write and the restored target is intact. In full write mode, use
`obsidian_operation_revert_plan/apply` with the original plan reference to
restore that displaced edit byte-for-byte. The revert is sealed against the
recorded target hash. If a newer edit already occupies the note, the operation
ends in `conflict` and keeps the journal evidence without offering restoration.
When restoration would replace another concurrent edit, status and the revert
plan identify it as `replacesConcurrentEdit` with its SHA-256 and observation
timestamp. The filesystem modification timestamp is included when available.
To restore the replaced edit later, pass the committed revert's `planRef` to
`obsidian_operation_revert_plan`. The new plan checks the hash of the version
currently installed before replacing it.
A process holding an old file open can still write to it after its final check.
A committed restore settles its source as `conflict` and the source status
returns `restoredByPlanRef` in place of the pending restore warning.

With the `tasks` profile, a stdio proxy whose shared backend lacks runtime-mode
metadata hides live-only Operon tools and reports an upgrade warning in status
and on stderr.

Put the shared cache outside the vault. The default governed journal is next
to it and uses the vault identity across writable modes. It falls back to local
state when the cache is inside the vault. The per-vault lock directory lives
in local state independently of the journal override. Cooperating processes
must share local state. `MCP_HEADLESS_GOVERNED_JOURNAL_PATH` selects an absolute
path outside the vault. Treat the journal like vault data. After 30 days, the
journal automatically purges terminal filesystem rows and settled divergences
whose witnesses are gone. Rows with files on disk keep their before images
until the opt-in sweep can remove them. Automatic retention and the sweep
both leave rows from a previous vault identity in place and omit them from
the preview. After a vault move or rename, the runtime cannot verify those
rows' witnesses against the current vault.
If the path lock stays busy for 15 seconds, apply returns the retryable reason
`headless_vault_lock_busy`. Status shows `failed` and the attempt made no write.
Use a fresh plan and idempotency key after the lock is released.

Keep the vault's `.obsidian` configuration available, including its enabled
plugins list and Frontmatter Date Manager settings. The authority reads
property names, the supported local-time format (minute or second precision)
and ordered exclusion rules. It honors the core Templates and Templater
folders. Managed creation uses the application timestamp on new notes and file birth
time when initializing a missing creation property on an existing note.
Set `OPTIMIKE_VAULT_TIMEZONE` to the IANA timezone used by the devices that edit
the vault. Set the server process `TZ` to the same zone. An explicit plugin zone
must also agree. If you use the headless Operon reader, set its `OPERON_TIMEZONE`
to the same value. Process `TZ` alone does not qualify the date policy. The authority writes
plain YAML date scalars and respects the selected content hash scope, the
Canvas.md exclusion and the drawing toggle. Edits inside the configured minimum
interval still apply and preserve the existing modification timestamp. Agents cannot supply manager-owned fields. Missing or
unsupported settings close the write path.
The headless compiler validates local YAML and preserves BOM and line endings.
Desktop provides native YAML serialization and metadata types in live mode.

After an interrupted apply, call status on the original reference. It can
settle a write that never published, or reclaim the staged hard link after
creation. An interrupted native exchange leaves a complete file at the target.
Startup also reconciles its journaled temporary witness before serving tools.
For the opt-in legacy sequence, startup and the first status restore a missing
original through an exclusive link and report a conflict. A staged write never replays.
To undo a committed write, plan a revert using its original plan reference
and path, then apply the new plan. The current hash must match the original
operation's after hash. Existing notes restore the retained content with
date policy applied. Undoing a creation restores path absence and requires
`MCP_WRITE_MODE=full` and journal storage on the same filesystem as the vault.

### Base queries and edits

`bases_get_schema` reads Base metadata and formula definitions. Its local
projection exposes mapping-valued filters. In headless, `bases_query` with
`property_only: true` scans cached Markdown
properties with optional caller filters using equality, alternatives, and
`eq/ne/in/contains/gt/gte/lt/lte`, plus caller sort and pagination. The cached
file fields are path, name, creation and modification times, and size.
This reader does not evaluate Base filters, view filters, formulas, calculated
columns or UI view rules and reports `evaluate: false`.

The row patch selector instead checks the on-disk Base and view filters.
It accepts table views without a row limit, folder membership, literal
`file.path`/`file.basename`/`file.ext` comparisons and Boolean filter trees.
Other expressions refuse explicitly. A nonbreaking space in a disk path
displays as an ordinary space. Competing spellings return
`path_normalization_collision` during plan, apply, recover and revert.
Apply preflights all 1–16 paths, then journals and CAS-writes each note. Status
reports each row and recover resumes the same batch after rechecking pending
hashes. These writes use the date policy and require a writable mode.

### Governed move and trash

In `headless-filesystem` with the filesystem cache and `MCP_WRITE_MODE=full`, call
`obsidian_note_move_plan` with vault-relative source and destination paths and an idempotency key.
The plan inspects indexed Markdown links and attachment embeds. It preserves
the syntax and labels of existing links, including YAML scalars, and adjusts
resolved links in a moved note when they would otherwise lose their target.
It refuses a move that would retarget another note's resolved link. The preview
is capped. More than 100 notes requiring rewrites or 100 backlink sources for
a deletion return `headless_backlink_limit`. The separate safety scan can
inspect up to 1,000 candidate notes, including links to the destination name.
Above that, it returns `headless_backlink_inspection_limit`.
Plans use the same sections as the filesystem link index. If an incomplete
source could affect the paths in the plan, the plan returns
`headless_link_coverage_incomplete`. Moves with `alwaysUpdateLinks: false`
can still proceed.
The plan probes exclusive hard-link publication
before admission. Apply with the original key. A stale plan returns
`headless_plan_stale`.

`app.json` controls link updates through `alwaysUpdateLinks` and paths through
`newLinkFormat`. `useMarkdownLinks` concerns newly generated links. Headless
moves keep existing wikilinks and Markdown links in their original syntax.

A move can rewrite a link under a numeric YAML key and preserve the key's
spelling. Planning refuses when a backlink is stored in a YAML alias or when
the target spelling is decoded from a Unicode escape without a directly
verifiable source span. Protected creation and modification properties also
refuse. These plans return `VALIDATION_ERROR` with reason code
`headless_backlink_rewrite_unsupported` and `details.linkSourcePath`, the
vault-relative path of the note containing the link. The Desktop capture
rewrites the alias, escaped link and creation property when serializing the
frontmatter.
A single YAML value such as `"[[A]] [[A]]"` is one unresolved reference and
is left unchanged.
See [Obsidian's Files and links settings](https://obsidian.md/help/settings#files-and-links).

Call `obsidian_note_delete_plan` to inspect incoming links. Submit a new plan
with `acknowledgeBacklinks: true` after examining nonempty backlinks.
The original file moves to a free path under `.trash` by default. The MCP also
accepts `trashFolder` or `trashFolderPath` as local folder overrides.
Explicit `trashOption: "system"` and `trashOption: "none"` are refused.
When the setting is absent, the MCP uses vault trash to provide a restorable
destination inside the vault without a Desktop system-trash adapter.
[Obsidian Desktop defaults to system trash](https://obsidian.md/help/manage-notes).

Both operations update the affected cache and index paths and re-read the
filesystem for the postflight receipt. Later status calls return that completion
evidence with `cache: "recorded"` and `postflightSource: "recorded"`. After
interruption, call `*_status`.
Use `*_recover` with the same reference and key when `recoveryAllowed` is true.
If an external edit prevents recovery, `abandonAllowed` permits
`*_recover` with `action: "abandon"`. This releases the reservation for manual
repair. The receipt retains `nextAction: "manual_repair"` and includes
`repairProofs` with paths, SHA-256 hashes and inverse edits. The inverse ranges
are UTF-16 offsets into the rewritten file and are ordered from the end to the
start of the file. Compare the current hash with `afterSha256` before using
the inverse edits. The private journal retains the original text
(`headless_file_operations.payload.rewrites`).
An attempt with no published file effect releases the reservation and reports
a conflict. Recovery or abandonment cleans the operation's addressable staging files.

The same-filesystem hard-link probe uses its own temporary files and can return
`hard_links_unsupported`. One background startup sweep checks for leftovers.
Recovery checks the vault root and folders on paths recorded in the plan.
A legacy probe with a single link is preserved. Status lists such paths under
`probeCleanup.orphanedLegacyProbes` for manual review.
Each replacement is atomic. Other file writers remain outside these locks, and
several replacements can be visible partway through. The workflow is scoped to
a copied or dedicated vault. See the [ADR](adr/ADR-External-Reference-Integrity.md#vault-only-moves)
for its distinction from external-document relocation.

`operational` prefers these tools. The `full` profile also retains the older
direct move and delete tools, whose hash/mtime checks apply to a single file.

### Local journal maintenance

Run this from the installation directory with the same vault, headless mode,
journal and local state configuration as the server.

```sh
node dist/headless-journal-maintenance.js --dry-run
node dist/headless-journal-maintenance.js --apply <planDigest>
```

Review the preview before supplying its digest. Preview writes neither journal
records nor WAL frames. When a writer is active or has crashed, SQLite may
touch the `-shm` index, which holds no journal records. Early Node 22 versions
without SQLite URI support can also create empty sidecars for a closed journal.
The sweep runs only on request.
It drops terminal entries and settled divergences older than 30 days and their exact staging
witnesses when the journal proves it retains the same bytes. In the vault, it
only considers `.mcp-write-<operation UUID>.tmp`, `.mcp-write-<operation UUID>.bak`
and empty `.mcp-exchange-<probe UUID>-a.tmp` or `-b.tmp` files older than 24 hours.
Outside the vault, it uses the configured journal and its own `.removed` directory.
It skips symbolic links, recent probes, unproven witnesses, work still pending
recovery, and entries whose lock shard is busy. It keeps a non-committed `.bak`
and its row unless the current note matches the operation's before or after
hash. On Windows it reports sharing violations and access denials together.
On Linux it reports a candidate's access denial as `file_access_denied`.
It skips these candidates and continues. At server startup, empty
orphan exchange probes are cleaned under the same probe lock when available.

After a crash or stale preview, run a new dry-run. The sweep retains the journal
entry until its verified duplicate witnesses have been removed.

## Server Go/No-Go

Go when `test:runtime`, `smoke:headless-server-profile`, a short then longer long-run validation, and `npm pack --dry-run` are green. No-go if the server vault still shares the live Desktop location, the cache lives inside the vault, or writes are enabled before snapshot/rollback.
