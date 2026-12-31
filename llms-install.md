# Installing Optimike Obsidian MCP for a user (guide for AI agents)

A user asked you to install or update Optimike Obsidian MCP. It lets their AI
read, search and, if they agree, write in one Obsidian vault on this computer.
One command does the work. You run it, relay its questions, and follow the
`NEXT:` line it prints. Everything it can print is explained below.

What it installs: the server (in the user's own profile, no administrator
rights), three small Obsidian plugins from the same release, and Local REST API,
the community plugin the server talks to. The code is public:
https://github.com/optimikelabs/optimike-obsidian-mcp

## Rules

- Ask before you change anything. One answer can cover the whole list of step 1.
- Never print or open the file `data.json` of Local REST API: it holds the access
  key. No step needs it, and the command never shows it.
- Do not edit the files of Obsidian, Claude or Codex yourself. The command keeps a
  backup and changes only its own entry.
- Do not stop Obsidian or any other process yourself.
- Every command below can be run again safely. It continues where it stopped.
- The command needs the network and writes in the user's profile. If your terminal is
  sandboxed (Codex often is), ask for permission to run it outside the sandbox.
- On Windows, if PowerShell refuses to run `npx.ps1`, type `npx.cmd` instead of `npx`.
- A run can take two or three minutes and prints little meanwhile. Set the time limit
  of your terminal tool to five minutes, and wait for the `RESULT:` line.

## 1. Look, then ask once

```bash
npx -y optimike-obsidian-mcp@latest setup --dry-run
```

This changes nothing. It lists the vaults of this computer and ends with
`CHOOSE_VAULT`. If `npx` is not found, the user first installs the LTS version of
Node.js from https://nodejs.org and opens a new terminal.

Then ask the user, in one message and in their language:

1. **Which vault?** Give the list. Offer a new practice vault too, a good choice for
   a first try: it holds three sample notes and touches none of theirs.
2. **May the AI write in this vault?** Without a clear yes, it only reads. With a
   yes, it can create and edit notes. Moving and deleting notes stay forbidden.
3. **If Obsidian is open, may they quit it** when you say so? It is reopened for them.

Tell them what will be installed (see above) and that they will restart their AI
application at the end.

## 2. Install

Use the line that matches their answers. Use the number shown in the list, or the
full path of the vault in quotes.

```bash
npx -y optimike-obsidian-mcp@latest setup --vault 1
npx -y optimike-obsidian-mcp@latest setup --vault 1 --writes on
npx -y optimike-obsidian-mcp@latest setup --practice
```

`--writes on` is only for a user who said yes to question 2. The practice vault is
writable from the start.

Before you run it, tell the user what they will see: Obsidian opens on the vault and may
ask "Do you trust the author of this vault?". It is their own vault, and the question is
about the plugins just installed: to use them, they choose **Trust author and enable
plugins**. If they do it within 45 seconds, the command finishes on its own.

Add `--dry-run` to any line to see each file it would change.

The command connects Claude Code, Codex and Claude Desktop when it finds them. To
choose, add for example `--clients claude-code,codex`.

Then read the last two lines, `RESULT:` and `NEXT:`, and do what they say. The normal
path is one or two stops, each solved by the user, then the same command again:

| RESULT                 | What to do                                                                                                                                                                                                                                              |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `INSTALLED`            | Done. Go to step 3                                                                                                                                                                                                                                      |
| `QUIT_OBSIDIAN`        | The user quits Obsidian completely: on macOS, Obsidian menu, Quit; on Windows and Linux, close every Obsidian window and quit it from the tray if it is there. Then run the same command again                                                              |
| `WAITING_FOR_OBSIDIAN` | Obsidian is open and waits for the user. If it asks "Do you trust the author of this vault?", they choose **Trust author and enable plugins**. The window is in the language of Obsidian. Without this window, they open Settings, Community plugins, and turn community plugins on. Then run the same command again |
| `CHOOSE_VAULT`         | Ask which vault, then run again with `--vault` or `--practice`                                                                                                                                                                                          |

## 3. Tell the user

- Restart the AI application once. In a terminal, `claude --continue` or
  `codex resume --last` brings this conversation back.
- Obsidian must stay open on this vault while the AI uses it.
- A first question to try: "List the notes at the root of my Obsidian vault."
- If they allowed writing, or chose the practice vault, a note named
  `Optimike MCP - first note.md` proves that writing works. They can delete it.
- Later, "Update Optimike Obsidian MCP" is enough (next section).

The new server is not visible in this conversation: do not try to call its tools now.

## Update

```bash
npx -y optimike-obsidian-mcp@latest update
```

It replaces the server and the plugins together. Before you run it, tell the user that
Obsidian will reload its window once, after saving the open note, and get their
agreement. No application setting changes.

| RESULT        | What to do                                                                                                                                |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `UPDATED`     | Done. AI sessions already open pause for a moment, then keep working. Restarting them shows the new tools                                                          |
| `UP_TO_DATE`  | Nothing to do                                                                                                                             |
| `ROLLED_BACK` | The new version did not pass its check, so the previous one is back and running. Show the reason to the user. Do not retry more than once |

`npx -y optimike-obsidian-mcp@latest rollback` returns to the previous version.

## Change or remove

- Allow writing later, after a clear yes: `npx -y optimike-obsidian-mcp@latest setup --writes on`.
  Forbid it: the same with `off`.
- Another vault: `setup --vault "<path>"`. One vault is connected at a time.
- Remove: `npx -y optimike-obsidian-mcp@latest uninstall`. It removes what setup added
  and puts previous settings back. Notes are never deleted.

## Every other stop

**No `RESULT:` line at all**: npm stopped before the command could start. Nothing was
installed. Read the npm error code:

- `EBADENGINE`, or a syntax error in the output: Node.js is too old. The user installs the
  LTS version, opens a new terminal, then run again.
- `ENOTFOUND`, `ETIMEDOUT`, `ECONNRESET`, `E403`, `ENOSPC`: network, proxy or full disk.
  Run again once, then ask the user.
- `EINTEGRITY`: a downloaded file is not the published one. **Stop** and tell the user.
- Your own terminal tool reached its time limit: run the same command again. It
  continues where it stopped.

Otherwise, run the same command again only where this table says so.

| RESULT                                      | What it means and what to do                                                                                                                                                        |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NODE_TOO_OLD`                              | The user installs the LTS version of Node.js, opens a new terminal, then run again                                                                                                    |
| `NPM_NOT_FOUND`                             | Node.js is there without npm. The user reinstalls it from https://nodejs.org                                                                                                         |
| `OBSIDIAN_NOT_FOUND`                        | The user installs Obsidian from https://obsidian.md/download and opens it once, then run again                                                                                       |
| `VAULT_NOT_FOUND`, `NOT_A_VAULT`            | Wrong path, or a folder Obsidian never opened. Ask the user                                                                                                                          |
| `CLIENT_NOT_FOUND`, `UNKNOWN_CLIENT`        | `--clients` names an application that is not here. Remove it from the list                                                                                                           |
| `EXISTING_ENTRY`                            | A server with this name was installed by hand. With the user's agreement, add `--replace`. For Codex, the user removes the old block first                                            |
| `LOCAL_REST_VERSION`                        | The user updates Local REST API in Obsidian: Settings, Community plugins, Check for updates. Then run again                                                                          |
| `WRONG_VAULT_ANSWERS`                       | Two open vaults use the same port. The user closes the other vault, or quits Obsidian if there is no other one, then run again                                                                                               |
| `DOWNLOAD_FAILED`                           | Network, proxy or disk space. Run again once                                                                                                                                         |
| `CHECKSUM_MISMATCH`                         | A downloaded file is not the expected one. **Stop**, tell the user, do not work around it                                                                                            |
| `CONFIG_INVALID`, `CONFIG_UNREADABLE`       | A settings file was already damaged. It was not touched. Tell the user which one                                                                                                     |
| `CONFIG_UNSUPPORTED`                        | Codex settings use a form the command does not edit. With the user's agreement, add the server by hand: the launcher path is `launch.mjs` in the install folder shown by `--dry-run` |
| `CONFIG_BUSY`                               | Another application keeps writing the same file. The user closes it, then run again                                                                                                  |
| `PROOF_FAILED`                              | Installed, but a check failed. Run again once. If it fails again, show the message and stop                                                                                          |
| `ALREADY_RUNNING`                           | Another run is not finished. Wait two minutes, then run again. Do not stop it                                                                                                        |
| `UPDATE_FIRST`                              | An older version is installed. Follow **Update**                                                                                                                                     |
| `SERVER_STILL_RUNNING`                      | The user restarts the computer, then run again                                                                                                                                       |
| `ROLLBACK_INCOMPLETE`                       | The user opens Obsidian on the vault, then run again: it finishes going back first                                                                                                   |
| `NO_FREE_PORT`, `STATE_INVALID`, any other  | Show the message to the user and stop                                                                                                                                                |

Help: https://github.com/optimikelabs/optimike-obsidian-mcp/issues. Never paste an
access key there.
