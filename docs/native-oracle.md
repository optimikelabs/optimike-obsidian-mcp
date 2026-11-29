# Obsidian Desktop oracle

[Lire en français](native-oracle.fr.md)

The oracle records what a pinned Obsidian Desktop build returns for a synthetic vault. It compares those observations with the compiled headless runtime. CI replays the committed capture without installing Desktop.

## Capture

Use Ubuntu 24.04 under WSL 2, x86-64, as an unprivileged user. Install Node.js 22, `bubblewrap`, `xvfb`, `x11-xkb-utils`, `curl`, `dpkg`, and the usual Obsidian Desktop shared libraries. Run from a checkout visible in WSL.

```bash
mkdir -p ~/tmp
node scripts/native-oracle/capture.mjs --out ~/tmp/obsidian-oracle.json
```

The launcher downloads the [official Obsidian 1.15.1 Debian package](https://github.com/obsidianmd/obsidian-releases/releases/tag/v1.15.1), checks its pinned SHA-256, and extracts it under `~/tmp`. It uses a private Xvfb display and an isolated browser profile. Bubblewrap supplies private process, IPC and network namespaces. The launcher mounts the system libraries, the read-only harness and the temporary run directory. It gives Desktop no access to existing vaults or user settings. Its only plugin is the bundled synthetic capture plugin. CDP uses child pipes for plugin bootstrap. No TCP debugging listener or Local REST server is started. Processes and the per-run directory are removed on exit.

For a rootless Xvfb setup on Ubuntu 24.04, extract the Ubuntu packages in a new directory under `~/tmp`. Pass that root to the capture command.

```bash
display_root=$(mktemp -d ~/tmp/oracle-display.XXXXXXXX)
(
  cd "$display_root" || exit 1
  apt-get download xvfb xserver-common x11-xkb-utils libxfont2 libfontenc1
  for package in ./*.deb; do dpkg-deb -x "$package" root; done
)
node scripts/native-oracle/capture.mjs --xvfb-root "$display_root/root" --out ~/tmp/obsidian-oracle-portable.json
```

`--deb` accepts an existing copy of the same pinned package. The output must be a new file. The caller owns the portable Xvfb directory and requested output file.

### What the plugin reads

- File inventory via `Vault.getFiles()`.
- Frontmatter, tags, body links, embeds, property links and resolution counts via `MetadataCache` and `getAllTags`.
- File paths returned by `BasesView.data.data` on `onDataUpdated`, through a custom view registered with [the public Bases view API](https://docs.obsidian.md/plugins/guides/bases-view). The corpus uses one named view per file. Capture substitutes the view type on disk to read that view through the native engine and leaves the filters and YAML byte-for-byte intact. A view that fails registration, cannot open or emits no rows callback is recorded as unavailable. A callback with zero rows is an observation.

## Replay

```bash
npm ci
npm run build
node scripts/native-oracle/replay.mjs --out ~/tmp/oracle-diff.json
```

The runner stages the build and runs the real cache reader, local Bases query and, when built, filesystem link index and governed Bases row selector in a temporary package with a synthetic vault. It preserves path spelling, including NFC and NFD. Report JSON separates mismatches, refusals and unavailable surfaces. Bases comparisons restrict membership to Markdown because the local cache and governed selector operate on Markdown. The raw fixture preserves the complete Desktop membership. Link comparison includes occurrences, property keys, common body positions, resolution and backlink counts.

Use `--capture FILE` for a fresh observation from the same corpus, `--dist /path/to/checkout/dist` for another built checkout, and `--scratch DIRECTORY` to set the temporary parent. An optional trusted ES module passed via `--selector` exports `select({ basePath, view, yaml, markdownPaths })` and returns `{ status: "selected", paths }` or `{ status: "refused", reason, feature? }`. It receives the original table YAML and synthetic candidates. The runner automatically uses PR #256's `compileHeadlessBaseSelection(yaml, view)` when built into that checkout. The selector receives no Desktop results.

CI runs the replay with `--allow-exceptions scripts/native-oracle/fixtures/allowed-exceptions.json`. It fails on mismatches, refusals, or unavailable surfaces outside the [exception list](../scripts/native-oracle/fixtures/allowed-exceptions.json), and on stale exceptions. Refresh the capture when the corpus or Desktop version changes.

## Verified observations and remaining inference

The fixture [obsidian-1.15.1.json](../scripts/native-oracle/fixtures/obsidian-1.15.1.json), corpus `paths-links-v1`, records these **verified Desktop observations** for this sample.

| Fixture case | Desktop observation |
|---|---|
| `path-ne-nfc`, `path-ne-nfd`, `path-not-nfc`, `path-not-nfd` | The two canonically equivalent disk paths collapse to one NFC path in Desktop. The NFC literal excludes it under either negation. The NFD literal leaves it selected. |
| `path-case`, `name-case`, `name-with-extension`, `folder-boundary` | Path and name equality are case-sensitive in these cases. `file.name` matches `Alpha` without the extension. `file.inFolder("Projets")` includes its descendants and excludes `Projets2`. |
| `ext-bare`, `ext-dot`, `ext-case` | `md` matches Markdown. `.md` and `MD` select zero rows. |
| `merge-root`, `merge-view`, `anchor-view` | The `<<` filters do not affect membership in these root and view examples. The direct alias supplies a filter and selects one row. |
| `Properties.md` | A whole scalar containing two wikilinks yields one joined reference. A value with surrounding prose yields none. Native property-link keys include array indices. The empty property link resolves to itself, and the embed property yields no link. The bare date remains a date string. |
| `Comments.md` | MetadataCache includes the links in the paired inline comment, the closed block comment and the unclosed block comment. It also records the comment's tag. This measures metadata, with no observation of Reading View. |

**Still inferred or outside this corpus:** general YAML link recognition and comment rendering beyond the captured cases, other Desktop versions and filesystems, and Operon scheduling normalization for datetimeStart/End. Operon is not a core Desktop API and the synthetic vault does not load it.

On the main baseline, the cache preserves both disk names and serializes the bare date as a timestamp. The local Bases query follows its legacy Markdown scan contract. The headless link index and strict row selector are absent from that build. Replay a branch containing them to compare their actual behavior.

Headless replay checks comment links, indexed list keys, and the exclusion of links surrounded by prose. It compares positions, resolutions, and backlinks and also replays extraction in sections. It verifies the `Properties.md` date in note JSON, single-key property reads, and local Bases rows in the `America/Los_Angeles` time zone. The current exceptions cover NFC/NFD path identity, local Bases queries that skip persisted filters, and the governed selector absent from this build.

On the #256 selector replay, five Markdown selections match. The bare-extension case includes the extra NFD disk path. The selector refuses both negation operators with the NFC/NFD collision present, both `file.name` cases, and all three anchor or merge cases. These refusals are reported separately from different row sets.
