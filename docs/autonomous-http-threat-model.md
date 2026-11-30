# Autonomous HTTP threat model

The headless host can keep serving HTTP when the operator's workstation is off. A client can send hundreds of valid sealed operations or follow instructions embedded in vault content. CAS still protects a sealed version. It does not limit the number of valid operations or establish who should perform them.

## Boundaries

Treat HTTP callers, tool arguments, vault notes and clipping text as untrusted. Trust the host administrator, the configured authentication issuer, the files outside the vault, and the private runtime and snapshot directories. Run one write-capable server against the vault and keep any local writer and Sync account under operator control. The guard serializes admitted mutations inside that server. Sync and other processes do not take its lock.

The existing JWT or OAuth verifier authenticates each request. The additional allowlist pins the SHA-256 digest of each enrolled bearer and matches its verified client ID. The raw bearer is neither stored in the policy nor returned or logged by the guard. Give each client its own token and use TLS at the existing HTTP trust boundary. Rotate or revoke enrollment by editing the private file and restarting; the stable client ID keeps its rolling quota after rotation. Write grants default to empty. Read access is limited to explicit folders and exact Markdown paths. The autonomous tool surface omits global search, exports, transfers, direct mutation tools and other tools that cannot be scoped to a single admitted note.

Clients with a write grant can create Markdown notes, patch note bodies, or move a single note into the governed vault trash. The matching family must be configured and the tool`s resolved target must match its admitted path. The trash adapter uses Obsidian’s local vault trash setting. Plans that require backlink acknowledgement are left to the operator. Direct and final deletion are unavailable. Idempotency keys are namespaced by client and plan references are owned by their issuing client. MCP status calls for a pending trash may finish the sealed move, so they consume the same budget. Read and write grants do not constitute content-based DLP. A client that can legitimately read a value can still copy it into an authorized note or send it using a separate system. Keep sensitive folders out of that client's grants.

Plan admissions and apply attempts conservatively consume the rolling one-hour client budget before any effect, including failed attempts. This also bounds plans that can prepare dates and durable planning overhead. Creation attempts have an additional rolling one-hour host-wide limit. Reservations and the breaker survive a restart in a private ledger bound to the canonical vault path. The existing governed tools still enforce policy, seal, idempotency, CAS and postflight. The local state lock prevents two server processes from spending the same ledger. It does not coordinate instances with separate state directories.

The server checks free space on the vault and state volumes and checks the vault-bound Sync heartbeat. A bad observation or an admitted-operation conflict/error rate over the ceiling latches read-only mode with a reason. Requests denied by the authorization or quota boundary do not contribute to the global error rate. Only an operator can resume the server. An explicit resume keeps existing rolling charges and requires a fresh snapshot before the next admission.

Before the first write admission in each UTC hour, the server records a byte snapshot in private state outside the vault. Immutable content-addressed objects are published by hardlink within the snapshot store, never linked to mutable vault files. The manifest preserves files and empty directories and shares unchanged objects across windows. The snapshot rejects symbolic links, junctions, multiply linked files, changing files and unsupported entries. Its bounded walk allows up to 100,000 entries and 64 MiB per file. This is a checked file snapshot, not a distributed transaction with Sync. An external process can still race admission or exhaust storage after a good check. Metadata such as permissions and OS timestamps is outside the byte-restoration contract. The snapshot exposes the same sensitivity as the vault and needs private storage and operator-managed retention.

## Configuration and operation

Set the following on a dedicated authenticated HTTP backend.

- Set the runtime to HTTP and `headless-filesystem` with an explicit vault, a private cache and journals outside the vault, and a valid Sync heartbeat file.
- Select a writable MCP mode as appropriate. The governed trash adapter requires `full` and Obsidian’s local vault trash setting. The autonomous allowlist continues to limit operations in `full`.
- Set `MCP_AUTONOMOUS_HTTP_CONFIG` to an absolute JSON file outside the vault. Create its private state directory before startup and protect it with OS permissions. Keep it separate from the vault and use the same directory on restarts.
- Use `GET /autonomy/status` with an enrolled bearer. This returns the latch reason and the latest snapshot ID.

Example policy (replace the sample digest and paths before use).

~~~json
{
  "stateDirectory": "/srv/private/optimike-autonomy",
  "minimumFreeBytes": 1073741824,
  "maximumSyncAgeSeconds": 180,
  "notesPerHour": 12,
  "creationsPerHour": 4,
  "errorPercent": 25,
  "minimumSamples": 8,
  "clients": [{
    "id": "agent-a",
    "tokenSha256": "0000000000000000000000000000000000000000000000000000000000000000",
    "readFolders": ["Dispatch"],
    "writeFolders": ["Dispatch"],
    "operations": ["create", "text", "trash"]
  }]
}
~~~

An enrolled reader supplies `readFolders` and omits `writeFolders` and `operations`. Path grants are exact, vault-relative folder names and may include subfolders. A write folder must also be covered by the client’s read grant because sealed operations inspect their targets. Generate and enroll bearer digests with local credential tooling. Keep credentials outside the vault.

Stop the server before operator actions. Using its vault and policy configuration, run `npm run autonomous:http -- status`, `npm run autonomous:http -- resume`, or `npm run autonomous:http -- restore <snapshot-id> <new-absolute-directory>`. If an interrupted process left a lock, verify that its recorded PID no longer owns the state before retiring that exact lock. Restore verifies each file digest and writes only into a new directory outside the vault and state store. Inspect the recovered copy offline before replacing a working vault. Do not reuse unreconciled write receipts after promotion. Keep Sync and the server stopped throughout promotion.

## Synthetic evidence

Run `npm run build` and `npm run test:autonomous-http`. The HTTP test simulates 100 changes, a bulk deletion request, a protected witness transfer and an instruction embedded in a clipping. It separately checks authorized trash, client isolation, the host-wide creation limit, disk and heartbeat latches, an error-rate latch, explicit resume and byte-verified restoration within 60 seconds on the synthetic fixture. The test does not qualify restore time on a full production vault.
