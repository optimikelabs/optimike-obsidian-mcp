# Getting started

French version: [getting-started.fr.md](getting-started.fr.md)

From nothing to a first verified note, with Obsidian open on the same computer.
Start with a new, small test vault. A copy of your own vault keeps its plugins,
its API key and its port: if both are open, the server may reach the wrong one.

You need [Node.js](https://nodejs.org) 22.13 or later, Git, and Obsidian Desktop.
The commands below work in PowerShell, macOS and Linux terminals.

## The short way: one sentence for your AI

In Claude Code or Codex, paste:

```text
Install Optimike Obsidian MCP for me: run "npx -y optimike-obsidian-mcp@latest guide" and follow the instructions it prints. If npx is missing, first help me install Node.js LTS from https://nodejs.org.
```

You need [Node.js](https://nodejs.org) 22.13 or later and Obsidian Desktop. The Node.js
installer asks for your administrator password on macOS, and for an administrator's
agreement on Windows; nothing after it does. Claude Desktop alone cannot run the
sentence: paste it into Claude Code or Codex, and Claude Desktop is connected too.

Your AI asks which vault to connect (or creates a practice vault) and whether you want it
to write there. You have up to three things to do yourself:

1. In Obsidian, choose **Trust author and enable plugins** if it asks. This starts every
   community plugin already listed in that vault, not only the ones just installed.
2. If you want writing, choose **Allow** in the window "Let your AI write in this vault?".
   Closing it, or **Keep read-only**, keeps the AI read-only. It asks even if the write
   settings of the vault are already on, for example in a copied or synced vault.
3. Restart your AI application at the end.

| You want to                     | Command                                                    |
| ------------------------------- | ---------------------------------------------------------- |
| See every change before it      | `npx -y optimike-obsidian-mcp@latest setup --dry-run`      |
| Update the server and plugins   | `npx -y optimike-obsidian-mcp@latest update`               |
| Go back to the previous version | `npx -y optimike-obsidian-mcp@latest rollback`             |
| Ask to write, or forbid it      | `npx -y optimike-obsidian-mcp@latest setup --writes on` (or `off`) |
| Close a folder to the AI        | `npx -y optimike-obsidian-mcp@latest setup --denied-folders "Diary"` |
| Open it again                   | `npx -y optimike-obsidian-mcp@latest setup --reopen-folders "Diary"` |
| Remove what was installed       | `npx -y optimike-obsidian-mcp@latest uninstall`            |

Good to know:

- Settings files of Claude and Codex are backed up, and only the entry of this
  server changes. The API key stays in Obsidian's own settings: it is never shown
  or copied.
- One vault is connected at a time. Running `setup` again never breaks an
  installation: it continues or repairs it.
- An update reloads the Obsidian window once. An AI session already open pauses
  for a moment, then works with the new server; restart it to see new tools.
- Writing means creating and editing notes. Only your click in Obsidian
  allows it. Moving keeps its own setting, off at first, in the settings of Optimike Atomic
  Write Bridge. This installation does not delete your notes. Undoing a creation moves the note
  the AI just created to the trash, if **Allow note deletion** is on. [What this protects, and what it does not](../SECURITY.md#installer-and-permission-to-write).
- Name the folders to close: the tools of this server do not show their notes to the AI and do
  not write in them. It can still check a title or a link that it guesses, or read these notes
  through another access to your disk. Repeat `--denied-folders` for each folder. Closing is
  immediate; only your click in Obsidian opens a folder again. Updates keep them closed.
  Meanwhile Bases cannot be queried, and search is a little slower (about 1 s instead of
  0.7 s on 10,000 trial notes). [More about closed folders](denied-folders.md).
- With several vaults, give the full path of the vault rather than its number.
- With nvm or another Node.js version manager, run `setup` again before you delete the
  Node.js version used today: the AI applications start the server with it.
- An installation made by hand, as below, is not taken over silently: the command
  stops and asks. Replacing it keeps the settings of the plugins in Obsidian and the folders
  it closes, and starts read-only. The command names a server set by hand that it leaves in place,
  for example in the `.mcp.json` of a project: that one keeps its own rights.

The rest of this page is the same installation by hand, from source.

## 1. Let the server talk to Obsidian

1. In Obsidian, install and enable the community plugin
   **[Local REST API](https://github.com/coddingtonbear/obsidian-local-rest-api)**
   (listed as "Local REST API with MCP").
2. In its settings, turn on **Enable non-encrypted (HTTP) server**. It is off by
   default, and the configuration below uses its address,
   `http://127.0.0.1:27123`. Keep that address: it only answers on your own
   computer.
3. Copy the **API key** shown in the same settings.

## 2. Install the server

Open the [latest release](https://github.com/optimikelabs/optimike-obsidian-mcp/releases/latest).
Note its version and download `optimike-bridge-bundle-v<version>.zip` from the
same page: step 3 needs it.

Replace `v4.2.0` with that version:

```bash
git clone --branch v4.2.0 https://github.com/optimikelabs/optimike-obsidian-mcp.git
cd optimike-obsidian-mcp
npm install
npm run build
git rev-parse HEAD
```

The last command prints 40 characters: the commit of the release. Keep them for
step 3.

## 3. Install the Obsidian plugins of the same release

Reading and searching notes works without this step, but without the Atomic
Write Bridge a search stops at 1,000 candidate notes and reports partial
results. Bases, verified writes and Operon tasks need the plugins shipped with
the release, called Bridges.

1. Extract the zip outside your vault, and open a terminal in the folder that
   contains `install-bridge-bundle.mjs`.
2. Close Obsidian completely, then run this command with your vault path and the
   40 characters of step 2:

   ```bash
   node install-bridge-bundle.mjs install --vault "/path/to/vault" --bundle . --expected-commit "REPLACE_WITH_40_CHARACTERS" --confirm-obsidian-closed
   ```

3. Open Obsidian. In **Settings → Community plugins**, enable the ones you need:
   **Optimike Atomic Write Bridge** for complete searches and verified writes,
   **Bases Bridge (REST)** for Bases, the Operon Bridge only if you use Operon.
   The installer copies all three; those you leave disabled do nothing.

The installer checks every file and keeps a backup. Checksums, upgrades and
rollback: [Bridge bundle](bridge-packaging.md).

## 4. Choose what an agent may write

Verified note writes stay off until you turn them on in the settings of
**Optimike Atomic Write Bridge**:

| Setting                      | What it allows                                                                                                                                            |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Allow note edits             | Change the text and properties of an existing note                                                                                                        |
| Allow note creation          | Create a note, never over an existing one                                                                                                                 |
| Allow note moves and renames | Move or rename a note through Obsidian. Turn on **Automatically update internal links** in Obsidian (Files and links); otherwise a linked note is refused |
| Allow note deletion          | Send a note to the trash                                                                                                                                  |

Turn on the first two to start.

**To forbid every write**, set `MCP_WRITE_MODE` to `readonly` in the next step.
That setting is the lock: the switches above only cover verified writes, and
other [profiles](tool-surface-profiles.md) contain writing tools that do not use
them.

## 5. Connect your AI

Replace the two paths and the key.

**Claude Desktop**: Settings → Developer → Edit Config, then restart Claude.

```json
{
  "mcpServers": {
    "optimike-obsidian": {
      "command": "node",
      "args": ["/path/to/optimike-obsidian-mcp/dist/stdio-proxy.js"],
      "env": {
        "OBSIDIAN_VAULT": "/path/to/vault",
        "OBSIDIAN_RUNTIME_MODE": "live",
        "OBSIDIAN_BASE_URL": "http://127.0.0.1:27123",
        "OBSIDIAN_API_KEY": "<local-rest-api-key>",
        "MCP_WRITE_MODE": "full"
      }
    }
  }
}
```

On Windows, write paths with forward slashes: `C:/path/to/vault`.

**Claude Code**: put the same block in a `.mcp.json` file in the folder where you
start Claude. Do not commit that file: it contains your key.

**Codex**: add the block of the [README](../README.md#quick-start) to
`~/.codex/config.toml`.

**ChatGPT, and Claude on the web or on a phone**: they cannot start a program on
your computer. Finish step 6 with a local client first if you can, then follow
[Use your vault from ChatGPT and Claude](connect-from-anywhere.md).

**To change this block later**, for example to go from `full` to `readonly`: the
server keeps running with its old settings after you close your AI app. Save the
block, stop the server, then restart the app.

First see which program uses the port. Replace `3010` if you set another
`MCP_HTTP_PORT` in the block. In PowerShell:

```powershell
$port = 3010
$server = Get-CimInstance Win32_Process -Filter "ProcessId = $((Get-NetTCPConnection -LocalPort $port -State Listen).OwningProcess)"
$server | Format-List ProcessId, CommandLine
```

On macOS and Linux:

```bash
pid="$(lsof -ti tcp:3010 -sTCP:LISTEN)"
ps -o pid=,args= -p "$pid"
```

The command must contain the full path of **your** `optimike-obsidian-mcp` folder,
then `dist/index.js` (or `dist\index.js`). **Otherwise, or if you are not sure, do not
stop it**: check the port number, or restart the computer instead. An error means that
no server is running. Then, in the same window, stop the program you have just seen. In
PowerShell:

```powershell
Stop-Process -Id $server.ProcessId
```

On macOS and Linux:

```bash
kill "$pid"
```

Restarting the computer does the same.

The default `standard` profile shows 39 tools. To edit Canvas files, Base
formulas or Operon tasks, choose another [profile](tool-surface-profiles.md).

## 6. Check that it works

Keep Obsidian open on the vault and ask your AI, in this order:

1. "Call `obsidian_runtime_status` and give me `writePolicy.mode`." The mode must be
   the one you chose, `full` or `readonly`. `local-rest` and `vault-read` should be
   `ready`. If you turned writes on, `governed-note-write` and
   `governed-note-create` should be `ready` too. Parts you did not install or
   turn on are reported as `unavailable` or `blocked`, which is expected.
2. "List the notes at the root of my vault." You should recognise them. With
   `readonly`, stop here: everything works.
3. "Create the note `MCP test.md` that says hello, with
   `obsidian_note_create_plan`, then `apply`. Then call `status`, not before the
   time in `checkAfter` if there is one, and three times at most. Stop as soon as the
   answer says `committed` and `verified`. If it reports a conflict or is still
   uncertain, tell me and stop. Never create the note a second time." Both words
   count: `committed` alone means the final check is not done yet. If the result
   stays uncertain, look at the note in Obsidian.

| If you see                                                    | Look at                                                                                                                                                                 |
| ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The AI does not show the server, or says `node` was not found | Desktop apps do not always see your terminal's settings. Run `node -p "process.execPath"` and put the full path it prints in `command`, with forward slashes on Windows |
| `local-rest` is not ready                                     | Obsidian is open on this vault, the HTTP server of step 1 is on, the address and the key are the current ones                                                           |
| Your AI lists notes from another vault                        | Two vaults use the same port. Close the other one, or change its port in Local REST API                                                                                 |
| Reading works but writes are refused                          | The Bridge is enabled (step 3), the setting is on (step 4), and `MCP_WRITE_MODE` is not `readonly`. Moves and deletions need `full`. The refusal names the setting that is off and where to find it                                     |
| The installer refuses the commit                              | The zip and the server come from the same release (steps 2 and 3)                                                                                                       |
| Anything else                                                 | [Runtime capability doctor](capability-doctor.md)                                                                                                                       |

## Next

- [Use your vault from ChatGPT and Claude, away from this computer](connect-from-anywhere.md)
- [What an agent can do, by profile](tool-surface-profiles.md)
- [Give your vault's own rules to every agent](vault-instructions.md)
- [Semantic search](../README_EMBEDDERS.md)
- [Run and maintain the server](../OPERATIONS.md)
