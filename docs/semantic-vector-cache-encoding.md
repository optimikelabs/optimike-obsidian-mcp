# Semantic vector cache encoding

The derived SQLite `semantic_vectors.vec_json` TEXT column stores a JSON envelope with `encoding: float64le-base64-v1`, vector `length` and canonical base64 `data`. Data contains little-endian IEEE 754 Float64 values. There is no Float32 quantization, no change to Smart Connections files, the public number-array vector contract, or search ranking. Native typed-array conversion avoids formatting millions of decimal numbers. A big-endian host uses explicit little-endian Buffer access instead.

Reads accept historical JSON number arrays. Encoded rows require the known marker, an integer length equal to the database dimension, the exact byte length, and canonical base64. Unknown or corrupt envelopes throw; they do not manufacture a successful readiness observation. Existing readiness remains read-only, source-validated, generation-fenced and limited to a successful observation for at most 60 seconds.

The Smart Env V3 reader accepts a vector only when its `read_hash` equals the source's `last_read.hash`, falling back to `last_import.hash` for import-only records. Re-embedding can refresh `last_read` without re-importing the source; missing or stale hashes are rejected. `node scripts/test-smart-env-v3.mjs` covers these cases.

The source-signature domain is `smart-env-v3:last-read-v1:float64le-base64-v1`. This is a compatibility fence, not a cache freshness extension. Old releases compute the old domain, see a mismatch and rebuild their numeric-array rows from authoritative sources on the next actual query. Reapplying the new release similarly rebuilds its derived encoding once. Reverting the release pointer does not restore or delete journals, source files or cache databases. Do not remove this domain change while deploying the new encoding.

Qualification: `node scripts/test-semantic-vector-encoding.mjs`; existing semantic readiness, Smart Env V3 and capability-manifest suites. The local campaign also exercises old -> new -> old -> new on one isolated database. Exact values including negative zero and subnormals survive, malformed envelopes fail, and observational readiness does not modify the manifest. Live deployment still requires an actual semantic query; catalog presence alone is not certification.

Controlled local benchmark, 8 October 2026: one frozen source corpus, 7,578 vectors, three interleaved pairs of identical snapshots. Median persistence falls from 5,452.54 ms to 2,502.40 ms; vector payload falls from 102,016,265 to 52,174,530 bytes. All vector and metadata hashes match. These are local measurements, not an SLA. Event-loop stalls remain possible during synchronous SQLite persistence, so this does not certify that all simultaneous diagnostic timeouts disappear. No RAM reduction is claimed.

An independent probe and an actual query also share a source read when both are already in flight in the same refresh generation. This keeps only the active read promise; there is no new TTL, prewarm, background write or publication from a probe. Each role retains its generation and publication checks. `node scripts/test-semantic-source-coalescing.mjs` exercises both start orders, one source read, generation isolation, independent probe behavior and shared failure cleanup. An isolated cold overlap pair with the same 7,578 exact vectors took 11.00 / 8.19 seconds before and 4.87 / 4.78 seconds after for query-first / probe-first completion. One pair per order is evidence for eliminating duplicate work, not a latency guarantee; diagnostics may still time out before a cold source read finishes.

The [Capability Doctor](capability-doctor.md) reports a slow probe as `degraded`
with `probe_slow` and `retry_capability_probe`. The deadline leaves availability
and authorization unconfirmed. Actual connection failures and explicit absence
retain their failure reasons.
