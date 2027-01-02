# Closing folders to AI access

French version: [denied-folders.fr.md](denied-folders.fr.md)

Some folders of a vault are not for an AI: a diary, health notes, client files. One line closes them. Name the folders to close: the tools of this server do not show their notes to the AI and do not write in them. It can still check a title or a link that it guesses, or read these notes through another access to your disk.

```text
OBSIDIAN_DENIED_FOLDERS=Diary, Clients/Health
```

- Write each folder from the root of the vault, separated by commas. No quotes around the names, no wildcards. A folder closes everything inside it.
- For a folder whose name contains a comma, write the whole value as a JSON list: `["Clients, old", "Diary"]`. In the simple form, the server refuses to start when a comma could belong to the name of a real folder.
- `OBSIDIAN_VAULT` must also give the vault folder, even when Obsidian is open: the server checks the names against it.
- Restart the server after a change. It then prints `Protection active: 2 folders closed to AI access.`, and `obsidian_runtime_status` says the same: the number, never the names.
- Set the same value on every process that serves this vault: the shared HTTP server, and each stdio proxy in front of it. See [One shared server, several clients](#one-shared-server-several-clients).

**Installed with one sentence** (`npx -y optimike-obsidian-mcp@latest`)? Do not write this variable: use `setup --denied-folders "Diary"`, once per folder. The command checks each name, gives the same list to every AI application, and keeps it after an update. `OBSIDIAN_DENIED_FOLDERS` found in the settings of an application only adds folders, and then the applications may no longer agree. To open a folder again: `setup --reopen-folders "Diary"`, then your click in Obsidian. The names are kept in clear on this computer, outside the vault.

Without the setting, nothing changes. `OBSIDIAN_VAULT_EXCLUDE_PATTERNS` keeps its meaning: it keeps noise out of the scans, and it does not close a note to a direct read or write.

## What an AI gets

- **Answers without the closed notes**: search, lists, links, tasks and the state of the server give none of their text, titles, paths, tags or properties, and do not count them. The exceptions are in [What the setting does not protect](#what-the-setting-does-not-protect). Bases cannot be queried while a folder is closed: see [What stops working](#what-stops-working-while-a-folder-is-closed).
- **A clear refusal** when it asks for the folder itself: `reasonCode: "denied_folder"`. The answer is the same for a note that exists and for one that does not. It does confirm that some folder is closed.
- **No write inside**, and no move into or out of the folder. A plan prepared before the folder was closed can no longer be read, applied or recovered, and the changes made in the folder can no longer be [undone](undo.md#with-a-folder-closed-to-the-ai). Undo then answers only that the change cannot be undone here (`undo_not_recorded`): giving the real reason would reveal that it touched a closed folder.

Letter case, Unicode forms, `..`, backslashes, trailing dots, symbolic links and junctions do not open the folder. On Linux, folders whose names differ only by case are closed together.

### A note that cites a closed note

An open note that contains `[[My diary of May]]` contains that title in its own text. The server returns the text of the note as it is, and adds nothing: the link looks like a link to a note that does not exist. If a title is sensitive, do not write it in an open note.

### One shared server, several clients

The stdio proxy asks the shared server whether it closes folders, and compares:

- **Only the server has the setting**: the proxy refuses every external root that contains the vault or is inside it, and every external root when it does not know the same vault (`EXTERNAL_ROOT_PATH_NOT_ALLOWED`). Other roots still answer.
- **Only the client has it, or the two differ**: the proxy does not start, and says why. If the server changes later, every tool answers `denied_folders_mismatch` until both have the same value. After the [one-sentence installation](getting-started.md#the-short-way-one-sentence-for-your-ai), this happens to the AI sessions already open when you change a list that was not empty: restart your AI applications.

Two servers with different settings can share one cache file (`OBSIDIAN_SHARED_CACHE_DB_PATH`), but should not: the closed one still serves nothing, while the other keeps writing the text of the closed notes in that file, and loses them from its own answers each time the closed one removes them. Give both the same setting, or each its own cache.

## When the setting is wrong

The server does not start, and says why on its error output (`denied_folders_invalid`): a folder that does not exist, a wildcard, a quote, `..`, a disk path, `/` or `.` (the whole vault), an ambiguous comma, a value without any name, or no `OBSIDIAN_VAULT`. It also refuses to start when `MCP_ASSET_FOLDER` is inside a closed folder.

The name of the setting is checked too, by the server and by the stdio proxy. `OBSIDIAN_DENIED_FOLDER`, `OBSIDIAN_DENY_FOLDERS`, `obsidian_denied_folders` or a space after the name could leave the folder open: the server does not start, and gives the right name. A name that does not look like it at all cannot be recognized: [check that the protection is active](#checking-that-the-protection-is-active).

**Folder renamed, moved or deleted while the server runs**: the server can no longer tell which notes were closed. Every tool that reads or writes the vault answers `denied_folder_missing` until you restore the folder, or correct the setting and restart. A note that you move out of the folder yourself becomes an ordinary note. The setting follows the name, not the content: if a new folder takes the old name, even empty, the renamed folder becomes open without a warning.

## What stops working while a folder is closed

Some answers are computed by Obsidian or Operon over the whole vault and cannot be separated. They are refused rather than answered with a leak. A tool that is turned off says so (`denied_folders_tool_off`) and names another one when there is one:

- **Bases cannot be queried**: `bases_query`, `bases_check` and `bases_rows_patch_*`. Obsidian computes the filters, formulas and sorts of a Base on every note, the closed ones included, before this server could remove a row; a result, a count or a warning can then hold what it read there. The AI can still search and read the open notes, read the text of a Base (`bases_get_schema`), edit it, and change the properties of a note. Without Obsidian, `bases_query` answers as before: this server sets the closed notes aside before it computes;
- `obsidian_save_journal_alerts`;
- `operon_query_saved_filter`, `operon_find_tasks`, `operon_resolve_task`, `operon_get_relationships`, `operon_build_context`, `operon_get_timer_state`, `operon_get_diagnostics`, `operon_validate`, `operon_list_pending_recoveries`, `operon_recover_mutation`, `operon_create_periodic_task`, `operon_update_periodic_scheduling`;
- writing a text that contains `<%`, the start of a Templater command (`denied_folders_template_code`): when it is set to run on new notes, this plugin could copy a closed note there. For the same reason, no new file is made from a text of the vault that already holds one: a note moved without Obsidian, an Operon task created from a template, converted to a note or repeated. [Undo](undo.md#with-a-folder-closed-to-the-ai) refuses in the same way to give back a deleted note that contains it;
- reading or listing a hidden folder of the vault (`.obsidian`, `.trash`, `.smart-env`…), external roots included: Obsidian and its plugins keep titles and deleted notes there;
- targeting the active note or a periodic note of Obsidian: name the note by its path;
- moving or deleting an open note that is linked with a closed one, or moving a note to or from a name that another note has when a closed note cites that other one by a short link, or giving one name to two notes in the same batch when a closed note has a link to that name, because Obsidian would rewrite or break the closed note, and changing an Operon task related to a closed one. The refusal is the same when too many notes cite the open one and a closed note is among them, or when more than 1000 do, so that no count tells anything. These refusals reveal that such a link exists, not which note it is;
- creating an Operon task without a destination when the folder configured in Operon is closed: give `targetPath`;
- without Obsidian, every Operon task read, as with any other added exclusion.

## What the setting does not protect

- **An AI that has another way to the disk.** A coding agent with file or terminal access, or another MCP server, still reads the folder. This setting closes this server only.
- The files that this server already wrote on the computer: its cache, its journals of earlier plans and its logs may still hold older traces. The server no longer serves them. Delete the cache if you need it to forget.
- The operator page `/statusz` of the HTTP server: its figures may count closed notes. The tools do not give these figures while a folder is closed.
- A Smart Connections index, a backup or a synchronized copy made by another program.
- A count, in one case. A move is also refused when more than 200 files would be written again because they cite, by a short link, another note of the name that is left or taken. Closed notes count there, and the answer is then `move_neighborhood_limit` instead of `denied_folder`: an AI that counts the open ones learns that closed ones exist, not which.
- A title that the AI already guesses: it can write a link to that title in an open note, then ask to move that note. The refusal tells it that the closed note exists, and gives none of its content.
- **An Obsidian plugin that runs code written in a note, or copies a computed result into one** (Templater, Dataview and its companions, for example). It reads the whole vault, and what it writes in an open note can be read. This server does not write `<%`, but it does not know every plugin: do not let them run new notes automatically.
- Hard links: a second name of the same file, placed in an open folder, is an open file.
- What an AI has already read in earlier conversations.

## Checking that the protection is active

A version of this server older than the setting ignores it without a word, and leaves the folder open. Check once after installing, updating or changing the setting:

1. Ask your AI: “Call `obsidian_runtime_status` and give me `deniedFolders`.” It must answer `Protection active: 2 folders closed to AI access.`, with the number of folders you named. The server prints the same line when it starts.
2. **No `deniedFolders` in the answer: nothing is closed.** The setting did not reach the server, or the server is too old. Update it, restart it and ask again before you let an AI use the vault.
3. Then ask for a note of the closed folder, and search for a word that appears only there. The first request must be refused, the second must find nothing.

For contributors: `src/services/deniedFolders.ts` takes the only decision. A new tool must state its rule in `src/mcp-server/deniedFoldersGate.ts` and its calls in `scripts/fixtures/denied-folders.mjs`; `npm run test:denied-folders` fails otherwise. It also fails when a text argument of any tool is classified neither as a path nor as something else. The suite also records every file that the server opens in the vault, and fails when code opens a closed one.
