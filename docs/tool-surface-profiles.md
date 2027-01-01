# Tool Surface Profiles

French version: [tool-surface-profiles.fr.md](tool-surface-profiles.fr.md)

Optimike Obsidian MCP separates two independent contracts:

- the **runtime mode** controls what the backend can safely provide (`live`, `hybrid`, `headless-readonly`, `headless-guarded`, `headless-filesystem`);
- the **tool profile** controls what one MCP client can discover and call before `tools/list`.

Profiles reduce schema volume and routing ambiguity. They are not an authorization boundary: runtime mode, write policy, bridge grants, scopes, confirmations, CAS, idempotency and recovery rules remain authoritative.


## Complete operational profile

`operational` preserves useful `full` workflows: Operon, external documents, diagnostics, assets and distinct direct capabilities. In live mode it hides `obsidian_update_note`, `obsidian_search_replace`, `obsidian_manage_frontmatter` and `obsidian_delete_note` when their governed families are complete; deletion goes through `obsidian_note_delete_plan`/`apply`/`status` ([governed note deletion](governed-note-delete.md)). `obsidian_undo_plan`/`apply`/`status` are listed in `standard`, `authoring`, `operational` and `full`, only in live mode and while previous texts are kept ([undo](undo.md)). `obsidian_get_frontmatter` provides dedicated read-only key access without mutation inputs. Batch `bases_upsert_rows` and composite/inline tag operations retain their separate contracts; prefer governed Frontmatter for YAML tags. Historical whole-document `bases_upsert_config` remains reserved for `full`, as do `external_move_apply`/`external_move_rollback`, which can only return the unsupported result; the `external_move_plan`/`external_move_status` pair stays visible and is diagnostic only.

On live Local REST reads, `obsidian_read_note` with `format: "json"` and `obsidian_get_frontmatter` compare the cached properties with the YAML in the same REST response. If they differ, both return values from the Markdown and add `metadataCacheStale: { keys: [...] }` listing the added, removed or changed keys. The signal is inside `content` for the JSON note and at the top level for the key read. Dates stay strings. If the YAML cannot be parsed, the tools keep the REST properties and omit the signal. The check needs no extra REST request and does not refresh Obsidian’s index or correct Bases results.

This profile has 102 live tools with cache versus 109 for `full`, excluding three optional asset tools. Select `/mcp/operational` or `--tool-profile operational`. `full` preserves compatibility and existing direct calls. No write rights or mutation contracts change. A structurally absent family may leave a bounded fallback visible on a dedicated runtime; a conflict, unavailable Bridge or uncertain effect in a governed runtime never authorizes direct-write fallback.

Skills already explicitly published to `full` remain visible to `operational` with the same root/path checks; cursors remain profile-bound. Other profile policies remain unchanged. Stdio selection is fixed for one proxy lifetime; an existing session may require reconnection to discover its new catalogue.

## Public profiles

| Profile     | Intended use                                                                | Full live/hybrid surface |
| ----------- | --------------------------------------------------------------------------- | -----------------------: |
| `standard`  | General vault reading/search, common governed note/Frontmatter work, and governed Base settings (filters, sorts, views) |                 39 tools |
| `authoring` | `standard` plus tags, bounded Bases authoring/formulas and Canvas authoring |                 59 tools |
| `tasks`     | Markdown Tasks compatibility plus the complete live Operon MCP contract     |                 38 tools |
| `operational` | Complete daily workflows with governed preference | 102 tools |
| `full`      | Explicit complete/admin surface for the active runtime                      |                 109 tools |

The counts above exclude three optional asset tools: the current local configuration exposes 105 operational and 112 full tools. The local launcher explicitly selects operational; the package-wide unspecified default remains standard.

Counts are projections of the current registry and may be lower in restricted runtimes. `full` means all tools structurally registered by the active runtime, not always 109 tools. The canonical registry covers 117 unique names across all runtimes because five names exist only in `headless-filesystem`. The operation cockpit is live-only because it reads the process-owned governed journals; visibility never substitutes for a write grant.

`obsidian_note_links` is live/hybrid-live only because its semantics come from Obsidian Desktop's public `MetadataCache`; degraded and headless profiles omit it rather than simulating graph semantics from filesystem state.

The [P6 routing evaluation](tool-routing-evaluation-p6.md) measures these
surfaces from actual `tools/list` schemas and a versioned 31-case baseline. Its
3.8 decision retained all four profile definitions on the historical 60-tool
authoring/tasks union. M3 increased it to 64; the M2–M5 candidate union now has
70 tools. These later counts are registry projections, not a newly measured
LLM routing campaign.

The native move, durable creation and single-row Base patch families expose
plan/apply/status only. They deliberately provide no synthetic recovery or
blind replay. Note replacement, text, Frontmatter, Base formulas and Canvas
retain their existing four-member lifecycles.

## Compatibility-only names

Modern profiles intentionally exclude compatibility choices that would add ambiguity without adding a distinct normal-use capability.

Semantic search uses one canonical name:

```text
smart_semantic_search
```

The historical `smart_search` and `smart-search` aliases were physically removed in 3.0. Existing clients must call `smart_semantic_search`.

`bases_upsert_config` remains `full`-only. It replaces a whole Base configuration and is not a fallback for governed formula editing. `standard` corrects an existing Base with the governed `bases_config_patch_*` family. `authoring` adds `bases_create`, `bases_upsert_rows` and the complete governed `bases_formula_patch_*` and `bases_rows_patch_*` families. The latter patches one existing row; it does not replace the direct batch contract.

## Governed families

Curated profiles expose a governed family only when its declared lifecycle is complete. The existing four-member families are:

```text
plan → apply → status → recover
```

This applies to governed Note replacement, Markdown body text patching,
Frontmatter projection, Base formula patching and Canvas graph patching.

Registration is incremental inside the server factory. In curated profiles, a family stays hidden until all declared members have registered (three for move/create/rows, four for the older families). Its legitimate direct fallback remains visible until reconciliation. Static profile compilation rejects an incomplete declared family. The explicit `full` profile retains its unsuppressed administrative surface; it is not a partial-registration safety grant.

A profile never changes sealed plan content, journals, idempotency, backend binding or recovery authority. A durable plan can be inspected from another session exposing its family, subject to normal runtime and write/security policies. Recovery is available only for families that actually define a recover operation.

## Canonical versus direct fallback

Modern profiles hide a direct tool only when the corresponding governed family is structurally complete in the current runtime.

- `live` / live-capable `hybrid`: expose `obsidian_frontmatter_patch_{plan,apply,status,recover}` and hide `obsidian_manage_frontmatter`;
- `live` / live-capable `hybrid`: expose `obsidian_text_patch_{plan,apply,status,recover}` and hide direct `obsidian_update_note` / `obsidian_search_replace` only after the quartet is complete;
- `headless-guarded` / `headless-filesystem`: the governed Frontmatter family is absent, so `obsidian_manage_frontmatter` remains the bounded fallback;
- in these two modes, `obsidian_search_replace` writes the note directly, without a plan, and this write cannot be undone with `obsidian_undo_*`. `MCP_WRITE_MODE=readonly` refuses it;
- `headless-filesystem` Canvas direct helpers remain available only where the governed live Canvas family is structurally absent;
- `bases_upsert_config` is never a formula fallback and remains `full`-only.

`full` never applies canonical-preference suppression.

## Stdio selection

The 3.0 default is `standard` when no profile is specified.

Profile selection is fixed for the lifetime of one stdio proxy. Starting
Obsidian after Codex does not add tools that the selected profile excludes.
Therefore, the absence of `operon_*` from a `standard` session means “not
exposed by this profile”, not “the Operon plugin is not loaded”. Use `tasks` for
task-focused sessions: its Operon tools remain discoverable while Desktop or
the Bridge is temporarily unavailable and return a structured unavailable or
stale status until `operon_status` can refresh the live contract.

```bash
node dist/stdio-proxy.js --tool-profile standard
```

or:

```bash
MCP_TOOL_PROFILE=standard node dist/stdio-proxy.js
```

`--tool-profile` takes precedence over `MCP_TOOL_PROFILE`. Unknown, empty or repeated CLI values fail closed rather than falling back to `standard`.

The stdio proxy applies the profile per client. When it starts the shared HTTP backend, it explicitly starts that backend as `full`, then filters both `tools/list` and `tools/call` for its client. A hidden local proxy tool is therefore also uncallable by name.

## HTTP selection

The server exposes immutable profile routes:

```text
/mcp              → standard (3.0 default)
/mcp/standard     → standard
/mcp/authoring    → authoring
/mcp/tasks        → tasks
/mcp/full         → full
```

A session is bound to both verified identity and tool profile. A `sessionId` created on `/mcp/standard` cannot be reused on `/mcp/full`, including POST, GET or DELETE session traffic. Profile mismatch uses the same generic invalid/expired-session posture as an identity mismatch.

The profile context is request-scoped only while that session's `McpServer` instance is created; several profiles can coexist on one shared backend without process-global profile mutation.

## Installed by `setup`

A server installed with `npx -y optimike-obsidian-mcp@latest setup` offers the `standard` tools only, whatever the address or the environment. To use another profile, [install it by hand](getting-started.md).

## Restricting exposure to qualified tools

Set `MCP_TOOL_ALLOWLIST` to a comma-separated list of exact tool names. For
example, to expose only note reads and runtime status on a headless server:

```bash
MCP_TOOL_ALLOWLIST=obsidian_read_note,obsidian_runtime_status node dist/index.js
```

Spaces around names are ignored, and unknown names are silently dropped. An
unset or empty value keeps the existing profile behavior. A tool must be
registered, selected by the current profile, and named in the list. With
`full`, every registered tool is a candidate. Excluded tools are hidden from
`tools/list` and direct `tools/call` requests for them are refused.

On the headless server, a call using a stale catalogue can return these
refusals through direct MCP and the stdio proxy:

| `reasonCode` | What the client should do |
| --- | --- |
| `tool_not_exposed` | Refresh `tools/list` and choose an available tool. |
| `tool_requires_obsidian` | Open Obsidian Desktop, connect to the live runtime and refresh `tools/list`. |
| `tool_unknown` | Refresh `tools/list` and check the tool name. |

These tool-level refusals have `retryable: false`. On the legacy protocol
the fields are in `error.details`, with code `SERVICE_UNAVAILABLE` for known
tools and `NOT_FOUND` for unknown tools. On the modern protocol, in live
and headless sessions alike, they are in `error.data` of a JSON-RPC
`-32602` error rather than in a tool result marked `isError`. A live session also returns
`tool_not_exposed` for tools hidden by the profile or allowlist.

In read-only headless mode, enabling the headless link index with a
filesystem cache also makes `obsidian_note_links` available, subject to the
selected tool surface. For Operon, a tool that is already available can
return the separate operation-level refusal
`operon_filesystem_desktop_required` (#353). That code identifies an operation
that needs Desktop even though the tool was callable.

In every mode, a call whose arguments do not match the tool's input schema (a
missing required field, a wrong type or value) returns `VALIDATION_ERROR` with
`reasonCode: "invalid_tool_arguments"` and `validationIssues`. Each issue gives
the field `path` (free-form object keys and array indexes appear as `*`) and a
closed `message`: `Required` for a missing field, a message from a closed
allowlist of author-written messages (today the Operon input messages, such as
`Operon ids must contain exactly seven lowercase letters or digits.`), otherwise
`Invalid value for this field.`. Any other schema message, even one written by
the authors (for example a minimum query length), is replaced by that generic
text, because a schema message may interpolate the received value. Received
values are never echoed. Fix the arguments rather than retrying the same call.

In headless modes, `obsidian_runtime_status` reports
`local_rest_not_used_headless` for Local REST in the capability manifest. The
runtime does not probe Local REST or ask the client to configure it.

Set the variable in the server process to restrict direct stdio and all HTTP
profile routes. When connecting to an already-running backend, the stdio proxy
uses the profile selection from the full registered inventory, then applies its
own allowlist to the tools the backend exposes. Local proxy tools outside the
resulting catalogue return `tool_not_exposed`. A backend started by the proxy
inherits the setting.

The proxy refreshes the effective catalogue before dispatching a call, so a
late registration can change which tools are callable without a client
refresh. With a nonempty allowlist, tool and schema descriptions, connection
instructions, the tool-routing resource, runtime capability recommendations
and vault-instruction refusals refer only to tools in the effective
catalogue. With enforced vault instructions and the required reader hidden,
writes that require those instructions cannot be planned on this surface.

With an active allowlist, a modern Skills publication is withheld when a
name in its optional `requiredTools` array is absent from the effective
catalogue. The check applies to listing and metadata lookup. A resource
shared with an eligible Skill remains readable under that Skill's manifest,
including for publications addressable only by URI (`listed: false`). Declare
the tools the Skill needs to run in the publication config.
Historical mentions and optional alternatives in the Skill text do not
count as requirements. An unset or empty allowlist retains the usual
profile-based publication policy. Choose names whose behavior you have
qualified for your runtime.

## Server-owned, client-assisted

The server profile is the portable contract. A client can reduce or defer that surface further, but never becomes Optimike's source of truth.

Optional client mechanisms include:

- Codex: `enabled_tools` / `disabled_tools`;
- Gemini CLI: `includeTools` / `excludeTools`;
- Claude Code: tool search / deferred MCP loading; selected task entry points
  (note, Base and canvas reads and governed `*_plan` tools, Operon task tools)
  carry a short `_meta["anthropic/searchHint"]` with the user's words that
  their name lacks, which other clients ignore. The server instructions open
  with one sentence asking the client to include the word `obsidian` in its
  tool searches: next to other servers whose tools share the same verbs
  (`add_note`, `update_task`), that word can lift this server's tools above
  theirs. It matches through the configured server name (keep `obsidian` in it,
  as in the documented `optimike-obsidian-mcp-stdio`) and through the
  `obsidian_*` tool names; under another server name, `operon_*`, `bases_*`
  and `smart_semantic_search` get no name match on it (at most a description
  match, worth far less), and a competing server whose
  own name contains `obsidian` gains from it too;
- Hermes Agent: include/exclude filters;
- OpenClaw: `toolFilter.include` / `toolFilter.exclude`.

These client features can evolve independently. Select an Optimike profile first; use client filtering only as an additional optimization.

## Migrating from 2.10

3.0 makes two intentional breaking changes:

- unspecified stdio profile and unqualified `/mcp` now select `standard`;
- `smart_search` and `smart-search` no longer exist; call `smart_semantic_search`.

Clients that genuinely need administration, external roots or specialized compatibility tools must opt in with `MCP_TOOL_PROFILE=full`, `--tool-profile full`, or `/mcp/full`. Profile selection still changes discovery, not authorization.

The routing corpus preserves its original 31 cases and adds four operational cases for governed append, uncertain-status inspection, read-only frontmatter and combined body/YAML planning. Offline fixture validation is not a model-behavior benchmark.
