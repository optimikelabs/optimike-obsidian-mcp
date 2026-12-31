# M4 — durable exclusive Markdown creation

## Public contract

When automatic dates are active, an empty YAML mapping (`{}`) is refused before
creation with `frontmatter_empty_mapping_date_management`: the date manager
would remove the mapping marker, which cannot be justified by date-line-only
settlement. Content without any frontmatter is refused with
`create_dates_require_frontmatter`: the dates the plugin would add could not be told
from another change. Both refusals come from the plan: the note is not created. Supply
at least one property, in Obsidian's canonical form.

`obsidian_note_create_plan`, `obsidian_note_create_apply`, `obsidian_note_create_status` form a three-tool family for live Bridge creation (and optional governed headless publication when explicitly configured; see [Headless server profile](headless-server-profile.md#creating-new-notes-without-obsidian-laboratory)). The existing process-owned SQLite journal is reused; there is no second durable runtime and no synthetic recover endpoint. Planning stores an exact private content snapshot and an observed-absence proof. Apply on the live Bridge requires the sealed target/backend/date-policy identity and independent `allowNoteCreates` Bridge grant (false by default); headless publication uses its own explicit server configuration. Guarded/full MCP write policy permits explicit bounded content; readonly rejects new plans/effects.

The Bridge uses a local filesystem exclusive create (`O_CREAT | O_EXCL`) followed by file data fsync. Existing files are never overwritten. The parent directory must exist. Hidden/configuration paths, traversal, device paths, symlinks/junctions and hardlink leaves are refused by pre/post checks. A source file is not published under an automatic suffix. This is not a rename, general file writer, or transaction across notes.

Create planning requires the identity-bound native format capability. If caller-provided YAML is not already in Obsidian's canonical form, planning refuses with `frontmatter_not_obsidian_canonical` and an `expectedFrontmatter` field containing the canonical form of that caller-provided frontmatter. The caller can resend it. It contains no note body or parser diagnostic. Property type discrepancies and undeclared types are warnings only. The capability and canonical form are checked again before apply.

A process/OS failure can leave a partial newly created file. Status never repairs, overwrites or deletes it, and apply never redispatches an already admitted uncertain attempt. Directory fsync/power-loss durability and races with hostile processes replacing ancestor directories are not certified. The local vault and host filesystem remain a trusted boundary; do not expose creation against an adversarial shared mount. Windows/Linux filesystem tests do not establish correctness for network or cloud-mounted vaults.

## Name of the new note

The path is a new name: it must satisfy the shared [note name rules](note-name-rules.md) (valid on Windows, macOS, mobile and in Obsidian links; Unicode NFC; no `# ^ [ ] : * ? " < > | \`, no invisible characters, no Windows reserved names, bounded length). The plan refuses before any Bridge call with `VALIDATION_ERROR`, a closed `note_name_*` `reasonCode`, a fixed `hint` and a `suggestedPath` the caller may resubmit; nothing is renamed or created automatically. A sibling that differs only by letter case or Unicode form is refused too: by the MCP from the directory listing, and again by the Bridge on the real directory at preflight and apply.

## Receipts and ambiguity

`committed` means the intended resource state was observed, not that this attempt is proven to have authored the file. Every receipt reports `authorAttribution: not_proven` and `indexing: not_certified`. A known exclusive-create conflict remains terminal conflict. After a lost response or process restart, only exact intended bytes or explicitly qualified date-field effects may reconcile an uncertain operation. Absence, partial content, changed binding or unexplained changes remain unverified. There is no automatic retry/new-key policy and no recover/undo tool.

A content-free effect proof is persisted before terminal payload zeroization. Later status compares current bytes with that proof; drift does not revoke the historical committed receipt but makes the current postflight unverified. The existing journal's retention window applies; indefinite idempotency after journal purging is not promised.

If the file exists but its observed content matches neither the sealed bytes nor qualified automatic date effects after the settlement delay, status transitions an `applying` attempt to `terminal / outcome_unknown` with `postflight.status: unverified`. Apply and recovery remain disallowed; status may later reconcile a qualified observation without redispatching creation.

Once the exclusive create has returned, a restart before `status` no longer marks the creation as interrupted: the row stays `applying` until an observation settles it. If the created note is absent after the settlement delay, the row becomes `outcome_unknown`. The server also [observes unattended creations itself](governed-note-replacement.md#operations-nobody-came-back-for).

Each dispatch records an effect-fence token first. An `outcome_unknown` creation that no observation can settle is closed, after owner review, with `obsidian_operation_close` as `reviewed_unverified` (never a second creation); see [Administrative closure](administrative-closure.md).

Receipts indicate `nextAction: none` for stable terminal outcomes. `outcome_unknown` continues to suggest `status`: a later qualified observation can still change that outcome, without a new creation. An optional status on a committed receipt can refresh the current postflight without changing the historical outcome.

## Completion modes

`obsidian_note_create_apply` accepts optional `completionMode: deferred | verified`, default `deferred`, with the same contract as `obsidian_note_replace_apply`, `obsidian_text_patch_apply` and `obsidian_frontmatter_patch_apply`. `postflight` is an object: `status` (`pending | verified | unverified`) and, while settlement is pending, `reason: modified_time_settlement` and `checkAfter` (UTC).

- `deferred` returns after the exclusive create attempt. On the nominal path with active automatic dates, the receipt is `phase: applying`, `outcome: null`, `postflight.status: pending` with `checkAfter`: the end of the sealed observation window, which starts when the created note is first observed. Call `obsidian_note_create_status` at or after `checkAfter`; before that time, status returns the durable `pending` receipt without rereading the Bridge. If the create reply was lost before confirmation, the receipt can be `phase: terminal`, `outcome: outcome_unknown` with `postflight.status: pending`, `checkAfter` and `nextAction: status` while the observed file settles; if the post-create inspection fails, the receipt is `postflight.status: unverified` without `checkAfter` and keeps `nextAction: status`.
- `verified` waits for that window, then observes once. It never sleeps longer than the sealed window plus one second of timer tolerance, even when the clock stalls or moves backward; a settlement still pending at that bound returns its still-pending receipt (`applying` or `outcome_unknown`, `postflight.status: pending` with `checkAfter` and `nextAction: status`) for a later status. It can exceed a client's timeout; after a lost response, call status, never a new apply.

Only `committed` with `postflight.status: verified` certifies completion. Without automatic dates, neither mode waits for a settlement window: nominal creates return `committed` with `postflight.status: verified` directly, while a failed post-create inspection still returns `postflight.status: unverified` with `nextAction: status`. In the headless profile, publication settles under the vault lock before the answer: both modes are accepted and return the same receipt, never `pending`.

## Automatic fields

The existing Bridge date-integration discovery and strict timestamp-settlement verifier are reused. Only qualified created/modified fields with a supported format/delay are eligible. Viewed fields, ambiguous keys and unsupported configurations refuse admission. Active automatic fields require an explicit frontmatter envelope in the sealed content. An explicit creation timestamp is never silently replaced. Body changes or unqualified YAML normalization are not accepted. Status may be pending until the advertised delay passes. No arbitrary plugin rewrite is excused.

Qualified automatic timestamp fields are Bridge-managed postflight effects, not caller-authored keys. A protected timestamp may settle after exclusive creation when it was absent from the sealed content. Supplying that protected key in the requested frontmatter remains forbidden at both plan and apply.

## Local qualification still required

Real Pilot2 must check Obsidian file-watcher indexing and plugin-created/modified fields, concurrent exclusive creation, no duplicates/suffixes, lost-response/restart status and absence of collateral. The Bridge does not certify Obsidian indexing from filesystem existence. Do not merge/promote until the exact candidate passes the ordered local gate.
