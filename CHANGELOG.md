# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- A headless hybrid search no longer crashes the server when the local query encoder outlasts its 10-second limit. The supervisor terminated the semantic worker inside a synchronous ONNX Runtime call, whose Node binding then aborted the whole process (`terminate called after throwing an instance of 'Napi::Error'`, exit code 134). An encoding worker is now asked to leave and does so once the native call returns; until then, searches return lexical results with `semanticStatus: "unavailable"` and no second semantic worker starts. A native call that never returns keeps hybrid ranking off until the server restarts. Stopping the server itself during such a call can still end with code 134.
- A server that cannot start now says why on stderr before it exits with code 1. An unusable shared cache names the database path, the SQLite cause and `OBSIDIAN_SHARED_CACHE_DB_PATH`. An occupied HTTP port, an unwritable write journal and other startup failures name the failed step and a known error code. An `MCP_HTTP_PORT` above 65535 names the setting instead of printing a Node stack. The text of a system or dependency error is never printed, because it can hold a private path or a credential. An uncaught exception or an unhandled rejection now also exits with code 1 after a clean shutdown; it exited with 0, so a supervisor set to restart on failure did not restart the server. `SIGTERM` and `SIGINT` still exit with 0. Stdout still carries only MCP messages in stdio mode.

- `docker build` works again from a clean checkout. The build stage inherited `NODE_ENV=production`, so `npm ci` left out TypeScript and the build stopped with `tsc: not found`. CI now builds the image.
- `smart_semantic_search` `outputSchema` now emits JSON Schema 2020-12 compatible `results[].lines` (`z.array(z.number()).length(2).optional()`, producing `items: { type: "number" }` with `minItems: 2` / `maxItems: 2` instead of a draft-07 array `items` tuple), restoring compatibility with MCP clients that validate tool output schemas against JSON Schema 2020-12 (such as Claude Code 2.1.357+). `scripts/test-tool-input-schemas.mjs` now validates both `inputSchema` and `outputSchema` of every published tool across live and headless profiles with Ajv 2020-12.

### Added

- `MCP_VAULT_INSTRUCTIONS_HTTP_READER_SCOPE=session|identity` (default `session`) adds opt-in verified-identity scoping for the in-memory vault-instructions read ledger on Streamable HTTP: when set to `identity`, authenticated HTTP requests key `AGENTS.md` read proofs on their verified OAuth/JWT identity (preserving `X-Optimike-Reader-Context` when sent) so direct HTTP clients that recreate MCP sessions between tool calls (such as ChatGPT) can operate in `MCP_VAULT_INSTRUCTIONS=enforce` without losing read proofs across sessions, while keeping separate identities isolated, invalidating proofs whenever an instruction file changes on disk, and keeping unauthenticated HTTP requests session-scoped. Invalid values fail closed at startup with `vault_instructions_http_reader_scope_invalid` and no value echo. See [vault-instructions.md](docs/vault-instructions.md#settings).

- `MCP_HTTP_CHATGPT_RESULT_COMPAT=off|auto|always` (default `off`) extracts the existing root `"content"` → `"note_content"` ChatGPT result compatibility transform into a shared helper (`src/mcp-server/transports/chatgptResultCompat.ts`) reused by both the stdio proxy (`MCP_PROXY_CHATGPT_RESULT_COMPAT=1`) and Streamable HTTP sessions, preserving `isError` responses, collisions, duplicate keys, nested keys, formatting, and non-JSON text. In `auto` mode it activates only for ChatGPT/OpenAI sessions (`clientInfo.name` or `User-Agent`) and never for `claude`, `anthropic`, `codex`, `antigravity`, or standard MCP clients; invalid values fail closed at startup with `http_chatgpt_result_compat_invalid` and no value echo. See [Operations](OPERATIONS.md#chatgpt-direct-http-result-compatibility).

- Native RFC 9728 Protected Resource Metadata discovery and RFC 6750 `WWW-Authenticate` challenges in `MCP_AUTH_MODE=oauth` HTTP mode: setting `OAUTH_RESOURCE_URL` (strictly validated `https://` URL, or loopback `http://127.0.0.1` / `http://localhost` / `http://[::1]` outside `NODE_ENV=production`, without credentials, query, fragment, or non-canonical paths; invalid values fail closed at startup with `oauth_resource_url_invalid` and no value echo) exposes read-only `GET /.well-known/oauth-protected-resource` and `GET /.well-known/oauth-protected-resource/mcp` (plus the path-inserted well-known route for another resource path suffix) returning `resource`, `authorization_servers`, `bearer_methods_supported: ["header"]`, and `scopes_supported` when `MCP_AUTH_REQUIRED_SCOPES` is set. OAuth `401` and `403` responses emit `WWW-Authenticate: Bearer` with `resource_metadata` (when configured) and `error="invalid_token"` or `error="insufficient_scope"`, and `WWW-Authenticate` is exposed via CORS in OAuth mode. Strict RFC 9068 `client_id`/`cid` enforcement is preserved (`azp`-only tokens remain rejected). `MCP_AUTH_MODE=jwt` and unauthenticated development modes are unchanged (`/.well-known/oauth-protected-resource*` returns `404` and no `WWW-Authenticate` header is emitted). See [Operations](OPERATIONS.md#oauth-21-resource-server-and-rfc-9728-discovery) and [OSS gateway compatibility](docs/gateway-compatibility.md#deployment-boundary).

- `MCP_AUTH_JWT_AUDIENCE` (optional, unset by default) adds opt-in audience (`aud`) verification in `MCP_AUTH_MODE=jwt`: when set (single non-empty identifier up to 512 characters, without whitespace or control characters), `jwtVerify` requires a matching `aud` claim and rejects tokens missing `aud` or carrying another `aud` with HTTP `401` (and refuses the development auth bypass if `MCP_AUTH_SECRET_KEY` is omitted). When unset or empty, `jwt` mode behavior is unchanged. An invalid value stops startup with `jwt_audience_invalid`, without echoing the value. Also adds a generic multi-group read-only Docker Compose template (`deploy/multiclient-readonly/`), an isolation verifier (`scripts/test-multiclient-isolation.mjs`), and aligns [headless-multiclient-pilot.md](docs/headless-multiclient-pilot.md) / `.fr.md` with the current runtime (`LOGS_DIR` confined to the installation tree, `NODE_ENV=production`, state and lock paths, fail-closed registration of `operon_*` and `external_move_*`, `/mcp/*` profile routing, and one pull-only Sync account per group).

- `OBSIDIAN_HEADLESS_LEXICAL_CACHE_MAX_MB` (integer from 16 to 1,024, default `256`) adjusts the estimated MiB budget for retained compact ranked lexical indexes in the headless primary search worker (stored in external `ArrayBuffer` memory outside the 640 MiB V8 worker heap). The overflow worker stays capped at `min(16, cacheMb)` MiB. An invalid value stops startup with `lexical_cache_budget_invalid`, without echoing the value. See [filesystem search](docs/headless-server-profile.md#optional-filesystem-search).

- `OBSIDIAN_HEADLESS_BASES_DECLARED=true` (off by default) adds a declared tier to headless `bases_query`: when the strict selector refuses a Base, its global and active view filters in a closed grammar (boolean groups, comparisons, `contains`/`startsWith`/`endsWith`, `file.inFolder()`, `file.hasProperty()`, file fields, `link()`, `list()`, accented property names, unquoted `- [[X]]` links) return rows labeled `selectionTier: declared`, `desktopIdentical: false`, `evaluate: false`, ordered by path, with omitted formula columns listed, an ignored saved view limit reported and notes with atypical or malformed values counted instead of failing the view. Formula references, `this`, links, tags, file dates, clock functions, regular expressions and list or string transforms in a filter refuse with a structural position (`declaredBaseFeature`, `declaredBaseConstruction`) and no expression. There is no 500-note limit; a bounded property index reuses a note only while its size, times and inode are unchanged. On Windows 11 over a vault of about 9,000 notes, 49 views of 8 Bases were served: 48 with the same row sets as Obsidian Desktop, one with a saved limit as a superset; 21 views refused. See [declared Bases tier](docs/headless-server-profile.md#declared-bases-tier).

- `obsidian_note_create_apply` accepts optional `completionMode: deferred | verified` (default `deferred`, the previous behavior), like the note replacement, text patch and frontmatter patch applies. While automatic dates settle, apply and status receipts give `postflight.checkAfter` (UTC) and `postflight.reason: modified_time_settlement` (and status before `checkAfter` returns the durable `pending` receipt without rereading the Bridge); `verified` waits for the sealed observation window, never longer than that window plus one second even if the clock stalls or moves backward, and returns the still-pending receipt (`applying`, or `outcome_unknown` after a lost create reply) with `checkAfter` and `nextAction: status` if settlement is still pending. Headless publication accepts both modes and answers as before. See [durable creation](docs/durable-note-create-m4.md#completion-modes).

- `OBSIDIAN_HEADLESS_SEARCH_IDLE_SECONDS` (integer from 60 to 3,600; unset keeps 60) sets how long the headless primary search worker and the hybrid semantic worker stay warm after their last search. Without it nothing changes. With a client that searches about every 70 seconds, the default restarts both workers cold before each search: in a Linux container (8,921-note synthetic vault, 73,887-row generation, local e5-small encoder), 7 of 8 hybrid searches then returned lexical results with `slow` (median 3.9 s); with 600 seconds, 8 of 8 were hybrid (median 1.2 s) and container memory peaked at 1,296 MiB, as with sequential searches. An invalid value stops startup with `headless_search_idle_invalid`, without echoing the value. See [filesystem search](docs/headless-server-profile.md#optional-filesystem-search).

- `SMART_ENV_GENERATION_MAX_ROWS` (integer from 1 to 88,000, default `60000`) and `OBSIDIAN_HEADLESS_HYBRID_SEARCH_HEAP_MB` (integer from 256 to 1,024, default `256`) set the row limit of an external semantic generation and the heap limit of the hybrid search worker. Without them nothing changes. A row limit above 60,000 requires a heap of at least 640 MiB; the vector, metadata and dimension limits are unchanged. An invalid value or combination stops startup with `semantic_budget_invalid`, without echoing the value. A generation over the configured limit is still refused with lexical results, `semanticStatus: "unavailable"` and the memory-budget reason. See the [headless server profile](docs/headless-server-profile.md#optional-hybrid-ranking).

- Without Obsidian, every receipt of a sealed note replacement carries `dateRewrite`: the SHA-256 of the content sent and of the sealed result, the exact list of date fields the date policy rewrote, and whether everything else is byte-identical. The [revert contract](docs/headless-server-profile.md#reverting-a-note-to-a-save-journal-version) documents the route back to a save journal version (a governed replacement) and what it restores.
- Live and shared-cache global search report their `source` and flag incomplete results in `coverage`. Each request has a 40-second budget. Live search scans up to 1,000 candidates and shared-cache search keeps up to 1,000 matching notes. Abandoned searches stop waiting for outstanding reads. External-move inventory refuses partial search results.
- Smart Connections semantic hits report their vector file (with unrelated legacy filenames redacted to their subdirectory or `null`), recorded model fingerprint, hash-based freshness (`freshness_basis: "smart_connections_read_hash32_low_byte"`) and query compatibility with its basis (`compatibility_basis`: fingerprint computed from the encoder's self-reported `/health`, optional `SMART_ENV_COMPATIBILITY_CANARY=true` witness re-encoding, or built-in profile; `SMART_ENV_QUERY_FINGERPRINT` remains isolated to external generations). The response-level compatibility basis is the strongest observed among returned hits; a profile match or a one-note canary does not establish that the query and document encoders share a vector space. Results with stale or unknown freshness carry `freshness_warning`, and partial compatibility exclusions carry `compatibility_warning` and `incompatible_exclusion_reasons`. (PR #375)

- `MCP_AUTH_REQUIRED_SCOPES` (optional, empty by default): the HTTP server then requires every listed scope on the verified token for `/mcp` (every tool profile), `/statusz` and `/external-handoff`, and refuses other requests, including the development identity, with a closed `403 FORBIDDEN` that names no scope. An invalid value stops startup without echoing it. (PR #374)
- Laboratory mode to create new notes while Obsidian is closed: a sealed `note-create` plan is published by a single link from a private file, the server never removes, renames or rewrites a vault path, and an interrupted creation is settled by status without being run again. The server refuses to start without an explicit protection (`unprotected-lab`, or `linux-mount` on Linux) and a staging directory on the vault's volume. See the [headless server profile](docs/headless-server-profile.md#creating-new-notes-without-obsidian-laboratory).
- With `OBSIDIAN_HEADLESS_DIRECT_READS=true`, `headless-readonly` publishes the read-only `obsidian_get_frontmatter`. It reads one key from the Markdown with the response Desktop gives. It looks up the path Local REST would look up, and refuses with `frontmatter_requires_obsidian` when the result could differ from Desktop's metadata cache: invalid, oversized or costly YAML, duplicate keys, a closing fence the two parsers read differently, or a path Desktop indexes but the direct reader does not serve. (PR #361)

### Changed

- The bundle ships Atomic Write Bridge 0.11.0 and Bases Bridge 1.3.3. Atomic Write Bridge 0.11.0 can prove the vault root for `MCP_VAULT_INSTRUCTIONS_SOURCE=verified-local`. With Bridge 0.10.1, the server logs a warning and reads instruction files through Local REST API. Operon Bridge stays at 0.9.9.

- Headless ranked and hybrid search now raises the visible-entry ceiling from `12,000` to `50,000` (`DEFAULT_MAX_ENTRIES`) and stores per-note BM25F lexical indexes in a compact packed UTF-8 representation (`src/services/compactLexicalIndex.ts`: one contiguous `ArrayBuffer` per non-empty note with sorted unique keys, uint32 byte offsets and counts; empty notes share a zero-allocation singleton), replacing per-note JavaScript `Map` instances and duplicated string keys. On a synthetic 20,000-note corpus (120 unique terms per note, Windows 11, Node with `--expose-gc`, `scripts/benchmark-compact-lexicon.mjs`), accounted index size dropped from `206.47 MiB` to `44.20 MiB` (`4.67x`), tracked memory (`used_heap_size + external_memory`) from `104.04 MiB` to `48.67 MiB` (`2.14x`), V8 heap delta from `104.04 MiB` to `6.92 MiB` (`15.0x`), and cold query latency across four queries from `57.96 ms` to `49.51 ms` (build time `1,876.1 ms` vs `2,385.8 ms`, exact BM25F parity verified). Exact BM25F scores, tie-breaking, Unicode normalization, punctuation rules, exclusions, freshness and provenance are preserved. A fail-closed per-request compact index guard (`max(cacheBudgetBytes, 128 MiB)`) refuses extreme requests with `headless_search_budget` instead of risking a silent worker OOM. See [filesystem search](docs/headless-server-profile.md#optional-filesystem-search).

- Note creation receipts (`obsidian_note_create_*`) now give `postflight` as an object, `{ status, reason?, checkAfter? }`, as the other governed writes do; `postflight.status` keeps the former string values (`pending`, `verified`, `unverified`). A client that compared `postflight` with a string must read `postflight.status`.

- A headless search that finds the primary search worker busy now waits for it, up to 4 seconds behind a warm search and up to 20 seconds behind the first search of a new worker, before it takes the overflow worker. The wait counts toward the search's 30-second deadline, and a search that held the overflow worker only while waiting does not restart its 10-second idle delay. A cold overflow worker read and tokenized the whole scope next to the primary one: in a Linux container (same synthetic vault), bursts of four hybrid searches from one client raised container memory to 1,793 MiB; they now peak at 1,294 MiB, and the 12 replies of three warm bursts are all hybrid instead of 3 falling back to `slow`. A burst on a cold server still has 2 of its 4 requests refused by the HTTP admission queue, as before. Two searches can still run at once and excess searches are still refused with `headless_search_busy`. Results are unchanged.

- The hybrid semantic worker keeps only the vectors, norms and compact metadata it scores with: the validated source proofs, note entries and section references of a generation are released once it is loaded. Results, coverage, freshness and refusals are unchanged.
- Headless ranked and hybrid searches reuse more lexical indexes on large vaults. The primary worker now keeps up to an estimated 256 MiB of indexes and stays warm for 60 seconds after its last search. The overflow worker keeps 16 MiB for 10 seconds. Idle shutdown waits for active searches to finish. When space runs out, the cache evicts the least recently used indexes outside the current search and retains the note text. Results, coverage, freshness, provenance and refusals are unchanged. On Windows 11 with Node 24, the server process peaked at 1,572 MiB with sequential searches and 2,002 MiB with overlapping hybrid searches. In a Linux container, only a synthetic vault (8,921 notes, 73,887-row generation) was measured since, with the results given in the entries above; real vaults remain unverified there. See [filesystem search](docs/headless-server-profile.md#optional-filesystem-search) and [hybrid memory usage](docs/headless-server-profile.md#optional-hybrid-ranking).
- Warm headless hybrid searches spend less time between the lexical ranking and the reply. The semantic worker sends a generation's note and section metadata once per search worker, then only positional scores in transferred buffers; every reply of a search worker, a refusal or a timeout included, names the generation whose metadata it holds, and the supervisor claims none while a search runs; fusion selects its top candidates without sorting every note; section hashes of the current generation are reused for an unchanged note text (keyed by its SHA-256, or by the observed note for 32-bit hashes; at most 16,000 notes, 131,072 line ranges in all and 4,096 per observed note; emptied when the generation changes); ranked search reuses the postings of up to 64 recent terms while every lexical index of its scope stays cached, and an index that leaves the cache, an unreadable note included, is no longer retained; and a warm `detailed` search, like a `compact` one, matches cached text before confirming every cached version, falling back to a fresh scan on any change or refusal. On a synthetic vault of 10,000 notes and 50,000 sections (384 dimensions), warm hybrid latency fell from 270 to 173 ms (`compact`) and from 289 to 162 ms (`detailed`). Results, scores, ties, coverage, freshness, provenance and refusals are unchanged.
- **Breaking for clients that read the expected bytes in a headless creation or replacement plan:** the plan's `expectedContentSha256` (creation), `afterSha256` and `dateRewrite.resultSha256` (replacement) now name a preview, not the published file, whenever the application sets a date in another second than the plan (nearly always for a creation). Read them in the receipt of the application or of a later status, once `dateRewrite.appliedAt` is present. The reason: without Obsidian, creation and modification dates take the time of the application, as Obsidian with Frontmatter Date Manager does (decision of 2 December 2026). A sealed `note-create` or `note-replace` plan seals everything but the date values the application sets, which its receipt shows as a preview (`dateRewrite.datesSetAt: "apply"`); the application sets at the server's time only the fields the vault's date policy dates then, keeps every other date entry of the replaced note, refuses any other difference with the plan (`headless_markdown_seal_seal`, `headless_markdown_seal_dates`), and its receipt (`dateRewrite.appliedAt`, `resultSha256`, `afterProof`, `expectedContentSha256`) names the published file once `committed`. `planDigest` does not change. Plans sealed before this keep their sealed dates. See [Dates of a write without Obsidian](docs/headless-server-profile.md#dates-of-a-write-without-obsidian).
- **Breaking for clients that read `vector_freshness`:** a Smart Connections semantic hit whose recorded read hash matches the current text now reports `vector_freshness: "read_hash_match_unverified"` (also the `result_freshness` key and the tool description) instead of `fresh`: nothing ties the stored vector to that text, so a vector computed on another input matched the hash and was labelled fresh. `stale`, `unknown`, ranking, scores and provenance are unchanged.
- `smart_semantic_search` publishes its MCP `outputSchema` and `structuredContent`, normalizes equivalent model labels (such as Ollama `:latest`), excludes candidates that fail its compatibility checks (different dimensions, provider, model, `max_tokens`, computed fingerprint or canary mismatch) before ranking, and refuses with `semantic_vectors_incompatible` pointing to text search when all matching candidates are excluded. (PR #375)
- CI jobs are skipped for draft pull requests and run when a pull request is marked ready for review, subject to the existing workflow filters.
- The semantic index producer resumes a note whose path and file SHA-256 are unchanged since the active generation, built under the same `lockHash` and producer version, with its parts and section refusals, without parsing or tokenizing it again: with `--long-note-windows`, a run where few notes changed no longer tokenizes the whole vault. Each generation records `producerVersion` (ignored by readers); the first run after a producer update parses every note, as before.

### Fixed

- `obsidian_global_search` no longer answers a search that examined no note with an empty partial result, which read as "no match". It keeps a quarter of its 40-second budget for the shared cache when live search has examined nothing, then fails with `TIMEOUT` (`reasonCode: global_search_timeout`), or with `SERVICE_UNAVAILABLE` (`reasonCode: global_search_unreadable`) when no candidate could be read, including headless when every cached note belongs to another inventory generation.

- ONNX Runtime native telemetry (`ORT_DISABLE_TELEMETRY=1`) is now disabled on the main thread before spawning semantic worker threads or importing `@huggingface/transformers`, as well as in the Docker images: setting it only inside a worker thread did not update the process-level C environment read by `onnxruntime-node`, which could still open outbound HTTPS telemetry connections. The helper leaves an explicit non-empty `ORT_DISABLE_TELEMETRY` value untouched before `@huggingface/transformers` loads (upstream `@huggingface/transformers` may still set its own copy on import).
- With `--long-note-windows`, the semantic index producer no longer refuses a whole note for one line over the 512-token context, such as a long paragraph written on one line: the line is split into consecutive windows of that line alone, cut at a sentence end, else a space, else between two characters without splitting a surrogate pair. Each window names the line as its range and carries the read hash of the whole line, so the hybrid reader verifies it like any section; the fragments rebuild the line exactly. When sentence cuts would need more than 16 windows, the line is split again with each cut as late as the context allows. A line that still needs more than 16 windows, that one character alone cannot fit, or with a fragment of blanks only, still refuses its note as `document_too_long`, and so does a note whose split lines would add more than 64 windows, with every line over the context named. Notes without such a line keep the same windows and rows, and the `lockHash` is unchanged: an existing generation is resumed, and the next run encodes only the notes earlier refused for a line. See [long notes](docs/semantic-index-producer.md#long-notes---long-note-windows).
- The semantic index producer no longer replaces a `CURRENT` generation that the reader admits by one over the reader memory budget, which made hybrid search fall back to lexical results for the whole vault. It reads `SMART_ENV_GENERATION_MAX_ROWS` and the worker heap from its own environment with the reader's bounds and defaults, refuses an invalid value before encoding, and fails with `READER_BUDGET` (service: `reader_budget`, no new build until the inventory changes), naming the count, the limit and the cause, while `CURRENT` and its generation stay readable. Without `CURRENT`, or with one already over the budget, it publishes as before. See [publication and recovery](docs/semantic-index-producer.md#publication-and-recovery).
- Ranked (and hybrid) search without Obsidian accepts sentence punctuation, `, . ; ! ? …` and the quotation marks `« » “ ” ‘ ’`, so a question in natural language is ranked like the same words instead of being refused with `headless_search_unsupported_query`. A query made only of punctuation returns `headless_search_no_indexable_terms`. Obsidian query operators, other symbols, and exact, regex and case-sensitive search are unchanged; in ranked mode an operator between single quotes, as in `‘NOT’` or `'NOT'`, is now refused like the other operators, while an apostrophe inside a word, as in `l’éclair`, stays part of it; the semantic encoder receives the query as written. See the [headless server profile](docs/headless-server-profile.md#optional-filesystem-search).
- Without Obsidian, a preparation the save journal refused for an error that neither its size limit nor the disk explains no longer suspends the server's writes for good. The server keeps the exact bytes of its own refused plan and, before its next preparation, runs the journal's controlled recovery with them (proof `plan-bytes`): once there is room, the next creation or replacement goes through with no person. When the server cannot attest the plan, the cause stays active and is marked for a person's decision, unless a later recovery finds the exact refused bytes again: a kept copy whose digest is not the one recorded with it, or that is no longer stored as bytes, attests nothing, and the journal lifts the cause only once its own copy is read back intact, in the same transaction, and the cause (plan, digest, path, size, count) is still the one examined. The server keeps up to 4 refused plans of at most 1 MiB, never drops one it keeps for a newer one, leaves at least 1 MiB of its operation journal free, and forgets a copy once the journal that refused it shows its cause lifted, or after 30 days; another journal of the same vault never makes it forget one. Its operation journal now overwrites what it deletes or purges in its SQLite file (`secure_delete`), so a forgotten copy's text does not stay readable there. `obsidian_save_journal_alerts` now lists the active refusal causes and their recent history in `refusalCauses`; a lifted cause shows its `attestation` only when a person lifted it, and a person's `resolution` only as a known code (any other value as `other`). See the [headless server profile](docs/headless-server-profile.md#creating-new-notes-without-obsidian-laboratory).
- Without Obsidian, the dates of a sealed `note-create` or `note-replace` are those of the write that publishes it: the write worker sets them under the vault lock, after the checks of the base, Sync, date policy and seal, and the plan's receipt is copied from what it published. Refusals remain possible after dating, and they write nothing: the save journal refusing or answering uncertainly when it keeps the bytes (`save_journal_prepare_refused`), and, for a creation, the last admission just before the link (`dated_attempt_stopped` when Sync started since); plan again. A plan is dated once: a worker stopped after dating and before its effect is refused by `recover` with `dated_attempt_stopped` (nothing written, its save journal copy abandoned, never published). A plan whose outcome is unknown stays `outcome_unknown` until `recover` decides under the vault lock: status no longer gives it back to apply from a read made without the lock. `publication_not_started_retry` comes from `recover`, and from an apply whose worker such a recover superseded: that apply gives the plan back to apply unless the plan changed since. A replacement whose worker stopped after its durable exchange mark is settled `conflict` with `replacement_effect_unproven` (`mutationMayHaveApplied: true`) when its recovery finds the note still holding the replaced version and the new version proven kept in the save journal: nothing tells whether the exchange ran. Nothing was displaced or lost, so the save journal reports no loss; this settlement neither confirms nor abandons the save journal's copy of the new version, so 15 minutes after that copy was prepared `obsidian_save_journal_alerts` lists it under `publicationsToVerify` (`publication:<planId>`), an uncertainty to check, not a loss. Every plan transition, the commit included, is refused when the plan changed since it was read. See [Dates of a write without Obsidian](docs/headless-server-profile.md#dates-of-a-write-without-obsidian).
- On a headless runtime, the capability manifest's `operon-read` follows what the filesystem read tools serve. Without usable Operon settings it is `degraded` with `operon_settings_unavailable`; after a cache refresh that failed on listed notes, `degraded` with `operon_notes_unreadable`. With custom vault exclusions (`OBSIDIAN_VAULT_EXCLUDE_PATTERNS` beyond the defaults) it is `unavailable` with the new reason `operon_vault_exclusions_configured` and `use_live_runtime`, whatever the cache state. When an Operon configuration file the reads load cannot be parsed (`data.json`, the plugin `manifest.json` or `state/pinned-tasks.json`), it is `unavailable` with the new reason `operon_configuration_invalid` and `check_vault_filesystem`; it said `ready` or `degraded` while every task read refused with `operon_filesystem_configuration_invalid`. The manifest and the read tools now load these files with the same code. The manifest reads the cache state (readiness, source, failure count and failed notes) once, in the Operon probe after its configuration reads, so a cache refresh during a status call no longer mixes two refreshes. What the read tools serve is unchanged. (PR #382)
- Without Obsidian, a direct `obsidian_read_note` that returns `NOT_FOUND` carries the same `headlessRead` and, with `OBSIDIAN_HEADLESS_READ_PROVENANCE=true`, the same `provenance` (`source: "filesystem"`, Sync state and receipt age) as a successful read. A note not yet pulled was indistinguishable from an absent one. Without a receipt, no pull is reported.
- When live mode is not configured (a headless mode, or `hybrid` without an API key), Operon mutations (dry-run or apply), semantic transitions and mutation recovery refuse with `reasonCode: operon_filesystem_desktop_required` and `retryable: false` instead of a bare "temporarily unavailable, retry later".
- An argument that does not match a tool's input schema (for example a missing required field in `obsidian_read_note`, `bases_query` or `operon_update_task`) returns `VALIDATION_ERROR` with `reasonCode: invalid_tool_arguments` and `validationIssues` naming the field, in every mode, instead of an opaque `INTERNAL_ERROR`. Inside a discriminated union (for example a Canvas `move_node` operation without `y`), the path names the field of the branch selected by the discriminator (`operations.*.y`). Messages come from a closed allowlist; other schema messages read `Invalid value for this field.`. Received values are never echoed.
- A tool call carrying a string argument longer than 4,096 characters lost the server-owned `reasonCode` and, over HTTP, the request id of the `X-Request-Id` header, because the redaction could no longer inspect every caller string. Both are kept now; caller strings stay redacted as before. A refusal with `retryable: false` no longer says "Retry later". Over HTTP, a request cancelled while it waited for admission (`data.admission: cancelled`, `retryable: false`) no longer carries `Retry-After` or "Retry later": its message says it was cancelled before admission and not run. The stdio proxy passes that message on, and still reads the older generic message for a cancellation.
- `smart_semantic_search` without a Smart Connections store (`SMART_ENV_DIR` unset, or a store without usable vectors) refuses with `SERVICE_UNAVAILABLE` and `reasonCode: semantic_index_unavailable`, whose message names what is missing (`retryable: false` when `SMART_ENV_DIR` is unset), instead of `INTERNAL_ERROR`.
- Documentation of the Sync receipt states: `stalled` means the producer stopped writing its receipt for more than 600 seconds. A first failed run before any successful pull reports `unknown`, then `error` with no lag bound. After a successful pull, and while the receipt is at most 600 seconds old, a network outage alone alternates between `lagging` (or `current`) and `error`. The guides already tied `stalled` to the receipt age; they did not describe these failure sequences.
- Note creation without Obsidian checks the staging directory just before each write in it and before the link: a link, a junction, or a directory inside the vault or inside any allowed directory or its source is refused with `headless_create_staging_invalid`. `stagingDirectory()` creates the staging and binding directories non-recursively at startup only (never recursively through missing or symlinked parents, and never at runtime during apply or status). Before any link, `conflict` and `rejected` now require a kernel proof about the server's own private file, never a vault search: the server opens the recorded private file in the staging directory, removes its single name, and requires a link count of 0 on the still-open descriptor. Without that proof (the private file left the staging directory, gained another name, or its identity was never recorded), the answer is `failed` (`publication_private_file_missing`, `publication_private_file_other_name`, `publication_private_file_unidentified`, `publication_private_file_in_vault`) or `outcome_unknown`, never `rejected`: a vault walk is not a snapshot and can miss a file moved during it. The walk by private name, recorded `dev:ino` identity and sealed content SHA-256 (up to 16 MiB) only reports where the private file was seen (`effectProof`); an unreadable vault directory or entry during it returns `outcome_unknown` (`publication_private_file_search_incomplete`), and symbolic links named like the private file are never read. The `conflict` and `rejected` message no longer says that the vault is unchanged: it covers the server's own private file only. `committed` is no longer returned when the private file was moved away with its directory (`publication_private_file_not_removed`). With `linux-mount`, the server refuses to start when an allowed directory's source is mounted a second time inside the vault (`headless_create_source_mounted_twice`), reading `/proc/self/mountinfo` as a tree so that a mount hidden by a later one is not counted; same-device detection limits (FUSE, overlayfs, other mount namespaces) are documented in the headless server profile, with the retained Linux deployment (server and Sync under the same UID in two containers with separate mount and PID namespaces, read-only vault except the allowed directories, read-only Sync receipt, no capability, effective rights checked on the live PID), what the system enforces and what only the server code guarantees, and the version losses that Obsidian Sync can cause when another device creates the same path. Before any link, the private file is removed only while it has a single name, so a second name in the vault is reported as `publication_private_file_in_vault`. Just before the link, the private file must still be the one written, with a single name: a file replaced or given a second name since is no longer linked into the vault. After the link, a note with another name is searched for its private file even when the server removed the private name itself, by the private name and by the note's file identity (device and inode) under any vault path other than the note's own, so a second name of the private file in the vault, whatever it is called, is reported as `publication_private_file_in_vault` with its path instead of `committed`; a creation interrupted while linking reports it the same way instead of `publication_moved_after_create`. A file that only has the same bytes is not taken for that second name, and a second name outside the vault is not searched for. The documentation now states the limits of the confinement laboratory (its `QUALIFIED` is not an independent qualification), that no real host has been qualified (Docker Desktop with WSL2 and CI only), and that the link-count proof assumes a coherent local filesystem (network filesystems and FUSE are not covered). On Linux, in either protection mode, a staging directory that another same-device mount shows inside the vault is refused at startup and before each write with `headless_create_staging_invalid`. An allowed directory that cannot be resolved to a single vault directory (two names Obsidian treats as the same, a link, an unreadable parent) is no longer skipped: startup and creation refuse with `headless_create_allowed_directory_unresolved`. With `publication_private_file_unexpected`, the file under the private name is now kept, as the message says.
- Note creation without Obsidian answers `committed` only on a kernel proof that the note's file has exactly one name: after the private cleanup, a link count of 1 read on the note path and on its opened descriptor, both with the recorded device and inode. A vault walk that finds no other name is no longer enough: a name outside the vault (laboratory case `C12`, no longer a documented limit), one reached through a directory symbolic link, or one the walk missed now gives `failed` with the new reason `publication_other_name_unaccounted` (`effectProof`, `kind: headless-note-create-other-name`, names a vault path of the file found by identity, if any; nothing is to be removed by hand). `publication_moved_after_create` now requires a link recorded as done and a kernel count fully accounted for (exactly one other vault name found by identity, plus the private name if it still holds the file); a creation interrupted while linking whose private file gained a name outside the vault gives `publication_unconfirmed`, and the note under two other vault names gives `publication_other_name_unaccounted`. `publication_directory_moved` needs the same accounting: a moved or replaced directory with a name of the note's file the server cannot account for gives `publication_other_name_unaccounted` (or `publication_private_file_in_vault`). A note moved out of the vault right after the link (laboratory case `C11`), or linked into an allowed directory's source that the host replaced before the link, so that the vault never shows it (case `C1`, formerly expected as `publication_moved_after_create`), now gives `publication_other_name_unaccounted`. Once the private file's identity is recorded, a file with only its name or its bytes (another inode) is no longer reported as the private file nor to be removed by hand. (PR #372)
- Documentation of `lines_verified`: `true` means a current line range matched the stored 32-bit section hash, not that the lines hold exactly the embedded text, and `false` can also mean the range was not located within the search budget. The 3.21.0 notes below overstated both. (PR #375)
- A ChatGPT image import refused because its download URL is on a host outside `MCP_ASSET_CHATGPT_FILE_HOSTS` returned a bare "This request is not authorized." The refusal now carries `reasonCode: asset_file_host_not_allowed`, the refused hostname as `refusedHost` (never the URL path, query or signature) and a message naming the setting; the other host-file refusal codes reach the client and the server log, which keeps the reason code but never the host.
- `smart_semantic_search` returns only notes a direct note read would serve, in every mode (including `live`). Before the final `top_k`, it withholds indexed paths that are dot-prefixed or MCP-excluded (with symmetric NFC and non-breaking-space normalization), reached through a symbolic link, junction or hard link, absolute, `file:` or outside the vault, not Markdown (including `.canvas` files, even though `live` mode reads Canvas files), deleted, or unreadable / changed in identity during the read; their paths never appear in the response, and the withheld count is recorded only in server logs (never returned to the client). Freshness counts (`indexFreshness`) cover authorized notes only. `folders` matches whole path segments with path identity normalization. In `live`, linked files no longer supply snippets. Without a readable vault the search fails with `semantic_vault_unavailable`.
- Without Obsidian, `bases_get_schema` no longer returns a schema parsed from `.base` YAML that differed from the Bases Bridge answer. Every headless mode now refuses it with `base_schema_requires_obsidian` (`retryable: false`); open Obsidian Desktop to read a schema.
- Bases Bridge queries use the saved view sort when its column is visible. A view limit can therefore return a different set of rows. This requires Bases Bridge 1.3.3. Bridge 1.3.2 ignores the saved sort without a warning.
- Headless Operon reads (`OBSIDIAN_HEADLESS_OPERON_READS=true`) answer like Desktop or refuse. Task lists and queries break ties by `operonId`, hide internal stored keys and refuse incomplete inventories with `operon_filesystem_inventory_incomplete` or `operon_filesystem_note_unreadable`. `operon_query_saved_filter` now always refuses without Obsidian Desktop with `operon_filesystem_desktop_required` (`retryable: false`), before any cache read: Operon cuts saved-filter pages itself and its order among tied tasks is unknown, so a page read from disk could differ from the Desktop page. Use `operon_query_tasks` for local reads. (PR #353)
- Direct listings (`obsidian_list_notes` with `OBSIDIAN_HEADLESS_DIRECT_READS=true`) list attachments of any extension and omit folders without a file, as Local REST does. They also list the names matched by the built-in MCP exclusions (`tmp`, `dist`, `build`, `*.log`…), as Local REST does. They are served only for a folder path written as Desktop's file index keys it (one trailing slash allowed, root as `""` or `"/"`); `" Space"`, `"Space "`, `"/Space"`, `"Scope/."` or `"../vault"` return `listing_requires_obsidian`. A listing whose scope holds a symbolic link or junction, a name with a control character (U+007F to U+009F included) or another name the reader refuses, a pattern added in `OBSIDIAN_VAULT_EXCLUDE_PATTERNS`, a name collision by letter case (compared lower-cased, so `ẞ` and `ß` too, in scope or along the requested path), NFC/NFD form or NBSP, or a folder Desktop may or may not list is refused with `listing_requires_obsidian` whatever the filters. Direct listings no longer return a partial success with `omittedAmbiguousEntries`. Checking whether Desktop lists a folder below the requested depth has a budget of 65,536 directory entries per request; a folder is read whole before it counts, so the last read can pass the budget by that folder's size. (PR #361)
- Headless hybrid search with a local query encoder: switching to a new semantic generation less than 60 seconds after the last hybrid query could run the search worker out of memory at sizes the budget admits, such as 60,000 rows, because the worker read the new generation next to its resident encoder. On Windows this aborted the whole server process (`FATAL ERROR: Reached heap limit`, exit code 134); on Linux with Node 22 the worker alone stopped (`ERR_WORKER_OUT_OF_MEMORY`). A worker that has used its query encoder now reads nothing of a changed generation: it hands the query to a fresh worker, which loads the generation cold and then the model. With a local encoder, each new generation therefore reloads the model on its first query; meanwhile search returns lexical results, as during any index load. Over the budget, the first query after the switch reports `slow` instead of `unavailable`, and later ones are unchanged. No released version is affected: the local encoder came after 3.23.4. (PR #409)

## [3.23.5] - 2026-12-18

### Security

- Update cross-spawn to 7.1.2, ws to 8.23.0, hono to 4.13.16 and semver to 7.8.6 on the 3.23.4 maintenance line. [English notes](docs/releases/3.23.5.md) · [Notes en français](docs/releases/3.23.5.fr.md)

## [3.23.4] - 2026-11-30

Updating from 3.23.3 only requires updating the MCP server. The Windows bundle ships the same Atomic Write Bridge 0.10.1, Bases Bridge 1.3.2 and Operon Bridge 0.9.9 files byte for byte. No Bridge reinstall is needed. See the [English](docs/releases/3.23.4.md) and [French](docs/releases/3.23.4.fr.md) release notes.

### Fixed

- A cold semantic index could stall unrelated MCP calls for 4 to 6 seconds. Note-vector reads, cache rebuilds and section-index loading now run in a worker so other calls can respond while the first search waits for the index. The dedicated semantic SQLite file also separates its write lock from the vault cache and Operon. (PRs #289 and #295)

### Changed

- Node.js 22.13.0 is the new minimum because the worker uses the built-in SQLite module without a flag. (PR #289)
- The first startup warmup, search or refresh imports compatible entries from the old shared WAL database into `<OBSIDIAN_SHARED_CACHE_DB_PATH>.semantic.sqlite`. For about 7,300 notes and 45,400 sections, allow roughly 70 MB of persistent space and 70 MB for the temporary WAL during import. Retain the old semantic tables for rollback. If import cannot complete, the MCP reuses a valid dedicated cache or rebuilds from Smart Environment as needed. (PR #295)

### Added

- Headless timestamps can be verified on disk when `OBSIDIAN_HEADLESS_NOTE_STAT_PROVENANCE=true` and a full note read requests `includeStat: true`. `OPTIMIKE_VAULT_TIMEZONE` supplies the timezone for creation dates from Frontmatter Date Manager. A separate opt-in, `OBSIDIAN_SYNC_HEARTBEAT_FILE`, adds a diagnostic from an absolute path to a local Sync receipt. Both features are inactive by default. The vault path identity helper has no runtime integration or setting in this release. (PRs #290, #291 and #292)

## [3.23.3] - 2026-11-30

Updating from 3.23.2 only requires updating the MCP server. The Windows bundle ships the same Atomic Write Bridge 0.10.1, Bases Bridge 1.3.2 and Operon Bridge 0.9.9 files byte for byte. No Bridge reinstall is needed. See the [English](docs/releases/3.23.3.md) and [French](docs/releases/3.23.3.fr.md) release notes.

### Fixed

- A capability check that runs out of time now reports `degraded` with reason `probe_slow` in `obsidian_runtime_status`. The check is inconclusive, so `available` and `authorized` are both `false`. Run the check again for a fresh result. A known write restriction stays `blocked`. `probe_slow` replaces `local_rest_probe_timed_out`, `bridge_probe_timed_out` and `semantic_probe_timed_out`. (PR #286)
- The capability manifest reports live `operon-read` as ready only if the live Operon Bridge status includes `ok: true`. (PR #286)
- During `semantic_index_loading`, semantic search stays available when the saved index has already been validated and the query embedding provider can be built. The query can wait for the ongoing load. (PR #286)

## [3.23.2] - 2026-11-30

Update the MCP server and reinstall the Bridge bundle. This release includes Bases Bridge 1.3.2, Atomic Write Bridge 0.10.1 and Operon Bridge 0.9.9. See the [English](docs/releases/3.23.2.md) and [French](docs/releases/3.23.2.fr.md) release notes.

### Fixed

- For notes with a UTF-8 BOM, live note reads now return the leading U+FEFF in `content` and a different `sha256` that includes those bytes. Re-read these notes before reusing a stored hash. Whole-note replacement accepts the BOM from the read, and governed text and frontmatter patches preserve it. Install Atomic Write Bridge 0.10.1 or later with the MCP server for these three write paths. (PR #284)
- Governed note replacement and text and frontmatter patches preserve uniform CRLF in native YAML, including on notes without a BOM. (PR #284)
- Governed note writes with an older Atomic Write Bridge report `note_write_bridge_upgrade_required` (PR #284).
- Live JSON note reads and frontmatter key reads use the YAML from the same Local REST response when cached properties disagree. They signal affected keys with `metadataCacheStale` and require no additional REST request (#230, PR #232).
- Whole-note replacement can now refuse edits that arrive between the caller's source read and plan creation. Pass the new `sha256` from `obsidian_read_note` as `expectedBeforeSha256` to `obsidian_note_replace_plan`. A stale base or required date preparation refuses without writing or sealing a plan. Apply still compares the sealed hash at the write boundary (#221, PR #223).
- `bases_query` rejects unsupported request filter nodes before selecting rows and reports their position. A bare string yields `VALIDATION_ERROR`. Bases Bridge 1.3.2 applies property tables with the same operators as the headless scanner. Upgrade the Bridge to use property tables over REST (#211, PR #234).
- Request filter expressions now reject unquoted comparison values with spaces, slashes or brackets, property names with spaces, and empty expression leaves. Quote string values and use a property table for names with spaces. Empty value arrays, `in` lists, and `and`/`or` groups are also rejected. Live property tables can compare rendered formula text against numeric or boolean operands (#211, PR #234).
- Bases Bridge 1.3.2 uses Obsidian's engine to select the same live `bases_query` rows in both `evaluate` modes. `evaluate: false` omits formula result columns, and an unavailable engine, unknown view or disappearing row returns an explicit error. An unknown view returns HTTP 404 (`base_view_not_found`). Governed Base row selection explicitly requests its supported-filter snapshot (PR #239).

## [3.23.1] - 2026-11-26

No Bridge change: Atomic Write Bridge 0.10.0, Operon Bridge 0.9.9 and Bases Bridge 1.3.0 ship unchanged in the bundle of this release. See the [English](docs/releases/3.23.1.md) and [French](docs/releases/3.23.1.fr.md) release notes.

### Fixed

- `obsidian_list_pending_operations` publishes its `cursor` pattern as `^[A-Za-z0-9_-]+$` instead of `^[A-Za-z0-9_-]{1,2048}$`: Antigravity 1.5.12 could not compile the counted repetition and refused the whole toolbox. The server still enforces the alphabet and the 2048-character limit (#197).
- `operon_update_task` opens its description with changing the due date or other fields of an existing task, and `operon_update_recurrence` with the rule of a repeating task, for clients that choose tools from names and descriptions; Codex CLI and Codex in T3 went from 0/4 to 4/4 on due-date requests. Only these two descriptions change (#198).
- The tool discovery eval resolves exact tool names before discovery aliases (#196).

## [3.23.0] - 2026-11-25

No Bridge change: Atomic Write Bridge 0.10.0, Operon Bridge 0.9.9 and Bases Bridge 1.3.0 ship unchanged in the bundle of this release, so upgrading from 3.22.0 needs no Bridge reinstall. The apply confirmation is off by default. See the [English](docs/releases/3.23.0.md) and [French](docs/releases/3.23.0.fr.md) release notes.

### Added

- Search hints for clients that load tools by search (#190, #191): 32 task entry points (note, Base and canvas reads, governed `*_plan` tools, Operon task tools) carry a short `_meta["anthropic/searchHint"]` with the user's words their name lacks, merged next to any existing `_meta`. Hints go on plans, never on apply, status or recover steps. Tool names, descriptions, input schemas, annotations, profiles and capability claims are unchanged; clients that do not know the key ignore it. See [Tool Surface Profiles](docs/tool-surface-profiles.md).
- The MCP server instructions always open with one sentence asking the client to include the word `obsidian` in its tool searches, because other connected servers may have tools with the same verbs (#192, #194). The vault-instructions paragraph follows unchanged under the same conditions; a client that got no instructions before (mode `off`, or no root instruction file) now gets this sentence alone. See [Server instructions](docs/vault-instructions.md#server-instructions).
- Opt-in apply confirmation for `obsidian_text_patch_apply` (#188, #189), off by default. With `MCP_PROTOCOL_MODE=dual` and `MCP_APPLY_CONFIRMATION=elicit`, the apply asks the client a yes/no question through form elicitation before any journal transition or Atomic Write call, if the client declares it; the question names the target, operation kinds, changed frontmatter keys and the `planRef`, never the sealed text. Accept applies the exact sealed plan under the usual CAS and the receipt adds `confirmation: "elicited"`. Decline, cancel, an invalid or expired answer, a client or relay error, or a note changed since planning are closed refusals (`apply_confirmation_declined`, `apply_confirmation_cancelled`, `apply_confirmation_invalid`, `apply_confirmation_unavailable`, `apply_confirmation_target_changed`) with `mutationMayHaveApplied: false`; the plan stays `planned`. An unknown `MCP_APPLY_CONFIRMATION` value fails startup; legacy mode never reads it. The stdio proxy relays the question on both protocol generations; behind the proxy both processes need the setting. In dual mode, `capabilityManifest.applyConfirmation` reports `{mode, tools}`. See [Optional apply confirmation](docs/governed-text-patch-p4.md#optional-apply-confirmation-elicitation) and [Security](SECURITY.md#apply-confirmation-boundary).
- Tool discovery eval (#191): `evals/tool-discovery-corpus.json` and `scripts/run-tool-discovery-eval.mjs` reproduce the Claude Code tool-search ranking without a model and run real Claude Code and isolated Codex sessions against a catalogue-only replay server that refuses every tool call, optionally next to other servers' captured catalogues. See [tool-routing evals](evals/README.md).

### Changed

- The LICENSE header lists the current copyright holder first (#186). CI skips the runtime suites for LICENSE- or NOTICE-only changes; the required `runtime` checks still start and report (#187).

## [3.22.0] - 2026-11-20

Bases Bridge 1.3.0 and Atomic Write Bridge 0.10.0 ship in the bundle of this release; Operon Bridge 0.9.9 is unchanged. Install the MCP and the Bridge bundle together, Obsidian closed; with older Bridges the new checks answer `unverified` or skip the vault check. See the [English](docs/releases/3.22.0.md) and [French](docs/releases/3.22.0.fr.md) release notes.

### Added

- Bases Bridge: `POST /extensions/obsidian-bases-bridge/engine/evaluate` evaluates Base formulas with Obsidian's own Bases engine (the core `base:query` CLI handler) on at most the first 100 rows of the Base's global filters (`rowLimit`; the engine runs on Obsidian's main thread), for the stored file or an in-memory candidate YAML, and reports `ok`, `syntax_error`, `runtime_error`, `all_null` or `not_evaluated` per formula with counts and up to 3 error samples. A good and a bad canary formula are checked on each call; if they do not behave, the answer is `available: false` with `canary_failed`. `GET /extensions/obsidian-bases-bridge/engine/functions` returns the formula function registry of the installed Obsidian version, read from the running app bundle and refused below 60 functions or without `if`, `now` and `link`. See the [Bases Bridge README](plugins/obsidian-bases-bridge/README.md#moteur-dobsidian-engine).
- Read-only `bases_functions` and `bases_check` (live and hybrid-live, profiles `standard`, `authoring`, `operational` and `full`). `bases_functions` returns the Bases formula functions of the installed Obsidian, names grouped by receiver type, or the signatures and short descriptions of one type with `on`. `bases_check` reports, for one Base or every Base (at most 100), the status of each formula as Obsidian's own engine evaluates it (`ok`, `syntax_error`, `runtime_error`, `all_null`, `not_evaluated`) with row counts and the first engine message; without a path only problem formulas are listed and healthy ones are counted. When the engine is unavailable both answer `unverified` with a reason, never ok.
- `bases_formula_patch_plan` and `bases_config_patch_plan` ask Obsidian's own Bases engine, through the Bases Bridge engine route, to evaluate every formula of the Base as stored and as planned before sealing. A plan that turns a formula into a syntax or runtime error is refused with `base_formula_engine_error`: nothing is sealed or written, and `formulaCheck` gives the engine messages, the unknown functions the formula calls, the valid functions for the inferred type and up to three close names. Errors already present do not block; a formula whose values are all empty is a warning. The receipt carries `engineCheck`: `verified` with the Obsidian version, or `unverified` with a reason when Obsidian is closed, the Bridge has no engine route or its canary fails. See [Obsidian engine check](docs/governed-base-formula-p2.md#obsidian-engine-check).
- `obsidian_validate_format` checks Markdown against the open vault when Atomic Write Bridge 0.10.0 or later answers: links and embeds that resolve to no file, missing headings and block ids, callout types defined by Obsidian, the theme or CSS snippets, and property values against declared types. Only issues the content adds to the current file are reported; findings carry `line` and `target` (never a property value) and `vaultCheck` says whether the check ran. The vault-aware callout check replaces the fixed-list warning that flagged theme callouts. Without the Bridge, the static checks stand and `limitations` says `not checked against the vault` (#177).
- Atomic Write Bridge 0.10.0: read-only `notes/inspect` route (#177).

### Changed

- Obsidian stays responsive while its Bases engine works (#184). The engine runs on Obsidian's main thread and computes a formula only for the rows a view keeps, so every engine call is bounded: formula checks (Base plans, `bases_check`) evaluate at most the first 100 rows of the Base's global filters (`rowLimit`, and in `bases_check` `sampledRows` for one Base or `sampled` naming the Bases that have more); `bases_query` lets the engine select the rows without computing formulas, then computes formulas for the rows of the requested page only, or, when a request filter or sort uses `formula.*`, for every row in chunks of 100 up to 1,000 rows (past that, formula predicates and sorts are skipped, the other predicates still apply, and `formula_filter_not_evaluated:too_many_rows:<rows>:1000` says so; the same skip applies when the engine is unavailable, instead of evaluating formula predicates against missing values); `bases_check` over every Base checks one Base at a time within 30 s and lists the Bases left in `unchecked`. Measured on 8,000 linked notes with `file.backlinks` formulas: all rows took 15.9 s with Obsidian blocked throughout; a formula check now takes 0.4 s and a page of 50 rows 0.5 s, Obsidian answering within 0.2 s; a formula filter and sort over 820 rows takes 2.5 s, Obsidian blocked at most 1.2 s per chunk.
- Bases Bridge: `bases_query` with `evaluate` now gets its rows and formula values from Obsidian's engine (`source: "engine"`): the view's filters, sort and limit apply, and formulas the old Bridge evaluator could not compute, such as `link(file, file.name)`, are returned. Values are the engine's text rendering. Request filters and sorts on `formula.*` use the engine's values. Without `evaluate`, or when the engine is unavailable, `source: "fallback"` returns no formula value; when `evaluate` was requested and the engine is unavailable, it adds one `formula_not_evaluated:<name>:<reason>` warning per formula. In fallback, a view limit is applied with a `view_limit_applied_with_bridge_order` warning. The Bridge's private formula evaluator is removed. A governed row selection on a view whose limit hides rows now fails closed because of that warning. See [Requêtes](plugins/obsidian-bases-bridge/README.md#requêtes-query).

## [3.21.0] - 2026-11-16

No Bridge change: Atomic Write Bridge 0.9.2, Operon Bridge 0.9.9 and Bases Bridge 1.2.2 ship unchanged in the bundle of this release, so upgrading from 3.20.0 needs no Bridge reinstall. A section search loads the section vectors once per process. See the [English](docs/releases/3.21.0.md) and [French](docs/releases/3.21.0.fr.md) release notes.

### Added

- `smart_semantic_search` returns the sections that answer, not only whole notes. The optional `granularity` takes `notes` (default, result shape unchanged), `sections` or `both` (notes and sections ranked together). A section result gives the note `path`, `block_key`, `headings`, `lines` `[start, end]` and `score`, plus the text of those lines as `snippet` (at most 1,200 characters). Sections use the block vectors Smart Connections already stores for the active model in `.smart-env/smart_blocks/<model fingerprint>`, with the same freshness rule as notes (`read_hash` equal to `last_read.hash`); frontmatter blocks are skipped and the `folders` and `tags` filters apply. Each section is checked against the note as it reads now: `lines_verified: true` proves the lines hold the embedded text, found again when an edit above moved it; `false` returns the indexed lines without a snippet. On a real vault of 6,889 notes, 16 % of the 44,924 sections had moved since indexing and 0.5 % had changed. Section vectors load on the first section query only (about 123 MB for 44,924 vectors of 640 dimensions); the shared store keeps their references, not the vectors. Without block vectors for the active model, a section search answers `semantic_sections_unavailable` before embedding the query. See [semantic search](README.md#semantic-search) and [section search](OPERATIONS.md#section-search).

## [3.20.0] - 2026-11-12

Operon Bridge 0.9.9 ships with this release; Atomic Write Bridge 0.9.2 and Bases Bridge 1.2.2 are unchanged. Install the MCP and the Bridge bundle of the same release together, then approve the pin capability once in Operon settings to use `operon_set_pinned`. See the [English](docs/releases/3.20.0.md) and [French](docs/releases/3.20.0.fr.md) release notes.

### Added

- `operon_set_pinned`: pin or unpin one exact Operon task through the Developer API (`tasks.pinned`), negotiated in its own session on first use; a pending approval returns `capability_pending_approval` without affecting the other Operon tools (#160).
- `operon_update_tasks`: update managed fields of 2 to 64 exact tasks in one sealed plan under the existing `tasks.update` grant, with every revision checked before the plan and before apply (#160).

### Fixed

- Tool input schemas no longer collapse repeated fields into `$ref`; `operon_create_task.task.targetPath` has its own description (destination note of an inline task) (#159).
- An invalid Operon tool argument returns `VALIDATION_ERROR` with `invalid_tool_arguments` and safe `validationIssues` instead of `INTERNAL_ERROR` (#159).

## [3.19.1] - 2026-11-11

Operon Bridge 0.9.8 ships with this release; Atomic Write Bridge 0.9.2 and Bases Bridge 1.2.2 are unchanged. Install the MCP and the Bridge bundle of the same release together. No setting, grant or client contract change beyond new public `reasonCode` values. See the [English](docs/releases/3.19.1.md) and [French](docs/releases/3.19.1.fr.md) release notes.

### Fixed

- Operon refusals now say why (#152). Reusing an `idempotencyKey` (most often the dry-run key for the apply) was refused by the MCP mutation journal with a generic `CONFLICT` "The request conflicts with the current resource state", and agents read it as a Bridge/Operon incompatibility. The refusal now carries `reasonCode: idempotency_key_reused`, `retryable: false` and an action message: this call applied nothing; if the earlier request was only the dry-run, apply with a new key, otherwise check its result first, since it may already have created or changed the task. A mutation whose outcome cannot be proven (journal reservation lost, final task identity or postcondition not matching, or an earlier in-progress attempt with the same key) now says so on the first refusal: `operon_mutation_outcome_uncertain`, `retryable: false`, `mutationMayHaveApplied: true`. Refusals while Operon's index or settings are still moving carry `operon_index_not_settled` (`retryable: true`). Closed Bridge refusal codes received over HTTP (`revision_conflict`, `source_line_conflict`, `consent_required`, `consent_denied`, `operon_index_not_settled`) keep the Bridge's boolean `retryable`; today only the saved-filter query uses this path, mutations return structured receipts. Unknown codes stay masked. The descriptions of the dry-run Operon mutation tools now state the key rule: one key for the dry-run, a new one for the apply.
- Operon Bridge 0.9.8 keeps the motive of its own preflight refusals. `idempotency_key_reused`, `source_line_conflict` and `interrupted_in_progress` had no public descriptor and collapsed into `bridge_error` ("The Operon Bridge request could not be completed."), which agents read as a broken Bridge; in production, 34 of 69 Operon failure receipts carried `bridge_error`. A native failure receipt with `mutationMayHaveApplied: true` now reads `outcome_unverified` with the instruction to read the task before any retry and never to retry with a new key, instead of "could not be completed" (8 such creation receipts in production). Only closed codes and Bridge-authored messages are returned; request data stays out of receipts.
- Governed text patch refusals now say why. Every compiler refusal arrived as "The request could not be validated."; the closed codes are now public with an action message, for example `task_line_touched` (a text patch never edits a `- [ ]` task line: use the `operon_*` tools), `literal_not_found` and `literal_not_unique`. The sealed text is never echoed.

## [3.19.0] - 2026-11-05

Atomic Write Bridge 0.9.2 ships with this release; Operon Bridge 0.9.7 and Bases Bridge 1.2.2 are unchanged. Install the MCP and the Bridge bundle of the same release together, after draining pending operations: with an older Atomic Write Bridge, a plan on a note that has no creation date yet is refused with `date_preparation_bridge_upgrade_required`. Notes locked before this release stay locked until closed: see [notes locked by a date preparation](docs/administrative-closure.md#notes-locked-by-a-date-preparation). Vault agent instructions are on by default in `advise`, which never refuses; set `MCP_VAULT_INSTRUCTIONS=off` to keep the previous behaviour exactly. See the [English](docs/releases/3.19.0.md) and [French](docs/releases/3.19.0.fr.md) release notes.

### Added

- Vault agent instructions (`AGENTS.md` cascade) for agents that see the vault only through MCP. When the vault root has an instruction file, the server instructions tell the agent to read it and the instruction files of the parent folders of any path it writes. Every write plan and direct write whose target has instruction files carries `vaultInstructions`: the applicable files root first, whether this reader read each one in its current version (`read`, `unread`, `changed`), a `rulesDigest` and the `obsidian_read_note` calls to make. A read proof is the SHA-256 of the content `obsidian_read_note` served, checked against the authoritative copy; an edited file must be read again. `MCP_VAULT_INSTRUCTIONS` = `off` | `advise` (default, never refuses) | `enforce` (refuses before the tool runs with `vault_instructions_unread`, `vault_instructions_changed_since_plan`, `vault_instructions_plan_unsealed`, `vault_instructions_target_unresolved` or `vault_instructions_unavailable`). `MCP_VAULT_INSTRUCTIONS_MIN` sets a minimum no client can go below; `MCP_VAULT_INSTRUCTIONS_FILES` names the files, Markdown names only (default `AGENTS.md`, for example `AGENTS.md,CLAUDE.md`). Governed plans are sealed with their rules in a separate SQLite journal (`MCP_VAULT_INSTRUCTIONS_JOURNAL_PATH`, 90 days), and their apply or recover is refused in `enforce` when the rules changed after the plan. The files checked are those of the paths the backend really writes: exact path spellings (both Unicode forms when they differ), the destination of Operon creations and conversions (configured file-task folder read by a preflight), and the notes whose links a native move rewrites. Reads are raw text, bounded (256 KiB per file, 1 MiB per check, 2.5 s per probe, 5 s per check, 8 probes per process) and cancelled at their deadline. The proof is that the agent received the instructions before writing, not that it follows them. `off` behaves exactly as before. In a vault without instruction files, `advise` keeps results unchanged but adds the probes; `enforce` still refuses writes whose target cannot be determined (active file, periodic Operon tasks, inline Operon tasks without `targetPath`, vault-wide tag renames), plans and applies while the seal journal cannot be opened, and the apply of a plan made with the mode off. See [vault agent instructions](docs/vault-instructions.md).
- The stdio proxy relays the backend's server instructions to its client and sends its own `MCP_VAULT_INSTRUCTIONS` to the shared backend on each request (`X-Optimike-Vault-Instructions`, with a per-process `X-Optimike-Reader-Context`) instead of passing it to a backend it starts, so each client chooses its mode.

### Changed

- With an Atomic Write Bridge that does not advertise `fileStatProvenance` (0.9.1 or earlier), a note that needs a date preparation is refused before any lock or dispatch with `date_preparation_bridge_upgrade_required` and `mutationMayHaveApplied: false`: nothing changes and the note is not locked; update the Bridge to 0.9.2, then plan again. Dated notes and notes outside date management keep working with an older Bridge. Existing locks are not released by the update: see [notes locked by a date preparation](docs/administrative-closure.md#notes-locked-by-a-date-preparation).

### Fixed

- Date preparation before a plan (#147): a creation date that Frontmatter Date Manager wrote from the file creation time, earlier than the plan, was rejected by the request time window and left the note locked with `date_preparation_unverified`. Atomic Write Bridge 0.9.2 now returns `datePreparation.fileStat`, the file stat observed just before the FDM command (`ctimeMs`, `mtimeMs`, the UTC offset of each timestamp, `observedAtMs` on the Bridge clock), refuses the preparation if `ctime` moves, and advertises `datePreparation.fileStatProvenance` in `/status`; the request contract is unchanged. The MCP validates dates by role for every plan tool, Base rows included (which previously skipped this check): an added creation must equal exactly the local rendering of `ctimeMs`, no window alternative; an added or changed modification must equal the observed `mtimeMs` or fall in the request window; non-date bytes, an existing creation, the fresh read, the fence and the lock stay as strict as before. An advertised capability with a missing or invalid proof is refused after dispatch, lock kept, never replayed. FDM still produces every date; the MCP never writes one.
- `date_preparation_unverified` now carries `preparationCheck`, a closed sub-cause without path or value (`fresh_read_mismatch`, `non_date_drift`, `created_drift`, `created_missing_or_duplicate`, `created_provenance_mismatch`, `modified_provenance_mismatch`, `provenance_missing_or_invalid`, `format_unqualified`, `unclassified`), also logged as a warning. `mutationMayHaveApplied: true` is unchanged.

## [3.18.0] - 2026-11-03

Atomic Write Bridge 0.9.1 and Operon Bridge 0.9.7 ship with this release; Bases Bridge 1.2.2 is unchanged. Install the MCP and the Bridge bundle of the same release together, after draining pending operations. Operon 4.4.0 is supported as `compatible-provisional`. The first start after the upgrade rebuilds the semantic cache once (several seconds on a large vault). Upgrade every MCP client of the same vault at the same time: two versions sharing one cache rebuild it in turn. See the [English](docs/releases/3.18.0.md) and [French](docs/releases/3.18.0.fr.md) release notes.

### Fixed

- Operon Bridge 0.9.4: a stale `expectedRevision` is now returned as `revision_conflict` (`reasonCode: revision_mismatch`, retryable) and a native Operon refusal as `operon_rejected`, instead of the generic `bridge_error` / `bridge_failure`. The Bridge task revision includes the Operon version, so every revision changes after an Operon update (seen with Operon 4.4.0): re-read the task, then plan again. `operon_get_diagnostics` adds `result.bridgeSession` (availability, authority, admission, grant state of the Bridge session used for mutations) because `result.health.admission` describes the diagnostics-only session and always reports `writes: false`. No contract or capability change; Operon 4.4.0 stays `compatible-provisional`.
- Operon Bridge 0.9.5–0.9.6: the task `revision` now hashes the task itself only. The Operon and Bridge versions, the line number and the note mtime are no longer part of it, so an upgrade or an edit to a sibling task in the same note no longer makes every `expectedRevision` stale; Operon's sealed plan still re-checks the live source before applying. A `revision_conflict` receipt carries `currentRevision` (opaque hash). `operon_status` (live) adds `firstUseCapabilities` — task-workflow capabilities (adopt, periodic create/update, saved filters) that the Bridge negotiates on first use and has not negotiated yet, so `false` there means "not negotiated yet", not "impossible"; the first call opens the session or leaves one consent request in Obsidian — and the session `developerApi.admission`. Revisions read before 0.9.5 are stale once. An elevated apply that Operon cannot confirm in the vault window (window not in front, or the 45 s confirmation lapsed) now returns `consent_required` (retryable), and a declined plan `consent_denied`, instead of a generic rejection.
- Operon Bridge 0.9.7: Bridge calls no longer re-read every task on every request. A refresh reuses the task snapshot while Operon's context revision (RAM index generation, settings fingerprint and task-affecting generations) is unchanged, instead of one live `tasks.get` per task. A refresh also keeps the established sessions usable while it awaits Operon: the 1 s background probe used to clear them first, so a concurrent request could fail as `mutation_unavailable` (MCP `SERVICE_UNAVAILABLE`), typically right after a write. A dry-run waits up to 3 s for Operon to settle its index after a write; an apply never waits.
- `operon_transition_task` accepts `intent` (`complete` | `cancel` | `reopen`) instead of `status` / `statusId`. The MCP resolves it from the live taxonomy to the first finished, cancelled, or open status of the task's own pipeline (the default pipeline when the task has none); the task's current state is not consulted, so a replay keeps its idempotency signature. Operon's guards still decide whether the transition is allowed.
- `operon_query_tasks` accepts `fieldIncludes` for list membership (any order, case-insensitive), for example `fieldIncludes: { assignees: "Claude" }`. `fieldEquals` keeps matching a list only in full and in order, so it could not find a task carried by Mike and Claude from one name.
- `obsidian_note_move_plan` now says why a move is refused. When the source or a note linking to it holds more than 200 links, unresolved links or backlinks, the Atomic Write Bridge reports `move_reference_limit` (`move_neighborhood_limit` stays for more than 16 notes linking to the source) instead of `metadata_snapshot_unavailable`, and the MCP returns that `reasonCode` with a fixed hint instead of a bare `VALIDATION_ERROR`. The bounds themselves are unchanged. This label needs Atomic Write Bridge 0.9.1; with 0.9.0 the same refusal is reported as `move_metadata_unavailable`. Every other native-move refusal now carries its `reasonCode` and hint with either Bridge.

### Changed

- Semantic search, Smart Env V3 reader: a vector is accepted when its `read_hash` equals the source's `last_read.hash`, with `last_import.hash` as fallback. A note re-embedded by Smart Connections without a new import stays searchable; a missing or stale hash is still refused.
- Semantic cache: vectors are stored as exact Float64 (little-endian, base64) behind a versioned source signature. Historical JSON arrays stay readable; the derived cache rebuilds once after an upgrade or a rollback. Local measurement on one frozen corpus of 7,578 vectors (8 October 2026): persistence median 5.45 s to 2.50 s, vector payload 102 MB to 52 MB, identical vectors. See [semantic vector cache encoding](docs/semantic-vector-cache-encoding.md).
- Semantic source reads: files are checked in batches of 32, an unchanged snapshot is reused, and a query and a readiness probe of the same generation share one read. Readiness probes coalesce and keep a successful observation for at most 60 s, without writing. A probe that exceeds its deadline reports `semantic_probe_timed_out` with `retry_capability_probe` instead of a generic unavailability.
- Semantic cache: an unreadable row (corrupt or unknown encoding) no longer fails every query and `refresh_semantic_cache`; the cache is rebuilt from `.smart-env`. A note deleted in Smart Connections (`"smart_sources:<path>": null`) leaves the index.
- Semantic search is no longer reported unavailable right after a restart. When the readiness probe outlasts its 2.5 s deadline while the cache is still loading (about 7.5 s for 7,459 vectors on a cold start), the capability reports `semantic_index_loading` with `wait_for_semantic_index`: `degraded` but usable when this cache already persisted a validated index and the query provider can be built, `unavailable` on a first load. It is `ready` once the load completes; a load older than two minutes still reports `semantic_probe_timed_out`. The probe joins the startup query's snapshot instead of decoding the cache a second time.

### Security

- Production dependencies `follow-redirects` and `@hono/node-server` updated to clear the production audit (#143).

## [3.17.0] - 2026-10-28

No Bridge change: keep Atomic Write Bridge 0.9.0, Operon Bridge 0.9.3 and Bases Bridge 1.2.2 from the 3.16.0 bundle.

### Added

- Governed Base configuration: `bases_config_patch_plan` / `_apply` / `_status` / `_recover` (see [governed Base configuration](docs/governed-base-config.md)). One plan edits global filters (`and` / `or` / `not`, nested), formulas, property settings such as `displayName`, custom summaries, and views: add, delete, move, rename, change type, filters, `order`, `sort`, `groupBy`, `groupOrder`, `summaries`, `limit` or any view or plugin key. Edits go through the YAML document model, so comments and untouched values are kept; the result is checked against an independent model of the intent and must be a valid Base. It reuses the formula journal, atomic CAS and `allowAtomicBaseWrites` grant.
- Governed Canvas patch, every JSON Canvas option: `add_node` (text, file with `#` subpath, link, group with label and background), `set_node_fields` (color and type-specific fields; `null` removes an optional field), `update_edge` (label, color, sides, arrow ends, endpoints) and arrow ends on `connect_nodes`. The Atomic Write Bridge already validated these fields.

### Changed

- Governed Base configuration accepts a plugin view type (for example `kanban`) only with `pluginViewType: true` or when the Base already uses one, as a `base-view-type-plugin` warning; `obsidian_validate_format` and Base creation stay strict.
- Live profiles: `authoring` 54, `operational` 97, `full` 102; catalogue 109 names. See the [English](docs/releases/3.17.0.md) and [French](docs/releases/3.17.0.fr.md) release notes.

## [3.16.0] - 2026-10-28

Atomic Write Bridge 0.9.0 ships with this release and is required for Base and Canvas creation; the other governed families still accept 0.8.4 or later. Deploy and roll back the MCP and the Bridge as one pair. Operon Bridge 0.9.3 and Bases Bridge 1.2.2 are unchanged.

### Added

- Governed Base creation: `bases_create_plan` / `_apply` / `_status`, and governed Canvas creation: `obsidian_canvas_create_plan` / `_apply` / `_status` (see [governed Base and Canvas creation](docs/governed-file-create.md)). The plan checks the new name with the shared note-name rule and the `.base` or `.canvas` extension, validates the format (Base YAML mapping without errors; Canvas graph accepted by the governed Canvas patch compiler, so the new Canvas stays patchable) and seals the exact bytes in the existing durable journal. Apply uses the exclusive create of note creation (`O_CREAT | O_EXCL`, fsync, existing parent only): no overwrite, no suffix, no parent creation. Only the exact sealed bytes verify; no automatic rewrite is excused. A refusal returns the closed reason code `create_format_invalid`, never the submitted content; `obsidian_validate_format` lists the issues. There is no recover or undo tool; an uncertain creation is observed with status and can be closed with `obsidian_operation_close`.
- Atomic Write Bridge 0.9.0: routes `base-create` and `canvas-create` (`preflight`, `apply`, `inspect`), settings **Allow exclusive Base creation** (`allowBaseCreates`) and **Allow exclusive Canvas creation** (`allowCanvasCreates`), both off by default and independent of note creation, a binding fingerprint per kind, and a Bridge-side parse of the content before the effect. A missing parent directory answers `file_create_parent_missing`.
- Capability doctor entries `governed-base-create` and `governed-canvas-create`; pending-operation kinds `obsidian.base.create` and `obsidian.canvas.create` in `obsidian_list_pending_operations`, `obsidian_operation_close` and `scripts/close-pending-operations.mjs`.

### Changed

- The `authoring`, `operational` and `full` live profiles expose six more tools (50, 93 and 98). `standard` and `tasks` are unchanged. The cross-runtime catalogue lists 105 names.
- `bases_create` now points to `bases_create_plan` for live creation; its behaviour is unchanged.

### Limits

- No governed mutation of the views or filters of an existing Base. The format check does not evaluate Obsidian formulas, filters or rendering. See the [English](docs/releases/3.16.0.md) and [French](docs/releases/3.16.0.fr.md) release notes.

## [3.15.2] - 2026-10-27

### Fixed

- A read that waits for a confirmed but uncovered Operon mutation treats a missing HTTP answer (connection refused, port closed, reset, client timeout) as durable: it falls back at once to the persisted snapshot, `operon-cache` / `stale: true`, with the missing-mutation limitation. 3.15.1 waited about 15 seconds on every such read while Obsidian or the Bridge stayed down.
- Retries for transient failures (index settling or moving, Bridge 503 or retryable answer) now stop at the deadline including the last attempt (an attempt in progress is abandoned, not awaited for up to 180 s), are spent once per pending mutation (later reads for the same mutations answer at once), and stop when the client cancels the MCP request (`operon_get_task`, `operon_query_tasks`, `operon_list_tasks`).
- A stale fallback reloads the persisted snapshot before returning it. In 3.15.1 a read could return the pre-mutation snapshot without the limitation when the background refresh committed the mutation while that read waited for a failing live status.
- Retain Atomic Write Bridge 0.8.5, Operon Bridge 0.9.3 and Bases Bridge 1.2.2; no Bridge code changes. See the [English](docs/releases/3.15.2.md) and [French](docs/releases/3.15.2.fr.md) release notes.

## [3.15.1] - 2026-10-27

### Changed

- Operon mutations return their receipt without waiting for the full snapshot refresh. The refresh runs in the background, coalesced per Bridge and snapshot database; the receipt still states only what the Bridge proved (`after`). Any later read in the same process waits for a refresh that started after the receipt before reusing the snapshot, even when the index generation did not move. Both duration events remain; `Operon post-apply snapshot refresh finished.` now carries `background: true`.
- `operon_get_task` no longer rebuilds the full snapshot when the index generation changed: it reads the one task through the existing Bridge route `GET /tasks/:operonId`, accepted only at the generation and settings signature of the live status read just before, then refreshes the snapshot in the background. A missing task, a moved generation or an unexpected answer falls back to the snapshot path; an unreachable Bridge falls back to the stale snapshot with a single status attempt.
- While the persisted snapshot misses a mutation receipt this server already returned, a read retries transient live failures (index settling or moving after the write, Bridge momentarily unreachable) for up to 15 seconds instead of falling back to that snapshot. A fallback after the bound, or after a non-transient failure such as a P0 refusal, stays `operon-cache` / `stale: true` and adds a limitation stating that it misses a confirmed mutation. Found in qualification: a second writer right after the mutation made the next read return the previous value as `operon-cache`.
- A snapshot refresh reads pages, configuration and validation together and fences them with one status before and one after (previously three statuses and a sequential validation).
- Retain Atomic Write Bridge 0.8.5, Operon Bridge 0.9.3 and Bases Bridge 1.2.2; no Bridge code changes.

### Limits

- Pilot test vault, 159 tasks, Operon 4.2.0, Bridge 0.9.3, medians of 8 runs (27 October 2026): mutation receipt 15.2 to 9.0 s; `operon_get_task` after a generation change 4.9 to 2.0 s; `operon_query_tasks` after a change 5.0 to 3.0 s; three concurrent `operon_get_task` 5.1 to 2.3 s. A second `operon_get_task` issued immediately after the first, before the background refresh ends, costs 2.1 s instead of 0.7 s; after a 4 s pause it is back to 0.7 s. Each Bridge call costs about 0.7 s because the Bridge renegotiates its Operon Developer API session on every index-state read; only a Bridge release can remove that share. See the [audit follow-ups](docs/audit-followups-20261027.md) and the [English](docs/releases/3.15.1.md) and [French](docs/releases/3.15.1.fr.md) release notes.

## [3.15.0] - 2026-10-27

Atomic Write Bridge 0.8.4 or later is required for governed writes and native frontmatter inspection. Deploy and roll back the MCP and Bridge as one pair after draining pending operations and preparation fences, and verify artifact hashes. Empty YAML blocks are treated as empty mappings; invalid or duplicate-key YAML receives a validation error. Tool-registration lifecycle messages are debug-level.

### Added

- Opt-in ChatGPT stdio proxy compatibility for root `content` keys in JSON text tool results; disabled by default. See [Secure Tunnel](docs/chatgpt-secure-tunnel.md).

- Filter pending operations by kind, state and minimum age before pagination.

- Governed note deletion: `obsidian_note_delete_plan` / `_apply` / `_status` (see [governed note deletion](docs/governed-note-delete.md)). The plan seals the note's exact SHA-256 and size, its incoming links and the vault trash preference; apply makes the Atomic Write Bridge re-derive the whole seal immediately before `FileManager.trashFile` and refuse on any difference. The note goes to Obsidian's trash and never outright: a permanent-deletion preference is refused. A note with incoming links is refused unless `acknowledgeBacklinks: true`. Postflight `verified` needs the note absent from its path and a new exact copy in the vault trash; with the system trash it is `path_absent_only`. The Bridge grant `allowNoteDeletes` defaults to off, the server needs `MCP_WRITE_MODE=full`, and a Bridge without the `noteDelete` capability is refused closed. The family is exposed by `operational` and `full` only; there is no recover or undo tool. It uses the effect fence and the administrative closure of the other governed applies and requires Atomic Write Bridge 0.8.5 or later.
- `obsidian_runtime_maintenance` action `checkpoint_wal`: non-destructive WAL checkpoint (`TRUNCATE`, falling back to `PASSIVE` when blocked) that reports WAL size before and after and free pages. No `VACUUM`, nothing implicit.
- `MCP_SQLITE_JOURNAL_SIZE_LIMIT_MB` (default 64, `0` = SQLite default): the shared cache WAL is truncated to this size after a complete checkpoint (`PRAGMA journal_size_limit`, applied on every connection to the shared cache). The audit machine's WAL had reached 167 MB.
- `npm run maintenance:foreign-journals` (`scripts/list-foreign-journals.mjs`): read-only inventory of durable journals that belong to another profile, with their non-terminal operation counts; candidates (empty or terminal-only, untouched for 7 days) can be moved aside with an explicit `--apply`, never deleted. The databases are copied before being read.
- Two log events per applied Operon mutation, `Operon native apply returned.` and `Operon post-apply snapshot refresh finished.`, each with `durationMs`, to attribute the 30 s median of `operon_transition_task`.
- [Audit follow-ups](docs/audit-followups-20261027.md): tags, journals, WAL, Operon recovery, `completionMode` measurements and the Operon latency diagnosis.
- Expire unsent plans after a configurable retention window and remove expired runtime leases; uncertain effects are preserved.

- Shared note-name rule (`src/services/noteNameRules.ts`) valid on Windows, macOS, mobile and in Obsidian links, applied to every name the MCP creates: `obsidian_note_create_plan`/`apply` and the Atomic Write Bridge create route, the **destination** of `obsidian_note_move_plan`/`apply` and the Bridge move route, and files written by the headless filesystem tools (`VaultFileService`). It refuses `\ : * ? " < > | # ^ [ ] %%`, control and invisible characters (no-break and zero-width spaces), non-NFC Unicode, leading dots, edge spaces, Windows reserved names, names over 255 UTF-8 bytes and paths over 240 characters, and a new name that differs from an existing sibling only by case or Unicode form. See [note name rules](docs/note-name-rules.md) for the sources.
- A refusal returns a closed `note_name_*` `reasonCode`, a fixed-vocabulary `hint` (rule or character, optional segment and code point) and a deterministic `suggestedPath`/`suggestedName` the caller may resubmit; nothing is renamed or created automatically and conforming names are never modified. The creation/move tool descriptions now state the rules.
- Add the Atomic Write Bridge **effect fence**: the MCP journal durably records an attempt token `{ epoch, attemptId }` before governed note writes, create, native move and FDM date preparation; the Bridge admits it synchronously at the effect point and `POST /effect-fence/resolve` (`inspect` | `revoke`) proves whether an attempt was revoked before its effect, is running, settled or belongs to a vanished epoch. Canvas routes enforce a token when required, but the current Canvas MCP adapter does not send one; Canvas writes are refused while that setting is enabled. See [Administrative closure](docs/administrative-closure.md).
- Add `obsidian_operation_close` (operational/full profiles, `dryRun: true` by default): closes `outcome_unknown` operations as the new terminal outcome `reviewed_unverified` and releases `date_preparation_unverified` locks, only when the fence proves that no attempt can still change the vault. Status reconciliation runs first; the closure keeps content-free evidence (verdicts, Bridge identity, current note hash) and never writes a note, claims success or replays. The cockpit adds `closeAllowed`.
- Add the Bridge setting **Require a fence token for every write** (off by default) needed to close attempts dispatched without token by MCP 3.14 and older, plus `scripts/close-pending-operations.mjs` (batch closure through the public tools) and `scripts/release-date-preparation-lock.mjs` (offline manual release, refused while Obsidian or the backend answers).
- `obsidian_validate_format` accepts `kind: "note_name"` with `filePath` to check a proposed name read-only with the same rule and proposal.

- Make runtime log events readable without leaking content: `toolName` (registered tools only, also filled from the MCP call in progress), `operation` and `module` (bounded developer-defined identifiers), the Local REST API `routeClass`, a closed `errorClass` read from a failure's system code or HTTP status (`upstream_unreachable`, `upstream_timeout`, `upstream_reset`, `upstream_tls`, `upstream_http_4xx`/`5xx`, `request_setup`, `disk_full`, `filesystem_permission`, `filesystem_missing`, `resource_exhausted`, `database_busy`, `database_error`), and closed `event` labels. Values outside these vocabularies stay HMAC-fingerprinted. The message text is still never written.
- Add `MCP_LOG_MAX_FILE_SIZE_MB` (default 8), `MCP_LOG_MAX_FILES` (default 10) and `MCP_LOG_DEDUPE_WINDOW_MS` (default 300000, `0` disables). The defaults keep 80 MiB per log family: at least 8 days at the busiest day measured on a production runtime (8.33 MB of `combined.log`).
- Add `scripts/supervise-backend.ps1` and [Backend supervision](docs/backend-supervision.md): restarts the shared HTTP backend after consecutive `/healthz` failures, independently of any client or tunnel, with a restart budget, a refusal to touch a process that owns the port, and no machine-specific path or secret. Nothing is installed or scheduled by the repository.

### Changed

- Tools exposing `responseMode` now default to `compact`; callers needing the former detailed, tree or legacy responses must request them explicitly. `completionMode` retains its existing defaults pending qualification of proxy timeouts.
- `obsidian_delete_note` is hidden in the `operational` profile while the governed deletion family is registered; `full` keeps it. It sends no `permanent` flag, so what it did depended on the Local REST API version (trash by default on 5.5.2, not verified on older releases) and it carried no plan, proof or receipt.
- `completionMode` keeps its `deferred` default: in 21 days of sessions two `verified` waits ended unsettled after 37.4 s and 73.8 s, the latter beyond the SDK's 60 s default request timeout. See [audit follow-ups](docs/audit-followups-20261027.md#5-completionmode-verified-as-the-default) for the conditions to change it.

- Require Obsidian's native frontmatter format for governed note creation and whole-note replacement. Noncanonical caller input is refused with the canonical caller-provided frontmatter in `expectedFrontmatter`. Property type issues are warnings only.
- Body and property patches explicitly announce and seal normalization of existing noncanonical frontmatter. Targeted values use the native Bridge serializer. Postflight accepts no alternate target-key representation: only qualified date-line effects may differ.
- Detect and announce normalization during FDM's pre-plan date preparation; if its effect cannot be verified, report that the note may have changed and require inspection. FDM remains the date owner; Linter settings are unchanged.

- The error boundary releases `hint`, `suggestedPath` and `suggestedName` for note-name refusals only after validating them against the closed hint vocabulary and the name rule itself; suggestions are never logged. This is an explicit, scoped exception to the no-caller-derived-string rule (see SECURITY.md).
- Headless `obsidian_move_note` and `obsidian_admin_filesystem` dry runs apply the name rule too, and backslash-separated paths are refused (use `/`).
- Existing notes are not judged: only new names (creation, move destination, non-existing file) are validated, so a note with a legacy name stays readable, editable and movable.

- Write `info.log`, `warn.log`, `error.log` and `debug.log` as exactly one level each instead of cascading upward (`info.log` was byte-identical to `debug.log`); `combined.log` stays the complete timeline. Per-level files are created at their first event, so no empty file is left behind, and `debug.log` exists only when `MCP_LOG_LEVEL=debug`.
- `timestamp` in a log line is now the emission time. A request context created earlier keeps its time as `requestTimestamp`.
- The live Obsidian API probe behind `/readyz` uses its own correlation ID per availability episode and logs one event when Obsidian becomes unreachable and one when it returns.

### Fixed

- Inline tags follow Obsidian's rules: a purely numerical candidate is not a tag (`#107/ #113/ #114/` came back from `obsidian_read_note` as the tags `107/`, `113/`, `114/`), a trailing `/` is dropped, code blocks and code spans are ignored, and Unicode letters are kept whole (`#RÔLE` was truncated to `R`). One shared extractor replaces three copies.
- Tests that start the real runtime no longer write one durable journal per temporary vault into the real state directory (about 2,100 orphan databases accumulated on the audit machine): they import `scripts/test-support/isolated-state.mjs`.
- `operon_list_pending_recoveries` and `operon_recover_mutation`: the refusal under `OPERON_MUTATION_ALLOWED_PATH_PREFIXES` carries `reasonCode: operon_recovery_blocked_by_path_scope` and an explicit message (a policy refusal, not an empty list, not retryable), and the tool descriptions say so up front while the allowlist is set. The allowlist is unchanged.
- The proxy returns the honest `OUTCOME_UNKNOWN` receipt, with the `status` tool to call, when it loses the response of any governed apply (note replace, create, move, delete, canvas, Base formula, Base rows), not only text and frontmatter patches. A live `verified` apply that outlasted the SDK's 60 s request timeout surfaced as `MCP backend rejected the request (status=unknown)`.
- The journal's pending-operation listing admits seven projection kinds (it was capped at six) so the new deletion kind appears in `obsidian_list_pending_operations`.
- Keep the creation preflight wire response compatible with strict MCP 3.12–3.14 clients. The new MCP reads and seals the vault binding from Bridge status after matching the creation binding. Expose actionable, content-free reason codes for deferred or unstarted date preparation and the attempt limit; exhausted pre-effect preparation budgets are retryable deferrals, not missing dates.

- Expose closed, non-sensitive error reasons and distinguish missing creation-date preconditions from technical failures.
- Ignore code spans and variable-length backtick or tilde fences when validating wikilinks and fences.
- Bound deferred postflight when observation remains unavailable: a subsequent status records an uncertain result rather than leaving the attempt applying forever.
- Close the late-effect race of lot C: a write held in the Bridge after its lease expired and the journal recorded `outcome_unknown` is now refused at the effect point once the operation is closed (`scripts/test-effect-fence-closure.mjs`, `scripts/test-operation-close-mcp.mjs`). An executor that lost its plan before recording its token never dispatches.
- Keep the FDM date preparation lock only when the preparation may have acted: a `revoked_before_effect` verdict from the Bridge fence releases it immediately with a retryable reason (`date_preparation_not_started`, `date_preparation_fdm_pending` or the original missing-creation refusal); a lock left while the Bridge was unreachable is released at the next plan once the Bridge proves the attempt never started.
- Stop racing FDM's own pending passes: the Bridge waits, before its effect point, until FDM 1.6.0 has nothing pending for the note (new-file window `delayForNewFiles`, debounce, retry, manual or running pass), then re-checks the source; beyond the request budget it refuses with `date_preparation_fdm_pending`.
- Return `nextAction: none` for stable terminal note-create and note-move receipts. Uncertain outcomes retain `status` because a later observation may still reconcile them without redispatching the effect.

- Stop one event from being rewritten for as long as a loop runs: the live API probe borrowed the transport's startup context, so every failed probe reused its request ID and timestamp (7,928 identical lines, 11.8% of `combined.log`, on a production runtime). Identical events of one request inside `MCP_LOG_DEDUPE_WINDOW_MS` now collapse into one line plus a `suppressedRepeats` counter; events of different requests never collapse.

### Security

- Fix the production `npm audit` gate (`--audit-level=high`), which started failing on 2026-10-27 for reasons independent of the code: Zod `<4.6.6` (GHSA-mrhx-c7xc-m3w5, memory exhaustion on oversized constrained collections; no patched 3.x exists). Move `zod` to 4.6.7 and keep the existing business schemas on the unchanged Zod 3 API through the `zod/v3` subpath, so validation behaviour does not change. The nested Zod copies of `@modelcontextprotocol/{client,core,server}` are deduplicated onto 4.6.7.
- Update `openai` to 6.49.0 (its 4.55.0–5.23.2 range depended on the vulnerable Zod; only the embeddings client and a chat-message type are used), `sanitize-html` to 2.18.1 (GHSA-x3q4-9hxx-gx8m, GHSA-374f-7chj-9948, GHSA-cv27-6wvh-8x7j) and `hono` to 4.13.14 (GHSA-5r4p-p66f-jhc7). The token counter now skips non-function (custom) tool calls introduced by the `openai` 6 types.

- The format route uses Obsidian's own serializer, is capability-negotiated and bound to the vault identity. Its dedicated refusal field deliberately returns only a canonical rendering of caller-supplied frontmatter, never parser diagnostics or the note body. This is an explicit, narrowly scoped exception to content-free public error diagnostics.

### Limits

- Administrative closure supports the Note journal families (replace, frontmatter, text, Base rows, create, move). Canvas, Base Formula and asset import keep their own journals and are refused. A Bridge without the effect fence refuses every closure (fail-closed); attempts sent without token need the fence requirement for 10 continuous minutes and are recorded with `priorEffect: unknown`. Whether a historical attempt wrote is never inferred.
- Not covered: the legacy Bases Bridge `bases_create`/`bases_upsert_config` routes (independent plugin, disabled by default) and external roots. Asset import keeps its own segment rule, which does not refuse invisible characters.


## [3.14.0] - 2026-10-23

### Fixed

- Let FDM date a note without a creation property before sealing a protected modification plan; the requested modification still requires `apply`, and the MCP never generates date values.
- Keep templates and FDM-excluded paths undated, including the configured Templater folder. Refuse preparation clearly when no active date manager is available.
- Accept CRLF/LF normalization performed by Obsidian during date preparation, including mixed line endings, and report it in the receipt. Other body or non-date property changes remain conflicts; CAS uses the exact freshly read bytes.

### Changed

- Ship Atomic Write Bridge 0.8.2 with MCP 3.14.0; retain Operon Bridge 0.9.3 and Bases Bridge 1.2.2.

### Security

- Update `follow-redirects` to 1.16.1 to fix credential-header exposure risks during redirects (#123).

### Limits

- Date preparation and template protection are qualified with FDM 1.6.0 only; other date managers are not qualified. An already dispatched FDM command may complete after a timeout: reread before retrying.
- Release preparation only; not published. See the [English](docs/releases/3.14.0.md) and [French](docs/releases/3.14.0.fr.md) release notes.

## [3.13.0] - 2026-10-18

### Added

- Query a Smart Connections built-in model index (`provider_key: transformers`, including the default BGE Micro) through the optional `@huggingface/transformers` package. Query profiles mirror Smart Connections, unknown built-in models are refused, and the model loads on the first query only.

### Security

- Keep `@xenova/transformers` removed; its successor `@huggingface/transformers` 4.3.1 passes npm audit with no known vulnerability.

## [3.12.0] - 2026-10-08

### Local benchmark highlights

- With the qualified optional FDM integration, full combined-edit certification fell from 37.71 s to a 1.52 s median (after n=5); blocking verified apply fell from 37.53 s to 1.54 s, and one existing Base-row apply from 38.00 s to 1.73 s (before n=1, after n=3). Unmodified FDM retains its conservative settlement window.
- Forced Operon snapshot refresh fell from 6.74 s to 5.03 s (n=3 per campaign). Compact terminal receipts used 1,065 instead of 4,217 JSON bytes (~75% fewer; three combined statuses), retaining status and proof digests.
- These local successive measurements are not an SLA. See [method, conditions and limits](docs/governed-performance.md#measured-local-improvements).

### Added

- Add an opt-in `operational` catalog with governed write preference and dedicated read-only `obsidian_get_frontmatter`; `full` retains explicit compatibility.
- Add deferred completion, compact receipts, per-call timing diagnostics, and combined body/frontmatter intentions to the governed write workflow. Final success still requires `committed` and `verified`.
- Add an optional, exact-build-fenced installer with external backup and guarded rollback for the completion add-on. FDM means Frontmatter Date Manager, the plugin that owns automatic note date updates.
- Add a fenced FDM completion adapter and optional FDM 1.6.0 add-on for earlier settlement; installations without the qualified acknowledgement retain the original conservative deadline. Atomic Write Bridge is versioned `0.8.1`.

### Fixed

- Update the MCP SDK client/core/server to 2.3.1, Axios to 1.20.0 and the resolved source-map-js to 1.2.2; production dependencies pass the high-severity audit gate.
- Preserve uncertain post-dispatch outcomes, reject proven pre-dispatch conflicts promptly, and reconcile only authorized YAML representation changes with identical parsed values.
- Avoid statistics/tokenizer work for plain Markdown reads without requested stats; overlap independent Operon snapshot reads while preserving generation and consistency checks.
- Distinguish expired REST/Bridge diagnostic probes from missing services without promoting availability or permissions.

### Documentation

- Document exercised Local REST API 5.4.0 paths and optional shared-identity HTTP quota tuning. Plugin selection and installation-specific limits remain the installer's choice.

## [3.11.0] - 2026-09-30

### Added

- Add opt-in event-assisted vault cache refresh with bounded authenticated Local REST streams, reconnect reconciliation and redacted diagnostics. The ten-minute inventory interval and mutation authorities remain unchanged.
- Add portable image-import policy discovery and optional ChatGPT host-file ingress on the existing governed asset lifecycle. The destination remains explicitly configured and no clipping, arbitrary URL download, directory creation or note insertion is implied.

### Fixed

- Reject undeclared `operon_create_task.task` arguments such as `taskFolder` instead of silently dropping them before routing a creation. Declared `fields` and `properties` maps remain available.

- Apply cache exclusions consistently, report incomplete refreshes, serialize scans and incremental writes, and force content rereads for explicit reconciliation.
- Read only the selected Smart Connections Smart Environment v3 model vectors, preserving other model indexes and the legacy source fallback.
- Route automatic query embedding from the selected model's provider metadata, including Ollama models whose names contain `/`; report Transformers/Xenova as unavailable without querying a different provider.
- Send correctly framed streaming MCP responses so fresh stdio-proxy and HTTP clients can negotiate a session.
- Route existing-task `dateScheduled` changes through Operon's ordinary typed update first and escalate to the additive periodic workflow only when Operon explicitly requires Daily/Weekly parent realignment, avoiding false `Operon unavailable` failures for ordinary scheduling.

### Changed

- Clarify legacy-only `targetFolder`, configured official file-task destinations, and recovery refusals under a path allowlist without changing mutation permissions.
- Align the public task-governor skill with existing cold capability negotiation and document native Operon journal failures, including the confirmed long-path limit tracked upstream.

## [3.10.0] - 2026-09-23

### Added

- Document the direct ChatGPT path through the official OpenAI Secure MCP Tunnel, including the required app refresh and new-conversation check after a tool-surface upgrade.
- Add a Windows installer for the official `openai/tunnel-client` release that verifies `SHA256SUMS.txt` and the binary-reported version, removing any need to copy the tunnel executable from another desktop application.
- Add opt-in dual-era MCP serving for legacy clients and `2026-07-28` clients through the SDK v2 stdio, HTTP and stdio-proxy transports. Legacy profiles, tool names and mutation boundaries remain available.
- Publish explicitly configured Agent Skills as complete, read-only manifests and resources through `io.modelcontextprotocol/skills` on the modern protocol. Files remain subject to ExternalRoots confinement and policy; scripts are never executed by the server.

### Fixed

- Correct recursive note listing and content-search case, regex, counts and pagination across live and cached backends. Distinguish configured semantic embedding from a recently successful query, with redacted stage diagnostics.
- Keep unexplained note-creation outcomes uncertain and prevent blind mutation replay after a lost response; retain the VNext Reliability P0 end-to-end benchmark and privacy gates across both MCP eras.
- Keep the Operon REST bridge responsive while the Obsidian window is hidden by holding a bounded background-execution lease for its mounted routes.

### Limits

- Native Skills over MCP requires a host that negotiates `2026-07-28` and implements the extension. The observed ChatGPT Secure host negotiated `2025-11-25`; ordinary external file reads are not native Skills activation.
- Semantic cache refresh can make a first query slow after source changes. The current release does not change its loading strategy.


## [3.9.1] - 2026-09-21

### Changed

- Certify official Operon `3.9.3` against Developer API V1 with Optimike Operon Bridge `0.9.3` after the exact-SHA Pilot 2 gate passed native preview/apply, idempotent replay, stale-revision rejection, typed-media postflight, exact fixture restoration and zero pending recovery.
- Keep later non-denied Operon versions provisional and preserve every live contract, capability, schema, health, index, write-policy and recovery gate.

### Security

- Keep periodic destructive certification explicitly out of scope while the public periodic plan omits pre-apply task-source path projection; the runtime tools remain gated and no blind mutation retry is introduced.

## [3.9.0] - 2026-09-21

### Added

- Add bounded read-only native note-link observations; cache uncertainty and incomplete coverage remain explicit.
- Add a three-tool governed native Markdown move lifecycle with a separate bounded graph postflight; no global graph transaction or blind replay.
- Add absent-only durable note creation with protected-key enforcement, exclusive writes and qualified automatic-date reconciliation; observed state does not establish authorship or indexing.
- Add a three-tool property patch for one existing Markdown Base row, reusing the note journal/CAS and a sealed supported-filter selection. No implicit file insert/delete or multi-target atomicity.
- Add cross-platform repository and standalone-Bridge gates, packaging checks, a measured-trigger roadmap and an ordered local qualification protocol.

### Fixed

- Reconnect the stdio proxy exactly once after an expired HTTP MCP session while preserving ordinary `NOT_FOUND` behavior and never replaying an uncertain mutation.
- Allow qualified Bridge-managed automatic timestamps during durable creation while continuing to reject the same protected keys when supplied by the caller.

### Security

- Refresh the production dependency lock to Hono 4.13.8 and js-yaml 4.3.2; preserve the separately deployed M1 reconnect fix during final local promotion.

## [3.8.2] - 2026-09-03

### Changed

- The provisional live target is now official Operon `3.6.2` with Operon CLI
  `1.2.0`, Local REST API `5.1.0`, and Bridge `0.9.2`. The Developer API V1
  boundary remains unchanged.
- The destructive Pilot 2 behavior canary now proves Operon's canonical
  multi-source sealed-plan ordering fix with a relationship mutation spanning
  two Markdown sources, followed by byte-exact fixture restoration.
- Operon behavior smoke tests default to `3.6.2`; no product-version write
  allowlist or second mutation path was introduced.
- Production dependency locks now include the patched `fast-uri`, `qs`, and
  `sanitize-html` releases required by the release audit gate.

## [3.8.1] - 2026-08-31

### Changed

- Strict P6 rescoring now keeps `verifierSha` distinct from the historical
  `candidateSha`, rebuilds the candidate in a clean detached worktree, and
  binds the report to the original evidence plus rebuilt artifact and public
  surface hashes. Optional release-candidate parity refuses inherited P6
  evidence when any `tools/list` surface changes.
- The provisional live target is now official Operon `3.6.1` with Operon CLI
  `1.2.0`, Local REST API `5.1.0`, and Bridge `0.9.2`. The Developer API V1
  boundary is unchanged; Pilot 2 additionally verifies the repaired explicit
  reapproval path for recoverably suspended grants.

### Security

- The Operon Bridge now distinguishes absent, valid and unsafe persisted
  mutation journals. A present malformed or ambiguous journal is preserved and
  latches every mutation and recovery route before reservation or native
  dispatch, while reads and pending-recovery inspection remain available with
  a stable value-free diagnostic.

## [3.8.0] - 2026-08-31

### Added

- The 31-case tool-routing baseline now lives in a versioned corpus with
  expected registry families and clarification rules. Reproducible JSONL traces
  bind results to the corpus hash, exact Git commit, harness, model
  configuration, runtime, profile, fixture and run index.
- The deterministic offline scorer measures exact and family-level routing,
  forbidden calls, clarification safety, harness-proven success, unnecessary
  calls and actual `tools/list` schema exposure. A provider-neutral, data-only
  judge rubric covers only residual response quality.
- The canonical 81-name cross-runtime registry is exported as a classified,
  versioned catalogue, and a read-only live probe measures canonical UTF-8
  schema bytes for all four profiles without opening the user's journals.

### Changed

- `standard`, `authoring`, `tasks` and `full` remain unchanged. Current evidence
  does not justify a 60-tool combined profile, a tool removal or a new full-only
  migration. Future incompatible removals require a major release, documented
  migration and a replacement proven across the affected runtimes.

### Validation

- P6 CI validates corpus, traces, scorer fixtures, catalogue exhaustiveness,
  schema measurement, profile compilation, routing documentation and package
  contents on Windows and Linux. Probabilistic model runs remain evidence, not
  an uncalibrated CI gate.

## [3.7.0] - 2026-08-31

### Added

- `obsidian_list_pending_operations` provides a read-only, paginated cockpit
  for governed Note, Frontmatter, Base Formula, Canvas and Text Patch receipts
  whose durable state is `planned`, `applying` or `outcome_unknown`.
- Each row returns only the domain operation kind, its exact opaque `planRef`,
  durable state, timestamps, bounded age and `apply | status | recover` next
  action. Paths, keys, content, hashes, backend bindings and journal details are
  never projected.

### Security

- The cockpit reads only the three journals already owned by the current live
  runtime and never scans another backend/profile namespace. Its SQL projection
  does not load private `payload_json` in JavaScript and listing performs no
  backend call, lease sweep, purge, transition, apply or recovery.
- Stable terminal receipts remain excluded even while retained for replay.
  Operon and diagnostic external-move inventories retain their independent
  authorities.

### Validation

- Deterministic fixtures cover global keyset pagination, equal timestamps, all
  five families, stable-terminal exclusion, privacy sentinels, journal
  isolation/closure, no-write inspection, real stdio MCP and multiple HTTP MCP
  sessions.

## [3.6.0] - 2026-08-31

### Added

- `obsidian_text_patch_plan/apply/status/recover` provides the first public
  governed body-only Markdown patch surface. It supports bounded append,
  prepend and literal replacement while reusing the existing Atomic Write CAS,
  journal, idempotency, status and recovery authority.
- The P4 compiler seals ordered, step-local authorized ranges and hashes,
  preserves frontmatter and line endings byte for byte, and refuses regex,
  ambiguous paths, note creation and Markdown/Operon task lines.

### Changed

- Curated live `standard` and `authoring` profiles prefer the complete governed
  text-patch quartet and hide direct note-update/search-replace routes. `full`,
  headless fallback and incomplete-quartet registration retain those direct
  compatibility paths.

### Validation

- Deterministic compiler and MCP tests cover LF/CRLF preservation, explicit
  replace-all intent, stale CAS, concurrent clients, lost responses, recovery,
  idempotent replay, empty notes, task-line boundaries and secret redaction.
- The exact-candidate Pilot 2 gate exercises append, prepend, literal replace,
  stale conflict and dynamic modified-time settlement, then restores the note
  and supported date-plugin state exactly through the attested Atomic Write
  binding.

## [3.5.0] - 2026-08-31

### Added

- A single exact-SHA Bridge bundle now packages the Operon, Atomic Write and
  Bases Bridges with a versioned manifest, per-file SHA-256 digests and a
  strict file allowlist that cannot contain `data.json`.
- The Windows-first installer stages all three Bridges, backs up only managed
  code files outside the vault, preserves plugin settings and unknown files,
  and exposes a fenced manual rollback receipt.

### Changed

- Release packaging now emits one zip, one public manifest and `SHA256SUMS`.
  Installation requires an explicit expected commit and confirmation that
  Obsidian is closed before the first filesystem mutation.

### Validation

- Deterministic tests cover clean install, upgrade, rich Windows paths,
  tampered hashes, extra files, wrong commits, partial failure with automatic
  rollback, abrupt-process recovery through its exact stale lock, resumable
  interrupted rollback, preserved settings and refusal to overwrite
  post-install drift or a live transaction owner. Exact-SHA packaging rejects
  non-ignored untracked inputs, and rollback refuses a plugin root that resolves
  outside the attested vault. Fresh Bridge builds discard all ignored outputs
  from earlier checkouts, and installer-generated backups remain rollbackable
  when a previous managed file is empty.
- A dedicated Windows/Linux workflow builds and verifies the bundle; the live
  gate starts from a closed Pilot 2, upgrades it, waits for bounded lifecycle
  and capability-doctor convergence, rolls back byte for byte while Obsidian
  remains closed, and then reinstalls the exact candidate before restart so
  Operon never observes a transient Bridge downgrade.

## [3.4.0] - 2026-08-30

### Added

- `obsidian_runtime_status` now includes the versioned, read-only
  `capabilityManifest` contract. It distinguishes tool discoverability,
  backend availability and authorization for Local REST, vault reads,
  semantic search, governed Note/Frontmatter/Canvas/Base operations and
  Operon reads/writes, without adding another MCP tool.

### Changed

- Capability probes run concurrently with a bounded 2.5-second request
  timeout. Profile policy, runtime-mode support and concrete runtime
  registration have separate stable reason codes; the doctor never repairs a
  runtime or grants a capability.
- HTTP admission diagnostics expose aggregate counters only. Raw errors,
  paths, URLs, credentials, binding fingerprints, configuration hashes and
  vault/task content remain outside the public manifest.

### Validation

- Deterministic fixtures cover profile hiding, runtime-mode absence, failed
  runtime initialization, cache fallback, missing Operon grants, cold index,
  duplicate identities, incompatible Bridges, admission pressure and privacy.
- The exact tool call is exercised through in-memory MCP and immutable HTTP
  profile routes; bounded Local REST, Atomic Write, Bases and Operon probes are
  verified independently.

## [3.3.0] - 2026-08-30

### Changed

- The Operon, Atomic Write and Bases Bridges now share a permanent Local REST
  lifecycle supervisor. It replaces the former 30-second registration window
  with one bounded recursive retry, detects provider replacement, cleans up the
  old generation and remounts without restarting the MCP.
- Bridge status envelopes expose an additive lifecycle projection. Route
  readiness remains separate from Operon index/grant readiness and from every
  existing write switch; reattachment never enables a mutation.

### Validation

- Deterministic tests cover late startup beyond the former timeout, one-timer
  and no-duplicate invariants, provider replacement, cleanup, failed mounts,
  Bases headless reload and status visibility while Operon is still cold.
- The exact-SHA Pilot 2 gate disables and re-enables Local REST API inside one
  Obsidian process, keeps the same MCP client connected, requires all three
  Bridge generations to advance, and proves unchanged write projections.

## [3.2.0] - 2026-08-30

### Fixed

- Modified-time settlement now proves the legitimate `0 → 1` case where a
  supported date plugin inserts its configured modified property after an
  atomic write. The receipt commits only when one top-level timestamp line is
  inside the sealed execution window and removing that line recreates the
  sealed content byte for byte; all unrelated drift remains
  `outcome_unknown`.
- The Operon live acceptance harness no longer requests optional task-workflow
  grants during read-only pending-recovery inspection, and waits for a bounded
  `operon-live` post-mutation snapshot instead of treating a transient durable
  cache snapshot as a product failure.
- Byte-exact Note and Frontmatter canaries refuse active modified-time writers
  before their first mutation. The dedicated settlement canary now covers both
  an existing timestamp and a previously absent configured property, retains
  structural cleanup diagnostics, and restores the plugin state and original
  SHA-256.
- Operon create and recovery calls now complete runtime, grant and index gates
  before reserving an idempotency key. Only a schema-valid, key-correlated
  version-2 receipt carrying explicit pre-dispatch provenance can release that
  exact reservation. Version-1 receipts are migrated conservatively and never
  inferred safe from `not-ready` payload fields alone; malformed `503`
  responses and post-call ambiguity remain durable for explicit recovery. The
  same replay rule now covers create, adoption, periodic workflows and every
  existing-task mutation family.
- `dateScheduled` is no longer accepted by the generic Operon update tool. The
  public schema, tool descriptions and task-governor profile route every such
  change through `operon_update_periodic_scheduling`, whose additive workflow
  owns periodic parent retain, detach and realign semantics.
- Operon release canaries now rebuild the MCP and Bridge before attestation,
  bind the installed Bridge bundle and manifest to that clean SHA, and recheck
  all hashes immediately before native dispatch. Every planned Markdown source
  is physically validated before apply; missing path projections, junction or
  symlink parents, and hardlinked targets fail before mutation. Offline safety
  fixtures are created from the canonical OS temporary directory so legitimate
  Windows temp aliases do not weaken or falsely trip the strict live-vault
  identity check.

### Changed

- The compatibility target is now official Operon `3.6.0`, Operon
  CLI `1.2.0`, Local REST API `5.1.0` and Optimike Operon Bridge `0.8.3`.
  Operon remains `compatible-provisional`; admission is still based on the
  negotiated Developer API V1 contract, exact grants, schemas, health, index
  readiness and recovery support rather than a product-version allowlist.

### Validation

- Release admission requires an exact-SHA run in the disposable Pilot 2 vault
  after rebuilding the MCP and Bridge from the clean candidate. The gate covers
  Operon, modified-time settlement with the configured property initially
  absent, governed Frontmatter, governed Base formulas and governed Canvas
  graphs; it must prove startup-order recovery on the same MCP connection,
  grant-on-first-use, replay, stale conflict, concurrency, response loss,
  recovery inspection, zero index validation and restored plugin settings.
- A separate Operon `3.6.0` behavior gate historically exercised a blocked task
  receiving a Scheduled Date through the periodic workflow without losing
  `blockedBy` or its inverse `blocking` edge, then removed every run-owned
  periodic artifact and restored the fixture plus complete Markdown inventory
  exactly. This working-tree apply is historical/diagnostic evidence only, not
  exact-candidate release evidence; the exact-SHA canary does not repeat it and
  skips periodic apply under `public_task_source_projection_unavailable`.
- The exact-SHA release canary performs periodic preview and exact-grant
  negotiation but skips periodic applies because the public Task Workflow plan
  is metadata-only and exposes no pre-apply task-source path. The stable reason
  is `public_task_source_projection_unavailable`. This is a destructive-canary
  containment/certification boundary, not a runtime tool disablement; working-
  tree periodic runs remain historical/diagnostic and do not certify the final
  SHA. Core startup, adoption, media, Frontmatter Date Manager, idempotence and
  restoration gates remain mandatory. Upstream public path projection is a
  nonblocking follow-up; no full periodic certification is claimed.

### Security

- External move is now fail-closed on every platform: scan, plan and status
  remain diagnostic, while apply, rollback and automatic mutating recovery
  return the stable `native_handle_relative_mutation_unavailable` reason. The
  former write gates cannot override that boundary; path-redacted receipts,
  private journal evidence, binding/session checks and exact-CAS proof remain
  preserved for a future audited native primitive.

- Canonicalized MCP and Bridge error envelopes now expose only closed error
  codes, stable public messages and allowlisted diagnostics. Request-scoped
  UUIDs remain correlable across MCP/backend observations, while caller input
  and backend responses are excluded from cleartext logs. Caller-derived
  correlation values use a per-process HMAC fingerprint; recovery diagnostics
  are limited to schema-validated IDs, references, digests and closed codes.
  Batch-item failures may retain their ordinal and the exact validated
  vault-relative request path already supplied by the caller, but never an
  untrusted Bridge/backend path, an absolute path or backend error text. The
  privacy contract is tested on Linux and Windows, including the Bases, Operon
  and Atomic Write Bridge checks in CI. `@modelcontextprotocol/sdk` is pinned
  exactly to `1.30.0`; CI rejects drift while the ultimate SDK error fallback
  relies on its private `createToolError` hook.

## [3.1.1] - 2026-08-25

### Fixed

- Removed the duplicate product-version allowlist from Operon Developer API V1
  mutations. Non-denied future releases now remain writable when the negotiated
  V1 contract, exact capabilities, response schemas, live health, settled index
  and recovery support validate; malformed contracts and missing capabilities
  still fail closed.
- Added regression coverage proving that a future contract-compatible Operon
  release projects read-write capabilities while an invalid or incomplete
  runtime remains read-only.

### Changed

- Current live target: Operon `3.5.3`, Operon CLI `1.2.0` and Optimike Operon
  Bridge `0.8.1`.

## [3.1.0] - 2026-08-24

### Added

- Official Operon task adoption through the exact additive
  `tasks.adopt.preview` / `tasks.adopt.apply` grant pair. The MCP applies only
  Operon's opaque sealed plan and recovers only that same plan; it never falls
  back to a Markdown rewrite.
- Capability-gated Daily and Weekly Note tools:
  `operon_create_periodic_task` lets Operon own periodic routing and
  `operon_update_periodic_scheduling` lets it retain, detach or realign a task
  without moving the source Markdown.
- Typed Task Type and Task Image scalar fields plus lossless ordered Task
  Gallery arrays. The derived `__taskDataType` field remains read-only.

### Changed

- Candidate compatibility target: Operon `3.5.2`, Operon CLI `1.2.0` and
  Optimike Operon Bridge `0.8.0`. The patched acceptance candidate passed the
  complete live Desktop canary on 2026-08-24 with exact restoration and no
  pending recovery. The official Operon artifact remains
  `compatible-provisional` until upstream PRs `#182`, `#183` and `#184` ship
  and that stock release passes the same gate.
- The Operon contract now contains 25 tools. Live `tasks` contains 33 tools and
  live `full` contains 72; `standard` and `authoring` remain unchanged.

### Security

- Optional task-workflow grants are negotiated independently. A missing or
  denied adoption/periodic grant disables only its dependent tool and never
  invalidates established core reads or authorizes a broader fallback.

## [3.0.1] - 2026-08-23

### Fixed

- The stdio proxy no longer treats an HTTP application outcome such as
  backpressure `503` or an ordinary `404` as a broken shared transport. One
  rejected call therefore cannot close admitted sibling calls.
- Backend session rotation is now single-flight and generation-aware. Retired
  generations drain for a bounded interval, stale tool annotations cannot
  overwrite the active generation, and shutdown closes every tracked client.
- Network retry is limited to one call whose backend annotation proves
  `readOnlyHint: true` on both the exact failed generation and the exact
  replacement generation. Mutations are never replayed after an ambiguous
  network failure and return `backend_outcome_unknown` for explicit
  reconciliation.

### Added

- Deterministic Windows/Linux CI coverage for `8` admitted calls plus `2`
  admission failures, ordinary application `404`, concurrent session
  invalidation, stale tool metadata, bounded drain, one read-only replay and
  mutation non-replay.
- A redacted live stdio backpressure canary and profile diagnostics that
  distinguish Operon hidden by `standard` from an unavailable Desktop Bridge.
- The live canary requires an already tracked backend, validates the exact
  admission payload and fails closed instead of auto-spawning an unowned
  detached process.

## [3.0.0] - 2026-08-18

### Removed

- Removed the `smart_search` and `smart-search` compatibility aliases. Semantic
  search now has one registered MCP name: `smart_semantic_search`.

### Changed

- An unspecified stdio profile now selects `standard` instead of `full`.
- The unqualified HTTP `/mcp` route now selects `standard`; `/mcp/full` remains
  available as the explicit complete active-runtime surface.
- Full live/hybrid registration is now 70 tools, while the default `standard`
  live/hybrid surface remains 19 tools.

### Migration

- Replace every `smart_search` or `smart-search` call with
  `smart_semantic_search`.
- Clients that depended on implicit access to administration, external-root or
  specialized tools must explicitly select `full` with
  `MCP_TOOL_PROFILE=full`, `--tool-profile full`, or `/mcp/full`.

## [2.10.0] - 2026-08-18

### Added

- One canonical registry describes every MCP tool name, family, lifecycle,
  runtime requirement and static dependency across live, hybrid and headless
  modes.
- Portable `standard`, `authoring`, `tasks` and `full` tool profiles can be
  selected through `MCP_TOOL_PROFILE`, `--tool-profile`, per-client stdio
  proxy configuration, or the `/mcp/{profile}` HTTP routes.
- A 31-case harness-neutral routing corpus and JSONL scorer measure first-tool
  accuracy, forbidden calls, success, per-case minimum call counts, latency and
  token use without publishing fabricated model scores.

### Changed

- The 2.x default remains `full`, preserving the existing client surface.
  `standard` exposes 19 tools, `authoring` 30, and live `tasks` 31; snapshot
  task profiles retain only snapshot-safe Operon reads.
- `smart_semantic_search` is the sole semantic-search name taught by routing
  documentation and exposed outside `full`. The deprecated `smart_search` and
  `smart-search` aliases remain physically available only in `full` until the
  planned 3.0 removal.
- Governed `plan` / `apply` / `status` / `recover` families become visible
  atomically only when their complete quartet is registered. A direct fallback
  remains available while a governed family is incomplete.
- `bases_upsert_config` remains a full-only whole-Base compatibility operation;
  it is not exposed as an authoring or formula fallback.

### Security

- Tool visibility remains separate from write authorization. Profiles do not
  weaken write policy, scope, Bridge gates, CAS, idempotency, confirmation or
  durable recovery authority.
- Hidden tools are rejected on direct `tools/call`, not merely omitted from
  `tools/list`. HTTP sessions are bound to both verified identity and their
  selected profile, preventing cross-route session reuse.
- The byte-exact atomic-note canary now refuses before mutation for every
  advertised active modified-time writer, including protection-only and
  unsupported configurations. Modified-time settlement remains a separate,
  bounded live gate.

### Validation

- The exact feature head `c5e0ef0a4c` passed 27/27 P0-P4, Operon Bridge and
  Runtime checks plus an exact-head Codex Review with no major issue.
- Two live Obsidian Desktop canaries passed in the disposable Operon Bridge
  pilot vault: bounded modified-time settlement with lost-response recovery,
  and the `standard` profile's byte-exact governed note lifecycle with exact
  restoration. The active modified-time preflight also proved no mutation.
- Post-merge `main` passed all 13 Runtime jobs on
  `2d227d86d83f505a4e8da87f1a9ed9fad409fce3`.

## [2.9.0] - 2026-08-17

### Added

- Governed JSON Canvas P3 surface:
  `obsidian_canvas_patch_plan`, `obsidian_canvas_patch_apply`,
  `obsidian_canvas_patch_status`, and `obsidian_canvas_patch_recover`.
- Atomic Write Bridge `0.4.0` adds an independent default-off Canvas write
  gate, typed read/CAS routes, vault binding, SHA-256 compare-and-swap inside
  `Vault.process`, and JSON Canvas 1.0 graph validation.
- The MCP routing guide is now exposed as the canonical
  `optimike://guides/tool-routing` resource over stdio and HTTP.

### Changed

- Tool descriptions and routing documentation now direct governed note,
  Frontmatter, Base, Canvas, and Operon mutations to their canonical lifecycle
  while keeping direct helpers as explicit compatibility paths.
- Canvas node and edge intentions project over the shared durable operation
  runtime; no generic public `operation_*` API is introduced.

### Security

- Planning and CAS reject malformed standard JSON Canvas fields, dangling
  edges, duplicate or ambiguous entity histories, padded/non-canonical paths,
  sources or projections above 5 MiB, and projected effects above the active
  guarded policy before any durable write is admitted.
- Localized edge deletion preserves untouched JSON literals and each surviving
  edge's original adjacent separator instead of reparsing or globally
  normalizing unknown values.

### Validation

- The governed Canvas feature head passed 19 Windows/Linux PR checks and an
  independent hostile contract audit. The exact release candidate passed its
  15 triggered checks and the live Operon Bridge pilot-vault canary. The
  canary proved no-write planning, invalid-graph rejection, exact-plan recovery
  after a pre-dispatch interruption, post-write lost-response reconciliation,
  idempotent replay, stale-plan conflict, and exact restoration of the original
  Canvas SHA-256.

## [2.8.3] - 2026-08-17

### Fixed

- Governed note and Frontmatter writes now derive the configured creation,
  modification and last-viewed property names from supported active Obsidian
  date plugins instead of assuming `création` and `modification`.
- A successful CAS now waits for the plugin-advertised bounded observation
  delay and re-reads the note before committing its receipt, covering deferred
  timestamp writes even when the original CAS response was received normally.
- The observation window now starts at the durable post-CAS boundary rather
  than at preflight, and concurrent status/recovery cannot commit either a
  sealed or partial settlement proof before the longest configured delay ends.

### Security

- Creation and last-viewed properties are protected but never ignored during
  reconciliation. An active creation property must already exist before a plan
  is admitted.
- Unsupported multi-effect date-plugin configurations fail closed. In
  particular, Frontmatter Date Manager update counters, post-update commands,
  inversion repair, numeric values, forced timezones and excessive delays are
  never treated as a one-line timestamp settlement.
- Legacy settlement advertisements without an explicit bounded delay fail
  closed; active date integrations require Atomic Write Bridge 0.3.0 or later,
  and legacy non-terminal receipts without a sealed delay remain unrecoverable
  rather than guessing a zero wait.
- Active creation, modification or last-viewed properties whose configured
  names cannot be represented as source-stable plain YAML keys are now reported
  explicitly by plugin and role and rejected before CAS instead of disappearing
  from the protection contract.

### Changed

- Atomic Write Bridge `0.3.0` exposes additive date-property protection and a
  bounded settlement observation delay. Static
  `MCP_PROTECTED_FRONTMATTER_KEYS` remains an additive policy for custom or
  unsupported fields, not a duplicate configuration requirement.

### Validation

- Deterministic Bridge and real stdio MCP tests cover custom property names,
  last-viewed protection, missing creation fields, apply-time configuration
  changes, invalid active names, shared-property plugins, unsafe FDM options and delayed settlement
  after a successful CAS response. Concurrent observers are also proven unable
  to terminalize either the sealed hash or an early timestamp settlement before
  that delay expires, even when preflight itself outlasts the delay.

## [2.8.2] - 2026-08-17

### Fixed

- Governed Markdown-note and frontmatter reconciliation now accepts the one
  strictly bounded `modification`-style timestamp update that a supported
  Obsidian date plugin can apply immediately after the sealed write. Lost
  responses no longer become false `outcome_unknown` receipts when that is the
  only observed difference.

### Changed

- Atomic Write Bridge `0.2.0` reports active supported modified-time
  integrations and the host UTC offset so the MCP can seal an exact settlement
  policy with each plan.

### Security

- Modified-time settlement does not weaken pre-effect CAS: the permitted key
  must also be protected by MCP policy, exactly one canonical monotonic YAML
  line may advance inside the real apply window (at most five minutes), and
  restoring that line must make the observed note byte-identical to the sealed
  target. Every other drift remains uncertain or conflicting.

### Validation

- The dedicated Operon Bridge pilot vault passed the release canary with
  Frontmatter Date Manager `1.2.1` at both supported minute and second
  resolutions: two successful CAS responses and their first reconciliation
  reads were deliberately lost, timestamp-only settlement reconciled to
  `committed`, additional body drift remained `outcome_unknown`, and the
  disposable note was restored to its exact original SHA-256.

## [2.8.1] - 2026-08-15

### Fixed

- The Atomic Note live canary now respects the runtime log-directory boundary,
  announces its transient log path before connecting, and keeps retained
  recovery metadata aligned if those logs are moved after a failed restore.

## [2.8.0] - 2026-08-15

### Added

- Governed source-preserving Base formula P2 surface:
  `bases_formula_patch_plan`, `bases_formula_patch_apply`,
  `bases_formula_patch_status`, and `bases_formula_patch_recover`.
- Bases Bridge Atomic V1 with vault binding, exact SHA-256 CAS through
  `Vault.process`, an independent default-off write gate, deterministic
  Windows/Linux gates, and a live pilot-vault canary on a disposable exact copy
  of `PROJETS.base`.

### Changed

- The proven durable operation journal and concurrency fencing now serve a
  second typed backend through an internal atomic-resource profile. No generic
  public `operation_*` surface is introduced.
- Legacy whole-file Base config/create effects are disabled by default and
  require an explicit compatibility toggle; validation-only requests remain
  available.

### Security

- Named formula set/delete preserves every byte outside authorized source
  ranges and fails closed on ambiguous YAML, aliases, tags, merge keys,
  duplicate/case-colliding names, mixed line endings and final-formula delete.
- Parsed YAML node ranges fence formula ownership, including block-scalar
  content that resembles comments or blank trivia. Governed state-changing
  HTTP calls use mutation backpressure by default.
- The live pilot proved no-write planning, apply/status, replay, stale-plan
  conflict and exact final SHA restoration in the dedicated Operon Bridge test
  vault.

## [2.7.0] - 2026-08-14

### Added

- Governed source-preserving Frontmatter P1 surface:
  `obsidian_frontmatter_patch_plan`, `obsidian_frontmatter_patch_apply`,
  `obsidian_frontmatter_patch_status`, and
  `obsidian_frontmatter_patch_recover`.
- Executable authority/admission model, conservative top-level YAML compiler,
  real stdio and HTTP multi-session gates, and a fail-closed live Obsidian
  canary with exact backup/restoration.

### Changed

- Frontmatter intentions compile into complete Markdown candidates and reuse the
  released P0 journal, leases, attempt fencing, CAS, receipts, status, and
  exact-plan recovery. No second transaction engine or generic public
  `operation_*` surface is introduced.
- P0 accepts optional internal projection metadata and expected source proof
  while preserving direct note-replacement digest semantics.

### Security

- Every byte outside explicitly authorized top-level Frontmatter entry ranges
  remains unchanged. Ambiguous YAML and comment ownership fail closed; cache
  state is never an admission or mutation authority.

## [2.6.0] - 2026-08-14

### Added

- Public governed atomic replacement for one existing Markdown note through
  `obsidian_note_replace_plan`, `obsidian_note_replace_apply`,
  `obsidian_note_replace_status`, and `obsidian_note_replace_recover`.
- Real MCP integration coverage using the compiled server, the SDK stdio client,
  and a controlled Atomic Write boundary, including idempotent replay,
  lost-response reconciliation, process restart, concurrent apply/recover,
  stale CAS, protected frontmatter, current-policy revalidation, and sealed
  content redaction.
- Real Streamable HTTP coverage proving that one sealed plan remains authoritative
  across three independently created MCP sessions while producing exactly one
  backend CAS and closing the shared journal cleanly at process shutdown.
- Fail-closed live Obsidian canary with an explicit disposable note, durable
  pre-mutation backup, direct Bridge CAS-conflict proof, replay, status,
  deterministic conflict, restoration, and a redacted evidence record.

### Changed

- The existing 2.5 note-replacement adapter and journal now live in one
  process-wide application service shared by stdio and every HTTP MCP session;
  no session opens a competing SQLite authority or a second REST client.
- Planning validates protected frontmatter and conservative Obsidian Markdown
  against the same Bridge read that seals the before hash. Apply and recover
  revalidate the current MCP write policy before any possible effect.
- The live operator canary passed on 2026-08-14 with exact restoration of the
  disposable note. Package and lockfile now identify the stabilized `2.6.0`
  release. No generic public `operation_*` surface is part of this release.

## [2.5.0] - 2026-08-13

### Added

- Bundled Atomic Write Bridge with a default-off write gate and an Obsidian
  `Vault.process` SHA-256 compare-and-replace route for existing Markdown notes.
- Second common-operation-runtime adapter for atomic note replacement, with a
  private SQLite journal, sealed plan binding, terminal retention, idempotent
  replay, conflict proof, lost-response reconciliation and exact-plan recovery.

- Operon `3.2.1` / CLI `1.1.0` compatibility through Bridge `0.6.0`, retaining
  explicit `3.2.0` support and including
  native saved-filter execution via the additive `tasks.filter-query` grant and
  opaque pagination.
- Regression coverage proving that a pending filter grant cannot hide already
  approved core reads or mutations.
- Saved-filter pagination and Bridge HTTP error mapping coverage, preserving
  typed `404`/`422` failures instead of reporting generic internal errors.
- Contract-negotiated Operon compatibility: unknown releases such as `3.3.0`
  receive version/accessor admission as `compatible-provisional` when they are
  not denied and expose `getDeveloperApiV1()`. Actual use still requires a
  valid `developerApi` status, top-level `ok`, `index.ready`, and the exact
  advertised capability.
- Complete live acceptance of Operon `3.3.0` with Bridge `0.7.0`: persisted
  grants, bounded startup retry, governed apply/replay/conflict/postflight,
  thirty tasks, zero validation violations and zero pending recoveries.
- Common governed operation runtime contract with `plan`, `apply`, `status`,
  durable receipts and exact-plan `recover`, proven first through the existing
  `external_move` transaction and disposable restart fixtures.

### Changed

- Saved-filter documentation now distinguishes execution from catalog
  discovery: Operon 3.2 requires an exact caller-supplied `filterSetId` because
  its official Developer API does not list the saved-filter catalog.
- ÉLYSIA Task Gouverneur active skill `2.2` and distributed profile skill
  `1.3.0` align with the 3.2 capability boundary. Adoption remains unavailable
  without a Markdown or CLI fallback.
- Optimike Operon Bridge `0.7.0` no longer blocks all users on an unknown Operon
  product version when the negotiated Developer API contract remains valid;
  malformed or unavailable contracts still fail closed.
- Transient Operon startup states are retried for a bounded window before the
  Bridge reports structured unavailability.
- Compensated terminal `external_move` plans reject delayed apply retries and
  cannot be reactivated after rollback.

## [2.4.0] - 2026-08-09

### Added

- ÉLYSIA Task Gouverneur `1.2.0`, aligned with the complete 23-tool Operon
  surface, capability-gated adoption/saved filters, governed relationships and
  recurrence, exact-plan recovery, and the explicit MCP/CLI boundary.

- Bilingual Operon MCP contract and CLI audit documenting the complete 23-tool
  surface, the governed MCP-versus-CLI boundary, stock 3.1.1 capability limits,
  and the completed relationship and recurrence acceptance evidence.

- Six bounded, read-only Operon 3.1.1 Developer API tools for native
  diagnostics, ranked finder, entity resolution, relationships, context packs,
  and timer state; no CLI passthrough or new mutation class is exposed.

- Official Operon 3.1.1 Developer API V1 adapter coverage for governed task
  reads, typed preview/apply/recovery mutations, stable status identities,
  postflight evidence, and same-plan idempotent replay through the Bridge.
- Explicit compatibility note for stock Operon 3.1.1 versus the patched local
  acceptance build while upstream PRs #135, #137, and #139 are under review.

- Default-deny external document roots with logical root IDs, bounded listing,
  metadata, hashing, UTF-8 reads, and explicit local stdio handoff for clients
  with their own PDF or Office tools.
- Opt-in authenticated HTTP artifact handoff with one-use identity-bound tickets,
  logical provenance, SHA-256 verification, bounded in-memory snapshots, and no
  source-path disclosure.
- Bilingual external-roots setup and operations guides with Windows and Unix
  examples, local and HTTP transport profiles, schema and ticket limits, client
  compatibility, verification, rollback, and troubleshooting.
- Architecture decision record covering direct HTTP profiles, transport-aware
  delivery, the external-mutation hold, threat model, and rollback.
- Local-stdio external reference integrity workflow with
  `external_references_scan`, durable move plan/status, guarded apply and
  rollback for one same-root regular file.
- Canonical adjacent reference identity
  `external-ref:<rootId>::<percent-encoded-relative-path>` for exact repair of
  clickable `file:///` links without turning physical paths into authority.
- Machine-local SQLite move journal, idempotency binding, exact note preimages,
  no-clobber hard-link/unlink file moves, conditional note repairs and
  compensating rollback.
- Bilingual ADR and operator guidance for the external move/repair pilot,
  including HTTP denial and the explicit create/replace/upload/delete/sync
  exclusions.
- ÉLYSIA Tasks profile 1.1 with global Inbox, This Week, bounded Now, Backlog, periodic-note leakage detection, and a P90-J admission gate.
- Public task-governor guidance for distinct dry-run/apply idempotency keys and post-mutation visibility proof.
- Regression coverage for Obsidian wikilink normalization in the Bases Bridge.
- CI coverage and installable package artifacts for both the Bases and Operon Bridges.
- MCP safety annotations for all tool registrations, with regression coverage.
- A production dependency audit gate that fails on high or critical findings.
- Reproducible agentgateway v1.4 transparent-routing harness covering
  Streamable HTTP sessions, identity isolation, bounded overload,
  cancellation, authenticated status and the auxiliary external-handoff
  ticket flow.
- Bilingual OSS gateway audit selecting agentgateway for the first pilot while
  keeping authorization, scopes, CAS, idempotency and rollback in Optimike MCP.
- Generated bilingual SVG explainers for the product overview, documentation
  hub, operations, security, runtime profiles and agent routing, with a
  deterministic generator and visual-contract tests.

### Changed

- The live adapter now requires Local REST API 5.0.2 or later within the
  supported 5.x line and sends native JSON PATCH instructions with typed
  frontmatter values instead of deprecated 1.x PATCH headers.

### Removed

- Removed the obsolete core `/periodic/...` service routes and the
  `periodicNote` target from `obsidian_update_note` and
  `obsidian_search_replace`. Periodic notes must now be addressed through an
  explicit vault-relative path; the optional upstream Periodic Notes API
  extension remains a separate integration.

### Fixed

- Documentation entrypoints now distinguish local stdio, authenticated loopback
  HTTP and pilot-only remote HTTP without contradictory stdio-only claims.
- Runtime matrices now describe Operon as a common tool family and restrict
  Canvas, move and admin tools to the modes that actually register them.
- External-root documentation now distinguishes the default read/handoff
  contract from the separately gated local-stdio move/repair transaction.
- README entrypoints now expose the local move/repair exception without
  presenting HTTP handoff or external roots as a generic mutation surface.
- The bundled Inspector HTTP example is now explicitly development-only instead
  of presenting an unused JWT secret as authentication.
- HTTP and Inspector launch scripts now use cross-platform Node wrappers.
- Direct HTTP now validates supplied origins, ignores forwarding headers unless a
  trusted proxy is explicit, and uses a deterministic configured port by default.
- Semantic-search tools now declare `openWorldHint: true` because OpenAI can be selected as the query embedder.
- Bases Bridge now evaluates `collection.contains(link(...))` correctly when frontmatter stores Obsidian wikilinks such as `[[Projets]]`.
- Bases Bridge now treats the Bases literal `null` as a missing value instead of the string `"null"`, restoring missing-property filters and dependent formulas.
- Bases Bridge now evaluates bare `file.*`, `note.*`, and `formula.*` truthy references used by negated filters such as `!formula.next_action_ok`.
- Bases Bridge now warns when a requested view does not exist instead of silently returning an unfiltered view result.

### Security

- Added bilingual security and documentation hubs with one authoritative route
  for tools, runtime modes, external roots, deployment posture and ADR status.
- External-root access uses canonical-path confinement, strict include/exclude
  policies, link/junction rejection, handle identity revalidation, and
  path-redacted responses.
- Local stdio handoff returns a verified process-owned temporary copy instead of
  the source path, with a one-hour TTL, five-minute sweep, 16-file/512-MiB caps,
  stale-owner scavenging, and regression coverage on Linux and Windows.
- HTTP handoff remains disabled by default and requires both the root `handoff`
  capability and a non-development authenticated identity. Tickets are bound to
  the token fingerprint, client ID and subject, are single-use, short-lived and
  absent from URLs and logs.
- HTTP ticket snapshots have independent file, aggregate-memory, count and TTL
  limits, including reservations for requests still buffering. The broker does
  not delete or mutate the local handoff cache owned by `ExternalRootsService`.
- No upload, create, replace, directory/cross-root move, overwrite, delete or
  sync capability is introduced for external roots. The only mutation is an
  opt-in same-root regular-file move through local stdio.
- External move apply and rollback require `MCP_WRITE_MODE=full`,
  `MCP_EXTERNAL_MOVE_ENABLED=true` and the root `move` capability. Ambiguous,
  legacy or historical references block apply.
- The move verifies source size, mtime and SHA-256, requires an absent target
  under an existing real parent, and uses a no-clobber same-volume
  hard-link/unlink sequence.
- Exact note repairs use SHA-256 preconditions in `headless-filesystem` on a
  copied or dedicated vault. Live apply fails closed because Local REST API
  4.1.7 does not enforce `If-Match` on whole-note writes. Direct HTTP refuses
  scan, plan/status, apply and rollback.
- Marked every legacy MCP tool as read-only, mutating, maintenance, or destructive for approval-aware clients.
- Moved MCP Inspector to development dependencies and updated `fast-uri` to a patched release, removing the high-severity production audit finding.

## [2.3.0] - 2026-07-21

### Added

- Thirteen Operon MCP tools for live configuration, indexed reads, native saved-filter queries, validation, adoption, creation, update, workflow transition, inline/file conversion, and identity-preserving inline relocation.
- Bundled Optimike Operon Bridge \`0.3.0\`, exposing a versioned REST contract through Obsidian Local REST API.
- Durable SQLite snapshots and mutation journal with optimistic revisions and idempotency reservations that survive process restarts.
- Stable pipeline/status IDs so French and English UI labels do not become automation identifiers.

### Changed

- Operon apply now requires two explicit operator opt-ins: the Bridge setting and \`OPERON_MUTATIONS_ENABLED=true\` in the MCP runtime.
- Stale Operon snapshots are always read-only, regardless of the capabilities cached while Obsidian was live.
- Mutation results are accepted only after the final indexed task matches the requested fields, status, source, and destination.

### Security

- Operon mutations are dry-run-first, path-scoped, revision-checked, and pass through the central MCP write policy.
- Protected frontmatter keys are refused in every write mode, including \`full\` and dry-run.
- Vault-relative paths reject absolute paths and \`.\`/\`..\` traversal segments.
- No mutation falls back to raw Markdown or private Operon methods.

## [2.2.0] - 2026-05-21

### Added

- `obsidian_validate_format` readonly tool for Obsidian Markdown, `.base`, and JSON Canvas validation.
- `obsidian_manage_canvas` headless filesystem tool for validating, creating, adding text nodes, and connecting JSON Canvas nodes.
- Realistic smoke fixtures for Obsidian Markdown, `.base` formulas/views, and `.canvas` nodes/edges.
- MCP routing guide explaining when to use MCP, Desktop/API, filesystem tools, CLI, and format skills.

### Changed

- Runtime smokes now validate Obsidian-facing formats before and during headless filesystem write coverage.
- Documentation now separates format guidance from execution tools and clarifies what headless validation can and cannot guarantee.

### Security

- Canvas writes are limited to `headless-filesystem`, dry-run by default, structurally validated before write, and use the existing guarded filesystem path safety.

## [2.1.0] - 2026-05-21

### Added

- Dedicated headless server profile assets: `.env.server.example`, vault snapshot helper, long-run validation script, and cross-platform runtime CI workflow.
- `obsidian_admin_filesystem` for dry-run-first archive, batch move, and batch delete operations with per-file preconditions.
- Advanced headless tag operations: local tag audit and guarded tag rename across frontmatter and inline Markdown tags.
- Richer local Bases query filters for equality, arrays, `contains`, `in`, and numeric/date comparisons.

### Changed

- `headless-filesystem` now exposes explicit filesystem admin features while keeping Desktop/UI/Bases-engine parity out of scope.
- Package contents now include server docs, examples, and operational scripts for backend deployment validation.

### Security

- Admin filesystem apply paths require `expectedHash` or `expectedMtime`; dry-run remains the default.
- Server validation guidance keeps cache/output outside the synced vault and recommends snapshots before write tests.

## [2.0.7-optimike.2] - 2026-05-21

### Added

- Runtime modes: `live`, `hybrid`, `headless-readonly`, and `headless-guarded`.
- Headless readonly smoke coverage for list, read, search, Tasks, semantic tools, and runtime status.
- Hybrid smoke coverage with and without Local REST API availability.
- Guarded filesystem writes for append/prepend note updates, exact search/replace, and frontmatter set.
- `npm run test:runtime` to run build plus all runtime mode smokes.
- Local Bases fallback for `bases_list`, `bases_get_schema`, and `bases_query` in headless modes.
- `npm run smoke:headless-status` for HTTP health/status monitoring validation.

### Changed

- `OBSIDIAN_API_KEY` is required only in `live` mode.
- Hybrid startup no longer blocks on Local REST API availability.
- Cache readiness is exposed through runtime stats and read/search/task fallbacks wait for readiness before failing.
- Runtime documentation now distinguishes Optimike MCP headless on a synchronized Markdown vault from a full Obsidian Desktop runtime.
- `npm run test:runtime` now includes the HTTP health/status smoke.

### Security

- Guarded filesystem writes reject path traversal and resolved real paths outside the vault root.
- Guarded writes support `expectedHash` and `expectedMtime` preconditions so stale synced-vault writes fail as conflicts.
- Headless guarded mode keeps destructive operations, broad overwrite, delete, and large batch writes out of the default public surface.
- Local Bases fallback treats invalid note frontmatter as empty frontmatter instead of failing a whole-vault query.

## [2.0.7-optimike.1] - 2026-01-18

### Added

- **Rebrand Optimike**: package, CLI, and docs updated for Optimike distribution.
- **Embedder-agnostic alignment**: query embeddings auto-match Smart Connections (.smart-env) model/dimension.
- **Docs**: companion plugin requirements and WSL/Ollama notes.

## [2.0.7] - 2025-06-20

### Changed

- **Package Update**: Fixed README & incremented version to 2.0.7 to ensure the latest changes are reflected in the npm package.

## [2.0.6] - 2025-06-20

### Changed

- **Tool Renaming**: Renamed `obsidian_read_file`, `obsidian_delete_file`, and `obsidian_list_files` to `obsidian_read_note`, `obsidian_delete_note`, and `obsidian_list_notes` respectively. This change improves semantic clarity and aligns the tool names more closely with Obsidian's terminology, reducing ambiguity for AI agents.
- **Dependency Updates**: Updated all dependencies to their latest versions.
- **Documentation Improvements**: Updated `.clinerules` to reflect the new tool names and ensure all documentation is current.

## [2.0.5] - 2025-06-20

### Changed

- **Tool Renaming**: Renamed the `obsidian_update_file` tool to `obsidian_update_note` to avoid conflicts and better reflect its function. During agentic use, LLMs confused this tool with filesystem operations, leading to errors. The new name clarifies that it operates on Obsidian notes specifically.
- **HTTP Transport Refactor**: Restructured the HTTP transport layer for improved clarity and robustness. Authentication logic is now more modular, and a centralized error handler has been implemented.
- **Dependency Updates**: Updated all dependencies to their latest versions.
- **Documentation Improvements**: Enhanced the documentation around installation & MCP Client configuration. Suggested by [@bgheneti](https://github.com/bgheneti) in [PR #14](https://github.com/cyanheads/obsidian-mcp-server/pull/14). Thanks!

## [2.0.4] - 2025-06-13

### Added

- **Recursive File Listing**: The `obsidian_list_files` tool now supports recursive listing of directories with a `recursionDepth` parameter.

### Changed

- **Documentation**:
  - Consolidated tool specifications into `obsidian_mcp_tools_spec.md`.
  - Updated `.clinerules` with a detailed logger implementation example for the agent.
  - Updated the repository's directory tree documentation.

## [2.0.3] - 2025-06-12

### Fixed

- **NPM Package Display**: Explicitly included `README.md`, `LICENSE`, and `CHANGELOG.md` in the `files` array in `package.json` to ensure they are displayed correctly on the npm package page.

## [2.0.2] - 2025-06-12

### Fixed

- **NPM Package Version**: Bad npm package. Bumping to v2.0.2 for publishing.

## [2.0.1] - 2025-06-12

### Added

- **Enhanced Documentation**:
  - Added a warning to the `VaultCacheService` documentation about its potential for high memory usage on large vaults.
  - Added a code comment in `obsidianManageFrontmatterTool` to clarify the regex-based key deletion strategy.

### Changed

- **Improved SSL Handling**: The `OBSIDIAN_VERIFY_SSL` environment variable is now correctly parsed as a boolean, ensuring more reliable SSL verification behavior.
- **API Service Refactoring**: Simplified the `httpsAgent` handling within the `ObsidianRestApiService` to improve code clarity and remove redundant agent creation on each request.

### Fixed

- **Path Import Correction**: Corrected a path import in the `obsidianGlobalSearchTool` to use `node:path/posix` for better cross-platform compatibility.

## [2.0.0] - 2025-06-12

Version 2.0.0 is a complete overhaul of the Obsidian MCP Server, migrating it to my [`cyanheads/mcp-ts-template`](https://github.com/cyanheads/mcp-ts-template). This release introduces a more robust architecture, a streamlined toolset, enhanced security, and significant performance improvements. It is a breaking change from the 1.x series.

### Added

- **New Core Architecture**: The server is now built on the [`cyanheads/mcp-ts-template`](https://github.com/cyanheads/mcp-ts-template), providing a standardized, modular, and maintainable structure.
- **Hono HTTP Transport**: The HTTP transport has been migrated from Express to Hono, offering a more lightweight and performant server.
- **Vault Cache Service**: A new in-memory `VaultCacheService` has been introduced. It caches vault content to improve performance for search operations and provides a resilient fallback if the Obsidian API is temporarily unavailable. It also refreshes periodically.
- **Advanced Authentication**:
  - Added support for **OAuth 2.1** bearer token validation alongside the existing secret key-based JWTs.
  - Introduced `authContext` using `AsyncLocalStorage` for secure, request-scoped access to authentication details.
- **New Tools**:
  - `obsidian_delete_file`: A new tool to permanently delete files from the vault.
  - `obsidian_search_replace`: A powerful new tool to perform search and replace operations with regex support.
- **Enhanced Utilities**:
  - **Request Context**: A robust request context system (`requestContextService`) for improved logging and tracing.
  - **Error Handling**: A centralized `ErrorHandler` for consistent and detailed error reporting.
  - **Async Utilities**: A `retryWithDelay` utility is now used across the application to make API calls more resilient.
- **New Development Scripts**: Added `docs:generate` (for TypeDoc) and `inspect:stdio`/`inspect:http` (for MCP Inspector) to `package.json`.

### Changed

- **Project Structure**: The entire project has been reorganized to align with the [`cyanheads/mcp-ts-template`](https://github.com/cyanheads/mcp-ts-template), improving separation of concerns (e.g., `services`, `mcp-server`, `types-global`).
- **Tool Consolidation and Enhancement**: The toolset has been redesigned for clarity and power:
  - `obsidian_list_files` replaces `obsidian_list_files_in_vault` and `obsidian_list_files_in_dir`, offering more flexible filtering.
  - `obsidian_read_file` replaces `obsidian_get_file_contents` and now supports returning content as structured JSON.
  - `obsidian_update_file` replaces `obsidian_append_content` and `obsidian_update_content` with explicit modes (`append`, `prepend`, `overwrite`).
  - `obsidian_global_search` replaces `obsidian_find_in_file` with added support for path/date filtering and pagination.
  - `obsidian_manage_frontmatter` replaces `obsidian_get_properties` and `obsidian_update_properties` with atomic get/set/delete operations.
  - `obsidian_manage_tags` replaces `obsidian_get_tags` and now manages both frontmatter and inline tags.
- **Configuration Overhaul**: Environment variables have been renamed for consistency and clarity.
  - `OBSIDIAN_BASE_URL` now consolidates protocol, host, and port.
  - New variables like `MCP_TRANSPORT_TYPE`, `MCP_LOG_LEVEL`, and `MCP_AUTH_SECRET_KEY` have been introduced.
- **Dependency Updates**: All dependencies, including the MCP SDK, have been updated to their latest stable versions.
- **Obsidian API Service**: The `ObsidianRestApiService` has been completely refactored into a modular class, providing a typed, resilient, and centralized client for all interactions with the Obsidian Local REST API.

### Removed

- **Removed Tools**: The following tools from version 1.x have been removed and their functionality integrated into the new, more comprehensive tools:
  - `obsidian_list_files_in_vault`
  - `obsidian_list_files_in_dir`
  - `obsidian_get_file_contents`
  - `obsidian_append_content`
  - `obsidian_update_content`
  - `obsidian_find_in_file`
  - `obsidian_complex_search` (path-based searching is now a filter in `obsidian_global_search`)
  - `obsidian_get_tags`
  - `obsidian_get_properties`
  - `obsidian_update_properties`
- **Removed Resources**: The `obsidian://tags` resource has been removed. Tag information is now available through the `obsidian_manage_tags` tool. I may add the resource back in the future if there is demand for it. Please open an issue if you would like to see it return.
- **Old Configuration**: All old, non-prefixed environment variables (e.g., `VERIFY_SSL`, `REQUEST_TIMEOUT`) have been removed in favor of the new, standardized configuration schema.
