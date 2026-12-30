# Linux headless multi-client pilot

French version: [headless-multiclient-pilot.fr.md](headless-multiclient-pilot.fr.md)

Related docs: [Headless Server Profile](headless-server-profile.md), [HTTP Multi-client Security](http-multiclient-security.md), [HTTP Concurrency and Backpressure](http-concurrency-backpressure.md), [HTTP Observability](http-observability-contract.md), [Gateway Compatibility](gateway-compatibility.md), [Tool Surface Profiles](tool-surface-profiles.md), [Multi-group Docker Template](../deploy/multiclient-readonly/README.md)

## Decision

The first multi-agent Linux profile is a **read-only pilot on a copied or
dedicated vault**. It does not certify a personal live vault, remote Internet
exposure, or Desktop/plugin parity.

The automated proofs create disposable vaults and caches, start real
Streamable HTTP servers in `headless-readonly`, and verify concurrent clients
and cross-instance isolation:

```bash
npm run test:http-headless-multiclient
npm run test:multiclient-isolation
```

`test:http-headless-multiclient` runs on Ubuntu and Windows CI (Node 22 in
`.github/workflows/runtime.yml`). It proves the portable server contract; a
real Linux host remains an operational field gate.

## Capability matrix

| Capability                                                       | Linux `headless-readonly` | Required source                              | Pilot statement                                                                                                                          |
| ---------------------------------------------------------------- | ------------------------- | -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Streamable HTTP, sessions, JWT identity, quotas and backpressure | Yes                       | Optimike MCP process                         | Automated with distinct concurrent clients; unqualified `/mcp` maps to `standard`, `/mcp/<profile>` selects a profile (e.g. `/mcp/full`) |
| Liveness, readiness and sanitized status                         | Yes                       | HTTP runtime and filesystem cache            | Automated; path existence alone is not readiness                                                                                         |
| Vault list, read, frontmatter key and global search              | Yes                       | Copied/dedicated vault plus filesystem cache | Automated on disposable fixtures; `obsidian_get_frontmatter` requires `OBSIDIAN_HEADLESS_DIRECT_READS=true`                              |
| Note links (`obsidian_note_links`)                               | Optional                  | Persistent headless link index               | Omitted unless `OBSIDIAN_HEADLESS_LINK_INDEX=true`; Desktop `MetadataCache` semantics remain live-only                                   |
| Legacy Markdown tasks                                            | Yes                       | Markdown/filesystem cache                    | Read-only; not the native Operon filter engine                                                                                           |
| Bases list/query                                                 | Yes                       | Local `.base` and Markdown fallback          | Read-only local fallback; `bases_get_schema` refuses with `base_schema_requires_obsidian`                                                |
| External-root read and HTTP ticket handoff                       | Optional                  | Explicit root allowlist and `external:read`  | Covered by the separate handoff and gateway suites                                                                                       |
| Direct vault, frontmatter, tag, Bases or Canvas write tools      | No                        | Guarded/filesystem write or live profile     | Not registered in `headless-readonly`                                                                                                    |
| External move diagnostics and disabled mutations                 | No over direct HTTP       | Local stdio (diagnostics only)               | Registered in `ALL_MODES` (e.g. `/mcp/full`); direct HTTP refuses scan/plan/status (`capability_denied`), apply/rollback refuse everywhere |
| Live Obsidian reads/writes                                       | No                        | Obsidian Desktop and Local REST API          | Never inferred from filesystem freshness                                                                                                 |
| Operon native filters and mutations                              | No                        | Live Obsidian Operon Bridge                  | Mutation tools stay registered in `ALL_MODES` (e.g. `/mcp/full`) and fail closed (`SERVICE_UNAVAILABLE`, `operon_filesystem_desktop_required`, `retryable: false`); a validated snapshot supports bounded reads only |

## Pilot environment

Keep the HTTP listener on loopback during the first run, set
`NODE_ENV=production` explicitly, and keep **all** mutable paths outside the
vault:

```bash
NODE_ENV=production
OBSIDIAN_RUNTIME_MODE=headless-readonly
OBSIDIAN_VAULT=/srv/obsidian/group-alpha-vault
OBSIDIAN_CACHE_SOURCE=filesystem
OBSIDIAN_ENABLE_CACHE=true
OBSIDIAN_SHARED_CACHE_DB_PATH=/var/lib/optimike-mcp/group-alpha/cache/shared-cache.sqlite
OBSIDIAN_HEADLESS_DIRECT_READS=true
OBSIDIAN_HEADLESS_SEARCH=true
OBSIDIAN_HEADLESS_BASES_SELECTION=true
OBSIDIAN_HEADLESS_READ_PROVENANCE=true
SEMANTIC_SEARCH_PREWARM=false
# LOGS_DIR must stay inside the installation root (projectRoot), otherwise startup exits fatally.
LOGS_DIR=/opt/optimike-obsidian-mcp/logs/group-alpha
XDG_STATE_HOME=/var/lib/optimike-mcp/group-alpha/state
MCP_WRITE_MODE=readonly
MCP_TRANSPORT_TYPE=http
MCP_HTTP_HOST=127.0.0.1
MCP_HTTP_PORT=3010
MCP_HTTP_PORT_RETRIES=0
MCP_AUTH_MODE=jwt
MCP_AUTH_SECRET_KEY=<unique-random-secret-min-32-chars-outside-repo>
MCP_AUTH_JWT_AUDIENCE=urn:optimike-mcp:group-alpha
# Optional: require explicit scopes on /mcp, /statusz, and /external-handoff.
# MCP_AUTH_REQUIRED_SCOPES=vault:read
```

Key isolation constraints verified against the current code:

- **`NODE_ENV=production` is required.** `src/config/index.ts` defaults to
  `development`; without `NODE_ENV=production`, omitting `MCP_AUTH_SECRET_KEY`
  falls back to the shared development identity instead of failing closed.
- **`LOGS_DIR` is confined to the installation directory (`projectRoot`).**
  `ensureDirectory(env.LOGS_DIR, projectRoot, "logs")` rejects any absolute path
  outside the install tree (such as `/var/log/optimike-mcp`) and exits with
  code `1`. On a bare host sharing one installation tree, use a per-group
  subdirectory inside `projectRoot` (for example
  `/opt/optimike-obsidian-mcp/logs/<group>`) or deploy one installation tree per
  group. In the Docker image, `appuser`/`appgroup` uses fixed UID/GID
  `10001:10001` with `/var/lib/optimike-mcp/cache`,
  `/var/lib/optimike-mcp/state`, and `/usr/src/app/logs` pre-created and owned
  by `10001:10001`; mount each group's dedicated named log volume directly at
  `/usr/src/app/logs` with `LOGS_DIR=/usr/src/app/logs`.
- **State, cache, and OS lock paths.**
  - `OBSIDIAN_SHARED_CACHE_DB_PATH` defaults to
    `<vault>/.obsidian/optimike-mcp/shared-cache.sqlite` (inside the vault);
    always set it outside the vault, especially with `ReadOnlyPaths`.
  - Operation journals (`obsidian-note-replace`, `obsidian-base-formula`,
    `obsidian-canvas`, `vault-instructions`, `external-moves`) default under
    `$LOCALAPPDATA/optimike-obsidian-mcp/` if `LOCALAPPDATA` is set (even on
    Linux!), then `$XDG_STATE_HOME/optimike-obsidian-mcp/`, then
    `~/.local/state/optimike-obsidian-mcp/`. Leave `LOCALAPPDATA` unset on
    Linux (or set both `LOCALAPPDATA` and `XDG_STATE_HOME` to the same
    per-group directory). `obsidian-note-replace`, `obsidian-base-formula`,
    `obsidian-canvas`, and `vault-instructions` are scoped by a hash of
    `(runtimeMode, baseUrl, vault)`; `external-moves.sqlite` is **not** scoped
    by that hash. Read-only queries do not create these journals, but setting
    per-group state directories keeps writable state isolated (especially with
    `ProtectHome=true`).
  - The headless write lock root (`filesystemLockRoot()` in
    `src/services/operations/headlessWriteAuthority.ts`) derives from
    `os.userInfo().homedir` (`~/.local/state/optimike-mcp/headless/locks/<binding>`
    on Linux, `AppData\Local\optimike-mcp\headless\locks\<binding>` on Windows)
    and **ignores `XDG_STATE_HOME` and `LOCALAPPDATA`** (overridable only under
    `NODE_ENV=test` via `OPTIMIKE_TEST_HEADLESS_LOCK_ROOT`). It is unused in
    `headless-readonly`. Before enabling any write mode across multiple groups,
    run each group under a dedicated OS account or isolated container.
- **Authentication and audience binding.** In `MCP_AUTH_MODE=jwt`, the server
  verifies the signature, expiration, `cid`/`client_id`, and non-empty
  `scp`/`scope`; it does **not** verify `iss`, and verifies `aud` only when
  `MCP_AUTH_JWT_AUDIENCE` is set (rejecting tokens missing `aud` or carrying a
  different `aud` with HTTP `401`). Always provision a distinct random
  `MCP_AUTH_SECRET_KEY` (32+ chars) **and** a distinct `MCP_AUTH_JWT_AUDIENCE`
  per group. If you need issuer/JWKS verification, use `MCP_AUTH_MODE=oauth`
  (`OAUTH_ISSUER_URL` and `OAUTH_AUDIENCE` are mandatory there). Use separate
  bearer identities for separate agents; a display label is never an
  authorization identity.
- **Ports.** `MCP_HTTP_PORT` defaults to `3010` and `MCP_HTTP_PORT_RETRIES`
  defaults to `0` (range `0`–`15`). Assign a distinct loopback port per group
  and keep retries at `0` so port collisions fail fast.
- **Semantic index (optional).** Each group requires its own vault index
  generation (`SMART_ENV_GENERATION_POINTER`, `SMART_ENV_QUERY_FINGERPRINT`,
  and producer lock `.producer-lock.sqlite`). Model weights in
  `TRANSFORMERS_MODEL_DIR` can be shared read-only, but each process loads its
  own query encoder worker (released after
  `OBSIDIAN_HEADLESS_SEARCH_IDLE_SECONDS`, default `60`).

## Upgrading volumes from an older image

The image runs as UID and GID `10001:10001`. Images up to 3.23.5 used an ID
chosen by Alpine. The new image may not be able to write to a volume that an
older image created.

Stop the container. Check the exact volume names with `docker volume ls`
(Compose adds a project prefix): if a name is wrong, Docker silently creates a
new empty volume. Then run this once for each writable volume (cache, state and
logs):

```bash
docker run --rm -u 0 -v <volume>:/data <new-image> chown -R 10001:10001 /data
```

For a bind mount, replace `<volume>` with the absolute host path. On Linux, this
changes the owner of the host files themselves, including any other file system
mounted below that folder: use only a folder dedicated to this server. Do not
run this command on the vault, which only needs to be readable by `10001`. Every
note must be readable: one unreadable note makes search fail.

If the cache volume is not writable, the server exits with code `1` and names
the cache path on stderr. If the logs volume is not writable, the server starts
but writes no log file.

## Multi-group isolation rules

When hosting multiple independent groups on one Linux host:

- Use **one dedicated pull-only Obsidian Sync account (or isolated vault
  replica) per group**. Never share a single vault directory or Sync account
  across distinct groups.
- Use a dedicated non-root OS user (or isolated container with separate
  networks and read-only vault mounts) per group. See the generic two-group
  template in [deploy/multiclient-readonly/](../deploy/multiclient-readonly/README.md).
- Any symlink or junction inside a vault causes whole-listing fail-closed
  refusals on root `obsidian_list_notes` and `bases_query` (and requires
  `--exclude-path` when building a semantic index).

## Minimal systemd template

This template intentionally exposes only loopback. Adapt paths and secret
management to the host:

```ini
[Unit]
Description=Optimike Obsidian MCP headless pilot (group-alpha)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=optimike-alpha
Group=optimike-alpha
WorkingDirectory=/opt/optimike-obsidian-mcp
EnvironmentFile=/etc/optimike-mcp/group-alpha.env
ExecStart=/usr/bin/node /opt/optimike-obsidian-mcp/dist/index.js
Restart=on-failure
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadOnlyPaths=/srv/obsidian/group-alpha-vault
ReadWritePaths=/var/lib/optimike-mcp/group-alpha /opt/optimike-obsidian-mcp/logs/group-alpha

[Install]
WantedBy=multi-user.target
```

Validate the effective unit and filesystem permissions before starting it. The
service account needs read access to the group's vault and write access only to
its own state/cache directory and its `LOGS_DIR` inside `projectRoot`.

## Reverse proxy or gateway

A gateway is optional. It is useful only when an access plane must add TLS,
network policy or routing. Optimike MCP still verifies the bearer identity and
owns scopes, write policy, root permissions, CAS, idempotency and rollback.

For the first gateway pilot, use the tested
[agentgateway transparent HTTP route](agentgateway.transparent.example.yaml).
It must forward:

- `/mcp` and `/mcp/*` (profiled routes such as `/mcp/standard`,
  `/mcp/operational`, `/mcp/full`), plus `/external-handoff`;
- `Authorization`, `Mcp-Session-Id` and `X-External-Handoff-Ticket`;
- streaming, cancellation, `429`, `503` and `Retry-After`.

Do not enable mutation retries. Do not trust `Forwarded` or `X-Forwarded-For`
unless the immediate proxy is explicitly configured and overwrites untrusted
values. Binding Optimike directly to `0.0.0.0` on a host network is not part
of this pilot (inside a Docker container, publish strictly to `127.0.0.1`).

## Field run

1. Create a copied or dedicated, non-sensitive vault (one pull-only Sync
   account per group when Sync is used).
2. Keep cache, state, logs (inside `projectRoot`), and secrets outside the
   vault.
3. Set `NODE_ENV=production`, a unique `MCP_AUTH_SECRET_KEY`, and a unique
   `MCP_AUTH_JWT_AUDIENCE` per group.
4. Run `npm run test:http-headless-multiclient`.
5. Run `npm run test:multiclient-isolation`.
6. Run `npm run smoke:headless-server-profile` against the copied vault.
7. Start the loopback systemd service (or the Docker Compose template) and
   connect two real agent clients with different bearer identities.
8. Verify `/healthz`, `/readyz` and authenticated `/statusz`.
9. Exercise list, read, search, tasks and Bases for at least 30 minutes.
10. Confirm that direct vault/frontmatter/tag/Bases/Canvas write tools are
    absent, that `operon_*` mutations fail closed with
    `operon_filesystem_desktop_required` (`retryable: false`), that
    `external_move_*` tools refuse over direct HTTP, and that no vault file
    changed.

Go only when all steps are green. No log record may contain bearer tokens,
authentication secrets or note content; structured HTTP completion records
must also omit physical vault paths. Keep the deployment in pilot if a reverse
proxy, gateway, real OAuth issuer or remote network boundary has not been
reviewed on the target host.
