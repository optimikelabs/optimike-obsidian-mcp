# Optimike Obsidian MCP Tool Surface

This page is the current tool-surface reference for the MCP. It replaces the
older exploratory `*_file` spec: current tools use Obsidian-facing `*_note`
names and runtime-aware registration.

Related docs:

- Tool exposure profiles: [tool-surface-profiles.md](tool-surface-profiles.md)
- Runtime modes: [runtime-capability-matrix.md](runtime-capability-matrix.md)
- Operations: [../OPERATIONS.md](../OPERATIONS.md)
- Governed atomic note replacement: [governed-note-replacement.md](governed-note-replacement.md)
- Pending operation cockpit P5: [operation-cockpit-p5.md](operation-cockpit-p5.md)
- Governed Base formulas P2: [governed-base-formula-p2.md](governed-base-formula-p2.md)
- Agent routing: [mcp-routing-guide.md](mcp-routing-guide.md)
- External roots: [external-roots-setup.md](external-roots-setup.md)
- Operon contract: [operon-mcp-contract.md](operon-mcp-contract.md)

## Exposure profiles

The canonical registry is larger than any one normal agent surface. Runtime
registration and tool-profile exposure are separate filters:

- `standard`, `authoring` and `tasks` expose curated modern surfaces before
  `tools/list`;
- `full` explicitly exposes every tool registered by the active runtime for
  administration and specialized compatibility work;
- a hidden tool remains protected by the same runtime/write/security checks;
  visibility is not authorization.

The current cross-runtime registry contains 113 unique names, including three
optional asset tools. Full live/hybrid registration currently contains 106 names
without them. See
[Tool Surface Profiles](tool-surface-profiles.md) for exact profile semantics.

## MCP Resources

- `optimike://guides/tool-routing`: concise Markdown precedence for canonical,
  governed, direct and compatibility tool families. Clients can read it when
  choosing between overlapping domains; it adds no callable mutation capability.

## Runtime Rules

- `live`: Obsidian Desktop + Local REST API. Full REST-backed note and Bases
  surface. Operon tools use the live Optimike Operon Bridge when installed.
- `hybrid`: cache/filesystem read surface first; live REST tools appear when
  `OBSIDIAN_API_KEY` is configured and the API is available. Operon tools validate
  their snapshot against the live Bridge when reachable.
- `headless-readonly`: read/search/tasks/semantic/runtime/format validation and
  local readonly Bases fallback. Operon tools can only serve a previously
  validated stale snapshot.
- `headless-guarded`: `headless-readonly` plus governed text and frontmatter
  patches, durable note creation and the operations cockpit. Operon remains read-only.
- `headless-filesystem`: `headless-guarded` plus governed note replacement and
  revert, admin move/archive/delete, minimal Bases
  writes, and JSON Canvas helpers. Operon remains read-only.

### Local REST API 5.x contract

The live adapter requires Local REST API 5.0.2 or later within the supported 5.x
line. Targeted PATCH requests use the native JSON instruction format:
`Content-Type: application/json`, with `targetType`, `target`, `operation`, and
the typed `content` or `value` payload in the request body. It does not use the
deprecated 1.x `Operation`, `Target-*`, or `Markdown-Patch-Version: 1` headers.
The vendored YAML and JSON snapshots under `docs/obsidian-api/` are generated
from the
[official 5.0.2 OpenAPI document](https://github.com/coddingtonbear/obsidian-local-rest-api/blob/5.0.2/docs/openapi.yaml).

The Local REST API core no longer provides `/periodic/...` routes. Consequently,
`obsidian_update_note` and `obsidian_search_replace` accept only explicit
`filePath` and live `activeFile` targets. Resolve a daily, weekly, monthly,
quarterly, or yearly note to its vault-relative path before calling these
tools. The optional upstream Periodic Notes API extension is not a hidden
dependency of this MCP.

## Native Markdown Move M3

- `obsidian_note_move_plan`: seal one source/destination and a bounded semantic neighborhood. No note write.
- `obsidian_note_move_apply`: dispatch the sealed native FileManager rename once; requires the separate Bridge grant and `MCP_WRITE_MODE=full`.
- `obsidian_note_move_status`: reconcile the durable outcome and separately observe `graph_postflight` without replaying a rename.

The native implementation runs in live/hybrid-live and has no recover or undo operation. Missing native preference support is fail-closed; update-links OFF is admitted only for an empty observed neighborhood. Source-content CAS, an OS directory lock, open-editor behavior and a global graph transaction are not promised. See [the M3 contract](native-note-move-m3.md).

In `headless-filesystem`, the same three tool names use an indexed filesystem plan, and `obsidian_note_move_recover` resumes or abandons that plan. See the [headless move and trash contract](headless-server-profile.md#governed-move-and-trash).

## Core Notes

- `obsidian_read_note`: read a vault note by path, with cache fallback and a
  top-level `sha256` of the returned Markdown encoded as UTF-8.
- `obsidian_note_links`: in live/hybrid-live, observe a bounded semantic neighborhood from Obsidian Desktop public `MetadataCache` APIs: outgoing links, embeds and frontmatter links with effective resolution; requested subpaths with heading/block validity when demonstrable; unresolved aggregates; and backlinks reconstructed from resolved relations. It reports provenance, truncation, explicit collection availability, a best-effort non-atomic snapshot and cache freshness as `unknown` when the public API cannot prove it. An unavailable source cache reports `coverage.outgoing.total: null` rather than fabricating zero links. It performs no write and makes no graph-preservation claim. In the three headless modes with the shared cache enabled, it projects the same response fields from indexed Markdown. See [Headless Server Profile](headless-server-profile.md#contract).
- `obsidian_list_notes`: list notes and folders, using REST or cache/filesystem.
- `obsidian_global_search` searches live or cached vault content and returns
  up to 500 result files per page (`pageSize`). With `useRegex: true`, `^` and
  `$` match the start and end of each line.
  Opt into `mode: "ranked"` for cached BM25 scores on Markdown,
  including boosts for note titles, aliases and headings. Ranked mode folds
  accents and case, and rejects `useRegex: true` and `caseSensitive: true`.
- `obsidian_update_note`: live REST note update for an explicit `filePath` or
  the live `activeFile`. Prepend inserts below the frontmatter.
- `obsidian_search_replace`: live REST search/replace for an explicit
  `filePath` or the live `activeFile`.
- `obsidian_delete_note`: live REST delete with no plan or proof (hidden in
  `operational` in favour of the governed `obsidian_note_delete_*` family, see
  [governed note deletion](governed-note-delete.md)); in `headless-filesystem`,
  explicit filesystem delete requires `expectedHash` or `expectedMtime`.

Live compact lists and both search response modes preserve each result's Obsidian
`path`. When a unique spelling containing U+00A0 or U+202F can be verified in the
configured local vault, the result also includes a vault-relative `diskPath`
if it differs. Use it for filesystem access.

Global search rejects `pageSize` above 500 with `VALIDATION_ERROR` and a
`pageSize` field diagnostic. Live pages can reuse a complete result for up to
30 seconds with reconciled Local REST vault events. A vault change or loss of
coverage bypasses reuse. `liveSearchReuse.reused` reports whether the result came
from the live search cache. On a cache hit, `liveSearchReuse.ageMs` reports its
age in milliseconds. See [Event-assisted vault cache](cache-events.md).

## Governed Atomic Note Replacement

Available only in `live` or `hybrid` with the Local REST API and bundled Atomic
Write Bridge available. The Bridge write gate is disabled by default, and the
current MCP write policy is revalidated before planning and before each effect.

- `obsidian_note_replace_plan`: read one existing `.md` note, validate the
  complete next Markdown and protected frontmatter, then persist an opaque
  sealed plan with before/after proofs. Pass `expectedBeforeSha256` from the
  source read to refuse a changed note or required date preparation before any
  note change. If omitted, planning may prepare a missing creation date.
- `obsidian_note_replace_apply`: apply only that `planRef` with its matching
  `idempotencyKey`; target, content, and hashes cannot be replaced by the
  caller.
- `obsidian_note_replace_status`: read and reconcile durable plan authority
  without executing a new mutation. Use it first after a timeout or lost
  response.
- `obsidian_note_replace_recover`: reconcile or safely resume the exact same
  uncertain plan. Recovery is not undo and accepts no new mutation payload.

Receipts never expose sealed next content or the physical journal path. Stable
terminal plans cannot be reactivated. The atomic guarantee covers the target
note transition enforced by Obsidian `Vault.process` CAS; it does not reverse
emissions to sync, watchers, third-party plugins, indexers, or external
automations. No generic public `operation_*` surface is introduced.

## Governed Markdown Body Text Patch (P4)

Available on the same live/hybrid Atomic Write boundary. P4 compiles ordered
`append_body`, `prepend_body`, and exact `replace_literal` intentions into a
complete next note, announces normalization of noncanonical frontmatter, refuses real Markdown task lines,
and delegates one sealed child plan to the existing note runtime.

- `obsidian_text_patch_plan`: compile and seal one body patch; the requested
  patch is not applied during planning, although FDM may prepare missing dates.
  `occurrence: all` requires `intent: replace_all`.
- `obsidian_text_patch_apply`: apply only the sealed patch with its matching
  public idempotency key.
- `obsidian_text_patch_status`: reconcile the durable child receipt without
  exposing the key or sealed text.
- `obsidian_text_patch_recover`: resume only the same recoverable child plan.

Curated live profiles prefer this complete family over direct
`obsidian_update_note` and `obsidian_search_replace`. Explicit `full` and
headless fallback modes retain the direct compatibility tools.

## Pending Operation Cockpit (P5)

- `obsidian_list_pending_operations`: list only `planned`, `applying`, and
  `outcome_unknown` receipts from the current live runtime's already-open Note,
  Base Formula, and Canvas journals. Frontmatter and Text Patch retain their
  public projected family and `planRef`. `closeAllowed` marks rows that the
  owner may close administratively.
- `obsidian_operation_close` (operational/full): after owner review, close
  `outcome_unknown` operations as `reviewed_unverified` or release
  `date_preparation_unverified` locks, only when the Atomic Write Bridge effect
  fence proves that no attempt can still act. `dryRun` defaults to true. See
  [Administrative closure](administrative-closure.md).

The paginated projection contains the operation family, exact opaque domain
reference, durable state, timestamps, bounded age and the next safe action. It
contains no target, path, idempotency key, content, proof, hash, binding,
backend error or journal path. Listing never calls status/apply/recover and
never changes leases, retention or journal state. Operon keeps its official
pending-recovery inventory; diagnostic external moves and direct writes remain
outside this cockpit. See [the P5 contract](operation-cockpit-p5.md).

## Governed Frontmatter Projection (P1)

Available only in `live`, or `hybrid` with a reachable Local REST API and
Atomic Write Bridge. P1 compiles bounded top-level Frontmatter intentions into
complete Markdown and delegates one sealed child plan to the existing P0
operation runtime.

- `obsidian_frontmatter_patch_plan`: announce native normalization when needed,
  compile `set` and `delete` operations, prove authorized ranges against that
  normalized input, and revalidate source SHA-256/backend binding. A missing
  creation date may first be prepared by FDM.
- `obsidian_frontmatter_patch_apply`: apply only the exact sealed child plan
  with the matching public idempotency key.
- `obsidian_frontmatter_patch_status`: read/reconcile the projected P0 receipt
  without obtaining executor authority.
- `obsidian_frontmatter_patch_recover`: recover the exact child plan; recovery
  is not undo and accepts no new patch.

Unsupported or ambiguous YAML fails closed. After any announced normalization,
the Markdown body and non-target source ranges remain byte-identical. Type
issues are warnings. See [the P1 contract](governed-frontmatter-p1.md).

### Governed Base formula P2

- `bases_formula_patch_plan`: compile bounded named formula set/delete intent
  while sealing exact Base bytes, backend binding and source proof;
- `bases_formula_patch_apply`: execute only that sealed plan through Bases
  Bridge Atomic V1;
- `bases_formula_patch_status`: reconcile the durable receipt without a new
  mutation;
- `bases_formula_patch_recover`: resume only the same sealed uncertain plan.

The legacy `bases_upsert_config` and `bases_create` effects are blocked by
default at Bases Bridge. Their explicit compatibility toggle must remain off
while using P2. See [the P2 contract](governed-base-formula-p2.md).

### Governed Canvas P3

- `obsidian_canvas_patch_plan`: compile bounded node/edge intentions, preserve
  unknown values, validate the final graph, and seal the exact next JSON;
- `obsidian_canvas_patch_apply`: execute only the sealed plan through Atomic
  Write Bridge 0.4.0 Canvas CAS;
- `obsidian_canvas_patch_status`: reconcile the durable receipt without a new
  graph mutation;
- `obsidian_canvas_patch_recover`: resume only the same sealed uncertain plan.

The Canvas write gate is independent and disabled by default. The direct
`obsidian_manage_canvas` helper remains headless-filesystem only and has no
durable recovery. See [the P3 contract](governed-canvas-p3.md).

## Metadata And Tags

- `obsidian_manage_frontmatter`: live frontmatter operations using Local REST
  API 5.x typed JSON values.
- `obsidian_manage_tags`: live tag operations. In headless use governed text
  and frontmatter patches to edit inline and frontmatter tags.

## Tasks

- `list_all_tasks`: parse Obsidian Tasks-compatible Markdown tasks from the
  shared cache/filesystem.
- `query_tasks`: query cached Tasks data with status, date, tag, description, and
  path filters.

## Operon (contract v1)

French reference: [Operon MCP contract (French)](operon-mcp-contract.fr.md).
The authoritative English guarantees and compatibility matrix are in the
[Operon MCP contract](operon-mcp-contract.md).

- `operon_status`: inspect live Bridge compatibility and persisted snapshot state;
- `operon_get_configuration`: read the live task-semantic Operon settings and their signed stale fallback;
  optional `forceRefresh` requests a complete live rebuild.
- `operon_list_tasks`: list tasks from a live-generation-validated snapshot or an
  explicitly stale persisted fallback.
- `operon_get_task`: read one task by durable `operonId`.
- `operon_query_tasks`: filter by task IDs, stable pipeline/status IDs, visible workflow labels, text, source, checkbox, priority,
  tier, paths, tags, parents, dates, canonical/custom fields, or unmanaged file-task
  properties.
- `operon_query_saved_filter`: evaluate one saved filter through the live engine; a cold status snapshot is advisory and the first exact call negotiates only `tasks.filter-query`. Callers must supply the exact ID because the official API does not expose the saved-filter catalog.
- `operon_validate`: live duplicate/source/workflow graph validation, or a limited
  snapshot-only validation with explicit caveats.
- `operon_get_diagnostics`: native Developer API lifecycle, persistence, grant, catalog, capability, and transport diagnostics.
- `operon_find_tasks`: bounded ranked task/project finder with native recent/today/overdue and project-tree semantics.
- `operon_resolve_task`: native resolution of stable IDs, locators, paths, note names, or search selectors without guessing identity.
- `operon_get_relationships`: bounded explicit, derived, and inferred relationship graph for one stable task.
- `operon_build_context`: bounded exact-task, neighborhood, project, planning, or creation context with a strict hydration allowlist.
- `operon_get_timer_state`: read active and transitioning timer state without exposing timer control.
- `operon_adopt_task`: adopt one exact checkbox only when the loaded engine grants the official task-workflow preview/apply pair. Operon `3.5.3` introduced this public task-workflow boundary and the current `3.9.3` certified target retains it; Operon owns the opaque sealed plan and same-plan recovery, with no Markdown fallback.
- `operon_create_task`: create inline/file tasks through the loaded engine's official Developer API V1 or bounded legacy Public API v1 surface; it rejects `dateScheduled`.
- `operon_create_periodic_task`: create one inline task in the configured Daily or Weekly Note through Operon's additive periodic workflow; Operon owns routing, template, container identity and receipt. `routeDate` selects the periodic note, while `fields.dateScheduled` may set the task's initial scheduled date.
- `operon_update_periodic_scheduling`: set or clear an existing task's `dateScheduled`; the Bridge uses Operon's ordinary typed update first and escalates to the additive periodic workflow only when Operon proves retain/detach/realign semantics are required, without moving source Markdown.
- `operon_update_task`: update one ordinary mutation group with expected revision; it rejects `dateScheduled`, relationships, and recurrence fields in favor of their dedicated tools.
- `operon_transition_task`: apply a stable status-ID or exact workflow transition through Operon's guards when the live Developer API advertises the capability; the Bridge bounds uncertain stock-runtime applies and never retries blindly.
- `operon_set_relationships`: replace or clear parent/blocker edges with revision locking, graph validation, and inverse-edge postflight; apply is allowed in `guarded`.
- `operon_update_recurrence`: set or clear official recurrence fields, except `dateScheduled`, with explicit series scope; apply requires `full`.
- `operon_convert_task`: convert inline/file shape in `MCP_WRITE_MODE=full`.
- `operon_relocate_task`: move an inline task to another Markdown note while preserving `operonId`.
- `operon_list_pending_recoveries`: list durable official recovery references without applying them; fails closed when a path allowlist is configured because no canonical recovery route can be proved.
- `operon_recover_mutation`: recover one exact official mutation plan with public input `{ idempotencyKey, recoveryRef, recovery }`. The nested union is `{ kind: "developer-api" }` or `{ kind: "adopt" | "periodic-create" | "periodic-update", planDigest?: sha256 }`; the flat top-level kind/digest representation is internal migration state, not public input. It requires both mutation opt-ins, full MCP write mode, and an empty path allowlist.

Operon responses always declare `source`, `stale`, `snapshotAt`, `snapshotAgeMs`,
Operon/Bridge versions, capabilities, and limitations.

Mutations require a live Bridge and the loaded engine's official contract.
Optimike MCP 3.9.1 targets Bridge 0.9.3 with certified Operon 3.9.3, CLI 1.2.0 and Local
REST API 5.1.0, subject to [proportionate qualification](bridge-packaging.md#proportionate-release-qualification): the exact-SHA Pilot 2 release gate applies to changed or unqualified paths; unchanged paths may reuse applicable successful evidence. Valid mutations
are admitted by the negotiated contract and exact live gates rather than a
product-version allowlist. Additive task-workflow operations may reach the
Bridge when their cached capability is cold so the exact grant can be negotiated
on first use; the Bridge still fails closed if negotiation fails.
The same operation-scoped negotiation applies to saved-filter execution, while
status/index refreshes request no optional grants. Periodic creation creates no
durable idempotency reservation until its exact grant is available.
Task Type and Task Image are scalar, Task Gallery is a lossless ordered array, and
`__taskDataType` is read-only. Optional adoption and Daily/Weekly grants are
negotiated independently from core reads. Operon `3.2.0` introduced the
historical Developer API V1 typed preview/apply/recovery surface retained by
the current `3.9.3` target; legacy
Kairélys uses Public API v1. Dry-run is the default, idempotency is mandatory,
existing tasks require `expectedRevision`, and there is no direct Markdown
fallback.

Periodic applies observed in working-tree runs are historical/diagnostic
evidence only. With official Operon `3.6.0`, the public Task Workflow plan is
metadata-only and exposes no pre-apply task-source path. The exact-SHA release
canary performs periodic preview and exact-grant negotiation but skips periodic
applies with reason `public_task_source_projection_unavailable`. Runtime tools
remain available; upstream public path projection is a nonblocking follow-up,
and no full periodic certification is claimed.

The complete 3.2.0 acceptance evidence uses a local build carrying only the
Developer API settings-renderer fix. Frontmatter settlement and multi-window
consent from #135/#137 are already merged; File Task rename safety remains in
[#139](https://github.com/hasanyilmaz/operon/pull/139). Unsupported paths remain
fail-closed; no private or Markdown fallback is introduced.

## Semantic Search

- `smart_semantic_search`: **canonical** semantic search over Smart Connections
  embeddings and the only semantic-search tool registered in 3.0.
  `granularity` (`notes` by default, `sections`, `both`) selects whole notes,
  the matching heading sections and paragraphs (block key, heading path,
  verified line range), or both ranked together. See the
  [README](../README.md#semantic-search).
  With the optional [external index](semantic-vector-cache-encoding.md#external-smart-env-v3-generations),
  each successful response includes the pinned `generation_id`.
  `hybrid: true` returns one hit per note with a fused score, the
  contributing ranks and the best section. Fallback and partial freshness
  are identified in `provenance`. See [ranked and hybrid search](../OPERATIONS.md#ranked-and-hybrid-search).

The former `smart_search` and `smart-search` aliases were physically removed in
3.0. Existing clients must migrate to `smart_semantic_search`.

Semantic query execution still needs a reachable query embedder provider (Ollama, OpenAI-compatible, or the Smart Connections built-in model through the optional `@huggingface/transformers` package). The
semantic manifest/vector metadata are cached locally for faster warm refreshes.

## Bases

- `bases_list`: list `.base` definitions via Bases Bridge REST or local fallback.
- `bases_get_schema`: inspect a `.base` schema via REST or local fallback.
- `bases_query`: query Bases via REST, or simple local fallback filters in
  headless modes. In live queries with Bases Bridge 1.3.2, the Bridge sends
  the Base and view filters, view sort configuration, and view limit to
  Obsidian's engine in both `evaluate` modes (`source: "engine"`).
  Use request-level sorting to reorder the selected rows. See the
  [Bridge README](../plugins/obsidian-bases-bridge/README.md#requêtes-query).
  `evaluate: false` omits formula columns and
  `computed`. Obsidian still evaluates formulas needed by the view. Request
  filters and sorts on `formula.*` also use computed values in both modes,
  in chunks of 100 up to 1,000 rows. Above that cap the Bridge skips the formula
  criteria and emits `formula_filter_not_evaluated:too_many_rows:<rows>:1000`.
  `evaluate: true` (default) returns the engine's rendered formula values for
  the requested page. If the engine cannot select rows, the query returns
  `SERVICE_UNAVAILABLE` with reason `base_query_selection_unavailable`. If a
  selected file disappears during the query, retry on `base_query_row_disappeared`.
  An unknown view returns `NOT_FOUND` with reason `base_view_not_found`.
- A named headless table view can use `host_note` to bind `this` to a Markdown
  path in the vault. Missing host context and unsupported functions produce
  explicit refusals. See the [headless Bases contract](headless-server-profile.md#base-queries-and-edits).
- The optional `bases_query.filter` is a JSON object. A property table such as
  `{"status":"open","priority":{"gte":2}}` requires all its conditions.
  Values can be scalars, non-empty scalar arrays (any match), or operator objects with
  `eq`, `ne`, `in`, `contains`, `gt`, `gte`, `lt` and `lte`.
  Use non-empty `and` and `or` arrays or a single `not` node to combine tables and
  expressions, for example `{"and":["status == \"open\""]}`. A bare string
  or unsupported node returns `VALIDATION_ERROR` with its location in
  `error.details.filterNode`. The Bridge REST route returns HTTP 400
  `INVALID_PARAMS` with `error.node`. Property tables use the same comparison
  rules in both modes and require Bases Bridge 1.3.1 or later over REST.
  Quote string values in expressions and use a property table for property
  names with spaces. An `in` list must contain at least one value.
  With the live engine, numeric and boolean operands in a property table can
  match rendered `formula.*` values. The returned formula values remain text.
- `bases_functions`: live only; the Bases formula functions of the installed
  Obsidian, grouped by receiver type, or the signatures of one type (`on`).
- `bases_check`: live only; formula health of one Base or of every Base as
  Obsidian's own engine evaluates it (`ok`, `syntax_error`, `runtime_error`,
  `all_null`, `not_evaluated`), on at most the first 100 rows of each Base
  (`sampledRows` when a Base has more; for every Base, `sampled` names them). An unavailable engine is `unverified`.
  Every Base: checked one at a time within 30 s; the Bases left are listed in
  `unchecked`, never counted healthy.
- `bases_create`: live REST `.base` create, or guarded YAML create in
  `headless-filesystem`.
- `bases_upsert_config`: live REST config upsert, or guarded YAML config update
  in `headless-filesystem`.
- `bases_upsert_rows`: live REST row upsert. In headless, edit note properties
  through `obsidian_frontmatter_patch_plan/apply`.

Without REST, set `view` to evaluate a [supported table](headless-server-profile.md#base-queries-and-edits)
over visible vault files. It combines the saved Base and view filters and applies
the saved formulas and sort. Unsupported named views return
`base_query_requires_obsidian` with the unsupported `feature`.

Set `property_only: true` to explicitly scan cached Markdown notes in the
local fallback. The Base must exist. The scan applies ad-hoc filters and sorts
to raw properties and paginates their matches. Results report
`source: "local-fallback"`, `mode: "property-scan"`, `evaluate: false`, and
`limitations`. The rows and total describe cached Markdown notes independently
of any Base or view rules. Local filters support `and`, `or`, and `not` trees with simple
comparison expressions, bare truthy references, and local property maps.
Unsupported filters and sorts return `VALIDATION_ERROR`. This includes
`formula.*` references in an explicit property scan.
See the [supported local filters and properties](../OPERATIONS.md#required-dependencies).
On REST, the option is ignored and the Bridge receives its usual query.

## Canvas And Format Validation

- `obsidian_validate_format`: readonly validation for Obsidian Markdown, `.base`
  YAML, and JSON Canvas shape.
- `obsidian_manage_canvas`: minimal JSON Canvas filesystem helper for validate,
  create, add text node, and connect nodes.
- `obsidian_canvas_patch_*`: governed live/hybrid lifecycle for one existing
  Canvas graph; not available as a headless writer fallback.

## Runtime

- `obsidian_runtime_status`: redacted process, cache, semantic, degraded-mode,
  and write-policy status plus the versioned `capabilityManifest` doctor. The
  manifest separates discoverability, backend availability, and authorization
  with closed reason/next-action codes, including exact Operon mutation
  projections. It returns bounded modes, booleans, versions and counts only;
  never physical paths, URLs, secrets, raw configuration, binding fingerprints,
  backend errors, or local content. See
  [Runtime Capability Doctor](capability-doctor.md).
- `obsidian_runtime_maintenance`: integrity checks and cache refresh actions;
  its public result uses the same redacted runtime diagnostics.

## External Document Roots

External roots are disabled unless `MCP_EXTERNAL_ROOTS_FILE` points to a valid
machine-local JSON configuration.

- `external_runtime_status`: report enablement, available handoff modes, logical
  root IDs, capabilities, limits, and availability without physical paths.
- `external_roots_list`: list logical root IDs without physical paths.
- `external_list`: bounded root-relative directory listing; links and junctions
  are visible but never followed.
- `external_stat`: bounded metadata and optional SHA-256.
- `external_read`: bounded UTF-8 text read.
- `external_handoff`: prepare one verified snapshot through a delivery mode
  supported by the active transport:
  - `local_path` for a local stdio client sharing the server filesystem;
  - optional `http_ticket` for an authenticated direct HTTP client.
- `external_references_scan`: stdio-only inventory of exact, ambiguous and
  historical ÉLYSIA references to one external file.
- `external_move_plan`: persist a verified diagnostic same-root regular-file
  move plan and future-repair evidence.
- `external_move_status`: return the durable, redacted plan receipt.
- `external_move_apply`: diagnostic-only registration; mutation is disabled on
  every platform until an audited native handle-relative primitive exists.
- `external_move_rollback`: diagnostic-only registration; mutating recovery is
  disabled on every platform under the same boundary.

The reference record assembled by scan and plan contains the logical `rootId`,
root-relative path, source SHA-256, occurrence classification and source note
path. Only `rootId` plus relative path are serialized in the stable
`external-ref:` token. Exact repairs are intentionally embedded in
`external_move_plan`; the disabled `external_move_apply` remains only the
future same-plan continuation boundary, and no standalone link-repair apply
surface exists.

A future automatic repair requires one exact Markdown `file:///` link paired
with one adjacent inline `external-ref:` token. YAML frontmatter, fenced code,
historical or example sections, free-form paths and unsupported declarations are
never auto-repaired. Relevant unsupported or ambiguous physical-path occurrences
are returned for manual review and block any future mutation.

The core MCP does not parse PDF or Office files. Handoff requires both
`readable` and `handoff`. HTTP ticket delivery is disabled by default and must be
explicitly enabled with `MCP_HTTP_HANDOFF_ENABLED=true` on a non-development
authenticated profile. The ticket is short-lived, identity-bound, single-use,
bounded across pending and in-flight delivery, absent from URLs, and never
discloses the physical source or temporary path. Issuance requires the
`external:read` scope.

Every external-root tool invoked through direct HTTP requires
`external:read`. Local stdio keeps its process-local trust model. Direct HTTP
explicitly refuses the five reference-integrity operations.

Neither handoff mode authorizes mutation. Scan, plan and status remain
diagnostic; apply, rollback and automatic mutating recovery are disabled on
every platform until an audited native handle-relative primitive exists. The
runtime reason is `native_handle_relative_mutation_unavailable`. Redacted
receipts, private SQLite snapshots, legacy/stale session-binding checks and
exact-CAS evidence remain in the contract. There is no upload, create, replace,
directory/cross-root move, overwrite, delete or sync.
See [External document roots — setup and operations](external-roots-setup.md),
[ADR — External document roots](adr/ADR-External-Document-Roots.md), and
[ADR — Governed HTTP delivery](adr/ADR-HTTP-External-Artifact-Delivery.md). The
move contract is defined in
[ADR — External reference integrity](adr/ADR-External-Reference-Integrity.md).

## Filesystem Admin

- `obsidian_admin_filesystem`: archive, batch move, and batch delete operations
  with dry-run-first behavior and write preconditions.
- `obsidian_move_note`: filesystem move/rename with path safety and
  `expectedHash` or `expectedMtime` preconditions.

## Not Exposed As Current Tools

The following older exploratory names are not the current MCP surface:

- `obsidian_read_file`
- `obsidian_update_file`
- `obsidian_delete_file`
- `obsidian_list_files`
- `obsidian_get_properties`
- `obsidian_update_properties`
- `obsidian_dataview_query`
- `obsidian_execute_command`
- `obsidian_open_file`
- `obsidian_get_active_file`

Desktop-only behavior such as active file, command palette, UI open actions, and
exact plugin engine semantics remains outside the current headless surface.

### Durable note creation M4

`obsidian_note_create_plan/apply/status` seals one explicit absent Markdown target and reuses the durable journal. The separate Bridge creation grant is required; no overwrite/suffix/recovery replay is permitted. Committed means intended state observed, not authorship. Indexing remains unqualified until Pilot2. See [the exclusive-create contract](durable-note-create-m4.md).

### Governed Base and Canvas creation

`bases_create_plan/apply/status` and `obsidian_canvas_create_plan/apply/status` seal one explicit absent `.base` or `.canvas` target after format validation (Base YAML mapping without errors; Canvas graph accepted by the P3 compiler) and reuse the durable journal and the exclusive-create effect of note creation. Each kind needs its own default-off Atomic Write Bridge 0.9.0 grant; only the exact sealed bytes verify; no overwrite, suffix, parent creation, recovery replay or edit of an existing file. See [governed Base and Canvas creation](governed-file-create.md).

## Governed single-row Base property patch M5 / P7

`bases_rows_patch_plan/apply/status` patch one existing Markdown row selected by exact `baseId`, `view` and `path`. Raw top-level frontmatter `set/delete` only; no note insert/delete, generic batch, native-engine completeness or multi-file atomicity. A warning-free complete supported-filter snapshot (at most 500 rows) seals selection; cache freshness stays unknown. Base hash/binding and membership are rechecked before the existing note-content CAS. A patched row may leave the view; status certifies the note effect, not view membership. Unknown attempts are observed, never replayed through a synthetic recovery tool. Available in live/hybrid-live authoring/full profiles. See [M5 contract](base-row-patch-m5.md).

## Dedicated frontmatter reads and operational profile

`obsidian_get_frontmatter`: read-only key access using `filePath` and `key`. Live/hybrid-live use Local REST. The three headless modes use the shared filesystem cache and return `provenance.source: filesystem`. An absent key omits `value`. A YAML null retains `value: null`. `operational` retains complete workflows while suppressing redundant direct note/frontmatter mutations and reserving whole-Base replacement for `full`. See [Tool Surface Profiles](tool-surface-profiles.md).


### Pin and batch update (Developer API V1)

- `operon_set_pinned`: `operonId`, `expectedRevision`, boolean `pinned`, `idempotencyKey`, `dryRun` (default `true`). The Bridge negotiates an exact first-use session with `tasks.read`, `tasks.pinned.preview` and `tasks.pinned.apply`; pins are never requested in the base session. `capability_pending_approval` means approve the Bridge pin capabilities in Operon settings, then retry the same request/key. Core reads and existing writes remain usable. Pins live in plugin data; native sealed postflight verifies the pinned package, and a live `tasks.get` read-back must confirm the requested `pinned` state. Read pins through `operon_query_saved_filter`.
- `operon_update_tasks`: `items` (2–64 unique exact ids), each with `operonId`, `expectedRevision` and `patch`. Managed patches follow `operon_update_task` rules; unmanaged properties, `dateScheduled`, relationships and recurrence fields are excluded. One `update-batch` plan uses existing `tasks.update.*` capabilities. Every revision is checked before preview and again before apply; one stale revision refuses the whole plan. A successful receipt includes `afterTasks` for every target. Native partial/uncertain outcomes require recovery of the same plan.

Use different idempotency keys for dry-run and apply; a dry-run key reused for apply returns `idempotency_key_reused`. Both tools are in the tasks and operational profiles, gated by write policy and vault instructions for all exact target ids. No Markdown fallback or new base grant is used.
