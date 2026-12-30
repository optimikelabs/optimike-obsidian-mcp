# Getting started

French version: [getting-started.fr.md](getting-started.fr.md)

From nothing to a first verified note, with Obsidian open on the same computer.
Try it on a copy of your vault or a small test vault first.

You need [Node.js](https://nodejs.org) 22.13 or later, Git, and Obsidian Desktop.
The commands below work in PowerShell, macOS and Linux terminals.

## 1. Let the server talk to Obsidian

1. In Obsidian, install and enable the community plugin
   **[Local REST API](https://github.com/coddingtonbear/obsidian-local-rest-api)**
   (listed as "Local REST API with MCP").
2. In its settings, turn on **Enable non-encrypted (HTTP) server**. It is off by
   default, and the configuration below uses its address,
   `http://127.0.0.1:27123`. It only answers on your own computer.
3. Copy the **API key** shown in the same settings.

## 2. Install the server

```bash
git clone https://github.com/optimikelabs/optimike-obsidian-mcp.git
cd optimike-obsidian-mcp
git describe --tags --abbrev=0
```

The last command prints the latest release, for example `v4.0.1`. Use it here:

```bash
git checkout v4.0.1
npm install
npm run build
```

## 3. Install the Obsidian plugins of the same release

Reading and searching notes works without this step. Bases, verified writes and
Operon tasks need the three plugins shipped with the release, called Bridges.

1. Download `optimike-bridge-bundle-v<version>.zip` from the
   [release page](https://github.com/optimikelabs/optimike-obsidian-mcp/releases/latest)
   and extract it outside your vault.
2. Print the commit of the release, from the server folder:

   ```bash
   git rev-parse HEAD
   ```

3. Close Obsidian completely, then run the installer from the extracted folder:

   ```bash
   node install-bridge-bundle.mjs install --vault "/path/to/vault" --bundle . --expected-commit <commit> --confirm-obsidian-closed
   ```

4. Open Obsidian. In **Settings → Community plugins**, enable **Bases Bridge
   (REST)** and **Optimike Atomic Write Bridge**. Enable the Operon Bridge only
   if you use Operon.

The installer checks every file and keeps a backup. Checksums, upgrades and
rollback: [Bridge bundle](bridge-packaging.md).

## 4. Choose what an agent may write

Every write is off until you turn it on in the settings of
**Optimike Atomic Write Bridge**. The labels are in French for now:

| Setting                                       | What it allows                                                   |
| --------------------------------------------- | ---------------------------------------------------------------- |
| Autoriser les écritures atomiques             | Change the text and properties of an existing note               |
| Autoriser la création exclusive de notes      | Create a note, never over an existing one                        |
| Autoriser les déplacements natifs gouvernés   | Move or rename a note through Obsidian, which updates its links  |
| Autoriser les suppressions gouvernées de notes | Send a note to the trash                                        |

Turn on the first two to start. To keep an agent read-only, leave them all off
and set `MCP_WRITE_MODE` to `readonly` in the next step.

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
        "OBSIDIAN_API_KEY": "<local-rest-api-key>"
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

**ChatGPT**: it cannot start a local program. Follow
[ChatGPT through Secure MCP Tunnel](chatgpt-secure-tunnel.md).

The default `standard` profile shows 32 tools. For Bases and Canvas editing or
Operon tasks, choose another [profile](tool-surface-profiles.md).

## 6. Check that it works

Keep Obsidian open on the vault and ask your AI, in this order:

1. "Call `obsidian_runtime_status`." `local-rest`, `vault-read` and
   `governed-note-write` should be `ready`. Parts you did not install or
   turn on are reported as `unavailable` or `blocked`, which is expected.
2. "List the notes at the root of my vault."
3. "Create a note named `MCP test.md` that says hello, then check its status."
   The last answer should say `committed`, and the note is in Obsidian.

| If you see                                      | Look at                                                                            |
| ----------------------------------------------- | ---------------------------------------------------------------------------------- |
| `local-rest` is not ready, or "temporarily unavailable" | Obsidian is open, the HTTP server of step 1 is on, the key is the current one       |
| Reading works but writes are refused            | The Bridge is enabled (step 3) and the setting is on (step 4)                       |
| The installer refuses the commit                | The zip and the server come from the same release (steps 2 and 3)                  |
| Anything else                                   | [Runtime capability doctor](capability-doctor.md)                                   |

## Next

- [What an agent can do, by profile](tool-surface-profiles.md)
- [Give your vault's own rules to every agent](vault-instructions.md)
- [Semantic search](../README_EMBEDDERS.md)
- [Run and maintain the server](../OPERATIONS.md)
