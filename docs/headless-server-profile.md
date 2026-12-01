# Headless Server Profile

French version: [headless-server-profile.fr.md](headless-server-profile.fr.md)

Related docs: [README](../README.md), [Operations](../OPERATIONS.md), [Runtime Capability Matrix](runtime-capability-matrix.md), [MCP Routing Guide](mcp-routing-guide.md), [Linux Headless Multi-client Pilot](headless-multiclient-pilot.md)

This profile is for a dedicated server or copied Sync vault. It keeps the stable release posture: read-only first, guarded writes only after the read-only profile is proven.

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
After that, `indexFreshness` reports `current` or `lagging` with `lagNotes`.
Freshness is relative to the cache, whose own refresh state is reported
separately. Disk freshness and anchor validation remain unknown.
`incompleteSources` lists up to 100 paths and their reasons. The total is in
`incompleteSourcesTotal`. If a note exhausts the parser's memory, the index
records it as `parse_failed` and continues indexing the other notes. Editing
the note allows the next refresh to try it again. Treat sources marked
incomplete as unsuitable for link repair.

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
