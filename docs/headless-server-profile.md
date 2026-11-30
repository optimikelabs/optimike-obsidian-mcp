# Headless Server Profile

French version: [headless-server-profile.fr.md](headless-server-profile.fr.md)

Related docs: [README](../README.md), [Operations](../OPERATIONS.md), [Runtime Capability Matrix](runtime-capability-matrix.md), [MCP Routing Guide](mcp-routing-guide.md), [Linux Headless Multi-client Pilot](headless-multiclient-pilot.md)

This profile is for a dedicated server or copied Sync vault. It keeps the stable release posture: read-only first, guarded writes only after the read-only profile is proven.

## Optional filesystem links

Set `OBSIDIAN_HEADLESS_LINK_INDEX=true` in `headless-readonly` to expose
`obsidian_note_links` when the shared filesystem cache is enabled. The tool
uses one bounded worker at a time after the cache is ready. Identical concurrent
requests share their result and up to eight distinct requests can be queued
including the active one. It reports links, backlinks and coverage. The queried
note is parsed first. A local Markdown target outranks other basenames. Ambiguous
targets and attachments are separate from broken links. The worker checks
attachments in the source directory, at the root and elsewhere in the vault,
using case-insensitive names and the shortest matching path for duplicates.
The bounded inventory reads up to 32,768 entries, skips symbolic links and
ignores the .git and .obsidian subtrees. Incomplete searches are unindexed.
A dotted name alone does not identify an attachment.
Anchor validation and freshness relative to the disk remain unknown.

The inventory supports up to 12,000 cached Markdown notes and 2 MiB of paths.
An inventory above either limit returns `link_snapshot_capacity` with
`retryable: false`. Narrow the cache scope before retrying. Each worker limits
parsing to 128 MiB of text, 2 MiB per note and 65,536 references. Partial reads
report incomplete coverage. The worker has an eight-second deadline and a
96 MiB V8 old-generation limit. A timeout is non-retryable for the same scope. It does not persist an index.

The setting is off by default. It leaves the Desktop tool and other runtime
modes unchanged.

## Contract

- Use a dedicated or copied vault, not the live desktop vault.
- Keep Obsidian Headless Sync in `pull-only` for the first server validation.
- Keep Optimike MCP in `headless-readonly` until list/read/search/tasks/Bases/status are green.
- Keep MCP cache outside the synchronized vault.
- Use vault exclusions for operational noise, but do not rely on them to stop Obsidian Sync downloads.
- Do not claim Desktop parity. Move/delete, frontmatter or inline tags, batch frontmatter, minimal Bases writes, format validation, and minimal Canvas helpers exist as bounded filesystem/local features, not as Obsidian Desktop behavior.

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
