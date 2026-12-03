# Generated native oracle campaigns

[Lire en français](native-oracle-fuzz.fr.md)

The [Desktop oracle](native-oracle.md) accepts a generated input spec with a 32-bit unsigned seed and optional deletions. The seed combines synthetic YAML properties, link syntax, path spellings, and Bases filters. A spec cannot introduce arbitrary files or open a pre-existing vault. Desktop runs through the pinned Obsidian package under Xvfb and bubblewrap. The launcher removes every working vault on exit.

Version 2 adds a CRLF note, a UTF-8 BOM note, an uppercase Markdown extension, an empty note, the sibling folders `Group` and `Groupie`, and an `or` view using supported filters. Saved specs without a version still materialize their original corpus.

## Long campaign on WSL ext4

Prepare the pinned package and Xvfb as described in [Capture](native-oracle.md#capture). Build the headless runtime you want to compare. Pass a separate built selector with --selector-dist or an adapter with --selector if the runtime does not include the governed selector. The runner uses `selectHeadlessBaseRows` when the build exposes it and falls back to the older predicate API.

```bash
seeds=()
for seed in $(seq 1000 1031); do seeds+=(--seed "$seed"); done
node scripts/native-oracle/fuzz/campaign.mjs \
  --dist /path/to/headless/dist \
  --deb ~/tmp/obsidian_1.15.1_amd64.deb \
  --out ~/tmp/oracle-campaign \
  "${seeds[@]}"
```

Append `--xvfb-root DIRECTORY` for portable Xvfb and `--selector-dist DIRECTORY` for a separate compiled selector. Output goes to a new directory. Each seed has its original capture, complete replay and named regression cases. A case contains `input.json`, `native.json` and `mismatch.json`. The raw report retains refusals, unavailable surfaces and the unfiltered legacy local Bases query. That query does not participate in selector parity or minimization.

Reduction recaptures Desktop and replays every candidate. It deletes files, YAML property groups, Markdown blocks and Base clauses while preserving the same surface, case and difference. Each result is minimal for single deletions in this grammar. The two readiness notes remain fixed for capture. A different combination of deletions may yield a smaller case. To reproduce a saved case without Desktop, pass its input and capture to `replay.mjs --input FILE --capture FILE --dist DIRECTORY`.

Use `--capture-only` to inspect the raw campaign before reduction. To reuse already captured full seeds, use `--seed-captures --seed-catalog DIRECTORY`. Reduction still captures fresh Desktop results for every distinct smaller input. Pass `--resume` with the same output directory to replay saved cases and continue reducing the rest. Replay drift blocks reuse.

## Mutation measurement and CI

```bash
node scripts/native-oracle/fuzz/mutate.mjs \
  --dist /path/to/headless/dist \
  --selector-dist /path/to/selector/dist \
  --seed 1729 --seed 2718 --out ~/tmp/oracle-mutations.json
```

The runner makes one targeted edit at a time to disposable copies of the compiled headless code. It compares the Desktop replay against the same unmodified builds. A mutant is killed if it adds or alters a difference, refusal or coverage result. A mutant that only removes a baseline difference is reported separately. Invalid edits, missing patch sites and runtime errors are reported outside the score. The score applies to the targeted edits and chosen seeds.

CI builds the branch and replays the committed native captures for seeds 1729 and 2718. It checks the complete baseline reports and the generator/capture identity. CI does not start Desktop. A change in exposed headless surfaces or legitimate parity improvements changes the baseline. Review the differences before updating it. The pinned report digests apply to a case-sensitive Linux vault. A default case-insensitive Windows volume folds the synthetic Group and group directories together, so its inventory report has a different digest.

## Upstream version tracking

The daily workflow compares the official GitHub releases of Obsidian and
Operon to the reviewed versions in `src/services/nativeOracleVersions.json`.
A mismatch triggers the corpus on a dedicated Actions runner labeled
`oracle-wsl-ext4`. It must run as an unprivileged x86-64 user in WSL2 on ext4,
with Xvfb, xkbcomp, bubblewrap and dpkg-deb. Give it a dedicated checkout and
keep real vaults off the runner. Obsidian and the plugins run without network
access in the synthetic oracle. Scheduled workflows become active when they
reach the default branch. An operator with a provisioned runner can also
dispatch the workflow or run the same script directly from WSL.

The comparison pairs candidate captures with prior captures of the same
corpus and filesystem. It covers Bases rows, path identity, links, renames,
the metadata seeds and Operon scheduling in UTC and Europe/Paris, including
the review and generated seeds. It reports changed fields, including an
unavailable native editor surface, and uploads public synthetic JSON only.
Freshly generated Operon IDs and incidental filter insertion order are
normalized. The report never admits a new version automatically. Promotion
requires reviewing the new captures and updating the checked-in reference.
The Bases Bridge version is observed from the loaded plugin, and the Bases
results come from the native engine.

Reproduce the historical comparison on WSL with:

    node scripts/native-oracle/version-tracker.mjs --bases-only \
      --before-app 1.8.10 --app-version 1.15.1 --out /tmp/oracle-historical

The pair records a known change documented in the
[Obsidian 1.9.0 release notes](https://obsidian.md/changelog/2025-05-21-desktop-v1.9.0/).
On 1.8.10 the oracle sees no Bases view API. On 1.15.1 it observes all 22
views in the same corpus. The offline test checks those two real captures.
