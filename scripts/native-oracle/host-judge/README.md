# Scheduled native parity for the Sync test bench

Run this judge next to the **synthetic** Sync bench on an unprivileged x86-64
Linux host. It recognizes the bench container and its data volume by name and
requires the acceptance fixtures. Never point it at a working vault. The default
native version and package checksum are pinned by the existing oracle.

From an installed copy of scripts/native-oracle on the Linux filesystem:

    node host-judge/run.mjs --deb /path/to/obsidian_1.15.1_amd64.deb

A packaged Xvfb can be supplied with --xvfb-root, under the current user's
~/tmp, as for the regular native oracle. Host dependencies are Node, GNU time,
bubblewrap, Docker Compose with volume subpaths, and either Xvfb installed with
its Linux runtime dependencies or a portable Xvfb root. No cloud or MCP
credentials are needed. The existing bench continues to run Sync.

- The snapshot job mounts only the test volume's vault subpath, read-only.
  It sandwiches a bounded UTF-8 copy between inventories, checking file and
  directory identities and mutation times and retrying instability. This is
  an observed stable window, without blocking Sync or claiming a filesystem
  transaction. Hidden files and settings are excluded. An unsupported entry
  such as an attachment or symlink produces an error verdict.
- Obsidian runs against a private copy in the existing unprivileged bubblewrap
  and Xvfb isolation, with an empty profile and new network and PID namespaces.
  The native Bases observer substitutes its row-capture type for the first
  table view while preserving filters. It compares row membership.
- Another copy is mounted read-only into a network-disabled container using the
  running server's image ID. The MCP SDK uses the operational and tasks
  catalogs over stdio, with a fresh cache and read-only mode. HTTP auth,
  warmed-cache behavior, Sync freshness, mtime/ctime and writes are outside
  this comparison.
- Each cycle uses JSON note reads, resolved and unresolved links and backlinks,
  a named test-vault Base, a named synthetic Base, a numeric property scan
  against the same synthetic native Base, and open inline Operon IDs. The
  Operon expectation comes from native Markdown checkbox metadata and the
  persisted ID. It does not execute the Operon plugin or test saved filters.
- Verdicts use match, divergence, refusal, and error. The published status is
  pass, divergence, incomplete, or error. Findings use synthetic examples
  rather than snapshot paths or values. A finding is marked reproduced only
  when the same cycle exercised the synthetic case. Treat unverified examples
  as starting points for reduction.

Schedule the process in the foreground every 30 minutes and prevent concurrent
invocations (for example, one systemd timer and a flock in its service). The
publisher atomically moves a JSON verdict into /data/state/juge/dernier.json
with up to 672 dated verdicts in the same directory. Alert on divergence and
monitor stale, incomplete and error states. A numeric error exit also catches
startup, Docker and publishing failures. Use --cycles for a foreground
qualification and --out-dir to preserve copies of its redacted verdicts.

For a fault test, copy the deployed image's compiled baseQueryFilter.js into a
temporary directory, invert only the gt branch, and pass that file to
--fault-file along with --out-dir. This bind applies only to the isolated MCP
replay container. Fault runs never publish into /data/state/juge. Check that
property-scan changes from match to divergence and that the synthetic case
lists both the expected and actual rows. Run again without the fault file.
