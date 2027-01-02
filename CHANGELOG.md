# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [4.2.0] - 2027-01-03

Update the MCP server and the three Bridges (Atomic Write Bridge 0.12.0, Bases Bridge 1.3.5, Operon Bridge 0.9.11). Undoing a deletion, a move into a missing folder, moving a note placed in a Canvas and ticking a task need the new Atomic Write Bridge; an older one says so instead of failing. See the [English](docs/releases/4.2.0.md) and [French](docs/releases/4.2.0.fr.md) release notes.

### Added

- **Install by pasting one sentence.** `npx -y optimike-obsidian-mcp@latest guide` prints a page written for AI agents; `setup` then installs the server and the Obsidian plugins of the same release, prepares Local REST API, connects Claude Code, Codex and Claude Desktop, and proves the result with a read and, when writing is allowed, a first verified note.
- `update` changes the server and the plugins together and comes back to the previous version on its own when the check fails. `rollback` does it on request. `uninstall` removes what `setup` added and restores the settings it changed.
- `setup` and `update` end by comparing notes on the disk with what Obsidian shows. Notes that have just arrived, and that Obsidian has not noticed yet, do not stop them; another vault does. When the installed version fails its own check, `update` says why.
- An AI session still open while the server is uninstalled, or after, is answered at once: the AI says that Optimike Obsidian MCP was uninstalled and asks for a restart of the application.
- `setup --dry-run` lists every change without making it. `--practice` creates a small practice vault.
- Writing stays off until the person allows it in Obsidian: `setup --writes on` only asks, and the Atomic Write Bridge shows a window, **Allow** or **Keep read-only**. It turns on note edits and creation. Moving keeps its own setting in Obsidian, off at first; when it was already on, the window says so. This installation does not delete the person's notes; undoing a creation moves the note the AI just created to the trash, if **Allow note deletion** is on. An update never asks again, and never opens more than before.
- `setup --denied-folders "<folder>"`, once per folder, closes folders to the AI at once; `OBSIDIAN_DENIED_FOLDERS` inherited from an application adds to them. A name that is not a folder of the vault stops the command and closes nothing. `setup --reopen-folders "<folder>"` asks in an Obsidian window, and the folder opens only after **Allow**. Updates keep folders closed, `guide` lists them, and `rollback` is refused (`ROLLBACK_WOULD_OPEN_FOLDERS`) when the previous version does not know this setting. When the list was not empty, changing it makes the AI sessions already open refuse every tool until their application is restarted; the last line of the command and the refusal both say so.
- A server set by hand under a documented name is not doubled: `setup` stops and says so, and `--replace` takes its place in Claude Code and Claude Desktop, with its closed folders kept closed. For Codex, the person removes the old block first. A server of another vault under the README's name stays; when one holds our own name, `setup` names the vault this application would stop reaching. Any other server set by hand for this vault is named, never removed. `uninstall` puts a replaced entry back.
- `--help` prints the commands and their options.
- Undo: an agent can revert one change it made through this server (a note edited, created, deleted, renamed or moved) and get the previous text back byte for byte, including in the notes whose links a rename had rewritten. `obsidian_undo_status` lists the recent changes, with the `.base` or `.canvas` file when its settings or content changed, and whether each can be undone; `obsidian_undo_plan` previews, `obsidian_undo_apply` executes. To put a change back, undo that undo; said twice, "undo that" asks instead of bringing the change back. It refuses when the note changed since, and never overwrites anything. Links that Obsidian repaired by itself in the properties of a moved note do not count as a change. Operon tasks, Base files, Canvas files, attachments and the direct tools are not covered; their writes are listed as impossible to undo. See [Undo](docs/undo.md).
- `obsidian_runtime_status` says when Obsidian runs a Bridge plugin older than the one delivered with the server (`bridgeUpdates`), and what to do: the update command, or installing the three plugins again.
- **Where the previous texts are.** Before each covered write, the server keeps the previous text in a file outside the vault, for 30 days and 200 MB at most. It is compressed, **not encrypted**, and includes notes deleted for good. `MCP_OBSIDIAN_UNDO_RETENTION_DAYS=0` keeps none, erases those already kept and removes the three tools; an empty value counts as absent. An uninstall leaves the file in place, and Time Machine copies it like the rest of the home folder. The server prints its path at startup and `obsidian_runtime_status` recalls the setting. See [Where the previous texts are kept](docs/undo.md#where-the-previous-texts-are-kept).
- If the file of previous texts is damaged, writes go on in a new one; the answer (`undoNotice`) says that earlier changes can no longer be undone.
- Atomic Write Bridge: `restore` on note creation, and the read-only route `notes/links/resolve`. Giving a deleted note back needs this version of the Bridge; without it, undoing a rename leaves some neighbours with the links as Obsidian repaired them.
- Move up to 25 notes behind one plan: `obsidian_note_move_plan` accepts `moves`. Every line is checked before anything is written, and every line at fault is listed. The batch goes note by note and stops at the first refusal; the same call finishes it, and `obsidian_undo_plan` takes it back. It also stops, with the file named, when a file that its plan did not announce now cites one of the notes.
- A note cited by up to 200 notes can be moved or renamed, and the move undone (the limit was 16). One more is refused before any change (`move_neighborhood_limit`). Needs the new Atomic Write Bridge: with an older one the limit stays 16, and the refusal says to update it.
- A large index no longer stops a move: the moved note, and each note that cites it, may hold up to 2000 links, unresolved links or backlinks (the limit was 200). Beyond, the move is refused before any change, and `blockingPath` names the note (`move_reference_limit`). A Canvas keeps its limit of 200 cards and links. Needs the new Atomic Write Bridge.
- The answers of moves and of undo stay short when many notes are concerned. `affectedPaths` gives the first 10 paths, and `affectedPathsTotal` how many there are, when one move concerns more than 17 files, or a batch or an undo more than 50. Beyond 50 steps, `steps` keeps the moves and the steps with something to say, next to `stepsTotal` and `stepsDone`. Shorter lists are unchanged, and the notes an undo could not give back exactly (`linksRepairedOnly`) are always all named.
- The plan of a move says when the move could not be undone (`undo_will_be_refused`): more than 200 notes will link to the note, with those whose link already asks for its new name. The move stays allowed.
- A move creates the missing folders of its destination and lists them in its plan (`foldersToCreate`). Requires the new Atomic Write Bridge.
- Tick and untick an ordinary Markdown task with `obsidian_text_patch_plan` (`complete_task`). With the Tasks plugin, the plugin itself computes the result: recurrence, done date, action on completion, custom statuses, emoji and Dataview formats, your settings. Without it, only the box changes. Needs the updated Atomic Write Bridge when Obsidian is open. Operon tasks stay with the Operon tools. A checkbox that Obsidian does not show (code, comment, formula, HTML, or a line indented too far to be a list item) is never ticked.
- One difference with a click: in a callout, in Live Preview, a click on a recurring task does not create the next occurrence. The server creates it, like Reading view and the command `Tasks: Toggle task done`.
- The default `standard` profile can now correct an existing Base: filters, sorts, columns and views (`bases_config_patch_*`). With undo, the profile now has 39 tools instead of 32. Writing needs the switch **Allow Base edits** of the Bases Bridge, off by default.
- `OBSIDIAN_DENIED_FOLDERS` closes vault folders to AI access, with or without Obsidian. Name the folders to close: the tools of this server do not show their notes to the AI and do not write in them. It can still check a title or a link that it guesses, or read these notes through another access to your disk. Example: `OBSIDIAN_DENIED_FOLDERS=Diary, Clients/Health`, or a JSON list when a name holds a comma. A request for a closed note, a write, a move or an earlier plan there is refused (`reasonCode: "denied_folder"`). A wrong or ambiguous value, or a misspelled setting name such as `OBSIDIAN_DENIED_FOLDER`, stops startup with `denied_folders_invalid`; a folder renamed while the server runs closes the whole vault until it is settled (`denied_folder_missing`). **Bases cannot be queried while a folder is closed** (`bases_query`, `bases_check`, `bases_rows_patch_*`): Obsidian computes them on every note, the closed ones included. Search, note reading and the text of a Base still answer, and `bases_query` still answers without Obsidian. Other tools whose answer Obsidian or Operon computes over the whole vault are turned off too, and say what to use instead (`denied_folders_tool_off`). Text that holds `<%`, a Templater command, is not written, and no new file is made from a note, task or template that holds one (`denied_folders_template_code`). The server states the number of closed folders at startup and in `obsidian_runtime_status`, never their names. A stdio proxy compares its setting with the shared server: it keeps external roots away from the vault when only the server closes folders, and refuses to work when its own setting is not applied (`denied_folders_mismatch`). An older version of the server ignores the setting: check that `obsidian_runtime_status` returns `deniedFolders`. Without the setting, nothing changes, and `tools/list` is identical. See [Closing folders to AI access](docs/denied-folders.md).
- With `OBSIDIAN_DENIED_FOLDERS`, undo and batches of moves follow it too: what undo kept about a closed folder is erased at startup, a plan that touches it can no longer be read or continued, and a file in the way of a move is not named when it is closed. A damaged undo file is erased at startup instead of after the retention time. This is a deletion, not a secure erase. See [With a folder closed to the AI](docs/undo.md#with-a-folder-closed-to-the-ai).
- `obsidian_global_search` reads the notes straight from the vault folder when the server runs on the same machine as Obsidian, `OBSIDIAN_VAULT` points to the open vault, and the Atomic Write Bridge is enabled. It then checks every Markdown note in scope; it used to stop at 1,000 candidates.
- A search that takes more than 20 seconds, or whose requested page would take too much memory, stops and says that its results are partial.
- Every search reads the notes again, without an index, so a note changed a moment ago is found with its current text.
- Without the bridge, or when the folder cannot be proven to be the open vault (its path goes through a symbolic link, for example), the search still goes through Obsidian. It keeps the limit of 1,000 candidates and reports it.
- A regex that never ends no longer blocks the server: the search stops at its time limit, and other requests are answered meanwhile. The folder is read for two searches at a time, and the others wait for their turn.
- Without Obsidian (laboratory, Linux, off by default), `text-patch` and `frontmatter-patch` can be named in `OBSIDIAN_HEADLESS_MARKDOWN_APPLY_FAMILIES`: an agent can then apply a targeted change of a note's body or properties instead of sending the whole note back. Each family is named on its own and publishes its own apply and recover tools; a change of both the body and the properties needs both. A patch is published as a complete replacement is, by the same code, with the same settings, checks, save journal and recovery. See [Changing part of a note without Obsidian](docs/headless-server-profile.md#changing-part-of-a-note-without-obsidian-laboratory-linux).
- `OBSIDIAN_READ_ONLY_FILES` (empty by default) lists file names that no agent may write without Obsidian, in any folder: `AGENTS.md, CLAUDE.md`, for example. Changing, creating, moving, renaming and deleting such a file is refused with `read_only_file`, at the plan or dry run and at the application; reading stays allowed. The names of `MCP_VAULT_INSTRUCTIONS_FILES` are protected with them. The runtime status says whether the protection is active and which names no known note has, a mode that does not apply it says so at startup, and an unreadable value stops the server at startup. See [Files the owner keeps read-only](docs/headless-server-profile.md#files-the-owner-keeps-read-only).

### Changed

- **If “Allow Base edits” is already on in your vault, every client in the `standard` profile can now change Base settings.** To prevent it, turn the switch off, or list the tools you want in `MCP_TOOL_ALLOWLIST` without `bases_config_patch_*`.
- A Base written by hand keeps its layout: only the lines of the changed settings differ. Changing a list can lose the comments inside it; `commentsDropped` counts them. When the file has to be written again, `formattingPreserved` is `false`.
- Refusals of Base edits say what is wrong.
- **A `conflict` says what to do next.** When a file changed since the preview, or someone is writing in it, the answer now carries `refusal` with the reason `content_changed_since_plan`: nothing was written, read again, then make a new preview with a new `idempotencyKey`. This covers notes, properties, Bases, Canvas files, moves and the trash. A conflict with another cause keeps its own explanation.
- When a write is refused because a switch is off in Obsidian, the refusal says which switch, in English and in French, and where it is. This covers editing, creating, moving and deleting a note, editing and creating a Canvas, editing and creating a Base, and undoing. It also says that nothing changed. When the server itself is read-only, the refusal names `MCP_WRITE_MODE`. The person decides: the text never asks the AI to change a setting.
- A switch turned off between the plan and the apply no longer consumes the plan. Turn it on and the same plan can be applied. New reason codes: `note_writes_disabled`, `canvas_writes_disabled`.
- An edit after which Obsidian could no longer read the Base is refused. Filters are not checked otherwise.
- A refused text patch no longer names a tool that your tool profile does not expose.
- Without Obsidian (`declared` Base tier, opt-in), `file.name` of a note no longer carries `.md`, in saved filters and columns, as in Obsidian. A saved filter such as `file.name == "Dune"` found nothing there, and `file.name == "Dune.md"` found a note that Obsidian does not show.
- With Obsidian open, no tool of the `standard` profile, nor of a server installed with `setup`, edits, creates, moves or undoes anything in a note or a Base while the setting for that action is off in Obsidian. Without Obsidian (`headless-guarded` and `headless-filesystem`), `obsidian_search_replace` still writes directly, without a plan, and that write cannot be undone; `MCP_WRITE_MODE=readonly` refuses it.
- Full disk: every governed write (notes, Base files, Canvas files) is now refused with `disk_full` and a message that names the disk, instead of `INTERNAL_ERROR` with "may have been written". A server that cannot start for this reason says so too. When the disk fills up after the write, `disk_full_after_write` says to read the status once there is room.
- A governed note write is refused with `undo_capture_failed`, before any effect, when another program holds the file of previous texts. Set `MCP_OBSIDIAN_UNDO_RETENTION_DAYS=0` to write without undo, as before.
- With Obsidian open, `^` and `$` now match at the start and end of each line, as they already did with the shared cache and without Obsidian. They used to match only the start and end of the whole note, so the same regex can now return more notes. To match only the start or the end of the note, write `(?<![\s\S])` or `(?![\s\S])`.
- A configuration that already named `text-patch` or `frontmatter-patch` in `OBSIDIAN_HEADLESS_MARKDOWN_APPLY_FAMILIES` published nothing for them. It now publishes them, and the server refuses to start without `OBSIDIAN_HEADLESS_CREATE_SAVE_JOURNAL_DIR`. Remove the names to keep patches at the plan.
- Without Obsidian, the dates in a text or frontmatter patch plan are now a preview, as in a replacement plan (`dateRewrite.datesSetAt: "apply"`): the application sets them. A patch plan sealed by 4.1.0 or earlier is refused without any effect: plan it again.
- Input schemas in `tools/list` no longer repeat `$schema`: MCP defines JSON Schema 2020-12 as the default. This saves about 2 KB in the `standard` profile.
- The `optimike-obsidian-mcp` command accepts `guide`, `setup`, `update`, `rollback` and `uninstall`. Without one of these words it starts the server, as before.
- The stdio proxy reads `MCP_BACKEND_ENTRY`, set by the installer, so that an AI session opened before an update starts the current server. Without it, nothing changes.
- The startup lock of the shared server names its process. An application closed while it starts the server no longer makes the next one wait.
- `install-bridge-bundle.mjs` also accepts `--confirm-obsidian-closed-or-reloaded`.

### Fixed

- **With a date plugin, a move could stay unverified and the next one be refused.** The plugin dates the moved note just after the move: `graph_postflight` then stayed `indeterminate` although every link was right. And while it was still writing, another plan or the undo was refused with `move_metadata_unavailable`. The links are now checked whatever was written in the note since, and a plan waits up to ten seconds for the vault to be calm. Needs the new Atomic Write Bridge.
- **An undo stopped halfway looked finished to a new conversation.** The refusal `undo_already_undone` now says that it is not finished and gives its `planRef`, with which any conversation can finish it; `obsidian_undo_status` marks it `unfinished`.
- **Obsidian closed in the middle of a move.** Some of the notes that cite it kept the old link, and undo refused (`undo_origin_uncertain`) although their texts were kept. When the note is at its new path, even written in since, the undo now takes the move back and gives every text back, also to a note that this stop left empty: the preview (`empty_notes_get_text_back`) and the answer (`emptyNotesFilled`) name it, since the person may have emptied it. The same holds when Obsidian closes during the rename of an undo or of a redo: the same call gives every text back. An interrupted batch is finished by the same call: it only repairs a link that leads nowhere and can mean no other note, and `linksNotRepaired` names the notes where the name is shared; undoing the batch gives them their exact text back. When someone changed, renamed or deleted a note between the stop and the next call, the undo goes on and names it in `changedSince`, instead of staying `uncertain`. After a stop, each note is read again at the end: one without its kept text is always named, and one with a link that leads elsewhere than in the kept text is in `linksNotRepaired`, never announced as repaired. An undo no longer turns a short link of a note that the stop had left unrepaired, and where someone wrote since, into a link to another note of the same name; and a link to that other note, chosen after the stop, is no longer replaced. When the moved note was rewritten after the stop, the answer says how to go on. A note that stays empty although its earlier text is kept is named in `notesLeftEmpty`, with where to look for that text. Bringing back a move that had changed a short link to another note of the same name no longer stops on that note (`undo_note_changed`). An undo that was itself undone can no longer be called again and move the notes a second time (`undo_already_undone`).
- **A move could rewrite a note that its preview did not name.** When a note takes or leaves a name that another note also has, Obsidian may rewrite the notes that cite the other one by a short link. The preview now lists them, all of them even when the list of affected notes is cut (`sameNamePaths`), undo gives their text back (comments of the properties included; a Canvas keeps the longer link), a move that would rewrite a note of a closed folder is refused, and nothing moves while someone is typing in one of them. They count in the limit of 200 notes. Needs the new Atomic Write Bridge; 4.1.1 has the defect.
- **Notes with a link to a name that no note has yet.** A move that gives this name leaves them alone and is never refused because of them. Undoing it makes Obsidian rewrite them, so undo gives their text back (a Canvas is listed in `linksRepairedOnly` instead). A batch that gives one such name to two notes names them in its preview, and is refused before anything moves when one of them is in a closed folder, when there are more than 200, or when one is a damaged or very large Canvas, or a note of more than 2000 links: that file is then named. Undoing a batch makes the same check first. Needs the new Atomic Write Bridge; with an older one, undo still lists them in its preview but does not give their text back.
- **Typing in a file while your AI writes it no longer loses text.** Obsidian saves an open file two seconds after the first change, over whatever it holds by then. When a write fell on that save, either the write, although announced as done, or the text just typed could be lost. In an open Canvas or Base changed less than two seconds before, the change was lost in most cases; moving a note to the trash could leave out its last words. 4.1.1 is affected too. The Bridges now let Obsidian save first, compare the file again in the same step as the write, and refuse without any effect (`conflict`) when it changed: read it again, then plan again. This also refuses a write in a note typed in less than two seconds before, which Obsidian used to merge. Requires the three new Bridges.
- **`bases_query` returns a grouped view in groups.** The rows come in the order of the screen, each with its `group` (`null` for a note without a value), and `groups` lists the groups in order with their number of rows. A page that starts inside a group says how many of its rows came before. A title longer than 200 characters, or a list of more than 20 items, is cut and ends with its full length. With more than 50 groups, only those of the page are described, with their position. A `sort` in the request still orders the rows, and `warnings` says that they then leave the groups. A view without groups answers as before. Requires the new Bases Bridge; with an older one, or without Obsidian, `warnings` says that the rows are not grouped. It says so too for a view of more than 2,000 groups, and for a group or a hidden sort that reads `file.backlinks` on more than 1,000 files (100 for a formula that reads the backlinks of another file), which would stop Obsidian for too long. A page, a group or a sort on backlinks reads the links of the vault once, instead of once per row. Choosing the rows of a view holds Obsidian for about half as long: the full check of its engine ran on each row, and now runs on one. Computing the formulas of a page keeps its check on each row; when one reads backlinks, it goes 20 rows at a time instead of 100, and Obsidian answers in between.
- **`bases_query` follows a view sorted by a property it does not show.** The rows were in another order, and with a view limit they could be other notes than on screen. Requires the new Bases Bridge; with an older one, or without Obsidian, `warnings` says that the sort is not applied. A sort on a shown column that no note fills, or whose name is written in another case than the property, is skipped as on screen: the rows then come by name, not by path. 4.1.1 has this last defect.
- **`bases_query` says when the view also shows files that are not notes.** Canvas, images and other files were missing without a word. `warnings` gives their number, and they take their places in the view limit, as on screen, so that the notes returned are those the screen shows. Without Obsidian, with the exact selection, their number is given too, except in a view with a limit. Requires the new Bases Bridge.
- **`bases_query` returns the columns the view shows.** Without a `properties` section in the Base, which is common, `props` came back empty while Obsidian showed the values. The columns of the requested view, or of the first one, are now added under the names written in the Base. What was already returned does not change, and nothing is repeated under another name. Formulas keep their rules. `file.tags`, `file.links`, `file.backlinks`, `file.embeds` and the other file columns are returned as Obsidian writes them, lists as arrays (`["[[Note|Note]]"]`) of at most 20 items; beyond, `truncated` on the row gives the full length. Requires the new Bases Bridge; with an older one, `warnings` names the columns left out. Without Obsidian, the same columns are returned for the headers the server can read exactly; `warnings` names what is missing, such as file sizes and dates.
- With an older Bases Bridge, or without Obsidian, `bases_query` still returns a grouped view as one list, and does not apply a view's sort on a property that no column shows. It now says so, names the property of the groups when the rows carry it, and says when the view limit may then keep other rows than Obsidian.
- `bases_query` says when a `sort` in the request changes nothing: on `file.tags`, `file.links`, `file.backlinks` or any file column other than name, path, folder, extension, size and dates, and on a name no row has a value for. The rows came back in the order of the view without a word. Requires the new Bases Bridge.
- The `filter` and `sort` of a `bases_query` request, and the columns under `properties`, now read a property whose name differs only by case, as Obsidian shows it. With `prio` in most notes and `Prio` in one, the rows came in a wrong order. Requires the new Bases Bridge, or no Obsidian.
- When notes are read from the disk, the stored index is now compared with the folder at startup. A note added while no server was running is found at once; it could take up to ten minutes.
- A note placed in a Canvas can be moved. It was refused with "not an accepted vault Markdown path". The move now returns once the cards on disk name the new path. Requires the new Atomic Write Bridge; with an older one, the refusal says so.
- A move is refused, with the file named, while Obsidian has unsaved changes in a file that cites the note, or while a Canvas that shows it is on screen in the active Obsidian window. Obsidian lost a card just added to an open Canvas, or left a broken link in a note being typed in.
- **Editing a note no longer rewrites its properties.** Since 3.15.0, any governed edit of a note, even of its body only, first rewrote all its frontmatter in Obsidian's format: comments and blank lines were removed, quotes and lists of other properties were reformatted, and a number such as `007` became `7`. The plan reported this only as two hashes. Now a body edit leaves the frontmatter untouched, and a property edit, a combined patch or a Base row changes only the lines of the requested properties, with their end-of-line comment kept. Comments already removed by an earlier version are not restored: look for them in Obsidian's File recovery or in your backups.
- **When something else must change, the plan says so first.** `frontmatterChanges` names, with their text, the comments that will be removed and the properties that will be reformatted. This still happens when an active date plugin saves its date, because Obsidian then rewrites the whole frontmatter. The plan also names properties that change place and, in a note with Windows line endings, the lines that become LF; such a note is now verified instead of ending as `outcome_unknown`.
- A complete replacement accepts any valid frontmatter and writes it as sent. Invalid YAML and duplicate keys are still refused.
- Properties next to anchors, quoted keys, multi-line text or comments can now be edited instead of being refused.
- With Frontmatter Date Manager, a note without a creation date is no longer dated when this would remove comments from its properties or change the text of a value, such as `007`: the plan is refused with `date_preparation_would_remove_comments` or `date_preparation_would_change_values` and nothing changes. Add the creation date yourself in Obsidian, in source mode, then plan again. Quotes, spacing and list style do not block it.
- A frontmatter that holds only comments can be edited. A text such as `Urgent !vite` no longer blocks property edits. Changing `état` when the note stores the same name in another Unicode form is refused instead of adding a second, identical-looking property.
- Completion add-on for Frontmatter Date Manager: a property edit no longer stays pending for five minutes with the plugin's default settings. Receipts say when the installed add-on is outdated (`postflight.completionAddOn`). Close Obsidian and run the same `install` command again: it replaces the add-on without a rollback, after a backup, and puts the previous file back if it fails. It also removes the temporary copy an interrupted installation may have left, and a rollback no longer refuses settings changed since the installation.
- Frontmatter Date Manager 1.7.0: edits are dated and checked as with 1.6.0. The completion add-on stays limited to one build of 1.6.0; the installer and the documentation now say that it is optional and that, without it, the confirmation only comes later (about 40 seconds with default settings).
- Frontmatter Date Manager 1.7.0 with Obsidian Sync: editing a note without a creation date that Sync brought less than a minute ago no longer fails after 55 seconds with the note locked. The plan is refused within seconds, before anything is written, with `date_preparation_sync_arriving`, `retryable: true` and the time to retry (`retryAt`). Requires the new Atomic Write Bridge.
- A failed date preparation no longer leaves a note locked without a way out. If nothing changed, there is no lock. Otherwise the next text or property plan releases it after one quiet minute. Until now this needed `obsidian_operation_close`, which the default `standard` profile does not offer. That plan says so in its receipt (`datePreparation`), so the agent can tell the person.
- With an active date plugin, creating a note without properties is refused with `create_dates_require_frontmatter` instead of `INTERNAL_ERROR`. The message says that the note was not created and what to add.
- On Windows, a backend started by the documented scheduled task ran at a low priority for the processor, the disk and the memory, and could stop answering for long moments on a busy computer. The documented task now has `-Priority 4`, and `scripts/supervise-backend.ps1` raises itself and its backend to the normal processor priority. For an existing task, see [Backend supervision](docs/backend-supervision.md).
- When another server on the same vault held an operation journal, the periodic lease renewal stopped every request for up to 5 seconds at a time. It now tries again without waiting. Requested writes still wait as before.
- A complete replacement that holds half of a surrogate pair (half an emoji) is refused with `note_content_not_well_formed`, as a patch and a creation are. It wrote `U+FFFD` instead.
- A text patch could break a character next to the change when a value it was given held half of a surrogate pair (half of an emoji, for example): the other half was written as `U+FFFD`. A text or frontmatter patch with such a value is now refused at the plan (`text_patch_value_not_well_formed`, `frontmatter_value_not_well_formed`).
- Without Obsidian, a replacement whose date could not be set at the application (a note with a property outside the editable subset, saved just before the plan) answered `outcome_unknown` at every attempt although nothing was written. It is now refused once, with `headless_markdown_seal_dates` and `mutationMayHaveApplied: false`.
- Without Obsidian, a change to a note whose managed date sits under a quoted property name is now refused at the plan (`headless_date_key_unsupported`), with the way out, instead of being planned and then refused at every application.
- Without Obsidian and with `MCP_APPLY_CONFIRMATION=elicit`, a text patch apply no longer answers that the note changed when only the Sync evidence is running or stale, and no longer asks to confirm a patch that cannot be applied.
- Without Obsidian, a change of a note that has no creation date no longer adds one. The server used the file's birth time, which on a Sync copy is the time Sync downloaded it, and that wrong date then reached every device. The field now stays absent or empty, the modification date is set as before, and a new note still gets its creation date. A plan sealed by 4.1.0 or earlier that adds one is refused without any effect: plan the change again with a new key.
- In a note whose every line ends with CRLF, a text patch that searched for several lines sent with plain line feeds, as agents do, was refused with `literal_not_found`, and added text left plain line feeds in the note. The text of every operation is now read in the note's own line endings, with or without Obsidian.
- Without Obsidian, setting one property or tag with a direct tool read an unquoted local date as UTC and wrote it back with a `Z`, the creation date included. Every date now stays as the note writes it, quoted or not.
- Without Obsidian, the status of a replacement planned by 4.1.0 or earlier that adds a creation date now says `applyAllowed: false` with its reason, as its application does.
- When the server and the Sync heartbeat started together for the first time, one could take the lock folder that the other was creating for a broken link: with `--server-copy`, the pass was refused with `sync_state_unknown`, until the next one. The path is now read again, and a link that leads nowhere is still refused. The ordinary guard also waits up to 2 seconds for an `ob` state that is busy. The heartbeat's log now gives the code of the error behind `sync_state_unknown` and `vault_unreadable`, without any path.
- On macOS and Linux, the HTTP server stops when it is asked to, even with an application or a stdio relay connected. It released its port but never exited, so `docker stop` and `launchctl` had to kill it. Running requests now have up to 7 seconds to finish, and the process exits within 9 seconds.
- The server started by an AI application stops with it. When the application closed or crashed, the process could stay, idle, with about 130 MB of memory. It now answers the requests it has already received, for up to 7 seconds, then exits. The shared server behind a stdio relay stays.
- After a request refused before it ran (body over the limit, or a full admission queue), the next call no longer fails: the server reads the refused body to its end instead of leaving the connection blocked.
- When the server stops during a call, the AI application learns it as soon as the reply stream is cut, not after 60 seconds. A write keeps an unknown outcome and is never sent again; a proven read is sent again once.
- A write that got no answer is reported with an unknown outcome (`backend_outcome_unknown`), never as rejected.
- A direct write that ran, then got a server error back, is no longer reported as rejected, which invited the AI to send it again. Only a real refusal is reported as one.
- A call cancelled by the AI application gives its slot back. With a 2025-11-25 client, one write longer than 60 seconds was enough to have every later write of that client refused with “retry later”.
- When the reply stream of one call is cut, the other calls in progress finish on the connection they use. A slow write could be cut after 30 seconds and reported as unknown.

### Security

- An installed server offers the standard tools only, on every address: the older tools that write without a setting in Obsidian are out of its reach. The list follows the installed version. Another tool profile needs the manual installation.
- Only this server's own entry changes in the Claude and Codex settings. Every other byte is kept, and a backup is made before each edit.
- A page or a note that convinces an AI to run `--writes on` can no longer turn writing on through this command. An AI with its own terminal can still change files without this server: see `SECURITY.md`.
- A request to write that is damaged, older than 30 minutes, or copied from another vault or computer is dropped.
- A new version is accepted only when Obsidian runs its plugins too; otherwise the previous version comes back, with the name of the plugin that failed.
- The Local REST API key stays in the plugin's own settings file: it is never printed, copied to a backup or written in an AI configuration.
- Sign-in settings meant for another server and inherited from the AI application (`MCP_AUTH_MODE`, `MCP_AUTH_SECRET_KEY`, `MCP_AUTH_JWT_AUDIENCE`, `OAUTH_ALLOWED_SUBJECTS`, and `NODE_ENV`) no longer stop the installed server. It answers on `127.0.0.1` only.
- Downloads are checked: the npm fingerprint for the server and the plugins, SHA-256 for Local REST API 5.6.0.

### Documentation

- `OBSIDIAN_VAULT_EXCLUDE_PATTERNS` is now described for what it does: it keeps noise out of the scans; with Obsidian open, an excluded note is still found, read and written.

## [4.1.1] - 2026-12-31

Update the MCP server. The Bridges are unchanged: Atomic Write Bridge 0.11.2, Bases Bridge 1.3.4 and Operon Bridge 0.9.10. See the [English](docs/releases/4.1.1.md) and [French](docs/releases/4.1.1.fr.md) release notes.

### Fixed

- Without an active date plugin, existing notes that have no creation date can be edited again: text patches, full replacements, property changes and Base rows. From 3.14.0 to 4.1.0, they were refused with `atomic_write_creation_property_missing` unless the note had the protected creation property (`création` by default), while the status said `ready`. No date is required or added, and the refused edits wrote nothing.
- Date-plugin settings that cannot be verified after a write, such as a forced time zone in Frontmatter Date Manager, are refused with `unsupported_date_property_configuration` before the note changes. `obsidian_runtime_status` reports note creation and note, property and Base-row edits as `blocked`, with `review_date_plugin_settings`. A text patch could date the note, then leave it locked for review.
- An edit refused because a date plugin was turned on between plan and apply ends as `rejected`. It ended as `outcome_unknown`, although nothing was sent.

### Known limits

- Editing the text or a property of a note still rewrites its whole frontmatter in Obsidian's format: comments are removed, and the quotes and lists of other properties can change. 4.1.0 refused this edit on a note without a creation date; 4.1.1 makes it. The plan reports it as `frontmatterFormat.normalization.applied: true`. A fix is planned for the next version.
- With Update Time or Update time on edit active, a note without the creation date of that plugin is still refused, and so is a note without `création` when Frontmatter Date Manager is active with its creation date turned off. The status says `ready` in both cases.
- `obsidian_frontmatter_patch_plan` and Base-row edits cannot add the first property to a note that has none (`frontmatter_missing`).

## [4.1.0] - 2026-12-31

Update the MCP server. The Bridges are unchanged: Atomic Write Bridge 0.11.2, Bases Bridge 1.3.4 and Operon Bridge 0.9.10. See the [English](docs/releases/4.1.0.md) and [French](docs/releases/4.1.0.fr.md) release notes.

### Added

- `OAUTH_ALLOWED_SUBJECTS` (optional) limits `MCP_AUTH_MODE=oauth` to the accounts you list. Only access tokens whose `sub` is exactly in the list pass; any other account gets `403` on `/mcp`, `/mcp/*`, `/statusz` and `/external-handoff`. Without the variable, nothing changes. A list without an account, or a list in another HTTP mode, stops startup with `oauth_allowed_subjects_invalid`. At each HTTP start in this mode, the log says whether the list is active: `operation: oauthAccountAllowlist`, `enabled: true` or `false`.
- The Sync heartbeat has a `--server-copy` option, for a vault copy that only the server changes and that syncs both ways. Before each pass it waits for the server's current write, compares the whole copy with the state of obsidian-headless 0.0.14, and refuses to start Sync when one synced file is missing or has the type of the other (file or folder), when more than 5 files changed (`--max-changes`) or more than 50 are new (`--max-new-files`), when a file would replace a version it never received, when two names read as one, when the copy holds a link, or when the conflict strategy is not `conflict`. During the pass it stops `ob` when it detects a remote deletion; a deletion or upload may already have gone through. It also stops `ob` on these signs of a conflict that may not keep both versions (`Merge failed`, `Rejected server change`, or the upload of a file that also changed elsewhere since the pass began), and then refuses every `--server-copy` pass until the copy is repaired. `--fresh-copy` runs that repair, and refuses unless the vault and the `ob` state are really empty. It counts a pass as successful only after `Fully synced`. After a pass that was cut, it puts `ob` back to where the last complete pass had read the server's announcements, because `ob` can forget a newer version of a note at that point. It refuses to start when it cannot take the exclusive lock of the state of `ob`, or when no complete pass with this option is known for that state: a copy that already synced without it must be repaired once. `--accept-changes` accepts one exact total of changed and new files for one run. Nothing changes without the option. See [Operations](OPERATIONS.md#copy-changed-only-by-the-server).
- `scripts/notify-save-journal-alerts.mjs --sync-receipt <file>` also tells the owner that the Sync of a server copy was refused for safety, keeps failing, or gives no recent sign, then that it works again. It reads the receipt of `scripts/obsidian-sync-heartbeat.mjs`, with or without `--journal`. Without the option, nothing changes. See [Operations](OPERATIONS.md#being-told-that-sync-is-blocked-or-stopped).

### Fixed

- In OAuth mode without `OAUTH_RESOURCE_URL`, a refusal without an error code now sends `WWW-Authenticate: Bearer realm="mcp"`. It sent `Bearer` alone, but RFC 6750 requires at least one parameter.

### Security

- `js-yaml` 4.3.3 and `ws` 8.23.4 replace versions named in security advisories published on 30 December 2026. (PR #486)

## [4.0.3] - 2026-12-30

Update the MCP server. The Bridges are unchanged: Atomic Write Bridge 0.11.2, Bases Bridge 1.3.4 and Operon Bridge 0.9.10. See the [English](docs/releases/4.0.3.md) and [French](docs/releases/4.0.3.fr.md) release notes.

### Fixed

- `operon_query_tasks` and `operon_list_tasks` find tasks by the visible label of a status (`Planned`) as well as its full value (`Project.Planned`), with and without Obsidian. A label used in several pipelines matches all of them, and composed and decomposed accents are equal. A full value selects its own status only. The label used to return `total: 0` without a warning.
- With Obsidian, an unknown value in `statuses`, `statusIds`, `pipelines` or `pipelineIds` is refused with `reasonCode: operon_unknown_workflow_value`. `unknownFilters` names the refused values and the known ones. A known status without a task still returns 0, and a status that a task carries but the configuration does not have is found by its full value, which the known values include. Without Obsidian, or from the stale snapshot, the configuration may be late: the query answers, and `limitations` names the unknown values and lists the known ones.
- Without Obsidian and without readable Operon pipelines, a `statuses` filter now answers from the stored values, with a warning. It was refused. `statusIds`, `pipelines` and `pipelineIds` are still refused in that case.

### Changed

- The descriptions of both tools say that they count and list tasks by status, date or priority, and that a text search in notes does not count tasks correctly.

## [4.0.2] - 2026-12-30

Update the MCP server, then reinstall the Bridge bundle. This release includes Atomic Write Bridge 0.11.2, Bases Bridge 1.3.4 and Operon Bridge 0.9.10. See the [English](docs/releases/4.0.2.md) and [French](docs/releases/4.0.2.fr.md) release notes.

### Changed

- The settings of the three Bridges are in English, and in French when Obsidian runs in French. They were only in French. Saved settings and defaults are unchanged.
- The Operon Bridge is now named "Optimike Operon Bridge" in Obsidian. Its plugin id is unchanged.
- Two new guides: [Getting started](docs/getting-started.md) and [Use your vault from ChatGPT and Claude](docs/connect-from-anywhere.md), each with a French version.

### Fixed

- When Obsidian cannot be reached, refuses the API key or lacks the required Bridge, a refused call now says what to check. `error.details.reasonCode` is `local_rest_unreachable`, `local_rest_unauthorized` or `bridge_unavailable`. Error codes are unchanged, and a call that may have written still says so.
- A refused API key or a missing Bridge now answers `nextAction: ask_person`. Some calls used to answer `retry`, `reread_state` or `stop`.
- The descriptions of the Bases tools and of their parameters are all in English.
- `bases_upsert_rows` no longer reports `mtime_conflict` and no change when an earlier attempt of the same call may have written the note. The row answers `request_failed_outcome_unknown`.

## [4.0.1] - 2026-12-30

Update the MCP server, then reinstall the Bridge bundle. This release includes Atomic Write Bridge 0.11.1. Bases Bridge 1.3.3 and Operon Bridge 0.9.9 are unchanged. See the [English](docs/releases/4.0.1.md) and [French](docs/releases/4.0.1.fr.md) release notes.

### Fixed

- A note, Base or Canvas creation whose folder was later moved or deleted is now observed as absent. Atomic Write Bridge answered HTTP 500 (404 for a Base or a Canvas), so the server read the same operation again every 30 seconds and logged an error each time. Creating a file in a missing folder is still refused. (#476)
- The server spaces out its own reads of an uncertain operation that teach nothing: after 20 reads of an unchanged journal row, it waits longer each time, up to about two hours, or ten minutes for a write that is still settling. This also applies with an older Bridge. (#476)
- Unsettled operations of another vault no longer take the place of a recent write in the server's own checks. With five or more of them, a recent write could be read again after its completion proof had expired. (PR #477)
- `obsidian_operation_close` records what it read of a created note, Base or Canvas only when the answer comes from the vault, path and kind of the operation. (PR #477)

## [4.0.0] - 2026-12-30

Update the MCP server and reinstall the Bridge bundle. This release includes Atomic Write Bridge 0.11.0, Bases Bridge 1.3.3 and Operon Bridge 0.9.9 (unchanged). Until Bases Bridge 1.3.3 is installed, a view with a saved sort and a limit can return the wrong rows without an error. Compared with 3.23.5. See the [English](docs/releases/4.0.0.md) and [French](docs/releases/4.0.0.fr.md) release notes.

### Breaking changes

- `obsidian_note_create_*` receipts give `postflight` as an object, `{ status, reason?, checkAfter? }`, like the other governed writes. In 3.23.5 it was a string. Read `postflight.status`, which keeps the values `pending`, `verified` and `unverified`. (PR #426)
- The `operational` profile no longer lists `external_move_apply` and `external_move_rollback`. Both tools always refused. The `full` profile still lists them, and `external_move_plan` and `external_move_status` stay in `operational`. (PR #407)
- Without Obsidian, `bases_get_schema` always refuses with `base_schema_requires_obsidian` (`retryable: false`). It returned a schema parsed from the `.base` YAML, which differed from the Bases Bridge answer. Open Obsidian Desktop to read a schema.
- Without Obsidian, `bases_query` returns a page the disk selector can prove, or refuses with `base_query_requires_obsidian`. The shared cache no longer serves Base rows. (PR #341)
- The Docker image runs as the fixed UID and GID `10001:10001`. Version 3.23.5 used an ID chosen by Alpine. Volumes and bind mounts written by an older image need a change of owner. See the [Docker upgrade steps](docs/headless-multiclient-pilot.md#upgrading-volumes-from-an-older-image). (PR #433)

### Added

#### Every mode

- A tool call refused with `isError: true` carries `nextAction` (`retry`, `fix_request`, `reread_state`, `ask_person` or `stop`), `retryable` and `mutationMayHaveApplied`. When a write may have applied, `nextAction` is never `retry`. A generic message ends with "Follow nextAction." instead of "Retry later." when a retry is not the next step. Receipts keep their own fields, including Operon receipts with `ok: false`. See [after a refusal](docs/mcp-routing-guide.md#after-a-refusal). (#155)

#### With Obsidian open

- `operon_status`, `operon_get_configuration`, `operon_get_task`, `operon_validate` and `operon_update_task` accept `responseMode: "compact"`. It drops repeated task copies, available capabilities and fixed notices, and gives an update as its changed fields. Refusals, warnings, consent, uncertain outcomes and freshness stay complete. Without it, answers are unchanged. See [compact responses](docs/operon-mcp-contract.md#compact-responses).
- `obsidian_global_search` in live and shared-cache modes reports its `source` and flags incomplete results in `coverage`. Each request has a 40-second budget. Live search scans up to 1,000 candidates and shared-cache search keeps up to 1,000 matching notes. Abandoned searches stop waiting for outstanding reads. External-move inventory refuses partial search results. A quarter of the budget is kept for the shared cache when live search has examined nothing. A search that examined no note fails with `TIMEOUT` (`global_search_timeout`) or `SERVICE_UNAVAILABLE` (`global_search_unreadable`) instead of returning an empty result. Without Obsidian, this includes a cache whose notes all belong to another inventory generation. (PRs #387 and #440)
- `smart_semantic_search` publishes a JSON Schema 2020-12 compatible `outputSchema` and `structuredContent`. It normalizes equivalent model labels, such as Ollama `:latest`, and excludes vectors that fail its compatibility checks before ranking. It refuses with `semantic_vectors_incompatible` when every matching candidate is excluded. (PRs #375 and #436)
- Smart Connections semantic hits report their vector file, model fingerprint, hash-based freshness, and query compatibility with its basis. Stale or unknown freshness carries `freshness_warning`. `vector_freshness: "read_hash_match_unverified"` means that the recorded read hash matches the current text. It does not prove that the stored vector was computed from that text. A profile match or a one-note canary (`SMART_ENV_COMPATIBILITY_CANARY=true`) does not prove that the query and document encoders share a vector space. (PRs #375, #383 and #386)
- `obsidian_note_create_apply` accepts `completionMode: deferred | verified` (default `deferred`). While automatic dates settle, receipts give `postflight.checkAfter` (UTC) and `postflight.reason: modified_time_settlement`. `verified` waits for the sealed observation window and returns the pending receipt if settlement is not finished. See [durable creation](docs/durable-note-create-m4.md#completion-modes). (PR #426)
- `MCP_TOOL_ALLOWLIST` limits a server to a comma-separated list of exact tool names. Other tools are hidden and refused. Unknown names are ignored. See [tool profiles](docs/tool-surface-profiles.md#restricting-exposure-to-qualified-tools). (PR #351)
- `MCP_VAULT_INSTRUCTIONS_SOURCE=verified-local` (default `rest`) reads vault instruction files from local disk after Atomic Write Bridge 0.11.0 proves that both processes use the same vault. Without that proof, the server logs a warning and reads through Local REST API. See [vault instructions](docs/vault-instructions.md#read-instruction-files-from-local-disk).

#### HTTP server and several clients

- OAuth mode supports RFC 9728 discovery. `OAUTH_RESOURCE_URL` publishes `/.well-known/oauth-protected-resource` and its `/mcp` route. OAuth `401` and `403` responses send `WWW-Authenticate: Bearer`. An invalid URL stops startup with `oauth_resource_url_invalid`. RFC 9068 `client_id`/`cid` enforcement stays strict. JWT and unauthenticated development modes are unchanged. See [Operations](OPERATIONS.md#oauth-21-resource-server-and-rfc-9728-discovery). (PR #432)
- `MCP_AUTH_JWT_AUDIENCE` (unset by default) requires a matching `aud` claim in JWT mode and answers `401` otherwise. An invalid value stops startup with `jwt_audience_invalid`. (PR #433)
- `MCP_AUTH_REQUIRED_SCOPES` (empty by default) requires every listed scope for `/mcp`, `/statusz` and `/external-handoff`. Other requests, including the development identity, get `403 FORBIDDEN` with no scope named. (PR #374)
- `MCP_HTTP_CHATGPT_RESULT_COMPAT=off|auto|always` (default `off`) applies the stdio proxy's `"content"` → `"note_content"` transform to Streamable HTTP sessions. `auto` targets ChatGPT and OpenAI sessions only. An invalid value stops startup with `http_chatgpt_result_compat_invalid`. See [Operations](OPERATIONS.md#chatgpt-direct-http-result-compatibility). (PR #435)
- `MCP_VAULT_INSTRUCTIONS_HTTP_READER_SCOPE=session|identity` (default `session`) can tie instruction read proofs to the verified OAuth or JWT identity, so a client that recreates its session between calls keeps them. Identities stay isolated, a changed instruction file invalidates its proof, and unauthenticated requests stay session-scoped. An invalid value stops startup with `vault_instructions_http_reader_scope_invalid`. See [vault instructions](docs/vault-instructions.md#settings). (PR #437)
- A generic read-only Docker Compose template for several groups (`deploy/multiclient-readonly/`), an isolation verifier (`npm run test:multiclient-isolation`) and an updated [multi-client guide](docs/headless-multiclient-pilot.md). (PR #433)

#### Reading without Obsidian (off by default)

Each function below needs its own setting. See the [headless server profile](docs/headless-server-profile.md) for scope, limits and refusal codes.

- `OBSIDIAN_HEADLESS_DIRECT_READS=true` lets `headless-readonly` read and list notes from disk before the shared cache is ready, and publishes `obsidian_get_frontmatter`. Listings follow Local REST rules. A path, listing or YAML value that could differ from Desktop is refused with `listing_requires_obsidian` or `frontmatter_requires_obsidian`. (PRs #293, #350 and #361)
- `OBSIDIAN_HEADLESS_READ_PROVENANCE=true` adds `provenance` to reads, listings and searches: source, Sync state and receipt age. With direct reads, a `NOT_FOUND` answer carries it too. (PR #304)
- `OBSIDIAN_HEADLESS_LINK_INDEX=true` publishes `obsidian_note_links` from a link index built in the shared cache. (PR #296)
- `OBSIDIAN_HEADLESS_SEARCH=true` runs `obsidian_global_search` on local Markdown, with exact and regex search and `mode: "ranked"` (BM25F). Ranked search accepts sentence punctuation and up to 50,000 visible entries. It refuses Obsidian query operators with `headless_search_unsupported_query`. `OBSIDIAN_HEADLESS_SEARCH_IDLE_SECONDS` (60 to 3,600, default 60) keeps the workers warm. `OBSIDIAN_HEADLESS_LEXICAL_CACHE_MAX_MB` (16 to 1,024, default 256) sets the index memory. A search that finds the worker busy waits for it, up to 4 seconds when it is warm and 20 seconds when it is starting. When a note or folder changes during a search, the server scans once more within the same 30 seconds before it refuses with `headless_search_snapshot_changed`. Overload is refused with `headless_search_budget` or `headless_search_busy`. Without this setting, shared-cache search refuses `mode: "ranked"` with `headless_search_ranked_unavailable` and `freshRead: true` with `headless_search_fresh_read_unavailable`. (PRs #306, #340, #434 and #464)
- `OBSIDIAN_HEADLESS_HYBRID_SEARCH=true` adds semantic ranking from an external index named by `SMART_ENV_GENERATION_POINTER`. Search falls back to lexical results, with the reason, when the index or encoder is unavailable, including while a new generation loads. `SMART_ENV_GENERATION_MAX_ROWS` (1 to 88,000, default 60,000) and `OBSIDIAN_HEADLESS_HYBRID_SEARCH_HEAP_MB` (256 to 1,024, default 256) set its limits. More than 60,000 rows require a heap of at least 640 MiB. An invalid value or combination stops startup with `semantic_budget_invalid`. In a Linux container with a synthetic vault (8,921 notes, 73,887 rows, local e5-small encoder), the 12 replies of three warm bursts of four searches were all hybrid, and container memory peaked at 1,294 MiB. With one search about every 70 seconds, 7 of 8 replies were lexical with the default idle delay and 8 of 8 were hybrid with `OBSIDIAN_HEADLESS_SEARCH_IDLE_SECONDS=600`. (PRs #310 and #409)
- Known limits of hybrid search with a local encoder. When the encoder outlasts its 30-second limit, the server keeps running and searches return lexical results with `semanticStatus: "unavailable"` until the native call returns. If it never returns, hybrid ranking stays off until the server restarts. Stopping the server during a hybrid search can end with exit code 134. An encoder that runs out of memory during the native call is not covered by this protection. (PRs #443 and #464)
- `optimike-semantic-index` builds that index as a separate process. The MCP server never starts it. It resumes unchanged notes without parsing them again, splits long lines with `--long-note-windows`, and refuses with `READER_BUDGET` to replace a readable generation by one the reader cannot load. See [semantic index producer](docs/semantic-index-producer.md). (PR #298)
- `OBSIDIAN_HEADLESS_BASES_SELECTION=true` returns the strict disk selector's own refusal (`base_row_selection_requires_desktop`). `OBSIDIAN_HEADLESS_BASES_DECLARED=true` adds a second tier that serves more filters and labels its rows `selectionTier: declared` and `desktopIdentical: false`. On a vault of about 9,000 notes, 49 views of 8 Bases were served: 48 with the same row set as Desktop, one with a saved limit as a superset; 21 views were refused. The experimental `OBSIDIAN_HEADLESS_BASES_TARGET=true` only compiles a configuration and serves no rows. (PRs #309, #328, #329 and #427)
- `OBSIDIAN_HEADLESS_OPERON_READS=true` reads Operon tasks from the local vault through the shared cache. Reads answer like Desktop or refuse. Saved filters always require Desktop (`operon_filesystem_desktop_required`); use `operon_query_tasks`. The capability manifest follows what these tools can serve. (PRs #305, #353 and #382)
- `OBSIDIAN_HEADLESS_MARKDOWN_PLAN_FAMILIES` and `OBSIDIAN_HEADLESS_MARKDOWN_PLAN_ALLOWED_PATHS` seal Markdown plans in `headless-filesystem` without changing the vault. Planning requires a recent Sync receipt, with an age limit in `OBSIDIAN_SYNC_WRITE_MAX_AGE_SECONDS` (1 to 600). (PR #308)

#### Laboratory: writing without Obsidian (off by default)

**Laboratory, off by default: writing without Obsidian.** The server can create notes and, on Linux, replace existing ones in a marked test vault or in the one vault its configuration names by identity (`OBSIDIAN_HEADLESS_REPLACE_VAULT_IDENTITY`, empty by default). None of these functions is qualified for real use. Our automated campaign simulates the other devices, without Obsidian Sync or a phone. `committed` means that the note was verified on this device, not that it will survive the next sync: a version can still be lost, sometimes without an alert. Use these functions only on a test vault.

The [headless server profile](docs/headless-server-profile.md#creating-new-notes-without-obsidian-laboratory) lists what the system enforces, what only the server code guarantees, and the losses Obsidian Sync can cause.

- Creating new notes: `OBSIDIAN_HEADLESS_MARKDOWN_APPLY_FAMILIES=note-create`, with allowed directories, a staging directory and an explicit protection (`unprotected-lab`, or `linux-mount` on Linux). The server publishes a sealed plan by one link and never removes, renames or rewrites a vault path. `committed` requires proof that the note's file has exactly one name. Other outcomes name what could not be proven. (PRs #367 and #372)
- Replacing notes, on Linux only: `note-replace` in the same families. It requires the save journal and an authorized vault: a marked test vault, or the vault whose identity `OBSIDIAN_HEADLESS_REPLACE_VAULT_IDENTITY` names. That setting is empty by default and decides alone when present; the server then refuses to start on another vault or without a Sync receipt source, a working save journal or the native exchange call. Receipts carry `dateRewrite`, which lists the date fields rewritten by the vault's date policy. A version kept by the save journal is restored through an ordinary governed replacement. See [replacing a note](docs/headless-server-profile.md#replacing-a-note-without-obsidian-laboratory-linux) for the requirements and the known limits. A version another writer saved just before the exchange is kept and opens a lasting loss alert (`displaced-by-agent-write`), one per exchange, until a person closes it. While the save journal cannot record that alert (locked, unreadable, full, or on a full disk), the plan stays `outcome_unknown` with `displaced_version_kept_on_disk`, and other note replacements are refused with `headless_replace_previous_unsettled`. If someone removes the kept file meanwhile, the plan ends as a conflict (`displaced_file_missing`), never `committed`. (PRs #395 and #462)
- Dates are set when a plan is applied, not when it is sealed. The content hashes in a plan are therefore a preview. Read the published ones in the receipt after `dateRewrite.appliedAt` appears. A plan is dated once: a worker stopped between dating and writing is refused by `recover` with `dated_attempt_stopped`, and nothing is written. See [dates of a write without Obsidian](docs/headless-server-profile.md#dates-of-a-write-without-obsidian). (PRs #403 and #406)
- When the save journal refused a preparation and room is available again, the server recovers with the exact bytes of its own refused plan. If it cannot attest them, a person must decide. A person at a terminal can close the notice of a version the full journal could not copy with `resolve.cjs ignore`. (PR #446)

#### Laboratory: save journal (off by default)

- `optimike-save-journal` 0.1.0 is an opt-in Obsidian Desktop prototype that keeps recoverable Markdown versions outside the vault and reports content that disappeared. The data is not encrypted. Direct file writes by other programs can escape it. Nothing is removed automatically: at its size limit (`maxBytes`, 512 MiB by default), agent writes that depend on it are refused. It was tested on Obsidian Desktop 1.15.1, 1.16.1 and 1.16.2. The Bridge bundle does not include it: install it by hand on a test vault. See its [README](plugins/optimike-save-journal/README.md).
- `OBSIDIAN_HEADLESS_CREATE_SAVE_JOURNAL_DIR` keeps a save journal on the server for writes without Obsidian. The server checks the notes it published at startup and around plans and applies. The check needs Linux, and no timer runs it. The package includes the journal files the server and its operator command load, not the Obsidian extension. (PRs #447 and #449)
- `obsidian_save_journal_alerts` reads the journal's alerts, publications to verify, refusal causes and the watched notes that could not be read (`unreadNotes`). It is registered only when `MCP_SAVE_JOURNAL_DIR` or `OBSIDIAN_HEADLESS_CREATE_SAVE_JOURNAL_DIR` is set, on the machine that keeps the journal, and it never writes to the vault. See [Operations](OPERATIONS.md#save-journal-alerts-read-only). (operator command: PR #425)
- `scripts/notify-save-journal-alerts.mjs`, run by a scheduled task, tells the owner through a program of their choice (for example an e-mail client) that alerts are open or that the journal could not be checked. The message names no note. Nothing is installed or scheduled by default. See [Operations](OPERATIONS.md#being-told-about-save-journal-alerts).

### Changed

- `mcp.json` and `smithery.yaml` start the local build with `node`. They used `npx`, but this version is not published on npm. (PR #438)
- CI jobs are skipped for draft pull requests and run when a pull request is marked ready for review.

### Fixed

- `obsidian_runtime_status` names the store it describes. `semanticCache` is the Smart Connections cache, and a note says that its absence does not describe the index behind ranked search. With hybrid ranking on, `headlessSearch.semanticIndex.configured` tells whether the setting that names that index is present, not whether the index works.
- `docker build` works again from a clean checkout. The build stage inherited `NODE_ENV=production`, so `npm ci` left out TypeScript and the build stopped with `tsc: not found`, also in 3.23.5. CI now builds the image and starts it. (PR #461)
- A server that cannot start says why on stderr before it exits with code 1. An unusable shared cache names the database path, the SQLite cause and `OBSIDIAN_SHARED_CACHE_DB_PATH`. An occupied HTTP port, an unwritable write journal and other startup failures name the failed step and a known error code. An `MCP_HTTP_PORT` above 65535 names the setting. The text of a system or dependency error is never printed, because it can hold a private path or a credential. These failures were silent. An uncaught exception or an unhandled rejection now exits with code 1 after a clean shutdown; it exited with 0. `SIGTERM` and `SIGINT` still exit with 0. Stdout still carries only MCP messages in stdio mode. (PR #459)
- Deferred writes that no client checks again are settled by the server from their sealed proof, without writing the note again. An operation sealed for another vault or Bridge is left as it is. A restart no longer reports a returned note creation as interrupted. (PRs #469 and #474)
- Bases Bridge 1.3.3 applies the sort saved in a view when its column is visible. A view with a limit can therefore return other rows. Bridge 1.3.2 ignores that sort without a warning. (PR #314)
- `smart_semantic_search` returns only notes that a direct read would serve, in every mode. Hidden, excluded, linked, outside, non-Markdown, deleted and unreadable paths are withheld before `top_k`, and the count appears only in server logs. `folders` matches whole path segments. Without a readable vault, search fails with `semantic_vault_unavailable`. (PR #368)
- `smart_semantic_search` without a usable Smart Connections store refuses with `semantic_index_unavailable` and names what is missing, instead of `INTERNAL_ERROR`.
- An argument that does not match a tool's input schema returns `VALIDATION_ERROR` with `reasonCode: invalid_tool_arguments` and the field name in `validationIssues`, in every mode. Received values are never echoed.
- A write refused by the write policy names the rule: `write_mode_readonly`, `write_requires_full_mode`, `write_requires_file_path`, `write_content_too_large`, `write_batch_too_large` or `write_protected_frontmatter_key`. Operon writes switched off on the server return `mcp_operon_mutations_disabled`. An operation the installed Operon Bridge does not offer returns `operon_bridge_capability_unavailable`, instead of asking to retry. An invalid `operon_transition_task` input returns `invalid_tool_arguments` with `validationIssues`, like the other Operon tools. (#155)
- A refused recovery (`*_recover`, `operon_recover_mutation`) always says `mutationMayHaveApplied: true`. Some refusals said `false`, although the write to recover may have applied. (#155)
- A call with a string argument longer than 4,096 characters keeps its `reasonCode` and, over HTTP, its request ID. A refusal with `retryable: false` no longer says "Retry later". A request cancelled before admission says that it was not run and carries no `Retry-After`. (PR #385)
- A ChatGPT image import refused because of its download host returns `asset_file_host_not_allowed`, the refused hostname and the setting to change. (PR #373)
- When live mode is not configured, Operon mutations refuse with `operon_filesystem_desktop_required` and `retryable: false`, instead of asking to retry.
- ONNX Runtime native telemetry is disabled on the main thread and in the Docker image. An explicit `ORT_DISABLE_TELEMETRY` value is kept. (PR #428)
- Documentation: `lines_verified: true` means that a line range matched the stored 32-bit section hash. It does not prove that the lines hold the embedded text. `stalled` means that the Sync receipt has not been written for more than 600 seconds. (PR #375)

### Security

- Update axios to 1.22.0, sanitize-html to 2.19.0, hono to 4.13.28 and domutils to 4.1.2. (PR #442)

## [3.23.5] - 2026-12-18

### Security

- Update cross-spawn to 7.1.2, ws to 8.23.0, hono to 4.13.16 and semver to 7.8.6 on the 3.23.4 maintenance line. [English notes](docs/releases/3.23.5.md) · [Notes en français](docs/releases/3.23.5.fr.md)

## [3.23.4] - 2026-11-30

Updating from 3.23.3 only requires updating the MCP server. The Windows bundle ships the same Atomic Write Bridge 0.10.1, Bases Bridge 1.3.2 and Operon Bridge 0.9.9 files byte for byte. No Bridge reinstall is needed. See the [English](docs/releases/3.23.4.md) and [French](docs/releases/3.23.4.fr.md) release notes.

### Fixed

- A cold semantic index could stall unrelated MCP calls for 4 to 6 seconds. Note-vector reads, cache rebuilds and section-index loading now run in a worker so other calls can respond while the first search waits for the index. The dedicated semantic SQLite file also separates its write lock from the vault cache and Operon. (PRs #289 and #295)

### Changed

- Node.js 22.13.0 is the new minimum because the worker uses the built-in SQLite module without a flag. (PR #289)
- The first startup warmup, search or refresh imports compatible entries from the old shared WAL database into `<OBSIDIAN_SHARED_CACHE_DB_PATH>.semantic.sqlite`. For about 7,300 notes and 45,400 sections, allow roughly 70 MB of persistent space and 70 MB for the temporary WAL during import. Retain the old semantic tables for rollback. If import cannot complete, the MCP reuses a valid dedicated cache or rebuilds from Smart Environment as needed. (PR #295)

### Added

- Headless timestamps can be verified on disk when `OBSIDIAN_HEADLESS_NOTE_STAT_PROVENANCE=true` and a full note read requests `includeStat: true`. `OPTIMIKE_VAULT_TIMEZONE` supplies the timezone for creation dates from Frontmatter Date Manager. A separate opt-in, `OBSIDIAN_SYNC_HEARTBEAT_FILE`, adds a diagnostic from an absolute path to a local Sync receipt. Both features are inactive by default. The vault path identity helper has no runtime integration or setting in this release. (PRs #290, #291 and #292)

## [3.23.3] - 2026-11-30

Updating from 3.23.2 only requires updating the MCP server. The Windows bundle ships the same Atomic Write Bridge 0.10.1, Bases Bridge 1.3.2 and Operon Bridge 0.9.9 files byte for byte. No Bridge reinstall is needed. See the [English](docs/releases/3.23.3.md) and [French](docs/releases/3.23.3.fr.md) release notes.

### Fixed

- A capability check that runs out of time now reports `degraded` with reason `probe_slow` in `obsidian_runtime_status`. The check is inconclusive, so `available` and `authorized` are both `false`. Run the check again for a fresh result. A known write restriction stays `blocked`. `probe_slow` replaces `local_rest_probe_timed_out`, `bridge_probe_timed_out` and `semantic_probe_timed_out`. (PR #286)
- The capability manifest reports live `operon-read` as ready only if the live Operon Bridge status includes `ok: true`. (PR #286)
- During `semantic_index_loading`, semantic search stays available when the saved index has already been validated and the query embedding provider can be built. The query can wait for the ongoing load. (PR #286)

## [3.23.2] - 2026-11-30

Update the MCP server and reinstall the Bridge bundle. This release includes Bases Bridge 1.3.2, Atomic Write Bridge 0.10.1 and Operon Bridge 0.9.9. See the [English](docs/releases/3.23.2.md) and [French](docs/releases/3.23.2.fr.md) release notes.

### Fixed

- For notes with a UTF-8 BOM, live note reads now return the leading U+FEFF in `content` and a different `sha256` that includes those bytes. Re-read these notes before reusing a stored hash. Whole-note replacement accepts the BOM from the read, and governed text and frontmatter patches preserve it. Install Atomic Write Bridge 0.10.1 or later with the MCP server for these three write paths. (PR #284)
- Governed note replacement and text and frontmatter patches preserve uniform CRLF in native YAML, including on notes without a BOM. (PR #284)
- Governed note writes with an older Atomic Write Bridge report `note_write_bridge_upgrade_required` (PR #284).
- Live JSON note reads and frontmatter key reads use the YAML from the same Local REST response when cached properties disagree. They signal affected keys with `metadataCacheStale` and require no additional REST request (#230, PR #232).
- Whole-note replacement can now refuse edits that arrive between the caller's source read and plan creation. Pass the new `sha256` from `obsidian_read_note` as `expectedBeforeSha256` to `obsidian_note_replace_plan`. A stale base or required date preparation refuses without writing or sealing a plan. Apply still compares the sealed hash at the write boundary (#221, PR #223).
- `bases_query` rejects unsupported request filter nodes before selecting rows and reports their position. A bare string yields `VALIDATION_ERROR`. Bases Bridge 1.3.2 applies property tables with the same operators as the headless scanner. Upgrade the Bridge to use property tables over REST (#211, PR #234).
- Request filter expressions now reject unquoted comparison values with spaces, slashes or brackets, property names with spaces, and empty expression leaves. Quote string values and use a property table for names with spaces. Empty value arrays, `in` lists, and `and`/`or` groups are also rejected. Live property tables can compare rendered formula text against numeric or boolean operands (#211, PR #234).
- Bases Bridge 1.3.2 uses Obsidian's engine to select the same live `bases_query` rows in both `evaluate` modes. `evaluate: false` omits formula result columns, and an unavailable engine, unknown view or disappearing row returns an explicit error. An unknown view returns HTTP 404 (`base_view_not_found`). Governed Base row selection explicitly requests its supported-filter snapshot (PR #239).

## [3.23.1] - 2026-11-26

No Bridge change: Atomic Write Bridge 0.10.0, Operon Bridge 0.9.9 and Bases Bridge 1.3.0 ship unchanged in the bundle of this release. See the [English](docs/releases/3.23.1.md) and [French](docs/releases/3.23.1.fr.md) release notes.

### Fixed

- `obsidian_list_pending_operations` publishes its `cursor` pattern as `^[A-Za-z0-9_-]+$` instead of `^[A-Za-z0-9_-]{1,2048}$`: Antigravity 1.5.12 could not compile the counted repetition and refused the whole toolbox. The server still enforces the alphabet and the 2048-character limit (#197).
- `operon_update_task` opens its description with changing the due date or other fields of an existing task, and `operon_update_recurrence` with the rule of a repeating task, for clients that choose tools from names and descriptions; Codex CLI and Codex in T3 went from 0/4 to 4/4 on due-date requests. Only these two descriptions change (#198).
- The tool discovery eval resolves exact tool names before discovery aliases (#196).

## [3.23.0] - 2026-11-25

No Bridge change: Atomic Write Bridge 0.10.0, Operon Bridge 0.9.9 and Bases Bridge 1.3.0 ship unchanged in the bundle of this release, so upgrading from 3.22.0 needs no Bridge reinstall. The apply confirmation is off by default. See the [English](docs/releases/3.23.0.md) and [French](docs/releases/3.23.0.fr.md) release notes.

### Added

- Search hints for clients that load tools by search (#190, #191): 32 task entry points (note, Base and canvas reads, governed `*_plan` tools, Operon task tools) carry a short `_meta["anthropic/searchHint"]` with the user's words their name lacks, merged next to any existing `_meta`. Hints go on plans, never on apply, status or recover steps. Tool names, descriptions, input schemas, annotations, profiles and capability claims are unchanged; clients that do not know the key ignore it. See [Tool Surface Profiles](docs/tool-surface-profiles.md).
- The MCP server instructions always open with one sentence asking the client to include the word `obsidian` in its tool searches, because other connected servers may have tools with the same verbs (#192, #194). The vault-instructions paragraph follows unchanged under the same conditions; a client that got no instructions before (mode `off`, or no root instruction file) now gets this sentence alone. See [Server instructions](docs/vault-instructions.md#server-instructions).
- Opt-in apply confirmation for `obsidian_text_patch_apply` (#188, #189), off by default. With `MCP_PROTOCOL_MODE=dual` and `MCP_APPLY_CONFIRMATION=elicit`, the apply asks the client a yes/no question through form elicitation before any journal transition or Atomic Write call, if the client declares it; the question names the target, operation kinds, changed frontmatter keys and the `planRef`, never the sealed text. Accept applies the exact sealed plan under the usual CAS and the receipt adds `confirmation: "elicited"`. Decline, cancel, an invalid or expired answer, a client or relay error, or a note changed since planning are closed refusals (`apply_confirmation_declined`, `apply_confirmation_cancelled`, `apply_confirmation_invalid`, `apply_confirmation_unavailable`, `apply_confirmation_target_changed`) with `mutationMayHaveApplied: false`; the plan stays `planned`. An unknown `MCP_APPLY_CONFIRMATION` value fails startup; legacy mode never reads it. The stdio proxy relays the question on both protocol generations; behind the proxy both processes need the setting. In dual mode, `capabilityManifest.applyConfirmation` reports `{mode, tools}`. See [Optional apply confirmation](docs/governed-text-patch-p4.md#optional-apply-confirmation-elicitation) and [Security](SECURITY.md#apply-confirmation-boundary).
- Tool discovery eval (#191): `evals/tool-discovery-corpus.json` and `scripts/run-tool-discovery-eval.mjs` reproduce the Claude Code tool-search ranking without a model and run real Claude Code and isolated Codex sessions against a catalogue-only replay server that refuses every tool call, optionally next to other servers' captured catalogues. See [tool-routing evals](evals/README.md).

### Changed

- The LICENSE header lists the current copyright holder first (#186). CI skips the runtime suites for LICENSE- or NOTICE-only changes; the required `runtime` checks still start and report (#187).

## [3.22.0] - 2026-11-20

Bases Bridge 1.3.0 and Atomic Write Bridge 0.10.0 ship in the bundle of this release; Operon Bridge 0.9.9 is unchanged. Install the MCP and the Bridge bundle together, Obsidian closed; with older Bridges the new checks answer `unverified` or skip the vault check. See the [English](docs/releases/3.22.0.md) and [French](docs/releases/3.22.0.fr.md) release notes.

### Added

- Bases Bridge: `POST /extensions/obsidian-bases-bridge/engine/evaluate` evaluates Base formulas with Obsidian's own Bases engine (the core `base:query` CLI handler) on at most the first 100 rows of the Base's global filters (`rowLimit`; the engine runs on Obsidian's main thread), for the stored file or an in-memory candidate YAML, and reports `ok`, `syntax_error`, `runtime_error`, `all_null` or `not_evaluated` per formula with counts and up to 3 error samples. A good and a bad canary formula are checked on each call; if they do not behave, the answer is `available: false` with `canary_failed`. `GET /extensions/obsidian-bases-bridge/engine/functions` returns the formula function registry of the installed Obsidian version, read from the running app bundle and refused below 60 functions or without `if`, `now` and `link`. See the [Bases Bridge README](plugins/obsidian-bases-bridge/README.md#moteur-dobsidian-engine).
- Read-only `bases_functions` and `bases_check` (live and hybrid-live, profiles `standard`, `authoring`, `operational` and `full`). `bases_functions` returns the Bases formula functions of the installed Obsidian, names grouped by receiver type, or the signatures and short descriptions of one type with `on`. `bases_check` reports, for one Base or every Base (at most 100), the status of each formula as Obsidian's own engine evaluates it (`ok`, `syntax_error`, `runtime_error`, `all_null`, `not_evaluated`) with row counts and the first engine message; without a path only problem formulas are listed and healthy ones are counted. When the engine is unavailable both answer `unverified` with a reason, never ok.
- `bases_formula_patch_plan` and `bases_config_patch_plan` ask Obsidian's own Bases engine, through the Bases Bridge engine route, to evaluate every formula of the Base as stored and as planned before sealing. A plan that turns a formula into a syntax or runtime error is refused with `base_formula_engine_error`: nothing is sealed or written, and `formulaCheck` gives the engine messages, the unknown functions the formula calls, the valid functions for the inferred type and up to three close names. Errors already present do not block; a formula whose values are all empty is a warning. The receipt carries `engineCheck`: `verified` with the Obsidian version, or `unverified` with a reason when Obsidian is closed, the Bridge has no engine route or its canary fails. See [Obsidian engine check](docs/governed-base-formula-p2.md#obsidian-engine-check).
- `obsidian_validate_format` checks Markdown against the open vault when Atomic Write Bridge 0.10.0 or later answers: links and embeds that resolve to no file, missing headings and block ids, callout types defined by Obsidian, the theme or CSS snippets, and property values against declared types. Only issues the content adds to the current file are reported; findings carry `line` and `target` (never a property value) and `vaultCheck` says whether the check ran. The vault-aware callout check replaces the fixed-list warning that flagged theme callouts. Without the Bridge, the static checks stand and `limitations` says `not checked against the vault` (#177).
- Atomic Write Bridge 0.10.0: read-only `notes/inspect` route (#177).

### Changed

- Obsidian stays responsive while its Bases engine works (#184). The engine runs on Obsidian's main thread and computes a formula only for the rows a view keeps, so every engine call is bounded: formula checks (Base plans, `bases_check`) evaluate at most the first 100 rows of the Base's global filters (`rowLimit`, and in `bases_check` `sampledRows` for one Base or `sampled` naming the Bases that have more); `bases_query` lets the engine select the rows without computing formulas, then computes formulas for the rows of the requested page only, or, when a request filter or sort uses `formula.*`, for every row in chunks of 100 up to 1,000 rows (past that, formula predicates and sorts are skipped, the other predicates still apply, and `formula_filter_not_evaluated:too_many_rows:<rows>:1000` says so; the same skip applies when the engine is unavailable, instead of evaluating formula predicates against missing values); `bases_check` over every Base checks one Base at a time within 30 s and lists the Bases left in `unchecked`. Measured on 8,000 linked notes with `file.backlinks` formulas: all rows took 15.9 s with Obsidian blocked throughout; a formula check now takes 0.4 s and a page of 50 rows 0.5 s, Obsidian answering within 0.2 s; a formula filter and sort over 820 rows takes 2.5 s, Obsidian blocked at most 1.2 s per chunk.
- Bases Bridge: `bases_query` with `evaluate` now gets its rows and formula values from Obsidian's engine (`source: "engine"`): the view's filters, sort and limit apply, and formulas the old Bridge evaluator could not compute, such as `link(file, file.name)`, are returned. Values are the engine's text rendering. Request filters and sorts on `formula.*` use the engine's values. Without `evaluate`, or when the engine is unavailable, `source: "fallback"` returns no formula value; when `evaluate` was requested and the engine is unavailable, it adds one `formula_not_evaluated:<name>:<reason>` warning per formula. In fallback, a view limit is applied with a `view_limit_applied_with_bridge_order` warning. The Bridge's private formula evaluator is removed. A governed row selection on a view whose limit hides rows now fails closed because of that warning. See [Requêtes](plugins/obsidian-bases-bridge/README.md#requêtes-query).

## [3.21.0] - 2026-11-16

No Bridge change: Atomic Write Bridge 0.9.2, Operon Bridge 0.9.9 and Bases Bridge 1.2.2 ship unchanged in the bundle of this release, so upgrading from 3.20.0 needs no Bridge reinstall. A section search loads the section vectors once per process. See the [English](docs/releases/3.21.0.md) and [French](docs/releases/3.21.0.fr.md) release notes.

### Added

- `smart_semantic_search` returns the sections that answer, not only whole notes. The optional `granularity` takes `notes` (default, result shape unchanged), `sections` or `both` (notes and sections ranked together). A section result gives the note `path`, `block_key`, `headings`, `lines` `[start, end]` and `score`, plus the text of those lines as `snippet` (at most 1,200 characters). Sections use the block vectors Smart Connections already stores for the active model in `.smart-env/smart_blocks/<model fingerprint>`, with the same freshness rule as notes (`read_hash` equal to `last_read.hash`); frontmatter blocks are skipped and the `folders` and `tags` filters apply. Each section is checked against the note as it reads now: `lines_verified: true` proves the lines hold the embedded text, found again when an edit above moved it; `false` returns the indexed lines without a snippet. On a real vault of 6,889 notes, 16 % of the 44,924 sections had moved since indexing and 0.5 % had changed. Section vectors load on the first section query only (about 123 MB for 44,924 vectors of 640 dimensions); the shared store keeps their references, not the vectors. Without block vectors for the active model, a section search answers `semantic_sections_unavailable` before embedding the query. See [semantic search](README.md#semantic-search) and [section search](OPERATIONS.md#section-search).

## [3.20.0] - 2026-11-12

Operon Bridge 0.9.9 ships with this release; Atomic Write Bridge 0.9.2 and Bases Bridge 1.2.2 are unchanged. Install the MCP and the Bridge bundle of the same release together, then approve the pin capability once in Operon settings to use `operon_set_pinned`. See the [English](docs/releases/3.20.0.md) and [French](docs/releases/3.20.0.fr.md) release notes.

### Added

- `operon_set_pinned`: pin or unpin one exact Operon task through the Developer API (`tasks.pinned`), negotiated in its own session on first use; a pending approval returns `capability_pending_approval` without affecting the other Operon tools (#160).
- `operon_update_tasks`: update managed fields of 2 to 64 exact tasks in one sealed plan under the existing `tasks.update` grant, with every revision checked before the plan and before apply (#160).

### Fixed

- Tool input schemas no longer collapse repeated fields into `$ref`; `operon_create_task.task.targetPath` has its own description (destination note of an inline task) (#159).
- An invalid Operon tool argument returns `VALIDATION_ERROR` with `invalid_tool_arguments` and safe `validationIssues` instead of `INTERNAL_ERROR` (#159).

## [3.19.1] - 2026-11-11

Operon Bridge 0.9.8 ships with this release; Atomic Write Bridge 0.9.2 and Bases Bridge 1.2.2 are unchanged. Install the MCP and the Bridge bundle of the same release together. No setting, grant or client contract change beyond new public `reasonCode` values. See the [English](docs/releases/3.19.1.md) and [French](docs/releases/3.19.1.fr.md) release notes.

### Fixed

- Operon refusals now say why (#152). Reusing an `idempotencyKey` (most often the dry-run key for the apply) was refused by the MCP mutation journal with a generic `CONFLICT` "The request conflicts with the current resource state", and agents read it as a Bridge/Operon incompatibility. The refusal now carries `reasonCode: idempotency_key_reused`, `retryable: false` and an action message: this call applied nothing; if the earlier request was only the dry-run, apply with a new key, otherwise check its result first, since it may already have created or changed the task. A mutation whose outcome cannot be proven (journal reservation lost, final task identity or postcondition not matching, or an earlier in-progress attempt with the same key) now says so on the first refusal: `operon_mutation_outcome_uncertain`, `retryable: false`, `mutationMayHaveApplied: true`. Refusals while Operon's index or settings are still moving carry `operon_index_not_settled` (`retryable: true`). Closed Bridge refusal codes received over HTTP (`revision_conflict`, `source_line_conflict`, `consent_required`, `consent_denied`, `operon_index_not_settled`) keep the Bridge's boolean `retryable`; today only the saved-filter query uses this path, mutations return structured receipts. Unknown codes stay masked. The descriptions of the dry-run Operon mutation tools now state the key rule: one key for the dry-run, a new one for the apply.
- Operon Bridge 0.9.8 keeps the motive of its own preflight refusals. `idempotency_key_reused`, `source_line_conflict` and `interrupted_in_progress` had no public descriptor and collapsed into `bridge_error` ("The Operon Bridge request could not be completed."), which agents read as a broken Bridge; in production, 34 of 69 Operon failure receipts carried `bridge_error`. A native failure receipt with `mutationMayHaveApplied: true` now reads `outcome_unverified` with the instruction to read the task before any retry and never to retry with a new key, instead of "could not be completed" (8 such creation receipts in production). Only closed codes and Bridge-authored messages are returned; request data stays out of receipts.
- Governed text patch refusals now say why. Every compiler refusal arrived as "The request could not be validated."; the closed codes are now public with an action message, for example `task_line_touched` (a text patch never edits a `- [ ]` task line: use the `operon_*` tools), `literal_not_found` and `literal_not_unique`. The sealed text is never echoed.

## [3.19.0] - 2026-11-05

Atomic Write Bridge 0.9.2 ships with this release; Operon Bridge 0.9.7 and Bases Bridge 1.2.2 are unchanged. Install the MCP and the Bridge bundle of the same release together, after draining pending operations: with an older Atomic Write Bridge, a plan on a note that has no creation date yet is refused with `date_preparation_bridge_upgrade_required`. Notes locked before this release stay locked until closed: see [notes locked by a date preparation](docs/administrative-closure.md#notes-locked-by-a-date-preparation). Vault agent instructions are on by default in `advise`, which never refuses; set `MCP_VAULT_INSTRUCTIONS=off` to keep the previous behaviour exactly. See the [English](docs/releases/3.19.0.md) and [French](docs/releases/3.19.0.fr.md) release notes.

### Added

- Vault agent instructions (`AGENTS.md` cascade) for agents that see the vault only through MCP. When the vault root has an instruction file, the server instructions tell the agent to read it and the instruction files of the parent folders of any path it writes. Every write plan and direct write whose target has instruction files carries `vaultInstructions`: the applicable files root first, whether this reader read each one in its current version (`read`, `unread`, `changed`), a `rulesDigest` and the `obsidian_read_note` calls to make. A read proof is the SHA-256 of the content `obsidian_read_note` served, checked against the authoritative copy; an edited file must be read again. `MCP_VAULT_INSTRUCTIONS` = `off` | `advise` (default, never refuses) | `enforce` (refuses before the tool runs with `vault_instructions_unread`, `vault_instructions_changed_since_plan`, `vault_instructions_plan_unsealed`, `vault_instructions_target_unresolved` or `vault_instructions_unavailable`). `MCP_VAULT_INSTRUCTIONS_MIN` sets a minimum no client can go below; `MCP_VAULT_INSTRUCTIONS_FILES` names the files, Markdown names only (default `AGENTS.md`, for example `AGENTS.md,CLAUDE.md`). Governed plans are sealed with their rules in a separate SQLite journal (`MCP_VAULT_INSTRUCTIONS_JOURNAL_PATH`, 90 days), and their apply or recover is refused in `enforce` when the rules changed after the plan. The files checked are those of the paths the backend really writes: exact path spellings (both Unicode forms when they differ), the destination of Operon creations and conversions (configured file-task folder read by a preflight), and the notes whose links a native move rewrites. Reads are raw text, bounded (256 KiB per file, 1 MiB per check, 2.5 s per probe, 5 s per check, 8 probes per process) and cancelled at their deadline. The proof is that the agent received the instructions before writing, not that it follows them. `off` behaves exactly as before. In a vault without instruction files, `advise` keeps results unchanged but adds the probes; `enforce` still refuses writes whose target cannot be determined (active file, periodic Operon tasks, inline Operon tasks without `targetPath`, vault-wide tag renames), plans and applies while the seal journal cannot be opened, and the apply of a plan made with the mode off. See [vault agent instructions](docs/vault-instructions.md).
- The stdio proxy relays the backend's server instructions to its client and sends its own `MCP_VAULT_INSTRUCTIONS` to the shared backend on each request (`X-Optimike-Vault-Instructions`, with a per-process `X-Optimike-Reader-Context`) instead of passing it to a backend it starts, so each client chooses its mode.

### Changed

- With an Atomic Write Bridge that does not advertise `fileStatProvenance` (0.9.1 or earlier), a note that needs a date preparation is refused before any lock or dispatch with `date_preparation_bridge_upgrade_required` and `mutationMayHaveApplied: false`: nothing changes and the note is not locked; update the Bridge to 0.9.2, then plan again. Dated notes and notes outside date management keep working with an older Bridge. Existing locks are not released by the update: see [notes locked by a date preparation](docs/administrative-closure.md#notes-locked-by-a-date-preparation).

### Fixed

- Date preparation before a plan (#147): a creation date that Frontmatter Date Manager wrote from the file creation time, earlier than the plan, was rejected by the request time window and left the note locked with `date_preparation_unverified`. Atomic Write Bridge 0.9.2 now returns `datePreparation.fileStat`, the file stat observed just before the FDM command (`ctimeMs`, `mtimeMs`, the UTC offset of each timestamp, `observedAtMs` on the Bridge clock), refuses the preparation if `ctime` moves, and advertises `datePreparation.fileStatProvenance` in `/status`; the request contract is unchanged. The MCP validates dates by role for every plan tool, Base rows included (which previously skipped this check): an added creation must equal exactly the local rendering of `ctimeMs`, no window alternative; an added or changed modification must equal the observed `mtimeMs` or fall in the request window; non-date bytes, an existing creation, the fresh read, the fence and the lock stay as strict as before. An advertised capability with a missing or invalid proof is refused after dispatch, lock kept, never replayed. FDM still produces every date; the MCP never writes one.
- `date_preparation_unverified` now carries `preparationCheck`, a closed sub-cause without path or value (`fresh_read_mismatch`, `non_date_drift`, `created_drift`, `created_missing_or_duplicate`, `created_provenance_mismatch`, `modified_provenance_mismatch`, `provenance_missing_or_invalid`, `format_unqualified`, `unclassified`), also logged as a warning. `mutationMayHaveApplied: true` is unchanged.

## [3.18.0] - 2026-11-03

Atomic Write Bridge 0.9.1 and Operon Bridge 0.9.7 ship with this release; Bases Bridge 1.2.2 is unchanged. Install the MCP and the Bridge bundle of the same release together, after draining pending operations. Operon 4.4.0 is supported as `compatible-provisional`. The first start after the upgrade rebuilds the semantic cache once (several seconds on a large vault). Upgrade every MCP client of the same vault at the same time: two versions sharing one cache rebuild it in turn. See the [English](docs/releases/3.18.0.md) and [French](docs/releases/3.18.0.fr.md) release notes.

### Fixed

- Operon Bridge 0.9.4: a stale `expectedRevision` is now returned as `revision_conflict` (`reasonCode: revision_mismatch`, retryable) and a native Operon refusal as `operon_rejected`, instead of the generic `bridge_error` / `bridge_failure`. The Bridge task revision includes the Operon version, so every revision changes after an Operon update (seen with Operon 4.4.0): re-read the task, then plan again. `operon_get_diagnostics` adds `result.bridgeSession` (availability, authority, admission, grant state of the Bridge session used for mutations) because `result.health.admission` describes the diagnostics-only session and always reports `writes: false`. No contract or capability change; Operon 4.4.0 stays `compatible-provisional`.
- Operon Bridge 0.9.5–0.9.6: the task `revision` now hashes the task itself only. The Operon and Bridge versions, the line number and the note mtime are no longer part of it, so an upgrade or an edit to a sibling task in the same note no longer makes every `expectedRevision` stale; Operon's sealed plan still re-checks the live source before applying. A `revision_conflict` receipt carries `currentRevision` (opaque hash). `operon_status` (live) adds `firstUseCapabilities` — task-workflow capabilities (adopt, periodic create/update, saved filters) that the Bridge negotiates on first use and has not negotiated yet, so `false` there means "not negotiated yet", not "impossible"; the first call opens the session or leaves one consent request in Obsidian — and the session `developerApi.admission`. Revisions read before 0.9.5 are stale once. An elevated apply that Operon cannot confirm in the vault window (window not in front, or the 45 s confirmation lapsed) now returns `consent_required` (retryable), and a declined plan `consent_denied`, instead of a generic rejection.
- Operon Bridge 0.9.7: Bridge calls no longer re-read every task on every request. A refresh reuses the task snapshot while Operon's context revision (RAM index generation, settings fingerprint and task-affecting generations) is unchanged, instead of one live `tasks.get` per task. A refresh also keeps the established sessions usable while it awaits Operon: the 1 s background probe used to clear them first, so a concurrent request could fail as `mutation_unavailable` (MCP `SERVICE_UNAVAILABLE`), typically right after a write. A dry-run waits up to 3 s for Operon to settle its index after a write; an apply never waits.
- `operon_transition_task` accepts `intent` (`complete` | `cancel` | `reopen`) instead of `status` / `statusId`. The MCP resolves it from the live taxonomy to the first finished, cancelled, or open status of the task's own pipeline (the default pipeline when the task has none); the task's current state is not consulted, so a replay keeps its idempotency signature. Operon's guards still decide whether the transition is allowed.
- `operon_query_tasks` accepts `fieldIncludes` for list membership (any order, case-insensitive), for example `fieldIncludes: { assignees: "Claude" }`. `fieldEquals` keeps matching a list only in full and in order, so it could not find a task carried by Mike and Claude from one name.
- `obsidian_note_move_plan` now says why a move is refused. When the source or a note linking to it holds more than 200 links, unresolved links or backlinks, the Atomic Write Bridge reports `move_reference_limit` (`move_neighborhood_limit` stays for more than 16 notes linking to the source) instead of `metadata_snapshot_unavailable`, and the MCP returns that `reasonCode` with a fixed hint instead of a bare `VALIDATION_ERROR`. The bounds themselves are unchanged. This label needs Atomic Write Bridge 0.9.1; with 0.9.0 the same refusal is reported as `move_metadata_unavailable`. Every other native-move refusal now carries its `reasonCode` and hint with either Bridge.

### Changed

- Semantic search, Smart Env V3 reader: a vector is accepted when its `read_hash` equals the source's `last_read.hash`, with `last_import.hash` as fallback. A note re-embedded by Smart Connections without a new import stays searchable; a missing or stale hash is still refused.
- Semantic cache: vectors are stored as exact Float64 (little-endian, base64) behind a versioned source signature. Historical JSON arrays stay readable; the derived cache rebuilds once after an upgrade or a rollback. Local measurement on one frozen corpus of 7,578 vectors (8 October 2026): persistence median 5.45 s to 2.50 s, vector payload 102 MB to 52 MB, identical vectors. See [semantic vector cache encoding](docs/semantic-vector-cache-encoding.md).
- Semantic source reads: files are checked in batches of 32, an unchanged snapshot is reused, and a query and a readiness probe of the same generation share one read. Readiness probes coalesce and keep a successful observation for at most 60 s, without writing. A probe that exceeds its deadline reports `semantic_probe_timed_out` with `retry_capability_probe` instead of a generic unavailability.
- Semantic cache: an unreadable row (corrupt or unknown encoding) no longer fails every query and `refresh_semantic_cache`; the cache is rebuilt from `.smart-env`. A note deleted in Smart Connections (`"smart_sources:<path>": null`) leaves the index.
- Semantic search is no longer reported unavailable right after a restart. When the readiness probe outlasts its 2.5 s deadline while the cache is still loading (about 7.5 s for 7,459 vectors on a cold start), the capability reports `semantic_index_loading` with `wait_for_semantic_index`: `degraded` but usable when this cache already persisted a validated index and the query provider can be built, `unavailable` on a first load. It is `ready` once the load completes; a load older than two minutes still reports `semantic_probe_timed_out`. The probe joins the startup query's snapshot instead of decoding the cache a second time.

### Security

- Production dependencies `follow-redirects` and `@hono/node-server` updated to clear the production audit (#143).

## [3.17.0] - 2026-10-28

No Bridge change: keep Atomic Write Bridge 0.9.0, Operon Bridge 0.9.3 and Bases Bridge 1.2.2 from the 3.16.0 bundle.

### Added

- Governed Base configuration: `bases_config_patch_plan` / `_apply` / `_status` / `_recover` (see [governed Base configuration](docs/governed-base-config.md)). One plan edits global filters (`and` / `or` / `not`, nested), formulas, property settings such as `displayName`, custom summaries, and views: add, delete, move, rename, change type, filters, `order`, `sort`, `groupBy`, `groupOrder`, `summaries`, `limit` or any view or plugin key. Edits go through the YAML document model, so comments and untouched values are kept; the result is checked against an independent model of the intent and must be a valid Base. It reuses the formula journal, atomic CAS and `allowAtomicBaseWrites` grant.
- Governed Canvas patch, every JSON Canvas option: `add_node` (text, file with `#` subpath, link, group with label and background), `set_node_fields` (color and type-specific fields; `null` removes an optional field), `update_edge` (label, color, sides, arrow ends, endpoints) and arrow ends on `connect_nodes`. The Atomic Write Bridge already validated these fields.

### Changed

- Governed Base configuration accepts a plugin view type (for example `kanban`) only with `pluginViewType: true` or when the Base already uses one, as a `base-view-type-plugin` warning; `obsidian_validate_format` and Base creation stay strict.
- Live profiles: `authoring` 54, `operational` 97, `full` 102; catalogue 109 names. See the [English](docs/releases/3.17.0.md) and [French](docs/releases/3.17.0.fr.md) release notes.

## [3.16.0] - 2026-10-28

Atomic Write Bridge 0.9.0 ships with this release and is required for Base and Canvas creation; the other governed families still accept 0.8.4 or later. Deploy and roll back the MCP and the Bridge as one pair. Operon Bridge 0.9.3 and Bases Bridge 1.2.2 are unchanged.

### Added

- Governed Base creation: `bases_create_plan` / `_apply` / `_status`, and governed Canvas creation: `obsidian_canvas_create_plan` / `_apply` / `_status` (see [governed Base and Canvas creation](docs/governed-file-create.md)). The plan checks the new name with the shared note-name rule and the `.base` or `.canvas` extension, validates the format (Base YAML mapping without errors; Canvas graph accepted by the governed Canvas patch compiler, so the new Canvas stays patchable) and seals the exact bytes in the existing durable journal. Apply uses the exclusive create of note creation (`O_CREAT | O_EXCL`, fsync, existing parent only): no overwrite, no suffix, no parent creation. Only the exact sealed bytes verify; no automatic rewrite is excused. A refusal returns the closed reason code `create_format_invalid`, never the submitted content; `obsidian_validate_format` lists the issues. There is no recover or undo tool; an uncertain creation is observed with status and can be closed with `obsidian_operation_close`.
- Atomic Write Bridge 0.9.0: routes `base-create` and `canvas-create` (`preflight`, `apply`, `inspect`), settings **Allow exclusive Base creation** (`allowBaseCreates`) and **Allow exclusive Canvas creation** (`allowCanvasCreates`), both off by default and independent of note creation, a binding fingerprint per kind, and a Bridge-side parse of the content before the effect. A missing parent directory answers `file_create_parent_missing`.
- Capability doctor entries `governed-base-create` and `governed-canvas-create`; pending-operation kinds `obsidian.base.create` and `obsidian.canvas.create` in `obsidian_list_pending_operations`, `obsidian_operation_close` and `scripts/close-pending-operations.mjs`.

### Changed

- The `authoring`, `operational` and `full` live profiles expose six more tools (50, 93 and 98). `standard` and `tasks` are unchanged. The cross-runtime catalogue lists 105 names.
- `bases_create` now points to `bases_create_plan` for live creation; its behaviour is unchanged.

### Limits

- No governed mutation of the views or filters of an existing Base. The format check does not evaluate Obsidian formulas, filters or rendering. See the [English](docs/releases/3.16.0.md) and [French](docs/releases/3.16.0.fr.md) release notes.

## [3.15.2] - 2026-10-27

### Fixed

- A read that waits for a confirmed but uncovered Operon mutation treats a missing HTTP answer (connection refused, port closed, reset, client timeout) as durable: it falls back at once to the persisted snapshot, `operon-cache` / `stale: true`, with the missing-mutation limitation. 3.15.1 waited about 15 seconds on every such read while Obsidian or the Bridge stayed down.
- Retries for transient failures (index settling or moving, Bridge 503 or retryable answer) now stop at the deadline including the last attempt (an attempt in progress is abandoned, not awaited for up to 180 s), are spent once per pending mutation (later reads for the same mutations answer at once), and stop when the client cancels the MCP request (`operon_get_task`, `operon_query_tasks`, `operon_list_tasks`).
- A stale fallback reloads the persisted snapshot before returning it. In 3.15.1 a read could return the pre-mutation snapshot without the limitation when the background refresh committed the mutation while that read waited for a failing live status.
- Retain Atomic Write Bridge 0.8.5, Operon Bridge 0.9.3 and Bases Bridge 1.2.2; no Bridge code changes. See the [English](docs/releases/3.15.2.md) and [French](docs/releases/3.15.2.fr.md) release notes.

## [3.15.1] - 2026-10-27

### Changed

- Operon mutations return their receipt without waiting for the full snapshot refresh. The refresh runs in the background, coalesced per Bridge and snapshot database; the receipt still states only what the Bridge proved (`after`). Any later read in the same process waits for a refresh that started after the receipt before reusing the snapshot, even when the index generation did not move. Both duration events remain; `Operon post-apply snapshot refresh finished.` now carries `background: true`.
- `operon_get_task` no longer rebuilds the full snapshot when the index generation changed: it reads the one task through the existing Bridge route `GET /tasks/:operonId`, accepted only at the generation and settings signature of the live status read just before, then refreshes the snapshot in the background. A missing task, a moved generation or an unexpected answer falls back to the snapshot path; an unreachable Bridge falls back to the stale snapshot with a single status attempt.
- While the persisted snapshot misses a mutation receipt this server already returned, a read retries transient live failures (index settling or moving after the write, Bridge momentarily unreachable) for up to 15 seconds instead of falling back to that snapshot. A fallback after the bound, or after a non-transient failure such as a P0 refusal, stays `operon-cache` / `stale: true` and adds a limitation stating that it misses a confirmed mutation. Found in qualification: a second writer right after the mutation made the next read return the previous value as `operon-cache`.
- A snapshot refresh reads pages, configuration and validation together and fences them with one status before and one after (previously three statuses and a sequential validation).
- Retain Atomic Write Bridge 0.8.5, Operon Bridge 0.9.3 and Bases Bridge 1.2.2; no Bridge code changes.

### Limits

- Pilot test vault, 159 tasks, Operon 4.2.0, Bridge 0.9.3, medians of 8 runs (27 October 2026): mutation receipt 15.2 to 9.0 s; `operon_get_task` after a generation change 4.9 to 2.0 s; `operon_query_tasks` after a change 5.0 to 3.0 s; three concurrent `operon_get_task` 5.1 to 2.3 s. A second `operon_get_task` issued immediately after the first, before the background refresh ends, costs 2.1 s instead of 0.7 s; after a 4 s pause it is back to 0.7 s. Each Bridge call costs about 0.7 s because the Bridge renegotiates its Operon Developer API session on every index-state read; only a Bridge release can remove that share. See the [audit follow-ups](docs/audit-followups-20261027.md) and the [English](docs/releases/3.15.1.md) and [French](docs/releases/3.15.1.fr.md) release notes.

## [3.15.0] - 2026-10-27

Atomic Write Bridge 0.8.4 or later is required for governed writes and native frontmatter inspection. Deploy and roll back the MCP and Bridge as one pair after draining pending operations and preparation fences, and verify artifact hashes. Empty YAML blocks are treated as empty mappings; invalid or duplicate-key YAML receives a validation error. Tool-registration lifecycle messages are debug-level.

### Added

- Opt-in ChatGPT stdio proxy compatibility for root `content` keys in JSON text tool results; disabled by default. See [Secure Tunnel](docs/chatgpt-secure-tunnel.md).

- Filter pending operations by kind, state and minimum age before pagination.

- Governed note deletion: `obsidian_note_delete_plan` / `_apply` / `_status` (see [governed note deletion](docs/governed-note-delete.md)). The plan seals the note's exact SHA-256 and size, its incoming links and the vault trash preference; apply makes the Atomic Write Bridge re-derive the whole seal immediately before `FileManager.trashFile` and refuse on any difference. The note goes to Obsidian's trash and never outright: a permanent-deletion preference is refused. A note with incoming links is refused unless `acknowledgeBacklinks: true`. Postflight `verified` needs the note absent from its path and a new exact copy in the vault trash; with the system trash it is `path_absent_only`. The Bridge grant `allowNoteDeletes` defaults to off, the server needs `MCP_WRITE_MODE=full`, and a Bridge without the `noteDelete` capability is refused closed. The family is exposed by `operational` and `full` only; there is no recover or undo tool. It uses the effect fence and the administrative closure of the other governed applies and requires Atomic Write Bridge 0.8.5 or later.
- `obsidian_runtime_maintenance` action `checkpoint_wal`: non-destructive WAL checkpoint (`TRUNCATE`, falling back to `PASSIVE` when blocked) that reports WAL size before and after and free pages. No `VACUUM`, nothing implicit.
- `MCP_SQLITE_JOURNAL_SIZE_LIMIT_MB` (default 64, `0` = SQLite default): the shared cache WAL is truncated to this size after a complete checkpoint (`PRAGMA journal_size_limit`, applied on every connection to the shared cache). The audit machine's WAL had reached 167 MB.
- `npm run maintenance:foreign-journals` (`scripts/list-foreign-journals.mjs`): read-only inventory of durable journals that belong to another profile, with their non-terminal operation counts; candidates (empty or terminal-only, untouched for 7 days) can be moved aside with an explicit `--apply`, never deleted. The databases are copied before being read.
- Two log events per applied Operon mutation, `Operon native apply returned.` and `Operon post-apply snapshot refresh finished.`, each with `durationMs`, to attribute the 30 s median of `operon_transition_task`.
- [Audit follow-ups](docs/audit-followups-20261027.md): tags, journals, WAL, Operon recovery, `completionMode` measurements and the Operon latency diagnosis.
- Expire unsent plans after a configurable retention window and remove expired runtime leases; uncertain effects are preserved.

- Shared note-name rule (`src/services/noteNameRules.ts`) valid on Windows, macOS, mobile and in Obsidian links, applied to every name the MCP creates: `obsidian_note_create_plan`/`apply` and the Atomic Write Bridge create route, the **destination** of `obsidian_note_move_plan`/`apply` and the Bridge move route, and files written by the headless filesystem tools (`VaultFileService`). It refuses `\ : * ? " < > | # ^ [ ] %%`, control and invisible characters (no-break and zero-width spaces), non-NFC Unicode, leading dots, edge spaces, Windows reserved names, names over 255 UTF-8 bytes and paths over 240 characters, and a new name that differs from an existing sibling only by case or Unicode form. See [note name rules](docs/note-name-rules.md) for the sources.
- A refusal returns a closed `note_name_*` `reasonCode`, a fixed-vocabulary `hint` (rule or character, optional segment and code point) and a deterministic `suggestedPath`/`suggestedName` the caller may resubmit; nothing is renamed or created automatically and conforming names are never modified. The creation/move tool descriptions now state the rules.
- Add the Atomic Write Bridge **effect fence**: the MCP journal durably records an attempt token `{ epoch, attemptId }` before governed note writes, create, native move and FDM date preparation; the Bridge admits it synchronously at the effect point and `POST /effect-fence/resolve` (`inspect` | `revoke`) proves whether an attempt was revoked before its effect, is running, settled or belongs to a vanished epoch. Canvas routes enforce a token when required, but the current Canvas MCP adapter does not send one; Canvas writes are refused while that setting is enabled. See [Administrative closure](docs/administrative-closure.md).
- Add `obsidian_operation_close` (operational/full profiles, `dryRun: true` by default): closes `outcome_unknown` operations as the new terminal outcome `reviewed_unverified` and releases `date_preparation_unverified` locks, only when the fence proves that no attempt can still change the vault. Status reconciliation runs first; the closure keeps content-free evidence (verdicts, Bridge identity, current note hash) and never writes a note, claims success or replays. The cockpit adds `closeAllowed`.
- Add the Bridge setting **Require a fence token for every write** (off by default) needed to close attempts dispatched without token by MCP 3.14 and older, plus `scripts/close-pending-operations.mjs` (batch closure through the public tools) and `scripts/release-date-preparation-lock.mjs` (offline manual release, refused while Obsidian or the backend answers).
- `obsidian_validate_format` accepts `kind: "note_name"` with `filePath` to check a proposed name read-only with the same rule and proposal.

- Make runtime log events readable without leaking content: `toolName` (registered tools only, also filled from the MCP call in progress), `operation` and `module` (bounded developer-defined identifiers), the Local REST API `routeClass`, a closed `errorClass` read from a failure's system code or HTTP status (`upstream_unreachable`, `upstream_timeout`, `upstream_reset`, `upstream_tls`, `upstream_http_4xx`/`5xx`, `request_setup`, `disk_full`, `filesystem_permission`, `filesystem_missing`, `resource_exhausted`, `database_busy`, `database_error`), and closed `event` labels. Values outside these vocabularies stay HMAC-fingerprinted. The message text is still never written.
- Add `MCP_LOG_MAX_FILE_SIZE_MB` (default 8), `MCP_LOG_MAX_FILES` (default 10) and `MCP_LOG_DEDUPE_WINDOW_MS` (default 300000, `0` disables). The defaults keep 80 MiB per log family: at least 8 days at the busiest day measured on a production runtime (8.33 MB of `combined.log`).
- Add `scripts/supervise-backend.ps1` and [Backend supervision](docs/backend-supervision.md): restarts the shared HTTP backend after consecutive `/healthz` failures, independently of any client or tunnel, with a restart budget, a refusal to touch a process that owns the port, and no machine-specific path or secret. Nothing is installed or scheduled by the repository.

### Changed

- Tools exposing `responseMode` now default to `compact`; callers needing the former detailed, tree or legacy responses must request them explicitly. `completionMode` retains its existing defaults pending qualification of proxy timeouts.
- `obsidian_delete_note` is hidden in the `operational` profile while the governed deletion family is registered; `full` keeps it. It sends no `permanent` flag, so what it did depended on the Local REST API version (trash by default on 5.5.2, not verified on older releases) and it carried no plan, proof or receipt.
- `completionMode` keeps its `deferred` default: in 21 days of sessions two `verified` waits ended unsettled after 37.4 s and 73.8 s, the latter beyond the SDK's 60 s default request timeout. See [audit follow-ups](docs/audit-followups-20261027.md#5-completionmode-verified-as-the-default) for the conditions to change it.

- Require Obsidian's native frontmatter format for governed note creation and whole-note replacement. Noncanonical caller input is refused with the canonical caller-provided frontmatter in `expectedFrontmatter`. Property type issues are warnings only.
- Body and property patches explicitly announce and seal normalization of existing noncanonical frontmatter. Targeted values use the native Bridge serializer. Postflight accepts no alternate target-key representation: only qualified date-line effects may differ.
- Detect and announce normalization during FDM's pre-plan date preparation; if its effect cannot be verified, report that the note may have changed and require inspection. FDM remains the date owner; Linter settings are unchanged.

- The error boundary releases `hint`, `suggestedPath` and `suggestedName` for note-name refusals only after validating them against the closed hint vocabulary and the name rule itself; suggestions are never logged. This is an explicit, scoped exception to the no-caller-derived-string rule (see SECURITY.md).
- Headless `obsidian_move_note` and `obsidian_admin_filesystem` dry runs apply the name rule too, and backslash-separated paths are refused (use `/`).
- Existing notes are not judged: only new names (creation, move destination, non-existing file) are validated, so a note with a legacy name stays readable, editable and movable.

- Write `info.log`, `warn.log`, `error.log` and `debug.log` as exactly one level each instead of cascading upward (`info.log` was byte-identical to `debug.log`); `combined.log` stays the complete timeline. Per-level files are created at their first event, so no empty file is left behind, and `debug.log` exists only when `MCP_LOG_LEVEL=debug`.
- `timestamp` in a log line is now the emission time. A request context created earlier keeps its time as `requestTimestamp`.
- The live Obsidian API probe behind `/readyz` uses its own correlation ID per availability episode and logs one event when Obsidian becomes unreachable and one when it returns.

### Fixed

- Inline tags follow Obsidian's rules: a purely numerical candidate is not a tag (`#107/ #113/ #114/` came back from `obsidian_read_note` as the tags `107/`, `113/`, `114/`), a trailing `/` is dropped, code blocks and code spans are ignored, and Unicode letters are kept whole (`#RÔLE` was truncated to `R`). One shared extractor replaces three copies.
- Tests that start the real runtime no longer write one durable journal per temporary vault into the real state directory (about 2,100 orphan databases accumulated on the audit machine): they import `scripts/test-support/isolated-state.mjs`.
- `operon_list_pending_recoveries` and `operon_recover_mutation`: the refusal under `OPERON_MUTATION_ALLOWED_PATH_PREFIXES` carries `reasonCode: operon_recovery_blocked_by_path_scope` and an explicit message (a policy refusal, not an empty list, not retryable), and the tool descriptions say so up front while the allowlist is set. The allowlist is unchanged.
- The proxy returns the honest `OUTCOME_UNKNOWN` receipt, with the `status` tool to call, when it loses the response of any governed apply (note replace, create, move, delete, canvas, Base formula, Base rows), not only text and frontmatter patches. A live `verified` apply that outlasted the SDK's 60 s request timeout surfaced as `MCP backend rejected the request (status=unknown)`.
- The journal's pending-operation listing admits seven projection kinds (it was capped at six) so the new deletion kind appears in `obsidian_list_pending_operations`.
- Keep the creation preflight wire response compatible with strict MCP 3.12–3.14 clients. The new MCP reads and seals the vault binding from Bridge status after matching the creation binding. Expose actionable, content-free reason codes for deferred or unstarted date preparation and the attempt limit; exhausted pre-effect preparation budgets are retryable deferrals, not missing dates.

- Expose closed, non-sensitive error reasons and distinguish missing creation-date preconditions from technical failures.
- Ignore code spans and variable-length backtick or tilde fences when validating wikilinks and fences.
- Bound deferred postflight when observation remains unavailable: a subsequent status records an uncertain result rather than leaving the attempt applying forever.
- Close the late-effect race of lot C: a write held in the Bridge after its lease expired and the journal recorded `outcome_unknown` is now refused at the effect point once the operation is closed (`scripts/test-effect-fence-closure.mjs`, `scripts/test-operation-close-mcp.mjs`). An executor that lost its plan before recording its token never dispatches.
- Keep the FDM date preparation lock only when the preparation may have acted: a `revoked_before_effect` verdict from the Bridge fence releases it immediately with a retryable reason (`date_preparation_not_started`, `date_preparation_fdm_pending` or the original missing-creation refusal); a lock left while the Bridge was unreachable is released at the next plan once the Bridge proves the attempt never started.
- Stop racing FDM's own pending passes: the Bridge waits, before its effect point, until FDM 1.6.0 has nothing pending for the note (new-file window `delayForNewFiles`, debounce, retry, manual or running pass), then re-checks the source; beyond the request budget it refuses with `date_preparation_fdm_pending`.
- Return `nextAction: none` for stable terminal note-create and note-move receipts. Uncertain outcomes retain `status` because a later observation may still reconcile them without redispatching the effect.

- Stop one event from being rewritten for as long as a loop runs: the live API probe borrowed the transport's startup context, so every failed probe reused its request ID and timestamp (7,928 identical lines, 11.8% of `combined.log`, on a production runtime). Identical events of one request inside `MCP_LOG_DEDUPE_WINDOW_MS` now collapse into one line plus a `suppressedRepeats` counter; events of different requests never collapse.

### Security

- Fix the production `npm audit` gate (`--audit-level=high`), which started failing on 2026-10-27 for reasons independent of the code: Zod `<4.6.6` (GHSA-mrhx-c7xc-m3w5, memory exhaustion on oversized constrained collections; no patched 3.x exists). Move `zod` to 4.6.7 and keep the existing business schemas on the unchanged Zod 3 API through the `zod/v3` subpath, so validation behaviour does not change. The nested Zod copies of `@modelcontextprotocol/{client,core,server}` are deduplicated onto 4.6.7.
- Update `openai` to 6.49.0 (its 4.55.0–5.23.2 range depended on the vulnerable Zod; only the embeddings client and a chat-message type are used), `sanitize-html` to 2.18.1 (GHSA-x3q4-9hxx-gx8m, GHSA-374f-7chj-9948, GHSA-cv27-6wvh-8x7j) and `hono` to 4.13.14 (GHSA-5r4p-p66f-jhc7). The token counter now skips non-function (custom) tool calls introduced by the `openai` 6 types.

- The format route uses Obsidian's own serializer, is capability-negotiated and bound to the vault identity. Its dedicated refusal field deliberately returns only a canonical rendering of caller-supplied frontmatter, never parser diagnostics or the note body. This is an explicit, narrowly scoped exception to content-free public error diagnostics.

### Limits

- Administrative closure supports the Note journal families (replace, frontmatter, text, Base rows, create, move). Canvas, Base Formula and asset import keep their own journals and are refused. A Bridge without the effect fence refuses every closure (fail-closed); attempts sent without token need the fence requirement for 10 continuous minutes and are recorded with `priorEffect: unknown`. Whether a historical attempt wrote is never inferred.
- Not covered: the legacy Bases Bridge `bases_create`/`bases_upsert_config` routes (independent plugin, disabled by default) and external roots. Asset import keeps its own segment rule, which does not refuse invisible characters.


## [3.14.0] - 2026-10-23

### Fixed

- Let FDM date a note without a creation property before sealing a protected modification plan; the requested modification still requires `apply`, and the MCP never generates date values.
- Keep templates and FDM-excluded paths undated, including the configured Templater folder. Refuse preparation clearly when no active date manager is available.
- Accept CRLF/LF normalization performed by Obsidian during date preparation, including mixed line endings, and report it in the receipt. Other body or non-date property changes remain conflicts; CAS uses the exact freshly read bytes.

### Changed

- Ship Atomic Write Bridge 0.8.2 with MCP 3.14.0; retain Operon Bridge 0.9.3 and Bases Bridge 1.2.2.

### Security

- Update `follow-redirects` to 1.16.1 to fix credential-header exposure risks during redirects (#123).

### Limits

- Date preparation and template protection are qualified with FDM 1.6.0 only; other date managers are not qualified. An already dispatched FDM command may complete after a timeout: reread before retrying.
- Release preparation only; not published. See the [English](docs/releases/3.14.0.md) and [French](docs/releases/3.14.0.fr.md) release notes.

## [3.13.0] - 2026-10-18

### Added

- Query a Smart Connections built-in model index (`provider_key: transformers`, including the default BGE Micro) through the optional `@huggingface/transformers` package. Query profiles mirror Smart Connections, unknown built-in models are refused, and the model loads on the first query only.

### Security

- Keep `@xenova/transformers` removed; its successor `@huggingface/transformers` 4.3.1 passes npm audit with no known vulnerability.

## [3.12.0] - 2026-10-08

### Local benchmark highlights

- With the qualified optional FDM integration, full combined-edit certification fell from 37.71 s to a 1.52 s median (after n=5); blocking verified apply fell from 37.53 s to 1.54 s, and one existing Base-row apply from 38.00 s to 1.73 s (before n=1, after n=3). Unmodified FDM retains its conservative settlement window.
- Forced Operon snapshot refresh fell from 6.74 s to 5.03 s (n=3 per campaign). Compact terminal receipts used 1,065 instead of 4,217 JSON bytes (~75% fewer; three combined statuses), retaining status and proof digests.
- These local successive measurements are not an SLA. See [method, conditions and limits](docs/governed-performance.md#measured-local-improvements).

### Added

- Add an opt-in `operational` catalog with governed write preference and dedicated read-only `obsidian_get_frontmatter`; `full` retains explicit compatibility.
- Add deferred completion, compact receipts, per-call timing diagnostics, and combined body/frontmatter intentions to the governed write workflow. Final success still requires `committed` and `verified`.
- Add an optional, exact-build-fenced installer with external backup and guarded rollback for the completion add-on. FDM means Frontmatter Date Manager, the plugin that owns automatic note date updates.
- Add a fenced FDM completion adapter and optional FDM 1.6.0 add-on for earlier settlement; installations without the qualified acknowledgement retain the original conservative deadline. Atomic Write Bridge is versioned `0.8.1`.

### Fixed

- Update the MCP SDK client/core/server to 2.3.1, Axios to 1.20.0 and the resolved source-map-js to 1.2.2; production dependencies pass the high-severity audit gate.
- Preserve uncertain post-dispatch outcomes, reject proven pre-dispatch conflicts promptly, and reconcile only authorized YAML representation changes with identical parsed values.
- Avoid statistics/tokenizer work for plain Markdown reads without requested stats; overlap independent Operon snapshot reads while preserving generation and consistency checks.
- Distinguish expired REST/Bridge diagnostic probes from missing services without promoting availability or permissions.

### Documentation

- Document exercised Local REST API 5.4.0 paths and optional shared-identity HTTP quota tuning. Plugin selection and installation-specific limits remain the installer's choice.

## [3.11.0] - 2026-09-30

### Added

- Add opt-in event-assisted vault cache refresh with bounded authenticated Local REST streams, reconnect reconciliation and redacted diagnostics. The ten-minute inventory interval and mutation authorities remain unchanged.
- Add portable image-import policy discovery and optional ChatGPT host-file ingress on the existing governed asset lifecycle. The destination remains explicitly configured and no clipping, arbitrary URL download, directory creation or note insertion is implied.

### Fixed

- Reject undeclared `operon_create_task.task` arguments such as `taskFolder` instead of silently dropping them before routing a creation. Declared `fields` and `properties` maps remain available.

- Apply cache exclusions consistently, report incomplete refreshes, serialize scans and incremental writes, and force content rereads for explicit reconciliation.
- Read only the selected Smart Connections Smart Environment v3 model vectors, preserving other model indexes and the legacy source fallback.
- Route automatic query embedding from the selected model's provider metadata, including Ollama models whose names contain `/`; report Transformers/Xenova as unavailable without querying a different provider.
- Send correctly framed streaming MCP responses so fresh stdio-proxy and HTTP clients can negotiate a session.
- Route existing-task `dateScheduled` changes through Operon's ordinary typed update first and escalate to the additive periodic workflow only when Operon explicitly requires Daily/Weekly parent realignment, avoiding false `Operon unavailable` failures for ordinary scheduling.

### Changed

- Clarify legacy-only `targetFolder`, configured official file-task destinations, and recovery refusals under a path allowlist without changing mutation permissions.
- Align the public task-governor skill with existing cold capability negotiation and document native Operon journal failures, including the confirmed long-path limit tracked upstream.

## [3.10.0] - 2026-09-23

### Added

- Document the direct ChatGPT path through the official OpenAI Secure MCP Tunnel, including the required app refresh and new-conversation check after a tool-surface upgrade.
- Add a Windows installer for the official `openai/tunnel-client` release that verifies `SHA256SUMS.txt` and the binary-reported version, removing any need to copy the tunnel executable from another desktop application.
- Add opt-in dual-era MCP serving for legacy clients and `2026-07-28` clients through the SDK v2 stdio, HTTP and stdio-proxy transports. Legacy profiles, tool names and mutation boundaries remain available.
- Publish explicitly configured Agent Skills as complete, read-only manifests and resources through `io.modelcontextprotocol/skills` on the modern protocol. Files remain subject to ExternalRoots confinement and policy; scripts are never executed by the server.

### Fixed

- Correct recursive note listing and content-search case, regex, counts and pagination across live and cached backends. Distinguish configured semantic embedding from a recently successful query, with redacted stage diagnostics.
- Keep unexplained note-creation outcomes uncertain and prevent blind mutation replay after a lost response; retain the VNext Reliability P0 end-to-end benchmark and privacy gates across both MCP eras.
- Keep the Operon REST bridge responsive while the Obsidian window is hidden by holding a bounded background-execution lease for its mounted routes.

### Limits

- Native Skills over MCP requires a host that negotiates `2026-07-28` and implements the extension. The observed ChatGPT Secure host negotiated `2025-11-25`; ordinary external file reads are not native Skills activation.
- Semantic cache refresh can make a first query slow after source changes. The current release does not change its loading strategy.


## [3.9.1] - 2026-09-21

### Changed

- Certify official Operon `3.9.3` against Developer API V1 with Optimike Operon Bridge `0.9.3` after the exact-SHA Pilot 2 gate passed native preview/apply, idempotent replay, stale-revision rejection, typed-media postflight, exact fixture restoration and zero pending recovery.
- Keep later non-denied Operon versions provisional and preserve every live contract, capability, schema, health, index, write-policy and recovery gate.

### Security

- Keep periodic destructive certification explicitly out of scope while the public periodic plan omits pre-apply task-source path projection; the runtime tools remain gated and no blind mutation retry is introduced.

## [3.9.0] - 2026-09-21

### Added

- Add bounded read-only native note-link observations; cache uncertainty and incomplete coverage remain explicit.
- Add a three-tool governed native Markdown move lifecycle with a separate bounded graph postflight; no global graph transaction or blind replay.
- Add absent-only durable note creation with protected-key enforcement, exclusive writes and qualified automatic-date reconciliation; observed state does not establish authorship or indexing.
- Add a three-tool property patch for one existing Markdown Base row, reusing the note journal/CAS and a sealed supported-filter selection. No implicit file insert/delete or multi-target atomicity.
- Add cross-platform repository and standalone-Bridge gates, packaging checks, a measured-trigger roadmap and an ordered local qualification protocol.

### Fixed

- Reconnect the stdio proxy exactly once after an expired HTTP MCP session while preserving ordinary `NOT_FOUND` behavior and never replaying an uncertain mutation.
- Allow qualified Bridge-managed automatic timestamps during durable creation while continuing to reject the same protected keys when supplied by the caller.

### Security

- Refresh the production dependency lock to Hono 4.13.8 and js-yaml 4.3.2; preserve the separately deployed M1 reconnect fix during final local promotion.

## [3.8.2] - 2026-09-03

### Changed

- The provisional live target is now official Operon `3.6.2` with Operon CLI
  `1.2.0`, Local REST API `5.1.0`, and Bridge `0.9.2`. The Developer API V1
  boundary remains unchanged.
- The destructive Pilot 2 behavior canary now proves Operon's canonical
  multi-source sealed-plan ordering fix with a relationship mutation spanning
  two Markdown sources, followed by byte-exact fixture restoration.
- Operon behavior smoke tests default to `3.6.2`; no product-version write
  allowlist or second mutation path was introduced.
- Production dependency locks now include the patched `fast-uri`, `qs`, and
  `sanitize-html` releases required by the release audit gate.

## [3.8.1] - 2026-08-31

### Changed

- Strict P6 rescoring now keeps `verifierSha` distinct from the historical
  `candidateSha`, rebuilds the candidate in a clean detached worktree, and
  binds the report to the original evidence plus rebuilt artifact and public
  surface hashes. Optional release-candidate parity refuses inherited P6
  evidence when any `tools/list` surface changes.
- The provisional live target is now official Operon `3.6.1` with Operon CLI
  `1.2.0`, Local REST API `5.1.0`, and Bridge `0.9.2`. The Developer API V1
  boundary is unchanged; Pilot 2 additionally verifies the repaired explicit
  reapproval path for recoverably suspended grants.

### Security

- The Operon Bridge now distinguishes absent, valid and unsafe persisted
  mutation journals. A present malformed or ambiguous journal is preserved and
  latches every mutation and recovery route before reservation or native
  dispatch, while reads and pending-recovery inspection remain available with
  a stable value-free diagnostic.

## [3.8.0] - 2026-08-31

### Added

- The 31-case tool-routing baseline now lives in a versioned corpus with
  expected registry families and clarification rules. Reproducible JSONL traces
  bind results to the corpus hash, exact Git commit, harness, model
  configuration, runtime, profile, fixture and run index.
- The deterministic offline scorer measures exact and family-level routing,
  forbidden calls, clarification safety, harness-proven success, unnecessary
  calls and actual `tools/list` schema exposure. A provider-neutral, data-only
  judge rubric covers only residual response quality.
- The canonical 81-name cross-runtime registry is exported as a classified,
  versioned catalogue, and a read-only live probe measures canonical UTF-8
  schema bytes for all four profiles without opening the user's journals.

### Changed

- `standard`, `authoring`, `tasks` and `full` remain unchanged. Current evidence
  does not justify a 60-tool combined profile, a tool removal or a new full-only
  migration. Future incompatible removals require a major release, documented
  migration and a replacement proven across the affected runtimes.

### Validation

- P6 CI validates corpus, traces, scorer fixtures, catalogue exhaustiveness,
  schema measurement, profile compilation, routing documentation and package
  contents on Windows and Linux. Probabilistic model runs remain evidence, not
  an uncalibrated CI gate.

## [3.7.0] - 2026-08-31

### Added

- `obsidian_list_pending_operations` provides a read-only, paginated cockpit
  for governed Note, Frontmatter, Base Formula, Canvas and Text Patch receipts
  whose durable state is `planned`, `applying` or `outcome_unknown`.
- Each row returns only the domain operation kind, its exact opaque `planRef`,
  durable state, timestamps, bounded age and `apply | status | recover` next
  action. Paths, keys, content, hashes, backend bindings and journal details are
  never projected.

### Security

- The cockpit reads only the three journals already owned by the current live
  runtime and never scans another backend/profile namespace. Its SQL projection
  does not load private `payload_json` in JavaScript and listing performs no
  backend call, lease sweep, purge, transition, apply or recovery.
- Stable terminal receipts remain excluded even while retained for replay.
  Operon and diagnostic external-move inventories retain their independent
  authorities.

### Validation

- Deterministic fixtures cover global keyset pagination, equal timestamps, all
  five families, stable-terminal exclusion, privacy sentinels, journal
  isolation/closure, no-write inspection, real stdio MCP and multiple HTTP MCP
  sessions.

## [3.6.0] - 2026-08-31

### Added

- `obsidian_text_patch_plan/apply/status/recover` provides the first public
  governed body-only Markdown patch surface. It supports bounded append,
  prepend and literal replacement while reusing the existing Atomic Write CAS,
  journal, idempotency, status and recovery authority.
- The P4 compiler seals ordered, step-local authorized ranges and hashes,
  preserves frontmatter and line endings byte for byte, and refuses regex,
  ambiguous paths, note creation and Markdown/Operon task lines.

### Changed

- Curated live `standard` and `authoring` profiles prefer the complete governed
  text-patch quartet and hide direct note-update/search-replace routes. `full`,
  headless fallback and incomplete-quartet registration retain those direct
  compatibility paths.

### Validation

- Deterministic compiler and MCP tests cover LF/CRLF preservation, explicit
  replace-all intent, stale CAS, concurrent clients, lost responses, recovery,
  idempotent replay, empty notes, task-line boundaries and secret redaction.
- The exact-candidate Pilot 2 gate exercises append, prepend, literal replace,
  stale conflict and dynamic modified-time settlement, then restores the note
  and supported date-plugin state exactly through the attested Atomic Write
  binding.

## [3.5.0] - 2026-08-31

### Added

- A single exact-SHA Bridge bundle now packages the Operon, Atomic Write and
  Bases Bridges with a versioned manifest, per-file SHA-256 digests and a
  strict file allowlist that cannot contain `data.json`.
- The Windows-first installer stages all three Bridges, backs up only managed
  code files outside the vault, preserves plugin settings and unknown files,
  and exposes a fenced manual rollback receipt.

### Changed

- Release packaging now emits one zip, one public manifest and `SHA256SUMS`.
  Installation requires an explicit expected commit and confirmation that
  Obsidian is closed before the first filesystem mutation.

### Validation

- Deterministic tests cover clean install, upgrade, rich Windows paths,
  tampered hashes, extra files, wrong commits, partial failure with automatic
  rollback, abrupt-process recovery through its exact stale lock, resumable
  interrupted rollback, preserved settings and refusal to overwrite
  post-install drift or a live transaction owner. Exact-SHA packaging rejects
  non-ignored untracked inputs, and rollback refuses a plugin root that resolves
  outside the attested vault. Fresh Bridge builds discard all ignored outputs
  from earlier checkouts, and installer-generated backups remain rollbackable
  when a previous managed file is empty.
- A dedicated Windows/Linux workflow builds and verifies the bundle; the live
  gate starts from a closed Pilot 2, upgrades it, waits for bounded lifecycle
  and capability-doctor convergence, rolls back byte for byte while Obsidian
  remains closed, and then reinstalls the exact candidate before restart so
  Operon never observes a transient Bridge downgrade.

## [3.4.0] - 2026-08-30

### Added

- `obsidian_runtime_status` now includes the versioned, read-only
  `capabilityManifest` contract. It distinguishes tool discoverability,
  backend availability and authorization for Local REST, vault reads,
  semantic search, governed Note/Frontmatter/Canvas/Base operations and
  Operon reads/writes, without adding another MCP tool.

### Changed

- Capability probes run concurrently with a bounded 2.5-second request
  timeout. Profile policy, runtime-mode support and concrete runtime
  registration have separate stable reason codes; the doctor never repairs a
  runtime or grants a capability.
- HTTP admission diagnostics expose aggregate counters only. Raw errors,
  paths, URLs, credentials, binding fingerprints, configuration hashes and
  vault/task content remain outside the public manifest.

### Validation

- Deterministic fixtures cover profile hiding, runtime-mode absence, failed
  runtime initialization, cache fallback, missing Operon grants, cold index,
  duplicate identities, incompatible Bridges, admission pressure and privacy.
- The exact tool call is exercised through in-memory MCP and immutable HTTP
  profile routes; bounded Local REST, Atomic Write, Bases and Operon probes are
  verified independently.

## [3.3.0] - 2026-08-30

### Changed

- The Operon, Atomic Write and Bases Bridges now share a permanent Local REST
  lifecycle supervisor. It replaces the former 30-second registration window
  with one bounded recursive retry, detects provider replacement, cleans up the
  old generation and remounts without restarting the MCP.
- Bridge status envelopes expose an additive lifecycle projection. Route
  readiness remains separate from Operon index/grant readiness and from every
  existing write switch; reattachment never enables a mutation.

### Validation

- Deterministic tests cover late startup beyond the former timeout, one-timer
  and no-duplicate invariants, provider replacement, cleanup, failed mounts,
  Bases headless reload and status visibility while Operon is still cold.
- The exact-SHA Pilot 2 gate disables and re-enables Local REST API inside one
  Obsidian process, keeps the same MCP client connected, requires all three
  Bridge generations to advance, and proves unchanged write projections.

## [3.2.0] - 2026-08-30

### Fixed

- Modified-time settlement now proves the legitimate `0 → 1` case where a
  supported date plugin inserts its configured modified property after an
  atomic write. The receipt commits only when one top-level timestamp line is
  inside the sealed execution window and removing that line recreates the
  sealed content byte for byte; all unrelated drift remains
  `outcome_unknown`.
- The Operon live acceptance harness no longer requests optional task-workflow
  grants during read-only pending-recovery inspection, and waits for a bounded
  `operon-live` post-mutation snapshot instead of treating a transient durable
  cache snapshot as a product failure.
- Byte-exact Note and Frontmatter canaries refuse active modified-time writers
  before their first mutation. The dedicated settlement canary now covers both
  an existing timestamp and a previously absent configured property, retains
  structural cleanup diagnostics, and restores the plugin state and original
  SHA-256.
- Operon create and recovery calls now complete runtime, grant and index gates
  before reserving an idempotency key. Only a schema-valid, key-correlated
  version-2 receipt carrying explicit pre-dispatch provenance can release that
  exact reservation. Version-1 receipts are migrated conservatively and never
  inferred safe from `not-ready` payload fields alone; malformed `503`
  responses and post-call ambiguity remain durable for explicit recovery. The
  same replay rule now covers create, adoption, periodic workflows and every
  existing-task mutation family.
- `dateScheduled` is no longer accepted by the generic Operon update tool. The
  public schema, tool descriptions and task-governor profile route every such
  change through `operon_update_periodic_scheduling`, whose additive workflow
  owns periodic parent retain, detach and realign semantics.
- Operon release canaries now rebuild the MCP and Bridge before attestation,
  bind the installed Bridge bundle and manifest to that clean SHA, and recheck
  all hashes immediately before native dispatch. Every planned Markdown source
  is physically validated before apply; missing path projections, junction or
  symlink parents, and hardlinked targets fail before mutation. Offline safety
  fixtures are created from the canonical OS temporary directory so legitimate
  Windows temp aliases do not weaken or falsely trip the strict live-vault
  identity check.

### Changed

- The compatibility target is now official Operon `3.6.0`, Operon
  CLI `1.2.0`, Local REST API `5.1.0` and Optimike Operon Bridge `0.8.3`.
  Operon remains `compatible-provisional`; admission is still based on the
  negotiated Developer API V1 contract, exact grants, schemas, health, index
  readiness and recovery support rather than a product-version allowlist.

### Validation

- Release admission requires an exact-SHA run in the disposable Pilot 2 vault
  after rebuilding the MCP and Bridge from the clean candidate. The gate covers
  Operon, modified-time settlement with the configured property initially
  absent, governed Frontmatter, governed Base formulas and governed Canvas
  graphs; it must prove startup-order recovery on the same MCP connection,
  grant-on-first-use, replay, stale conflict, concurrency, response loss,
  recovery inspection, zero index validation and restored plugin settings.
- A separate Operon `3.6.0` behavior gate historically exercised a blocked task
  receiving a Scheduled Date through the periodic workflow without losing
  `blockedBy` or its inverse `blocking` edge, then removed every run-owned
  periodic artifact and restored the fixture plus complete Markdown inventory
  exactly. This working-tree apply is historical/diagnostic evidence only, not
  exact-candidate release evidence; the exact-SHA canary does not repeat it and
  skips periodic apply under `public_task_source_projection_unavailable`.
- The exact-SHA release canary performs periodic preview and exact-grant
  negotiation but skips periodic applies because the public Task Workflow plan
  is metadata-only and exposes no pre-apply task-source path. The stable reason
  is `public_task_source_projection_unavailable`. This is a destructive-canary
  containment/certification boundary, not a runtime tool disablement; working-
  tree periodic runs remain historical/diagnostic and do not certify the final
  SHA. Core startup, adoption, media, Frontmatter Date Manager, idempotence and
  restoration gates remain mandatory. Upstream public path projection is a
  nonblocking follow-up; no full periodic certification is claimed.

### Security

- External move is now fail-closed on every platform: scan, plan and status
  remain diagnostic, while apply, rollback and automatic mutating recovery
  return the stable `native_handle_relative_mutation_unavailable` reason. The
  former write gates cannot override that boundary; path-redacted receipts,
  private journal evidence, binding/session checks and exact-CAS proof remain
  preserved for a future audited native primitive.

- Canonicalized MCP and Bridge error envelopes now expose only closed error
  codes, stable public messages and allowlisted diagnostics. Request-scoped
  UUIDs remain correlable across MCP/backend observations, while caller input
  and backend responses are excluded from cleartext logs. Caller-derived
  correlation values use a per-process HMAC fingerprint; recovery diagnostics
  are limited to schema-validated IDs, references, digests and closed codes.
  Batch-item failures may retain their ordinal and the exact validated
  vault-relative request path already supplied by the caller, but never an
  untrusted Bridge/backend path, an absolute path or backend error text. The
  privacy contract is tested on Linux and Windows, including the Bases, Operon
  and Atomic Write Bridge checks in CI. `@modelcontextprotocol/sdk` is pinned
  exactly to `1.30.0`; CI rejects drift while the ultimate SDK error fallback
  relies on its private `createToolError` hook.

## [3.1.1] - 2026-08-25

### Fixed

- Removed the duplicate product-version allowlist from Operon Developer API V1
  mutations. Non-denied future releases now remain writable when the negotiated
  V1 contract, exact capabilities, response schemas, live health, settled index
  and recovery support validate; malformed contracts and missing capabilities
  still fail closed.
- Added regression coverage proving that a future contract-compatible Operon
  release projects read-write capabilities while an invalid or incomplete
  runtime remains read-only.

### Changed

- Current live target: Operon `3.5.3`, Operon CLI `1.2.0` and Optimike Operon
  Bridge `0.8.1`.

## [3.1.0] - 2026-08-24

### Added

- Official Operon task adoption through the exact additive
  `tasks.adopt.preview` / `tasks.adopt.apply` grant pair. The MCP applies only
  Operon's opaque sealed plan and recovers only that same plan; it never falls
  back to a Markdown rewrite.
- Capability-gated Daily and Weekly Note tools:
  `operon_create_periodic_task` lets Operon own periodic routing and
  `operon_update_periodic_scheduling` lets it retain, detach or realign a task
  without moving the source Markdown.
- Typed Task Type and Task Image scalar fields plus lossless ordered Task
  Gallery arrays. The derived `__taskDataType` field remains read-only.

### Changed

- Candidate compatibility target: Operon `3.5.2`, Operon CLI `1.2.0` and
  Optimike Operon Bridge `0.8.0`. The patched acceptance candidate passed the
  complete live Desktop canary on 2026-08-24 with exact restoration and no
  pending recovery. The official Operon artifact remains
  `compatible-provisional` until upstream PRs `#182`, `#183` and `#184` ship
  and that stock release passes the same gate.
- The Operon contract now contains 25 tools. Live `tasks` contains 33 tools and
  live `full` contains 72; `standard` and `authoring` remain unchanged.

### Security

- Optional task-workflow grants are negotiated independently. A missing or
  denied adoption/periodic grant disables only its dependent tool and never
  invalidates established core reads or authorizes a broader fallback.

## [3.0.1] - 2026-08-23

### Fixed

- The stdio proxy no longer treats an HTTP application outcome such as
  backpressure `503` or an ordinary `404` as a broken shared transport. One
  rejected call therefore cannot close admitted sibling calls.
- Backend session rotation is now single-flight and generation-aware. Retired
  generations drain for a bounded interval, stale tool annotations cannot
  overwrite the active generation, and shutdown closes every tracked client.
- Network retry is limited to one call whose backend annotation proves
  `readOnlyHint: true` on both the exact failed generation and the exact
  replacement generation. Mutations are never replayed after an ambiguous
  network failure and return `backend_outcome_unknown` for explicit
  reconciliation.

### Added

- Deterministic Windows/Linux CI coverage for `8` admitted calls plus `2`
  admission failures, ordinary application `404`, concurrent session
  invalidation, stale tool metadata, bounded drain, one read-only replay and
  mutation non-replay.
- A redacted live stdio backpressure canary and profile diagnostics that
  distinguish Operon hidden by `standard` from an unavailable Desktop Bridge.
- The live canary requires an already tracked backend, validates the exact
  admission payload and fails closed instead of auto-spawning an unowned
  detached process.

## [3.0.0] - 2026-08-18

### Removed

- Removed the `smart_search` and `smart-search` compatibility aliases. Semantic
  search now has one registered MCP name: `smart_semantic_search`.

### Changed

- An unspecified stdio profile now selects `standard` instead of `full`.
- The unqualified HTTP `/mcp` route now selects `standard`; `/mcp/full` remains
  available as the explicit complete active-runtime surface.
- Full live/hybrid registration is now 70 tools, while the default `standard`
  live/hybrid surface remains 19 tools.

### Migration

- Replace every `smart_search` or `smart-search` call with
  `smart_semantic_search`.
- Clients that depended on implicit access to administration, external-root or
  specialized tools must explicitly select `full` with
  `MCP_TOOL_PROFILE=full`, `--tool-profile full`, or `/mcp/full`.

## [2.10.0] - 2026-08-18

### Added

- One canonical registry describes every MCP tool name, family, lifecycle,
  runtime requirement and static dependency across live, hybrid and headless
  modes.
- Portable `standard`, `authoring`, `tasks` and `full` tool profiles can be
  selected through `MCP_TOOL_PROFILE`, `--tool-profile`, per-client stdio
  proxy configuration, or the `/mcp/{profile}` HTTP routes.
- A 31-case harness-neutral routing corpus and JSONL scorer measure first-tool
  accuracy, forbidden calls, success, per-case minimum call counts, latency and
  token use without publishing fabricated model scores.

### Changed

- The 2.x default remains `full`, preserving the existing client surface.
  `standard` exposes 19 tools, `authoring` 30, and live `tasks` 31; snapshot
  task profiles retain only snapshot-safe Operon reads.
- `smart_semantic_search` is the sole semantic-search name taught by routing
  documentation and exposed outside `full`. The deprecated `smart_search` and
  `smart-search` aliases remain physically available only in `full` until the
  planned 3.0 removal.
- Governed `plan` / `apply` / `status` / `recover` families become visible
  atomically only when their complete quartet is registered. A direct fallback
  remains available while a governed family is incomplete.
- `bases_upsert_config` remains a full-only whole-Base compatibility operation;
  it is not exposed as an authoring or formula fallback.

### Security

- Tool visibility remains separate from write authorization. Profiles do not
  weaken write policy, scope, Bridge gates, CAS, idempotency, confirmation or
  durable recovery authority.
- Hidden tools are rejected on direct `tools/call`, not merely omitted from
  `tools/list`. HTTP sessions are bound to both verified identity and their
  selected profile, preventing cross-route session reuse.
- The byte-exact atomic-note canary now refuses before mutation for every
  advertised active modified-time writer, including protection-only and
  unsupported configurations. Modified-time settlement remains a separate,
  bounded live gate.

### Validation

- The exact feature head `c5e0ef0a4c` passed 27/27 P0-P4, Operon Bridge and
  Runtime checks plus an exact-head Codex Review with no major issue.
- Two live Obsidian Desktop canaries passed in the disposable Operon Bridge
  pilot vault: bounded modified-time settlement with lost-response recovery,
  and the `standard` profile's byte-exact governed note lifecycle with exact
  restoration. The active modified-time preflight also proved no mutation.
- Post-merge `main` passed all 13 Runtime jobs on
  `2d227d86d83f505a4e8da87f1a9ed9fad409fce3`.

## [2.9.0] - 2026-08-17

### Added

- Governed JSON Canvas P3 surface:
  `obsidian_canvas_patch_plan`, `obsidian_canvas_patch_apply`,
  `obsidian_canvas_patch_status`, and `obsidian_canvas_patch_recover`.
- Atomic Write Bridge `0.4.0` adds an independent default-off Canvas write
  gate, typed read/CAS routes, vault binding, SHA-256 compare-and-swap inside
  `Vault.process`, and JSON Canvas 1.0 graph validation.
- The MCP routing guide is now exposed as the canonical
  `optimike://guides/tool-routing` resource over stdio and HTTP.

### Changed

- Tool descriptions and routing documentation now direct governed note,
  Frontmatter, Base, Canvas, and Operon mutations to their canonical lifecycle
  while keeping direct helpers as explicit compatibility paths.
- Canvas node and edge intentions project over the shared durable operation
  runtime; no generic public `operation_*` API is introduced.

### Security

- Planning and CAS reject malformed standard JSON Canvas fields, dangling
  edges, duplicate or ambiguous entity histories, padded/non-canonical paths,
  sources or projections above 5 MiB, and projected effects above the active
  guarded policy before any durable write is admitted.
- Localized edge deletion preserves untouched JSON literals and each surviving
  edge's original adjacent separator instead of reparsing or globally
  normalizing unknown values.

### Validation

- The governed Canvas feature head passed 19 Windows/Linux PR checks and an
  independent hostile contract audit. The exact release candidate passed its
  15 triggered checks and the live Operon Bridge pilot-vault canary. The
  canary proved no-write planning, invalid-graph rejection, exact-plan recovery
  after a pre-dispatch interruption, post-write lost-response reconciliation,
  idempotent replay, stale-plan conflict, and exact restoration of the original
  Canvas SHA-256.

## [2.8.3] - 2026-08-17

### Fixed

- Governed note and Frontmatter writes now derive the configured creation,
  modification and last-viewed property names from supported active Obsidian
  date plugins instead of assuming `création` and `modification`.
- A successful CAS now waits for the plugin-advertised bounded observation
  delay and re-reads the note before committing its receipt, covering deferred
  timestamp writes even when the original CAS response was received normally.
- The observation window now starts at the durable post-CAS boundary rather
  than at preflight, and concurrent status/recovery cannot commit either a
  sealed or partial settlement proof before the longest configured delay ends.

### Security

- Creation and last-viewed properties are protected but never ignored during
  reconciliation. An active creation property must already exist before a plan
  is admitted.
- Unsupported multi-effect date-plugin configurations fail closed. In
  particular, Frontmatter Date Manager update counters, post-update commands,
  inversion repair, numeric values, forced timezones and excessive delays are
  never treated as a one-line timestamp settlement.
- Legacy settlement advertisements without an explicit bounded delay fail
  closed; active date integrations require Atomic Write Bridge 0.3.0 or later,
  and legacy non-terminal receipts without a sealed delay remain unrecoverable
  rather than guessing a zero wait.
- Active creation, modification or last-viewed properties whose configured
  names cannot be represented as source-stable plain YAML keys are now reported
  explicitly by plugin and role and rejected before CAS instead of disappearing
  from the protection contract.

### Changed

- Atomic Write Bridge `0.3.0` exposes additive date-property protection and a
  bounded settlement observation delay. Static
  `MCP_PROTECTED_FRONTMATTER_KEYS` remains an additive policy for custom or
  unsupported fields, not a duplicate configuration requirement.

### Validation

- Deterministic Bridge and real stdio MCP tests cover custom property names,
  last-viewed protection, missing creation fields, apply-time configuration
  changes, invalid active names, shared-property plugins, unsafe FDM options and delayed settlement
  after a successful CAS response. Concurrent observers are also proven unable
  to terminalize either the sealed hash or an early timestamp settlement before
  that delay expires, even when preflight itself outlasts the delay.

## [2.8.2] - 2026-08-17

### Fixed

- Governed Markdown-note and frontmatter reconciliation now accepts the one
  strictly bounded `modification`-style timestamp update that a supported
  Obsidian date plugin can apply immediately after the sealed write. Lost
  responses no longer become false `outcome_unknown` receipts when that is the
  only observed difference.

### Changed

- Atomic Write Bridge `0.2.0` reports active supported modified-time
  integrations and the host UTC offset so the MCP can seal an exact settlement
  policy with each plan.

### Security

- Modified-time settlement does not weaken pre-effect CAS: the permitted key
  must also be protected by MCP policy, exactly one canonical monotonic YAML
  line may advance inside the real apply window (at most five minutes), and
  restoring that line must make the observed note byte-identical to the sealed
  target. Every other drift remains uncertain or conflicting.

### Validation

- The dedicated Operon Bridge pilot vault passed the release canary with
  Frontmatter Date Manager `1.2.1` at both supported minute and second
  resolutions: two successful CAS responses and their first reconciliation
  reads were deliberately lost, timestamp-only settlement reconciled to
  `committed`, additional body drift remained `outcome_unknown`, and the
  disposable note was restored to its exact original SHA-256.

## [2.8.1] - 2026-08-15

### Fixed

- The Atomic Note live canary now respects the runtime log-directory boundary,
  announces its transient log path before connecting, and keeps retained
  recovery metadata aligned if those logs are moved after a failed restore.

## [2.8.0] - 2026-08-15

### Added

- Governed source-preserving Base formula P2 surface:
  `bases_formula_patch_plan`, `bases_formula_patch_apply`,
  `bases_formula_patch_status`, and `bases_formula_patch_recover`.
- Bases Bridge Atomic V1 with vault binding, exact SHA-256 CAS through
  `Vault.process`, an independent default-off write gate, deterministic
  Windows/Linux gates, and a live pilot-vault canary on a disposable exact copy
  of `PROJETS.base`.

### Changed

- The proven durable operation journal and concurrency fencing now serve a
  second typed backend through an internal atomic-resource profile. No generic
  public `operation_*` surface is introduced.
- Legacy whole-file Base config/create effects are disabled by default and
  require an explicit compatibility toggle; validation-only requests remain
  available.

### Security

- Named formula set/delete preserves every byte outside authorized source
  ranges and fails closed on ambiguous YAML, aliases, tags, merge keys,
  duplicate/case-colliding names, mixed line endings and final-formula delete.
- Parsed YAML node ranges fence formula ownership, including block-scalar
  content that resembles comments or blank trivia. Governed state-changing
  HTTP calls use mutation backpressure by default.
- The live pilot proved no-write planning, apply/status, replay, stale-plan
  conflict and exact final SHA restoration in the dedicated Operon Bridge test
  vault.

## [2.7.0] - 2026-08-14

### Added

- Governed source-preserving Frontmatter P1 surface:
  `obsidian_frontmatter_patch_plan`, `obsidian_frontmatter_patch_apply`,
  `obsidian_frontmatter_patch_status`, and
  `obsidian_frontmatter_patch_recover`.
- Executable authority/admission model, conservative top-level YAML compiler,
  real stdio and HTTP multi-session gates, and a fail-closed live Obsidian
  canary with exact backup/restoration.

### Changed

- Frontmatter intentions compile into complete Markdown candidates and reuse the
  released P0 journal, leases, attempt fencing, CAS, receipts, status, and
  exact-plan recovery. No second transaction engine or generic public
  `operation_*` surface is introduced.
- P0 accepts optional internal projection metadata and expected source proof
  while preserving direct note-replacement digest semantics.

### Security

- Every byte outside explicitly authorized top-level Frontmatter entry ranges
  remains unchanged. Ambiguous YAML and comment ownership fail closed; cache
  state is never an admission or mutation authority.

## [2.6.0] - 2026-08-14

### Added

- Public governed atomic replacement for one existing Markdown note through
  `obsidian_note_replace_plan`, `obsidian_note_replace_apply`,
  `obsidian_note_replace_status`, and `obsidian_note_replace_recover`.
- Real MCP integration coverage using the compiled server, the SDK stdio client,
  and a controlled Atomic Write boundary, including idempotent replay,
  lost-response reconciliation, process restart, concurrent apply/recover,
  stale CAS, protected frontmatter, current-policy revalidation, and sealed
  content redaction.
- Real Streamable HTTP coverage proving that one sealed plan remains authoritative
  across three independently created MCP sessions while producing exactly one
  backend CAS and closing the shared journal cleanly at process shutdown.
- Fail-closed live Obsidian canary with an explicit disposable note, durable
  pre-mutation backup, direct Bridge CAS-conflict proof, replay, status,
  deterministic conflict, restoration, and a redacted evidence record.

### Changed

- The existing 2.5 note-replacement adapter and journal now live in one
  process-wide application service shared by stdio and every HTTP MCP session;
  no session opens a competing SQLite authority or a second REST client.
- Planning validates protected frontmatter and conservative Obsidian Markdown
  against the same Bridge read that seals the before hash. Apply and recover
  revalidate the current MCP write policy before any possible effect.
- The live operator canary passed on 2026-08-14 with exact restoration of the
  disposable note. Package and lockfile now identify the stabilized `2.6.0`
  release. No generic public `operation_*` surface is part of this release.

## [2.5.0] - 2026-08-13

### Added

- Bundled Atomic Write Bridge with a default-off write gate and an Obsidian
  `Vault.process` SHA-256 compare-and-replace route for existing Markdown notes.
- Second common-operation-runtime adapter for atomic note replacement, with a
  private SQLite journal, sealed plan binding, terminal retention, idempotent
  replay, conflict proof, lost-response reconciliation and exact-plan recovery.

- Operon `3.2.1` / CLI `1.1.0` compatibility through Bridge `0.6.0`, retaining
  explicit `3.2.0` support and including
  native saved-filter execution via the additive `tasks.filter-query` grant and
  opaque pagination.
- Regression coverage proving that a pending filter grant cannot hide already
  approved core reads or mutations.
- Saved-filter pagination and Bridge HTTP error mapping coverage, preserving
  typed `404`/`422` failures instead of reporting generic internal errors.
- Contract-negotiated Operon compatibility: unknown releases such as `3.3.0`
  receive version/accessor admission as `compatible-provisional` when they are
  not denied and expose `getDeveloperApiV1()`. Actual use still requires a
  valid `developerApi` status, top-level `ok`, `index.ready`, and the exact
  advertised capability.
- Complete live acceptance of Operon `3.3.0` with Bridge `0.7.0`: persisted
  grants, bounded startup retry, governed apply/replay/conflict/postflight,
  thirty tasks, zero validation violations and zero pending recoveries.
- Common governed operation runtime contract with `plan`, `apply`, `status`,
  durable receipts and exact-plan `recover`, proven first through the existing
  `external_move` transaction and disposable restart fixtures.

### Changed

- Saved-filter documentation now distinguishes execution from catalog
  discovery: Operon 3.2 requires an exact caller-supplied `filterSetId` because
  its official Developer API does not list the saved-filter catalog.
- ÉLYSIA Task Gouverneur active skill `2.2` and distributed profile skill
  `1.3.0` align with the 3.2 capability boundary. Adoption remains unavailable
  without a Markdown or CLI fallback.
- Optimike Operon Bridge `0.7.0` no longer blocks all users on an unknown Operon
  product version when the negotiated Developer API contract remains valid;
  malformed or unavailable contracts still fail closed.
- Transient Operon startup states are retried for a bounded window before the
  Bridge reports structured unavailability.
- Compensated terminal `external_move` plans reject delayed apply retries and
  cannot be reactivated after rollback.

## [2.4.0] - 2026-08-09

### Added

- ÉLYSIA Task Gouverneur `1.2.0`, aligned with the complete 23-tool Operon
  surface, capability-gated adoption/saved filters, governed relationships and
  recurrence, exact-plan recovery, and the explicit MCP/CLI boundary.

- Bilingual Operon MCP contract and CLI audit documenting the complete 23-tool
  surface, the governed MCP-versus-CLI boundary, stock 3.1.1 capability limits,
  and the completed relationship and recurrence acceptance evidence.

- Six bounded, read-only Operon 3.1.1 Developer API tools for native
  diagnostics, ranked finder, entity resolution, relationships, context packs,
  and timer state; no CLI passthrough or new mutation class is exposed.

- Official Operon 3.1.1 Developer API V1 adapter coverage for governed task
  reads, typed preview/apply/recovery mutations, stable status identities,
  postflight evidence, and same-plan idempotent replay through the Bridge.
- Explicit compatibility note for stock Operon 3.1.1 versus the patched local
  acceptance build while upstream PRs #135, #137, and #139 are under review.

- Default-deny external document roots with logical root IDs, bounded listing,
  metadata, hashing, UTF-8 reads, and explicit local stdio handoff for clients
  with their own PDF or Office tools.
- Opt-in authenticated HTTP artifact handoff with one-use identity-bound tickets,
  logical provenance, SHA-256 verification, bounded in-memory snapshots, and no
  source-path disclosure.
- Bilingual external-roots setup and operations guides with Windows and Unix
  examples, local and HTTP transport profiles, schema and ticket limits, client
  compatibility, verification, rollback, and troubleshooting.
- Architecture decision record covering direct HTTP profiles, transport-aware
  delivery, the external-mutation hold, threat model, and rollback.
- Local-stdio external reference integrity workflow with
  `external_references_scan`, durable move plan/status, guarded apply and
  rollback for one same-root regular file.
- Canonical adjacent reference identity
  `external-ref:<rootId>::<percent-encoded-relative-path>` for exact repair of
  clickable `file:///` links without turning physical paths into authority.
- Machine-local SQLite move journal, idempotency binding, exact note preimages,
  no-clobber hard-link/unlink file moves, conditional note repairs and
  compensating rollback.
- Bilingual ADR and operator guidance for the external move/repair pilot,
  including HTTP denial and the explicit create/replace/upload/delete/sync
  exclusions.
- ÉLYSIA Tasks profile 1.1 with global Inbox, This Week, bounded Now, Backlog, periodic-note leakage detection, and a P90-J admission gate.
- Public task-governor guidance for distinct dry-run/apply idempotency keys and post-mutation visibility proof.
- Regression coverage for Obsidian wikilink normalization in the Bases Bridge.
- CI coverage and installable package artifacts for both the Bases and Operon Bridges.
- MCP safety annotations for all tool registrations, with regression coverage.
- A production dependency audit gate that fails on high or critical findings.
- Reproducible agentgateway v1.4 transparent-routing harness covering
  Streamable HTTP sessions, identity isolation, bounded overload,
  cancellation, authenticated status and the auxiliary external-handoff
  ticket flow.
- Bilingual OSS gateway audit selecting agentgateway for the first pilot while
  keeping authorization, scopes, CAS, idempotency and rollback in Optimike MCP.
- Generated bilingual SVG explainers for the product overview, documentation
  hub, operations, security, runtime profiles and agent routing, with a
  deterministic generator and visual-contract tests.

### Changed

- The live adapter now requires Local REST API 5.0.2 or later within the
  supported 5.x line and sends native JSON PATCH instructions with typed
  frontmatter values instead of deprecated 1.x PATCH headers.

### Removed

- Removed the obsolete core `/periodic/...` service routes and the
  `periodicNote` target from `obsidian_update_note` and
  `obsidian_search_replace`. Periodic notes must now be addressed through an
  explicit vault-relative path; the optional upstream Periodic Notes API
  extension remains a separate integration.

### Fixed

- Documentation entrypoints now distinguish local stdio, authenticated loopback
  HTTP and pilot-only remote HTTP without contradictory stdio-only claims.
- Runtime matrices now describe Operon as a common tool family and restrict
  Canvas, move and admin tools to the modes that actually register them.
- External-root documentation now distinguishes the default read/handoff
  contract from the separately gated local-stdio move/repair transaction.
- README entrypoints now expose the local move/repair exception without
  presenting HTTP handoff or external roots as a generic mutation surface.
- The bundled Inspector HTTP example is now explicitly development-only instead
  of presenting an unused JWT secret as authentication.
- HTTP and Inspector launch scripts now use cross-platform Node wrappers.
- Direct HTTP now validates supplied origins, ignores forwarding headers unless a
  trusted proxy is explicit, and uses a deterministic configured port by default.
- Semantic-search tools now declare `openWorldHint: true` because OpenAI can be selected as the query embedder.
- Bases Bridge now evaluates `collection.contains(link(...))` correctly when frontmatter stores Obsidian wikilinks such as `[[Projets]]`.
- Bases Bridge now treats the Bases literal `null` as a missing value instead of the string `"null"`, restoring missing-property filters and dependent formulas.
- Bases Bridge now evaluates bare `file.*`, `note.*`, and `formula.*` truthy references used by negated filters such as `!formula.next_action_ok`.
- Bases Bridge now warns when a requested view does not exist instead of silently returning an unfiltered view result.

### Security

- Added bilingual security and documentation hubs with one authoritative route
  for tools, runtime modes, external roots, deployment posture and ADR status.
- External-root access uses canonical-path confinement, strict include/exclude
  policies, link/junction rejection, handle identity revalidation, and
  path-redacted responses.
- Local stdio handoff returns a verified process-owned temporary copy instead of
  the source path, with a one-hour TTL, five-minute sweep, 16-file/512-MiB caps,
  stale-owner scavenging, and regression coverage on Linux and Windows.
- HTTP handoff remains disabled by default and requires both the root `handoff`
  capability and a non-development authenticated identity. Tickets are bound to
  the token fingerprint, client ID and subject, are single-use, short-lived and
  absent from URLs and logs.
- HTTP ticket snapshots have independent file, aggregate-memory, count and TTL
  limits, including reservations for requests still buffering. The broker does
  not delete or mutate the local handoff cache owned by `ExternalRootsService`.
- No upload, create, replace, directory/cross-root move, overwrite, delete or
  sync capability is introduced for external roots. The only mutation is an
  opt-in same-root regular-file move through local stdio.
- External move apply and rollback require `MCP_WRITE_MODE=full`,
  `MCP_EXTERNAL_MOVE_ENABLED=true` and the root `move` capability. Ambiguous,
  legacy or historical references block apply.
- The move verifies source size, mtime and SHA-256, requires an absent target
  under an existing real parent, and uses a no-clobber same-volume
  hard-link/unlink sequence.
- Exact note repairs use SHA-256 preconditions in `headless-filesystem` on a
  copied or dedicated vault. Live apply fails closed because Local REST API
  4.1.7 does not enforce `If-Match` on whole-note writes. Direct HTTP refuses
  scan, plan/status, apply and rollback.
- Marked every legacy MCP tool as read-only, mutating, maintenance, or destructive for approval-aware clients.
- Moved MCP Inspector to development dependencies and updated `fast-uri` to a patched release, removing the high-severity production audit finding.

## [2.3.0] - 2026-07-21

### Added

- Thirteen Operon MCP tools for live configuration, indexed reads, native saved-filter queries, validation, adoption, creation, update, workflow transition, inline/file conversion, and identity-preserving inline relocation.
- Bundled Optimike Operon Bridge \`0.3.0\`, exposing a versioned REST contract through Obsidian Local REST API.
- Durable SQLite snapshots and mutation journal with optimistic revisions and idempotency reservations that survive process restarts.
- Stable pipeline/status IDs so French and English UI labels do not become automation identifiers.

### Changed

- Operon apply now requires two explicit operator opt-ins: the Bridge setting and \`OPERON_MUTATIONS_ENABLED=true\` in the MCP runtime.
- Stale Operon snapshots are always read-only, regardless of the capabilities cached while Obsidian was live.
- Mutation results are accepted only after the final indexed task matches the requested fields, status, source, and destination.

### Security

- Operon mutations are dry-run-first, path-scoped, revision-checked, and pass through the central MCP write policy.
- Protected frontmatter keys are refused in every write mode, including \`full\` and dry-run.
- Vault-relative paths reject absolute paths and \`.\`/\`..\` traversal segments.
- No mutation falls back to raw Markdown or private Operon methods.

## [2.2.0] - 2026-05-21

### Added

- `obsidian_validate_format` readonly tool for Obsidian Markdown, `.base`, and JSON Canvas validation.
- `obsidian_manage_canvas` headless filesystem tool for validating, creating, adding text nodes, and connecting JSON Canvas nodes.
- Realistic smoke fixtures for Obsidian Markdown, `.base` formulas/views, and `.canvas` nodes/edges.
- MCP routing guide explaining when to use MCP, Desktop/API, filesystem tools, CLI, and format skills.

### Changed

- Runtime smokes now validate Obsidian-facing formats before and during headless filesystem write coverage.
- Documentation now separates format guidance from execution tools and clarifies what headless validation can and cannot guarantee.

### Security

- Canvas writes are limited to `headless-filesystem`, dry-run by default, structurally validated before write, and use the existing guarded filesystem path safety.

## [2.1.0] - 2026-05-21

### Added

- Dedicated headless server profile assets: `.env.server.example`, vault snapshot helper, long-run validation script, and cross-platform runtime CI workflow.
- `obsidian_admin_filesystem` for dry-run-first archive, batch move, and batch delete operations with per-file preconditions.
- Advanced headless tag operations: local tag audit and guarded tag rename across frontmatter and inline Markdown tags.
- Richer local Bases query filters for equality, arrays, `contains`, `in`, and numeric/date comparisons.

### Changed

- `headless-filesystem` now exposes explicit filesystem admin features while keeping Desktop/UI/Bases-engine parity out of scope.
- Package contents now include server docs, examples, and operational scripts for backend deployment validation.

### Security

- Admin filesystem apply paths require `expectedHash` or `expectedMtime`; dry-run remains the default.
- Server validation guidance keeps cache/output outside the synced vault and recommends snapshots before write tests.

## [2.0.7-optimike.2] - 2026-05-21

### Added

- Runtime modes: `live`, `hybrid`, `headless-readonly`, and `headless-guarded`.
- Headless readonly smoke coverage for list, read, search, Tasks, semantic tools, and runtime status.
- Hybrid smoke coverage with and without Local REST API availability.
- Guarded filesystem writes for append/prepend note updates, exact search/replace, and frontmatter set.
- `npm run test:runtime` to run build plus all runtime mode smokes.
- Local Bases fallback for `bases_list`, `bases_get_schema`, and `bases_query` in headless modes.
- `npm run smoke:headless-status` for HTTP health/status monitoring validation.

### Changed

- `OBSIDIAN_API_KEY` is required only in `live` mode.
- Hybrid startup no longer blocks on Local REST API availability.
- Cache readiness is exposed through runtime stats and read/search/task fallbacks wait for readiness before failing.
- Runtime documentation now distinguishes Optimike MCP headless on a synchronized Markdown vault from a full Obsidian Desktop runtime.
- `npm run test:runtime` now includes the HTTP health/status smoke.

### Security

- Guarded filesystem writes reject path traversal and resolved real paths outside the vault root.
- Guarded writes support `expectedHash` and `expectedMtime` preconditions so stale synced-vault writes fail as conflicts.
- Headless guarded mode keeps destructive operations, broad overwrite, delete, and large batch writes out of the default public surface.
- Local Bases fallback treats invalid note frontmatter as empty frontmatter instead of failing a whole-vault query.

## [2.0.7-optimike.1] - 2026-01-18

### Added

- **Rebrand Optimike**: package, CLI, and docs updated for Optimike distribution.
- **Embedder-agnostic alignment**: query embeddings auto-match Smart Connections (.smart-env) model/dimension.
- **Docs**: companion plugin requirements and WSL/Ollama notes.

## [2.0.7] - 2025-06-20

### Changed

- **Package Update**: Fixed README & incremented version to 2.0.7 to ensure the latest changes are reflected in the npm package.

## [2.0.6] - 2025-06-20

### Changed

- **Tool Renaming**: Renamed `obsidian_read_file`, `obsidian_delete_file`, and `obsidian_list_files` to `obsidian_read_note`, `obsidian_delete_note`, and `obsidian_list_notes` respectively. This change improves semantic clarity and aligns the tool names more closely with Obsidian's terminology, reducing ambiguity for AI agents.
- **Dependency Updates**: Updated all dependencies to their latest versions.
- **Documentation Improvements**: Updated `.clinerules` to reflect the new tool names and ensure all documentation is current.

## [2.0.5] - 2025-06-20

### Changed

- **Tool Renaming**: Renamed the `obsidian_update_file` tool to `obsidian_update_note` to avoid conflicts and better reflect its function. During agentic use, LLMs confused this tool with filesystem operations, leading to errors. The new name clarifies that it operates on Obsidian notes specifically.
- **HTTP Transport Refactor**: Restructured the HTTP transport layer for improved clarity and robustness. Authentication logic is now more modular, and a centralized error handler has been implemented.
- **Dependency Updates**: Updated all dependencies to their latest versions.
- **Documentation Improvements**: Enhanced the documentation around installation & MCP Client configuration. Suggested by [@bgheneti](https://github.com/bgheneti) in [PR #14](https://github.com/cyanheads/obsidian-mcp-server/pull/14). Thanks!

## [2.0.4] - 2025-06-13

### Added

- **Recursive File Listing**: The `obsidian_list_files` tool now supports recursive listing of directories with a `recursionDepth` parameter.

### Changed

- **Documentation**:
  - Consolidated tool specifications into `obsidian_mcp_tools_spec.md`.
  - Updated `.clinerules` with a detailed logger implementation example for the agent.
  - Updated the repository's directory tree documentation.

## [2.0.3] - 2025-06-12

### Fixed

- **NPM Package Display**: Explicitly included `README.md`, `LICENSE`, and `CHANGELOG.md` in the `files` array in `package.json` to ensure they are displayed correctly on the npm package page.

## [2.0.2] - 2025-06-12

### Fixed

- **NPM Package Version**: Bad npm package. Bumping to v2.0.2 for publishing.

## [2.0.1] - 2025-06-12

### Added

- **Enhanced Documentation**:
  - Added a warning to the `VaultCacheService` documentation about its potential for high memory usage on large vaults.
  - Added a code comment in `obsidianManageFrontmatterTool` to clarify the regex-based key deletion strategy.

### Changed

- **Improved SSL Handling**: The `OBSIDIAN_VERIFY_SSL` environment variable is now correctly parsed as a boolean, ensuring more reliable SSL verification behavior.
- **API Service Refactoring**: Simplified the `httpsAgent` handling within the `ObsidianRestApiService` to improve code clarity and remove redundant agent creation on each request.

### Fixed

- **Path Import Correction**: Corrected a path import in the `obsidianGlobalSearchTool` to use `node:path/posix` for better cross-platform compatibility.

## [2.0.0] - 2025-06-12

Version 2.0.0 is a complete overhaul of the Obsidian MCP Server, migrating it to my [`cyanheads/mcp-ts-template`](https://github.com/cyanheads/mcp-ts-template). This release introduces a more robust architecture, a streamlined toolset, enhanced security, and significant performance improvements. It is a breaking change from the 1.x series.

### Added

- **New Core Architecture**: The server is now built on the [`cyanheads/mcp-ts-template`](https://github.com/cyanheads/mcp-ts-template), providing a standardized, modular, and maintainable structure.
- **Hono HTTP Transport**: The HTTP transport has been migrated from Express to Hono, offering a more lightweight and performant server.
- **Vault Cache Service**: A new in-memory `VaultCacheService` has been introduced. It caches vault content to improve performance for search operations and provides a resilient fallback if the Obsidian API is temporarily unavailable. It also refreshes periodically.
- **Advanced Authentication**:
  - Added support for **OAuth 2.1** bearer token validation alongside the existing secret key-based JWTs.
  - Introduced `authContext` using `AsyncLocalStorage` for secure, request-scoped access to authentication details.
- **New Tools**:
  - `obsidian_delete_file`: A new tool to permanently delete files from the vault.
  - `obsidian_search_replace`: A powerful new tool to perform search and replace operations with regex support.
- **Enhanced Utilities**:
  - **Request Context**: A robust request context system (`requestContextService`) for improved logging and tracing.
  - **Error Handling**: A centralized `ErrorHandler` for consistent and detailed error reporting.
  - **Async Utilities**: A `retryWithDelay` utility is now used across the application to make API calls more resilient.
- **New Development Scripts**: Added `docs:generate` (for TypeDoc) and `inspect:stdio`/`inspect:http` (for MCP Inspector) to `package.json`.

### Changed

- **Project Structure**: The entire project has been reorganized to align with the [`cyanheads/mcp-ts-template`](https://github.com/cyanheads/mcp-ts-template), improving separation of concerns (e.g., `services`, `mcp-server`, `types-global`).
- **Tool Consolidation and Enhancement**: The toolset has been redesigned for clarity and power:
  - `obsidian_list_files` replaces `obsidian_list_files_in_vault` and `obsidian_list_files_in_dir`, offering more flexible filtering.
  - `obsidian_read_file` replaces `obsidian_get_file_contents` and now supports returning content as structured JSON.
  - `obsidian_update_file` replaces `obsidian_append_content` and `obsidian_update_content` with explicit modes (`append`, `prepend`, `overwrite`).
  - `obsidian_global_search` replaces `obsidian_find_in_file` with added support for path/date filtering and pagination.
  - `obsidian_manage_frontmatter` replaces `obsidian_get_properties` and `obsidian_update_properties` with atomic get/set/delete operations.
  - `obsidian_manage_tags` replaces `obsidian_get_tags` and now manages both frontmatter and inline tags.
- **Configuration Overhaul**: Environment variables have been renamed for consistency and clarity.
  - `OBSIDIAN_BASE_URL` now consolidates protocol, host, and port.
  - New variables like `MCP_TRANSPORT_TYPE`, `MCP_LOG_LEVEL`, and `MCP_AUTH_SECRET_KEY` have been introduced.
- **Dependency Updates**: All dependencies, including the MCP SDK, have been updated to their latest stable versions.
- **Obsidian API Service**: The `ObsidianRestApiService` has been completely refactored into a modular class, providing a typed, resilient, and centralized client for all interactions with the Obsidian Local REST API.

### Removed

- **Removed Tools**: The following tools from version 1.x have been removed and their functionality integrated into the new, more comprehensive tools:
  - `obsidian_list_files_in_vault`
  - `obsidian_list_files_in_dir`
  - `obsidian_get_file_contents`
  - `obsidian_append_content`
  - `obsidian_update_content`
  - `obsidian_find_in_file`
  - `obsidian_complex_search` (path-based searching is now a filter in `obsidian_global_search`)
  - `obsidian_get_tags`
  - `obsidian_get_properties`
  - `obsidian_update_properties`
- **Removed Resources**: The `obsidian://tags` resource has been removed. Tag information is now available through the `obsidian_manage_tags` tool. I may add the resource back in the future if there is demand for it. Please open an issue if you would like to see it return.
- **Old Configuration**: All old, non-prefixed environment variables (e.g., `VERIFY_SSL`, `REQUEST_TIMEOUT`) have been removed in favor of the new, standardized configuration schema.
