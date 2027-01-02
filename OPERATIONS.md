# Optimike Obsidian MCP Operations Guide

French version: [OPERATIONS.fr.md](OPERATIONS.fr.md)

![Optimike Obsidian MCP operating model with a lightweight client proxy and shared backend](docs/assets/readme/operations.en.svg)

This guide explains how the server actually runs, what it depends on, how Tasks and semantic search work, and what keeps the runtime memory footprint low.

## Runtime Model

The final runtime uses two layers:

1. `dist/stdio-proxy.js`
   - short-lived stdio wrapper for Codex and similar MCP clients
   - starts or reuses the local backend
   - keeps the MCP client side cheap
2. `dist/index.js` in HTTP mode
   - long-lived local backend
   - owns the shared SQLite store
   - owns cache refresh, degraded mode, and runtime health

This is the main reason the server now uses much less memory in Codex sessions: heavy vault state is no longer rebuilt inside every stdio child process.

## What Lives On Disk

Default shared store:

```text
<vault>/.obsidian/optimike-mcp/shared-cache.sqlite
```

The shared store contains:

- `file_cache`: persisted note content and metadata
- `task_file_cache`: parsed Tasks data reused by `list_all_tasks` and `query_tasks`

The dedicated semantic store contains:

- `semantic_manifest`: semantic metadata used to avoid unnecessary `.smart-env` rescans
- `semantic_vectors`: persisted vector-side metadata
- `semantic_section_manifest`, `semantic_sections`, `semantic_section_tags`: section references for `granularity: sections` (note, block key, lines, vector row, content hash, note tags); no vectors, which are read again from `.smart-env/smart_blocks/<model fingerprint>`

What stays in RAM:

- only the active backend process
- a bounded hot content cache
- small runtime state for degraded mode, semantic readiness, and recent refreshes

## How Memory Is Kept Low

The final design reduces memory usage in four ways:

1. `stdio` is now cheap

   - Codex talks to `stdio-proxy.js`
   - the heavy backend is reused instead of respawned

2. note content is persisted

   - the server does not keep the whole vault hot in memory
   - note content is loaded from SQLite first, then from disk or REST only when needed

3. Tasks reuse the same persisted content

   - task parsing reads from shared cached note content
   - the server avoids a second brute-force scan path for a separate Tasks MCP

4. semantic refreshes are incremental
   - semantic metadata is persisted
   - warm refreshes consult SQLite first instead of fully rebuilding from `.smart-env`

Useful tuning:

- `OBSIDIAN_RUNTIME_MODE=live|hybrid|headless-readonly|headless-guarded|headless-filesystem`
- `OBSIDIAN_CONTENT_HOT_CACHE_LIMIT`
- `OBSIDIAN_SHARED_CACHE_DB_PATH`
- `OBSIDIAN_CACHE_SOURCE=auto|filesystem|rest`
- `OBSIDIAN_CACHE_CONCURRENCY`
- `OBSIDIAN_VAULT_EXCLUDE_PATTERNS`
- `OBSIDIAN_DENIED_FOLDERS` ([closing folders to AI access](docs/denied-folders.md))
- `MCP_WRITE_MODE=readonly|guarded|full`
- `MCP_GUARDED_MAX_WRITE_CHARS`
- `MCP_GUARDED_MAX_BATCH_OPERATIONS`
- `MCP_VAULT_INSTRUCTIONS=off|advise|enforce`, `MCP_VAULT_INSTRUCTIONS_MIN`, `MCP_VAULT_INSTRUCTIONS_FILES` ([vault agent instructions](docs/vault-instructions.md))
- `OBSIDIAN_READ_ONLY_FILES`: file names no agent may write without Obsidian ([read-only files](docs/headless-server-profile.md#files-the-owner-keeps-read-only))
- `OBSIDIAN_STARTUP_BLOCKING=false` for faster non-blocking startup

Default write behavior is `MCP_WRITE_MODE=full`. Hosts that want a stricter public/runtime posture can explicitly set `MCP_WRITE_MODE=guarded` or `MCP_WRITE_MODE=readonly`; agents do not need to choose a mode per write.

For real-vault validation, keep `OBSIDIAN_SHARED_CACHE_DB_PATH` outside the synced vault. This lets you test readonly, hybrid, and guarded sandbox flows without adding validation databases to the vault itself.

## Vault exclusion policy

The server has a built-in exclusion policy for filesystem-backed runtime scans. It skips operational noise and unsafe validation material before indexing:

- `.obsidian`, `.trash`, `.git`
- `.tmp`, `tmp`, `node_modules`
- screenshot folders, build/cache folders, SQLite/DB files, and log files

Add local rules with `OBSIDIAN_VAULT_EXCLUDE_PATTERNS`, using comma- or newline-separated gitignore-style patterns. Example:

```bash
OBSIDIAN_VAULT_EXCLUDE_PATTERNS="tmp/**,**/tmp/**,Efforts/Archives/**"
npm run check:vault-exclusions -- --vault=/path/to/vault
```

This policy protects Optimike cache, search, Tasks, and local Bases fallback behavior. It is not a privacy setting: with Obsidian open, an excluded note is still found, read and written. To close a folder, use [`OBSIDIAN_DENIED_FOLDERS`](docs/denied-folders.md). It does not stop Obsidian Headless/Sync from downloading files. For a durable server, use a pull-only copied vault first, then clean Sync-side content or use a server-specific vault/profile before any guarded write validation.

## Runtime Modes

- `live`: default full-power mode. Requires Obsidian Desktop + Local REST API + `OBSIDIAN_API_KEY`.
- `hybrid`: Local REST API is optional and non-blocking. If API credentials are configured, live tools are exposed; otherwise `OBSIDIAN_VAULT` is required and the server keeps the cache/filesystem read surface available.
- `headless-readonly`: requires `OBSIDIAN_VAULT`; does not require Obsidian Desktop, Local REST API, or `OBSIDIAN_API_KEY`; exposes read/list/search/tasks/semantic/runtime tools plus readonly local Bases fallback.
- `headless-guarded`: same headless read surface plus guarded filesystem writes for `obsidian_update_note`, `obsidian_search_replace`, and `obsidian_manage_frontmatter`. Note updates are append/prepend only; overwrite remains blocked by guarded policy. Readonly local Bases fallback is also available.
- `headless-filesystem`: same as `headless-guarded`, plus explicit filesystem features for sandbox/dedicated vaults: frontmatter/inline tags, local tag index/audit and dry-run rename, admin move/archive/delete operations with `expectedHash` or `expectedMtime`, batch frontmatter with dry-run, `.base` YAML create/config, Bases rows as Markdown frontmatter `set` operations, and minimal JSON Canvas helpers.

Operational rule: headless modes mean Optimike MCP over a synchronized Markdown vault. They do not load Obsidian community plugins or provide active file, command palette, or Bases Bridge without Desktop.

Runtime smokes:

```bash
npm run test:runtime
npm run smoke:headless-readonly
npm run smoke:hybrid-unavailable
npm run smoke:hybrid-api-available
npm run smoke:headless-guarded
npm run smoke:headless-filesystem
npm run smoke:headless-status
npm run check:vault-exclusions -- --vault=/path/to/vault
npm run test:headless-long-run
npm run snapshot:vault
npm pack --dry-run
```

`npm run test:runtime` is the durable local gate for this runtime family. It runs `npm run build`, all mode smokes, and the HTTP health/status smoke on temporary vaults. The headless smokes also check that excluded `tmp/**` content is not indexed.

`npm run test:http-headless-multiclient` is the multi-client HTTP gate on a
disposable read-only vault. The field runbook and exact Desktop/plugin boundary
are documented in
[Linux Headless Multi-client Pilot](docs/headless-multiclient-pilot.md).

The detailed mode comparison lives in [Runtime Capability Matrix](docs/runtime-capability-matrix.md).
The dedicated server runbook lives in [Headless Server Profile](docs/headless-server-profile.md).
Agent routing guidance lives in [MCP Routing Guide](docs/mcp-routing-guide.md).

Use `obsidian_validate_format` before generated Markdown, `.base`, or `.canvas` content is written. It validates local syntax/shape; Desktop rendering, plugin behavior, and exact Bases UI semantics still require Obsidian Desktop.

### External Sync heartbeat

From a built checkout, run the receipt producer with an explicitly configured Obsidian Sync CLI. The receipt directory must already exist outside the served vault.

```text
node scripts/obsidian-sync-heartbeat.mjs --vault <absolute-vault> --heartbeat <absolute-receipt-file> --ob-cli <absolute-cli-entrypoint>
```

Run one producer at a time per vault and keep the receipt on private local storage. The producer publishes `running` before invoking Sync and confirms the same vault and client binding before recording success. `--timeout-seconds` defaults to 300. Set `OBSIDIAN_SYNC_HEARTBEAT_FILE` to the receipt path for the optional read diagnostic in headless modes.

Before each pass, the producer refuses to start Sync when the vault could make `ob` delete files on the remote vault. With obsidian-headless 0.0.14, a pass deletes on the server every file its local state lists that is missing from the vault folder. A refusal starts no `ob sync`, publishes an `error` receipt with a `refusal` field, and exits with a non-zero code. Writes then stay refused upstream (`upstream_sync_write_blocked`), because the receipt state is `error`. The refusals are:

- `vault_root_changed`: the vault folder is not the one of the last successful pass at this path (another directory, a recreated folder, another mount or a missing mount). The receipt keeps that folder identity (device, inode and creation time) across later receipts. On a file system that reports no creation time, the identity falls back to device and inode.
- `vault_missing_synced_files`: at least half of a sample of the notes that the `ob` state lists on the server are missing from the vault folder. The producer reads `server_files` in `state.db` read-only, draws up to 64 entries at random among the notes `ob` keeps on disk (`.md`, `.canvas`, `.base`, not deleted, outside dot folders and folders excluded from Sync), and checks each path. This covers an emptied vault and a vault emptied past the threshold, even if the receipt was lost. A recreated volume whose root only holds sub-mounts such as `Agents/` is covered only while fewer than half of the listed notes live in those sub-mounts: otherwise, with the receipt lost, the sample finds them and the pass runs (with the receipt kept, `vault_root_changed` refuses it). Each pass costs one read-only SQLite query and at most 64 `lstat` calls.
- `sync_state_unknown`: the `ob` state cannot be read, a listed path cannot be checked, or the vault has no visible entry and the `ob` configuration is not where 0.0.14 keeps it (`~/.obsidian-headless/sync/<vaultId>/config.json`, or `$XDG_CONFIG_HOME/obsidian-headless/sync/<vaultId>/` on Linux, under the environment the producer passes to `ob`). `vault_unreadable`: reading the vault folder failed (`EACCES`, `EPERM`, `EIO`). For both, the producer's log gives in parentheses the code of the error that caused the refusal, without any path; nothing in parentheses means that the `ob` configuration was not found. The next pass checks everything again: a passing error clears by itself.

The guard applies in `pull-only` mode too: there `ob` deletes nothing remotely, but an `ok` receipt would vouch for the wrong folder. A first start remains possible: without `state.db`, or with a `state.db` that lists no note on the server, a pass runs even on an empty vault.

To resume deliberately after checking the vault content (a restore or a disk migration), run the producer once by hand with `--accept-vault-root`. It accepts the current folder as the new reference and never lifts `vault_missing_synced_files`. Never put this option in a service or timer. To rebuild a vault from the remote, reset the `ob` state instead (`ob sync-unlink`, then `ob sync-setup`): the next pass is a first start that downloads instead of deleting. A local move of half the listed notes or more is refused the same way: make such moves from a client that syncs normally, not in the server copy.

To be told by e-mail when a pass is refused or when the producer stops, see [Being told that Sync is blocked or stopped](#being-told-that-sync-is-blocked-or-stopped).

Not covered: local deletions below the threshold (by design, an ordinary deletion is synced); a recreated volume whose sub-mounts hold half the listed notes or more, when the receipt is lost too; a vault whose `ob` state lists no note (attachments only), emptied in place; a change between the check and the start of `ob`; a file system without creation time that reuses inodes for a recreated folder; another `ob` version than 0.0.14, whose state location, `server_files` format and deletion rule must be checked first. After an upgrade, the folder identity is recorded at the first successful pass.

#### Copy changed only by the server

For a vault copy without Obsidian, where only this server creates and changes notes and `ob` syncs both ways, add `--server-copy` to the producer command. The ordinary guard lets a pass start while fewer than half of its sampled notes are missing. This one allows none, because the server never deletes or renames a note.

```text
ob sync-config --path <absolute-vault> --mode bidirectional --conflict-strategy conflict
node scripts/obsidian-sync-heartbeat.mjs --vault <absolute-vault> --heartbeat <absolute-receipt-file> --ob-cli <absolute-cli-entrypoint> --server-copy
```

The receipt becomes `running` before the copy is read, so the server refuses new writes during the check and the pass. The producer then takes and releases the server's write lock, so that a write already admitted ends first. It shares that lock only when it runs with the same system account, home folder and vault path as the server. Then it compares every file on disk with `state.db`, using the same filters as `ob` (attachment types, settings, excluded folders). Refusals work as above, with these codes. Output and receipt hold counts, never a path.

| `refusal` | Meaning | Way out |
| --- | --- | --- |
| `server_copy_missing_files` | At least one file or folder that `ob` would delete on the server is missing, or a file and a folder have the same name here and on the server, even if the server's one is only announced. No option accepts it. | Put the missing files back, or repair the copy (below). |
| `server_copy_too_many_changes` | Too many changed files (more than `--max-changes`, 5 by default) or too many new files (more than `--max-new-files`, 50 by default). Only the content counts, not the dates. | If these files are expected, run once by hand with `--accept-changes <number>`, the exact total of both that the refusal shows. Otherwise repair the copy. |
| `server_copy_diverged_file` | A file matches neither the version before nor the one the server announced, and `ob` would send it over that one. It was changed on both sides, or its download was cut. No option accepts it. | Repair the copy. This file may be the only version of its text: do not delete it. |
| `server_copy_name_collision` | Two files or folders have names that `ob` reads as one: only the kind of space or the form of the accents differs. `ob` would see one of them and delete the content of the other on the server. Excluded folders are checked too. | Repair the copy. |
| `server_copy_link` | The part of the vault that `ob` reads, excluded folders included, holds a link (symbolic link or junction), even an internal or broken one. `ob` can write through it, even out of the vault: on a disk that ignores case, a note sent as `private/a.md` goes through an excluded `Private`. | Move the link out of the vault, and leave its target alone. If a real file or folder must exist there, copy it in. |
| `server_copy_ob_running` | The exclusive lock of `state.db` could not be taken, usually because an `ob` still runs without its launcher. | Wait for its end, or stop it. The next pass checks again. |
| `server_copy_incomplete` | No complete pass with `--server-copy` is known for this state: the first download was cut, or the passes before did not have this guard. Nothing tells what is missing, even if the receipt says `ok`. No option accepts it. | Repair the copy, only once. |
| `server_copy_write_in_progress` | A server write still holds the lock after 10 seconds. | Nothing to do if the next pass starts. Otherwise read the status of the last operation and finish its recovery. |
| `server_copy_conflict_strategy` | `ob` merges conflicts instead of keeping both versions. | `ob sync-config --path <absolute-vault> --conflict-strategy conflict` |
| `server_copy_conflict_stopped` | `ob` was about to send the version from here over another one, without a conflict copy, and was killed. Either it could not read one of the two versions (`Merge failed`). Or it set aside a change from elsewhere (`Rejected server change`): a folder and a file with the same name, a file other than a note changed on both sides, a note changed here and deleted elsewhere. Or it was sending a file that also changed elsewhere since the pass began. Every later `--server-copy` pass is refused: `ob` believes it received the other version. Only a successful `--fresh-copy` pass lifts this refusal. | Repair the copy. The text from here stays in the aside folder, and `ob` downloads the server's version. |
| `server_copy_not_fresh` | `--fresh-copy` was asked, but the mode is not `bidirectional`, `state.db` (or `-wal`, `-shm`) is still there, or a synced file or folder is left in the vault. The refusal says which. | Set the mode back to `bidirectional`, or do step 2 of the repair again with a new aside folder. |
| `server_copy_deletion_stopped` | `ob` started to delete a file or folder on the server during the pass, and was killed. One deletion may already have left. | Look at the deleted files in Obsidian on another device and restore what is missing. The next pass checks the copy again. |

`vault_root_changed`, `vault_unreadable` and `sync_state_unknown` keep their meaning.

A pass succeeds only when `ob` prints `Fully synced` and exits with code 0. An `ob` stopped by a signal exits with 0 too: the receipt then becomes `error`, without `refusal`.

**Choose the two limits.** A file is new when `state.db` exists and the server never had that path, according to `server_files` and `pending_files`. It replaces nothing, so `--max-new-files` is larger. Everything else counts in `--max-changes`, which is therefore also the number of earlier versions that can leave in one pass. Without `state.db`, everything counts as a change.

The server writes only while the receipt is `ok` and the last success is recent enough, so its new writes pile up only between two passes. But a successful pass does not always bring the counts back to zero: a file that `ob` does not send, for example one that is too large, counts again at every pass. For each limit, take the largest number of notes the server can change or create in one interval, plus these known differences. Shorten the interval before you raise `--max-changes`.

**Space the passes.** Leave at least 60 seconds between the end of a pass and the start of the next one. The name of a conflict copy gives the time to the minute: a second conflict on the same note in the same minute would overwrite the first copy. `OBSIDIAN_SYNC_WRITE_MAX_AGE_SECONDS` must then exceed this interval plus the duration of a pass; 60 would be too short. After a transfer of a few megabytes, `ob` can stay open for 60 more seconds: count them in the duration.

**Attachments that are too large.** `ob` never sends a file above the size limit of the account, and its state does not say so. Such a file counts at every pass, as new or as a change, even after `--accept-changes`. Keep it outside the vault, or exclude its folder from Sync.

**After a pass that was cut.** When `ob` has treated one version of a note, it forgets all those that wait for this note, even a newer one. If it is stopped at that point, it never asks for it again, and the next change made here is sent over it. So after each complete pass, the producer notes in `state.db` (`meta`, key `server_copy_cursor`, which `ob` ignores) how far `ob` had read the server's announcements. After any other pass, it puts `ob` back there (key `version`), and the server announces again all that followed. It changes nothing else in this state, and only with its exclusive lock. This lock does not replace the rule of one producer at a time. The mark goes with `state.db`: losing the receipt does not erase it.

During this catch-up, a note can go back to an earlier version for a moment. If another program changed a note since the cut, or if a download was cut in the middle, one conflict copy too many can remain, or a `server_copy_conflict_stopped` stop.

After a cut, do not run a pass without the option, and keep the server's writes suspended until a `--server-copy` pass succeeds. An ordinary pass that succeeds lets writes start again without having found the forgotten version. If a change was already sent that way, going back does not undo it: compare the note with its Sync history, for as long as the account keeps it.

**Stop the producer.** If the producer is killed, `ob` can finish its pass unwatched. The service that runs it must stop its whole process group: `KillMode=control-group` for systemd (the default), no `AbandonProcessGroup` for launchd, or stopping the container. Then check, where it runs, that `pgrep -af "sync --path"` shows nothing. If the producer was killed during a pass, also look at that time in `sync.log`, next to `state.db`, for `Merge failed`, `Rejected server change`, or a `Push:` line and an `Uploading file` line for the same file. The receipt could not record it. If one of the three is there, repair the copy before you start again.

**Repair the copy.** This is a first installation in the same folder: `ob` forgets its earlier state, downloads everything and has nothing to delete on the server. Its configuration stays, so it asks for no password.

1. Stop the timer and the server, then check that no `ob` is running (above).
2. Set aside the content of the vault and `state.db`, with its `-wal` and `-shm` files, in a new folder outside any sync, at every attempt. Keep the vault folder itself. The state is in `~/.config/obsidian-headless/sync/<vault-id>` on Linux (or under `$XDG_CONFIG_HOME`), and in `~/.obsidian-headless/sync/<vault-id>` elsewhere; `ob sync-status --path <absolute-vault>` shows the id. Do not move `config.json`.

   ```text
   mkdir <aside> <aside>/vault <aside>/state
   find <absolute-vault> -mindepth 1 -maxdepth 1 ! -name '.*' -exec mv {} <aside>/vault/ \;
   mv <state-folder>/state.db* <aside>/state/
   ls -A <absolute-vault> <state-folder> <aside>/vault <aside>/state
   ```

   `mkdir` fails if the aside folder already exists: choose another one. Check with `ls` that everything was moved. If a move stopped halfway, keep what is already out and put the rest in another new folder, without mixing the two.

   Hidden items at the root stay in place: `ob` ignores them, and the server may need them (marker of a test vault, settings that are not synced). Exception: if `ob` syncs settings, move their folder (`.obsidian`) as well.
3. Run one pass by hand: the producer command, with `--server-copy --fresh-copy`. The option refuses the pass (`server_copy_not_fresh`) if the copy or the state was not entirely set aside. Never put it in a service or timer. Also give a `--timeout-seconds` long enough to download everything (for example 7200): a pass that is cut has to start again.
4. Require exit code 0 and an `ok` receipt whose `lastSuccessfulPull.startedAt` is later than the launch. Otherwise do steps 2 and 3 again with a new aside folder, even if `ob` printed `Fully synced`. Keep every aside folder.
5. Compare each aside folder: `diff -rq <aside>/vault <absolute-vault>`. Put back only what Sync ignores and the server needs: excluded folders, hidden files, settings that are not synced.
6. Start the server and the timer again. Write the useful text that exists only in the aside folder again through the server, within both limits between two passes. Keep the aside folders until then.

Never restore a backup of this copy over it: earlier versions would look like recent changes. Use a backup only to take one note back. For a first start, use an empty folder, with `--fresh-copy` for that pass only. If it is stopped, the next passes are refused (`server_copy_incomplete`) as soon as the server has announced something: repair the copy, with a longer timeout. Without `state.db`, or if nothing was announced yet, the next pass starts from zero. A copy that already synced without this option also needs this repair, only once.

**When `ob` does not keep two versions.** With the `conflict` strategy, a note changed here and elsewhere gives a “Conflicted copy”. When `ob` says that it will keep only the version from here, the pass is stopped (`server_copy_conflict_stopped`). But the upload may have left just before the stop: after the repair, the vault then holds the version from here, and the other one is in the Sync history, for as long as the account keeps it. Compare both before you conclude.

This refusal can also come from a case without loss, for example a note changed here and put back elsewhere to the last synced version. The repair is the same.

The pass also stops when `ob` sends a file that was announced since the pass began. A version then arrived during the upload, `ob` could not write the conflict copy (full disk), or the other device emptied the note. This is a sign, not a proof, and the upload has usually left already. In `sync.log`, find the file that has a `Push:` line and an `Uploading file` line, then compare it with its Sync history.

Two cases stay silent:

- a synced setting changed on both sides: the server's one replaces the one from here (a JSON file is merged, and the pass stops if the result is sent);
- the same note has two conflicts within the same minute: the second conflict copy has the same name and replaces the first.

**Miss no refusal.** The [alert](#being-told-that-sync-is-blocked-or-stopped) reads only the last receipt: a refusal followed by a successful pass before its next check is never told. So also run it after each pass, successful or not, from the same service and before the next pass (`ExecStopPost=` for systemd, or a script that runs both separated by `;`, not `&&`). Keep its own timer too: only that one sees a stopped producer.

Never put `--accept-changes` or `--accept-vault-root` in a service or timer. In `pull-only` mode `ob` sends nothing, and the ordinary guard applies.

Not covered: up to `--max-changes` earlier versions in one pass; a file deleted elsewhere that comes back here, which counts as new once `ob` has forgotten the deletion, usually in the pass that receives it; the two silent cases above; a stopped conflict when the producer is killed before it writes the receipt, or when the receipt is lost later; a change another program makes during the pass, except for deletions; a version from elsewhere that arrives while `ob` sends the same note from here, when `ob` prints its announcement only after the end of the upload: it stays only in the Sync history, for as long as the account keeps it; in `pull-only` mode, with or without the option, a version lost by a pass that was cut: the note here stays old until it next changes elsewhere; a hard-linked copy: never back it up or link it that way, because `ob` writes into the file itself and would also change the other name; another `ob` version than 0.0.14, whose rules must be compared first.

The internal admission check requires `OBSIDIAN_RUNTIME_MODE=headless-filesystem`, a write policy other than `readonly`, and an explicit whole number of seconds from 1 to 600 in `OBSIDIAN_SYNC_WRITE_MAX_AGE_SECONDS` (for example 60). The receipt must be a regular file: a symbolic link, a junction or a hard-linked file is refused. It bounds age from the **start** of the last successful pull and requires a v3 receipt with both bindings. This prepares later governed filesystem writes. MCP and HTTP operations retain their existing permissions.

## Required Dependencies

The final server can expose different capabilities depending on which Obsidian plugins and local services are available.

### Core Obsidian dependency

- Obsidian vault access through `OBSIDIAN_VAULT`

### Obsidian plugins

- Local REST API

  - used for most live Obsidian note operations
  - configured through `OBSIDIAN_BASE_URL` and `OBSIDIAN_API_KEY`

- Bases Bridge (REST)

  - required for live `.base` write support and full bridge-backed query behavior
  - exposes the Bases endpoints used by this MCP

- Optimike Atomic Write Bridge (bundled)

  - required for governed note writes, note/Base/Canvas creation, native move, deletion, Frontmatter and Canvas
  - MCP 3.19.x ships version 0.9.2 (0.9.0 or later is required for Base and Canvas creation); deploy and roll back both as one pair
  - 0.9.2 or later is required to date an undated note before a plan: an older Bridge cannot prove the creation date FDM writes, so the plan is refused before any change with `date_preparation_bridge_upgrade_required` (the note is not locked; update the Bridge, then plan again)
  - 0.10.0 or later lets `obsidian_validate_format` check Markdown against the open vault; with an older Bridge, or when Obsidian does not answer within 5 seconds, it keeps its static checks and reports `vaultCheck.status: not_checked` (see [Format validation](docs/mcp-routing-guide.md#format-validation))
  - 0.10.1 or later is required for governed whole-note replacement, text patches and frontmatter patches, including notes without a BOM. An older Bridge refuses planning with `note_write_bridge_upgrade_required`. If the Bridge is downgraded after planning, apply refuses before sending a write and can return a terminal `rejected` receipt with the same reason. Upgrade the Bridge, then use a new plan and idempotency key if the existing plan was rejected.

- Optimike Operon Bridge (bundled)

  - required for live Operon operations; see [Operon MCP Contract](docs/operon-mcp-contract.md). A separate [local read opt-in](docs/headless-server-profile.md#operon-reads-from-the-local-vault) is available in headless mode.

- Local Bases fallback

  - available in headless modes for `bases_list`, which returns `source: "local-fallback"`
  - `bases_get_schema` has no local fallback: without Obsidian it returns `base_schema_requires_obsidian` (`retryable: false`), because a schema parsed from `.base` YAML differs from the Bases Bridge answer
  - `bases_query` reads the Base and its Markdown rows from disk instead and returns `source: "filesystem-selection"`; the shared cache never serves Base rows. A page that the [disk selector](docs/headless-server-profile.md#filesystem-bases-selection) cannot prove, including evaluated formulas, returns `base_query_requires_obsidian`.

- Smart Connections
  - required for semantic search
  - expected semantic artifacts live under:

```text
<vault>/.smart-env
```

- Obsidian Tasks plugin
  - required for canonical Tasks parsing behavior
  - expected config file:

```text
<vault>/.obsidian/plugins/obsidian-tasks-plugin/data.json
```

## Bridge bundle upgrade and rollback

Optimike MCP `3.6.0` publishes one exact-SHA bundle for the Operon, Atomic
Write and Bases Bridges. Verify `SHA256SUMS`, extract the zip outside the
vault, close Obsidian and use the included PowerShell wrapper. The installer
validates the complete allowlist before mutation, stages on the vault volume,
backs up managed code outside the vault and never overwrites `data.json`,
grants, write gates or unknown plugin files.

After restart, use `obsidian_runtime_status` to verify Bridge availability and
versions. Keep its separate authorization projection authoritative. If the
upgrade must be reverted, close Obsidian and use the `backupPath` returned by
the install receipt; rollback refuses any managed file changed after install.

The full commands, failure states and release gate are in
[Bridge Bundle, Upgrade and Rollback](docs/bridge-packaging.md).

Upgrade the MCP and the Bridge bundle of the same release together. The
current bundle ships Atomic Write Bridge 0.12.0, Operon Bridge 0.9.11 and Bases
Bridge 1.3.5. The server still accepts Atomic Write Bridge 0.10.1 and Bases
Bridge 1.3.2, with these differences:

- Before Atomic Write Bridge 0.12.0:
  - a deleted note cannot be given back: the preview refuses with
    `undo_bridge_update_required`. Edits, creations and moves can be undone;
    after a move, some citing notes may keep the links as Obsidian repaired
    them, and are listed in `linksRepairedOnly`;
  - a move does not create missing folders (`move_destination_not_free`), and a
    note placed in a Canvas is refused (`move_citing_file_unsupported`). Both
    answers say that the Bridge may be too old;
  - with Frontmatter Date Manager, editing a note without a creation date that
    Obsidian Sync brought less than a minute ago still fails after 55 seconds,
    instead of a refusal within seconds (`date_preparation_sync_arriving`).
- Atomic Write Bridge 0.10.1 cannot prove the vault root. With
  `MCP_VAULT_INSTRUCTIONS_SOURCE=verified-local`, the server logs
  `Vault instructions local binding failed (proof_rejected).` and reads the
  instruction files through Local REST API.
- Bases Bridge 1.3.2 ignores the sort saved in a view. `bases_query` can return
  other rows for a view with a limit, without a warning.

Before switching or rolling back the pair, drain pending operations and date
preparation fences ([Closing uncertain operations](#closing-uncertain-operations)).

## Governed atomic note replacement

The live `obsidian_note_replace_*` tools expose the existing 2.5 atomic-note
adapter without adding a second transaction engine. One process-wide journal
is shared by stdio and every HTTP MCP session. Its default path is machine-local;
set `MCP_OBSIDIAN_NOTE_REPLACE_JOURNAL_PATH` only to an absolute path outside
the vault, repositories, synchronized folders and public diagnostics.
The default filename is namespaced by a non-secret digest of the configured
runtime mode, REST base URL and vault path. Set the optional stable
`MCP_OBSIDIAN_NOTE_REPLACE_PROFILE_ID` when deployment topology requires an
explicit logical backend identity.
Applying plans use a durable runtime-instance heartbeat lease. The default
`MCP_OBSIDIAN_NOTE_REPLACE_EXECUTION_LEASE_MS=30000` delays crash recovery by
up to 30 seconds so PID reuse or a briefly delayed heartbeat cannot authorize a
concurrent recovery. Lower it only for a controlled runtime with tighter
latency guarantees.

Client sequence:

1. Read the note with `obsidian_read_note` and retain its `sha256`.
2. Call `obsidian_note_replace_plan` with `path`, `nextContent`, `idempotencyKey` and the read hash as `expectedBeforeSha256`.
3. Call `obsidian_note_replace_apply(planRef, idempotencyKey)`.
4. After any timeout or lost response, call `obsidian_note_replace_status`.
5. Call `obsidian_note_replace_recover` only when the receipt authorizes
   exact-plan recovery.

`planRef` is opaque. Apply and recover never accept a new target, content or
hash. Recover reconciles or resumes the same sealed plan; it is not undo. The
current MCP write policy, protected frontmatter and the default-off Atomic Write
Bridge gate remain effective at planning and before every possible effect.

Before merge or release, enable the Atomic Write Bridge only in a disposable
Desktop vault, create one dedicated existing `.md` canary note, disable any
plugin that automatically changes modified-time frontmatter, then run:

```bash
OBSIDIAN_ATOMIC_NOTE_CANARY_PATH="Canary/Atomic Note.md" \
OBSIDIAN_ATOMIC_NOTE_CANARY_CONFIRM=I_UNDERSTAND_THIS_NOTE_WILL_BE_TEMPORARILY_REPLACED \
OBSIDIAN_API_KEY="<local-rest-api-key>" MCP_WRITE_MODE=guarded \
npm run smoke:atomic-note-mcp-live
```

The canary saves the original content before its first mutation, proves the four
MCP tools, a direct Bridge CAS rejection, nominal apply, replay, status,
deterministic conflict and restoration. A successful run writes the redacted
JSON proof directly under the operating system temporary root, prints its exact
`evidenceFile`, and deletes the private run directory that held the journal,
logs, and backup. A handled failure before mutation also removes that directory
after verifying the note is unchanged. An abrupt interruption or an unverified
restoration retains the private directory at the recovery path printed when the
script starts; restore only from its explicit backup metadata. Never point the
canary at an ordinary user note. The byte-exact canary refuses before mutation
when the Bridge advertises an active modified-time integration. Re-enable the
integration afterward and run the dedicated settlement canary below; the two
gates deliberately prove separate contracts.

Atomic Write Bridge `0.3.0` or later reports supported active creation, modification and
last-viewed properties. The MCP derives their structural protection without a
duplicate `MCP_PROTECTED_FRONTMATTER_KEYS` entry; that variable remains
additive for custom fields. The live gate deliberately uses a static sentinel
key so it proves the Bridge-derived property. It passes only when the receipt
is `committed`, records both the sealed target hash and the actual settled hash,
and an additional body or frontmatter change remains `outcome_unknown`.
This lost-response canary therefore verifies the derived contract rather than a
duplicate environment allowlist.

The repository provides that discriminating live gate for supported plugins:

```bash
OBSIDIAN_MODIFIED_TIME_CANARY_PATH="Canary/modified-time-settlement.md" \
OBSIDIAN_MODIFIED_TIME_CANARY_CONFIRM=I_UNDERSTAND_THIS_DISPOSABLE_NOTE_WILL_BE_MUTATED_AND_RESTORED \
OBSIDIAN_MODIFIED_TIME_CANARY_VAULT="operon-bridge-pilot-vault" \
OBSIDIAN_MODIFIED_TIME_CANARY_PLUGIN_ID="frontmatter-date-manager" \
OBSIDIAN_MODIFIED_TIME_CANARY_PROPERTY="modification" \
OBSIDIAN_API_KEY="<local-rest-api-key>" MCP_WRITE_MODE=guarded \
npm run smoke:modified-time-settlement-live
```

The default positive case keeps the successful CAS response and proves that the
MCP waits for the real plugin write before returning `committed`. The negative
case deliberately loses both the successful CAS response and the first
reconciliation read, then proves that the same timestamp behavior plus an
additional body drift remains `outcome_unknown`. Before each mutation the
script waits for the next timestamp tick that the configured minute- or
second-resolution format can represent, then crosses the supported plugin
freshness margin. It disables the date plugin only for exact restoration,
restores the original enabled state, writes a redacted JSON proof under the
operating-system temporary root, and retains private recovery material only if
exact restoration cannot be verified.

The deterministic operation fixture mirrors that normal-response path and also
proves custom creation/modification/last-viewed names, missing-creation refusal
and apply-time settings revalidation. It also proves that every active
date-property role whose configured name is not source-stable is surfaced as an
unsupported configuration and rejected before CAS, including when that setting
appears between plan and apply.

`Ctrl-C` and `SIGTERM` run that same guarded restoration before the process
exits. Maintainers can prove this interruption path deterministically by setting
`OBSIDIAN_MODIFIED_TIME_CANARY_SELF_SIGNAL=SIGTERM_DURING_POSITIVE_APPLY`; the
signal is injected after the Bridge accepts the CAS but before the MCP apply
settles. The expected process exit code is `143`, while the note hash and plugin
enabled state must both match their initial values.

## Governed frontmatter P1

P1 accepts bounded top-level `set`/`delete` intentions and compiles them without
globally serializing YAML. All non-target source bytes remain identical. The
safe client sequence is `obsidian_frontmatter_patch_plan → apply → status →
recover`; after an uncertain response, call status first. The P1 receipt is a
projection of the same P0 child operation and journal.

Run deterministic gates with:

```bash
npm run test:governed-frontmatter
```

The live gate requires an explicitly disposable note and reserved canary keys
that are absent before the run:

```bash
OBSIDIAN_FRONTMATTER_CANARY_PATH="Canary/Frontmatter P1.md" \
OBSIDIAN_FRONTMATTER_CANARY_CONFIRM=I_UNDERSTAND_THIS_NOTE_WILL_BE_TEMPORARILY_PATCHED \
OBSIDIAN_API_KEY="<local-rest-api-key>" MCP_WRITE_MODE=guarded \
npm run smoke:governed-frontmatter-live
```

The script announces an operating-system temporary recovery directory, writes
a private backup before mutation, proves add/set/delete, replay/status/stale
conflict and exact SHA restoration, then deletes the private run directory only
after restoration is verified.

If a supported date plugin advances the protected modified-time property after
the P1 child write, the same bounded P0 settlement applies. The P1 live gate
must still prove that the timestamp-only case commits and that any second YAML
or body drift does not.

## Governed Base formulas P2

P2 exposes `bases_formula_patch_plan → apply → status → recover` for named
top-level formulas in one existing `.base`. It preserves every byte outside
the authorized formula ranges and applies through Bases Bridge Atomic V1. In
the Bridge settings, enable **Allow Base edits** for the pilot; keep
**Legacy config writes** disabled so `bases_upsert_config` cannot bypass the
governed path.

Formula and configuration plans are checked by Obsidian's own Bases engine
before sealing when the Bases Bridge exposes its engine route and Obsidian is
running. A plan that breaks a formula is refused with the engine message; when
the engine is unavailable the plan proceeds with `engineCheck.status:
"unverified"` and its reason. See
[Obsidian engine check](docs/governed-base-formula-p2.md#obsidian-engine-check).
The read-only `bases_check` (one Base or every Base, at most 100) and
`bases_functions` (registry of the installed Obsidian) use the same route; they
are registered in live and hybrid-live modes only.

Deterministic gates:

```bash
npm run test:governed-base
```

The release canary must use the dedicated Operon Bridge pilot vault and an
exact disposable copy of `PROJETS.base`. Never target the canonical Base. Keep
the OS-temporary recovery directory until stale-plan conflict, exact backup
restoration, and final SHA equality are proven.

## Governed Canvas P3

P3 exposes `obsidian_canvas_patch_plan → apply → status → recover` for bounded
node and edge intentions in one existing `.canvas`. It preserves unknown JSON
values, validates the before/after graph, and applies through the separate
Atomic Write Bridge 0.4.0 Canvas CAS gate. Enable **Allow Canvas edits**
only in the disposable pilot vault; the Markdown write gate is independent.

Deterministic gates:

```bash
npm run test:governed-canvas
```

The live release canary must use a disposable Canvas in the Operon Bridge pilot
vault, retain its OS-temporary private backup after interruption, and delete it
only after exact SHA-256 restoration. See
[the P3 contract](docs/governed-canvas-p3.md).

Run it from the exact candidate commit after enabling **Allow Canvas
edits** in that pilot vault. The script proves rejection of an invalid graph,
recovery after a pre-dispatch interruption, reconciliation after a post-write
response loss, stale-plan conflict, and exact restoration. It prints the OS
temporary evidence JSON path; an interrupted run retains and prints its private
recovery directory.

```powershell
$env:OBSIDIAN_CANVAS_CANARY_PATH = "Canary/Governed Canvas P3.canvas"
$env:OBSIDIAN_CANVAS_CANARY_CONFIRM = "I_UNDERSTAND_THIS_DISPOSABLE_CANVAS_WILL_BE_MUTATED_AND_RESTORED"
$env:OBSIDIAN_API_KEY = "<pilot Local REST API key>"
$env:OBSIDIAN_BASE_URL = "http://127.0.0.1:27123"
$env:MCP_WRITE_MODE = "guarded"
npm run smoke:governed-canvas-live
```

## Tasks: How It Works Now

Tasks are no longer a separate MCP requirement for Codex.

The main MCP now exposes:

- `list_all_tasks`
- `query_tasks`

Execution path:

1. note content is synchronized into `file_cache`
2. Tasks parsing reuses that content
3. parsed task data is written into `task_file_cache`
4. task queries reuse the persisted layer instead of rescanning the whole vault on the hot path

This means:

- one MCP entry in Codex
- one local backend
- one shared persisted data model

The legacy `optimike-obsidian-tasks-mcp` repo can still exist, but Codex does not need it when this server is used.

## Semantic Search: What Is Persisted and What Is Not

Semantic search is faster and more stable than before, but one dependency still remains live at query time.

Persisted:

- semantic manifest
- semantic vector metadata
- dominant dimension and related semantic cache state
- in-process semantic snapshot during `SMART_ENV_CACHE_TTL_MS`
- vector norms for faster repeated ranking

Still live at query time:

- the query embedding provider

Examples:

- if your vault semantic setup relies on Ollama, Ollama still needs to be reachable for semantic queries
- if Ollama is down, the MCP now returns a clean error instead of silently hanging
- if your vault uses the Smart Connections built-in model, the optional `@huggingface/transformers` package must be installed next to the MCP (`npm install @huggingface/transformers`); the model (about 66 MB for BGE Micro) is downloaded from Hugging Face once, then runs locally on CPU

At startup, the backend prewarms semantic search by loading the semantic snapshot and sending a small embedding request to the configured provider. With the built-in model, this background prewarm is where the model is first downloaded and loaded, so the first agent query does not wait for it. Disable it with `SEMANTIC_SEARCH_PREWARM=false`; override the warmup text with `SEMANTIC_SEARCH_PREWARM_TEXT`.

The derived semantic cache uses the sibling file
`<OBSIDIAN_SHARED_CACHE_DB_PATH>.semantic.sqlite`. Its writer lock is separate
from the vault cache and Operon. The first search, prewarm, or refresh lets a
worker import matching note and section entries from the old WAL database in
read-only mode. Signatures are still checked against Smart Environment. A
missing, unusable or rollback-journal legacy cache is rebuilt from the sources
as needed. The old file is kept for rollback. Shared-cache integrity and WAL
maintenance continue to target the shared file. Normal semantic writes use
SQLite's automatic checkpointing on the dedicated file.

An import has a 30-second budget. If it cannot finish, the first affected
search continues with a valid dedicated snapshot or rebuilds from Smart
Environment. The capability manifest reports a load in progress while the
import or its fallback is running. During the import, other processes sharing
the file wait for the dedicated SQLite writer in their own workers. Two
backends that initialize a brand-new database at the same time can still see
a transient TIMEOUT while one creates the schema. A subsequent request retries.

For a cache with about 7,300 notes and 45,400 sections, allow about 70 MB for
the dedicated file and another 70 MB for its temporary WAL during import.
Keep the legacy semantic tables while rollback without a rebuild matters.
The old SQLite file also contains the vault cache and Operon data. Future
cleanup can remove only the legacy semantic tables after verified migration.
An older release can then rebuild those tables from the sources, but loses
instant cache reuse on rollback.

### Section search

`granularity: sections` or `both` loads the section vectors on the first such query, never at prewarm: a runtime that only searches notes keeps its previous memory footprint. The section vectors stay in memory as one float32 array for the life of the process. The first cold load reads the Smart Connections source records once for both notes and sections; afterwards, the section references come from the dedicated semantic cache and only the vectors are read again from `smart_blocks/<model fingerprint>`. The section cache is refreshed when the source records, the active model or that block vector file (modification time or size) change, with the same TTL as notes. Each section result reads its note to compare its lines by hash, even without `with_snippets`. Finding a moved section is bounded per request (200,000 hashed lines); past that bound, the remaining moved sections report `lines_verified: false` (a section whose indexed lines still match by hash keeps `lines_verified: true`). The search never looks past the end of the note.

Local measurement on 16 November 2026 (not an SLA): a vault of 6,889 notes holding 44,924 section vectors of 640 dimensions. First cold load of notes and sections: 7.7 to 8.2 s (notes alone: 5.5 s). Load from the shared store in a new process: 0.45 to 0.56 s for sections, after 0.7 to 0.9 s for notes. Section ranking: 50 to 85 ms per query, besides the query embedding. Sections add about 123 MB of resident memory (110 MB of vectors, 13 to 15 MB of references).

## Degraded Mode

If Obsidian REST is unavailable but the shared cache is warm, the backend can still serve read-only operations for:

- `obsidian_read_note`
- `obsidian_list_notes`

This is meant to keep the MCP useful when Obsidian is temporarily down, while still making the failure mode explicit.

If a first read/search request arrives while the filesystem cache is still building, the tool waits briefly for cache readiness and then returns cache stats if the vault is still unavailable. Use `obsidian_runtime_maintenance` with `refresh_all` as a manual readiness gate on large vaults.

## Health and Maintenance

### HTTP health

```bash
curl http://127.0.0.1:3010/healthz
```

The public endpoint returns only minimal, path-free liveness. Use the
authenticated MCP runtime tools for:

- runtime mode
- runtime fingerprint: package version, git sha, Node.js version, `dist` paths, non-sensitive config hash
- degraded mode state
- cache stats
- semantic stats
- optional SQLite integrity result

### OAuth 2.1 Resource Server and RFC 9728 discovery

When HTTP transport runs with `MCP_AUTH_MODE=oauth`, Optimike validates
asymmetric JWT access tokens against the configured JWKS (`OAUTH_ISSUER_URL`,
`OAUTH_AUDIENCE`, optional `OAUTH_JWKS_URI`). Following RFC 9068, access tokens
must carry a non-empty `scope`/`scp` claim and a string `client_id` (or `cid`)
claim; `azp`-only tokens are rejected with HTTP `401`. If your identity
provider emits `azp` by default, enable its RFC 9068 access token profile.

To enable native RFC 9728 Protected Resource Metadata discovery for OAuth MCP
clients, also configure `OAUTH_RESOURCE_URL` (use the base `.../mcp` URL, for
example `https://mcp.example.com/mcp`, to cover all `/mcp/*` tool profiles; a
profile suffix such as `https://mcp.example.com/mcp/operational` makes only
that profile discoverable):

- `OAUTH_RESOURCE_URL` must use `https://` (`http://127.0.0.1`,
  `http://localhost`, and `http://[::1]` are permitted only when
  `NODE_ENV` is not `production`) and must not contain credentials, query
  parameters, fragments, a trailing slash on a non-root path, non-canonical
  segments, or characters outside `[A-Za-z0-9._~-]` (such as Hono route syntax
  `:` or `*`). Invalid values stop startup with `oauth_resource_url_invalid`
  without echoing the value.
- When RFC 9728 Protected Resource Metadata is active (`MCP_AUTH_MODE=oauth`
  with `OAUTH_RESOURCE_URL`), `OAUTH_ISSUER_URL` is subject to the same strict
  guard (`https://`, or loopback `http://` outside `NODE_ENV=production`, with
  no credentials, query, or fragment); invalid values stop startup with
  `oauth_issuer_url_invalid` without echoing the value. Set `OAUTH_AUDIENCE` to
  match `OAUTH_RESOURCE_URL` so RFC 8707 resource indicators (used by clients
  such as ChatGPT and claude.ai) align with access token audience validation.
- `OAUTH_ALLOWED_SUBJECTS` (optional) lists the accounts that may use the
  server. Without it, every account that gets a valid token from your identity
  provider for this audience is accepted. See
  [Limit the server to your accounts](#limit-the-server-to-your-accounts).
- When `MCP_AUTH_MODE=oauth` and `OAUTH_RESOURCE_URL` are both configured, the
  server exposes read-only `GET /.well-known/oauth-protected-resource` and
  `GET /.well-known/oauth-protected-resource/mcp` (plus the RFC 9728
  path-inserted route if `OAUTH_RESOURCE_URL` uses a single profile suffix such
  as `/mcp/operational`) with `resource`, `authorization_servers`,
  `bearer_methods_supported: ["header"]`, and `scopes_supported` (only when
  `MCP_AUTH_REQUIRED_SCOPES` is set). The endpoints inherit the HTTP server's
  pre-auth rate limit, `MCP_ALLOWED_ORIGINS` / CORS policy, and security
  headers, and never expose secrets or vault paths.
- OAuth `401` and `403` responses emit `WWW-Authenticate: Bearer` with
  `resource_metadata="<metadataUrl>"` (when `OAUTH_RESOURCE_URL` is set) and
  `error="invalid_token"` or `error="insufficient_scope"` per RFC 6750 /
  RFC 9728. The `403` of an account that is not listed has no `error` code.
  When neither parameter applies, the header is `Bearer realm="mcp"`.
- In `MCP_AUTH_MODE=jwt` or unauthenticated development mode, the
  `/.well-known/oauth-protected-resource*` routes always return `404` and
  `WWW-Authenticate` is not emitted.

#### Limit the server to your accounts

Set `OAUTH_ALLOWED_SUBJECTS` to the `sub` claim of each allowed account,
separated by commas or new lines, then restart the server:

```dotenv
OAUTH_ALLOWED_SUBJECTS=first-user-id,second-user-id
```

- **Where to find a `sub`.** It is the user id in your identity provider: in
  Auth0, the `user_id` on the page of the user. If your provider gives a
  different `sub` to each application, list the `sub` of every access token
  issued for this server, not the one of another application. Do not paste a
  token into a website to read it.
- **Comparison.** Exact and case-sensitive. A token without a text `sub` is
  refused. Spaces around an entry are ignored; `|`, `:`, `/`, `;` and inner
  spaces are part of the entry.
- **Limits.** A `sub` that contains a comma, or that starts or ends with a space,
  cannot be listed: a comma always separates two entries. In a `.env` file, put
  the value in quotes if it contains `#`, otherwise the rest is read as a comment.
- **Startup.** A variable that is set but lists no account stops startup, and so
  does a list with HTTP in another mode than `oauth`, where it would protect
  nothing. The message is `oauth_allowed_subjects_invalid` and never shows the
  value. The stdio transport ignores a valid list.
- **Check after every start.** Without the variable every account is accepted, so
  a wrong environment file gives no error. Read the last
  `"operation":"oauthAccountAllowlist"` line of `combined.log` in `LOGS_DIR`: its
  `timestamp` must be the one of this start, and it must say `"enabled":true`.
  `"enabled":false` means that no list is active. The line never names an account.
  It needs `MCP_LOG_LEVEL` at `info` (the default) or `debug`.
- **Refusal.** `/mcp`, every `/mcp/*` profile, `/statusz` and `/external-handoff`
  answer `403` with `WWW-Authenticate: Bearer` and no `error` code: the token is
  valid, and signing in again with the same account changes nothing. The log
  records the operation `oauthAccountRejected`, without the account.

Verify locally with `npm run test:http-multiclient` (which runs
`scripts/test-oauth-rfc9728.mjs`).

### ChatGPT direct HTTP result compatibility

Direct HTTP connectors for ChatGPT can drop a root JSON `"content"` key from
successful tool results (the same client behavior worked around in the stdio
proxy by `MCP_PROXY_CHATGPT_RESULT_COMPAT=1`). Set
`MCP_HTTP_CHATGPT_RESULT_COMPAT` to opt in:

- `off` (default): no transformation is applied.
- `auto`: renames a unique root `"content"` key to `"note_content"` on
  successful `tools/call` responses only for sessions identified as ChatGPT /
  OpenAI via `initialize` `clientInfo.name` or HTTP `User-Agent` (never for
  `claude`, `anthropic`, `codex`, `antigravity`, or standard MCP clients).
- `always`: applies the rename to all successful HTTP `tools/call` responses.

Errors, collisions where `note_content` already exists, duplicate keys, nested
keys, and non-JSON text remain untouched. Invalid values stop startup with
`http_chatgpt_result_compat_invalid` without echoing the rejected value.
Verify locally with `npm run test:http-chatgpt-result-compat`.

### Runtime log files

Logs are JSON lines in `LOGS_DIR` (default `<release>/logs`). The `message` is always `Runtime <level> event.`: the text of a log call is never written, so the readable part of an event is its structured fields.

| File | Content |
| --- | --- |
| `combined.log` | every event at the active level; read this one first |
| `error.log`, `warn.log`, `info.log` | exactly one level each, created at the first event of that level |
| `debug.log` | only exists when `MCP_LOG_LEVEL=debug`, and holds only debug events |

No file is created empty. Rotated files are `name1.log`, `name2.log`, and so on.

| Variable | Default | Range | Meaning |
| --- | --- | --- | --- |
| `MCP_LOG_MAX_FILE_SIZE_MB` | `8` | 1–1024 | size at which a log file rotates |
| `MCP_LOG_MAX_FILES` | `10` | 1–200 | files kept per family (`combined`, `info`, ...) |
| `MCP_SQLITE_JOURNAL_SIZE_LIMIT_MB` | `64` | 0–4096 | size each cache WAL is truncated to after a complete checkpoint (`0` = SQLite default, no truncation) |
| `MCP_LOG_DEDUPE_WINDOW_MS` | `300000` | 0–3600000 | identical events of one request inside this window collapse into one line; `0` keeps every event |

Retention is a size budget, not an age: the defaults keep 80 MiB per family. The busiest day measured on a production runtime wrote 8.33 MB to `combined.log` (3.6 MB on a quiet day), so the defaults keep at least 8 days of context after allowing 25% for the fields described below, and about two weeks on an average day. Each family is capped separately; the worst case is the cap multiplied by the number of families that exist (`combined` and `info` carry most of the volume).

Fields that make an event readable, all closed vocabularies or bounded identifiers, never content:

| Field | Meaning |
| --- | --- |
| `toolName` | registered MCP tool being served; filled from the call in progress when the logging site did not set it |
| `operation`, `module` | developer-defined identifiers such as `ObsidianAPI_checkStatus`; anything that is not an identifier stays fingerprinted |
| `routeClass`, `method`, `status` | Local REST API route family (`status`, `vault`, `search`, `commands`, `active`, `open`, `extension`, `other`), HTTP method and status of the upstream call |
| `errorCode` | public error code (`SERVICE_UNAVAILABLE`, `NOT_FOUND`, ...) |
| `errorClass` | where the failure happened: `upstream_unreachable`, `upstream_timeout`, `upstream_reset`, `upstream_tls`, `upstream_http_4xx`, `upstream_http_5xx`, `request_setup`, `disk_full`, `filesystem_permission`, `filesystem_missing`, `resource_exhausted`, `database_busy`, `database_error`; read from the failure's system code or HTTP status, never from its message |
| `event` | closed label for operator events: `live_api_probe_unavailable`, `live_api_probe_recovered`, `log_events_suppressed` |
| `timestamp`, `requestTimestamp` | `timestamp` is when the line was written; `requestTimestamp` is the older creation time of the request context, when different |
| `suppressedRepeats`, `repeatWindowMs` | on a `log_events_suppressed` line: how many identical events were collapsed during the window |

A value outside these vocabularies is not dropped silently: it is replaced by `<field>Fingerprint`, a per-process HMAC that can be compared inside one process run but not read or reversed. Paths, note names, bodies, headers, tokens, exception messages and arbitrary context fields never appear.

Reading a failure: find the `requestId` returned in the error, then read its lines in `combined.log`. A refused connection to Local REST API looks like this (synthetic example):

```json
{"level":"error","message":"Runtime error event.","operation":"ObsidianAPI_checkStatus","toolName":"obsidian_read_note","routeClass":"status","method":"GET","errorClass":"upstream_unreachable","requestId":"<uuid>","timestamp":"<emission time>"}
```

Repeated events: a long-lived loop that reuses one request context (a probe, a retry) used to write the same event for as long as it ran. Identical events of the same request inside `MCP_LOG_DEDUPE_WINDOW_MS` are now written once, and a later `log_events_suppressed` line carries the count. Events of different requests never collapse, so a request ID in an error always resolves to its own line.

### Backend supervision

Nothing watches the backend after it starts, and a backend spawned by a client or a tunnel stops with it. [`scripts/supervise-backend.ps1`](scripts/supervise-backend.ps1) keeps the shared HTTP backend running on its own; see [Backend supervision](docs/backend-supervision.md).

### MCP runtime tools

- `obsidian_runtime_status`
- `obsidian_runtime_maintenance`

`obsidian_runtime_status` is also the canonical read-only capability doctor.
Its versioned `capabilityManifest` separates tool discoverability, backend
availability and authorization, then returns one stable reason code and safe
next action. It never repairs a runtime or grants a capability. See
[Runtime Capability Doctor](docs/capability-doctor.md).

Supported maintenance actions:

- `integrity_check`
- `run_maintenance` (checkpoint, `VACUUM`, `ANALYZE`; heavy)
- `checkpoint_wal` (non-destructive WAL checkpoint, no `VACUUM`; returns WAL size before/after and free pages)
- `refresh_vault_cache`
- `refresh_semantic_cache`
- `refresh_tasks_cache`
- `refresh_all`

### Save journal alerts (read-only)

`obsidian_save_journal_alerts` reads the alerts of the save journal kept by the
Obsidian Desktop extension `optimike-save-journal`, in two separate lists:

- `losses`: loss alerts (a saved version that disappeared), open or closed;
- `publicationsToVerify`: agent publications no server confirmed. This is an
  uncertainty, not a loss, and it is never counted as one. Each one gives its
  plan, its state (`prepared`, `observed`, `diverged`, with `abandonedAt` when a
  server abandoned it), the store's reason, the SHA-256, size and check of the
  kept copy, the `reader.cjs get` command, and `obsidian_note_create_status` on
  its plan.

The lists are the journal's own (`publicationsToVerify()` of the store, wait
included). `state` is `open` (default), `closed` (handled, kept as history with
the resolution) or `all`; `limit` bounds a page and `nextCursor` resumes it,
after a restart too, for the same state and journal only. With `alertId` and
`includeBytes`, one alert's kept bytes come back with their SHA-256 recomputed.

Read-only: the tool never marks an alert shown or handled, never settles or
confirms a plan, and never writes to the journal or the vault; it answers while
the journal is suspended. Restoring into the vault stays a governed write: see
[Reverting a note to a save journal version](docs/headless-server-profile.md#reverting-a-note-to-a-save-journal-version)
for the route and what it restores.

Settings:

- `MCP_SAVE_JOURNAL_DIR`: the journal folder of this machine (the folder that
  holds `journal-generation-1.sqlite`). Without it, the tool is not registered. A
  folder without a journal gets an explicit `save_journal_absent` error, never
  an empty list.
- `MCP_SAVE_JOURNAL_READER_MODULE` (optional): the `reader.cjs` to load. By
  default, the one of this repository (`plugins/optimike-save-journal`). A
  module inside the vault is refused (`save_journal_reader_in_vault`): no code
  is loaded from the vault. An npm installation up to 3.23.5 does not ship it:
  set this path, or the tool answers `save_journal_reader_unavailable`.

Limit: the server sees the journal only when it runs on the same machine as the
Obsidian Desktop that keeps it. No export, copy or other channel brings the
journal to a server elsewhere.

### Being told about save journal alerts

`scripts/notify-save-journal-alerts.mjs` tells the owner that the save journal has
open alerts, for example by e-mail, without anyone asking the server. A scheduled
task runs it on the computer that keeps the journal. It is separate from the MCP
server, and needs neither the server nor Obsidian to be running.

```bash
node /path/to/optimike-obsidian-mcp/scripts/notify-save-journal-alerts.mjs \
  --journal /path/to/journal-folder --state /path/to/notifier/state.json \
  --mail-to you@example.com -- /path/to/program argument
```

- It counts everything `obsidian_save_journal_alerts` reports as open: losses,
  publications to verify, active refusal causes and unread notes. It only reads
  the journal, and marks nothing as seen or handled.
- The message gives the number of alerts and where to read them. It never holds a
  note name, path, content, hash, vault name or machine name.
- A new alert is announced once, then repeated every `--remind-hours` (24 by
  default) while any alert stays open. Nothing is sent once all are handled.
- The program is started without a shell and gets the message on its standard
  input. After any outcome other than exit code `0`, the next run sends again: a
  message can arrive twice.
- **The program must exit `0` only when it accepted the message.** The command trusts
  that code: a program that exits `0` without reading the message counts as having
  sent it. Do not use a wrapper that hides the exit code.
- A journal that is missing, unreadable, of an unknown version, in WAL mode, or not
  the one its generation authority registered sends "check impossible" instead of
  staying silent. So does a damaged state file.
- `--state` is a small file of the command's own, one for each journal. It is refused
  inside the vault or the journal's storage. After the journal folder moves, open
  alerts are announced again.
- The command's own errors are fixed texts, and what the program prints is dropped:
  a log keeps no path or address. When a message is not delivered, the output gives
  the step that failed (`start`, `input`, `exit`, `signal`, `timeout`) and its code.
  To see the program's own explanation, run the program by hand in a terminal.
- `--dry-run` prints what would be sent, and starts and writes nothing.
  `--test-message` sends a message marked TEST and reads no journal.
  `--lang fr` writes in French. `--help` lists the other options.

| Exit code | Meaning |
| --- | --- |
| `0` | checked; nothing was due, or the program accepted the message |
| `1` | unexpected error; nothing recorded as announced |
| `2` | wrong usage; nothing was checked or sent |
| `3` | check impossible; the owner was told, now or earlier |
| `4` | message not delivered for certain, or not recorded; sent again at the next run |
| `5` | check impossible, and the message was not delivered for certain or not recorded |
| `6` | another run is in progress; nothing was done |

The command ships in the npm package and in the repository. It is not in the Docker
image, which holds only the server: run it on the host that keeps the journal.

**A private folder for the state.** The state file holds opaque keys and dates, no
note name. Keep it, with the log, in a folder only your account can read:

- macOS and Linux: `mkdir -p -m 700 /path/to/notifier`. The state file is created
  with mode `0600`.
- Windows: the file takes the rights of its folder. A folder under `%LOCALAPPDATA%`
  normally gives access to your account, `SYSTEM` and administrators only. Elsewhere,
  remove the inherited rights:
  `icacls "C:\path\to\notifier" /inheritance:r /grant:r "$($env:USERNAME):(OI)(CI)F"`
  in PowerShell. Check with `icacls "C:\path\to\notifier"` that no other user or
  group, such as `Users` or `Everyone`, is listed.

**E-mail with msmtp.** The command contains no mail code. [msmtp](https://marlam.de/msmtp/)
is one standard program that fits, with this `~/.msmtprc` (`chmod 600`):

```text
account save-journal
host smtp.example.com
port 465
tls on
tls_starttls off
auth on
user you@example.com
from you@example.com
passwordeval "/usr/bin/security find-generic-password -s save-journal-mail -w </dev/null"
```

msmtp reads the password from the system's key store; it is in no file and no
argument. Store it once, and type it at the prompt:

- macOS: `security add-generic-password -a you@example.com -s save-journal-mail -w`
- Linux: `secret-tool store --label="Save journal mail" service save-journal-mail`,
  with `passwordeval "secret-tool lookup service save-journal-mail </dev/null"`
- Windows: use a mail program that reads its password from Credential Manager. A
  `.cmd` or `.bat` file is refused, because it needs a shell.

Use an app password if your provider offers one. Check with `--test-message` before
scheduling, and schedule the task for the user whose key store holds the password.

**macOS**: `~/Library/LaunchAgents/local.save-journal-alerts.plist`, loaded with
`launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/local.save-journal-alerts.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>local.save-journal-alerts</string>
  <key>ProgramArguments</key><array>
    <string>/opt/homebrew/bin/node</string>
    <string>/path/to/optimike-obsidian-mcp/scripts/notify-save-journal-alerts.mjs</string>
    <string>--journal</string><string>/path/to/journal-folder</string>
    <string>--state</string><string>/path/to/notifier/state.json</string>
    <string>--mail-to</string><string>you@example.com</string>
    <string>--</string>
    <string>/opt/homebrew/bin/msmtp</string>
    <string>--account=save-journal</string>
    <string>you@example.com</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>StartInterval</key><integer>900</integer>
  <key>StandardOutPath</key><string>/path/to/notifier/run.log</string>
  <key>StandardErrorPath</key><string>/path/to/notifier/run.log</string>
</dict></plist>
```

**Linux**: two user units, started with `systemctl --user enable --now save-journal-alerts.timer`:

```ini
# ~/.config/systemd/user/save-journal-alerts.service
[Service]
Type=oneshot
ExecStart=/usr/bin/node /path/to/optimike-obsidian-mcp/scripts/notify-save-journal-alerts.mjs --journal /path/to/journal-folder --state /path/to/notifier/state.json --mail-to you@example.com -- /usr/bin/msmtp --account=save-journal you@example.com

# ~/.config/systemd/user/save-journal-alerts.timer
[Timer]
OnCalendar=*:0/15
Persistent=true
[Install]
WantedBy=timers.target
```

**Windows**, in PowerShell:

```powershell
$action = New-ScheduledTaskAction -Execute 'C:\Program Files\nodejs\node.exe' -Argument '"C:\path\to\optimike-obsidian-mcp\scripts\notify-save-journal-alerts.mjs" --journal "C:\path\to\journal-folder" --state "C:\path\to\notifier\state.json" --mail-to you@example.com -- "C:\path\to\mail-program.exe" you@example.com'
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 15)
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName 'Save journal alerts' -Action $action -Trigger $trigger -Settings $settings
```

Limits: nobody is told while the computer is off or asleep, its user is logged out,
or it has no network. The task cannot report its own absence, so look at its
last run now and then. It tells what the journal recorded: it does not check
that Obsidian and the extension are running. It compares one run with the next: a
note that becomes readable and then unreadable again between two runs is not
announced again before the next reminder.

### Being told that Sync is blocked or stopped

The same command watches the receipt of the [External Sync heartbeat](#external-sync-heartbeat)
with `--sync-receipt`. It only reads the receipt. Run it on the computer that runs
the producer, as a separate scheduled task: a stopped producer cannot tell it itself.

```bash
node /path/to/optimike-obsidian-mcp/scripts/notify-save-journal-alerts.mjs \
  --sync-receipt /path/to/sync/receipt.json --state /path/to/notifier/sync-state.json \
  --mail-to you@example.com -- /path/to/program argument
```

| What the receipt shows | Message |
| --- | --- |
| state `error` with a `refusal`, whatever its code | "refused for safety", at once |
| older than `--sync-stale-minutes` (15 by default) in any state, `running` included; missing; unreadable; dated in the future by more than that delay | "no recent sign", at once |
| no successful pass for `--sync-error-minutes` (30 by default) since the first check that saw none, without a refusal | "failing for more than 30 minutes" |
| a pass that succeeded after one of these messages; a missing or earlier success, or dates out of order or in the future, prove nothing | "working again", once |

- Each kind of message is sent once, then again every `--remind-hours` while it lasts.
  An isolated error sends nothing.
- `--sync-stale-minutes` must be longer than the time between two passes plus the
  producer's `--timeout-seconds`. Otherwise a healthy Sync is reported as silent.
- When the check itself did not run for longer than `--sync-stale-minutes` (a computer
  asleep), both delays start again, once until Sync is healthy: the producer wakes up
  at the same time. A refusal is still told at once. Meanwhile, a missing or unreadable
  receipt gives exit code `0` and `"sync":"waiting"`: nobody was told yet.
- A refusal stays the one reported while the receipt shows it, even when the receipt is old.
- When the receipt is for another folder or another client setup (remote vault, Sync mode
  or configuration folder), the check starts again from nothing: the end of the earlier
  block is not announced. Only opaque digests are kept.
- The message and the output never hold the refusal code, a path or a name. Read the
  code in the receipt.
- `--journal` and `--sync-receipt` can be given together, with one state file and one
  message for each subject, or in separate tasks. `--state` is refused at the place of
  the receipt and in a folder that holds `.obsidian`. The guarantees, `--dry-run`,
  `--test-message` and the exit codes are those of the section above. A missing or
  unreadable receipt gives `3` once announced; an announced refusal, error or old receipt gives `0`.

**macOS**, every 5 minutes: `~/Library/LaunchAgents/local.sync-alerts.plist`, loaded with
`launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/local.sync-alerts.plist`. The
private folder and msmtp are set up as in the section above:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>local.sync-alerts</string>
  <key>ProgramArguments</key><array>
    <string>/opt/homebrew/bin/node</string>
    <string>/path/to/optimike-obsidian-mcp/scripts/notify-save-journal-alerts.mjs</string>
    <string>--sync-receipt</string><string>/path/to/sync/receipt.json</string>
    <string>--state</string><string>/path/to/notifier/sync-state.json</string>
    <string>--mail-to</string><string>you@example.com</string>
    <string>--</string>
    <string>/opt/homebrew/bin/msmtp</string>
    <string>--account=save-journal</string>
    <string>you@example.com</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>StartInterval</key><integer>300</integer>
  <key>StandardOutPath</key><string>/path/to/notifier/sync-run.log</string>
  <key>StandardErrorPath</key><string>/path/to/notifier/sync-run.log</string>
</dict></plist>
```

Limits: nobody is told while the computer is off, asleep or without a network. A
message that could not leave is tried again at every run. A block that starts and ends
between two runs is not told.

### Closing uncertain operations

1. Install the Bridge and MCP of the same release, restart Obsidian, then the
   backend.
2. In Obsidian, Atomic Write Bridge settings, enable **Require a fence token for
   every write** (refuses writes from older MCP clients) and keep it on for at
   least 10 minutes.
3. Dry run: `node scripts/close-pending-operations.mjs --launcher <launch.mjs>`;
   read the JSON report (`would_close`, refusals and reasons).
4. After owner approval: same command with `--apply`. Refusals are never
   retried automatically; `closure_effect_settling` and other retryable reasons
   can be rerun later.
5. A `date_preparation_unverified` note is released by the next text or
   frontmatter patch plan after one quiet minute, or with
   `obsidian_operation_close` and `datePreparationPaths`; offline fallback:
   `scripts/release-date-preparation-lock.mjs` with Obsidian and the backend
   stopped. See [Administrative closure](docs/administrative-closure.md).
6. `date_preparation_unverified` names its failed check in `preparationCheck`
   (closed list, no path or value), also logged as a warning. Notes locked
   before Bridge 0.9.2 when FDM wrote their real, earlier creation date stay
   locked until that next plan; to review them first, follow
   [Notes locked by a date preparation](docs/administrative-closure.md#notes-locked-by-a-date-preparation).

### Orphan operation journals

Every runtime profile (`sha256({mode, baseUrl, vault})`) has its own durable journal files in the state directory. `npm run maintenance:foreign-journals` lists those of other profiles without opening, changing or deleting anything and flags the ones with no non-terminal operation as move candidates; see [audit follow-ups](docs/audit-followups-20261027.md#2-orphan-durable-journals). Tests that start the real runtime import `scripts/test-support/isolated-state.mjs` so they leave none behind.

### Automated local verification

The local smoke script checks the runtime exactly as Codex uses it:

```bash
npm run smoke:runtime
```

It verifies:

- minimal path-free `/healthz` liveness
- tool discovery through MCP HTTP
- tool discovery through `stdio-proxy`

`npm run smoke:headless-status`, included in `npm run test:runtime`, verifies
authenticated runtime status, process freshness, and shared-cache readiness.

To verify code before a PR or merge:

```bash
npm run test:runtime
npm run verify:code
```

`npm run test:runtime` runs:

- `npm run build`
- headless readonly smoke
- hybrid without API smoke
- hybrid with mocked API smoke
- headless guarded smoke
- headless filesystem smoke
- HTTP health/status smoke

`npm run verify:code` runs:

- `npm audit`
- `npm run build`

For supply-chain checks, also run:

```bash
npm audit signatures
```

Current expected result for the locked dependency tree: 0 known npm
vulnerabilities, verified npm registry signatures, and a successful TypeScript
build. Direct loopback HTTP is supported with limits. Any LAN or remote profile
remains pilot-only behind a reviewed TLS reverse proxy, real JWT/OAuth identity,
explicit origins, process supervision and network controls. Direct public
exposure of the Node process is unsupported; binding `0.0.0.0` is not a
deployment boundary.

Then restart the backend if the build changed `dist`, and run:

```bash
npm run smoke:runtime
```

The smoke intentionally fails when the backend process is older than the current `dist` files.

## Minimal Codex Setup

Codex should point to:

```toml
[mcp_servers.optimike-obsidian-mcp-stdio]
command = "node"
args = ["/path/to/optimike-obsidian-mcp/dist/stdio-proxy.js"]

[mcp_servers.optimike-obsidian-mcp-stdio.env]
# Optional: absolute path to a machine-local external-roots JSON file
MCP_EXTERNAL_ROOTS_FILE = "/home/you/.config/optimike/external-roots.json"
```

Important environment variables:

- `MCP_HTTP_HOST`
- `MCP_HTTP_PORT`
- `MCP_PROXY_START_TIMEOUT_MS`
- `OBSIDIAN_VAULT`
- `SMART_ENV_DIR`
- `OBSIDIAN_BASE_URL`
- `OBSIDIAN_API_KEY`
- `MCP_EXTERNAL_ROOTS_FILE`
- `MCP_VAULT_INSTRUCTIONS`: this client's mode for the vault `AGENTS.md` files. `advise` (default) or `off` for an agent started at the vault root, which reads the root file itself; `enforce` for an agent that sees the vault only through MCP. The proxy sends it per request and never passes it to the backend it starts. See [vault agent instructions](docs/vault-instructions.md).

Recommended startup behavior:

```toml
OBSIDIAN_STARTUP_BLOCKING = "false"
```

That keeps Codex startup responsive while the backend health check completes in the background.

## External document roots runbook

External roots are an optional, default-deny, read-only boundary for files that
legitimately remain outside the vault. They are not an external index, a sync
engine, or a backup system.

1. Copy `docs/external-roots.example.json` to a machine-local path outside the
   repository.
2. Configure logical root IDs, capabilities, include/exclude policies, and
   limits. Never commit the real file.
3. Set its absolute path in `MCP_EXTERNAL_ROOTS_FILE` on the
   `dist/stdio-proxy.js` process.
4. Restart the MCP process. Configuration is not hot-reloaded.
5. Verify `external_runtime_status`, `external_roots_list`, a bounded listing,
   one UTF-8 read, and—only when needed—one explicit handoff.

For the complete schema, Windows and Unix examples, client compatibility,
security lifecycle, rollback, smoke-test levels, and troubleshooting, see
[External document roots — setup and operations](docs/external-roots-setup.md).

To disable the feature, remove `MCP_EXTERNAL_ROOTS_FILE`, restart, and confirm
that `external_runtime_status` reports `enabled: false`. This does not mutate
source documents.

## Troubleshooting

### Semantic search fails

Check:

- `SMART_ENV_DIR`
- readable local vault access via `OBSIDIAN_VAULT` (required in every mode, including `live`, to verify candidates against the direct read policy; fails with `semantic_vault_unavailable` when unavailable; `.canvas` files and linked-file snippets are omitted from semantic search even in `live` mode)
- query embedding provider availability
- runtime status via `obsidian_runtime_status`

### Tasks results look stale

Run:

- `obsidian_runtime_maintenance` with `refresh_tasks_cache`

### Notes can be read but live updates fail

Likely state:

- degraded read mode is active
- Obsidian REST is down or unreachable

Check:

- `OBSIDIAN_BASE_URL`
- Local REST API plugin
- `obsidian_runtime_status`

### An agent says Operon is not loaded

First inspect the stdio tool profile. An omitted profile defaults to `standard`,
which intentionally exposes no `operon_*` tools. That absence does not prove
that the Obsidian plugin is disabled. Use `--tool-profile tasks` or
`MCP_TOOL_PROFILE=tasks` for a task-focused client, reconnect the MCP client,
then call `operon_status` and `operon_get_configuration`. Starting Obsidian
after Codex is supported: tools selected by `tasks` remain visible and report a
structured unavailable/stale state until the live Bridge can be refreshed.

### One HTTP 503 closes unrelated stdio calls

This was a proxy defect fixed after 3.0.0. Verify the candidate with:

```bash
npm run test:stdio-proxy-reliability
```

The deterministic fixture requires the `503` calls to fail independently,
keeps admitted sibling reads alive, serializes session reconnection, drains the
retired generation, replays a proven read-only network loss once, and never
replays a mutation with an ambiguous network outcome.

The live gate is stricter. Build and start the dedicated backend first, then
run the client directly without rebuilding the active `dist`:

```bash
OBSIDIAN_STDIO_BACKPRESSURE_CANARY_PATH="path/to/disposable-or-non-sensitive-note.md" \
MCP_HTTP_PORT=39117 \
node scripts/smoke-stdio-backpressure-live.mjs
```

Point it at a dedicated temporary `readonly` backend with unique journals and
low admission limits. It must observe an exact admission rejection, zero
`Connection closed` siblings and a successful following read. A generic `503`
or rate-limit `429` fails the gate; the latter can persist for 15 minutes on a
shared development identity.
The canary requires that backend to exist and never auto-spawns a detached
replacement. Stop the tracked process, verify the port is free and delete its
private temporary state after the run.

### Memory usage climbs too high

Check:

- whether clients point to `dist/stdio-proxy.js` instead of `dist/index.js`
- hot cache limit via `OBSIDIAN_CONTENT_HOT_CACHE_LIMIT`
- whether another old MCP backend is still running

## Recommended Mental Model

Think of the server as:

- one MCP surface
- one reusable backend
- one shared persisted local state
- optional live semantic provider

That is the final intended shape of the product.

## More Documentation

- Documentation hub: [docs/README.md](docs/README.md)
- Product overview and install: [README.md](README.md)
- Security and deployment boundary: [SECURITY.md](SECURITY.md)
- Mode-by-mode capability matrix: [docs/runtime-capability-matrix.md](docs/runtime-capability-matrix.md)
- Dedicated headless server profile: [docs/headless-server-profile.md](docs/headless-server-profile.md)
- Release notes: [docs/releases/](docs/releases/)
- Agent routing guide: [docs/mcp-routing-guide.md](docs/mcp-routing-guide.md)
- External roots and handoff: [docs/external-roots-setup.md](docs/external-roots-setup.md)
- French operations guide: [OPERATIONS.fr.md](OPERATIONS.fr.md)


### Pin and batch update (Developer API V1)

- `operon_set_pinned`: `operonId`, `expectedRevision`, boolean `pinned`, `idempotencyKey`, `dryRun` (default `true`). The Bridge negotiates an exact first-use session with `tasks.read`, `tasks.pinned.preview` and `tasks.pinned.apply`; pins are never requested in the base session. `capability_pending_approval` means approve the Bridge pin capabilities in Operon settings, then retry the same request/key. Core reads and existing writes remain usable. Pins live in plugin data; native sealed postflight verifies the pinned package, and a live `tasks.get` read-back must confirm the requested `pinned` state. Read pins through `operon_query_saved_filter`.
- `operon_update_tasks`: `items` (2–64 unique exact ids), each with `operonId`, `expectedRevision` and `patch`. Managed patches follow `operon_update_task` rules; unmanaged properties, `dateScheduled`, relationships and recurrence fields are excluded. One `update-batch` plan uses existing `tasks.update.*` capabilities. Every revision is checked before preview and again before apply; one stale revision refuses the whole plan. A successful receipt includes `afterTasks` for every target. Native partial/uncertain outcomes require recovery of the same plan.

Use different idempotency keys for dry-run and apply; a dry-run key reused for apply returns `idempotency_key_reused`. Both tools are in the tasks and operational profiles, gated by write policy and vault instructions for all exact target ids. No Markdown fallback or new base grant is used.
