# Headless write protocol

A writable headless server requires a current, successful Sync receipt. The
wrapper calls `ob sync-status --path <vault> --json` before and after the
one-shot Sync pass, checks the canonical local path and compares the remote
configuration identity. It publishes only a digest of that identity. Give
each replica its own client HOME. The client stores its replica state by
remote vault ID, so reusing one HOME with a different local directory can
reuse the old state and report a misleading success. A version 2 heartbeat
can still describe read freshness. Only bound version 3 evidence authorizes
a write.

Text patches, frontmatter patches, note replacement, note creation and Operon
check the receipt before sealing intent and again before the disk effect under
the vault lock. A refused new plan publishes no plan reference. If Sync ages out
after planning, apply reports `upstream_sync_write_blocked` and settles the
attempt as failed before writing. Refresh Sync and use a new idempotency key
to submit a new plan. Status remains available while Sync is stale.

The write age limit can be shorter than the read freshness interval. While a
new pull runs, read provenance describes the last successful pull. Write
admission waits for the running pull to finish, with the refusal detail
`pull_in_progress` when the previous pull is still fresh enough.

Use `OPTIMIKE_VAULT_TIMEZONE` for both Markdown and Operon. The old
`OPERON_TIMEZONE` can still supply the zone with a deprecation warning.
Different configured zones refuse the operation with `vault_timezone_conflict`.

## Commit and recovery

Markdown, Base rows, Operon and move/trash use the same SQLite journal file
and kernel-owned lock for the physical local vault. The lock lives beside the vault independently of the
server profile or state directory. A different journal configured under the
same lock is refused. If the vault's parent cannot host the lock, writes fail closed. Stop older servers before upgrading. Keep
the old move journal for audit and finish its pending operations with the
version that created them before starting the new server. Point
`MCP_HEADLESS_GOVERNED_JOURNAL_PATH` to the previous Markdown journal to
retain those operation references. By default new installations keep the
journal outside the vault under the application state directory.

The transaction runner seals before and after hashes and byte images for
each file. It checks every before image under the lock before starting.
It fsyncs prepared bytes before publishing, saves the effect boundary and
rereads the target and the witness. A restart reuses the same seal and can
resume each file by its observed state. The inverse is a new sealed
transaction with its own checks against the after image. Move and trash
expose it as `action: "rollback"` on their recover tools.

The steps are visible independently to an external process. An external
writer can also change a path after the verified commit. A heartbeat shows
a successful recent pass and cannot fence out those writers. If the exact
displaced or resulting bytes disagree, the journal retains available
evidence and reports divergence instead of confirming the transaction.
Windows still refuses a replacement that requires an atomic exchange.
The legacy transient-absence option remains for isolated copies and must
never be used with active bidirectional Sync.

## History and checks

A confirmed write is lost in a closed test history if a later disk
observation disagrees with its after hash and there is no intervening
recorded external edit, deletion or confirmed inverse for that path. The
verifier flags a mismatch or an incomplete history. It never infers a Sync
event from unexplained contents. It uses synthetic observations and cannot
reconstruct unobserved events from an ordinary vault.

`scripts/test-vault-image-transaction.mjs` exits the process after each
instrumented disk step, opens a new process with the same journal and
checks the final bytes, cleanup and inverse. Its missing-file-fsync
mutant emulates loss of buffered bytes. Process termination alone does
not simulate power loss. The TLA+ model explores two files, crash and
reacquisition, stale and wrongly bound heartbeats, and interleaved
external reads, writes and deletions. CI checks type consistency, lack of
unexplained acknowledged loss, valid confirmation and lock release in
terminal states. A separate model run must find a counterexample if the
durability requirement is removed.
