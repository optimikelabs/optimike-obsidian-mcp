#!/usr/bin/env bash
# Confinement laboratory for note creation without Obsidian (linux-mount).
# Builds the real server from this checkout, starts it as a non-root user in a
# container where the synthetic vault is read-only and two agent directories
# are first-level mount points, and drives it over MCP while another container
# (root, another mount namespace) stands for the host. Synthetic data only.
#
#   bash scripts/headless-create-confinement/run.sh [results directory]
#
# Environment: DOCKER (default docker), KEEP=1 keeps the volumes,
# KEEP_IMAGE=1 keeps the image. Non-zero exit status if a class differs from
# expected.json or the vault changed outside the agent directories.
set -euo pipefail
DOCKER=${DOCKER:-docker}
HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(cd "$HERE/../.." && pwd)
OUT=${1:-${RESULTS:-$(mktemp -d)}}
P=${PREFIX:-r2conf}
IMAGE=$P-lab:local
LAB=/app/scripts/headless-create-confinement/lab.mjs
mkdir -p "$OUT"

cleanup() {
  $DOCKER rm -f "$P-host" "$P-client" "$P-mirror" >/dev/null 2>&1 || true
  if [ "${KEEP:-}" != 1 ]; then $DOCKER volume rm -f "$P-vault" "$P-work" "$P-state" "$P-ctl" >/dev/null 2>&1 || true; fi
  if [ "${KEEP_IMAGE:-}" != 1 ]; then $DOCKER image rm -f "$IMAGE" >/dev/null 2>&1 || true; fi
}
trap cleanup EXIT

CONTEXT=$REPO
if command -v cygpath >/dev/null 2>&1; then CONTEXT=$(cygpath -w "$REPO"); fi  # Git Bash on Windows
$DOCKER build -q -t "$IMAGE" -f "$CONTEXT/scripts/headless-create-confinement/Dockerfile" "$CONTEXT" >/dev/null
for v in vault work state ctl; do $DOCKER volume rm -f "$P-$v" >/dev/null 2>&1 || true; $DOCKER volume create "$P-$v" >/dev/null; done

VOLS_ROOT=(--mount "type=volume,src=$P-vault,dst=/vault" --mount "type=volume,src=$P-work,dst=/work"
  --mount "type=volume,src=$P-state,dst=/state" --mount "type=volume,src=$P-ctl,dst=/ctl")
$DOCKER run --rm --user 0 "${VOLS_ROOT[@]}" "$IMAGE" node "$LAB" --role=setup
$DOCKER run --rm --user 0 --mount "type=volume,src=$P-vault,dst=/vault,readonly" "$IMAGE" node "$LAB" --role=inventory --root=/vault > "$OUT/vault-before.txt"

# The host: root, its own mount namespace, the vault writable, no agent mounts.
$DOCKER run -d --name "$P-host" --user 0 --mount "type=volume,src=$P-vault,dst=/vault" --mount "type=volume,src=$P-work,dst=/work" \
  --mount "type=volume,src=$P-ctl,dst=/ctl" "$IMAGE" node "$LAB" --role=host >/dev/null

# The server's container: non-root, read-only root, no capabilities.
client() {
  local name=$1; shift
  $DOCKER run --name "$name" --user 1000:1000 --read-only --tmpfs /tmp --tmpfs /app/logs:uid=1000,gid=1000 --tmpfs /home/node:uid=1000,gid=1000 --cap-drop ALL --security-opt no-new-privileges \
    --mount "type=volume,src=$P-vault,dst=/vault,readonly" \
    --mount "type=volume,src=$P-work,dst=/work" \
    --mount "type=volume,src=$P-work,dst=/vault/Agents,volume-subpath=agents" \
    --mount "type=volume,src=$P-work,dst=/vault/Boite,volume-subpath=boite" \
    --mount "type=volume,src=$P-state,dst=/state" --mount "type=volume,src=$P-ctl,dst=/ctl" \
    "$@"
}
status=0
client "$P-client" "$IMAGE" node "$LAB" --role=client > "$OUT/client.log" 2>&1 || status=$?
# Operator error: the agent source bound a second time inside the vault.
client "$P-mirror" --mount "type=volume,src=$P-work,dst=/vault/Outside/Mirror,volume-subpath=agents" "$IMAGE" node "$LAB" --role=client --scenario=mirror > "$OUT/mirror.log" 2>&1 || status=$?

$DOCKER run --rm --user 0 --mount "type=volume,src=$P-ctl,dst=/ctl" "$IMAGE" sh -c 'touch /ctl/host.stop'
$DOCKER wait "$P-host" >/dev/null || true
$DOCKER run --rm --user 0 --mount "type=volume,src=$P-vault,dst=/vault,readonly" "$IMAGE" node "$LAB" --role=inventory --root=/vault > "$OUT/vault-after.txt"
$DOCKER run --rm --user 0 --mount "type=volume,src=$P-work,dst=/work,readonly" "$IMAGE" node "$LAB" --role=inventory --root=/work > "$OUT/work-after.txt"
for f in results.json results-mirror.json; do
  $DOCKER run --rm --mount "type=volume,src=$P-ctl,dst=/ctl,readonly" "$IMAGE" sh -c "cat /ctl/$f 2>/dev/null" > "$OUT/$f" || true
done

if diff -u "$OUT/vault-before.txt" "$OUT/vault-after.txt" > "$OUT/vault-diff.txt"; then echo "vault outside the agent directories: unchanged"
else echo "vault outside the agent directories: CHANGED (see vault-diff.txt)"; status=1; fi
# Each case's class is compared with expected.json (a prefix of the class):
# a regression and a fix both fail the run until expected.json is updated.
# Cases absent from expected.json (unpaused races, measures) are reported only.
EXPECTED_FILE=$HERE/expected.json
if command -v cygpath >/dev/null 2>&1; then EXPECTED_FILE=$(cygpath -w "$EXPECTED_FILE"); fi
grep -h '"classe"' "$OUT/client.log" "$OUT/mirror.log" | EXPECTED="$EXPECTED_FILE" node -e '
  const fs = require("fs");
  const expected = JSON.parse(fs.readFileSync(process.env.EXPECTED, "utf8"));
  const rows = fs.readFileSync(0, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
  const seen = new Map(rows.map(row => [row.id, row.classe]));
  let differences = 0;
  for (const row of rows) console.log(`${row.id}\t${row.classe}`);
  for (const [id, prefix] of Object.entries(expected)) {
    const actual = seen.get(id);
    if (actual === undefined || !actual.startsWith(prefix)) { differences++; console.log(`DIFFERS ${id}: expected "${prefix}", got "${actual}"`); }
  }
  console.log(`${rows.length} cases, ${differences} differ from expected.json`);
  process.exit(differences ? 3 : 0);' || status=$?
grep -h '^AUDIT ' "$OUT/client.log" || true
exit $status
