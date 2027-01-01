# MCP Routing Guide

French version: [mcp-routing-guide.fr.md](mcp-routing-guide.fr.md)

Related docs: [README](../README.md), [Tool Surface Profiles](tool-surface-profiles.md),
[Operations](../OPERATIONS.md), [Runtime Capability Matrix](runtime-capability-matrix.md),
[Headless Server Profile](headless-server-profile.md), and
[External document roots](external-roots-setup.md)

![Decision path for routing agent work through Optimike Obsidian MCP](assets/readme/routing-guide.en.svg)

This guide helps agents choose the right layer and canonical tool for Obsidian work.

## Choose the exposure surface first

Runtime and tool profile are independent decisions:

- the runtime (`live`, `hybrid`, `headless-*`) defines what the backend can safely provide;
- the tool profile (`standard`, `authoring`, `tasks`, `full`) defines what the client sees before `tools/list`.

For new integrations, prefer `standard` for general vault work, `authoring` for
Bases/Canvas/tag authoring, and `tasks` for Operon workflows. `full` is the
explicit complete/admin surface. See [Tool Surface Profiles](tool-surface-profiles.md).

## Default Decision

| Need                                                                         | Use                                                           | Why                                                                     |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Read, list, search, semantic search                                          | `standard` profile                                            | Small general-purpose surface with canonical search/write routing.      |
| Operon or Markdown Tasks workflows                                           | `tasks` profile                                               | Complete Operon contract plus Tasks-compatible Markdown tools.          |
| Filters, sorts, columns or views of an existing Base | `standard` profile | The governed `bases_config_patch_*` family is in the default profile. |
| New Bases, Base rows, tags or Canvas authoring                               | `authoring` profile                                           | Adds the authoring-specific surfaces without the full admin set.        |
| Read an explicitly configured document outside the vault                     | `full` + Optimike MCP external-root tools                     | External roots are specialized and default-deny.                        |
| Diagnose a planned external-file move without silently breaking ÉLYSIA links | `full` over local stdio                                       | Inventory, durable plan and redacted receipt; mutation is disabled.     |
| Full Obsidian behavior, commands, active file, plugin-backed Bases           | Optimike MCP in `live` or `hybrid` with Obsidian Desktop open | This is the only mode with Desktop/plugin-backed semantics.             |
| Safe backend server over a synced vault                                      | `headless-readonly` first                                     | No Desktop required and no write risk.                                  |
| Bounded Markdown/frontmatter/tag/admin writes on a copied or dedicated vault | `headless-filesystem`                                         | Path safety, dry-run defaults, and preconditions.                       |
| Direct one-off file edits outside the MCP contract                           | Filesystem tools                                              | Useful for local repo-style work, but the agent owns all safety checks. |
| App-native Obsidian actions or diagnostics                                   | Obsidian CLI                                                  | Useful as a Desktop/app control plane, not strict headless.             |
| Knowing how to write Obsidian Markdown, Bases, or Canvas syntax              | Obsidian-format skills or docs                                | Skills teach format conventions; they do not execute MCP operations.    |

## Text search coverage

Live and shared-cache text searches with `obsidian_global_search` have a
40-second budget per call.
With a shared cache configured, the search switches to the cache if it
has yet to examine a note after 30 seconds of live work. The cache uses
the remaining time. Check `source` to see which backend returned the results.

If the deadline expires before any candidate can be checked, the tool
returns `TIMEOUT`. If every candidate is unreadable, it returns
`SERVICE_UNAVAILABLE`. Retry later or narrow the search to a folder.
A completed search with no matches still succeeds. If `coverage.partial`
is true, an empty page cannot establish that the vault contains no matches.

In a regex, `^` and `$` match at the start and end of each line, in live,
shared-cache and headless searches alike. To match only the start or the end
of the note, write `(?<![\s\S])` or `(?![\s\S])`.

Live search reads the notes from the vault folder when the server runs on the
same machine as Obsidian, `OBSIDIAN_VAULT` points to the open vault, and the
Atomic Write Bridge is enabled. The bridge then proves that this folder is the
open vault. The search reads every note in scope on each call, without an
index, so it returns the text currently on disk. In every other case, including
a vault that contains symbolic links, or whose own path goes through a link or
a Windows short name (`DOCUME~1`), the search goes through Obsidian.
Either way, text typed in Obsidian is found once Obsidian has saved the note,
which it does a few seconds later.

When live search reads the vault folder, it checks every Markdown note in
scope, without a limit on their number. After 20 seconds, or when the snippets
of the requested page would take too much memory, it stops and returns what it
found as partial results. The server reads the folder for two searches at a
time; the others wait for their turn.

When live search goes through Obsidian, it scans at most 1,000 in-scope
candidates. Shared-cache search scans within the time budget and keeps at most
1,000 matching notes.
An empty or failed cache can start a shared refresh within the request.
The refresh can finish after the request deadline.

A limit or an unreadable candidate sets `coverage.partial` to true.
Coverage reports the reason, phase and counts
of candidates discovered and scanned. Search counts, sorting and pagination
then cover only the collected results. Narrow `searchInPath` or the query
if a search reaches a limit. External-move inventory refuses partial results.

## Local REST API 5.x targeting

For live writes, use Local REST API 5.0.2 or later within the supported 5.x
line, and choose an explicit vault-relative `filePath` whenever possible. Use
`activeFile` only when the currently open Desktop note is intentionally the
target. Targeted metadata PATCH requests use the Local REST API 5.x JSON
instruction contract; do not construct deprecated 1.x PATCH headers.

Do not route periodic notes through `/periodic/...`: those endpoints were
removed from the Local REST API core. Resolve the intended periodic note to an
explicit vault-relative path first, then use the ordinary note tools. The
optional upstream Periodic Notes API extension is a separate integration and is
not assumed by Optimike MCP.

## Direct, compatibility and governed tools

When multiple tools touch the same domain, they are not interchangeable. Use
this precedence:

| Intent                                            | Preferred tool                                                            | Direct or compatibility boundary                                                                                       |
| ------------------------------------------------- | ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Semantic similarity                               | `smart_semantic_search`                                                   | This is the only semantic-search name taught to new agents and exposed by modern profiles.                             |
| Operon-managed task reads                         | `operon_list_tasks`, `operon_query_tasks`                                 | `list_all_tasks` and `query_tasks` inspect Obsidian Tasks-compatible Markdown.                                         |
| Complete replacement of an existing Markdown note | `obsidian_read_note`, then `obsidian_note_replace_plan` with the read's `sha256` as `expectedBeforeSha256`, then its matching apply/status/recover tools | `obsidian_update_note` overwrite has no durable receipt or exact-plan recovery. |
| Tick or untick an ordinary checkbox | `obsidian_text_patch_plan` with `complete_task` | An Operon task goes through `operon_transition_task`. |
| Append, prepend, or literal body replacement      | `obsidian_text_patch_plan` then its matching lifecycle                    | Direct update/search-replace remains a compatibility or create fallback without a durable receipt.                     |
| Top-level frontmatter set/delete                  | `obsidian_frontmatter_patch_plan` then its matching lifecycle             | `obsidian_manage_frontmatter` remains useful for reads, compatibility, or when the governed live projection is absent. |
| Named Base formula set/delete                     | `bases_formula_patch_plan` then its matching lifecycle                    | `bases_upsert_config` is a default-off whole-config compatibility path.                                                |
| Base formula health or available functions        | `bases_check`, `bases_functions` (Obsidian's engine, live only)           | `obsidian_validate_format` checks Base structure, not formula evaluation.                                             |
| Existing JSON Canvas graph mutation               | `obsidian_canvas_patch_plan` then its matching lifecycle                  | `obsidian_manage_canvas` is a direct headless-filesystem helper without durable recovery.                              |
| Base filters, properties, summaries or views      | `bases_config_patch_plan` then its matching lifecycle                     | `bases_upsert_config` is a default-off whole-config compatibility path.                                                |
| New Base (`.base`) in a live vault                | `bases_create_plan` then its matching apply/status tools                  | `bases_create` writes only through the default-off legacy switch; it remains for validation and headless vaults.       |
| New JSON Canvas in a live vault                   | `obsidian_canvas_create_plan` then its matching apply/status tools        | `obsidian_manage_canvas` creates only in `headless-filesystem`.                                                        |

The direct note-update and search/replace routes remain available in `full`, in
headless fallback modes, and while the governed quartet is incomplete. Curated
live profiles suppress them once the complete text-patch quartet is registered.
Direct tag mutations remain separate and do not produce a durable receipt.
Headless filesystem mutations are bounded fallback operations for copied or
dedicated vaults and do not claim Desktop/plugin semantics.

The server exposes the same concise precedence as the MCP resource
`optimike://guides/tool-routing`. Clients can list and read that resource without
adding another callable mutation tool.

## Governed sequence

For every governed family:

1. Call the domain-specific `*_plan` tool once with a caller-owned idempotency key.
2. Inspect the returned receipt and retain its opaque `planRef`.
3. Call the matching `*_apply` tool with the same key.
4. After timeout or transport loss, call `*_status` first.
5. Call `*_recover` only when the receipt authorizes recovery of that exact plan.

If the client lost the opaque reference itself, call
`obsidian_list_pending_operations`. Route its returned `operationKind` and
`nextAction` to the matching domain family; the cockpit does not execute the
action and is not a generic operation API.

A profile always exposes the full `plan → apply → status → recover` family or
none of it. The profile that created a plan is never recovery authority.

## After a refusal

A tool call refused with `isError: true` says what to do next, in
`error.details` next to `reasonCode` (exceptions below):

| Field                     | Meaning                                                                                                       |
| ------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `nextAction`              | What to do now, from the closed list below.                                                                   |
| `retryable`               | Whether sending the same request again can succeed.                                                           |
| `mutationMayHaveApplied`  | `true` when this call may have changed the vault, or when nothing proves it did not. A refused recovery always says `true`. |

| `nextAction`   | Do this                                                                                                               |
| -------------- | --------------------------------------------------------------------------------------------------------------------- |
| `retry`        | Send the same request again after a short wait.                                                                       |
| `fix_request`  | Correct the request. The same one is refused again.                                                                   |
| `reread_state` | Read the operation status first, then the target. Plan again only if that status shows that nothing was applied: never after `committed`, nor while the outcome is still uncertain. |
| `ask_person`   | Stop and ask a person: a setting, an approval, Obsidian Desktop or a repair is needed.                                |
| `stop`         | Neither a retry nor a correction makes this request succeed. Report the refusal.                                      |

Follow `nextAction` when it differs from `retryable`. For example,
`revision_conflict` can be `retryable: true` with `nextAction: reread_state`:
the write can succeed, but only after a new read. When `mutationMayHaveApplied`
is `true`, `nextAction` is always `reread_state` or `ask_person`.

A refused recovery (`*_recover`, `operon_recover_mutation`) proves nothing about
the write it was called to settle. It always answers
`mutationMayHaveApplied: true`, even when the refusal came before any recovery
work. `false` on a status or a read concerns that call only, not an earlier write.

A refusal without a public `reasonCode` carries the three fields too. A few
refusals have no `details` object and carry them next to the error code.

Exceptions:

- `OUTCOME_UNKNOWN`, from the stdio proxy after a lost connection, keeps its own
  `nextAction`: the name of the status tool to call.
- Receipts (`plan`, `apply`, `status`, `recover`) and closure results keep their
  own `nextAction` values.
- Operon mutation receipts with `ok: false` (`conflict`, `outcome-unknown`) come
  with `isError: false` and have no `nextAction`. Follow their `status`,
  `retryable` and `mutationMayHaveApplied`. After `outcome-unknown`, read the task
  and the pending recoveries before any other write.
- HTTP errors answered before a tool runs do not carry `nextAction`.

## Format validation

Use `obsidian_validate_format` before risky writes or generated content:

- `kind: markdown` checks frontmatter YAML, tags, wikilinks, embeds, callouts, and code fences.
- `kind: base` checks `.base` YAML, views, formula references, and common shape issues.
- `kind: canvas` checks JSON Canvas nodes, edges, IDs, node geometry, and edge references.
- `kind: auto` infers from `filePath` extension.

When Obsidian is open with Atomic Write Bridge 0.10.0 or later, Markdown is
also checked against the vault, inside Obsidian:

- links and embeds that resolve to no file (`link-unresolved` warning: the note
  may be created later; `embed-unresolved` error), and links to a heading or
  block id the target does not have (`link-heading-missing`,
  `link-block-missing`, errors);
- callout types: Obsidian's own types plus those defined by the theme and CSS
  snippets (`data-callout` selectors, partial ones included). An unknown type
  stays a warning, because Obsidian renders it as a note, with at most three
  close suggestions. It replaces the fixed-list callout warning, which flagged
  theme callouts;
- property values against the types declared in the vault (date, datetime,
  number, checkbox, list): `property-type-mismatch`, error.

With `content` and a `filePath`, only issues the content adds to the current
file are reported; with `filePath` alone, the whole file is checked. Vault
findings carry `line`, `target` (the link, callout type or property name, never
a property value) and, for a property, `declaredType`. `vaultCheck` says whether
the check ran (`checked`) or not (`not_checked` with a reason); when it did not,
the static checks stand and `limitations` says `not checked against the vault`.
Standard Markdown links (link text in brackets, target in parentheses) are not checked.

For an existing Canvas in live/hybrid mode, prefer
`obsidian_canvas_patch_plan → apply → status/recover`. The governed compiler
supports bounded text-node, geometry, node-deletion and edge intentions,
preserves unknown values, validates the final graph, and applies through the
separate Canvas CAS gate in Atomic Write Bridge 0.4.0.

Use `obsidian_manage_canvas` only as the direct `headless-filesystem` helper:

- `validate` reads and validates an existing `.canvas`.
- `create` writes a structurally valid `.canvas`.
- `add_text_node` appends a text node.
- `connect_nodes` adds an edge between existing node IDs.

Dry-run is the default for write operations.

## External document routing

An Obsidian link to a local file does not authorize access to that file. Use
external-root tools only when the operator has explicitly configured a logical
root ID and selected the specialized `full` surface.

Agent workflow:

1. Call `external_runtime_status` or `external_roots_list`; never infer a root
   from a physical path found in a note.
2. Use `external_list` and `external_stat` with a root ID and root-relative path.
3. Use `external_read` only for bounded UTF-8 text.
4. For PDF or Office content, request `external_handoff` explicitly:
   - local stdio returns a verified temporary `local_path`;
   - authenticated direct HTTP may return an opt-in `http_ticket`, which the
     client claims once from `GET /external-handoff` with the same bearer
     identity and `X-External-Handoff-Ticket` header.
5. Preserve the logical root ID, relative path, size and SHA-256 as provenance.
   Never persist a temporary path or ticket.

For an ÉLYSIA-managed move:

1. ensure the clickable `file:///` link has an adjacent canonical identity:
   `external-ref:<rootId>::<percent-encoded-relative-path>`;
2. use `external_references_scan`, then `external_move_plan`;
3. stop when `manualReview` is non-empty; never repair a historical or ambiguous occurrence automatically;
4. inspect `external_move_status` as a diagnostic; while the fail-closed
   boundary is active it returns `readyToApply: false` and
   `native_handle_relative_mutation_unavailable`;
5. do not call `external_move_apply` or `external_move_rollback`: mutating
   apply, rollback and automatic recovery are disabled on every platform until
   an audited native handle-relative primitive exists.

This diagnostic workflow is local stdio only. It plans one regular file and an
absent target in an existing parent. A future audited primitive must establish
its own same-root/same-volume no-clobber and exact-hash note-repair guarantees;
the retired hard-link/unlink design is not executable. Live Local REST whole-note
writes do not enforce `If-Match` and cannot authorize external mutation.
Do not route create, replace, upload, delete, sync, directory, cross-root or
cross-volume operations through this workflow.

Every direct HTTP external-root operation requires `external:read`. Remote HTTP
remains pilot-only behind reviewed TLS proxy and network controls. Direct HTTP
rejects external reference scan, move plan/status, apply and rollback; an
artifact ticket authorizes download only.

Do not promise extraction merely because handoff succeeds: extraction depends
on the calling client. Do not silently copy external content into the vault,
merge it into vault search, or treat the configured root as a backup.

## What Headless Can Validate But Not Guarantee

Headless validation catches local format errors. It does not render Obsidian,
load community plugins, evaluate exact Bases UI behavior, execute formulas,
resolve backlinks through Obsidian's internal index, or confirm visual Canvas
layout.

## Practical Rule For Agents

1. Select the narrowest server profile that contains the required domain.
2. Validate generated content with `obsidian_validate_format`.
3. If Desktop/plugin behavior matters, use `live` or `hybrid` with Obsidian open.
4. If running on a backend, start with `headless-readonly`.
5. Enable `headless-filesystem` only on a copied or dedicated vault with rollback.

There is intentionally no generic public `operation_*` surface.
