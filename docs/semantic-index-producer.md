# Standalone semantic index producer

Use Node 22.13.0 or later and a BitNet bridge that exposes its encoding identity at
`GET /health`. Run the installed `optimike-semantic-index` command. From a
checkout, run `npm run build` and use `node scripts/semantic-index-producer.mjs`.
Every producer invocation requires `--enable`, including bootstrap and service.
The MCP server does not start the producer.

```text
optimike-semantic-index --enable --vault <vault-dir> --index <index-dir> --endpoint <bitnet-origin> --model <model-id> --revision <model-revision> --model-sha256 <expected-weights-sha256>
```

Use a dedicated index directory outside any Obsidian vault on a local filesystem. The
bridge receives the document inputs and their vault-relative provenance. Use a
trusted endpoint and restrict access to the index, including any backups. On
Windows, set access restrictions on the parent directory before the first build.
Supply the revision and SHA-256 from the model distribution or deployment lock.
The CLI checks the weights digest against the digest the bridge reports.
Use HTTPS for remote endpoints. HTTP is accepted for IPv4 loopback addresses
and `[::1]`. `--allow-insecure-http` explicitly permits a remote HTTP
endpoint and sends note text in cleartext.

## Corpus and encoding

The CLI scans UTF-8 Markdown without modifying it. It applies the MCP server's
default vault exclusions and the patterns in the producer process's
`OBSIDIAN_VAULT_EXCLUDE_PATTERNS`, and skips the folders of its
`OBSIDIAN_DENIED_FOLDERS` ([closed folders](denied-folders.md)), in addition to the CLI and Smart
Connections exclusions. Hidden files and directories
(names beginning with a dot) are skipped. Repeat `--exclude-path` for exact,
case-sensitive vault-relative file or directory paths, using forward slashes.
Repeat `--exclude-heading` for exact, case-sensitive titles of parsed headings.
The producer removes their ranges from note inputs and
skips any block that overlaps them. Set these options on each invocation. Linked
entries require an explicit path exclusion. Directory traversal across devices
is refused.

The jsbrains `SmartSource.should_embed` rule selects notes whose file size in
bytes exceeds `--min-note-chars` (300 by default, including when set to 0:
to encode short notes, pass `--min-note-chars 1`).
Note inputs use the vault-relative breadcrumb followed by `:\n` and the
Markdown. Block inputs use the parent breadcrumb followed by a newline and the
original inclusive line range. The producer uses the pinned jsbrains parser and
`SmartBlock.should_embed` rule. Set `--min-block-chars` to match the Smart
Connections block setting for the corpus (300 by default). For a Smart
Connections configuration with note and block minimums of 200 and 250, pass
`--min-note-chars 200 --min-block-chars 250`. A parent is
omitted when selected descendants meet both edge lines defined by jsbrains.
Frontmatter and excluded heading ranges are omitted from block search.
CUDA uses `/bitnet/embed-batch` with up to four items across notes. CPU uses
`/bitnet/embed`. Both send `purpose: document` and validate vector identity and
normalization.

The generic jsbrains note adapter estimates a character budget at 3.7
characters per token. The producer sends the exact input and lets the BitNet
tokenizer enforce its context (`max_tokens` from health, 32,768 in the current
bridge). When the bridge truncates an input or reports a size or context
refusal, the producer omits that input instead of publishing a partial vector.
The strict external reader requires a note vector for each source record, so
an omitted note's blocks are also omitted even when they fit the context.
The manifest and CLI output
list skipped paths or blocks with their reasons, including invalid UTF-8
and paths the strict reader cannot load. Filesystem read errors abort the run.

A one-shot run rechecks the full source inventory and source hashes before publication.
Incremental runs only request embeddings for inputs absent from the active
generation, keyed by the exact UTF-8 input and encoding profile. Vault identity,
I/O errors, source changes detected during the build and changes in bridge
identity can stop publication. A live filesystem can still change between the
last check and pointer replacement. Use a stable filesystem snapshot if a
point-in-time source view is required, with a dedicated index root for that
snapshot.

A note whose vault-relative path and file SHA-256 match the active generation,
built under the same `lockHash` and the same `producerVersion` (the package
version, recorded in the manifest), keeps its note, section or window parts
and its section refusals without being parsed or tokenized again. A generation
without that field or from another version is not resumed this way, so the
first run after a producer update parses every note, and `--rebuild` and
bootstrap never resume a note.

Before encoding, compare the active generation's paths with the new inventory.
Before sealing, compare those paths with the notes that will actually publish.
Refuse publication if more than 10% or more than 50 active paths would be lost.
Use `--max-deletion-percent` and `--max-deletions` to configure the limits.
Renames, newly excluded paths, invalid paths and active notes refused for
invalid UTF-8 or by BitNet count toward the thresholds. The configured note
size rule reports `note_below_min_size` and its skips are exempt. Use
`--allow-deletions` for one run after verifying that the losses are intentional.

## Bootstrap from Smart Connections v3

```text
optimike-semantic-index bootstrap --enable --from-smart-env <smart-env-dir> --vault <vault-dir> --index <index-dir> --endpoint <bitnet-origin> --model <model-id> --revision <model-revision> --model-sha256 <expected-weights-sha256>
```

Use an index directory without `CURRENT`, disjoint from both the vault and the
Smart Environment. The source directories are read-only. Use a stable Smart
Environment snapshot if Desktop is still indexing. The importer matches the
active provider, model ID, dimensions, token budget and v3 fingerprint. It
checks the current note hash, the vector reference and, for a section, its
block key, inclusive lines and block hash. For notes it requires an identical
unfiltered input. When Smart Connections has excluded headings configured,
note vectors are encoded again. A conservative UTF-8 size bound leaves room
for tokenizer overhead. Unmatched, oversized or invalid rows enter the
normal encoding path.

Bootstrap uses the section keys and range selection of Smart Connections
4.7.2 with Smart Environment v3 selection policy 2. It reads the configured
note and block minima, embedding toggle, heading exclusions, file and folder
patterns, and recorded Git ignore rules. Explicit CLI minima override the
settings. The generation freezes that settings snapshot for later incremental
builds on any machine. To adopt another Desktop selection snapshot, bootstrap
into a new index directory. The verification report counts notes at or
below the byte cutoff as exclusions. When the note vector is omitted, its
sections are omitted from the published generation.

Section imports require the source record's selection policy version, block
minimum, and character budget to match policy 2, the effective minimum, and
`floor(max_tokens * 3.7)`. The report counts selected sections with an SC
reference and a missing or incompatible rule in `sectionsWithRuleMismatch`.
Publication stops when this count is nonzero. Use `--allow-selection-mismatch`
to encode those sections through the normal path.

Before encoding any remaining rows, the producer re-encodes a deterministic
sample stratified by vector type and UTC encoding month from the SC reference,
with an unknown-month stratum. The default is up to 100 rows. Use an encoder
with a fresh document cache. If the bridge reports a
cache hit, the check stops. The minimum cosine must reach 0.995 and the median
0.999. The v3 fingerprint does not identify the original weights or preserve
every historical input. The current heading exclusions do not establish which
rules were active when historical vectors were encoded. SC's 32-bit text hash
uses the low byte of each UTF-16 code unit, so a matching hash can conceal text
changes. The manifest marks imported rows as `sc-hash32` and preserves the
marker when reusing them. It also records the sample result, population and
comparison counts per stratum, and imported and encoded counts by kind.

Add `--verify-only` to report import coverage, rows that require encoding and
sample agreement as JSON. The report also compares section keys with eligible
Smart Environment references, including references outside the scanned corpus.
Use `--max-samples` with a value from 20 to 500 to set the cap in either
bootstrap mode. Verification-only uses the producer lock and can create the index directory.
It does not encode the remaining rows or publish a generation.
The queued counts are measured before the encoder can refuse an item for length.

## Service mode

Run `optimike-semantic-index service --enable` with the same vault, index, encoding and
selection options as a one-shot build. The service polls Markdown inventory
every 15 seconds by default (`--poll-ms`) and debounces new changes
(`--debounce-ms`, default 5 seconds). Continuous changes cannot keep deferring
the start of a build. Metadata-only changes to a known file are checked by
content hash before counting pending work. Unchanged polls do not contact
the embedder.

The producer verifies the vault identity and the content of newly included notes
before publication. If a note changes during the build, the service carries
forward its last published vectors and hashes, or leaves it out if it has no
published version. Its changes remain pending. If a build has no stable changes
to publish, `source_drift` waits for the debounce and retries. A 64 MiB in-memory
cache reuses encodings from recent attempts by exact input hash and encoding
profile until eviction or restart. Embedding errors use exponential backoff capped
at five minutes. An encoding profile change requires an offline `--rebuild`.

Content-identical renames are matched one-to-one against new paths when applying
the deletion limit. A changed breadcrumb can still require new embeddings.
If the limit is exceeded, the service reports `deletion_guard`. After checking
that the losses are intentional, place a file named `ALLOW_DELETIONS` beside
`CURRENT` with the current generation ID followed by a newline. The service
consumes a matching marker before allowing one build to exceed the limit. If that
build fails, a new authorization is required. `--allow-deletions` remains a
one-shot option.

When a build would take a readable generation over the reader budget (see
[Publication and recovery](#publication-and-recovery)), the service reports
`reader_budget`, keeps `CURRENT` and starts no new build until the inventory
changes or the service restarts.

`SERVICE.json` records an expiring inventory observation against the exact
published generation and is refreshed during encoding. Its pending count
reflects additions, content changes and removals in the latest poll.
It can lag recent disk writes.
Status writes retry transient file sharing errors and leave the producer running
if publication remains blocked. The service quarantines and rebuilds corrupt
retirement metadata and keeps the three newest quarantine files. If a file
lock prevents recovery, it pauses new builds and records
`"retirements_recovery_blocked"` in the maintenance field of `SERVICE.json` until it can
retry successfully. A successful repair reports `retirements_rebuilt` for the
rest of that service run, unless another maintenance issue takes precedence.

The service keeps `CURRENT` plus two recent retired generations by default
(`--keep-generations`) and caps total generations at four (`--max-generations`).
At capacity the producer waits until it can remove a retired generation before
building again. If an open handle blocks removal after grace, the service
records that generation, reports `generation_prune_blocked` and retries on
later polls. It starts no extra generation while at or above the cap. An
existing index already above the cap may remain there while files are locked.
Grace defaults to 60 seconds (`--reader-grace-seconds`), since
each new query opens `CURRENT` and only requests already in flight can need the
retired generation. Set grace above the longest reader request for your
deployment. Each generation contains full vector files, even for unchanged
vectors. Allow disk space for that many complete indexes. Use the pointer for
service readers and a separately retained copy for readers fixed to a directory.

## Publication and recovery

- `<index>/CURRENT` contains the active generation ID and a newline.
- `<index>/generations/<id>/` is an immutable Smart Environment v3 directory.
  Its `generation.json` records the vault binding, model and encoding profile,
  source hashes, input hashes, row references, counts and artifact checksums.
  The external reader requires at least one note. An empty corpus blocks
  publication and leaves any previous pointer in place.
- The producer validates the staged generation and publishes it by renaming a
  sibling temporary pointer over `CURRENT`. A failed run preserves the previous pointer.
  Windows can reject replacement while another process holds the pointer open.
  Close that handle and rerun the producer. Readers should close the pointer as
  soon as they have copied the generation ID.
- Before publishing, the producer checks the sealed generation against the
  reader memory budget: `SMART_ENV_GENERATION_MAX_ROWS` and the worker heap
  read from its own environment, with the reader's bounds and defaults
  (60,000 rows), plus the fixed vector, metadata and dimension limits. Set the
  same values for the producer as for the reader. An invalid value or
  combination stops the producer before encoding. When `CURRENT` fits that
  budget and the new generation does not, the run fails with `READER_BUDGET`,
  names the count, the limit and the cause, and publishes nothing: `CURRENT`
  and its generation stay readable, no note is truncated or dropped, no limit
  is raised. Without `CURRENT`, or with a `CURRENT` already over the budget,
  there is no readable generation to keep, and the run publishes. A kept
  `CURRENT` still ages out under `SMART_ENV_GENERATION_MAX_AGE_SECONDS`.
- A changed encoding profile requires an explicit `--rebuild`. The rebuild
  encodes every row and still checks the new model identity, source binding and
  source consistency. To index a different vault, use a different index root.
- Use a machine-local filesystem that supports hard links and SQLite locking.
  A single producer holds the SQLite lock and renews its
  `.producer.lock` receipt every 10 seconds. After a forced exit, a new process
  takes over an expired receipt after 30 seconds once it proves that the owner
  PID is gone or belongs to a different process or boot. An unverifiable owner
  still blocks takeover. SIGINT and SIGTERM interrupt encoding and release
  the lease without changing an unpublished pointer.
- A refused build removes its sealed but unpublished generation. A forced
  exit may leave staging or pointer work files, which the next producer
  cleans up. With the service stopped, older retired generations can be pruned
  manually after readers drain. Stop the service before changing `CURRENT`
  to roll back.

## Internal query encoder contract

The reader derives `manifest.encoderProfile` from the producer's existing
`model`, `identity` and `chunking` fields after verifying their SHA-256
`lockHash`. The two roles record their device, runtime name, backend and
binary SHA-256. CPU roles use `runtime_sha256` and the model weight digest.
CUDA roles use `gpu_worker_sha256` and `gpu_model_sha256`. Each role includes
`blasSha256`, the `openblas_dll_sha256` digest for CPU when reported and
`null` otherwise. Both roles record `flashAttention` and `blasAttention`
because these flags can change the computation path. An unreported flag is
`null`. The producer still seals `threads`, `computeBatch` and `clearKvData`.
The query compatibility check excludes these health settings. The client
does not send them to the encoder or use them to select inputs or validate
vectors. This does not establish numerical equivalence across server settings.
Imported notes and sections keep their `sc-hash32` provenance.

For each query, call
`verifyExternalSemanticQueryEncoder(generation.manifest.encoderProfile, encoder)`
before invoking the returned encoder. Configure the BitNet adapter with the
origin, model and the independently configured model revision, matching the
producer's `--revision`. The adapter uses the producer's health mapping and
constants for the tokenizer, pooling, normalization and prefix. It reads
`model`, `model_sha256`, `dims`, `max_tokens`, `query_context`,
`document_device`, `query_device`, `gpu_model_sha256`, `gpu_worker_sha256`,
`runtime_sha256`, `openblas_dll_sha256`, `flash_attention`, `blas_attention`,
`runtime` and `backend` from `GET /health`. Compatibility
compares the common model fields and the query role. Document encodings
already exist in the generation.

The adapter prepends the query prefix exactly once and sends `{ model, input }`
to `POST /bitnet/embed`. Its single result must have `prefix_applied: false`
and `truncated: false`, with a positive token count no greater than the query
context and a finite vector with unit L2 norm within `1e-5`. The result's
device must agree with the query role. As in the producer's native CPU path,
a missing device means CPU. When present, `input_sha256` must match the SHA-256
of the exact prefixed UTF-8 input. Health and encoding are separate calls to
the trusted bridge.

The query profile digest is SHA-256 of UTF-8 `JSON.stringify` in schema order,
without spaces or a final newline. The top-level order is `version`,
`provider`, `model`, `dimensions`, `revision`, `modelSha256`, `tokenizer`,
`pooling`, `normalization`, `query`. Inside `query` the order is `prefix`,
`prefixApplications`, `context`, `truncation`, `weightsSha256`, `runtime`.
Inside `runtime` it is `runtime`, `backend`, `device`, `binarySha256`,
`blasSha256`, `flashAttention`, `blasAttention`. Include keys with `null` values.
Use the JSON string escapes produced by `JSON.stringify`. A bridge that
supplies the optional `profile_sha256` must use this representation, including
the order of the nested keys. A disagreement returns
`query_encoder_profile_mismatch`.

HTTP 429 and 503, timeouts and transient I/O return
`query_encoder_unavailable` with `retryable: true`. Unknown and mismatched
profiles, malformed replies, invalid vectors and truncation are non-retryable.
All these refusals use the same `reasonCode` and `retryable` fields as
generation acquisition.

When the headless hybrid search reads a sealed generation, it applies this
check before encoding each query. A BitNet profile is checked against
`OLLAMA_BASE_URL` (`GET /health`, `POST /bitnet/embed`). A local Transformers
profile is checked against `TRANSFORMERS_MODEL_DIR`. A refusal keeps the
lexical results and reports `semanticStatus: "unavailable"` with the reason
code. A generation without `lockHash` keeps the configured query embedder.

## Local Transformers backend

`--backend transformers` replaces `--endpoint` with `--model-dir DIR`. The
producer encodes in process with the optional package
`@huggingface/transformers` and does not download files. Only sealed models
are accepted. The first one is `Xenova/multilingual-e5-small` at revision
`761b726dd34fb83930e26aab4e9ac3899aa1fa78`, `dtype` `q8`, 384 dimensions,
512 tokens, mean pooling, L2 normalization, query prefix `query: ` and no
document prefix. Place its files under `DIR/Xenova/multilingual-e5-small/`
(`config.json`, `tokenizer.json`, `tokenizer_config.json`,
`special_tokens_map.json` and `onnx/model_quantized.onnx`). Pass
`--model-sha256 f80102d3f2a1229f387d3c81909990d8945513e347b0eab049f7de3c6f98c193`.
The weights and `tokenizer.json` are hashed before loading. A different file
is refused. The generation records `provider_key: "transformers"`, both
digests, the `dtype`, the prefixes and the CPU runtime digest
`cpuRuntimeSha256`. That digest covers, by name and content, every file in the
directory of the `onnxruntime-node` binding: the binding, the ONNX Runtime
library and the DLLs shipped beside it on Windows. It leaves out the shared GPU
provider libraries (`libonnxruntime_providers_*`), which the CPU path never
loads and which the package's `postinstall` adds on Linux x64 unless the
install skips it. A generation sealed by an earlier build of this producer,
whose digest covered the binding alone or included those provider libraries,
is refused with `query_encoder_profile_mismatch`. Rebuild it with `--rebuild`.
An input over 512 tokens is skipped as `document_too_long` before inference.
A note over 512 tokens is skipped with its sections, unless
`--long-note-windows` is set (see below).

The sealed encoder always asks `pipeline()` for `device: "cpu"`. The CPU
runtime digest covers only the ONNX Runtime CPU library, and the model's
`config.json` is not hashed: a device named there is never honoured.

Transformers.js 4.3.1 raises `RangeError` while tokenizing a long input, which
would abort the whole generation. An input of more than 32 768 UTF-16 code units
(its JavaScript string length: the 512-token context times 64) is therefore
refused as `document_too_long` without calling the tokenizer. A shorter input is
counted by one direct call, as before. If that call raises `RangeError`, which
characters the normalizer expands can cause well under the limit (about 24 000
`㌚`, for example), the input is refused the same way; any other tokenizer error
stops the build. Nothing is truncated silently, and every refusal is listed in
`skipped`. The limit counts code units, not tokens: an input over it is refused
even if it would fit in 512 tokens. Without `--long-note-windows`, earlier
builds of this producer encoded such an input and sealed the same `lockHash`.
A generation they built, resumed without `--rebuild`, therefore keeps those
notes, and only `--rebuild` applies the limit to them. Earlier builds also
stopped with `RangeError` on a giant note (two million characters, for
example); the producer now refuses that note and publishes the others.

### Long notes: `--long-note-windows`

Off by default, and accepted only with `--backend transformers` and no
`--exclude-heading`. A note over 512 tokens is then cut into consecutive line
windows that each fit the context, with the breadcrumb counted. Windows start
at line 1, frontmatter included, so they cover what the input of a shorter note
covers, and keep the line numbers of the file.
They become the sections of the note (`#{w1}`, `#{w2}`, and so on) and the note
row is their mean, L2-normalized. A single line over the context, such as a
long paragraph written on one line, is split into consecutive windows of that
line alone: each cut falls at the last sentence end, else the last space, in
the second half of the room left, else between two characters (never inside a
surrogate pair; when it can be avoided, not before a combining mark, a
variation selector or a skin tone, nor next to a zero-width joiner). Each of
these windows names the line as its range
(`lines: [n, n]`) and carries the read hash of the whole line, which the reader
verifies; its input is one fragment, and the fragments rebuild the line
exactly. When the sentence cuts would need more than 16 windows, the line is
split again with each cut as late as the context allows, between two
characters as above. A line that one character alone cannot fit, that would
still need more than 16 windows (about 8,000 tokens: a very long transcript on
one line, an embedded image, a minified block), or with a fragment of blanks
only, is still reported in `skipped` with its range, and the whole note is
refused as `document_too_long`, with no section row. The split lines of one
note may add at most 64 windows: past them, the note is refused in the same
way, every line over the context reported, as before splitting existed, so a
note of many long lines cannot multiply its rows. `--min-block-chars` does not
apply to windows, which replace the blocks of the note: the last window of a
line can be short. A note without a line over the
context gets the same windows, keys and rows as before splitting existed, so
the `lockHash` did not change: an existing windowed generation is resumed, and
the next run without `--rebuild` encodes only the notes earlier refused for a
line (a service run starts only once a note changes). Those windows add rows:
a run that would take a generation the reader admits over its row limit is
refused before `CURRENT` moves (see [Publication and recovery](#publication-and-recovery)).
The option enters the
`lockHash` either way: a generation built without it is not resumed with it, nor
one built with it resumed without it, and `--rebuild` is required. Rebuilt
without the option, a generation refuses the windowed notes again, and they
count against the deletion limits. Without the option, a build differs from
earlier ones only by the refusals above: inputs over 32 768 code units, and
inputs whose tokenizing raises `RangeError`. The reader admits a windowed
generation without change.
Windows raise the coverage of a corpus of long notes, but the admission minimum
(90 % by default) still applies to the notes that remain refused.

For the headless hybrid search, set `TRANSFORMERS_MODEL_DIR` to the same
directory. The search worker loads the model on the first query and stops at
idle. It also reloads the model on the first query after each new generation:
a fresh worker reads the generation cold, then loads the model again. On a test
bench this delayed the return of semantic ranking by up to about 2.7 seconds
(20,000 rows); meanwhile the search returns lexical results, as during any
index load. The Smart Connections built-in model path is unchanged.
`smart_semantic_search` still reads only `SMART_ENV_DIR`.

`scripts/lab-semantic-transformers.mjs --model-dir DIR --work EMPTY_DIR
[--mutant-dir DIR]` runs a local laboratory scenario on a synthetic vault: a
separate process edits a note, the search reports it as stale until a
`oneshot` producer run, and a purely semantic query then ranks it first. It
also checks an expired generation, a same-dimension mutant model, no writes
during reads and an over-length query. It needs the model files and is not part
of CI.

## Standalone generation reader

Code calling `resolveExternalSemanticGeneration` can opt in by setting
`SMART_ENV_GENERATION_POINTER` to the absolute path to `CURRENT` and
`SMART_ENV_QUERY_FINGERPRINT` to the expected query profile fingerprint.
Set `OBSIDIAN_VAULT` to the absolute path of the producer's source vault.
The reader compares the canonical vault path and filesystem identity with the
binding in the manifest.

The manifest must record a valid build time, vault binding and coverage.
`SMART_ENV_GENERATION_MAX_AGE_SECONDS` sets the maximum build age in seconds
(positive integer, default `86400`). Future build times are rejected.
`SMART_ENV_GENERATION_MIN_COVERAGE_PERCENT` sets the minimum share of candidate
notes indexed (greater than 0 and at most 100, default `90`). Candidates include
notes skipped by encoding or size restrictions after the inventory exclusions.
The reader checks that the coverage counts match the vector counts.
`SMART_ENV_GENERATION_MAX_ROWS` caps the vector rows a reader admits (default
`60000`); see the [headless server profile](headless-server-profile.md) for its
bounds and the matching worker heap setting. An
unchanged service inventory can keep its existing generation until it ages out.
Run an explicit build to refresh its publication time.
Without the pointer setting, the resolver returns no generation and reads no
files. The reader opens the captured generation, checks the manifest, registry
and vector checksums, and returns validated vectors to its caller. The MCP
server continues using its existing search configuration and does not call
this reader.

The internal worker acquisition API, `withSnapshot`, keeps the selected
generation pinned through its callback and returns `{ result, checkedAt,
ageSeconds }`. The timestamp is UTC ISO 8601 and the age is computed at the
response, after the callback completes. By default the age is informational.
Callers that require freshness pass `{ requireFresh: true }` to apply the
configured age limit at response time. A future build time and insufficient
coverage still cause refusal. The existing resolver applies the age limit
when it observes the generation.

The acquisition requires the version 1 inventory hashes and stamps and checks
each stored note and section vector for unit L2 norm within `1e-5`.
`stats.imported` is written for bootstrap generations. Transient filesystem
errors and timeouts return `semantic_publication_unavailable` with
`retryable: true`. Integrity failures return `semantic_publication_invalid`
with `retryable: false`.
