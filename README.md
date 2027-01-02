# Optimike Obsidian MCP

[![Latest release](https://img.shields.io/github/v/release/optimikelabs/optimike-obsidian-mcp?display_name=tag&sort=semver)](https://github.com/optimikelabs/optimike-obsidian-mcp/releases/latest)

French version: [README.fr.md](README.fr.md) · [Documentation hub](docs/README.md) · [Operations](OPERATIONS.md) · [Security](SECURITY.md)

![Overview of Optimike Obsidian MCP between agent clients, Obsidian and governed external documents](docs/assets/readme/overview.en.svg)

Optimike Obsidian MCP gives MCP clients a governed operational surface over an Obsidian vault: live Desktop operations, resilient headless modes, Tasks and Operon, Bases and Canvas, semantic search, runtime observability, and bounded access to configured external documents. Release history lives in the [changelog](CHANGELOG.md) and the [release notes](docs/releases/).

## What this changes for you

Any connection lets an AI read a vault. Optimike Obsidian MCP matters when your AI writes to it: you can hand it the vault without re-checking behind it.

| You want to… | What the MCP does |
| --- | --- |
| Approve before the AI writes | It prepares a plan; what gets written is exactly what you approved, then it is verified. If the connection drops, the write is not blindly replayed. |
| Keep writing while it works | For a full replacement, the agent can pass the hash from its original read so planning refuses later edits. A change after planning still blocks the write. |
| Keep Bases, links and tasks correct | Obsidian-format properties, moves through Obsidian, deletion to the trash, Operon tasks through Operon. |
| Have your rules applied | Before each write, the AI is pointed to the `AGENTS.md` files that apply, from Claude, ChatGPT or Codex; a strict mode refuses the write until it has read them. |
| Find the right passage | Semantic search returns the passage that answers, with its lines. |

These guarantees apply to governed writes: Obsidian open and the Atomic Write Bridge plugin, whose writes stay off until you enable them in its settings. If your AI only reads your vault, file access or a lighter MCP is enough.

## Capability map

| Area                    | What the MCP provides                                                  | Main dependency                                            |
| ----------------------- | ---------------------------------------------------------------------- | ---------------------------------------------------------- |
| Notes                   | Read/search/direct edits plus governed note and Frontmatter operations | Vault; Local REST API + Atomic Write Bridge                |
| Bases and Canvas        | Queries, formula checks by Obsidian's engine, bounded writes, governed formulas and Canvas graph plans | Bases Bridge; Atomic Write Bridge                          |
| Tasks                   | Tasks-compatible Markdown plus 27 governed Operon tools                | Operon Developer API V1 through the Bridge                 |
| Semantic search         | Smart Connections index search                                         | `.smart-env` + Ollama, OpenAI-compatible or built-in model query embedding |
| Runtime                 | Shared SQLite cache, health, maintenance and degraded modes            | Local filesystem                                           |
| External documents      | Default-deny reads/handoff plus opt-in local move                      | Explicit root allowlist                                    |
| Headless administration | Guarded metadata and filesystem operations                             | Copied or dedicated vault                                  |

The canonical tool registry is documented in [Tool Surface](docs/obsidian_mcp_tools_spec.md).

## Runtime and transport

| Need                                     | Recommended runtime / transport                          |
| ---------------------------------------- | -------------------------------------------------------- |
| Local agent                              | stdio proxy                                              |
| Obsidian Desktop automation              | `live` or `hybrid`                                       |
| CI/server/synchronized copy              | `headless-readonly`                                      |
| Bounded writes on copied/dedicated vault | `headless-guarded`, then `headless-filesystem`           |
| Same-machine HTTP                        | authenticated loopback HTTP                              |
| Remote HTTP                              | reviewed TLS reverse proxy + private network; pilot only |

Runtime answers what the backend can execute. It does not decide how many tools the model should see.

## Tool surface profiles

| Need                                              | Profile     | Full live/hybrid size |
| ------------------------------------------------- | ----------- | --------------------: |
| General vault work, Base filters, sorts and views | `standard`  |                    39 |
| Notes, tags, Bases and Canvas authoring           | `authoring` |                    59 |
| Tasks / Operon workflows                          | `tasks`     |                    38 |
| Complete daily workflows with governed preference | `operational` | 102 |
| Explicit complete, admin and specialized surfaces | `full`      |                    109 |

The counts above exclude three optional asset tools: the current local configuration exposes 105 operational and 112 full tools. The local launcher explicitly selects operational; the package-wide unspecified default remains standard.

In 3.0, an unspecified profile defaults to `standard`. `smart_semantic_search` is the only registered semantic-search name; the former `smart_search` and `smart-search` aliases have been removed. `full` remains an explicit opt-in for the complete active-runtime surface. `bases_upsert_config` is a `full`-only whole-Base compatibility path; legacy whole-file config writes are default-off, while normal authoring uses bounded Base creation/row writes plus the governed formula family.

Select the profile before `tools/list`:

```bash
node dist/stdio-proxy.js --tool-profile standard
```

HTTP profile routes: `/mcp/standard`, `/mcp/authoring`, `/mcp/tasks`, `/mcp/full`, `/mcp/operational`.

Unqualified `/mcp` now uses `standard`; `/mcp/full` remains the explicit complete route. See [Tool Surface Profiles](docs/tool-surface-profiles.md).

## Quick start

**Paste this into Claude Code or Codex** (Claude Desktop alone cannot run it, but gets connected too). It needs [Node.js](https://nodejs.org) 22.13 or later, whose installer asks for your administrator password, and Obsidian Desktop.

```text
Install Optimike Obsidian MCP for me: run "npx -y optimike-obsidian-mcp@latest guide" and follow the instructions it prints. If npx is missing, first help me install Node.js LTS from https://nodejs.org.
```

Your AI shows you what will change, asks which vault to connect and whether it may write, installs the server and the plugins, connects Claude Code, Codex and Claude Desktop, then checks that everything answers. Writing stays off until you click **Allow** in Obsidian. The page it reads is [llms-install.md](llms-install.md). Later, paste `Update Optimike Obsidian MCP: run "npx -y optimike-obsidian-mcp@latest update" and follow what it prints.` The server and the plugins change together: Obsidian may reload its window once, after saving the open note. The previous version comes back on its own if the check fails.

**Prefer to do it by hand, or from source? Follow [Getting started](docs/getting-started.md)**: Obsidian settings, server, plugins, write switches, Claude Desktop, Claude Code or Codex, and a first verified note.

**ChatGPT, or Claude on the web and on your phone? Follow [Use your vault from ChatGPT and Claude](docs/connect-from-anywhere.md)**: OpenAI's tunnel, or your own protected HTTPS address.

From source, in short, with Node.js `>=22.13.0`:

```bash
git clone https://github.com/optimikelabs/optimike-obsidian-mcp.git
cd optimike-obsidian-mcp; git checkout "$(git describe --tags --abbrev=0)"  # latest release, not main
npm install
npm run build
node dist/stdio-proxy.js --tool-profile standard
```

Package binaries: `optimike-obsidian-mcp` (the server; with `guide`, `setup`, `update`, `rollback` or `uninstall`, the installer) and `optimike-obsidian-mcp-proxy`.

Codex configuration (`OBSIDIAN_BASE_URL` needs the HTTP server of Local REST API, off by default):

```toml
[mcp_servers.optimike-obsidian-mcp-stdio]
command = "node"
args = ["/path/to/optimike-obsidian-mcp/dist/stdio-proxy.js", "--tool-profile", "standard"]

[mcp_servers.optimike-obsidian-mcp-stdio.env]
OBSIDIAN_VAULT = "/path/to/vault"
OBSIDIAN_RUNTIME_MODE = "live"
OBSIDIAN_BASE_URL = "http://127.0.0.1:27123"
OBSIDIAN_API_KEY = "<local-rest-api-key>"
```

Keep real paths, API keys, journals and external-root configuration outside the repository and distributable vault content. Tunnel reference for ChatGPT: [ChatGPT through Secure MCP Tunnel](docs/chatgpt-secure-tunnel.md).

## Optional Obsidian integrations

Enable only the surfaces you use:

- [Local REST API](https://github.com/coddingtonbear/obsidian-local-rest-api) for live note, metadata and tag operations;
- bundled **Bases Bridge** for live Bases and governed formula CAS;
- bundled **Optimike Atomic Write Bridge** for governed Note replacement, body text patch, Frontmatter and Canvas `plan → apply → status → recover`, governed note deletion, governed Base and Canvas creation, and [undo](docs/undo.md) of the changes made to notes. Install the Bridges of the same release as the server ([minimum versions](docs/installation-options.md));
- **Smart Connections** for the local semantic index;
- **Operon Developer API V1** and bundled **Optimike Operon Bridge 0.9.11** for governed task operations. Optimike MCP `3.9.1` certifies official Operon `3.9.3` against Developer API V1 with Operon CLI `1.2.0` and Local REST API `5.1.0`; release admission follows the [proportionate qualification policy](docs/bridge-packaging.md#proportionate-release-qualification), with the exact-SHA Pilot 2 gate for changed or unqualified paths. The public Developer API contract and additive workflow boundary did not drift from `3.6.2`; Pilot 2 verifies native preview/apply, idempotent replay, stale-revision rejection, typed media, exact restoration and zero pending recovery. Future non-denied releases remain `compatible-provisional` until separately evidenced. The three bundled Bridges [recover their Local REST routes after late startup or reload](docs/bridge-lifecycle.md) without restarting the MCP or changing write authorization. Their [single verified release bundle](docs/bridge-packaging.md) preserves plugin settings and supports fenced rollback.
- **Obsidian Tasks** for Tasks-compatible Markdown parsing.

Operon mutations require the Bridge mutation setting plus:

```text
OPERON_MUTATIONS_ENABLED=true
```

Stale Operon snapshots remain read-only. No Operon route falls back to raw Markdown or private APIs. Official adoption and Daily/Weekly routing negotiate their exact additive grant on first use, including after a cold MCP start; a pending or refused grant still fails closed. Operon owns every opaque sealed plan and same-plan recovery. Task Type and Task Image stay scalar, Task Gallery stays an ordered array, and `__taskDataType` is read-only. Full compatibility, certified/provisional versions, recovery semantics and current API gaps live in the [Operon MCP contract](docs/operon-mcp-contract.md) and [CLI / Developer API audit](docs/operon-cli-audit.md).

Operon `3.6.0` exposes the public periodic Task Workflow plan as metadata-only, without a pre-apply task-source path. The exact-SHA release canary negotiates and previews periodic operations but skips periodic applies with reason
`public_task_source_projection_unavailable`. This contains the destructive canary
without disabling runtime tools; upstream public path projection is a nonblocking follow-up, and no full periodic certification is claimed. Core startup, adoption, media, Frontmatter Date Manager, idempotence and restoration gates remain mandatory.

## Governed operations

Governed Note replacement, body text patch, Frontmatter, Base formula and Canvas families are exposed atomically:

```text
plan → apply → status → recover
```

After timeout or transport loss, call `status` before `recover`; never create a blind replacement mutation. Durable plans are not bound to the profile that created them. When the vault keeps agent rules in `AGENTS.md`, every write plan lists the files that apply to the paths it writes, and `MCP_VAULT_INSTRUCTIONS=enforce` refuses writes until the agent has received them in their current version; the server proves they were served, not that they are followed ([Vault agent instructions](docs/vault-instructions.md)).

If the client lost the opaque plan reference, call `obsidian_list_pending_operations`. The readonly cockpit lists only pending or uncertain governed Obsidian receipts from the live runtime's already-open journals, with the exact domain `planRef` and the next safe action. It never exposes targets, idempotency keys, content, hashes or backend bindings, and it never invokes status, apply or recovery. See [Pending Operation Cockpit](docs/operation-cockpit-p5.md). Uncertain operations that nothing can settle are closed, after owner review, with `obsidian_operation_close` ([Administrative closure](docs/administrative-closure.md)).

## External document roots

External roots are disabled by default. They are an authorization broker, not an index, sync engine or backup system.

`external_handoff` is transport-aware:

- local stdio returns a verified short-lived `local_path`;
- authenticated direct HTTP may return an opt-in, identity-bound, single-use `http_ticket`;
- neither delivery mode authorizes mutation or reveals the physical source path.

`external_references_scan`, `external_move_plan` and `external_move_status` are
diagnostic only. `external_move_apply`, `external_move_rollback` and any automatic mutating recovery are disabled on every platform until an audited native handle-relative mutation primitive exists; the runtime reason is
`native_handle_relative_mutation_unavailable`. The `operational` profile does not list these two endpoints; `full` keeps them for callers that expect the stable unsupported result. The contract still preserves
redacted receipts, private SQLite snapshots, legacy-binding and stale session/binding checks, and exact-CAS evidence for a future implementation.

The MCP core does not embed PDF, Office or OCR engines. The caller owns binary extraction and verifies size and SHA-256.

See [External Roots Setup](docs/external-roots-setup.md).

## Semantic search

`smart_semantic_search` is the canonical semantic-search tool. It searches the local Smart Connections index. Query embedding can remain local through Ollama, use an OpenAI-compatible provider, or reuse the Smart Connections built-in model (BGE Micro by default) once the optional `@huggingface/transformers` package is installed. See [embedders](README_EMBEDDERS.md). In every mode (including `live`), `smart_semantic_search` requires a readable local vault (`OBSIDIAN_VAULT`, failing with `semantic_vault_unavailable` otherwise) and returns only existing Markdown notes that the direct read policy serves: dot-prefixed or MCP-excluded paths, symbolic links, junctions, hard links, deleted notes, and non-Markdown files (including `.canvas` files, even though `obsidian_read_note` reads Canvas files in `live` mode) are withheld, linked files no longer supply snippets, and lower-ranked notes fill the freed ranks. `folders` matches whole path segments. Set `granularity` to `sections` to get the heading sections and paragraphs that answer instead of whole notes, or to `both` to rank notes and sections together; the default `notes` keeps the previous result shape. A section result gives the note `path`, the Smart Connections `block_key`, its `headings` path, `lines` `[start, end]` (1-based, inclusive) and the `score`; with `with_snippets`, `snippet` holds those lines (at most 1,200 characters). Sections use the block vectors Smart Connections already computes for the active model (`.smart-env/smart_blocks/<model fingerprint>`); frontmatter blocks are not searched, and the `folders` and `tags` filters apply to the note of each section. Before answering, the server checks each section against the note as it reads now: `lines_verified: true` means the server found a current line range whose 32-bit hash matches the stored section hash, possibly at a new location after an edit above moved it. With `false`, the server returns the indexed line range without a snippet: the current range may be unavailable, may have no hash match, or may not have been located within the search budget. A vault without block vectors for the active model answers `semantic_sections_unavailable`. Without a Smart Connections store (`SMART_ENV_DIR` unset, or no usable vector), the search refuses with `semantic_index_unavailable`, whose message names what is missing.

See [Operations](OPERATIONS.md) for providers and cache behavior and the [standalone index producer](docs/semantic-index-producer.md) for opt-in index builds.

## Verification

```bash
npm run build
npm run test:runtime
npm run test:governed-note-replace-mcp
npm run check:operon
npm run test:external-roots
npm run test:docs
npm run test:package
npm run audit:production
```

Runtime suites use disposable vaults and run in Linux/Windows CI.

## Documentation

- [Installation choices](docs/installation-options.md) : profile, shared HTTP quota and optional FDM integration.
- [Documentation hub](docs/README.md)
- [Tool Surface Profiles](docs/tool-surface-profiles.md)
- [Tool Surface](docs/obsidian_mcp_tools_spec.md)
- [Runtime Capability Matrix](docs/runtime-capability-matrix.md)
- [Runtime Capability Doctor](docs/capability-doctor.md)
- [Bridge Lifecycle Recovery](docs/bridge-lifecycle.md)
- [Bridge Bundle, Upgrade and Rollback](docs/bridge-packaging.md)
- [MCP Routing Guide](docs/mcp-routing-guide.md)
- [Tool Routing Evaluation and Profile Decision](docs/tool-routing-evaluation-p6.md)
- [Operon MCP Contract](docs/operon-mcp-contract.md)
- [External Roots Setup](docs/external-roots-setup.md)
- [Headless Server Profile](docs/headless-server-profile.md)
- [Gateway Compatibility](docs/gateway-compatibility.md)
- [Vault agent instructions (AGENTS.md)](docs/vault-instructions.md) and [closing folders to AI access](docs/denied-folders.md) (`setup --denied-folders "<folder>"`). Name the folders to close: the tools of this server do not show their notes to the AI and do not write in them. It can still check a title or a link that it guesses, or read these notes through another access to your disk.
- [ADR Index](docs/adr/README.md)

## Credits

Created by **Optimike — Mickaël Ahouansou**.

## License

See [LICENSE](LICENSE).
