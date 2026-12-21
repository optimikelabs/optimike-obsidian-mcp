# Multi-group headless-readonly Docker template

This directory provides a generic two-group (`group-alpha` / `group-beta`)
read-only deployment template aligned with the
[Linux headless multi-client pilot](../../docs/headless-multiclient-pilot.md).

## Files

- [`docker-compose.example.yml`](docker-compose.example.yml): two isolated
  `headless-readonly` services with separate loopback ports
  (`127.0.0.1:3011`, `127.0.0.1:3012`), separate Docker networks, read-only root
  filesystems, read-only vault mounts, and separate cache, state, and log
  volumes.
- [`.env.group.example`](.env.group.example): single-group environment template
  setting `NODE_ENV=production`, unique `MCP_AUTH_SECRET_KEY`, unique
  `MCP_AUTH_JWT_AUDIENCE`, explicit out-of-vault cache/state paths, and a
  confined `LOGS_DIR` inside `/usr/src/app/logs/<group>`.

## Isolation checklist

- **Secrets and audiences:** generate one distinct random `MCP_AUTH_SECRET_KEY`
  (>= 32 characters) and one distinct `MCP_AUTH_JWT_AUDIENCE` per group.
  `MCP_AUTH_JWT_AUDIENCE` rejects tokens missing `aud` or carrying another `aud`
  with HTTP `401` (even if two instances accidentally share a secret).
- **Sync accounts:** use **one dedicated pull-only Obsidian Sync account (or
  isolated vault replica) per group**. Never share a vault mount or Sync
  credential between groups.
- **Log boundary:** `LOGS_DIR` must remain inside the application root
  (`/usr/src/app/logs/<group>` in the image). Any absolute path outside
  `projectRoot` (such as `/var/log/optimike-mcp`) causes a fatal startup exit.
- **OS lock root (future write modes):** `filesystemLockRoot()` derives from the
  OS user home directory and ignores `XDG_STATE_HOME`/`LOCALAPPDATA`. It is not
  used in `headless-readonly`, and containers isolate it per container. Before
  enabling writes on a bare Linux host, use one OS account per group.
- **Loopback binding:** the host ports are bound to `127.0.0.1`. Do not bind to
  `0.0.0.0` on a host network without an audited TLS reverse proxy or gateway.
  If placing a gateway in front, forward `/mcp`, `/mcp/*`, and
  `/external-handoff` without mutation retries.
- **Optional semantic search:** each group needs its own semantic index
  generation and producer lock; read-only model weights
  (`TRANSFORMERS_MODEL_DIR`) may be mounted read-only into multiple containers.
  Each warm query encoder worker adds memory overhead and is released after
  `OBSIDIAN_HEADLESS_SEARCH_IDLE_SECONDS` (default `60`).

## Local isolation verification

Before deploying to a Linux host, run the portable multi-instance verifier:

```bash
npm run build
npm run test:multiclient-isolation
```

The script starts isolated synthetic `headless-readonly` servers and verifies
separate secrets, `MCP_AUTH_JWT_AUDIENCE` enforcement, backward compatibility
when `MCP_AUTH_JWT_AUDIENCE` is unset, cross-session rejection, path traversal
and symlink/junction rejection, search/listing/vault isolation, `LOGS_DIR`
boundary enforcement, fail-closed `operon_*` / `external_move_*` refusals, and
log/status redaction.
