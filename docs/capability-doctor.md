# Runtime Capability Doctor

French version: [capability-doctor.fr.md](capability-doctor.fr.md)

`obsidian_runtime_status` is the single canonical diagnostic surface for the
active Optimike MCP process. It keeps the existing redacted runtime status and
adds `capabilityManifest`, a versioned JSON contract. No additional MCP tool is
introduced.

Use it when a tool is absent, a Bridge is cold, Operon appears read-only, or an
HTTP request was rejected by admission control. The doctor observes state only:
it never repairs a runtime, grants a capability, starts a plugin, or mutates the
vault.

## Contract

The first public contract is `capabilityManifest.contractVersion: 1`. Every
capability reports three independent facts:

- `discoverable`: at least one preferred tool for the capability is present in
  the active MCP profile and concrete server instance;
- `available`: the current check confirms the backend or a documented fallback is usable;
- `authorized`: the current credentials, Bridge switch, or Operon grant allows
  the capability.

These booleans must not be collapsed. For example, an Operon mutation can be
discoverable and technically available while `authorized: false` because its
Developer API grant is still pending. A healthy Canvas Bridge can also be
available and authorized while `discoverable: false` under the `standard`
profile.

Each entry also provides:

- `state`: `ready`, `degraded`, `blocked`, `unavailable`, or `hidden`;
- `reasonCode`: a closed, stable machine-readable cause;
- `nextAction`: one safe, closed action code;
- `preferredTools`: bounded canonical tool names, never caller or backend data.

The manifest covers Local REST, vault reads, semantic search, the governed
Note replacement, body text patch, Frontmatter, Canvas and Base lifecycles, and Operon reads and writes.
Semantic search requires its index runtime and query embedder to be enabled.
A completed readiness probe must observe at least one valid vector from the
current source. `semantic_query_embedding_disabled` reports an intentionally
disabled `ENABLE_QUERY_EMBEDDING` switch, while `semantic_index_unavailable`
and `refresh_semantic_index` cover a missing, empty, malformed or stale index.
`semantic_embedder_unavailable` and `configure_query_embedder` report a
query provider that cannot be built or has failed its latest query check.
For example, a Smart Connections built-in model index requires the optional
`@huggingface/transformers` package.
During a cache load younger than two minutes, a deadline reports
`semantic_index_loading` with `wait_for_semantic_index`. The capability is
`degraded` and usable when it has a previously validated persisted index and
a buildable query provider. A search can wait for the in-flight load. Without
that evidence, `available` remains false. A known unusable query provider for
a persisted index reports `semantic_embedder_unavailable`.
Other deadlines report `probe_slow`. The doctor never sends a test embedding
request.

**Cold semantic cache.** Semantic search reads Smart Connections vectors through
a derived SQLite cache. After a restart or an upgrade, the first load reads them
again (several seconds on a large vault; the upgrade to 3.18 rebuilds the cache
once). By default the server starts that load at startup
(`SEMANTIC_SEARCH_PREWARM=true`), keeps the loaded snapshot for 60 s between
source checks (`SMART_ENV_CACHE_TTL_MS=60000`), and the doctor waits 2.5 s for
its probe. A search issued during the load waits for it and answers.

Operon cached reads are reported as `degraded` with
`operon_snapshot_fallback`; cached state is never presented as proof that a
mutation can run or was applied.

On a headless runtime, `operon-read` follows what the filesystem read tools
serve:

- Operon settings present, the shared cache ready and no custom vault
  exclusion: `ready`.
- No usable Operon settings (`data.json` absent, or legacy data without a
  pipeline list): `degraded` with `operon_settings_unavailable` and
  `load_or_update_operon`. The tools decode the canonical fields from the
  vault; workflow status, file checkbox state and saved filters need the
  plugin settings.
- The last cache refresh failed on some notes, for example a note the server
  cannot read: `degraded` with `operon_notes_unreadable` and
  `check_vault_filesystem`, with or without Operon settings. A read whose
  scope can include an unreadable note is refused with
  `operon_filesystem_note_unreadable`; the other reads answer.
- Custom vault exclusions (`OBSIDIAN_VAULT_EXCLUDE_PATTERNS` beyond the
  defaults): `unavailable` with `operon_vault_exclusions_configured` and
  `use_live_runtime`, whatever the cache state. The excluded notes can hold
  tasks in any scope, so every task read is refused with
  `operon_filesystem_inventory_incomplete`; the Desktop Bridge serves them.
- An Operon configuration file the reads load cannot be parsed (`data.json`,
  the plugin `manifest.json`, or `state/pinned-tasks.json` when `data.json`
  holds no pin state): `unavailable` with `operon_configuration_invalid` and
  `check_vault_filesystem`, whatever the cache state. Every task read is
  refused with `operon_filesystem_configuration_invalid`. The manifest and
  the read tools load and validate these files with the same code.
- No task served: `unavailable`. This happens without the shared cache, while
  the cache is being built, with an invalid Operon configuration file, with
  custom vault exclusions, or when a refresh failed without listing every
  unreadable note (more than 200 notes, or a failure not tied to a note).
  `operon_status`, `operon_get_configuration` and `operon_validate` can still
  answer, with counts, settings or violations, but no task.

When several of these conditions hold, the reason codes follow a fixed order.
The read tools check, in this order: the shared cache (none:
`operon_filesystem_cache_unavailable`), its source (refreshed from Local REST:
`operon_filesystem_cache_source_unverified`), the Operon configuration files
(`operon_filesystem_configuration_invalid`), then custom vault exclusions
(`operon_filesystem_inventory_incomplete`) and the notes in the read's scope.
The manifest reports a configuration file the reads refuse (unreadable, not
JSON or of the wrong shape), then custom exclusions, whatever the cache state,
because both still refuse every task read once the cache is ready. So with custom exclusions and no shared cache,
the manifest says `operon_vault_exclusions_configured` and the tools answer
`operon_filesystem_cache_unavailable`; with custom exclusions, an invalid
`data.json` and a ready filesystem cache, the manifest says
`operon_configuration_invalid` and the tools answer
`operon_filesystem_configuration_invalid` (without a shared cache they answer
`operon_filesystem_cache_unavailable`).

`operon-write.operations` projects every public mutation route separately.
`operon_mutations_disabled` means the Bridge write switch is off.
`mcp_operon_mutations_disabled` means the separate MCP apply opt-in remains
off, while `write_policy_blocked` and `operation_policy_blocked` preserve the
global or operation-specific `MCP_WRITE_MODE` boundary. Dry-runs can remain
available without claiming that apply is authorized.
The same `write_policy_blocked` boundary applies to governed Note,
Frontmatter, Canvas and Base writes. `operon_duplicate_conflicts` makes both
Operon read and write readiness unavailable until duplicate identities are
resolved.
`operon_capability_not_advertised` means the latest status snapshot does not
advertise that exact operation; the safe next step is to invoke its exact
dry-run/plan path so Operon can negotiate only that capability. The doctor does
not request the grant itself. A mix of advertised and cold operations is
`operon_partial_capabilities`, never a blanket write authorization.

## Profile, runtime, and authorization are separate

The doctor distinguishes three common absence causes:

| Cause                                                             | `reasonCode`               | Safe action           |
| ----------------------------------------------------------------- | -------------------------- | --------------------- |
| The selected profile intentionally hides the family               | `profile_hidden`           | `switch_tool_profile` |
| The runtime mode cannot host the family                           | `runtime_mode_unavailable` | `use_live_runtime`    |
| The mode and profile allow it, but its runtime did not initialize | `runtime_not_initialized`  | `restart_mcp_runtime` |

Note creation and note, property and Base-row edits are `blocked` with
`unsupported_date_property_configuration` and `review_date_plugin_settings` when
an active date plugin uses settings that cannot be verified after a write.
Templates and paths excluded from date management remain writable.

This prevents a static profile catalogue from claiming that a governed tool is
discoverable when the corresponding Bridge runtime was not actually mounted.

## Bounded live probes

One status call runs the configured Local REST, Atomic Write, Bases Atomic
and Operon probes in parallel. It starts the semantic probe once the HTTP
probes have settled, so a cold semantic validation cannot delay the HTTP
observations for that call. Each probe has 2.5 seconds. A deadline normally
gives `degraded`, `probe_slow`, `retry_capability_probe` and both
`available: false` and `authorized: false`. `degraded` can also describe a
usable fallback. Read the reason and both flags before acting.

A known local write restriction still gives `blocked` with its own reason
when a probe is slow. Local REST authentication refusal also remains
`blocked`. An observed Bridge failure gives `unavailable` for operations
requiring that Bridge. Operon can still report `operon_snapshot_fallback` for
reads when a live check returns a failure and an existing read snapshot is
usable. A successful authorized check is `ready`, and a profile that omits the
tools reports `hidden`.

A slow check is evaluated for the current status call. For a read, retry the
check or call the read tool directly. For a write, consult the exact plan or
dry-run and its authorization before applying. Raw HTTP errors, Bridge
responses and exception messages stay outside the manifest.

The HTTP admission projection contains aggregate counters only. `pressured`
means queueing, rejection, timeout, or cancellation has been observed by the
current process. If the doctor request itself cannot be admitted, the public
admission error is authoritative: retry after the advertised bounded delay.

## Privacy boundary

The doctor never returns:

- vault or journal paths;
- Local REST or Bridge URLs;
- API keys, authorization headers, binding fingerprints or configuration
  hashes;
- note, Frontmatter, Base, Canvas, task, or error content;
- raw Bridge diagnostics or raw exception messages.

The contract is tested through the pure projection, a real in-memory MCP call,
the immutable HTTP profile routes, and timeout fixtures. Run:

```bash
npm run test:capability-doctor
```

The release canary is read-only but must target the disposable Pilot 2 vault.
It starts the exact candidate, calls the doctor through `standard`, `authoring`,
`tasks`, and `full`, verifies all three Bridges plus Operon, writes one redacted
JSON proof in the OS temporary directory, and records `vaultMutations: 0`:

```bash
CAPABILITY_DOCTOR_CANARY_CONFIRM=I_UNDERSTAND_THIS_IS_A_READ_ONLY_PILOT_2_CANARY \
OBSIDIAN_API_KEY=... \
OBSIDIAN_BASE_URL=http://127.0.0.1:... \
OBSIDIAN_VAULT=/absolute/path/to/pilot-2 \
npm run smoke:capability-doctor-live
```

Related authorities: [Tool Surface Profiles](tool-surface-profiles.md),
[Runtime Capability Matrix](runtime-capability-matrix.md),
[Bridge Lifecycle Recovery](bridge-lifecycle.md), and
[Operations](../OPERATIONS.md).
