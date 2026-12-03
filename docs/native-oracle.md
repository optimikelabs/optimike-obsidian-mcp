# Obsidian Desktop oracle

[Lire en français](native-oracle.fr.md)

The oracle records what a pinned Obsidian Desktop build returns for a synthetic vault. The lab is off by default. Capture, replay and fuzz commands require `OBSIDIAN_NATIVE_ORACLE_ENABLED=true`, scoped to the lab command.

CI checks the captures and comparison logic offline. Runtime replay and its digests are scheduled for tranche 21 of the headless port.

## Capture

Use Ubuntu 24.04 under WSL 2, x86-64, as an unprivileged user. Install Node.js 22, `bubblewrap`, `xvfb`, `x11-xkb-utils`, `curl`, `dpkg`, and the usual Obsidian Desktop shared libraries. The launcher uses findmnt from util-linux to record the filesystem. Run from a checkout visible in WSL.

```bash
mkdir -p ~/tmp
OBSIDIAN_NATIVE_ORACLE_ENABLED=true node scripts/native-oracle/capture.mjs --out ~/tmp/obsidian-oracle.json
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
OBSIDIAN_NATIVE_ORACLE_ENABLED=true node scripts/native-oracle/capture.mjs --xvfb-root "$display_root/root" --out ~/tmp/obsidian-oracle-portable.json
```

`--deb` accepts an existing copy of the same pinned package. The output must be a new file. The caller owns the portable Xvfb directory and requested output file.

Run `npm ci`, then add `--bases-view-selection` to capture stored view limits and file predicates.
This corpus calls the Desktop `base:query` handler on the original views and
keeps the ordered JSON rows and their cached frontmatter. After building the
server, run `node --test scripts/test-headless-bases-selection.mjs` to replay
the capture. Run `node scripts/mutate-headless-bases-selection.mjs --view-selection`
from an isolated checkout to test the same cases against the focused mutations.

The [saved-filter fixture](../scripts/native-oracle/fixtures/bases-filter-lexing-1.15.1.json)
records synthetic notes, expressions and outcomes observed offline using the
pinned formula parser, operators and frontmatter reader. It includes the
691 review observations and a separate set of separator variants.
`"invalid"` requires a refusal even when Desktop's invalid filter would
produce no rows. The runtime CI replay also accepts an explicit refusal
for a valid expression. Folder-only predicate captures check membership
independently of the service's locale and ordering constraints.

To capture pagination and inventory boundaries against the real Bridge route,
build the plugin with `npm ci --prefix plugins/obsidian-bases-bridge` and
`npm run build --prefix plugins/obsidian-bases-bridge`, then pass
`--bases-bridge-query plugins/obsidian-bases-bridge/build` to the capture command.
This mode installs the build into the isolated vault and calls the query handler
inside Desktop. The same replay test checks the resulting fixture.

### What the plugin reads

- File inventory via `Vault.getFiles()`. Each Markdown path records the SHA-256 of the content returned by `Vault.read()`. The capture also records the synthetic vault's filesystem.
- Frontmatter, tags, body links, embeds, property links and resolution counts via `MetadataCache` and `getAllTags`. The pinned build must report a clean cache with zero indexing or link work, and each note must have both link resolution maps. Capture fails when those data are missing.
- File paths returned by `BasesView.data.data` on `onDataUpdated`, through a custom view registered with [the public Bases view API](https://docs.obsidian.md/plugins/guides/bases-view). The corpus uses one named view per file. Capture substitutes the view type on disk to read that view through the native engine and leaves the filters and YAML byte-for-byte intact. The plugin saves the latest update after 250 ms without another callback. That update can contain zero rows. Registration or open failures, missing callbacks and views that keep updating are recorded as unavailable.

### Windows Desktop probes

The Linux capture has no host window. For a separate probe that launches
Obsidian.exe with a disposable profile, use
[`windowsWindowPlacement({ pid, profile })`](../scripts/native-oracle/windows-window.mjs)
with the PID and profile recorded at launch. Evaluate the returned expression
over CDP as soon as the page is available. Retry while the page is initializing
or the result is null. A successful result contains the bounds of a regular
window outside every display. Obsidian recenters off-screen positions saved in
the profile, so the window may appear briefly before CDP connects.

Set `OBSIDIAN_ORACLE_SHOW_WINDOW=1` to skip this step and watch a Windows probe.
In that case the helper returns null on the Node side. The private Xvfb capture
always uses its own display.

## Replay

The [generated campaign](native-oracle-fuzz.md) creates new cases from seeds and minimizes the differences it finds.

```bash
npm ci
npm run build
OBSIDIAN_NATIVE_ORACLE_ENABLED=true node scripts/native-oracle/replay.mjs --out ~/tmp/oracle-diff.json
```

Before replay, unset `OBSIDIAN_VAULT` in the launching shell. Replay refuses a declared vault and verifies that the collector points to the temporary vault containing the exact synthetic corpus before loading the runtime.

Run replay on Windows or Linux. Use a case-sensitive Linux filesystem for reference results. Windows folds path case in the corpus check, so a change in case alone can go undetected. The internal `--collect` mode expects the isolated state configured by the replay parent.

The runner stages the build and runs the real cache reader, local Bases query and, when built, filesystem link index and governed Bases row selector in a temporary package with a synthetic vault. It preserves path spelling, including NFC and NFD. Report JSON separates mismatches, refusals and unavailable surfaces. Bases comparisons restrict membership to Markdown because the local cache and governed selector operate on Markdown. The raw fixture preserves the complete Desktop membership. Replay compares the hash of the served text and the frontmatter for each shared Markdown path. Link comparison includes occurrences, property keys, body positions, resolution and backlink counts. It checks all positions for repeated references when occurrence counts agree. Replay uses America/Los_Angeles and compares single-key frontmatter, cached note JSON, and local Bases row properties where available. On builds with a section extractor, it also checks the extracted links and positions.

Use `--capture FILE` for a fresh observation from the same corpus, `--dist /path/to/checkout/dist` for another built checkout, and `--scratch DIRECTORY` to set the temporary parent. An optional trusted ES module passed via `--selector` exports `select({ basePath, view, yaml, markdownPaths })` and returns `{ status: "selected", paths }` or `{ status: "refused", reason, feature? }`. It receives the original table YAML and synthetic candidates. The runner automatically uses PR #256's `compileHeadlessBaseSelection(yaml, view)` when built into that checkout. The selector receives no Desktop results.

Run `node --test scripts/native-oracle/replay.test.mjs scripts/native-oracle/fuzz/fuzz.test.mjs` to check the synthetic captures, comparison logic and default refusal. The tests need neither a built runtime nor Desktop.

## Verified observations and remaining inference

The fixture [obsidian-1.15.1.json](../scripts/native-oracle/fixtures/obsidian-1.15.1.json), corpus `paths-links-v5`, records these **verified Desktop observations** for this sample.

| Fixture case | Desktop observation |
|---|---|
| `path-ne-nfc`, `path-ne-nfd`, `path-not-nfc`, `path-not-nfd` | The two canonically equivalent disk paths collapse to one NFC path in Desktop on WSL ext4. Its hash and `spelling: NFD` property identify the NFD file, whose heading is `# Decomposed`. The winner on other filesystems is unverified. The NFC literal excludes it under either negation. The NFD literal leaves it selected. |
| `standalone-eq-*`, `standalone-ne-*` | An NFD-only disk file appears as `Unicode/Solo/Café NFD.md`. Its content hash and `spelling: NFD-only` match the sole disk file. In the isolated folder, `==` matches the NFC literal only and `!=` selects the note only for the NFD literal. Observed on WSL ext4. |
| `unicode-folder`, `unicode-nbsp-path`, `unicode-space-path` | The folder view returns both accented rows. The file with a non-breaking space appears with an ordinary space and retains its content. Only the ordinary-space literal matches that file. Observed on WSL ext4. |
| `path-case`, `name-case`, `name-with-extension`, `folder-boundary` | Path and name equality are case-sensitive in these cases. `file.name` matches `Alpha` without the extension. `file.inFolder("Projets")` includes its descendants and excludes `Projets2`. |
| `ext-bare`, `ext-dot`, `ext-case` | `md` matches Markdown. `.md` and `MD` select zero rows. |
| `merge-root`, `merge-view`, `anchor-view` | Adding `file.inFolder("Projets")` at the root through `<<` leaves all Markdown rows. Setting the same root filter directly selects two. The view merge filter is also ignored. The direct alias supplies a filter and selects one row. |
| `distinct-spaces` | Desktop preserves U+2007 and U+3000 in the two paths selected by the folder filter. The main replay flags a selector that rewrites either path. |
| `Properties.md` | A whole scalar containing two wikilinks yields one joined reference. A value with surrounding prose yields none. Native property-link keys include array indices. The empty property link resolves to itself, and the embed property yields no link. The bare date remains a date string and the `position` property retains the value `center`. |
| `Comments.md` | MetadataCache includes the links in the paired inline comment, the closed block comment and the unclosed block comment. It also records the comment's tag. This measures metadata, with no observation of Reading View. |
| `ObjectProperties.md`, `InlineHtml.md` | Nested property links report the full key, including array indices. Desktop indexes wikilinks inside inline tags and skips the HTML block and comment in this fixture. |

The [path-spaces capture](../scripts/native-oracle/fixtures/path-spaces-1.15.1.json)
tests both the physical spelling and an ordinary-space literal for each note.
Obsidian Desktop 1.15.1 on WSL ext4 displays U+202F as an ordinary space and
matches only the ordinary-space literal. It preserves U+2007 and U+3000 and
matches only their physical spelling. Use `--path-spaces-probe` for capture and replay.

The replay records an ambiguous note read as an explicit `path_normalization_collision`
refusal. The harness projects selector results using the spellings observed in the
Desktop captures and compares the set with Desktop's row paths. This projection is
independent of the runtime being tested.

**Still inferred or outside this corpus:** general YAML link recognition and comment rendering beyond the captured cases, other Desktop versions and filesystems, and Operon scheduling normalization for datetimeStart/End. Operon is not a core Desktop API and the synthetic vault does not load it.

On the main baseline, the cache preserves both disk names and serves the composed file's text and properties for the NFC path. It serializes the bare date as a timestamp. The local Bases query follows its legacy Markdown scan contract. The headless link index and strict row selector are absent from that build.

The headless metadata fixes in [#258](https://github.com/optimikelabs/optimike-obsidian-mcp/pull/258) address the link and date differences. Replay can compare a build from that branch or a selector build against the same capture.

## Integration replay and rename probe

For a lab replay, `--profile main` and `--profile exp` select historical exception lists. The exp profile records ambiguous note reads and query and row-selection refusals for each Bases view. Unexpected or stale exceptions fail the replay. The experimental digests, including the path-spaces probe, remain historical references until replay is qualified in tranche 21.

Run the synthetic rename capture with the usual Linux launcher arguments and the additional flag `--rename-probe`. `fixtures/rename-links-1.15.1.json` records the metadata before rename and the source note before and after `FileManager.renameFile` with automatic link updates. Desktop updates the links in comments, inline HTML, a YAML list and a nested YAML object. It also reformats the frontmatter.

The `--rename-property-probe` capture in `fixtures/rename-property-links-1.15.1.json` adds separate notes for an alias, a numeric key, a Unicode escape, a protected creation property, a repeated wikilink value and YAML prose.
