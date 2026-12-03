# Headless Note Creation — Proof-First Corpus & Vault Syscall Audit

Independent black-box verification suite for headless exclusive Markdown note creation (`obsidian_note_create_plan`, `obsidian_note_create_apply`, `obsidian_note_create_status`) on synthetic vaults.

All witnesses run against the public MCP stdio surface (`dist/index.js`) with the Node `--import` filesystem audit preloaded into both the server and its forked lock workers.

---

## How to run

Build the server first (`npm run build`), then run:

```bash
# 1. Self-test the --import vault filesystem audit (Windows & Linux)
node scripts/test-vault-fs-audit.mjs --work-dir=/path/to/isolated-work

# 2. Run the full creation corpus (33 witnesses)
node scripts/test-headless-note-create-corpus.mjs --work-dir=/path/to/isolated-work
```

Useful options for `scripts/test-headless-note-create-corpus.mjs`:

- `--server-entry=<path>`: path to a candidate `dist/index.js` (defaults to this repository's `dist/index.js`).
- `--work-dir=<path>`: root directory for synthetic vaults, private state, and JSONL audit logs (also `HEADLESS_CORPUS_WORK_DIR`).
- `--only=<filter1,filter2>`: run matching witness IDs or groups (`nominal`, `scope`, `exclusive`, `unicode_case`, `permissions`, `directory_move`, `inplace_rewrite`, `crash`, `private_state`, `concurrency`).
- `--cross-volume-state-dir=<path>`: optional real directory on a second filesystem/volume for `W16`. On Linux, `/dev/shm` (`tmpfs`) is auto-detected when distinct from `--work-dir`. When no second volume is available, `W16` stays inside `--work-dir` and activates a preload `st_dev` + `EXDEV` boundary shim (reported explicitly in the witness detail).
- `--json-out=<path>`: write the full structured JSON result table.

---

## Vault syscall audit (`scripts/test-support/vault-fs-audit.mjs`)

Loaded via `NODE_OPTIONS=--import=<file-url>` (so child processes spawned with `execArgv: []`, such as `headlessWriteAuthorityWorker.js`, inherit it automatically) and activated by `OBSIDIAN_VAULT_FS_AUDIT_LOG=<path>`.

It wraps both `node:fs` (sync & callback), `node:fs/promises`, and `FileHandle.prototype`, then calls `module.syncBuiltinESMExports()` so ESM named imports are intercepted on both Windows and Linux. Every disk-mutating call is logged with its resolved logical and physical paths (stripping Windows `\\?\` prefixes and resolving symlinks/junctions):

- `unlink`, `rm`, `rmdir`
- `rename` (source and destination)
- `truncate`, `ftruncate` (including `FileHandle.prototype.truncate` on tracked vault file descriptors)
- write-mode `open` (`w`, `a`, `+`, `x`, `O_WRONLY`, `O_RDWR`, `O_CREAT`, `O_TRUNC`, `O_APPEND`), `writeFile`, `appendFile`, `write` / `writev` on tracked fds, `createWriteStream`
- `copyFile`, `cp`
- `mkdir`, `mkdtemp`
- `symlink`
- `link`
- `utimes` / `lutimes` / `futimes`, `chmod` / `lchmod` / `fchmod`, `chown` / `lchown` / `fchown`

### Vault mutation policy (why `mkdir` is forbidden)

A witness fails if **any** logged mutation targets the vault, with **one** exception:

- **Allowed:** `link(source outside vault, target inside an authorized prefix directory)`.
- **`mkdir` inside the vault: FORBIDDEN.** The public `obsidian_note_create_plan` contract explicitly requires an existing parent directory (*"parent directory must already exist; no automatic naming or parent-directory creation"*) and `OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES` only grants existing directories. Disallowing `mkdir` inside the vault preserves the single-gesture R2 rule and prevents creating directories inside a concurrently moved parent or racing Obsidian Sync.

---

## Stable crash & race injection points

Inert unless `NODE_ENV=test` and `OPTIMIKE_TEST_HEADLESS_PUBLISH_PAUSE=<point>:<markerFile>` are set in the server/worker environment.

**Protocol:** when the worker reaches `<point>`, it writes its decimal `process.pid` to `<markerFile>` and polls until `<markerFile>` disappears (resume) or the worker is terminated with `SIGKILL` (crash).

The 7 crash points reuse the existing naming convention from `#338`:

| # | Point name | Exact placement in the creation sequence |
|---|---|---|
| 1 | `before_intent` | After initial admission, immediately before recording the durable publication intent in the journal. |
| 2 | `after_intent` | Immediately after the durable intent is committed, before creating the private stage file. |
| 3 | `stage_written` | After writing bytes to the private stage file, before `fsync` and durable stage version recording. |
| 4 | `before_exchange` | After `fsync`, durable stage version, and final pre-effect admission ("link in progress"), immediately before `link(private, target)`. Also used for deterministic pre-`link` race injection (`EEXIST`, case/NFC/NFD siblings, directory move). |
| 5 | `after_exchange` | Immediately after `link(private, target)` succeeds (`nlink = 2`), before post-link verification and journal settlement. Also used for post-`link` race injection (in-place rewrite, note moved alone, directory moved, external hardlinks). |
| 6 | `publish_before_clear` | Immediately before unlinking the private stage file after `link` (while the private stage still exists and target `nlink = 2`). If the implementation records an intermediate "published / cleanup pending" journal state before unlinking, `publish_before_clear` must sit **after** that journal write and **before** `unlink(private)`. |
| 7 | `after_receipt` | After private stage removal and final durable journal commit, immediately before returning the receipt to the MCP caller. |

---

## Global invariants checked on every witness

1. **0 foreign file lost or modified** (vault sentinels and witness-specific third-party files checked by inode and SHA-256).
2. **0 false `committed`** (neither `apply` nor `status` may certify `committed` on refusal, collision, in-place rewrite, displacement, or third-party bytes).
3. **0 half-written note** (verified at crash time and after `status`).
4. **0 private stage residue after `status`** (no leftover `*.tmp` or `*.quarantine` files in the private state directory).
5. **0 vault syscall audit violations** (sole vault mutation is `link(outside, allowedPrefix)`).

---

## Witness catalog (33 witnesses)

Machine-readable definitions live in [`witnesses.json`](witnesses.json).

| ID | Group | Injection point | Summary & expected outcome |
|---|---|---|---|
| `W01_nominal_create_and_audit` | nominal | — | UTF-8/CRLF create through `plan -> apply -> status`; `committed`, `nlink=1`, 1 allowed `link`, 0 audit violations. |
| `W02_prefix_scope_and_missing_parent` | scope | — | Outside prefix, sibling prefix, traversal, missing parent, empty prefix grant, and edit tools all refused; 0 `mkdir`. |
| `W03_exclusive_existing_target_at_plan` | exclusive | — | Existing foreign note refused at `plan`; untouched. |
| `W04_concurrent_create_same_target` | exclusive | — | Two concurrent `apply` calls on same path: 1 `committed`, 1 refused/conflict, winner intact. |
| `W05_eexist_at_link_no_private_residue` | exclusive | `before_exchange` | Foreign file created right before `link` (`EEXIST`): never `committed`, foreign intact, 0 private residue. |
| `W06_third_party_identical_bytes_not_committed` | exclusive | `before_exchange` | Foreign file with identical sealed bytes (different inode) + crash before `link`: `status` never `committed`. |
| `W07a_case_collision_preexisting` | unicode_case | — | Preexisting case-variant note refused at `plan`. |
| `W07b_case_collision_concurrent_before_link` | unicode_case | `before_exchange` | Case sibling created right before `link`: never `committed` (NTFS `EEXIST` or ext4 post-link detection without vault delete). |
| `W08a_unicode_nfc_nfd_preexisting` | unicode_case | — | Preexisting NFD sibling refused at NFC `plan`. |
| `W08b_unicode_nfc_nfd_concurrent_before_link` | unicode_case | `before_exchange` | NFD sibling created right before NFC `link`: NFD intact, never `committed` when both coexist. |
| `W09a_permissions_readonly_vault_dir` | permissions | — | `0555` vault directory (POSIX) fails cleanly with 0 residue (skipped on Windows). |
| `W09b_permissions_transient_private_cleanup` | permissions | `publish_before_clear` | Transient block on private unlink (`0555` POSIX / `FileShare.Read` Windows): never `committed` while `nlink=2`; commits with `nlink=1` once unblocked. |
| `W10a_preexisting_link_or_junction_refused` | directory_move | — | Preexisting symlink (POSIX) or junction (Windows) refused at `plan`; 0 files written outside. |
| `W10b_directory_moved_before_link` | directory_move | `before_exchange` | Parent subdir moved out of scope before `link`: never `committed`, no note outside scope. |
| `W10c_directory_moved_after_link` | directory_move | `after_exchange` | Parent subdir moved out of scope after `link`: never `committed`, moved note intact, `nlink=1`, 0 residue. |
| `W11a_inplace_rewrite_during_nlink2_live` | inplace_rewrite | `after_exchange` | Same-size in-place `O_TRUNC` rewrite while `nlink=2` (live): `committed` forbidden, foreign bytes preserved, `nlink=1`. |
| `W11b_inplace_rewrite_during_nlink2_after_crash` | inplace_rewrite | `after_exchange` | Crash at `after_exchange` + same-size in-place rewrite before `status`: `committed` forbidden, foreign bytes preserved, `nlink=1`. |
| `W12_1_crash_before_intent` | crash | `before_intent` | `SIGKILL` before intent: vault untouched, `status` not `committed`, 0 residue. |
| `W12_2_crash_after_intent` | crash | `after_intent` | `SIGKILL` after intent: vault untouched, `status` not `committed`, 0 residue. |
| `W12_3_crash_stage_written` | crash | `stage_written` | `SIGKILL` during private write: vault untouched, `status` not `committed`, 0 residue. |
| `W12_4_crash_before_exchange` | crash | `before_exchange` | `SIGKILL` after fsync, before `link`: vault untouched, `status` not `committed`, 0 residue. |
| `W12_5_crash_after_exchange` | crash | `after_exchange` | `SIGKILL` after `link`: exact bytes at crash; `status` settles `committed`, `nlink=1`, 0 residue. |
| `W12_5b_crash_after_exchange_target_deleted` | crash | `after_exchange` | `SIGKILL` after `link` + external delete: `status` not `committed`, 0 residue, replaying `apply` does not resurrect note. |
| `W12_6_crash_publish_before_clear` | crash | `publish_before_clear` | `SIGKILL` before private unlink (`nlink=2`): `status` settles `committed`, `nlink=1`, 0 residue. |
| `W12_7_crash_after_receipt` | crash | `after_receipt` | `SIGKILL` before MCP receipt: `status` returns `committed`, `nlink=1`, 0 residue. |
| `W13a_private_file_missing_after_link_intact_target` | private_state | `after_exchange` | `SIGKILL` after `link` + private file deleted externally (target intact): `status` handles `ENOENT` cleanly without blocking vault. |
| `W13b_private_file_missing_after_link_foreign_target` | private_state | `after_exchange` | `SIGKILL` after `link` + private file deleted + foreign target replacement: `committed` forbidden, foreign intact. |
| `W14a_note_moved_alone_after_link_live` | directory_move | `after_exchange` | Note file alone moved out of sealed path (directory chain unchanged, live): `committed` forbidden, moved note intact, `nlink=1`. |
| `W14b_note_moved_alone_after_link_crash` | directory_move | `after_exchange` | Crash + note file alone moved out of sealed path: `committed` forbidden, moved note intact, `nlink=1`. |
| `W15_nlink_ge_2_external_hardlink` | private_state | `after_exchange` | External backup hardlinks push `nlink=3` while sealed target is absent: not `committed`, not "never published", private unlinked, external links intact (`nlink=2`). |
| `W16_private_dir_other_volume_refused_startup` | private_state | — | Private state directory on another volume: clean startup refusal, never `outcome_unknown`. |
| `W17_two_instances_different_state_dirs` | concurrency | `before_exchange` | Two instances on the same vault with distinct state directories: Instance 2 must not bypass Instance 1's vault lock. |
| `W18_long_path_deep_subdir` | unicode_case | — | Deep authorized subdirectory path > 260 characters: `committed`, `nlink=1`, 0 residue. |

---

## What is not covered

- **macOS / APFS:** not executed here (APFS case-insensitivity, normalization-insensitive lookups, and macOS directory protection semantics remain unverified).
- **Real Obsidian Sync client (`ob` headless or Obsidian Desktop):** synthetic Sync receipts are used; real Sync behavior on remote folder renames, `mirror-remote` deletions, or transient `nlink = 2` files is outside this offline suite.
- **Native FFI syscalls bypassing Node `fs`:** `vault-fs-audit.mjs` intercepts Node's `fs`, `fs/promises`, and `FileHandle` APIs. Direct native FFI calls (e.g., `koffi` invoking Win32 `MoveFileExW` / `CreateFileW` or Linux `renameat2`) are not visible to a JS-level preload and must be audited separately (or eliminated by removing native vault-mutation helpers).
- **Non-POSIX/non-NTFS filesystems:** FAT, exFAT, ReFS, SMB/NFS network shares, and WSL drvfs (`/mnt/*`) are not covered.
- **`W09a` on Windows:** POSIX `0555` directory permissions do not block file creation on NTFS, so `W09a` skips on `win32` (covered on Linux ext4).
