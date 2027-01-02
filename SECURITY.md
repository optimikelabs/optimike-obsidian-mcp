# Security and deployment boundary

French version: [SECURITY.fr.md](SECURITY.fr.md)

![Optimike Obsidian MCP security boundaries and explicitly gated operations](docs/assets/readme/security.en.svg)

Optimike Obsidian MCP can read and, in explicitly enabled profiles, mutate
valuable local knowledge. Treat the process, its environment and every connected
client as part of one security boundary.

## Supported postures

| Profile                   | Status                | Minimum boundary                                                                         |
| ------------------------- | --------------------- | ---------------------------------------------------------------------------------------- |
| Local stdio proxy         | Recommended           | Trusted local user and machine                                                           |
| Local HTTP on `127.0.0.1` | Supported with limits | Real JWT/OAuth identity for protected tools; narrow origins                              |
| Remote HTTP               | Pilot only            | Reviewed TLS reverse proxy, private-network/firewall controls, real auth and supervision |
| Direct public Node server | Unsupported           | Do not deploy                                                                            |

Binding the Node process to `0.0.0.0` does not turn it into a secure public
service. The server does not provide TLS termination or a complete
internet-facing deployment boundary.

## Secrets and local configuration

- Keep `OBSIDIAN_API_KEY`, `OPENAI_API_KEY`, JWT secrets and OAuth credentials in
  the process environment or an operator secret store.
- Never commit the real `MCP_EXTERNAL_ROOTS_FILE` or machine paths.
- Do not put credentials or personal filesystem roots in vault notes,
  distributable profiles, logs or bug reports.
- Rotate a credential after accidental disclosure; deleting it from the latest
  commit is not sufficient.

## HTTP authentication

Protected HTTP profiles must explicitly set:

```text
MCP_AUTH_MODE=jwt
MCP_AUTH_SECRET_KEY=<strong-secret-at-least-32-characters>
MCP_ALLOWED_ORIGINS=<explicit-origins>
```

OAuth is supported by the transport, but remote OAuth deployment remains pilot
evidence until provider metadata and client interoperability are validated.
[Use your vault from ChatGPT and Claude](docs/connect-from-anywhere.md) describes
the setup tested with Auth0, Tailscale Funnel, Claude and ChatGPT.

Every direct HTTP external-root operation requires `external:read`. HTTP binary
handoff additionally requires:

```text
MCP_HTTP_HANDOFF_ENABLED=true
```

The handoff broker rejects the development authentication placeholder. Tickets
are identity-bound, short-lived, single-use and absent from URLs. They do not
authorize upload, create, replace, move, delete or sync. Direct HTTP also
refuses `external_references_scan` and every `external_move_*` operation.

The bundled `mcp.json` HTTP entry is intentionally an unauthenticated,
loopback-only Inspector development profile with HTTP handoff disabled. It is
not a production configuration.

See [External Roots Setup](docs/external-roots-setup.md) for the full
configuration and [HTTP Delivery ADR](docs/adr/ADR-HTTP-External-Artifact-Delivery.md)
for the transport threat model. The local move boundary is specified by the
[External Reference Integrity ADR](docs/adr/ADR-External-Reference-Integrity.md).

## P0 error and log privacy contract

The governed create and whole-note replacement plan tools have one explicit
exception to content-free public error diagnostics: on
`frontmatter_not_obsidian_canonical`, `expectedFrontmatter` returns the
canonical rendering of the frontmatter supplied in that same request. It never
contains the note body, backend content, parser diagnostics or a path. This
field is constructed only for that refusal and bypasses neither authorization
nor the prohibition on logging caller input. Other errors retain the closed
envelope below.

The P0 boundary is implemented at the shared MCP error and logger sinks:

- MCP and Bridge failures are returned through their canonical public error
  envelopes: a closed `code`, a stable catalog `message`, and only allowlisted
  diagnostic fields. Raw exception messages, stacks and arbitrary error details
  do not cross either public boundary.
- Every failure normalized by the shared MCP boundary receives a
  cryptographically generated UUID request ID. The same ID is retained in the
  public diagnostic envelope and structured logs so an operator can correlate
  that failure across MCP and server observations.
- HTTP rejection paths use the same closed JSON-RPC envelope. Its
  `error.code` is an integer JSON-RPC protocol code, while the closed
  application category is retained in `error.data.applicationCode`.
  `error.data.requestId`, the `X-Request-Id` header and the ErrorHandler log
  entry are one UUID; `SERVICE_UNAVAILABLE` and `TIMEOUT` map to `503` and
  `504`.
- Caller input and backend responses are never logged in cleartext. Bodies,
  vault content, paths, headers, tokens, exception names/messages and arbitrary
  context fields are omitted or reduced to structural metadata. Caller-derived
  strings that are retained only for correlation are HMAC-fingerprinted with a
  secret generated for the current process; fingerprints are not stable across
  process restarts and are not reversible through a plain dictionary hash.
- Operator-facing log fields are closed vocabularies or bounded identifiers:
  registered `toolName`, identifier-shaped developer-defined `operation` and
  `module`, the Local REST API `routeClass`, and an `errorClass` read from a
  failure's system code or HTTP status, never from its message. Anything
  outside those vocabularies is HMAC-fingerprinted as before.
- Recovery diagnostics are deliberately narrow: only schema-validated IDs,
  digests, references and closed reason/phase/outcome codes may be returned.
  Batch-item failures may retain their ordinal and the exact validated
  vault-relative request path already supplied by the caller. An untrusted
  Bridge/backend path, an absolute path, and backend error text never pass this
  boundary.
- A note-name refusal (`note_name_*` reason codes, see
  [note name rules](docs/note-name-rules.md)) additionally returns a `hint`
  restricted to a closed vocabulary of fixed sentences (optionally with a segment
  number and a code point) and, when a safe fix exists, `suggestedPath` /
  `suggestedName`. A suggestion is derived from the caller's own path, is released
  only if it satisfies the same name rule, and is never written to logs. This is an
  explicit, scoped exception to the rule that no caller-derived string crosses the
  public envelope.
- `@modelcontextprotocol/sdk` is pinned exactly to `1.30.0`: the private
  `createToolError` hook is only the ultimate fallback for SDK validation and
  unknown-tool failures. CI fails on dependency drift until the SDK provides a
  public equivalent.

This is a privacy boundary, not a promise that logs contain no operational
metadata. Allowlisted fields such as method, route class, status, counts,
lengths and timing may remain, while request bodies and route tails remain
excluded.

## P5 operation cockpit privacy boundary

The read-only `obsidian_list_pending_operations` cockpit is a deliberately
closed public projection for resuming governed work. Each returned row contains
only `operationKind`, the domain `planRef`, `state`, `admittedAt`, `updatedAt`,
bounded `ageSeconds`, the closed `nextAction` (`apply`, `status` or
`recover`) and the boolean `closeAllowed`. The opaque cursor contains only the
last public ordering key.

The cockpit never returns or logs vault or journal paths, idempotency or other
secret keys, target names, note or Canvas content, formula/frontmatter values,
hashes or digests, backend bindings, execution owners, error details or error
payloads. It is an inventory only: it does not call a backend, status, apply or
recovery operation, sweep leases, purge retention or mutate a journal. The
family operation tools remain responsible for their own authorization,
profile, policy, Bridge and binding checks.

The contract is exercised by `npm run test:log-privacy` (including the batch
item fixture) on Linux and Windows in CI. The CI `bridge-privacy` job also runs
privacy checks for the Bases, Operon and Atomic Write Bridges on both platforms.

## Administrative closure and effect fence

`obsidian_operation_close` never writes a note and never turns an uncertain
outcome into success. It closes only when the Atomic Write Bridge proves, at its
effect point, that no attempt can still act; a Bridge without the fence, an
unreachable Bridge, a binding mismatch or a running effect refuse without
change. Closure evidence holds verdicts, epochs, attempt identifiers, Bridge
version and binding, and the current note hash; never note content, paths in
errors or idempotency keys. Effect-fence tokens are not credentials: Local REST
authentication still applies. Enabling **Require a fence token for every
write** refuses writes from MCP clients that do not send tokens.

## Reverse proxy boundary

Set `MCP_TRUST_PROXY=true` only when:

- a reviewed reverse proxy overwrites forwarding headers;
- network policy blocks direct access to the Node process;
- TLS, connection/body limits and process supervision are in place.

The boolean flag does not authenticate a proxy. Forwarding headers are ignored
by default.

## Write safety

- Start server and CI deployments in `headless-readonly`.
- Test `headless-guarded` and `headless-filesystem` on a copied or dedicated
  vault before production use.
- Keep `MCP_WRITE_MODE=readonly` unless the intended writes are understood.
- Direct write tools and governed replacement refuse any hidden vault path
  (a segment starting with `.`, such as `.obsidian/`, `.trash/` or `.git/`)
  with `hidden_path_write_refused`, before any filesystem or Local REST effect.
- Governed whole-note replacement is exposed only with a shared live Obsidian
  REST service. Planning is rejected in `readonly`; apply and recover recheck
  the current write policy before any possible effect.
- Protected frontmatter is parsed structurally and compared against the same
  Bridge read that seals the before hash. A whole-file replacement cannot be
  used to bypass `MCP_PROTECTED_FRONTMATTER_KEYS`.
- The Atomic Write Bridge keeps independent Markdown and Canvas write gates,
  both disabled by default, and enforces typed target path, backend binding and
  SHA-256 CAS through `Vault.process`. Canvas CAS additionally validates graph
  identity and references. A lost response is
  followed by `status`, never by a blind new mutation; `recover` resumes only
  the exact sealed plan and is not undo.
- Supported date plugins do not weaken that CAS. Bridge `0.3.0` dynamically
  protects their active creation, modification and last-viewed properties.
  Creation must already exist and last-viewed is never ignored. Only a
  compatible modification property may settle: the MCP waits the advertised
  bounded observation delay and accepts one canonical monotonic timestamp
  inside the actual apply window (at most five minutes) when restoring that
  line makes the note byte-identical to the sealed target. Unsupported
  multi-effect configurations remain fail-closed. An active configured
  property name that cannot be represented safely is reported by plugin/role
  and rejects the write before CAS; it is never silently omitted. All other
  drift remains fail-closed.
- `MCP_OBSIDIAN_NOTE_REPLACE_JOURNAL_PATH` contains non-terminal sealed content.
  Keep it machine-local, access-restricted and outside the vault, repositories,
  synchronized folders, backups published as artifacts and public diagnostics.
- The undo file (`obsidian-undo-….sqlite`, next to that journal) holds the
  previous text of governed writes for 30 days by default, including deleted
  notes, trash emptied or not. It is compressed, not encrypted: apply the same
  precautions. `MCP_OBSIDIAN_UNDO_RETENTION_DAYS=0` keeps none and erases those
  already kept; an uninstall erases nothing, and backups such as Time Machine
  copy the file.
  See [Undo](docs/undo.md#where-the-previous-texts-are-kept).
- Atomicity covers only the controlled target-note transition. Sync, watchers,
  third-party plugins, indexers and external automations are not rolled back by
  note-plan recovery.
- Operon apply requires both the Bridge mutation setting and
  `OPERON_MUTATIONS_ENABLED=true`.
- Use dry-run, expected revisions/hashes and post-write proof where supported.
- External roots are read-only by default. Scan, plan and status for external
  move remain diagnostic only.
- External move apply, rollback and automatic mutating recovery are disabled on
  every platform until an audited native handle-relative mutation primitive
  exists. Runtime reports
  `native_handle_relative_mutation_unavailable`.
- The disabled contract still requires redacted receipts, private SQLite
  snapshots, legacy-binding and stale session/binding rejection, and exact-CAS
  evidence before any future mutation can be enabled.
- Target absence, exact reference classification, binding/session rejection and
  exact-CAS evidence remain future-primitive requirements. The former
  hard-link/unlink design is retired; it is not a current mutation mechanism.
- Any ambiguous, historical, legacy or unsupported reference blocks any future
  mutation. Exact-hash repair remains a future `headless-filesystem` requirement
  on a copied or dedicated vault; Local REST whole-note writes do not enforce
  `If-Match` and cannot authorize external mutation.
- `MCP_EXTERNAL_MOVE_JOURNAL_PATH` contains durable plan state and note
  preimages. Keep it machine-local, access-restricted and outside repositories,
  synchronized folders and public diagnostics.
- No external upload, create, replace, directory/cross-root move, overwrite,
  delete, trash or sync capability is enabled.

## Governed frontmatter boundary

P1 changes only explicitly authorized top-level Frontmatter source ranges.
Unsupported YAML or ambiguous comment ownership fails closed. It never treats
cache content as admission, CAS, commit, or recovery authority. P1 uses the P0
journal and attempt fencing; no observer can borrow executor authority and no
second recovery engine exists.

The durable projection stores hashes and ranges, not patched values or compiled
Markdown. Protected keys and the current write mode are checked at planning and
before every possible P0 effect.

## Installer and permission to write

`setup --writes on` does not turn writing on in a real vault. It leaves a request in the
folder of the Atomic Write Bridge, and the plugin asks the person in an Obsidian window:
**Allow** or **Keep read-only**. A click on **Allow** turns on the two switches
`allowWrites` and `allowNoteCreates`, and the plugin records the answer with the
identifier of the request. The installer keeps that identifier outside the vault, and
moves the server from `readonly` to `full` only for the answer to its own request.
Closing the window is a refusal.

- **`full` does not open everything.** The installed server offers the tools of the
  standard profile only. Each change they make needs its own switch in the settings of the
  plugin, checked by the plugin itself: `allowWrites` to edit, `allowNoteCreates` to
  create, `allowNativeMoves` to move or rename. The click turns on the first two, never the
  third. If the person had turned it on before, the window says so, and says what the click
  then makes possible. No tool of this profile deletes the person's notes. Undoing a
  creation moves the note the AI just created to the trash, if `allowNoteDeletes` is on.
- **Limits of `guarded` that `full` does not have:** 100,000 characters per write and 25
  operations per batch. The limits of the tools themselves stay, 5 MiB per note among them.
  An installation in `readonly` or `guarded` stays in that mode after an update.
- **Closed folders open only with a click.** `--denied-folders` closes a folder at once.
  `--reopen-folders` only asks: a window names the folders, and its answer allows nothing else,
  writing included. A rollback to a version that ignores the closed folders is refused. The list
  is kept in clear outside the vault; a program with access to the disk can change it.
- **Switches that are already on are not an answer.** In a copied or synced vault, or one
  set by hand, `--writes on` asks all the same, and a refusal leaves the switches as they
  were and the server in `readonly`.
- **A request belongs to one vault on one computer.** Damaged, older than 30 minutes, or
  made elsewhere, it opens no question. The answer given on another computer is ignored.
- **A request that disappears is not a refusal.** The installer asks again once, then
  stops, and the server stays in `readonly`.
- **Once allowed, it is not asked again.** `setup` and `update` keep `full`, until
  `--writes off`, a change of vault, or `--writes on` after the switches were turned off
  in Obsidian.

- **What this protects.** An AI that a trapped page, note or file convinces to run
  `--writes on` cannot turn writing on through this command: a person still has to accept
  in Obsidian.
- **What it does not protect.** An AI that has a terminal, or control of the screen, can
  change files of the vault, plugin settings included, or click, without going through
  this server. No MCP server can prevent that. Limit what the AI application itself may
  run without asking you.
- **The answer is a file of the vault.** A program that can write in the files of the vault
  can forge the answer **Allow**; another device that syncs the vault probably could too
  (not tried).
- The practice vault created by `setup --practice` is writable from the start.
- "Trust author and enable plugins" is a choice of Obsidian for the whole vault: it starts
  every community plugin listed there, not only the ones setup adds.

## Apply confirmation boundary

The opt-in apply confirmation (`MCP_APPLY_CONFIRMATION=elicit`, see
[governed text patches](docs/governed-text-patch-p4.md)) is an extra question,
not an authorization. It never replaces the seal, the CAS, the write policy or
a Bridge grant, and it only confirms the plan named by its digest. An accept
can come from a host hook or an automatic approval policy, so the receipt says
`confirmation: "elicited"` and never claims human approval. Decline, cancel,
expiry, a relay failure or a `requestState` that fails its HMAC or plan
binding writes nothing and is reported as an error. The question carries the
target, operation kinds, changed frontmatter key names and the plan reference,
never the sealed text.

## Dependency and release checks

Run:

```bash
npm run audit:production
npm audit signatures
npm run build
npm run test:runtime
npm run test:external-roots
npm run test:docs
```

## Reporting a vulnerability

Use GitHub’s private vulnerability-reporting or security-advisory flow when it
is available for this repository. Do not include live credentials, private
paths, customer documents or exploit payloads in a public issue.
