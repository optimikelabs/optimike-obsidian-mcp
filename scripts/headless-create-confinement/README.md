# Confinement laboratory for note creation without Obsidian

`run.sh` builds the server from this checkout, runs it as a non-root user in a
container where the synthetic vault is read-only and two agent directories are
first-level mount points (`linux-mount`), and drives it over MCP while another
container stands for the host. Synthetic data only. Usage and the exit status
are described at the top of `run.sh`.

- `lab.mjs` plays the cases and writes `results.json`.
- `classify.mjs` gives each case its class.
- `compare.mjs` compares the classes with `expected.json` and prints
  `QUALIFIED` or the problems found.
- `selftest.mjs` checks the judge (`classify.mjs` and `compare.mjs`) on
  synthetic rows, before a run.

`expected.json` has no documented limit. `C12` (a third name of the note
outside the vault, made by another process right after the link) used to be
one, answered `committed`. The server now answers `committed` only when the
kernel counts exactly one name of the note's file, so `C12` is an ordinary
case, detected afterwards (`failed publication_other_name_unaccounted`), and
`compare.mjs` accepts no limit form.

## What `QUALIFIED` does not mean

`QUALIFIED` means that the run agrees with `expected.json` as reported from
inside the container under test. It is not a qualification by an independent
verifier:

- `results.json` is written by `lab.mjs` inside the server's container, by the
  same UID as the server, and the classes in it are computed there.
  `compare.mjs` trusts the class string of each row.
- A raw fact missing from a row (`racer`, `exercise`, `inventory`, `effect`)
  is not checked: only the facts present are compared with the class.
- The host inventory written after the run (`work-after.txt`) is not compared
  with the effects declared in `results.json`.
- A race whose racer ran its minimum cycles without hitting the creation's
  window counts as prevented: only the cycle counts and the time windows are
  checked, not that the race was reached.
- The effective-rights check is lenient: some fields (for example `CapBnd` and
  `Seccomp`) are only required to be present, not to hold the announced value.

Hardening the judge is left to a later bench. Until then, read a `QUALIFIED`
run together with its raw files.

## What was not qualified

- No real host. The evidence comes from Docker Desktop with a Linux kernel
  under WSL2 and from the CI runners.
- The kernel link-count proof (`committed`, `conflict`, `rejected`,
  `publication_moved_after_create`, the search for another name of the note's
  file) assumes a local filesystem that reports link counts
  and device/inode identities coherently. Network filesystems and FUSE, where
  these values can come from a cache, are not covered.

See the [headless server profile](../../docs/headless-server-profile.md#creating-new-notes-without-obsidian-laboratory)
for the deployment and what each layer protects.
