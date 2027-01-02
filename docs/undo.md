# Undoing a change

An agent can revert one change it made through this server: an edit, a creation, a deletion, or a rename or move. The previous text comes back byte for byte, and undoing never overwrites something written since.

This does not touch Obsidian's own history (Ctrl+Z) or File Recovery.

## The three tools

| Tool | What it does |
| --- | --- |
| `obsidian_undo_status` | Without `planRef`: the recent changes made through this server, newest first, and whether each one can be undone. With `planRef`: where that undo stands, step by step. Read-only. |
| `obsidian_undo_plan` | Shows what the undo would do, step by step. Writes nothing. Takes the `planRef` of the change, or a `changeRef` from the list. |
| `obsidian_undo_apply` | Carries out the previewed undo. If it stops or the reply is lost, call it again with the same arguments: finished steps are never repeated. |

The preview lists in `affectedPaths` every note the undo moves or writes, and every file that links to a note that goes back, or by a short link to another note of the same name, because Obsidian will repair those links. The rules of your vault and the closed folders apply to all of them. Beyond 50, the answer gives the first 10 and their number in `affectedPathsTotal`; beyond 50 steps, `steps` keeps the notes that move and the steps with something to say, next to `stepsTotal` and `stepsDone`. The lists of notes to look at are always whole: `linksRepairedOnly`, `linksNotRepaired`, `emptyNotesFilled`, `notesLeftEmpty`, `changedSince`, and `sameNamePaths`, given when `affectedPaths` is cut, which names the files that do not link to a moved note but to another one of the same name. The other lists are cut in the same way, with a `Total`.

A preview stays valid for 24 hours. Every step goes through the same governed operations as an ordinary write, with the same checks and the same receipts.

An undo is a change too. To bring the change back (redo), undo the undo: pass its reference as `changeRef` (the `planRef` of the undo, `redoRef` in a refusal, or the `changeRef` of the change of kind `undo` in the list). Each note says again exactly what it said before the undo. When Obsidian had closed in the middle of the move you bring back, this includes the links it had not repaired then; only a note it had left empty is not emptied again.

An undo that was itself undone cannot be called again, even if it was left unfinished: nothing is written, and the refusal (`undo_already_undone`) gives the `changeRef` to preview a new undo.

“Undo that” said twice does not bring the mistake back: once the only change left is an undo, the list answers `ask_person` instead of proposing it. An agent that always takes the first change of the list would go round in circles.

The list marks with `thisConnection` the changes made by the connection that asks. When several changes fit the request, the agent is told to ask the person. A caller whose identity is not verified has no such mark.

## What comes back

| Change | Undoing it |
| --- | --- |
| Edit (`obsidian_text_patch_*`, `obsidian_frontmatter_patch_*`, `obsidian_note_replace_*`, `bases_rows_patch_*`) | The previous text, exactly. |
| Creation (`obsidian_note_create_*`) | The note goes to the trash chosen in Obsidian. Links to it will break; the preview lists the notes that link to it at that moment. A link written between the preview and the undo breaks too, without having been listed. |
| Deletion (`obsidian_note_delete_*`) | The note is written again at its path with its exact text. Its file dates are new, and the copy in the trash stays there. |
| Rename or move (`obsidian_note_move_*`) | The note goes back to its path. The notes whose links Obsidian had rewritten, and those that had a link to the new name before any note had it, get their exact previous text back, as long as nobody changed them since. This includes the comments and spacing Obsidian drops when it repairs a link in the properties. Otherwise their own text is kept, with the links repaired by Obsidian, and `linksRepairedOnly` names them. A comment added to the properties since the move does not survive if Obsidian repairs a link there. |
| Several notes moved behind one plan | The whole batch with its `planRef`, or one note with the `planRef` of its step. Folders created by the move stay. A Canvas that shows the notes gets its paths back, rewritten by Obsidian; it is listed in `linksRepairedOnly` when it is not identical. |

Not covered: Operon tasks, Base files (views, filters, formulas), Canvas files, attachments, tag batches, and the direct tools (`obsidian_update_note`, `obsidian_delete_note` and the like). These writes still appear in the list, marked as impossible to undo, so that "undo what you just did" never points at an older change. A checkbox ticked with `obsidian_text_patch_*` is an edit: it can be undone.

## When it refuses

A refused preview writes nothing.

| Reason | Meaning |
| --- | --- |
| `undo_note_changed` | The note changed since. `laterChanges` names the later changes made through this server; undo those first. |
| `undo_path_taken` | Another note uses the original path. |
| `undo_note_missing` | The note is no longer where the change left it. |
| `undo_folder_missing` | The original folder is gone. Create it again, then preview again. |
| `undo_permission_missing` | A setting is off; the answer names it. |
| `undo_text_expired` | The previous text was erased (age or size limit). |
| `undo_note_too_large` | The deleted note was over 2 MiB: its text was not kept. |
| `undo_not_recorded` | The tool is not covered, or the change predates this feature. |
| `undo_origin_uncertain` | It is not known whether the change was written. Read its own status first. A move that Obsidian was making when it closed can be undone if the note is at its new path, even when someone wrote in it since. If the note there no longer holds every line it had, the refusal gives `path` and `newPath`: ask the person, and if it is that note, move it back with `obsidian_note_move_plan`. Its new text stays. |
| `undo_already_undone` | Already undone, wholly or in part. `redoRef` brings it back. When `planRef` is given too, that undo was started and is not finished: `obsidian_undo_apply` with this `planRef` and any `idempotencyKey` finishes it, also from another conversation. The list marks it `unfinished`. |
| `undo_requires_obsidian` | Obsidian does not answer. The list still works. |
| `undo_bridge_update_required` | Giving a deleted note back needs a newer Atomic Write Bridge. |

The undo of a move has two more refusals: `move_neighborhood_limit` (more than 200 files link to the moved note, or more than 16 with an Atomic Write Bridge before 0.12.0) and `denied_folder` (one of them is in a closed folder). The plan of the move warns of the first one with `undo_will_be_refused`, when links already ask for the new name. It says nothing of the second one, which is only known when the undo is asked.

Undo the most recent change first. If a note that links to the moved one was corrected after the move, undoing the move first works, but that correction can then no longer be undone (`undo_note_changed`): nothing is overwritten.

If a link to a note that goes back is written after the preview, in a file the preview did not list, the undo stops at that note with `move_unannounced_file`. `blockingPath` names the file, which is not touched. When no step is done yet, preview again with a new `idempotencyKey`. When some steps are done, undo this undo, then preview the first one again; or remove the link and call `obsidian_undo_apply` again.

Dates kept up to date by a supported date plugin do not count as a change. When that plugin saves its date, Obsidian writes the whole header of the note again and drops the comments and the spelling of its properties. This does not block an undo either, but the plugin does it again after the undo: the preview warns with `header_reformatted_by_date_plugin`, and the result names these notes in `headersReformatted` instead of counting them in `exactNotes`. A note without a creation date can be undone like any other.

**An empty note gets its text back.** When Obsidian closes while it writes, it can leave a note empty; the person may also have emptied it. Nothing on the disk tells one from the other, and an empty note holds nothing to lose, so the undo puts the kept text back. It always says so: `empty_notes_get_text_back` names these notes in the preview when they are already empty, and `emptyNotesFilled` names them in the final answer. Only a move, an undo or a batch during which Obsidian closed does this. A note that the AI emptied itself through this server stays empty, and `linksRepairedOnly` names it. Any other empty note whose earlier text the server still keeps is left empty and named in `notesLeftEmpty`, with where to look for that text: the person emptied it, or Obsidian closed while an undo or a redo wrote it and that undo or redo was itself undone instead of being finished.

An undo interrupted by a crash can wait up to 30 seconds before it resumes. It resumes only when nothing from the first attempt can still reach the vault. When Obsidian closed during the rename itself, the same call gives each note its kept text back, whatever Obsidian had repaired or not. No link is guessed. In a note that someone changed meanwhile, or that came to cite the moved note later, only a link that leads nowhere and can mean no other note is repaired; when a name is shared, nothing is written and `linksNotRepaired` names the note, to check. One case needs no guess: the stop came before the move repaired the note, someone then wrote in it, and its links were still spelled as in the kept text when the undo began. If the undo makes Obsidian write one of them in full, for another note of the same name, it is spelled again as before. A link to that other note that was already there when the undo began stays: someone may have chosen it. Once every step is done, each note is read again: a note without its kept text is always named, and one with a link that no longer leads where the link of the kept text leads is in `linksNotRepaired`, never in `linksRepairedOnly`. Until they are read again, the undo is not finished: the state stays `in_progress`, and `obsidian_undo_apply` with the same arguments finishes it. While the stop cannot be told apart from a write still on its way, the step stays `uncertain`, and nothing is announced as done: call again once Obsidian answers.

**Someone touched a note between the stop and the next call.** What they did stays, and the undo goes on to its end. `changedSince` names each note changed, renamed or deleted meanwhile: it is left as it is now, and may not have its earlier text. Two notes stop the undo instead, with `undo_note_missing` and `nextAction: ask_person`, because only the person knows where they went:

- the note that has to move. This is also the answer when the note found at its new path no longer holds every line it had: it may be another one. Once the note is at the path of its step again, call `obsidian_undo_apply` again with the same arguments. If the person says that the note at its new path is that one, rewritten, move it back to the path of its step with `obsidian_note_move_plan` first, then preview again as the answer says: its new text stays;
- the note to put in the trash. A deletion is announced as done only when the Bridge confirms it: look in the vault and in the trash, nothing more is left to do.

When the note that has to move was changed since the preview, the step is refused with `undo_note_changed` and `nextAction: plan`: preview again, or, if some steps are done, undo this undo first.

## Permissions

Undoing uses the permissions of what it does:

| To undo | Atomic Write Bridge setting |
| --- | --- |
| An edit | **Allow note edits** |
| A creation | **Allow note deletion**, because undoing it moves the note to the trash. This setting also allows deletions elsewhere in the vault. |
| A deletion | **Allow note creation** |
| A rename or move | **Allow note moves and renames** and **Allow note edits** |

Moving, deleting and giving back a note also need `MCP_WRITE_MODE=full`. If the vault has folder instructions (`AGENTS.md`), they must have been read for every note the undo touches, as for any other write.

When a permission is missing, nothing is changed: the answer names the setting and where to find it. Only you can turn it on.

## Where the previous texts are kept

Before each covered write, the server keeps the text about to be replaced. If it cannot because another program holds the file, the write is refused with `undo_capture_failed` and nothing changes in the vault. A deletion of a note over 2 MiB goes on, and its receipt says that it cannot be undone.

| Setting | Default | Effect |
| --- | --- | --- |
| `MCP_OBSIDIAN_UNDO_RETENTION_DAYS` | `30` | Days a previous text is kept. `0` keeps none, erases those already kept and removes the three tools. |
| `MCP_OBSIDIAN_UNDO_MAX_MB` | `200` | Size limit of the kept texts. The oldest are erased first. |

A setting left empty counts as absent: the default applies.

The texts live in one SQLite file, outside the vault, next to the operation journal: `obsidian-undo-….sqlite`, in `%LOCALAPPDATA%\optimike-obsidian-mcp` on Windows or `~/.local/state/optimike-obsidian-mcp` elsewhere. With a custom `MCP_OBSIDIAN_NOTE_REPLACE_JOURNAL_PATH`, the file takes that name followed by `-undo`. Several servers sharing one journal share this file.

The server prints the exact path on stderr when it starts, and `obsidian_runtime_status` recalls how long the texts are kept (`previousTexts`).

They are compressed, **not encrypted**: whoever can read this file can read the previous version of your notes, including a note you deleted for good, trash emptied. Keep it on this machine, out of synchronized folders and shared backups.

- **Erase everything.** Set the retention to `0` for every server that uses this file, then restart them. Or stop them and delete every file whose name starts with `obsidian-undo-` (or with the name of your journal followed by `-undo`).
- **After an uninstall.** Removing the server from your client, or its npm package, erases nothing: these files stay, and so does the operation journal. Erase them first as above, or delete the folder.
- **Without Obsidian.** Texts kept earlier are not erased by a server started in a headless mode. They leave when a server connected to Obsidian runs again, or when you delete the files.
- **Backups.** Time Machine copies this folder with the rest of your home folder, so a text erased here can remain in an older backup. To leave it out: `tmutil addexclusion ~/.local/state/optimike-obsidian-mcp`. Any other backup of your home folder does the same.

### When the disk is full or the file is damaged

- **Full disk.** Every governed write is refused with `disk_full` when the server can no longer write its own files, undo on or off: nothing was written in the vault. If the disk fills up just after the write, the answer is `disk_full_after_write`, or a receipt that is not finished: free some space, then read the status of the operation. A server cannot start on a full disk; stderr names the cause.
- **Damaged file.** The server opens it again, and if the damage is still there it starts a new file next to it (`….sqlite.r2`). Your write goes through. Its answer and the list carry an `undoNotice`: the changes made before can no longer be undone. The damaged file is erased once its texts are past the retention time, or at the next start when [a folder is closed to the AI](#with-a-folder-closed-to-the-ai). A batch of moves in progress is explained in [native note move](native-note-move-m3.md#several-notes-behind-one-plan).

### With a folder closed to the AI

[`OBSIDIAN_DENIED_FOLDERS`](denied-folders.md) also closes what undo kept.

- **When the server starts with the setting**, it forgets every text, change and plan of these folders. Opening the folder again later does not bring them back: those changes can no longer be undone.
- **The changes of these notes are not listed**, and asking for one gives `undo_not_recorded`, as for a change that was never recorded. A batch or an undo that also touches a closed note can no longer be read or continued.
- **A deleted note that contains `<%` is not given back** (`denied_folders_template_code`): giving it back creates a note, and Templater could run it. Take it out of the trash in Obsidian.
- **A damaged file leaves at once**, not after the retention time, because it may hold texts that the server can no longer find. If another server holds it, this one tries again every hour. The `undoNotice` stays for the retention time. There is then nothing left to repair by hand.
- **This is not a secure erase.** The files are deleted, not overwritten: an SSD, a Time Machine backup or a snapshot can keep an older copy. For a text that must disappear, that copy has to be erased too.

## Where it is available

With Obsidian open (`live`, or `hybrid` while its API answers), in the `standard`, `authoring`, `operational` and `full` profiles. Headless modes keep no previous text and do not offer these tools. In `headless-guarded` and `headless-filesystem`, `obsidian_search_replace` writes directly, without a plan, and cannot be undone.
