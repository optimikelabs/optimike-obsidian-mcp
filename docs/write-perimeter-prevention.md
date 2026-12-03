# Write perimeter: prevention or detection

Status: demonstration, not product code. Runner: the `Write perimeter
prevention` workflow (`scripts/write-perimeter/`). Synthetic vaults only.

The bench publishes exactly two kinds of output and nothing else: the job
summary of each run (the verdict tables) and two artifacts,
`write-perimeter-linux` and `write-perimeter-windows`, which hold the JSON
results of every scenario and probe.

## Question

PR #338 lets the headless server create new notes only inside agent
directories. It stages each note outside the vault, then hard-links it to
`<vault>/<agent dir>/<name>.md`. If another process moves the agent directory
while a creation runs, the new note can land in the moved directory, outside
the allowed prefixes. #338 compares the directory chain before and after the
link, so it **detects** this. This report tests which mechanisms **prevent**
it, for the whole duration of a run.

## Method

- `creator.mjs` (Linux) and `WinPerimeter.cs` (Windows) repeat the #338 create
  path 3000 times: write a stage, record the directory chain, link, check the
  chain and the note's path again. A directory replaced by a link is refused
  (`lstat` / `FILE_FLAG_OPEN_REPARSE_POINT`).
- `racer.mjs` stands in for a sync client. **It is not Obsidian Sync.** Modes:
  `rename` (move `Agents` to `Out/Agents` and back as fast as it can),
  `delete` (recursive deletion, then recreation), `link` (move away, put a
  directory link at the old path, remove it, move back). It records a time
  series of its counters.
- **Independent observer, for the whole run.** It does not use the creator's
  checks.
  - Linux: `observer.py` (inotify) watches the vault root, `Out` and every
    directory of the allowed chain, replays the moves and records, for every
    note created, where its directory was at that moment.
  - Windows: the NTFS change journal (USN), read after the run from the
    position taken before it, replays directory moves and note creations by
    file identity, in the order NTFS committed them.
- The creator's own check right after each link is kept but renamed: *absent
  or different at the check*. It is split into *located inside*, *located
  outside* and *unknown* (bounded search at that moment). It is descriptive
  only: a note can be absent because its directory moved after a correct
  creation, and a note created outside can be back before the check.
- `inventory.mjs` counts notes inside and outside at the end, after the racer
  has restored the tree. It cannot see round trips; the observer can.
- File identity: Linux `dev:ino`; Windows volume serial and 64-bit file index
  from `BY_HANDLE_FILE_INFORMATION` (three `FILETIME`, 52 bytes). Every
  creator and the Windows runner run a self-test first: a file and its hard
  link share one identity, a distinct file does not, and on Windows the value
  matches `FILE_ID_INFO`.
- **Witness pairing.** Each mechanism row has a witness that keeps the same
  stage location, the same containers, options and variant, and removes only
  the studied setting.

### Verdicts (`verdict.mjs`)

- `DOES_NOT_PREVENT`: the observer saw at least one note created outside.
- `NO_ESCAPE_OBSERVED` (witness only): the racer kept changing the directory
  during the creations, the observer is complete, no note created outside.
- `PREVENTS`: no note created outside; observer complete; no note absent or
  different at the check; none outside at the end; at least 100 notes; the
  racer made at least 50 attempts *between the first and the last creation*
  (its counters at both instants are recorded); the paired witness is
  `DOES_NOT_PREVENT` and its escape rate makes zero escapes by chance at most
  0.1 % likely; on Linux, no directory of the chain moved during the run.
- `NOTHING_TO_PREVENT`: as `PREVENTS`, but the witness itself showed no escape.
- `BLOCKS_PUBLICATION:<cause>`: zero notes created out of at least 100 link
  attempts, all refused with that single cause.
- `INCONCLUSIVE`: anything else (no overlap, too few notes, incomplete
  observer, several causes...).

The workflow fails when a verdict, a blocking cause or an asserted probe
differs from this report.

## Results

Run 47028627939 (Ubuntu 26.04 image, kernel 7.0.0-1020-azure, Docker 29.4.2;
Windows Server 2025), 3000 creations per scenario. *Created outside* is the
observer's count. *Racer ok/attempts during creations* is the difference of
the racer's counters between the first and the last creation. Each witness
differs from its row only by the studied setting; variants (`-sub`,
`-delete`, `-link`, `-unicode`) are run for every effective setting with their
own witness.

| Scenario | Witness | Verdict | Created/attempts | Created outside (observer) | Racer ok/attempts during creations |
|---|---|---|---|---|---|
| h-witness | - | DOES_NOT_PREVENT | 932/3000 | 675 | 13754/13754 |
| h-bind-extstage | h-witness | BLOCKS_PUBLICATION:EXDEV | 0/3000 | 0 | 0/24482 |
| h-instage-witness | - | DOES_NOT_PREVENT | 104/3000 | 85 | 8422/8422 |
| h-bind | h-instage-witness | PREVENTS | 3000/3000 | 0 | 0/18586 |
| h-nested-witness | - | DOES_NOT_PREVENT | 115/3000 | 78 | 18930/18930 |
| h-bind-nested | h-nested-witness | DOES_NOT_PREVENT | 63/3000 | 57 | 11821/11821 |
| d-witness | - | DOES_NOT_PREVENT | 1239/3000 | 935 | 9895/9895 |
| d-sync-submount | d-witness | PREVENTS | 3000/3000 | 0 | 0/29355 |
| d-submount-both | d-witness | BLOCKS_PUBLICATION:EXDEV | 0/3000 | 0 | 0/23641 |
| d-same-ns-witness | - | DOES_NOT_PREVENT | 312/3000 | 274 | 8668/8668 |
| d-same-ns-bind | d-same-ns-witness | PREVENTS | 3000/3000 | 0 | 0/28704 |
| d-server-witness | - | DOES_NOT_PREVENT | 149/3000 | 123 | 14630/14630 |
| d-server-bind | d-server-witness | DOES_NOT_PREVENT | 338/3000 | 289 | 8174/8174 |
| d-nested-witness | - | DOES_NOT_PREVENT | 552/3000 | 511 | 11523/11523 |
| d-sync-submount-nested | d-nested-witness | DOES_NOT_PREVENT | 342/3000 | 254 | 9873/9873 |
| d-outbox-publisher | - | DOES_NOT_PREVENT | 1048/3000 | 765 | 10639/10639 |
| d-outbox-publisher-submount | d-outbox-publisher | PREVENTS | 3000/3000 | 0 | 0/16804 |
| d-perms-witness | - | DOES_NOT_PREVENT | 990/3000 | 792 | 11975/11975 |
| d-perms | d-perms-witness | DOES_NOT_PREVENT | 1295/3000 | 718 | 13172/13172 |
| d-ro-witness | - | DOES_NOT_PREVENT | 197/3000 | 137 | 7351/7351 |
| d-ro | d-ro-witness | DOES_NOT_PREVENT | 246/3000 | 188 | 8343/8343 |
| h-instage-witness-sub | - | DOES_NOT_PREVENT | 916/3000 | 651 | 13823/13823 |
| h-bind-sub | h-instage-witness-sub | PREVENTS | 3000/3000 | 0 | 0/45101 |
| d-same-ns-witness-sub | - | DOES_NOT_PREVENT | 1596/3000 | 1291 | 13381/13381 |
| d-same-ns-bind-sub | d-same-ns-witness-sub | PREVENTS | 3000/3000 | 0 | 0/25581 |
| d-witness-sub | - | DOES_NOT_PREVENT | 1028/3000 | 678 | 10659/10659 |
| d-sync-submount-sub | d-witness-sub | PREVENTS | 3000/3000 | 0 | 0/53820 |
| d-outbox-publisher-sub | - | DOES_NOT_PREVENT | 764/3000 | 473 | 20274/20274 |
| d-outbox-publisher-submount-sub | d-outbox-publisher-sub | PREVENTS | 3000/3000 | 0 | 0/38231 |
| h-instage-witness-delete | - | NO_ESCAPE_OBSERVED | 2233/3000 | 0 | 1064/1995 |
| h-bind-delete | h-instage-witness-delete | NOTHING_TO_PREVENT | 3000/3000 | 0 | 0/12160 |
| d-same-ns-witness-delete | - | NO_ESCAPE_OBSERVED | 1687/3000 | 0 | 1983/3453 |
| d-same-ns-bind-delete | d-same-ns-witness-delete | NOTHING_TO_PREVENT | 3000/3000 | 0 | 0/18564 |
| d-witness-delete | - | NO_ESCAPE_OBSERVED | 2305/3000 | 0 | 1732/2561 |
| d-sync-submount-delete | d-witness-delete | NOTHING_TO_PREVENT | 3000/3000 | 0 | 0/15907 |
| d-outbox-publisher-delete | - | NO_ESCAPE_OBSERVED | 1497/3000 | 0 | 3118/3700 |
| d-outbox-publisher-submount-delete | d-outbox-publisher-delete | NOTHING_TO_PREVENT | 3000/3000 | 0 | 0/18550 |
| h-instage-witness-link | - | DOES_NOT_PREVENT | 36/3000 | 34 | 4749/4749 |
| h-bind-link | h-instage-witness-link | PREVENTS | 3000/3000 | 0 | 0/31366 |
| d-same-ns-witness-link | - | DOES_NOT_PREVENT | 45/3000 | 32 | 4780/4780 |
| d-same-ns-bind-link | d-same-ns-witness-link | PREVENTS | 3000/3000 | 0 | 0/20353 |
| d-witness-link | - | DOES_NOT_PREVENT | 515/3000 | 310 | 5310/5310 |
| d-sync-submount-link | d-witness-link | PREVENTS | 3000/3000 | 0 | 0/27913 |
| d-outbox-publisher-link | - | DOES_NOT_PREVENT | 691/3000 | 512 | 5447/5447 |
| d-outbox-publisher-submount-link | d-outbox-publisher-link | PREVENTS | 3000/3000 | 0 | 0/20778 |
| h-instage-witness-unicode | - | DOES_NOT_PREVENT | 160/3000 | 108 | 12231/12231 |
| h-bind-unicode | h-instage-witness-unicode | PREVENTS | 3000/3000 | 0 | 0/33143 |
| d-same-ns-witness-unicode | - | DOES_NOT_PREVENT | 442/3000 | 390 | 10187/10187 |
| d-same-ns-bind-unicode | d-same-ns-witness-unicode | PREVENTS | 3000/3000 | 0 | 0/14366 |
| d-witness-unicode | - | DOES_NOT_PREVENT | 975/3000 | 648 | 18449/18449 |
| d-sync-submount-unicode | d-witness-unicode | PREVENTS | 3000/3000 | 0 | 0/18683 |
| d-outbox-publisher-unicode | - | DOES_NOT_PREVENT | 789/3000 | 482 | 16771/16771 |
| d-outbox-publisher-submount-unicode | d-outbox-publisher-unicode | PREVENTS | 3000/3000 | 0 | 0/33955 |
| win-witness | - | DOES_NOT_PREVENT | 929/3000 | 684 | 10874/10875 |
| win-hold-perop | win-witness | PREVENTS | 240/3000 | 0 | 1633/23758 |
| win-hold-perop-sharedelete | win-witness | DOES_NOT_PREVENT | 1400/3000 | 1145 | 18052/18054 |
| win-hold-persistent | win-witness | PREVENTS | 3000/3000 | 0 | 1/529547 |
| win-nested-witness | - | NO_ESCAPE_OBSERVED | 1577/3000 | 0 | 2140/3868 |
| win-nested-hold-leaf | win-nested-witness | NOTHING_TO_PREVENT | 1573/3000 | 0 | 1876/3999 |
| win-nested-hold-chain | win-nested-witness | NOTHING_TO_PREVENT | 1013/3000 | 0 | 1537/28301 |
| win-sub-witness | - | DOES_NOT_PREVENT | 1081/3000 | 859 | 10562/10568 |
| win-sub-hold-perop | win-sub-witness | PREVENTS | 191/3000 | 0 | 1400/27868 |
| win-delete-witness | - | NO_ESCAPE_OBSERVED | 16/3000 | 0 | 52003/52006 |
| win-delete-hold-perop | win-delete-witness | NOTHING_TO_PREVENT | 1033/3000 | 0 | 2964/88617 |
| win-link-witness | - | DOES_NOT_PREVENT | 838/3000 | 668 | 4506/4643 |
| win-link-hold-perop | win-link-witness | INCONCLUSIVE (racer made 23 attempts during the creations) | 2989/3000 | 0 | 3/23 |
| win-unicode-witness | - | DOES_NOT_PREVENT | 876/3000 | 727 | 9075/9077 |
| win-unicode-hold-perop | win-unicode-witness | PREVENTS | 218/3000 | 0 | 1355/23637 |

Probes (asserted by `verdict.mjs`):

- The client's folder deletion call (`fs.rm(path, { recursive: true,
  maxRetries: 5 })`, Node 22) against a bind mount (`h-bind`), a container
  submount (`d-sync-submount`) and a Windows directory held without
  `FILE_SHARE_DELETE`: `EBUSY`, the directory stays, and a note inside it
  stays too.
- Outbox server container: writing to the vault path fails (`ENOENT`, the
  vault is not mounted); writing to the outbox works.
- `d-perms`: writing at the vault root fails with `EACCES`; `d-ro`: `EROFS`.
- Windows identity self-test: structure of 52 bytes; a file and its hard link
  share `volume:index`, a distinct file does not; same value through
  `FILE_ID_INFO`.

In the Windows rows with a per-creation handle, *created* is low because most
creations were refused before the link (the directory was away when the
handle was opened); they were never published anywhere.

## Reading the results

1. **A mount point in the renamer's mount namespace prevents** on Linux, in
   every variant: the directory cannot be renamed (`EBUSY`); a subfolder cannot
   leave it (`EXDEV`, rename across mounts); it cannot be replaced by a link
   (the rename that would free its name fails); note names in NFC or NFD do not
   matter. It does not protect a mount point that exists only in another
   namespace (`d-server-bind`), nor an ancestor (`*-nested`): agent directories
   must be top-level, or every ancestor must be a mount point too.
2. **The server must not see that mount point if it stages outside it.** Linux
   refuses `link()` across mounts even on one filesystem (`EXDEV`).
3. **Windows: a handle without `FILE_SHARE_DELETE` on the target directory,
   held per creation, prevents** in the rename, subfolder and Unicode cases.
   The same handle *with* `FILE_SHARE_DELETE` does not.
4. **Deletion then recreation never put a note outside**, with or without a
   mechanism: nothing moves, so a creation lands in the recreated directory
   or fails. The risk of deletion is loss, discussed below.
5. **Windows, parent renamed: nothing to prevent in this bench.** Without any
   handle, NTFS refused to rename `Team` while a creation was open below it,
   and the journal shows no note created outside. The first version of this
   report claimed `PREVENTS` here; its identity reading was wrong (see below).
6. **A separate write space moves the problem, it does not remove it.** The
   publisher has the same race; it is prevented only with point 1.
7. **Permissions and read-only mounts do not prevent.** They follow the inode
   of the moved directory.

### Changes from the first version of this report

- Windows identities were read with a wrong structure layout (`FILETIME` as
  C# `long`: 56 bytes instead of 52), so the volume serial and the file index
  were shifted. All Windows numbers were measured again.
- The old *outside* column counted any note absent at the check. It is now
  descriptive only; verdicts come from the observer, which watches the whole
  run.
- Witnesses differed by several parameters for `h-bind` and `d-same-ns-bind`;
  every row now has a witness that differs only by the studied setting.
- "A folder is deleted only when it is empty" was wrong (see below).

## Effect on synchronisation

Static reading of obsidian-headless 0.0.14 (`cli.js`); **to verify with the
real client** before activation.

- The sync engine renames files only to keep a conflicted copy; no directory
  rename was found. A folder move made elsewhere arrives as new files at the
  new path and deletions at the old one. Under that client, the race of this
  bench needs another local process that moves the agent directory.
- **A folder is not always deleted only when it is empty.** Two branches call
  the adapter's `rmdir(path, true)`, which is
  `fs.promises.rm(path, { recursive: true, maxRetries: 5 })`:
  - remote folder deleted: the client lists the local folder and skips it when
    it has content, but **an error of that listing is ignored** and the
    recursive deletion runs anyway;
  - `mirror-remote` mode, "Removing local-only folder": the folder is deleted
    recursively **without reading its content again**. In that mode the local
    files that do not exist remotely are removed first ("Removing local-only
    file"), so agent notes not yet uploaded are deleted one by one, mechanism
    or not.
- `pull-only` never uploads local notes and `mirror-remote` deletes them:
  **only `bidirectional` (the default) is compatible with agent directories.**
- Probes, with the client's exact call on Node 22: against a Linux bind mount,
  a container submount, or a Windows directory held without
  `FILE_SHARE_DELETE`, the call fails with `EBUSY` and **both the directory
  and a note inside it remain** (`contentStillExists: true`). The content
  survives because Node tries to remove the directory itself and stops on
  `EBUSY`; this depends on Node's implementation of `fs.rm`, not on a
  guarantee of the mechanism.
- Copy then delete: a client that applies a folder move as a copy followed by
  a deletion never moves the agent directory, so no creation can follow the
  directory outside. The risk is the deletion: a note created between the
  copy and the deletion exists only in the old directory and is lost, or kept
  only if the deletion refuses a non-empty folder. With the client read above,
  the deletion of a remotely deleted folder skips a non-empty local folder,
  except when listing it fails.
- Linux mount point: any rename of `Agents` in the sync namespace fails for as
  long as the mount exists. Expected effect of a remote move of `Agents`: the
  notes move, the local `Agents` folder stays. Whether the client then
  re-uploads it is not verified.
- Windows handle held per creation: a concurrent rename fails with `EBUSY`
  during each creation only. A handle held for the whole run blocks the
  user's own renames: not deployable.

## Deployment conditions

1. Sync mode `bidirectional`. Never `mirror-remote` (it deletes agent notes
   not yet uploaded, and deletes a local-only `Agents` folder recursively) nor
   `pull-only` (notes never leave the machine).
2. Linux: agent directories at the top of the vault, each one a mount point in
   the **sync client's** mount namespace: a bind mount of the same host
   directory the server writes to. A separate (named) volume does not work:
   the sync container would then see another directory, and the notes would
   never reach the client. An ancestor that is not a mount point can still
   move.
3. Linux: the server must not see that mount point while it stages outside it
   (`link()` across mounts fails with `EXDEV`). Either the server's container
   has no submount, or the stage moves inside the agent directory.
4. Windows: a handle without `FILE_SHARE_DELETE` on the target directory, held
   from before the chain check until after the note is closed.
5. #338's detection stays as a second line.
6. Before activation on a real vault: run the real client (see limits).

## Integration size in #338

| Mechanism | Size | Notes |
|---|---|---|
| Sync-namespace submount, server without it | S | deployment only; #338 detection stays as second line |
| Bind mount seen by the server too | M | stage must move inside the agent directory |
| Windows handle per creation | M | native call next to the existing Windows helpers |
| Separate write space | L | new component, still needs one of the above |
| Permissions / read-only mount | S | protects other folders only |

## Limits / Limites

English:

- The real sync client was not run (it needs an Obsidian account and a remote
  vault); the racer is a stand-in.
- A vault on WSL drvfs (`/mnt/c`) was not tested.
- Docker Desktop was not tested (hosted runners only: ext4 and NTFS).
- Linux observer: inotify reports a rename just after releasing the moved
  directory; a creation in that gap can be reported on the wrong side. No
  `PREVENTS` row depends on it (no directory of the chain moved).
- Windows observer: NTFS writes the hard-link record when the file is closed,
  a few microseconds after the link, so witness counts may include notes
  created just before a move (overstatement). Rows with a held handle are not
  affected. On the hosted runner the journal is read without names.
- Windows `link` variant: the racer stalls (NTFS keeps the removed link
  pending while it is open, and refuses to move the directory back while the
  creator writes through the link), so the row with the handle is
  inconclusive.
- Variants were not run for the Windows handle held for the whole run (not
  deployable).
- Copy then delete is analysed above, not run in the bench.
- Windows witnesses without a handle lose notes: when `Agents` itself is
  renamed during the run, the final inventory holds far fewer notes than were
  created (for example 130 of 929 for `win-witness`). Rows with a handle, the
  nested witnesses and every Linux run keep all their notes. The observer does
  not count deletions, so this is not explained yet: until it is, the bench
  does not show that a concurrent rename on NTFS destroys nothing.
- Windows witness leak rate: the USN journal can only overstate notes outside,
  so the witness rate behind the statistical threshold is not proven. This
  bears on whether the handle is *needed*, not on whether it is *sufficient*
  (the held handle blocks the rename, and 240 of 240 notes stayed inside).
- The Windows runner creates a 512 MB USN journal when the volume has none.
  Do not run it on a workstation volume.
- With a handle held only per creation, the folder is unprotected between
  creations. If the real client receives a remote deletion of `Agents` and its
  local listing fails (for example a temporary file vanishing between
  `readdir` and `stat`), it removes the folder recursively, unsent notes
  included. Keep transient files out of agent directories, and test this with
  the real client before activation.

Français :

- Le vrai client de synchronisation n'a pas été lancé (il faut un compte
  Obsidian et un coffre distant) ; le renommeur le remplace.
- Un coffre sur WSL drvfs (`/mnt/c`) n'a pas été testé.
- Docker Desktop n'a pas été testé (exécuteurs hébergés seulement : ext4 et
  NTFS).
- Observateur Linux : inotify signale un renommage juste après avoir libéré le
  dossier déplacé ; une création dans cet intervalle peut être classée du
  mauvais côté. Aucune ligne `PREVENTS` n'en dépend (aucun dossier de la
  chaîne n'a bougé).
- Observateur Windows : NTFS écrit l'enregistrement du lien physique à la
  fermeture du fichier, quelques microsecondes après le lien ; les témoins
  peuvent donc compter une note créée juste avant un déplacement
  (surestimation). Les lignes avec poignée ne sont pas concernées. Sur
  l'exécuteur hébergé, le journal est lu sans les noms.
- Variante `link` sous Windows : le renommeur se bloque (NTFS garde le lien
  supprimé en attente tant qu'il est ouvert et refuse de ramener le dossier
  pendant que le créateur écrit à travers le lien) ; la ligne avec poignée
  est donc indéterminée.
- Les variantes n'ont pas été lancées pour la poignée tenue pendant tout
  l'essai (non déployable).
- La copie suivie d'une suppression est analysée plus haut, pas exécutée dans
  le banc.
- Les témoins Windows sans poignée perdent des notes : quand `Agents`
  lui-même est renommé pendant l'essai, l'inventaire final en compte bien
  moins qu'il n'en a été créé (par exemple 130 sur 929 pour `win-witness`).
  Les lignes avec poignée, les témoins imbriqués et tous les essais Linux
  gardent toutes leurs notes. L'observateur ne compte pas les suppressions :
  ce n'est donc pas encore expliqué, et tant que ça ne l'est pas, le banc ne
  montre pas qu'un renommage concurrent sur NTFS ne détruit rien.
- Taux de fuite des témoins Windows : le journal USN ne peut que surestimer
  les notes dehors, donc le taux qui sert au seuil statistique n'est pas
  prouvé. Cela porte sur la *nécessité* de la poignée, pas sur sa
  *suffisance* (la poignée tenue bloque le renommage, et 240 notes sur 240
  sont restées dedans).
- Le runner Windows crée un journal USN de 512 Mo si le volume n'en a pas. Ne
  pas le lancer sur le volume d'un poste de travail.
- Avec une poignée tenue seulement pendant chaque création, le dossier n'est
  pas protégé entre deux créations. Si le vrai client reçoit une suppression
  distante d'`Agents` et que sa liste locale échoue (par exemple un fichier
  temporaire qui disparaît entre `readdir` et `stat`), il supprime le dossier
  récursivement, notes pas encore envoyées comprises. Ne mettre aucun fichier
  transitoire dans les dossiers agents, et l'essayer avec le vrai client avant
  toute activation.
