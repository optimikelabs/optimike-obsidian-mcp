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

## Choose a method

|                    | A. OpenAI's tunnel                                  | B. Your own HTTPS address                                                        |
| ------------------ | --------------------------------------------------- | -------------------------------------------------------------------------------- |
| Works with         | ChatGPT                                             | Claude (web, desktop, phone) and ChatGPT                                         |
| Open to the internet | Nothing: your computer calls OpenAI               | One address, protected by a sign-in                                              |
| Accounts to create | OpenAI Platform                                     | Tailscale and Auth0                                                              |
| Work               | Short                                               | Longer: about twenty settings, once                                              |
| Status             | OpenAI's supported way to reach a private server    | [Pilot](../SECURITY.md): tested with both services, not a general hosting recipe |

Only ChatGPT? Take A. Claude, or both? Take B. The two can run side by side.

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
   ID, `tunnel_…`. This needs the **Tunnels Read + Manage** permission.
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
MCP_HTTP_PORT=3011
MCP_WRITE_MODE=readonly
MCP_PROXY_CHATGPT_RESULT_COMPAT=1
```

- On Windows, write paths with forward slashes: `C:/path/to/vault`.
- `MCP_HTTP_PORT=3011` gives ChatGPT its own server. On the default port it would
  join the server of your local apps, with **their** write mode, and `readonly`
  here would have no effect.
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

**macOS**: `brew install openai/tools/tunnel-client`. **Linux**: take the archive
from the [official releases](https://github.com/openai/tunnel-client/releases/latest).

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
4. Under authentication, choose **No authentication**: OpenAI only opens the
   tunnel to the workspace or organization you attached to it in step A1.
5. Tick **I understand and want to continue**, then **Create as a plugin**.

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

**Tenant settings → Advanced**: turn on

- **OIDC Dynamic Application Registration**, so that Claude and ChatGPT can
  register themselves;
- **Resource Parameter Compatibility Profile**;
- **Include Issuer in Authorization Responses**.

**Applications → APIs → Create API**:

| Setting                                  | Value                                                                      |
| ---------------------------------------- | -------------------------------------------------------------------------- |
| Identifier                               | your server address, `https://your-computer.your-tailnet.ts.net/mcp/standard` |
| JSON Web Token (JWT) Profile             | **RFC 9068**. With the Auth0 profile, the server answers 401               |
| Signing algorithm                        | RS256                                                                      |
| Access token lifetime                    | 3600 seconds or less, and the browser value not above it                   |
| Permissions                              | add one: `vault:use`                                                       |
| Enable RBAC                              | on                                                                         |
| Add Permissions in the Access Token      | on                                                                         |
| Allow Offline Access                     | on, otherwise you sign in again every hour                                 |
| Default Permissions for Third Party Apps | user access **authorized**, for `vault:use` only; leave machine-to-machine access off |

**Authentication → Database → Username-Password-Authentication**:

- turn on **Disable Sign Ups**: nobody can create an account on your server;
- turn on **Promote Connection to Domain Level**: without it, the sign-in page says
  that no connection is enabled for the client.

Under **Authentication → Social**, disconnect Google if it is present: Auth0's
shared test keys break long sessions.

**User Management → Users**: create your user, with a long password from a password
manager. In its **Permissions** tab, assign `vault:use`. Turn on a one-time code
under **Security → Multi-factor Auth** if your plan includes it.

Because any app can register, keep one rule: only approve a sign-in that you
started yourself, from Claude or ChatGPT.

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
MCP_ALLOWED_ORIGINS=https://claude.ai,https://claude.com,https://chatgpt.com
MCP_TRUSTED_PROXIES=127.0.0.1/32,::1/128
MCP_HTTP_CHATGPT_RESULT_COMPAT=auto
```

`OAUTH_ISSUER_URL` ends with a slash; the two addresses below it do not. Keep
`MCP_HTTP_HOST` on `127.0.0.1`: the server must never listen on your network
directly.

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

### B4. Open the address

Open only the three paths that are needed:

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
authentication, then **Create as a plugin** and sign in. The same account
conditions as in method A apply.

---

## Check that it works

In a **new** conversation, with the connector turned on:

1. "Call `obsidian_runtime_status`."
2. "List the notes at the root of my vault."
3. "Read the note `…` and quote its first line."

Then ask it to create a note. It must be refused with `write_mode_readonly`: your
lock works.

## Allow writes, later

1. Turn on **Allow note edits** and **Allow note creation** in the settings of
   Optimike Atomic Write Bridge ([Getting started, step 4](getting-started.md#4-choose-what-an-agent-may-write)).
2. In `chatgpt.env` or `remote.env`, replace `readonly` with `guarded`. It allows
   creating and editing notes, but not moving or deleting them.
3. Stop and restart the tunnel (A) or the server (B).

ChatGPT asks for confirmation before a write. In Claude, set each tool to ask or to
run alone in the connector's **Tool permissions**.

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

After an Optimike update, restart the tunnel or the server, then use **Refresh** on
the plugin in ChatGPT, and start a new conversation.

## Close the door

| You want to                    | Method A                                       | Method B                                                                                               |
| ------------------------------ | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Cut everything now             | Stop `tunnel-client`                           | `tailscale funnel reset`, which closes every Funnel of this computer, or stop the server               |
| Cut from another device        | Delete the key in OpenAI's **API keys** page   | Remove `vault:use` from the user in Auth0. A token already issued works until it expires, one hour at most |
| Remove it for good             | Delete the tunnel, the key and the plugin      | Reset Funnel, remove the connector, delete the API and the user in Auth0                               |

## If something is wrong

| You see                                                       | Look at                                                                                                                                        |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| No **Add custom MCP server** in ChatGPT                       | Your plan or your workspace administrator does not allow it                                                                                    |
| ChatGPT finds no tool while creating the plugin               | `tunnel-client run` must be running at that moment, with Obsidian open                                                                         |
| ChatGPT shows `{}` instead of a note                          | The `…RESULT_COMPAT` line is missing (A2 or B3)                                                                                                |
| Writes are accepted although the file says `readonly`         | The port is shared with another server (A2), or `MCP_WRITE_MODE` is already set in your system: a system variable wins over the file           |
| Claude cannot reach the server                                | The address answers `401` from your phone (B4); wait ten minutes after the first opening                                                       |
| Auth0: no connection is enabled for the client                | **Promote Connection to Domain Level** (B2)                                                                                                    |
| Auth0: access denied, or the client is not authorized         | Default permissions for third-party apps, and `vault:use` on your user (B2)                                                                    |
| You sign in, then the connector still says 401                | **RFC 9068** profile, the final slash of `OAUTH_ISSUER_URL`, and the same server address in Auth0 and in `remote.env`                           |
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
