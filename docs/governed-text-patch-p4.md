# Governed Markdown body text patches (P4)

Before automatic date preparation, an empty frontmatter mapping (`{}`) is
refused with `frontmatter_empty_mapping_date_management`: adding dates removes
the mapping marker and cannot be justified by date-line-only verification.

Optimike MCP exposes one bounded body-only text patch family for existing
Markdown notes:

```text
obsidian_text_patch_plan → apply → status → recover
```

The family is a projection over the existing durable `obsidian.note.replace`
runtime. It does not create another journal or CAS implementation. Planning
reads the live Atomic Write binding, compiles the complete next note, seals its
before hash and private content, and returns only an opaque receipt.

## Supported intentions

- `append_body`: append non-empty literal text to the Markdown body;
- `prepend_body`: prepend non-empty literal text to the Markdown body;
- `replace_literal`: replace one exact literal occurrence by default;
- `replace_literal` with `occurrence: all` requires the explicit sealed
  `intent: replace_all`;
- `complete_task`: tick one checkbox, or untick it with `done: false`. See
  [Ticking a task](#ticking-a-task).

Operations are ordered and bounded. Regex, active-file targets, file creation,
non-Markdown resources, malformed frontmatter and ambiguous default literal
matches fail before a child plan is created. A body patch
does not change a byte of the frontmatter; what an active date plugin will rewrite is
named in [`frontmatterChanges`](governed-frontmatter-p1.md#when-something-else-must-change).
Real Markdown task lines are protected from every other operation, while task examples inside fenced code
blocks remain ordinary body text.

## Ticking a task

`complete_task` names the task by its words, as in the note:

```json
{ "op": "complete_task", "text": "Water the plants" }
```

The plan returns `taskChanges`: the task line, and the lines that replace it.
Nothing is written before `apply`, and a note changed since the plan is refused.

| Task | Result |
| --- | --- |
| Ordinary checkbox, Tasks plugin not active | Obsidian's own click: `[ ]` becomes `[x]`, and no other character changes |
| Tasks plugin active | The plugin computes the line, with the settings of the person: next occurrence, done date, action on completion, custom statuses, emoji or Dataview format |
| Fields that only the Tasks plugin acts on (`🔁`, `📅 2026-01-31`, `⏫`, `[repeat:: …]`…), plugin not active | Refused: `tasks_plugin_required` |
| Operon task, in a line or in a note of its own | Refused: `operon_task_refused`. Use `operon_transition_task` |
| Checkbox in a code block, in a comment (`%%…%%` or HTML), in a formula (`$$`), in an HTML block, indented like code, or indented too far to be a list item | Refused: `task_not_shown`. Obsidian shows no checkbox there |

- Bulleted and numbered lists, sub-tasks, quotes and callouts are supported. A
  parent and its sub-tasks are independent, as in Obsidian.
- One difference with a click: in a callout, in Live Preview, a click ticks a
  recurring task without creating the next occurrence. This operation creates
  it, as do Reading view and the command `Tasks: Toggle task done`.
- An indented sub-task is a real task. After an empty line, four or more columns
  beyond the text of its parent read as code: that is refused, not guessed.
- With a custom status such as `[/]` or `[-]`, a click may lead to another
  status first. The operation clicks until the task is done, or not done with
  `done: false`. If the statuses never lead there, `task_never_done` is returned.
- The text may be the whole line, or the words without fields, dates and final
  tags. When several tasks still to change have it, `task_ambiguous` gives the
  line, section title and state of each one in `taskCandidates`. Pass `line` to
  choose. `line` is the line in the note as it was read.
- The done date is that of the plan.
- With Obsidian, this needs an Atomic Write Bridge that has the route
  `/tasks/toggle-preview`. An older one gives `task_toggle_bridge_upgrade_required`.
- Without Obsidian, only `[ ]` and `[x]` are changed, on a line without Tasks
  fields, in a vault that does not list that plugin in
  `.obsidian/community-plugins.json`. Otherwise: `task_requires_obsidian`.

## Text representation and task protection

LF, CRLF, and mixed line endings are supported. In a note whose every line
ends with CRLF, the text of every operation sent with plain LF is read as CRLF:
a multi-line `replace_literal` search finds its lines, and no replacement or
added text mixes the note's line endings. The receipt keeps the operation as it
was sent. A bare CR is refused before
planning. The patch preserves an existing UTF-8 BOM and refuses to add one.
The plan requires Atomic Write Bridge 0.10.1 or later. A BOM-bearing note that
needs a creation date must be dated in Obsidian before planning.
Public offsets and guarded character
counts use JavaScript UTF-16 code units; byte admission limits use UTF-8
bytes.

Task-shaped examples inside a fenced block are editable only when both the
CommonMark-like scanner and Operon parsing classify that content as fenced.
Any disagreement remains protected, including a blockquote fence ambiguity.

## Concurrency and recovery

Two plans may seal the same before state, but only the first matching Atomic
Write CAS can commit. The other receipt becomes a conflict without overwriting
the winner. After a timeout or lost response, call `status` first and `recover`
only for the same `planRef` and idempotency key. Never create a blind second
patch.

Configured created, modified and viewed property names come from the Atomic
Write Bridge status. P4 inherits the existing modified-time settlement policy:
only one valid configured modified timestamp inside the sealed observation
window can be reconciled; every other body or frontmatter drift remains
fail-closed. Cache data is refreshed after an independently established commit
and is never CAS evidence.

## Optional apply confirmation (elicitation)

Off by default. When it is on, `obsidian_text_patch_apply` asks the MCP client
for a native yes/no confirmation before writing, provided the client declares
form elicitation. Every other client, and every other tool, keeps the usual
flow: agreement in the chat, then apply.

Enable it in each process that serves the client, with both values:

```text
MCP_PROTOCOL_MODE=dual
MCP_APPLY_CONFIRMATION=elicit
```

`MCP_APPLY_CONFIRMATION` accepts `off` (default) or `elicit`; another value
fails startup without echoing it. Legacy serving (`MCP_PROTOCOL_MODE=legacy`)
never reads it. Behind the stdio proxy, both the proxy and the shared HTTP
backend need it: the proxy declares form elicitation to the backend only when
its own upstream client declares it, and the backend asks only when it is
enabled itself. A backend started by the proxy inherits the proxy's
environment; an already running shared backend keeps its own.
In dual mode, `obsidian_runtime_status` reports the serving process's mode in
`capabilityManifest.applyConfirmation`; legacy responses do not have the field.

The question comes after the plan reference, idempotency key, sealed
projection proof and write policy are checked, and after a read-only check that
the note still has its sealed before bytes. It comes before any journal
transition or Atomic Write call. It names the target, the operation kinds,
changed frontmatter keys, the `planRef` and a digest prefix; it never contains
the sealed text. The form has no field: the answer is the client's accept,
decline or cancel. Because the message names one plan, a host that remembers an
"always allow" per message only re-accepts that same plan.

| Answer | Result |
| --- | --- |
| accept | The exact sealed plan is applied under the usual CAS; the receipt adds `confirmation: "elicited"` |
| decline | `apply_confirmation_declined`, nothing written |
| cancel | `apply_confirmation_cancelled`, nothing written |
| missing, expired, tampered or other-plan answer, or an accept without the declared capability | `apply_confirmation_invalid`, nothing written |
| client error, relay error or timeout | `apply_confirmation_unavailable`, nothing written |
| note changed since planning | `apply_confirmation_target_changed`, not asked, nothing written |
| without Obsidian, Sync is running or its evidence is stale | `headless_markdown_sync_running_retry` or `upstream_sync_write_blocked`, not asked, nothing written |

Refusals are errors with `mutationMayHaveApplied: false`, never successes. The
plan stays `planned`: applying it again asks again. After
`apply_confirmation_target_changed`, call `status` and plan again. A plan that
is already committed or applying is not asked again; a late decline for it is
still refused. A request that carries an answer is never treated as a fresh
apply, even without the capability or when the hop cannot carry it. If the
client never answers, the question expires after ten minutes and nothing is
written.

`confirmation: "elicited"` means the client answered accept. A host hook or an
automatic approval policy can answer without showing anything, so it does not
prove that a person clicked. The confirmation never replaces the seal, the CAS
or the write policy; it only confirms the plan named by its digest.

On protocol `2026-07-28` the question is an `input_required` result with an
integrity-protected `requestState`; on `2025-11-25` the server sends a classic
`elicitation/create` within the same call. The stdio proxy relays both: its
backend hop is always `2026-07-28`; it passes the round unchanged to a
`2026-07-28` upstream and asks a `2025-11-25` upstream itself. Errors in either
case are closed refusals, never the host's own text.

Manual check in a host (synthetic test vault only, never a real vault):

1. Start the proxy with the two values above and a fresh backend.
2. Plan an `append_body` on a disposable canary note.
3. Apply it: the host shows the question. Choose Decline. Expect
   `apply_confirmation_declined` and an unchanged note.
4. Apply the same plan again and choose Accept. Expect `committed`,
   `confirmation: "elicited"` and exactly the sealed text appended.

## Direct compatibility tools

When the complete P4 quartet is available, curated live profiles prefer it and
hide `obsidian_update_note` and `obsidian_search_replace`. The explicit `full`
profile and headless fallback modes retain those direct tools. They do not gain
a durable receipt or CAS guarantee.

## Pilot 2 live canary

Run the live canary only against one existing disposable Markdown note in the
open Pilot 2 vault. The command requires the vault name, Local REST API key,
explicit confirmation and the exact 40-character candidate commit:

```powershell
$env:OBSIDIAN_TEXT_PATCH_CANARY_PATH="Canary/modified-time-settlement.md"
$env:OBSIDIAN_TEXT_PATCH_CANARY_VAULT="operon-bridge-pilot-vault-2.5.0"
$env:OBSIDIAN_TEXT_PATCH_CANARY_CONFIRM="I_UNDERSTAND_THIS_NOTE_WILL_BE_TEMPORARILY_PATCHED"
$env:OBSIDIAN_TEXT_PATCH_CANARY_EXPECTED_COMMIT="<exact candidate SHA>"
$env:OBSIDIAN_API_KEY="<Local REST API key>"
$env:MCP_WRITE_MODE="full"
npm run smoke:governed-text-patch-live
```

The canary verifies all four tools, body append/prepend/literal replacement,
one stale-plan conflict, the configured modified-time settlement and a
byte-exact restoration. The property name is discovered from the live Atomic
Write contract; it is never hard-coded. The supported date plugin is disabled
only during a direct CAS restoration fenced by the already attested Atomic
Write backend binding, then re-enabled and checked. Restoration does not create
a new governed plan after removing the dynamic settlement role.

The script prints the exact recovery directory before connecting. Private
backup and journal files live under the operating-system temporary directory.
Runtime logs live under the repository-ignored
`logs/governed-text-patch-live/` boundary required by server configuration.
On success, or on a handled failure before any mutation, those private
directories are removed. If exact restoration or plugin-state restoration
cannot be proved, they are retained and their exact paths are printed. The
redacted JSON evidence is written to the operating-system temporary directory
and its exact path is printed. A lost-response path is covered by deterministic
runtime tests because the live stdio canary exposes no response-loss injector.

## Fast return and final certification

`apply` and `recover` accept `completionMode: deferred | verified` (default:
`deferred`). A CAS with automatic dates may return `applying`,
`postflight.status: pending` and `postflight.checkAfter` without an `afterProof`.
Call `status` at or after that time; only `committed` with `verified` certifies
success. `verified` waits for the same full observation window. Pending work
survives restart and cannot trigger a second CAS.
See the [shared completion contract](governed-note-replacement.md#completion-modes-for-note-body-and-frontmatter-writes).


## Combined body and frontmatter plan

`obsidian_text_patch_plan` optionally accepts `frontmatterOperations` using
the structured frontmatter `set` / `delete` compiler. Body compilation runs
first, followed by YAML compilation. ONE sealed child plan,
ONE CAS and ONE date-settlement observation cover both intentions. Both
write policies and dynamic date protections apply. YAML failure or a conflict
rejects the whole change; there is no partial body/frontmatter commit.

The body proof keeps its operation-input coordinates. Frontmatter proof
coordinates refer to the body-patch output. `composition` binds intermediate and
final content hashes. Bytes outside the authorized body and frontmatter ranges
remain identical.

## Receipt size and diagnostics

All four tools accept `responseMode: compact | detailed` (default compact). Compact preserves references/digests, state, permissions,
postflight and checkAfter, omitting verbose range proofs. `detailedReceipt`
provides the matching status call to retrieve complete evidence. Pending is
never certified success, in either representation.

`diagnostics: true` adds isolated per-server-call milliseconds for Bridge
status, note reads, pre-dispatch reads, atomic CAS and cache refresh. It excludes
client transport and does not enter the sealed intent or journal.

## Exact YAML representation after FDM

Only a qualified modified-date line may differ from the sealed candidate.
Representation drift of a targeted property, unknown-key drift and body drift
remain unverified. The completion signal does not replace this exact check.

## Creation-date preparation

Before sealing a new plan, the runtime can ask the candidate Atomic Write Bridge to date an undated note. The Bridge requires writes enabled, a loaded and active Frontmatter Date Manager and its `frontmatter-date-manager:update-timestamps-current-file` command. It opens only the target in a temporary tab, checks the source hash and vault binding, then invokes the command. FDM produces every creation and modified value; the MCP never writes a date into the note. It compares the values FDM wrote with the file stat observed by the Bridge just before the command.

The compiler and CAS use a fresh dated read. The durable and compact receipts include `datePreparation`. Source-preservation claims start at that dated source: the requested patch still waits for `apply`, but vault-owned dating can happen during planning. A whole-note replacement carries forward only observed manager-owned date values, while caller edits to protected keys remain forbidden.

### Proof of the dates written by FDM

FDM 1.6.0 writes a missing creation as the file creation time (`file.stat.ctime`) and a missing modification as the file modification time (`file.stat.mtime`), formatted in the local time of the Obsidian process. A creation is therefore usually earlier than the plan, sometimes by years. Atomic Write Bridge 0.9.2 returns, with the dated content, `datePreparation.fileStat`: `ctimeMs`, `mtimeMs`, the UTC offset of each timestamp, and `observedAtMs`, the Bridge clock at the capture. It is the stat observed just before the command, not a copy of the value FDM read a few milliseconds later. The Bridge refuses the preparation if `ctime` moves between the source read, the command and the end of the observation.

The MCP checks each date by role, for the four plan tools (text patch, frontmatter patch, note replace, Base rows):

- an added creation must equal exactly the local rendering of `ctimeMs` with its own offset (`yyyy-MM-dd'T'HH:mm` or `…:ss`), and `ctimeMs` must not be later than `observedAtMs`; no time window is accepted for a creation;
- an existing creation must stay byte-identical;
- an added or changed modification must equal the local rendering of `mtimeMs` (when `mtimeMs` is not later than `observedAtMs`) or fall in the request window between dispatch and the MCP's fresh read; that window, which uses the MCP clock and the current offset, qualifies the timing of the write, not its provenance;
- every other byte, outside the qualified date lines and the reported line-ending conversion, must be unchanged.

When the Bridge advertises `datePreparation.fileStatProvenance` but the proof is missing, of an unknown version, outside the representable range (milliseconds from 1973, four-digit years) or has a non-integer offset or one beyond ±840 minutes, the preparation is refused after dispatch, the lock stays and nothing is replayed; the MCP never falls back to the previous check.

A Bridge that does not advertise `fileStatProvenance` (0.9.1 or earlier) cannot prove an added creation. A note that needs a preparation is then refused before any lock or dispatch with `date_preparation_bridge_upgrade_required` and `mutationMayHaveApplied: false`: nothing changed and the note is not locked. The calling agent asks the vault owner to update the Atomic Write Bridge to 0.9.2 or later, then plans again; it does not retry before. Notes that already have their creation date and notes outside date management keep working with an older Bridge.

When the Bridge reports that no date plugin is active, no date is required, prepared or promised: the note is edited as it is. An active date plugin that cannot date the note, or an absent command, fails closed with `atomic_write_creation_property_missing`. Settings that cannot be verified after a write are refused with `unsupported_date_property_configuration` before the note changes, and `obsidian_runtime_status` reports note writes as `blocked`. A Bridge that does not report the date plugins cannot rule out a date added after the write: a note without a protected creation date is refused with `date_preparation_bridge_upgrade_required`. Once preparation has been dispatched, a timeout, lost response or unverifiable effect returns `date_preparation_unverified` and `mutationMayHaveApplied: true`. When the Bridge answered and a verification failed, the public error also carries `preparationCheck`, a closed sub-cause without path or value: `fresh_read_mismatch`, `non_date_drift`, `created_drift`, `created_missing_or_duplicate`, `created_provenance_mismatch`, `modified_provenance_mismatch`, `provenance_missing_or_invalid`, `format_unqualified` or `unclassified`. The agent reports it to the user and follows the [procedure for notes locked by a date preparation](administrative-closure.md#notes-locked-by-a-date-preparation); it never replans in a loop. The server logs the same sub-cause as a warning, without path or value. A durable target fence prevents another preparation or patch plan, even after a restart, while that preparation could still act. The next plan sent once the Bridge proves that no effect can still occur (one minute after the effect settled, or Obsidian restarted) releases it; `obsidian_operation_close` with `datePreparationPaths` does the same in the `operational` and `full` profiles. No patch is sealed on uncertain evidence. If the date plugin reformatted the frontmatter, `datePreparation.frontmatterNormalization` lists what changed (`reformattedProperties`, `movedProperties`, `removedBlankLines`, `lineEndings`) and binds the source and prepared hashes. When dating would remove comments or change the text of a value, the plan is refused first with `date_preparation_would_remove_comments` or `date_preparation_would_change_values` and the note is untouched. The fresh read must match the native canonical source outside qualified date lines, with the separately reported editor line-ending exception.

The fence remains held until the requested plan is sealed. If verified preparation
completed but later compilation or admission fails, the tool returns
`date_preparation_completed_plan_unverified` with `datePreparation`, including
any normalization, and directs the caller to inspect the note and pending
operations. It never returns parser diagnostics or note content.

Install the candidate MCP and Bridge together. Active vault settings define date names. Other date managers, multiple integrations and disabled FDM are not admitted for automatic preparation. Already-dated notes retain protected-key and CAS behavior.

### Templates and paths outside date management

Do not require or prepare dates under `X/Modèles/**`, Templater's configured `templates_folder`, or paths excluded by FDM `filterRules`. Loaded settings take precedence; otherwise the Bridge reads the plugin configuration inside the vault's `configDir`. Rules use FDM 1.6.0 ordered Picomatch POSIX matching, comments, `!` exceptions and folder boundaries. Ordinary undated notes still require FDM preparation.

The durable receipt carries `datePreparation.kind: outside-date-management` and “Note hors gestion des dates.”. Sealed planning, CAS conflict rejection and reread verification remain mandatory. These paths receive no post-write date-settlement tolerance. Explicitly configured protected keys remain immutable; the exception never authorizes client-supplied dates.

FDM also reacts asynchronously to vault modifications. The Bridge wraps FDM's `shouldFileBeIgnored` in memory to exclude template paths even when missing from FDM's filters, delegating ordinary paths unchanged and restoring the hook on Bridge unload. No plugin configuration or date field is written by this hook. This integration is tested against FDM 1.6.0; other managers are not qualified. Verification proves the reread state, not immunity to later independent changes.

The preparation's 55-second budget starts at request arrival and includes queueing and native I/O. An expired queued request never dispatches FDM, and dispatch requires enough remaining time for the minimum settlement window. During dating and native editor close, body comparison tolerates only CRLF/LF conversion, including mixed CRLF/LF files. Lone CR characters, whitespace, other characters and newline counts remain significant; other body or non-date property changes still conflict. If the final body differs only in line endings, the durable and compact receipt includes `lineEndingsNormalized: true` and “fins de ligne normalisées par Obsidian pendant la datation”. The MCP does not rewrite line endings: planning seals the exact fresh reread after dating and editor close, and CAS retains the exact hash. The temporary leaf is always detached even when the user changed focus; only restoration of the previous focus is conditional.
