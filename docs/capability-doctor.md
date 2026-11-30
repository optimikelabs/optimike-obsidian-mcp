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
- `available`: current or recent evidence indicates that the backend is usable;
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
Semantic search is usable only when its index runtime and query embedder are
enabled and a bounded live probe loads at least one valid vector from the
current source. `semantic_query_embedding_disabled` reports an intentionally
disabled `ENABLE_QUERY_EMBEDDING` switch, while `semantic_index_unavailable`
and `refresh_semantic_index` cover a missing, empty, malformed or stale index.
`semantic_embedder_unavailable` and `configure_query_embedder` report a
query provider that cannot be built or has failed its latest query check.
For example, a Smart Connections built-in model index requires the optional
`@huggingface/transformers` package.
During a cache load younger than two minutes, a deadline reports
`semantic_index_loading` with `wait_for_semantic_index`. The capability is
`degraded`. A previously validated persisted index plus a buildable query
provider allow a search to wait for the load. With neither this pair of checks
nor recent evidence of usability, `available` is false. A persisted index whose
query provider is unusable reports `semantic_embedder_unavailable`.
Otherwise a deadline reports `semantic_probe_timed_out`. The doctor never
sends a test embedding request.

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

This prevents a static profile catalogue from claiming that a governed tool is
discoverable when the corresponding Bridge runtime was not actually mounted.

## Bounded live probes

One status call starts the Local REST, Atomic Write, Bases Atomic, Operon and
semantic index probes in parallel when configured. The per-probe deadline is
2.5 seconds. A slow probe reports `degraded` with `retry_capability_probe` and
one of `local_rest_probe_timed_out`, `bridge_probe_timed_out` or
`semantic_probe_timed_out`. Use the reason to distinguish a slow check from an
observed refusal, missing Bridge, failed connection, or incompatible contract.
These failures report `unavailable` for the affected capability. Policy and
grant restrictions on a usable backend report `blocked`. A completed,
successful check with authorization reports `ready`, and the profile may
report `hidden` when it intentionally omits the tools.

For a slow probe, `lastSuccessAt` is an optional UTC timestamp. A usable probe,
live `operon_status`, or successful semantic query can supply evidence in the
serving process. Evidence up to 60 seconds old can keep `available: true`.
With older or missing evidence, `available` is false unless a current fallback
is available. A confirmed failure clears the prior evidence for the capability.
Every status call checks again. A deadline cannot renew the timestamp or
authorize an operation. For a slow read, you can retry the check or call the
read tool directly. For writes, use the exact plan or dry-run and consult its
current authorization before applying.

Raw HTTP errors, Bridge responses and exception messages stay outside the manifest.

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
