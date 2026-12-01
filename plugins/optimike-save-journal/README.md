# Optimike Save Journal

[Français](README.fr.md) · [Mobile analysis](MOBILE.md)

This opt-in Obsidian Desktop prototype stores recoverable Markdown versions outside the vault. Each receipt names the exact bytes by SHA-256. The reader can list receipts, restore raw bytes and export a device for a judge or reconciler.

## Install on a test vault

1. Copy `manifest.json`, `main.js`, `capture.cjs`, `paths.cjs`, `store.cjs` and `worker.cjs` into `.obsidian/plugins/optimike-save-journal/` in the test vault. Enable **Optimike Save Journal** in Community plugins. There is no build or dependency install.
2. Check the status bar. **Active** means Desktop write interception is enabled. **Events only** means a fast overwrite can escape capture. **Capture gap** marks a failed or incomplete capture. Obsidian can still save when the journal fails. Reload after fixing storage or restart after changing the plugin files.

The Windows tests cover Obsidian Desktop 1.14.5 and 1.15.1. The installer must embed Node.js 22.13 or later with `node:sqlite`. The plugin starts a worker thread through Obsidian's Electron main process. System Node is optional for the plugin. Missing adapter hooks trigger a visible move to Vault events. If the embedded worker cannot start, the plugin shows a capture gap. The plugin does not change note files, Sync settings or the MCP runtime. Installation and enabling are handled by Obsidian.

## Capture and retention

- The tested adapter supplies the exact UTF-8 or binary payload. The hook passes it to the journal after the native write completes, before ordinary vault notification. Hashing and durable commits run off the UI thread in the embedded worker. Proven handoff from MarkdownView save through Vault modify to the adapter write yields `editor-save`. Other writes and fallback observations are `external`. A Markdown rename, move or trash operation is also attributed locally when the file-manager call matches the adapter operation and Vault event. Sync and filesystem changes that bypass the file manager remain external. Other local code that explicitly calls the file manager receives the same attribution, which identifies the local actor, not a verified human gesture.
- Vault events provide a fallback for create, modify, rename and delete. The observer begins a binary snapshot immediately. A direct writer can replace bytes before this snapshot or write multiple versions between notifications. If the bytes change during a read or a capture exceeds the queue limit, the plugin shows a gap. It cannot detect a version that generated no observable event and escaped the adapter. A crash before commit can also lose a pending capture.
- Adapter deletions and trash operations read each Markdown note before the filesystem effect, inside the same queue as local saves. This includes notes in nested folders. A delete receipt with `contentSource: "captured"` restores the bytes read there. A filesystem watcher can report a deletion after the bytes are gone. The journal then checks the SHA-256 of the last retained version at the path and labels the receipt `last-journaled`. This restores that version. It may differ from the last bytes on disk if another writer changed the file without a capture.
- Renames record `fromPath` and can carry the verified last version to the new path if it has already disappeared when the observer reads it. If a delete has no usable bytes, its marker has `sha256: null` and `size: null` and the status bar reports a gap. `contentSource` identifies the reason: `unavailable-not-observed` (no pre-deletion read or prior version), `unavailable-snapshot` (read failed, with no known prior version), `unavailable-unretained` (prior bytes no longer retained) or `unavailable-checksum` (prior bytes failed SHA-256 verification).
- The storage root is `%LOCALAPPDATA%/optimike-save-journal` on Windows, `~/Library/Application Support/optimike-save-journal` on macOS, or under `XDG_DATA_HOME` (default `~/.local/share`) on Linux. It rejects the active vault, identified sync roots (including OneDrive environment paths, Dropbox account roots and common home/cloud folders), linked paths, linked database sidecars and UNC paths. Arbitrary custom sync jobs are outside automatic discovery. Keep the data root on a local disk outside any sync configuration.
- `actorId` identifies the author of an `editor-save`. It defaults to a stable local ID distinct from `deviceId`. Set `actorId` in the local `settings.json` and reload the plugin to use an explicit value. Unattributed external and older records use `unknown`.
- The root contains `device.sqlite` with a stable device ID and sequence allocator. Allocations can have gaps after refusals or crashes. Each vault has a separate `<vaultId>/journal.sqlite` with entries and immutable blobs. This prototype hashes the local canonical vault path for `vaultId`. Pair client and server vaults explicitly in the judge. Moving a vault changes this identifier.
- The default is 30 days and 512 MiB per vault database. To tune it, create `settings.json` in the storage root with `{"retentionDays":30,"maxBytes":536870912}` and restart the plugin. Pruning runs on startup and hourly. Recent receipts keep their blobs and any still-present previous blob that they reference. Setting a smaller cap never evicts in-retention bytes. SQLite pages include metadata and indexes. Temporary rollback files and the small device database are additional. When full, the plugin refuses new receipts and reports a gap.
- If the worker exits or takes more than 15 seconds to start or acknowledge a capture, the plugin shows a notice and retries up to five times after increasing delays. Pending captures, including saves made during the outage, remain in memory and replay in order. A replay after a commit reuses the original receipt. If the queue fills, the retries run out, or the plugin shuts down during backoff, the notice counts unconfirmed captures it had to discard and names their paths. The status tooltip keeps the last gap and outage interval after recovery.
- SQLite commits the entry and blob in one rollback-journal transaction with `synchronous=EXTRA` and `fullfsync` enabled where available. Recovery lasts for the configured retention on a functioning local filesystem. The data is unencrypted and contains note versions. The plugin does not upload it. The capture queue holds up to 256 entries and 64 MiB of payload. Sending bytes to the worker still copies them synchronously through Electron. Saves of several MiB or more can briefly pause the interface.

The prototype captures evidence of saves and signals observed capture failures. The separate judge/reconciler compares acknowledged content with the current head to decide whether a disappearance occurred.

## Read and test

```sh
node reader.cjs list <journal-dir> [path] [since-UTC] [until-UTC]
node reader.cjs get <journal-dir> <sha256>
node reader.cjs export <journal-dir> <deviceId>
node --test test/journal.test.cjs
node test/desktop.mjs "<path-to-Obsidian.exe>" 1.14.5
node test/desktop.mjs "<path-to-Obsidian.exe>" 1.15.1 "<path-to-obsidian-1.15.1.asar>"
```

The standalone reader and test commands use system Node.js 22.13 or later.

`list` emits JSONL matching the client format, ordered by sequence. Time bounds are inclusive for `since` and exclusive for `until`. Use an empty argument to omit a path when filtering by time. `get` writes raw bytes to stdout, verifies their SHA-256 and exits nonzero when unavailable. Export emits JSONL records `{type:"entry",entry}` and `{type:"blob",sha256,base64}` from a consistent read-only snapshot. For programmatic use, require `reader.cjs` and call `openReader(directory)`, then `entries(filters)`, `restore(sha256)`, `exportDevice(deviceId)` and `close()`.

The Windows Desktop test starts a new profile, loopback debugging port and synthetic vault. It measures the time from the native write completion to durable receipt and compares five pairs of CDP typing and save measurements with the plugin enabled and disabled in the same session. CDP checks the isolated vault, profile, application data and actual app version before input. The test removes system Node from the app's PATH. It then replaces the note before the vault notification, while the journal is locked. The test verifies both the exact recovered editor bytes and the external replacement. It repeats with only vault events and observes the missing overwritten version. This is a controlled simulation of timing, independent of the Sync transport.
