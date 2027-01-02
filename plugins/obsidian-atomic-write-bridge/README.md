# Optimike Atomic Write Bridge

This bundled Obsidian Desktop plugin adds a deliberately narrow Local REST API
extension for governed note and JSON Canvas writes. It uses Obsidian `Vault.process` so the
SHA-256 precondition and replacement happen inside the same atomic
read-modify-write operation.

The authenticated status route can attest the open vault directory for a local
MCP backend configured with `MCP_VAULT_INSTRUCTIONS_SOURCE=verified-local`.
It holds one read-only connection per verified backend (up to eight per Bridge
mount). Closing the connection revokes that proof. See the [vault instructions
configuration](../../docs/vault-instructions.md#read-instruction-files-from-local-disk).

## Routes

- `GET /extensions/obsidian-atomic-write-bridge/status`
- `POST /extensions/obsidian-atomic-write-bridge/notes/read`
- `POST /extensions/obsidian-atomic-write-bridge/notes/links` (read-only semantic observation)
- `POST /extensions/obsidian-atomic-write-bridge/notes/links/resolve` (read-only: the note each of at most 200 link paths leads to)
- `POST /extensions/obsidian-atomic-write-bridge/notes/inspect` (read-only vault-aware check of candidate Markdown)
- `POST /extensions/obsidian-atomic-write-bridge/tasks/toggle-preview` (read-only: the lines a click on one checkbox gives, computed by the Tasks plugin when it is active)
- `POST /extensions/obsidian-atomic-write-bridge/notes/cas`
- `POST /extensions/obsidian-atomic-write-bridge/canvas/read`
- `POST /extensions/obsidian-atomic-write-bridge/canvas/cas`
- `POST /extensions/obsidian-atomic-write-bridge/effect-fence/resolve`

Every request body is strict and versioned with `contractVersion: 1`. The CAS
routes accept only an existing resource of the declared type, the sealed backend binding
fingerprint, its exact lowercase SHA-256, and the complete next content. Canvas
CAS also rejects malformed graphs or edges that reference missing nodes. A
backend or content mismatch returns HTTP `409` before `Vault.process` writes.

Note and Canvas writes have independent gates, both disabled by default. The
operator must explicitly enable the required capability in this bridge's
Obsidian settings. Read and status remain
available while the write gate is closed.

Effect fence: every write route accepts an optional `fence`
`{ contractVersion: 1, epoch, attemptId }` and admits it synchronously at the
effect point (inside the `Vault.process` callback, immediately before an
exclusive create, a native rename or the FDM preparation leaf). A revoked,
replayed or superseded token is refused with HTTP `403` `effect_fence_refused`
and no effect. `effect-fence/resolve` inspects or irreversibly revokes tokens;
`status.effectFence` exposes the epoch of this plugin load. The setting
**Require a fence token for every write** (off by default) also refuses
unfenced writes; it is required to close attempts dispatched by older MCP
clients. See [Administrative closure](../../docs/administrative-closure.md).

The bridge depends on the public extension API of **Local REST API**. It does
not depend on Operon or on Operon's Developer API grant UI.

Version 0.3.0 adds protection and settlement status contracts for these enabled
plugins:

- [Frontmatter Date Manager](https://github.com/SmetDenis/obsidian-frontmatter-date-manager);
- [Update Time](https://github.com/dsebastien/obsidian-update-time);
- [Update time on edit](https://github.com/beaussan/update-time-on-edit-obsidian).

Version 0.4.0 adds the separate Canvas read/CAS capability and write gate. It
does not make the legacy filesystem Canvas helper durable or governed; the MCP
must still compile a bounded graph intent and seal it before calling CAS.

Version 0.5.1 permanently supervises Local REST registration and is distributed
through the exact-SHA Optimike Bridge bundle. Late startup or
a Local REST reload remounts exactly one route generation without restarting
the MCP. The status `lifecycle` field reports registration only and never
changes the independent Note/Frontmatter or Canvas write gates.

Version 0.6.0 adds the read-only `notes/links` route. It observes links, embeds, frontmatter links, resolution, subpaths, unresolved aggregates and resolved backlinks through Obsidian Desktop public `MetadataCache` APIs. Responses are bounded and report cache freshness as unknown when the public API cannot prove it. The route never writes or claims graph preservation.

The protection contract reports each configured active creation, modification
and last-viewed property. Optimike MCP automatically adds those names to its
structural frontmatter protection; `MCP_PROTECTED_FRONTMATTER_KEYS` remains an
additive fail-closed list for custom fields. Creation must already exist before
planning because a plugin may otherwise insert it after the CAS. Last-viewed is
protected only: opening a note is a user event, so its timestamp is never
treated as part of write settlement.

The settlement contract reports only a supported modification property, the
Obsidian host UTC offset and a bounded observation delay derived from the
plugin's debounce/rate-limit settings. The MCP waits that delay and re-reads the
note after a successful CAS response as well as during uncertain
reconciliation. The Bridge never relaxes CAS and never decides that a changed
note is equivalent. Optimike MCP may accept this metadata only after an effect,
inside the durable attempt window, when the rest of the observed note is
byte-identical to the sealed result.

Configurations with additional managed effects are protection-only and make a
governed write fail closed rather than pretending one timestamp explains the
result. For Frontmatter Date Manager this includes an enabled update counter, a
post-update command or inversion repair. Numeric properties, forced timezones,
unsupported formats and delays beyond four minutes are also not
settlement-compatible. Folder/filter settings and minimum-update thresholds
can suppress an update but do not authorize any additional drift.
Only source-stable plain YAML property names are advertised: Unicode
letters/marks/numbers, `_`, `.`, `-`, and internal spaces, starting with a letter
or `_`. YAML boolean/null words, purely numeric starts, colon, comma, newline,
surrounding whitespace, quoting indicators such as `#`, and names longer than
128 JavaScript string code units are rejected. An active property with such a
name is reported as an unsupported plugin/role configuration (without echoing
the unsafe raw name), and Optimike MCP refuses the governed write before CAS;
it is never silently treated as if the plugin were inactive. The comma boundary also
preserves compatibility with the additive comma-delimited
`MCP_PROTECTED_FRONTMATTER_KEYS` policy.

## Install from source

```bash
npm ci
npm run check
```

Copy `build/main.js` and `build/manifest.json` to:

```text
<vault>/.obsidian/plugins/obsidian-atomic-write-bridge/
```

Enable Local REST API first, then enable Optimike Atomic Write Bridge.

## Write requests from the installer

`optimike-obsidian-mcp setup --writes on` leaves `write-request-<computer>.json` in this
plugin's folder, one name per computer and vault. The plugin then asks the person in a
window, even when the two switches are already on. **Allow** turns on `allowWrites` and
`allowNoteCreates`, never `allowNativeMoves`: when the person had already turned it on,
the window names it and says what the click makes possible.
**Keep read-only**, or closing the window, changes no setting. The
plugin then writes `"answer": "allowed"` or `"refused"` in the same file, after the
settings are saved, and the installer removes the file once it has read the answer. If the
answer cannot be saved, the person sees a notice and the installer can ask again. A
request that is damaged or older than 30 minutes is removed without a question; the
requests of other computers are left alone.

## Version 0.11.1 — creations whose folder is gone

The `inspect` routes for created notes, Bases and Canvases answer
`exists: false` when a parent folder is missing. They used to answer HTTP 500
or 404. A creation still needs its folder, and a linked or unsafe folder is
still refused.

## Version 0.11.0 — vault root proof

The status route can prove that the MCP server and Obsidian use the same vault
directory. The server needs this proof to read instruction files from local
disk (`MCP_VAULT_INSTRUCTIONS_SOURCE=verified-local`). With an older Bridge it
keeps reading them through Local REST API. Write routes are unchanged.

## Version 0.10.1 — UTF-8 note byte proof

The note read route (including completion reads) and date preparation preserve
a leading BOM and the original line endings when hashing a note. This matches
the byte representation checked by the existing Vault.process CAS.

## Version 0.10.0 — vault-aware check of candidate Markdown

`POST /extensions/obsidian-atomic-write-bridge/notes/inspect` takes
`{ contractVersion: 1, content, path?, baseline? }` (`path` a vault-relative
`.md`, `baseline` `current_file` by default or `none`) and never writes. It
parses the candidate inside Obsidian and reports:

- wikilinks, embeds and frontmatter links that `metadataCache.getFirstLinkpathDest`
  does not resolve, and headings or block ids that the target's
  `metadataCache.getFileCache` does not have (`resolveSubpath`; links into the
  note itself use the candidate's own headings and blocks);
- callout types not declared by `data-callout` attribute selectors in the loaded
  stylesheets (exact, `*=`, `^=`, `$=`, inside grouping rules) or by core
  Obsidian. The catalog is built once and rebuilt after `css-change`; a finding
  carries at most three suggestions by edit distance and the catalog is never
  returned;
- frontmatter values that do not fit the declared type (date, datetime, number,
  checkbox, list) from `app.metadataTypeManager`, else `.obsidian/types.json`.

With `baseline: current_file` and an existing note at `path`, only findings the
candidate adds compared with that note are returned. Findings name the link
text, callout type or property key and a line, never a property value. Work is
bounded: 2,000 references per document, 100 findings, 200,000 CSS rules per
catalog build. `status.noteInspect` advertises the route.

## Version 0.9.2 — file-stat provenance of date preparation

`POST /extensions/obsidian-atomic-write-bridge/notes/prepare-date` keeps its strict request (no new key). When the note was undated and Frontmatter Date Manager (FDM) dated it, the response `datePreparation` now also carries:

```json
"fileStat": {
  "contractVersion": 1,
  "ctimeMs": 1793836054000,
  "mtimeMs": 1793836054000,
  "ctimeUtcOffsetMinutes": 60,
  "mtimeUtcOffsetMinutes": 60,
  "observedAtMs": 1793836414000
}
```

These are primitive copies of `TFile.stat` observed just before the FDM command, after the hash recheck: the stat observed just before the command, not the value FDM itself read a few milliseconds later. Each offset is the local UTC offset of its own timestamp (`-new Date(ms).getTimezoneOffset()`), so a creation on the other side of a daylight-saving change keeps its own offset. `observedAtMs` is the Bridge clock at that capture. The Bridge also captures `ctime` after reading the source and once the dated content is stable; if the three values differ, or the stat is missing or not finite, the preparation is refused (`422 atomic_write_creation_property_missing`). An already dated note and a note outside date management return no `fileStat`.

`GET …/status` advertises the capability as `datePreparation: { contractVersion: 1, supported: true, fileStatProvenance: { contractVersion: 1 } }`. The MCP compares the added creation date exactly with `ctimeMs` and the added or changed modification date with `mtimeMs` or its observation window; it refuses to start a preparation when this capability is absent. See [governed text patch, date preparation](../../docs/governed-text-patch-p4.md).

The route also refuses, with the note untouched, in two cases an MCP can act on. `409 date_preparation_sync_arriving` (`retryable: true`, `details.retryAt` in UTC): FDM 1.7.0 reports through `isArriving` that Obsidian Sync just brought the note; the Bridge waited at most five seconds. `422 date_preparation_unchanged`: FDM ignored the command, the note kept its exact bytes and FDM has nothing pending. Earlier MCP versions treat both as before.

## Version 0.12.0 — up to 200 files may cite a moved note

`GET …/status` gives the limit as `nativeMove.maxNeighbors: 200`. A server that can follow that many sends `maxNeighbors` with the preflight; without it, the limit stays 16 and the answer keeps its earlier form. Such a server may also move a note among files of up to 2000 links, unresolved links or backlinks each (200 before, and still 200 for a Canvas); `move_reference_limit` then names the file in `blockingPath`. Beyond 16 citing files, or when a note holds more than 200 links, `notes` holds only `path` and `sha256`, and `expectedGraphDigest` is part of `preconditionDigest`. `attracted` then names the files that do not cite the moved note but another one of the same name, and `linked`, outside the digest, gives every other path that these notes cite or that cites them, so that the server can refuse a move that touches a closed folder. A preflight that meets files still being written waits for them up to ten seconds.

## Version 0.9.1 — native-move refusal reasons

A native move refused because the source or a note linking to it holds more than 200 links, unresolved links or backlinks now answers `move_reference_limit` instead of `metadata_snapshot_unavailable`; `move_neighborhood_limit` stays for more than 16 notes linking to the source. The bounds are unchanged. No setting or route changes.

## Giving a note back

Used by the MCP to [undo](../../docs/undo.md) a deletion. `note-create/preflight` and `/apply` accept `restore: true` (advertised as `noteCreate.restore`): the note comes back byte for byte under the name it had, so the rules on new names, readable properties and creation dates do not apply. The rest does: the `allowNoteCreates` setting, an existing parent folder, no other note at this path or under a name that differs only by case, exclusive create.

`notes/links/resolve` takes `{ contractVersion, path, links }` and returns `targets`, in the same order: the vault path that `metadataCache.getFirstLinkpathDest` gives for each link path written in `path`, or `null`. It is advertised as `noteLinks.resolve`.

## Version 0.9.0 — exclusive Base and Canvas creation

Two independent settings, false by default: `allowBaseCreates` and `allowCanvasCreates`. POST `/extensions/obsidian-atomic-write-bridge/base-create/preflight`, `/apply`, `/inspect` and the same three routes under `canvas-create` are used by the MCP families `bases_create_*` and `obsidian_canvas_create_*`. They reuse the exclusive create of notes (`O_CREAT | O_EXCL`, data fsync, existing parent only, never overwrite or suffix) with the `.base` or `.canvas` extension, a binding fingerprint per kind, the effect fence and no date policy. Before the effect the Bridge parses the content again: YAML mapping (Obsidian `parseYaml`) for a Base, JSON object with `nodes` and `edges` arrays for a Canvas. A missing parent answers `404 file_create_parent_missing`. The status reports `baseCreate` and `canvasCreate`. See [governed Base and Canvas creation](../../docs/governed-file-create.md).

## Version 0.8.0 — exclusive note creation

The independent `allowNoteCreates` setting is false by default. POST `/extensions/obsidian-atomic-write-bridge/note-create/preflight`, `/apply`, and `/inspect` are used by the MCP durable create family. Only apply can create an absent explicit Markdown file. Data is fsynced without overwrite or suffixing; indexing is eventual via the vault watcher. Partial/crashed writes are not automatically repaired or removed. Qualified automatic date fields reuse the existing strict settlement contract. Real Desktop/Pilot2 qualification is mandatory before deployment.
