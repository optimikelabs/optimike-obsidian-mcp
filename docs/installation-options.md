# Configuration for your installation

Install the MCP and Bridge bundle of the same release together. The server requires Atomic Write Bridge 0.10.1 or later for governed whole-note replacement, text patches and frontmatter patches. Atomic Write Bridge 0.9.0 or later supports governed Base and Canvas creation, 0.9.2 or later supports native date preparation, 0.10.0 or later checks Markdown against the vault, 0.11.0 or later proves the vault root for `verified-local` instructions, and 0.12.0 or later undoes a deletion, creates the missing folders of a move, moves a note placed in a Canvas and ticks a task. Bases Bridge 1.3.0 or later lets Obsidian’s engine check Base formulas, and 1.3.3 or later applies the sort saved in a view. See [Bridge Bundle, Upgrade and Rollback](bridge-packaging.md) and the [release notes](releases/).

The `operational` profile prefers governed writes; `full` retains compatibility tools. Select a profile for your clients and workflows. Permissions remain independent of catalog selection.

Clients sharing an HTTP backend and authenticated identity also share its quota. When receiving `429`, check counters and `Retry-After` before changing limits. `MCP_HTTP_IDENTITY_RATE_LIMIT_MAX` sets a workload-appropriate ceiling; for example, `1000` requests per 15-minute window may suit a busy local installation. This is an optional example, not a mandatory default or per-client isolation. Retain a finite limit and HTTP protections, and choose the ceiling for your exposure and usage. See [HTTP protections](http-multiclient-security.md).

Local REST API `5.4.0` was exercised on the read and governed-write paths described in [the performance follow-up](governed-performance.md), not every tool or plugin. Without a compatible FDM completion signal, certification retains its conservative wait. The [optional FDM integration](fdm-completion.md) concerns a specifically qualified add-on, not the unchanged upstream FDM plugin. Installers choose their plugins and settings.

FDM means **Frontmatter Date Manager**, the plugin that owns automatic note date
updates. The optional add-on signals completed processing to Atomic Write Bridge,
so the MCP can verify final bytes sooner without owning timestamp writes.
You do not need it: without it, edits are checked the same way, about 40 seconds later
with FDM's default settings. It is not available for FDM 1.7.0.
Installation is restricted to the audited FDM 1.6.0 build, with explicit backup
and rollback in [the procedure](fdm-completion.md#optional-installation-and-rollback).
If a receipt says `completionAddOn: outdated`, [replace the add-on](fdm-completion.md#replace-an-earlier-add-on).

Semantic search with the Smart Connections built-in model (default BGE Micro) needs the optional `@huggingface/transformers` package next to the MCP: `npm install @huggingface/transformers`. It is not installed by default because it adds about 470 MB; Ollama and OpenAI-compatible setups do not need it. See [embedders](../README_EMBEDDERS.md).
