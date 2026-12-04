# Operon filesystem read fixtures

The expected values come from the independent review oracle for Operon 4.6.0,
commit a04545858ae975123a4c015efb06827b3a6a1f47. The external
native-oracle.mjs bundle (SHA-256
9acddd0cbed783bf7e862383c38e34bd5bd0b6f0f313ed79b1dc8e7b14d33a2c)
exports scanNative and evaluateNative. It uses the native parser, scanner
and filter engine with an Obsidian stub. The fixtures contain synthetic inputs
and expected results. CI needs no copy of the GPLv3 oracle.

Regenerate operon-read-markdown.json from the repository root with Node 22 or later. Set TZ to Europe/Paris
before running the commands.

    npm run build
    node scripts/compare-operon-read-oracle.mjs /path/to/native-oracle.mjs --write-fixture

Omit the last argument to compare without writing the fixtures. The Markdown generator
replays 6,753 original cases and 22 focused cases from the third review.
Markdown comparisons
cover task presence, one-based line or file location, description, checkbox,
tags, and the managed fields present in the generated inputs. Machine-specific
file times are excluded. Entries marked refused exercise Markdown that the
reader flags as partial, including links with nested labels or destinations.

Saved filters are not served without Obsidian Desktop: the native engine cuts
saved-filter pages itself, and its order among tied tasks is unknown. The
filter captures (operon-read-filters.json, operon-read-relative-filters.json
and the filters in operon-scheduling-*.json) stay in the repository as data
for a future evaluator; no test evaluates them. The task projection of
operon-read-filters.json is still checked by test-operon-headless.mjs.

The earlier operon-read-filters.json records the first independent review.
The review harness generated task and filter results with the following
command, using its adjacent synthetic vault.mjs and fake-clock.mjs.

    TZ=Europe/Paris FAKE_NOW=2026-03-28T23:30:00Z node --import ./fake-clock.mjs run-oracle.mjs /path/to/native-oracle.mjs oracle.json

The fixture stores the synthetic files, workflow and priority settings,
filter definitions, projected task details and ordered matching IDs.
The fixture assertions use the same local date as the capture. Filters
depending on modification times of file tasks are checked on inline scope
because file times change when the fixture is recreated.

For a local comparison against a separately built main checkout, run:

    node scripts/compare-operon-disabled-baseline.mjs /path/to/main/dist/index.js

The comparison checks the disabled opt-in across 50 configurations. The CI
tranche test exercises disabled-mode behavior with its own synthetic fixtures.
