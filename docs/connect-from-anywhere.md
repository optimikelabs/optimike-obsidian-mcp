# Use your vault from ChatGPT and Claude

French version: [connect-from-anywhere.fr.md](connect-from-anywhere.fr.md)

ChatGPT, and Claude on the web or on a phone, run on someone else's servers. They
cannot start a program on your computer, so they need a way in. This page builds
that way in, step by step.

You do not need it for Claude Desktop, Claude Code or Codex on the same computer:
[Getting started](getting-started.md) is enough.

**Before you start**

- Finish steps 1 to 3 of [Getting started](getting-started.md), if possible with
  a small test vault.
- The computer stays on, with Obsidian open on the vault. This page does not
  change that.
- What a tool returns leaves your computer: the notes your AI reads go to OpenAI
  or Anthropic, as if you had pasted them.
- Everything below starts read-only. Turn writes on at the end, once reading
  works.
- Variables already set in your system win over the files of this page. This
  command prints their names only, and must print nothing. In PowerShell:

  ```powershell
  Get-ChildItem Env: | Where-Object Name -match '^(MCP|OAUTH|OBSIDIAN)_' | Select-Object Name
  ```

  On macOS and Linux:

  ```bash
  env | cut -d= -f1 | grep -E '^(MCP|OAUTH|OBSIDIAN)_'
  ```

  If it prints a name, remove that variable from your system, or start the
  commands below from a terminal where it is not set.

## Choose a method

|                    | A. OpenAI's tunnel                                  | B. Your own HTTPS address                                                        |
| ------------------ | --------------------------------------------------- | -------------------------------------------------------------------------------- |
| Works with         | ChatGPT                                             | Claude (web, desktop, phone) and ChatGPT                                         |
| Open to the internet | Nothing: your computer calls OpenAI               | One address, protected by a sign-in                                              |
| Accounts to create | OpenAI Platform                                     | Tailscale and Auth0                                                              |
| Work               | Short                                               | Longer: about twenty settings, once                                              |
| Status             | OpenAI's supported way to reach a private server    | [Pilot](../SECURITY.md): tested with both services, not a general hosting recipe |

Only ChatGPT? Take A. Claude, or both? Take B. The two can run side by side.

**A has no sign-in of its own.** Everyone who may use tunnels in your OpenAI
workspace or organization can reach the server. Take A if you are alone there, or
if those people may read this vault, and change it if you allow writes later.
Otherwise take B, where only your own user can sign in.

---

## Method A: ChatGPT through OpenAI's tunnel

```mermaid
flowchart LR
  C[ChatGPT] --> O[OpenAI tunnel]
  T[tunnel-client<br/>on your computer] -->|outgoing call| O
  T --> S[Optimike server]
  S --> V[Obsidian]
```

First check that your account can use it: open
[chatgpt.com/plugins](https://chatgpt.com/plugins) and look for **Add custom MCP
server** behind the plus button. OpenAI's
[help page](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt)
currently lists Business, Enterprise and Edu, on the web only.

### A1. Create the tunnel and its key

1. In [Tunnels](https://platform.openai.com/settings/organization/tunnels),
   create a tunnel and associate it with the ChatGPT workspace you use. Copy its
   ID, `tunnel_…`. This needs the **Tunnels Read + Manage** permission; adding the
   tunnel to ChatGPT needs **Tunnels Read + Use**.
2. In [API keys](https://platform.openai.com/settings/organization/api-keys),
   create a **Restricted** key with **Tunnels Read + Use** only. Never use an
   admin key here.

### A2. Write two private files

Create a folder outside the repository and outside your vault, with no space in
its path, for example `C:/Users/you/optimike` or `/home/you/optimike`.

`openai-tunnel.key` contains the key of step A1, alone on one line.

`chatgpt.env` contains:

```dotenv
OBSIDIAN_VAULT=/path/to/vault
OBSIDIAN_RUNTIME_MODE=live
OBSIDIAN_BASE_URL=http://127.0.0.1:27123
OBSIDIAN_API_KEY=local-rest-api-key
OBSIDIAN_SHARED_CACHE_DB_PATH=/home/you/optimike/chatgpt-cache.sqlite
MCP_HTTP_HOST=127.0.0.1
MCP_HTTP_PORT=3011
MCP_WRITE_MODE=readonly
MCP_PROXY_CHATGPT_RESULT_COMPAT=1
```

- On Windows, write paths with forward slashes: `C:/path/to/vault`.
- `MCP_HTTP_PORT=3011` gives ChatGPT its own server. On the default port it would
  join the server of your local apps, with **their** write mode, and `readonly`
  here would have no effect. Choose another number if 3011 is already used.
- `MCP_PROXY_CHATGPT_RESULT_COMPAT=1` works around a
  [known problem](https://github.com/openai/tunnel-client/issues/91): without it,
  ChatGPT shows `{}` instead of the text of a note.

These two files hold secrets. Do not commit, sync or send them.

### A3. Install and configure the tunnel client

**Windows**, from the server folder:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/install-openai-tunnel-client.ps1
$tunnel = "$env:LOCALAPPDATA\Optimike\tunnel-client\tunnel-client.cmd"
```

The script downloads OpenAI's official release and refuses it if its checksum is
wrong.

**macOS**: `brew install openai/tools/tunnel-client`.

**Linux**: from the
[official release](https://github.com/openai/tunnel-client/releases/latest),
download `SHA256SUMS.txt` and `tunnel-client-v<version>-linux-amd64.zip` (`arm64` on
an ARM machine), not the files with `runtime` in their name. In the download
folder:

```bash
sha256sum --ignore-missing -c SHA256SUMS.txt
mkdir -p ~/.local/bin
unzip tunnel-client-v*-linux-*.zip tunnel-client -d ~/.local/bin
chmod +x ~/.local/bin/tunnel-client
export PATH="$HOME/.local/bin:$PATH"
```

The first command must answer `OK`.

Then create the profile, with your tunnel ID and your paths. On Windows:

```powershell
& $tunnel init --profile optimike --tunnel-id tunnel_REPLACE_ME --control-plane-api-key-ref "file:C:/Users/you/optimike/openai-tunnel.key" --mcp-command "node --env-file=C:/Users/you/optimike/chatgpt.env C:/path/to/optimike-obsidian-mcp/dist/stdio-proxy.js --tool-profile standard"
& $tunnel doctor --profile optimike --explain
```

On macOS and Linux, the same with `tunnel-client`:

```bash
tunnel-client init --profile optimike --tunnel-id tunnel_REPLACE_ME --control-plane-api-key-ref "file:/home/you/optimike/openai-tunnel.key" --mcp-command "node --env-file=/home/you/optimike/chatgpt.env /path/to/optimike-obsidian-mcp/dist/stdio-proxy.js --tool-profile standard"
tunnel-client doctor --profile optimike --explain
```

`doctor` must end with `RESULT ok`. Lines marked `SKIP` are normal.

### A4. Start it and add it to ChatGPT

1. Start the tunnel and leave the window open: `& $tunnel run --profile optimike`
   (Windows) or `tunnel-client run --profile optimike`.
2. In [chatgpt.com/plugins](https://chatgpt.com/plugins), select the plus button,
   then **Add custom MCP server**.
3. Give it a name. Under **Connection**, choose **Tunnel**, then your tunnel.
4. Under authentication, choose **No authentication**.
5. Tick **I understand and want to continue**, then **Create as a plugin**. Do not
   publish it to your workspace.
6. Install the plugin you just created.

Go to [Check that it works](#check-that-it-works).

More about profiles, external folders and services:
[ChatGPT through Secure MCP Tunnel](chatgpt-secure-tunnel.md).

---

## Method B: your own HTTPS address, for Claude and ChatGPT

```mermaid
flowchart LR
  C[Claude or ChatGPT] -->|1. sign-in| A[Auth0]
  C -->|2. request with a token| F[Tailscale Funnel<br/>HTTPS address]
  F --> S[Optimike server<br/>checks the token]
  S --> V[Obsidian]
```

Three parts: **Tailscale Funnel** gives your computer an HTTPS address, **Auth0**
handles the sign-in, and the **Optimike server** refuses every request without a
valid token. The server never sees your password.

Throughout this method, replace:

- `your-computer.your-tailnet.ts.net` with the address of step B1;
- `your-tenant.eu.auth0.com` with the domain of step B2.

One more value never changes: your **server address**,
`https://your-computer.your-tailnet.ts.net/mcp/standard`. It is used in four
places and must be written the same way everywhere, without a final slash.

### B1. Get an address with Tailscale

1. Create an account on [tailscale.com](https://tailscale.com) and install
   Tailscale on the computer that runs Obsidian.
2. The name of the machine will be recorded in a public list of certificates. If
   it says too much about you, rename it first, in the admin console under
   **Machines**.
3. In the admin console, under **DNS**, turn on **MagicDNS**, then **Enable
   HTTPS**.
4. Note the full name of the machine, `your-computer.your-tailnet.ts.net`.

This method was tested on Windows and on a Mac with the open source version of
Tailscale. For the macOS app, check the limits on
[Tailscale's Funnel page](https://tailscale.com/kb/1223/funnel).

Do not open Funnel yet: the server must be protected first.

### B2. Prepare the sign-in with Auth0

Create an account on [auth0.com](https://auth0.com). The free plan has a single
tenant: choose its region at creation, because it cannot be changed later.

**Applications → APIs → Create API**. Fill in the first three lines, then open the
**Permissions** and **Settings** tabs of the new API for the others:

| Setting                                  | Value                                                                         |
| ---------------------------------------- | ----------------------------------------------------------------------------- |
| Identifier                               | your server address, `https://your-computer.your-tailnet.ts.net/mcp/standard` |
| JSON Web Token (JWT) Profile             | **RFC 9068**. With the Auth0 profile, the server answers 401                  |
| Signing algorithm                        | RS256                                                                         |
| Permissions                              | add one: `vault:use`                                                          |
| Access token lifetime                    | 3600 seconds or less, and the browser value not above it                      |
| Enable RBAC                              | on                                                                            |
| Add Permissions in the Access Token      | on                                                                            |
| Allow Offline Access                     | on, otherwise you sign in again every hour                                    |
| Default Permissions for Third Party Apps | **User-Delegated Access**: **Authorized**, for `vault:use` only. Leave **Client Access** closed |

**Authentication → Database → Username-Password-Authentication**:

- turn on **Disable Sign Ups**: nobody can create an account on your server;
- turn on **Promote Connection to Domain Level**: without it, the sign-in page says
  that no connection is enabled for the client.

Under **Authentication → Social**, disconnect Google if it is present: Auth0's
shared test keys break long sessions.

**User Management → Users**: create your user, with a long password from a password
manager. In its **Permissions** tab, assign `vault:use`. Turn on a one-time code
under **Security → Multi-factor Auth** if your plan includes it.

Finish with **Settings → Advanced**, and turn on:

- **Resource Parameter Compatibility Profile**;
- **Include Issuer in Authorization Responses**;
- **Dynamic Client Registration (DCR)**, also shown as **OIDC Dynamic Application
  Registration**, so that Claude and ChatGPT can register themselves. Turn it on
  last, once the permissions above are set.

From then on, any app can register, but only your user can sign in. Keep one rule:
only approve a sign-in that you started yourself, from Claude or ChatGPT.

### B3. Start a protected server

In a private folder outside the repository and the vault, create `remote.env`:

```dotenv
NODE_ENV=production
OBSIDIAN_VAULT=/path/to/vault
OBSIDIAN_RUNTIME_MODE=live
OBSIDIAN_BASE_URL=http://127.0.0.1:27123
OBSIDIAN_API_KEY=local-rest-api-key
OBSIDIAN_SHARED_CACHE_DB_PATH=/home/you/optimike/remote-cache.sqlite

MCP_TRANSPORT_TYPE=http
MCP_HTTP_HOST=127.0.0.1
MCP_HTTP_PORT=3014
MCP_HTTP_PORT_RETRIES=0
MCP_TOOL_PROFILE=standard
MCP_WRITE_MODE=readonly

MCP_AUTH_MODE=oauth
OAUTH_ISSUER_URL=https://your-tenant.eu.auth0.com/
OAUTH_AUDIENCE=https://your-computer.your-tailnet.ts.net/mcp/standard
OAUTH_RESOURCE_URL=https://your-computer.your-tailnet.ts.net/mcp/standard
MCP_AUTH_REQUIRED_SCOPES=vault:use
OAUTH_ALLOWED_SUBJECTS=your-auth0-user-id
MCP_ALLOWED_ORIGINS=https://claude.ai,https://claude.com,https://chatgpt.com
MCP_TRUSTED_PROXIES=127.0.0.1/32,::1/128
MCP_HTTP_CHATGPT_RESULT_COMPAT=auto
```

`OAUTH_ISSUER_URL` ends with a slash; the two addresses below it do not. Keep
`MCP_HTTP_HOST` on `127.0.0.1`: the server must never listen on your network
directly.

`OAUTH_ALLOWED_SUBJECTS` is a second lock: even with a valid token, any other account
is refused. In Auth0, open **User Management → Users**, then your user, and copy its
whole `user_id`, with the part before `|`. To allow several accounts, separate them
with commas. Never leave the line empty: the server would not start. The exact rules
are in [Operations](../OPERATIONS.md#limit-the-server-to-your-accounts).

Start it from the server folder, and leave the window open:

```bash
node --env-file=/home/you/optimike/remote.env dist/index.js
```

In another window, check the lock **before** opening the door. In Windows
PowerShell, write `curl.exe` instead of `curl`:

```bash
curl -i http://127.0.0.1:3014/healthz
curl -i http://127.0.0.1:3014/.well-known/oauth-protected-resource/mcp/standard
curl -i http://127.0.0.1:3014/mcp/standard
```

Expect `200`, then `200` with your server address in `resource`, then **`401`**. If
the last one is not `401`, stop here.

Then check that your account list is active, now and **after every start**. From the
server folder, in PowerShell:

```powershell
Select-String -Path logs/combined.log -Pattern oauthAccountAllowlist | Select-Object -Last 1
```

On macOS and Linux:

```bash
grep oauthAccountAllowlist logs/combined.log | tail -n 1
```

The line must say **`"enabled":true`**, with the time of this start in `timestamp`
(UTC). If it says `false`, or if there is no line, stop here: the server may accept
every account of your Auth0 tenant. Check `OAUTH_ALLOWED_SUBJECTS` and the path of
`remote.env`.

### B4. Open the address

First look at what this computer already shares:

```bash
tailscale serve status
```

It must say that there is no configuration. If it lists anything, stop here: opening
Funnel on the same port would make that service public too.

Then open only the three paths that are needed:

```bash
tailscale funnel --bg --set-path=/healthz http://127.0.0.1:3014/healthz
tailscale funnel --bg --set-path=/.well-known/oauth-protected-resource http://127.0.0.1:3014/.well-known/oauth-protected-resource
tailscale funnel --bg --set-path=/mcp/standard http://127.0.0.1:3014/mcp/standard
tailscale funnel status
```

The first time, Tailscale may open a page that asks you to approve Funnel. The
public name can take up to ten minutes to work.

Check from the outside, for example from your phone without Wi-Fi:

| Address                                                                                          | Expected                     |
| ------------------------------------------------------------------------------------------------ | ---------------------------- |
| `https://your-computer.your-tailnet.ts.net/healthz`                                              | `200`                        |
| `https://your-computer.your-tailnet.ts.net/.well-known/oauth-protected-resource/mcp/standard`    | `200` with your server address |
| `https://your-computer.your-tailnet.ts.net/mcp/standard`                                         | `401`: the lock works        |
| `https://your-computer.your-tailnet.ts.net/mcp/full`                                             | `404`: not open              |

### B5. Add it to Claude

With a Free, Pro or Max plan, you add it yourself; Free allows one custom
connector. With Team or Enterprise, an owner adds it first in **Organization settings
→ Connectors**, then each person connects. Others may see its name, but only your
Auth0 user can sign in.

1. Open [claude.ai/customize/connectors](https://claude.ai/customize/connectors),
   then **Add → Add custom connector**.
2. Paste your server address and select **Continue**.
3. Keep **OAuth** with **Automatic registration (DCR)**, then **Add**.
4. Select **Connect** and sign in with the Auth0 user of step B2.

The connector then works in Claude on the web, on the desktop and on your phone.
Its settings cannot be edited afterwards: to change the address, remove it and add
it again.

### B6. Add it to ChatGPT

In [chatgpt.com/plugins](https://chatgpt.com/plugins): plus button, **Add custom
MCP server**, a name, your server address under **Connection**, **OAuth** under
authentication, then **Create as a plugin**. Install the plugin and sign in. The
same account conditions as in method A apply.

---

## Check that it works

Start a **new** conversation. In ChatGPT, type `@` and select your plugin; in Claude,
turn the connector on. Ask, in this order:

1. "Call `obsidian_runtime_status` and give me `writePolicy.mode`." It must say
   **`readonly`**. If not, stop: another server answers, or the old one is still
   running. See [Change a setting](#change-a-setting).
2. "List the notes at the root of my vault."
3. "Read the note `…` and quote its first line."
4. "Call `obsidian_note_create_plan` for a note `MCP test.md`. Do not apply it." It
   must be refused with `write_mode_readonly`: your lock works, and nothing was
   written.

## Change a setting

Stopping the tunnel or closing ChatGPT does not stop the server of method A: it
keeps its old settings. After editing `chatgpt.env` or `remote.env`:

- **A**: stop `tunnel-client`, stop the server with the commands below, then start
  `tunnel-client` again;
- **B**: press `Ctrl+C` in the window of the server, then start it again. If the
  watcher of [Keep it running](#keep-it-running) started it, use the commands below
  with `3014`: the watcher starts it again with the new settings.

First see which program uses the port. Replace `3011` if your file has another
`MCP_HTTP_PORT`. In PowerShell:

```powershell
$port = 3011
$server = Get-CimInstance Win32_Process -Filter "ProcessId = $((Get-NetTCPConnection -LocalPort $port -State Listen).OwningProcess)"
$server | Format-List ProcessId, CommandLine
```

On macOS and Linux:

```bash
pid="$(lsof -ti tcp:3011 -sTCP:LISTEN)"
ps -o pid=,args= -p "$pid"
```

The command must contain the full path of **your** `optimike-obsidian-mcp` folder,
then `dist/index.js` (or `dist\index.js`); for method B, the full path of your
`remote.env`. **Otherwise, or if you are not sure, do not stop it**: check the port
number, or restart the computer instead. An error means that no server is running.
Then, in the same window, stop the program you have just seen. In PowerShell:

```powershell
Stop-Process -Id $server.ProcessId
```

On macOS and Linux:

```bash
kill "$pid"
```

Restarting the computer does the same. Then ask for `writePolicy.mode` again.

## Allow writes, later

**Method A: first look at who can use your tunnel.** The write mode is the same for
everyone who reaches the server. With writes on, each of them can also change your
vault, and the confirmations of your plugin do not apply to them. Unless all of them
may do so, keep `readonly`, or take method B.

1. Look at who asks before a write. In ChatGPT, check the permissions of the plugin:
   ChatGPT **may** ask for a confirmation, depending on them and on the action; do not
   count on it every time. In Claude, set each writing tool to ask, in the
   connector's **Tool permissions**.
2. Turn on **Allow note edits** and **Allow note creation** in the settings of
   Optimike Atomic Write Bridge ([Getting started, step 4](getting-started.md#4-choose-what-an-agent-may-write)).
3. In `chatgpt.env` or `remote.env`, replace `readonly` with `guarded`. It allows
   creating and editing notes, but not moving or deleting them.
4. Apply it as in [Change a setting](#change-a-setting).

## Keep it running

Both methods stop with their window or with the computer.

- **A**, macOS: OpenAI's client can
  [start at login](https://github.com/openai/tunnel-client#start-at-macos-login).
  Windows: create a scheduled task that runs `tunnel-client.cmd run --profile
  optimike` when you sign in.
- **B**: Tailscale reopens the address by itself after a restart. On Windows, this
  command starts the server again whenever it stops; run it from a scheduled task,
  as explained in [Backend supervision](backend-supervision.md):

  ```powershell
  pwsh -NoProfile -File scripts/supervise-backend.ps1 -WorkingDirectory "C:/path/to/optimike-obsidian-mcp" -Port 3014 "-LaunchArguments:--env-file=C:/Users/you/optimike/remote.env dist/index.js"
  ```

After an Optimike update, restart the server as in
[Change a setting](#change-a-setting), then use **Refresh** on the plugin in ChatGPT,
and start a new conversation.

## Close the door

**Method A.** Stop `tunnel-client`: ChatGPT can no longer reach the server. From
another device, delete the key in OpenAI's
[API keys](https://platform.openai.com/settings/organization/api-keys). To remove
everything, also delete the plugin and the tunnel.

**Method B.** Close the address:

```bash
tailscale funnel --https=443 --set-path=/mcp/standard off
tailscale funnel --https=443 --set-path=/.well-known/oauth-protected-resource off
tailscale funnel --https=443 --set-path=/healthz off
tailscale funnel status
```

The first line is enough to cut the access. `tailscale funnel reset` closes
everything at once, but may also erase what this computer shares with `tailscale
serve`. Stopping the server is not enough if the watcher runs: it starts it again, so
stop the watcher first.

From another device, remove `vault:use` from your user in Auth0. A token already
issued still works until it expires, one hour at most. To remove everything, also
delete the connector and the API in Auth0.

## If something is wrong

| You see                                                       | Look at                                                                                                                                        |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| No **Add custom MCP server** in ChatGPT                       | Your plan or your workspace administrator does not allow it                                                                                    |
| ChatGPT finds no tool while creating the plugin               | `tunnel-client run` must be running at that moment, with Obsidian open                                                                         |
| ChatGPT shows `{}` instead of a note                          | The `…RESULT_COMPAT` line is missing (A2 or B3)                                                                                                |
| `writePolicy.mode` is not the one in your file                | The old server still runs ([Change a setting](#change-a-setting)), the port is shared (A2), or a system variable wins over the file            |
| Claude cannot reach the server                                | The address answers `401` from your phone (B4); wait ten minutes after the first opening                                                       |
| Auth0: no connection is enabled for the client                | **Promote Connection to Domain Level** (B2)                                                                                                    |
| Auth0: access denied, or the client is not authorized         | Default permissions for third-party apps, and `vault:use` on your user (B2)                                                                    |
| You sign in, then the connector still says 401                | **RFC 9068** profile, the final slash of `OAUTH_ISSUER_URL`, and the same server address in Auth0 and in `remote.env`                           |
| You sign in, then the connector says 403                      | `OAUTH_ALLOWED_SUBJECTS` must contain the exact `user_id` of the account you signed in with (B3), and `vault:use` must be on that user (B2)    |
| The sign-in comes back every hour                             | **Allow Offline Access** (B2)                                                                                                                  |
| `429`                                                         | The limit is 100 requests per 15 minutes. Raise `MCP_HTTP_IDENTITY_RATE_LIMIT_MAX`, for example to `400`                                       |
| The server does not start                                     | Its message names the setting. `EADDRINUSE` means the port is taken                                                                            |

## Sources

- OpenAI: [Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels),
  [Connect from ChatGPT](https://developers.openai.com/plugins/deploy/connect-chatgpt)
- Anthropic: [Custom connectors](https://claude.com/docs/connectors/custom/remote-mcp).
  Claude Enterprise also has its own
  [MCP tunnels](https://platform.claude.com/docs/en/agents-and-tools/mcp-tunnels/overview), on request
- Tailscale: [Funnel](https://tailscale.com/kb/1223/funnel)
- This project: [Security](../SECURITY.md),
  [OAuth settings](../OPERATIONS.md#oauth-21-resource-server-and-rfc-9728-discovery)
