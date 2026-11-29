# M5 / historical P7 — governed Base row property patches

## Live row model and scope

A row returned by this repository's Bases Bridge identifies a vault file (`file.path`, `file.name`, property values). The existing `bases_upsert_rows` edits frontmatter of existing notes; it does not insert independent records. Its expected-mtime check and partial batch responses are not durable content CAS.

The live lifecycle selects **one existing Markdown note** from an explicit Base/view and patches raw top-level frontmatter keys with `set` or `delete`. A delete operation deletes a property. Use the distinct durable note creation surface for new notes.

## Surface and permissions

`bases_rows_patch_plan`, `bases_rows_patch_apply`, `bases_rows_patch_status` form one complete lifecycle in live/hybrid-live `authoring` and `full`. No new profile or generic operation API is introduced. The shared note write policy and Atomic Write Bridge write grant govern mutation. Base read capability is required, but the Base configuration write toggle is not: no Base file is edited.

The existing direct batch tool remains distinct; single-row governance does not pretend to replace all of its batch functionality. Do not use a direct write to bypass a conflicting governed plan.

## Sealed selection

The caller supplies `baseId`, a unique explicit `view`, the exact `path`, operations and an idempotency key. Names, aliases and display labels do not select notes. Property keys are raw frontmatter keys, not Base display names; computed/file/formula properties are rejected.

Planning reads a bounded Base snapshot, checks its SHA and binding, queries the qualified Bridge route with `evaluate: false` and `selection: "supported-filter-snapshot"`, then rereads the Base. The selector opts into the existing governed snapshot on Bases Bridge 1.3.2 and is ignored by older Bridges that already return that snapshot with `evaluate: false`. Bases Bridge 1.2.2 or later supplies a `baseSnapshot` tied to the exact YAML bytes parsed for the query. The reader checks its path, hash and binding against the sealed snapshot. An old Bridge without this proof fails closed. This also rejects a Base A→B→A change during the query, even when surrounding reads both see A. Selection requires a complete fallback response with at most 500 rows, no warnings, unique file paths and exactly one target match. Truncation, unsupported filters, unknown view, ambiguous view names, or a changed Base/binding fail closed. The Bridge supported-filter snapshot covers only supported filters and has unknown metadata cache freshness.

The compiler preserves every note byte outside the authorized frontmatter source ranges. The resulting full note, before/after hashes, intent and Base selection proof are sealed through the existing durable note journal. No new journal or transaction manager is created. Protected keys and unsupported YAML are refused.

## Apply and status

Apply rechecks the Base hash/binding and row membership before the shared note-content CAS. A stale note cannot be overwritten. The Base guard and note CAS are separate operations: the Base or unrelated metadata can change in the interval. This is **not a cross-file transaction**, and the receipt states this limitation.

After a partial/lost response, an already attempted plan is observed through status, never blindly reapplied. The underlying note runtime provides ownership, durable idempotency and exact/qualified-settlement postflight. No synthetic recovery tool or internal child recovery reference is exposed. Unknown outcomes that cannot be established remain unknown. Repeating a completed patch must not edit the file again.

If an active Obsidian plugin normalizes unrelated YAML bytes while adding a qualified timestamp, byte-preserving postflight can remain `outcome_unknown` even when the intended property values are visible. This is deliberately fail-closed: status does not certify semantic equivalence, and the Base-row surface exposes no replay or synthetic recovery path.

A successful property update may intentionally make a row leave its view. Postflight certifies the note effect, not continuing Base membership. `status` can update private journal/cache bookkeeping but must never edit a vault note.

## Writable headless modes

`headless-guarded` and `headless-filesystem` expose the plan, apply and status
tools plus `bases_rows_patch_recover`. Supply `baseId`, `view`, an
`idempotencyKey` and `rows: [{ path, operations }]` with 1–16 exact Markdown
paths. The Base and every note are read from disk. Planning checks membership,
compiles each patch using the existing structured frontmatter compiler and
seals the Base fingerprint, all before hashes and the resulting note plans in
the private headless journal.

The selector supports table views without a row limit, including a view with no
filters. It excludes dot-prefixed files and folders before evaluating any
filter. It combines Base-level and view-level filters with AND. Filter
expressions support `file.inFolder("Folder")` with vault-relative folder names
and double-quoted string comparisons with `==` or `!=` on `file.path`,
`file.basename` (without extension) and `file.ext` (without the dot).
`file.name` filters require Desktop. The selector also refuses unknown Base or
view keys, YAML merge keys, anchors and aliases. It evaluates paths by their
NFC identity and refuses non-NFC literals, including under equality,
inequality and nested negation. An NFC path from a headless read can address
a uniquely named file with a decomposed disk spelling. Row targets accept
the single leading vault-root slash returned by cached reads.
Paths displayed by headless use ordinary spaces for nonbreaking spaces.
The filter literal is compared as written. In the captured cases, an
ordinary-space literal matches that identity and a nonbreaking-space
literal does not.
The shared filesystem resolver checks the Base, the target notes and their
ancestors before publication. A path with multiple spellings equivalent under NFC and space normalization
returns `path_normalization_collision`. This check also covers recovery
and revert, including a twin that appears after a row was committed.
Filter trees support `and`, `or` and a single-operand `not`. Sort order and
column definitions do not determine membership in an unlimited table.
Frontmatter expressions, collections, links, tags, dates, contextual references,
plugin expressions and formula-dependent predicates require Desktop.
`base_row_selection_requires_desktop` is returned before a write plan is sealed.
Formula definitions may exist in a Base whose filters use none of them.

Apply locks all target paths in a consistent order and checks the Base and all
remaining before hashes before the first write. Publication is atomic per note.
An external author can still change a later row during publication, and the
filesystem has no multi-note transaction. Status shows every row's durable
state. After an interruption, status reconciles attempted rows. Recover with
the same reference and key to resume previously unattempted rows after a new
preflight. Verified rows are never reapplied. A stopped batch with committed
rows reports `partial`. An operator-only divergence terminates the batch and
leaves unattempted rows untouched. In `headless-filesystem`, its row has a
governed revert reference when the journal contains eligible restoration
evidence. Committed rows can be individually reverted under CAS.

The shared frontmatter compiler requires a standard frontmatter block.
Headless `note.property` addresses the bare `property` key. Virtual `file.*`
and `formula.*` keys are forbidden. Unedited source ranges, including the
Markdown body and unrelated YAML, are retained. Inline comments on edited
lines may be lost. Managed dates follow the [headless date and exchange contract](headless-server-profile.md#governed-markdown-writes),
including the required `OPTIMIKE_VAULT_TIMEZONE` and the Windows refusal unless
the operator explicitly enables transient absence. Readonly forbids planning,
applying and recovering mutations. `bases_upsert_rows` remains live-only because
its direct batch API has a different write and receipt contract.

## Evidence and local gate

Live tests cover bounded Bridge selection and the single-note write contract.
The mocked `bases_query` tool and the headless selector have a synthetic
contract fixture. The [Obsidian 1.15.1 oracle capture](https://github.com/optimikelabs/optimike-obsidian-mcp/blob/b63871bad6f0398b6c6d4aa167ac6c26217dc43e/scripts/native-oracle/fixtures/obsidian-1.15.1.json)
recorded these additional Desktop behaviors on WSL ext4:

- Desktop collapses NFC/NFD-equivalent disk paths to one NFC identity. With
  an NFC literal, `file.path !=` and `not` exclude that identity. An NFD
  literal leaves it selected in the captured views.
- For a lone decomposed note, Desktop equality with an NFC literal selects
  that note and equality with an NFD literal selects no row. Inequality does
  the inverse. Headless accepts the NFC cases and refuses the NFD literals.
- Desktop exposes the captured non-breaking space as an ordinary space.
  Equality with an ordinary-space literal selects that row. Equality with
  the on-disk literal selects no row. Headless matches both captured results.
- Path and name equality are case-sensitive in the captured cases.
  `file.inFolder("Projets")` includes descendants and excludes `Projets2`.
- `file.ext` matches `md`. The `.md` and `MD` literals select no rows.
- Desktop ignores the captured root and view `<<` merges. Its direct alias
  applies a filter. Headless refuses all three constructs. `file.name` is
  also refused headless, including the captured basename and case examples.

The synthetic differential tests also replay seven reduced views covering
nonbreaking spaces and hidden paths. Behaviors
beyond these captured cases remain unverified on Desktop.
Headless tests also cover multi-note CAS,
recovery after a process interruption, protected dates and YAML values.
`node scripts/probe-headless-base-filters.mjs` reports aggregate coverage for
14 synthetic structure-only fixtures. The fixture count is not an estimate of
compatibility for an existing vault.

Run `npm run test:base-rows`, profile/catalogue/capability/docs gates and packaging. The dedicated M5 workflow runs Ubuntu and Windows. Initial promotion or qualification of changed/unqualified M5 paths requires Pilot2 on a real Base and Obsidian Desktop, with disposable fixtures and before/after hashes. Do not mark the feature delivered or merge on mocked tests alone.

Subsequent recipe selection follows [proportionate qualification](bridge-packaging.md#proportionate-release-qualification); unchanged qualified paths may reuse applicable successful evidence. Metadata-only changes do not newly promote an unqualified feature.
