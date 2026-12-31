# Governed atomic note replacement

French version: [governed-note-replacement.fr.md](governed-note-replacement.fr.md)

Unsent `planned` records expire after `MCP_OBSIDIAN_PLANNED_RETENTION_DAYS` (default 30, range 0–3650), at journal maintenance on startup or subsequent journal access. Setting it to `0` disables expiry of planned records, including their private content, until explicitly changed; this does not disable terminal receipt or expired lease cleanup. Expiry atomically changes only still-planned rows to terminal `expired`, clears their private content, and retains the sealed hash. Apply racing expiry can win only by transitioning the plan first. Expired leases are removed during maintenance. Stable terminal receipts are purged after the existing retention window; after purge the journal no longer guarantees idempotency for that key. `applying` and `outcome_unknown` are never expired or purged as failed attempts.

When a deferred postflight cannot be read and its original observation has exceeded five minutes, a later `status` records `outcome_unknown`; it does not execute a write or assert success. When the note can be read, that `status` compares it with the sealed proof, even if the date manager's completion signal has expired. For a replacement, only the exact sealed bytes are then `committed`: a date-only change is admissible for five minutes after the write started, and is `outcome_unknown` afterwards. A creation still accepts its automatic dates later, because their admissible window is anchored to the write itself. Anything else is `outcome_unknown`.

### Operations nobody came back for

While Obsidian answers, the server calls the matching `status` itself for deferred writes and `outcome_unknown` operations that no caller has settled: at most 10 operations every 30 seconds, half of them the newest and the rest the least recently read. The first pass comes 30 to 150 seconds after the start, at random, so that several servers do not read together. This is the same read-only observation a caller gets. It can record `committed` only on the sealed proof, and otherwise leaves `outcome_unknown`; it never writes to the vault, replays, recovers or closes an operation. An operation sealed for another vault than the one that answers is left unchanged. Once an uncertain operation has been read after its sealed delay, it is not read again in the same server run, unless its journal row changes; a failed or early read does not count. After 20 such reads of an unchanged row, the server waits longer before each new one, up to about two hours, or ten minutes while the write is still `applying`. The observer also runs with `MCP_WRITE_MODE=readonly`, where it likewise updates only the operation journal. A caller should still call `status` to get its own receipt. The Base-configuration, Base-formula and Canvas patch journals, and servers without Obsidian, are not covered.

Optimike Obsidian MCP 2.6.0 exposes the first public non-Operon mutation backed by the
common operation-runtime vocabulary. It replaces the complete content of one
existing Markdown note without exposing a generic `operation_*` API.

## Availability and lifecycle

The four tools are registered only in `live`, or `hybrid` when a shared
Obsidian REST service is configured. They are absent from every headless mode
and from degraded hybrid operation without API credentials.

One `RestAtomicWriteBackend`, `ObsidianNoteReplaceJournal`, and
`ObsidianNoteReplaceOperationAdapter` are built in the application lifecycle.
The same runtime is passed to the stdio server or every per-session HTTP MCP
server and is closed during process shutdown. HTTP sessions never open a
competing SQLite journal.

The journal defaults to the machine-local Optimike MCP state directory. An
operator may set `MCP_OBSIDIAN_NOTE_REPLACE_JOURNAL_PATH` to an absolute path.
It must remain outside the vault, repositories, synchronized directories,
published artifacts, and public diagnostics.

## Tool contract

### `obsidian_note_replace_plan`

Pass `path`, the complete `nextContent`, the `idempotencyKey`, and optionally
`expectedBeforeSha256`. When composing a replacement from an existing note,
copy the top-level `sha256` from the same `obsidian_read_note` response. It is
the SHA-256 of the returned Markdown encoded as UTF-8, with 64 lowercase hex
characters, in both Markdown and JSON formats. It includes a leading UTF-8
BOM and the original line endings. Live replacement requires Atomic Write
Bridge 0.10.1 or later. An older Bridge returns
`note_write_bridge_upgrade_required` before the plan reads the source. For live
reads of BOM-bearing notes, use a Local REST version that serves raw vault bytes
(verified with 5.5.2).

The server compares that hash with the Bridge's live read before any date preparation
or plan sealing. A stale base returns `CONFLICT` with
`error.details.reasonCode: note_replace_base_changed` and
`error.details.observedSha256`. Read the note again and rebuild the replacement
from that version. When the note needs a creation date, a plan with an expected
hash returns `CONFLICT` with `note_replace_date_preparation_required`. Open and
save the note in Obsidian, wait for the date manager, and read it again before
rebuilding the replacement. Both refusals leave the note untouched.

If a previous date preparation still holds a lock, strict planning returns
`note_replace_date_preparation_locked` and `mutationMayHaveApplied: false` for
the current request. After one quiet minute, a text or frontmatter patch plan on
the note releases that lock; so do `obsidian_operation_close` and
`datePreparationPaths` in the `operational` and `full` profiles. The caller then
reads the note again before rebuilding the replacement.

When `expectedBeforeSha256` is omitted, the Bridge's planning read supplies
the base, and FDM may first date an undated note as described in the text-patch
contract. The server validates the replacement and protected frontmatter,
seals the target, backend binding, before/after hashes, request digest, key and
private recovery content, then returns an opaque `planRef`.

The caller's frontmatter is written exactly as sent, comments, quotes and lists
included. Invalid or ambiguous YAML, such as a duplicate key, is refused. So is content holding
half of an emoji (`note_content_not_well_formed`), which could not be written as it is. The Bridge's
read-only `frontmatter/format` capability is mandatory and bound to its vault identity.
With an active date plugin, the plan names in
[`frontmatterChanges`](governed-frontmatter-p1.md#when-something-else-must-change) what
the plugin will rewrite, and the sealed form is checked again before CAS. Type
discrepancies are warnings, not admission failures.

The same key and canonical request return the same plan. Changing the expected
hash or the replacement requires a new key once a plan exists. Planning creates
durable mutation intent and is blocked by `MCP_WRITE_MODE=readonly`.

### `obsidian_note_replace_apply`

Input: `planRef`, the matching `idempotencyKey`, and optional `completionMode`. A caller cannot replace
the target, content, binding, or hashes after planning.

Before any possible effect, the server revalidates the current MCP write policy,
re-reads the target for protected-frontmatter and sealed-hash proof, verifies the
Bridge binding and write gate, then delegates the exact plan to Obsidian
`Vault.process` SHA-256 compare-and-replace. Replay of the same plan cannot
produce a second committed write.

Stable terminal receipts remain replayable after a restart even if the MCP is
now read-only, because that replay cannot produce an effect. A plan that is
still eligible to execute must pass the current write policy; the backend
revalidates it again immediately before every compare-and-replace attempt.

### `obsidian_note_replace_status`

Input: `planRef` only. Status reads and reconciles durable authority. It may
classify a previously uncertain operation from current proof, but it never
executes a new mutation.

After a timeout, process interruption, or lost response, call `status` first.
Do not create a new mutation or blindly retry with a new idempotency key.

### `obsidian_note_replace_recover`

Input: `planRef`, the matching `idempotencyKey`, and optional `completionMode`. Recovery reconciles or,
when proof shows it is safe, resumes the exact same sealed plan. It accepts no
replacement payload and cannot reactivate a stable terminal plan.

`recover` is not undo. It never promises to restore the note’s previous state.
The same terminal-replay rule applies: read-only mode does not hide an existing
terminal receipt, but it still blocks every recovery that could write.

## Security and durable authority

The current MCP write policy is enforced in addition to the default-off Atomic
Write Bridge gate. In guarded mode the target remains explicit and
vault-relative and content stays within configured limits.
`MCP_PROTECTED_FRONTMATTER_KEYS` cannot be bypassed by replacing the whole file:
frontmatter is parsed as YAML and compared structurally, not by regular
expression. The Markdown body is passed to the Bridge exactly as supplied.
A leading UTF-8 BOM is supported in the current note and included in the
sealed before hash. Keep the leading BOM returned by the read in `nextContent`
to preserve it, or omit it to remove it. Adding a BOM to a source that has none
is refused. A BOM-bearing source that needs automatic date preparation must
be dated in Obsidian and read again before
planning. Bare CR line endings still cause a refusal in either input.
LF, CRLF, and mixed LF/CRLF remain supported.

The note-replacement journal is the sole durable authority for this operation.
Non-terminal plans retain sealed `nextContent` only for exact-plan recovery.
Stable terminal transitions redact that content and checkpoint sensitive WAL
frames; terminal receipts are retained under the existing bounded policy.
Receipts and logs never expose `nextContent` or the physical journal path.

### Bounded modified-time settlement

Atomic Write Bridge 0.3.0 reads the active settings of Frontmatter Date Manager,
Update Time and Update time on edit. Its protection contract reports their
actual creation, modification and last-viewed property names. The MCP adds
those names to its structural protection automatically;
`MCP_PROTECTED_FRONTMATTER_KEYS` remains additive for custom fields and older
Bridges. It never makes a date mandatory: a vault without an active date plugin
edits notes that have no date. For an active plugin, the configured
creation property must already exist in the target note, otherwise planning
fails closed because the plugin could insert a second line after the CAS.
Last-viewed is protected but never settled: opening a note is a separate user
event, not an expected consequence of the write.

Only a compatible modification property enters the settlement contract. The
Bridge also reports the bounded observation delay implied by each plugin's
debounce/rate-limit settings. The MCP starts that durable window only after the
CAS call returns (or fails after dispatch), then defers final certification until its postflight
read is allowed even when the CAS response succeeds normally. A concurrent `status` or
`recover` observer cannot terminalize either the sealed hash or an early
timestamp settlement during that wait. Numeric values,
forced timezones, unsupported formats or delays beyond four minutes are not
admitted. A delay-less legacy settlement advertisement, including Bridge 0.2.0
with an active date integration, fails closed and requires Bridge 0.3.0 or
later. A non-terminal legacy receipt already sealed without that delay remains
`outcome_unknown` and must be re-planned; recovery never guesses a zero delay.
Frontmatter Date Manager is also protection-only when update count,
a post-update command or inversion repair is enabled, because those settings
can change more than the single modification line. An active modification
property without a matching settlement entry makes planning fail closed.

The Bridge requires source-stable plain YAML keys made of Unicode letters,
marks or numbers plus `_`, `.`, `-` and internal spaces. It never advertises a
property whose name contains a comma. Quoted forms such as `#modified`, YAML
boolean/null words, numeric starts, colon, newline, surrounding whitespace and
names longer than 128 JavaScript string code units are rejected at the same
boundary. If any active creation, modification or last-viewed property is not
representable at that boundary, the Bridge reports the affected plugin and
role without returning the unsafe raw name. The MCP rejects planning before CAS
instead of silently treating that active property as absent. This signal is
revalidated at apply/recover like the other date-plugin settings.

The write precondition remains an exact whole-file SHA-256 CAS: settlement does
not weaken pre-effect CAS. No timestamp is ignored before the effect. During
postflight, lost-response reconciliation, or status after interruption, the
adapter may accept exactly one additional top-level frontmatter line only when
all of these facts are proven:

- it is a configured modified-time property reported by the Bridge;
- the proof still comes from the sealed backend identity and logical target;
- both values are canonical local datetimes and the observed value advances;
- the observed timestamp falls inside the real, at-most-five-minute apply and
  settlement window recorded by the durable attempt;
- replacing that one observed line with its sealed value makes the whole note
  byte-identical to the sealed after content, or to that content with the frontmatter
  form Obsidian gives it, sealed with the plan and announced in `frontmatterChanges`.

The receipt records both the sealed target SHA-256 and the actual settled
SHA-256. Any body, YAML, second-line, non-monotonic, out-of-window, unprotected,
or unconfigured drift remains unverified. A Bridge that does not advertise this
additive contract retains the previous exact-hash behavior.

## Effect boundary

The atomic guarantee covers one controlled resource: the target note content
changed by Obsidian `Vault.process` under an exact SHA-256 CAS precondition. It
does not form a distributed transaction and does not reverse effects emitted to
Sync, watchers, third-party plugins, indexers, or external automations.

## Evidence and release gate

The permanent deterministic gate runs the compiled MCP server through the real
SDK stdio client and mocks only the Obsidian/Atomic Write HTTP boundary. It
proves schemas and annotations, nominal convergence, replay, lost response,
process restart, exact recovery, concurrent apply/recover, two-plan CAS
competition, backend binding, policy changes, protected frontmatter, and sealed
content non-disclosure. It also covers a lost response followed by one bounded
Frontmatter Date Manager timestamp, restart reconciliation, and rejection of a
timestamp accompanied by any real concurrent drift.

The concurrency fixture also forces two journal connections to observe the same
planned operation. The loser of the conditional `planned → applying`
transition reloads and returns the durable winner instead of exposing an
internal error or attempting another write.

Post-commit cache refresh treats an empty Markdown note as valid content. The
integration gate commits an empty replacement, verifies the shared SQLite row,
then disables REST reads and proves that the cache fallback returns the empty
note rather than stale pre-replacement content.

The recovery fixture also covers a delayed original executor committing before
a third-party edit makes the note match neither sealed hash. A subsequent CAS
conflict remains `outcome_unknown`; it is not collapsed into a terminal
conflict merely because the recovery attempt itself did not write.

A second gate starts the real Streamable HTTP server and carries one sealed plan
across three independent MCP sessions. It proves that per-session server
factories share one application runtime and one journal, commit one backend CAS,
and close that authority cleanly at process shutdown.

Every applying row also records its runtime instance owner. A durable heartbeat
lease proves that exact instance is still active without trusting a reusable OS
PID. Opening the same journal from another MCP process leaves a fresh lease
untouched; lease expiry or explicit owner shutdown of an active executor makes exact-plan recovery
eligible. This prevents an independently launched client from manufacturing an
interruption while another process is still executing the CAS.
Every transition leaving `applying` must also present the distinct attempt ID
observed by that executor and match the current durable payload. The runtime
instance remains the lease owner, but each recovery gets a new attempt fence.
An executor resuming after its lease expired therefore cannot terminalize a
plan already recovered, even inside the same process.
The default journal filename is separately namespaced by a stable non-secret
digest of the configured runtime mode, REST base URL, and vault path; an
operator may provide an explicit stable profile ID. Plans and idempotency keys
therefore cannot cross backend profiles unless an operator deliberately forces
the same journal path.

The SQLite busy policy is installed before WAL negotiation, schema creation,
migration, lease, or journal writes. Startup retries only bounded transient
contention and closes its connection on a terminal initialization failure. A
heartbeat timeout in an already-running process is contained and retried; it
does not terminate the MCP server.

`npm run smoke:atomic-note-mcp-live` is a separate fail-closed operator canary.
It requires an explicit disposable existing note and confirmation string,
saves a durable private backup before mutation, proves a real Bridge CAS
rejection and the four public MCP tools, restores the fixture, and writes a
redacted evidence record directly under the OS temporary root. The exact
`evidenceFile` is printed. Successful or safely handled pre-mutation runs delete
the private journal/log/backup directory; abrupt interruption or unverified
restoration retains it at the recovery path printed before the MCP starts. This
live Desktop gate passed on 2026-08-14 with the final SHA-256 equal to the
pre-mutation SHA-256. These guarantees are released in Optimike Obsidian MCP
2.6.0; later capability paliers remain separate repository-authority decisions.

### Completion modes for note, body and frontmatter writes

`obsidian_note_replace_*`, `obsidian_text_patch_*` and
`obsidian_frontmatter_patch_*` accept optional `completionMode` on `apply` and
`recover`. The default is `deferred`. Planning still seals the same exact intent
and each CAS retains all policy, date protection, binding and hash checks.

With an active bounded date integration, successful CAS returns
`phase: applying`, `outcome: null`, `postflight.status: pending`,
`postflight.reason: modified_time_settlement` and `postflight.checkAfter` (UTC).
This is not certified success: no `afterProof` is emitted. Call the matching
`status` at or after `checkAfter`. Only `committed` with `verified` establishes
final success. Before that time, status returns durable metadata without a
backend reread. It never performs another write.

The observation window starts after the CAS attempt, retains the full delay
advertised by the Bridge, and is not shortened by the response mode. If the CAS
response is lost, the result remains `outcome_unknown`; status/recovery still
respect that window. `completionMode: verified` waits for the final observation
and preserves blocking compatibility, including joining an already deferred
attempt. It can exceed a client's timeout; call status after a lost response.

Pending postflight is stored in SQLite with its attempt fence. It has no
background executor: closing or restarting the process does not erase it or
permit another CAS. A later status verifies exact hash or permitted date-only
settlement; conflict and real content drift remain distinct. Apply/recover
replay cannot double-write. Cache refresh occurs after the CAS attempt and
again after terminal verification. Base-row, Canvas and Base-formula APIs keep
their existing completion defaults. `obsidian_note_create_apply` accepts the
same `completionMode` and `postflight.checkAfter` contract; see
[durable creation](durable-note-create-m4.md#completion-modes).

A refusal proven by internal checks before any CAS dispatch is immediate: it does not start a date window for a write that was never sent. A network error or caller-provided hint cannot prove non-dispatch.

## Receipts and timings

All four tools accept `responseMode: compact | detailed` (default compact) and `diagnostics: true`. Compact retains state, permissions and postflight timing; `detailedReceipt` provides the status call for full proof. Timings cover the current server call only and do not alter the sealed plan.

## Audit integration compatibility

Native frontmatter inspection requires Atomic Write Bridge 0.8.4 or later. Deploy and roll back the MCP and Bridge as one pair, after checking for planned, applying or outcome-unknown operations and unresolved preparation fences; compare artifact hashes, not just versions.
