# Write perimeter: prevention or detection

Status: demonstration, not product code. Runner: the `Write perimeter
prevention` workflow (`scripts/write-perimeter/`). Synthetic vaults only.

## Question

PR #338 lets the headless server create new notes only inside agent
directories. It stages each note outside the vault, then hard-links it to
`<vault>/<agent dir>/<name>.md`. If another process renames the agent directory
while a creation runs, the new note can land in the moved directory, outside
the allowed prefixes. #338 compares the directory chain before and after the
link, so it **detects** this. This report tests which mechanisms **prevent** it.

## Method

- `creator.mjs` (Linux) and `WinPerimeter.cs` (Windows) repeat the #338 create
  path 3000 times: write a stage, record the directory chain, link, check the
  chain again and where the note actually is.
- `racer.mjs` renames the directory back and forth as fast as it can
  (`Agents` <-> `Out/Agents`, or the parent `Team` for nested cases).
  **It stands in for a sync client; it is not Obsidian Sync.** The real client
  was not run (it needs an Obsidian account and a remote vault).
- A note is *outside* when, right after a successful link, it is not at its
  intended path. `verdict.mjs` then classifies each scenario:
  - `PREVENTS`: no note outside, the chain never changed during a creation,
    at least 20 notes created, and the paired witness (same topology, no
    mechanism) did put notes outside;
  - `DOES_NOT_PREVENT`: at least one note outside;
  - `BLOCKS_PUBLICATION`: no note can be created at all.
  The script fails CI when a verdict differs from the table below.

## Results (run 47019051431, Ubuntu kernel 7.0, Docker 29.4, Windows Server 10.0.26100)

| Scenario | Mechanism | Verdict | Created | Outside | Racer renames ok |
|---|---|---|---|---|---|
| h-witness | none, host namespace | witness | 593 | 135 | 53114/53114 |
| h-bind | `mount --bind Agents Agents`, same namespace, stage inside `Agents` | PREVENTS | 3000 | 0 | 0/78875 (EBUSY) |
| h-bind-extstage | same, stage outside `Agents` (#338 private stage) | BLOCKS_PUBLICATION | 0 (EXDEV) | 0 | 0/78246 |
| h-bind-nested | bind mount on `Team/Agents`, `Team` renamed | DOES_NOT_PREVENT | 93 | 47 | 52554/52554 |
| d-witness | none, two containers | witness | 658 | 274 | 49900/49900 |
| d-same-ns-bind | one container, bind mount inside it | PREVENTS | 3000 | 0 | 0/80610 (EBUSY) |
| d-server-bind | two containers, bind mount in the server container only | DOES_NOT_PREVENT | 225 | 35 | 49728/49728 |
| d-sync-submount | two containers, `Agents` is a separate volume mount in the sync container | PREVENTS | 3000 | 0 | 0/74961 (EBUSY) |
| d-sync-submount-nested | same on `Team/Agents`, `Team` renamed | DOES_NOT_PREVENT | 249 | 101 | 49672/49672 |
| d-submount-both | submount in both containers, server stage outside it | BLOCKS_PUBLICATION | 0 (EXDEV) | 0 | 0/74298 |
| d-outbox-publisher | server writes only to an outbox; a publisher links into the vault | DOES_NOT_PREVENT | 674 | 172 | 50796/50796 |
| d-outbox-publisher-submount | same, sync container has the `Agents` submount | PREVENTS | 3000 | 0 | 0/74674 (EBUSY) |
| d-perms | vault `root:755`, only `Agents` owned by the server user | DOES_NOT_PREVENT | 579 | 158 | 49825/49825 |
| d-ro | vault read-only in the server, `Agents` read-write submount | DOES_NOT_PREVENT | 282 | 40 | 49490/49490 |
| win-witness | no handle | witness | 1422 | 1375 | 5299/5300 |
| win-hold-perop | handle on `Agents` without `FILE_SHARE_DELETE`, held during each creation | PREVENTS | 190 | 0 | 1622/8050 |
| win-hold-perop-sharedelete | control: same handle with `FILE_SHARE_DELETE` | DOES_NOT_PREVENT | 1794 | 1777 | 9853/9853 |
| win-hold-persistent | same handle held for the whole run | PREVENTS | 3000 | 0 | 397/148297 |
| win-nested-witness | no handle, `Team` renamed | witness | 1798 | 494 | 2189/4556 |
| win-nested-hold-leaf | handle on `Team/Agents` only, `Team` renamed | PREVENTS | 1568 | 0 | 1700/4499 (EPERM) |
| win-nested-hold-chain | handles on `Team` and `Team/Agents` | PREVENTS | 552 | 0 | 1532/15372 |

Probes:

- obsidian-headless 0.0.14 deletes a folder with
  `fs.rm(path, { recursive: true, maxRetries: 5 })`. Against a bind mount or a
  submount, and against a held Windows directory: `EBUSY`, the folder stays.
- Outbox server container: writing to the vault path fails (`ENOENT`, the vault
  is not mounted); writing to the outbox works.
- `d-perms`: writing at the vault root fails with `EACCES`; `d-ro`: `EROFS`.
  These protections work for other folders but follow the moved `Agents`.

"Created" is low in some prevented Windows runs because the racer held the
directory away half the time: those creations were refused before linking,
never published outside.

## Reading the results

1. **Mount point in the renamer's mount namespace prevents.** Linux refuses to
   rename a mount point of the caller's own namespace (`EBUSY`). It does not
   protect a mount point that exists only in another namespace
   (`d-server-bind`), nor an ancestor (`*-nested`). Agent directories must be
   top-level, or every ancestor must be a mount point too.
2. **The server must not see that mount point if it stages outside it.** Linux
   refuses `link()` across mounts even on one filesystem (`EXDEV`). Either the
   server container has no submount (`d-sync-submount`), or the stage moves
   inside the agent directory.
3. **Windows handle without `FILE_SHARE_DELETE` prevents,** for the directory
   and for its ancestors (NTFS refuses renaming a directory with an open handle
   below it). Held per creation, it blocks renames only during that creation.
4. **A separate write space moves the problem, it does not remove it.** The
   server cannot reach the vault, but the publisher has the same race; it is
   prevented only when combined with point 1.
5. **Permissions and read-only mounts do not prevent.** They follow the inode
   of the moved directory.

## Effect on synchronisation

- Static reading of obsidian-headless 0.0.14 (`cli.js`): the sync engine never
  calls `rename()` on a directory. A folder move made elsewhere arrives as new
  files at the new path, deletions at the old one, and a folder deletion only
  when the folder is empty locally. Under that client, the race needs another
  local process that renames the agent directory. **To verify with the real
  client** before activation.
- Linux mount point: any rename of `Agents` in the sync namespace fails for as
  long as the mount exists, and the client's folder deletion fails (`EBUSY`,
  5 retries). Expected effect of a remote move of `Agents`: the notes move, the
  empty local `Agents` folder stays. Whether the client then re-uploads it is
  not verified.
- Windows handle held per creation: a concurrent rename fails with `EBUSY`
  during the creation only; the racer still renamed 1622 times while creations
  ran back to back. Obsidian Desktop reports a failed rename and the user can
  retry. A handle held permanently blocks the user's rename: not acceptable.

## Integration size in #338

| Mechanism | Size | Notes |
|---|---|---|
| Sync-namespace submount, server without it | S | deployment only; #338 detection stays as second line |
| Bind mount seen by the server too | M | stage must move inside the agent directory |
| Windows handle per creation | M | native call next to the existing Windows helpers |
| Separate write space | L | new component, still needs one of the above |
| Permissions / read-only mount | S | protects other folders only |

## Limits

- The racer is a stand-in; the real client was not run.
- Hosted runners only (ext4, NTFS). WSL drvfs (`/mnt/c`) and Docker Desktop
  were not tested.
