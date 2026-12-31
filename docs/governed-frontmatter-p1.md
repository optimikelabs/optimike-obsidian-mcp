# Governed frontmatter projection (P1)

French version: [governed-frontmatter-p1.fr.md](governed-frontmatter-p1.fr.md)

P1 adds a governed frontmatter mutation domain above the released P0
atomic-note runtime. It does not add another transaction engine. Only the lines of
the requested properties change; what an active date plugin will rewrite is named in the plan.

## Public surface

The four tools are available only in `live`, or in `hybrid` with a reachable
Obsidian REST service and Atomic Write Bridge:

- `obsidian_frontmatter_patch_plan`
- `obsidian_frontmatter_patch_apply`
- `obsidian_frontmatter_patch_status`
- `obsidian_frontmatter_patch_recover`

One public P1 plan maps to one P0 `obsidian.note.replace` operation. The P1 plan
reference is opaque. Apply and recovery accept no new path, patch, value, hash,
or compiled Markdown.

Projected child plans are internal authority only. The public P0 status, apply,
and recovery tools return `NOT_FOUND` for them, so a P1 observer cannot bypass
the P1 idempotency and current-policy gates by transforming a plan reference.
Their journal idempotency keys also use a reserved projection namespace that
direct public P0 planning rejects, keeping P0 and P1 caller keys disjoint.

Public idempotency keys must be non-empty, unpadded, well-formed Unicode strings
of at most 256 UTF-16 code units. Unknown or retention-expired plan references
return `NOT_FOUND`; they are not reported as transient internal failures.

P1 canonicalizes keys with a total code-unit order before hashing its intent
and source-preservation proof. These digests therefore do not depend on the
host locale or ICU configuration; legacy P0 digest semantics remain unchanged.

## Supported V1 intent

One request targets one existing Markdown note with a standard frontmatter
block. It may contain up to 64 unique top-level operations:

- `set`: add or replace one top-level key with a JSON-compatible value;
- `delete`: remove one existing top-level key. Comment lines around it stay.

The compiler fails closed on duplicate or case-colliding keys, merge keys,
multi-document syntax, invalid YAML, excessive nesting, non-finite numbers, and
oversized values.

## Source-preservation guarantee

The compiler locates each requested property in the note's own text and edits only
its lines. The value is written in Obsidian's format, and a comment at the end of the
property's line is kept:

```text
actualDiff(before, after) is a subset of authorizedChangeSet(intent)
```

The following remain byte-identical when not targeted:

- the Markdown body;
- line endings;
- comments;
- key order, spelling, quoting, indentation, and YAML representation;
- blank lines, and every source segment outside the authorized edit ranges.

The written frontmatter is read again before sealing: if anything other than the
requested values would change, the plan is refused.

### When something else must change

The plan then names it in `frontmatterChanges`, in the note's own words, before
anybody approves: `removedComments`, `reformattedProperties` (`before` and `after`),
`removedBlankLines` and `movedProperties` (Obsidian puts keys that are whole numbers
first). Each list is bounded, and `omitted` counts the rest. Three causes exist:

- `requested_property`: a comment inside the replaced or deleted property, for
  example on an item of a list that the request replaces;
- `date_plugin_rewrite`: a date plugin is active. When Frontmatter Date Manager,
  Update Time or Update time on edit saves its date, Obsidian rewrites the whole
  frontmatter: comments and blank lines disappear, quotes and lists take Obsidian's
  format. MCP writes the frontmatter intact, seals the form Obsidian would give it,
  and accepts either form after the write, apart from the date line. In a CRLF note,
  Obsidian also writes the lines between the two `---` with LF: `lineEndings: "LF"`
  announces it. Nothing is lost when the plugin has no date to save;
- `server_rewrite`: the frontmatter cannot be edited in place (a one-line
  `{...}` mapping, an explicit tag, a changed anchor used elsewhere). It is
  written in Obsidian's format, and `frontmatterFormat.normalization.applied` is `true`.

A note without a creation date is dated by the plugin before the plan. If that would
remove comments, the plan is refused with `date_preparation_would_remove_comments`.
If it would change the text of a value (`007` read as `7`, `1.50` as `1.5`, a very long
number rounded), it is refused with `date_preparation_would_change_values`. Nothing
changes in either case. Add the creation date in Obsidian, in source mode, then plan
again: the plan names what the date plugin will rewrite. Quotes turn a number into text;
use them only for a code or a phone number, such as `007` or `0612345678`. Changes to quotes, spacing, list style or order do not block
the plan: `datePreparation.frontmatterNormalization` lists them.

The Bridge's read-only format capability is mandatory and identity-bound; an absent
or invalid capability fails closed. Uniform CRLF and an existing UTF-8 BOM are
preserved. P1 requires Atomic Write Bridge 0.10.1 or later. A BOM-bearing note that
needs a creation date must be dated in Obsidian before planning. Type declarations are
warnings only, including untyped and unknown widgets, empty values and mismatches.

The durable projection proof contains only digests, operation names, keys, line
ending, and authorized ranges. It never contains the next Markdown or values.
When several keys are inserted at one offset, their single authorized range
uses a fixed bounded marker; the individual names remain in `changedKeys`.

## Authority and concurrency

P1 reuses the P0 SQLite journal, leases, attempt fencing, Atomic Write Bridge
CAS, terminal receipts, status reconciliation, and exact-plan recovery.

P1 also inherits P0's bounded modified-time settlement. The CAS still protects
the complete source. After the effect, one configured protected timestamp line
may settle only inside the durable apply window and only when restoring that
line makes the observed note byte-identical to the compiled P1 result, or to the
form Obsidian gives it, sealed with the plan. This
covers Frontmatter Date Manager, Update Time, and Update time on edit without
authorizing any unrelated frontmatter or body drift.

Bridge `0.3.0` derives the active creation, modification and last-viewed names
from those plugins. All are structurally protected; only modification may
settle. Creation must already exist, last-viewed never receives settlement
tolerance, and an unsupported multi-effect plugin configuration rejects the
plan before P1 can write. An active configured name that cannot be represented
as a source-stable plain YAML key is likewise reported by plugin and role and
fails closed before CAS rather than disappearing from protection.

Planning has two phases:

1. P1 reads the live note and compiles the source-preserving candidate;
2. P0 re-reads the same target and admits the candidate only if both SHA-256 and
   backend binding still equal the compiler snapshot.

A source or backend change between those two reads creates no durable plan.

The public idempotency key is hashed into a domain-specific internal P0 key. A
separate intent digest binds path plus canonical operations:

- same public key + same intent returns the first durable winner, including
  when a concurrent loser compiled from another source snapshot;
- same public key + different intent is rejected;
- a rejected pre-admission source drift does not reserve the key;
- direct P0 note-replacement idempotency remains unchanged.

P1 status is an observer. It may trigger P0 reconciliation but cannot borrow or
clear an active executor's authority. A stale executor cannot terminalize a
newer recovery attempt. A lost response is followed by status, not a blind new
mutation. Recovery resumes or reconciles the exact sealed child plan; it is not
undo.

Status receipts never expose either the public idempotency key or the internal
projected child key. A caller that only holds a `planRef` can observe durable
state but cannot turn that observation into apply authority. Plan, apply, and
recover may return the public key because those callers already supplied it;
the internal key is never public.

## Write policy

Planning is not read-only because it creates durable mutation intent. P1 plan,
apply, and recovery honor the current MCP write mode. Protected frontmatter
keys are checked from the explicit P1 intent and again by P0 against the complete
before/after Markdown immediately before any possible effect.

The cache is never an authority for admission, CAS, commit, or recovery.

## Effect boundary

The atomic guarantee covers one target-note transition performed by Obsidian
`Vault.process` under exact SHA-256 CAS. Sync, filesystem watchers, third-party
plugins, indexers, and external automations remain outside the recovery
boundary.

## Deterministic evidence

The permanent gates cover:

- a pure executable authority/admission model;
- source-preserving compiler fixtures on LF and CRLF;
- source and backend drift between compilation and admission;
- same-key winner and different-intent conflict semantics;
- protected keys and write-policy drift;
- concurrent plan/apply/recover and exactly one backend effect;
- lost response, process restart, status, and exact-plan recovery;
- lost response followed by one configured modified-time settlement, while a
  second changed line remains uncertain;
- one plan and one projection proof across three independent HTTP MCP sessions;
- redaction of values, next content, and private journal paths;
- Linux and Windows.

## Live Obsidian canary

Use only an explicitly disposable existing Markdown note. The two reserved
canary keys must not already exist:

- `_optimike_p1_canary`
- `_optimike_p1_canary_delete`

PowerShell:

```powershell
$env:OBSIDIAN_FRONTMATTER_CANARY_PATH = "Canary/Frontmatter P1.md"
$env:OBSIDIAN_FRONTMATTER_CANARY_CONFIRM = "I_UNDERSTAND_THIS_NOTE_WILL_BE_TEMPORARILY_PATCHED"
$env:OBSIDIAN_API_KEY = "<local-rest-api-key>"
$env:MCP_WRITE_MODE = "guarded"
npm run smoke:governed-frontmatter-live
```

The script saves an initial private backup before its first mutation, proves
add/set/delete, exact readback, replay, status, stale-plan conflict, and exact
restoration of the original SHA-256. It fails closed and retains the recovery
directory if restoration cannot be verified.

A live PASS must never be claimed without a real Obsidian Desktop and Atomic
Write Bridge run.

Live admission passed on 2026-08-14 in the disposable pilot vault under run
`445a4ebc-fce6-4199-b0e8-5f93dcfeac9d`. The canary proved add, update, delete,
replay, status-credential redaction, stale-plan conflict, and exact restoration;
the original and final SHA-256 were both
`5492f80849812193137d8ef66b4349982d8a443503e555f8cd188efe99980912`.

## Fast return and final certification

`apply` and `recover` accept `completionMode: deferred | verified` (default:
`deferred`). A CAS with automatic dates may return `applying`,
`postflight.status: pending` and `postflight.checkAfter` without an `afterProof`.
Call `status` at or after that time; only `committed` with `verified` certifies
success. `verified` waits for the same full observation window. Pending work
survives restart and cannot trigger a second CAS.
See the [shared completion contract](governed-note-replacement.md#completion-modes-for-note-body-and-frontmatter-writes).

## Receipts and timings

All four tools accept `responseMode: compact | detailed` (default compact) and `diagnostics: true`. Compact retains state, permissions and postflight timing; `detailedReceipt` provides the status call for full proof. Timings cover the current server call only and do not alter the sealed plan.

## Exact representation after FDM

Postflight no longer accepts an alternate representation even for a targeted
key, except the one sealed with the plan and announced in `frontmatterChanges`.
Only a strictly qualified modified-date line may differ; restoring that line must
make every other byte equal to the sealed candidate or to that announced form. The FDM signal
does not replace this comparison or authorize another write.
