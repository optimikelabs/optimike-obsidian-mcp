# Scheduled native parity for the Sync test bench

[Version française](README.fr.md)

Run this judge next to the **synthetic** Sync bench on an unprivileged x86-64
Linux host. It recognizes the bench container and its data volume by name and
requires the acceptance fixtures. Never point it at a working vault. The default
native version and package checksum are pinned by the existing oracle.

From an installed copy of scripts/native-oracle on the Linux filesystem:

    node host-judge/run.mjs --enable-synthetic-bench --deb /path/to/obsidian_1.15.1_amd64.deb

The CLI exits without starting a cycle unless that flag is set. An operator
installs the schedule separately. The repository CI runs offline checks only.
The source container must be named optimike-banc-serveur-1 and mount the
optimike-banc_donnees test volume at /data with vault and state subpaths.
The image must include the production MCP v2 client and the built server under
/app or /usr/src/app. A mismatch against the tested image produces a verdict.

A packaged Xvfb can be supplied with --xvfb-root, under the current user's
~/tmp, as for the regular native oracle. Host dependencies are Node, GNU time,
bubblewrap, Docker Compose with volume subpaths, and either Xvfb installed with
its Linux runtime dependencies or a portable Xvfb root. No cloud or MCP
credentials are needed. The existing bench continues to run Sync.

The snapshot permits 5,000 visible entries by default, counting the root, files and
folders. Set `JUDGE_SNAPSHOT_MAX_ENTRIES` to a decimal integer from 1 through
50,000 to override it. The separate 8 MiB content limit remains fixed.
The snapshot checks the three `banc-acceptation` marker files before traversing
or reading the vault. The publisher checks them again through a read-only mount.
A refused snapshot exits with an error on the console before creating a work
directory or writing a verdict. A previously published verdict can then age out.

- The snapshot job mounts only the test volume's vault subpath, read-only.
  It sandwiches a bounded UTF-8 copy between inventories, checking file and
  directory identities and mutation times and retrying instability. This is
  an observed stable window, without blocking Sync or claiming a filesystem
  transaction. Hidden files and settings are excluded. An unsupported entry
  such as an attachment or symlink produces an error verdict.
- Obsidian runs against a private copy in the existing unprivileged bubblewrap
  and Xvfb isolation, with an empty profile and new network and PID namespaces.
  The native Bases observer substitutes its row-capture type for the first
  table view while preserving filters. It compares row membership. Settle,
  open, render and no-data failures get one retry in the same sandbox. A
  second failure preserves both reason codes without publishing UI text.
- Another copy is mounted read-only into a network-disabled container using the
  running server's image ID. The MCP SDK uses the operational and tasks
  catalogs over stdio, with a fresh cache and read-only mode. HTTP auth,
  warmed-cache behavior, Sync freshness, mtime/ctime and writes are outside
  this comparison.
- Each cycle samples vault reads and runs a fixed synthetic corpus. It uses
  typed JSON frontmatter, explicit aliases, heading links, embeds, a missing
  target, an ambiguous basename and backlinks. It varies the case of both the
  target and the heading. It runs a vault view and two
  synthetic Bases views natively, then compares the synthetic memberships
  against equivalent explicit property scans over MCP.
- Operon reads compare persisted workflow labels, open/done/cancelled checkbox
  states, due and start dates, Paris wall-clock start times near midnight, and
  recurrence fields. A second query selects a synthetic due date. The
  expectation comes from Obsidian's Markdown checkbox metadata and inline
  fields. Plugin workflow configuration, saved filters and recurrence
  generation are outside this comparison. The slash marker [/] is exercised
  as an exclusion. The deployed Operon reader recognizes [ ], [x], [X] and [-]
  and exposes no status mapping for slash. The judge flags unexpected admission.
- Empty matches do not count towards the coverage floor. When native observes
  a case, a missing response, malformed response or server error is a
  divergence. Only the exact named-view errors listed in verdict.mjs are
  accepted, with a reason, an adoption date, and a UTC expiry. The three
  allowances expire at the start of 2026-12-14 and then become divergences.
  A native refusal is reported
  once by call and makes the cycle incomplete. A vault-view mismatch carries
  no fixture from an unrelated synthetic case.

Schedule the process in the foreground every 30 minutes and prevent concurrent
ordinary invocations (for example, with a systemd timer and a flock in its
service). The publisher atomically moves a version-2 JSON verdict into
/data/state/juge/dernier.json with up to 672 dated verdicts in the same directory.
The exit statuses are 0 (pass, documented refusals allowed), 1 (execution
error), 2 (divergence), and 3 (incomplete or below the coverage floor). The
publisher carries the streak of consecutive incomplete verdicts atomically in
incompleteStreak, capped at two. A separately configured bench probe can use this streak to alarm on the second
incomplete verdict and alert immediately on divergence, execution error or stale
state.
Use --cycles for foreground qualification and --out-dir to preserve copies of
redacted verdicts. Deploy the oracle directory with git archive to preserve the
Git blob bytes on Windows-to-Linux installations.

The fault runner targets the original experimental bench image layout and
requires the original compiled service modules. To rerun the review faults,
the unchanged control and the numeric gt inversion,
provide the original fixture directories to the runner. The optional second
directory adds the ten faults from the second review. The row-order fault is
replayed and reported as outside the row-membership comparison. The default
is one foreground worker. A dedicated bench can run up to three with --jobs:

    node host-judge/fault-regression.mjs --enable-synthetic-bench --deb /path/to/obsidian.deb \
      --xvfb-root /home/operator/tmp/path/to/xvfb \
      --review-faults /path/to/review/fautes \
      --second-review-faults /path/to/second-review/fautes --out-dir /path/to/new-output

The runner checks the affected comparison and exit status for each fault. The
fault bindings target only named files in the disposable MCP container. Fault
runs do not publish into /data/state/juge. The runner checks the running
server's identity and all affected file hashes before and after the replay.
