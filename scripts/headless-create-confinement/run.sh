#!/usr/bin/env bash
# Confinement laboratory for note creation without Obsidian (linux-mount).
# Builds the real server from this checkout, starts it as a non-root user in a
# container where the synthetic vault is read-only and two agent directories
# are first-level mount points, and drives it over MCP while another container
# (root, another mount namespace) stands for the host. Synthetic data only, no
# network, no host directory mounted in a container.
#
#   bash scripts/headless-create-confinement/run.sh <results directory>
#
# The results go to a new directory made inside <results directory> (or
# $RESULTS); nothing is written elsewhere on the host. Environment: DOCKER
# (default docker), PREFIX (default: unique per run), KEEP=1 keeps the
# volumes, KEEP_IMAGE=1 keeps the image. Exit status 0 only if the judgement
# self-test passes, every container ends normally, the vault is unchanged
# outside the agent directories and compare.mjs qualifies the run.
set -euo pipefail
DOCKER=${DOCKER:-docker}
HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(cd "$HERE/../.." && pwd)
BASE=${1:-${RESULTS:-}}
if [ -z "$BASE" ]; then echo "usage: run.sh <results directory>" >&2; exit 2; fi
mkdir -p "$BASE"
OUT=$(mktemp -d "$BASE/run.XXXXXX")
echo "results: $OUT"
P=${PREFIX:-r2conf-$$-$RANDOM}
IMAGE=$P-lab:local
LAB=/app/scripts/headless-create-confinement/lab.mjs
WINDOWS=
if command -v cygpath >/dev/null 2>&1; then
  # Git Bash on Windows: keep container paths (/vault, /app/...) as written.
  WINDOWS=1
  export MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*'
fi
native() { if [ -n "$WINDOWS" ]; then cygpath -w "$1"; else printf '%s\n' "$1"; fi; }

cleanup() {
  $DOCKER rm -f "$P-host" "$P-client" "$P-mirror" >/dev/null 2>&1 || true
  if [ "${KEEP:-}" != 1 ]; then $DOCKER volume rm -f "$P-vault" "$P-work" "$P-state" "$P-ctl" >/dev/null 2>&1 || true; fi
  if [ "${KEEP_IMAGE:-}" != 1 ]; then $DOCKER image rm -f "$IMAGE" >/dev/null 2>&1 || true; fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# The judgement first: the classifier and the comparator against every known
# way to declare a failing run conforming.
node "$(native "$HERE/selftest.mjs")"

$DOCKER build -q -t "$IMAGE" -f "$(native "$HERE/Dockerfile")" "$(native "$REPO")" >/dev/null
cleanup_containers() { $DOCKER rm -f "$P-host" "$P-client" "$P-mirror" >/dev/null 2>&1 || true; }
cleanup_containers
for v in vault work state ctl; do $DOCKER volume rm -f "$P-$v" >/dev/null 2>&1 || true; $DOCKER volume create "$P-$v" >/dev/null; done

RUN=(run --network none)
VOLS_ROOT=(--mount "type=volume,src=$P-vault,dst=/vault" --mount "type=volume,src=$P-work,dst=/work"
  --mount "type=volume,src=$P-state,dst=/state" --mount "type=volume,src=$P-ctl,dst=/ctl")
$DOCKER "${RUN[@]}" --rm --user 0 "${VOLS_ROOT[@]}" "$IMAGE" node "$LAB" --role=setup
$DOCKER "${RUN[@]}" --rm --user 0 --mount "type=volume,src=$P-vault,dst=/vault,readonly" "$IMAGE" node "$LAB" --role=inventory --root=/vault > "$OUT/vault-before.txt"

# The host: root, its own mount namespace, the vault writable, no agent mounts.
$DOCKER "${RUN[@]}" -d --name "$P-host" --user 0 --mount "type=volume,src=$P-vault,dst=/vault" --mount "type=volume,src=$P-work,dst=/work" \
  --mount "type=volume,src=$P-state,dst=/state,readonly" --mount "type=volume,src=$P-ctl,dst=/ctl" "$IMAGE" node "$LAB" --role=host >/dev/null

# The server's container: non-root, read-only root, no capabilities.
client() {
  local name=$1; shift
  $DOCKER "${RUN[@]}" --name "$name" --user 1000:1000 --read-only --tmpfs /tmp --tmpfs /app/logs:uid=1000,gid=1000 --tmpfs /home/node:uid=1000,gid=1000 --cap-drop ALL --security-opt no-new-privileges \
    --mount "type=volume,src=$P-vault,dst=/vault,readonly" \
    --mount "type=volume,src=$P-work,dst=/work" \
    --mount "type=volume,src=$P-work,dst=/vault/Agents,volume-subpath=agents" \
    --mount "type=volume,src=$P-work,dst=/vault/Boite,volume-subpath=boite" \
    --mount "type=volume,src=$P-state,dst=/state" --mount "type=volume,src=$P-ctl,dst=/ctl" \
    "$@"
}
status=0
client "$P-client" "$IMAGE" node "$LAB" --role=client > "$OUT/client.log" 2>&1 || { echo "client container: exit $?"; status=1; }
# Operator error: the agent source bound a second time inside the vault.
client "$P-mirror" --mount "type=volume,src=$P-work,dst=/vault/Outside/Mirror,volume-subpath=agents" "$IMAGE" node "$LAB" --role=client --scenario=mirror > "$OUT/mirror.log" 2>&1 || { echo "mirror container: exit $?"; status=1; }

$DOCKER "${RUN[@]}" --rm --mount "type=volume,src=$P-ctl,dst=/ctl" "$IMAGE" sh -c 'touch /ctl/host.stop'
host_status=$($DOCKER wait "$P-host" | tr -d '\r')
$DOCKER logs "$P-host" > "$OUT/host.log" 2>&1 || true
if [ "$host_status" != 0 ]; then echo "host container: exit $host_status (see host.log)"; status=1; fi
$DOCKER "${RUN[@]}" --rm --user 0 --mount "type=volume,src=$P-vault,dst=/vault,readonly" "$IMAGE" node "$LAB" --role=inventory --root=/vault > "$OUT/vault-after.txt"
$DOCKER "${RUN[@]}" --rm --user 0 --mount "type=volume,src=$P-work,dst=/work,readonly" "$IMAGE" node "$LAB" --role=inventory --root=/work > "$OUT/work-after.txt"
for f in results.json results-mirror.json; do
  if ! $DOCKER "${RUN[@]}" --rm --mount "type=volume,src=$P-ctl,dst=/ctl,readonly" "$IMAGE" cat "/ctl/$f" > "$OUT/$f"; then
    echo "$f: missing"; status=1
  fi
done

if diff -u "$OUT/vault-before.txt" "$OUT/vault-after.txt" > "$OUT/vault-diff.txt"; then echo "vault outside the agent directories: unchanged"
else echo "vault outside the agent directories: CHANGED (see vault-diff.txt)"; status=1; fi
grep -h '^AUDIT ' "$OUT/client.log" || true
node "$(native "$HERE/compare.mjs")" "$(native "$HERE/expected.json")" "$(native "$OUT/results.json")" "$(native "$OUT/results-mirror.json")" \
  | tee "$OUT/qualification.txt" || status=1
exit $status
