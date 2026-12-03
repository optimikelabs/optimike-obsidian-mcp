#!/usr/bin/env bash
# Write-perimeter race on Linux: host mount namespace and Docker containers.
# Synthetic vaults under $WORK only. Needs sudo (mount, chown) and Docker.
# A racer process (racer.mjs) renames a directory in a loop, standing in for a
# sync client applying a folder move; creator.mjs publishes notes like PR #338.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
WORK="${WORK:-${RUNNER_TEMP:-/tmp}/write-perimeter}"
RESULTS="${RESULTS:-$HERE/results}"
COUNT="${COUNT:-3000}"
IMG="${IMG:-node:22-bookworm-slim}"
mkdir -p "$RESULTS"
sudo rm -rf "$WORK"
mkdir -p "$WORK"

log() { printf '\n== %s\n' "$*"; }

# setup ID ALLOWED -> creates $WORK/ID/data/{vault/ALLOWED,vault/Out,stage,control}
setup() {
  local id="$1" allowed="$2" d="$WORK/$1/data"
  mkdir -p "$d/vault/$allowed" "$d/vault/Out" "$d/stage" "$d/control"
  echo seed > "$d/vault/$allowed/seed.md"
  chmod -R a+rwX "$d"
}

# race ID ALLOWED RENAME BASE SCRIPTS STAGE_REL "RACER_PREFIX" "CREATOR_PREFIX"
# BASE is the data directory as both sides see it; prefixes run the commands
# (sudo, docker exec NAME, ...). STAGE_REL is relative to BASE.
race() {
  local id="$1" allowed="$2" rename="$3" base="$4" scripts="$5" stage="$6" rprefix="$7" cprefix="$8"
  local d="$WORK/$id/data"
  rm -f "$d/control/stop" "$d/control/ready"
  local leaf; leaf="$(basename "$rename")"
  eval "$rprefix node $scripts/racer.mjs --from $base/vault/$rename --to $base/vault/Out/$leaf --stop $base/control/stop --ready $base/control/ready --out $base/control/racer.json" &
  local rpid=$!
  for _ in $(seq 1 300); do [[ -e "$d/control/ready" ]] && break; sleep 0.1; done
  [[ -e "$d/control/ready" ]] || { echo "racer did not start for $id"; exit 1; }
  sleep 0.2
  eval "$cprefix node $scripts/creator.mjs --vault $base/vault --allowed $allowed --stage $base/$stage --count $COUNT --tag $id --out $base/control/creator.json" || true
  touch "$d/control/stop"
  wait "$rpid" || true
  sudo cp "$d/control/creator.json" "$RESULTS/$id.creator.json" || echo "creator result missing for $id"
  sudo cp "$d/control/racer.json" "$RESULTS/$id.racer.json" || echo "racer result missing for $id"
  sudo chmod a+r "$RESULTS/$id".*.json || true
}

H="$HERE"   # scripts as the host sees them
S=/scripts  # scripts inside containers
docker pull -q "$IMG" >/dev/null

# ---------------------------------------------------------------- host namespace
log "host: witness (no mechanism)"
setup h-witness Agents
race h-witness Agents Agents "$WORK/h-witness/data" "$H" stage "" ""

log "host: Agents is a bind mount of itself, stage inside it"
setup h-bind Agents
D="$WORK/h-bind/data"; mkdir -p "$D/vault/Agents/.stage"; chmod a+rwx "$D/vault/Agents/.stage"
sudo mount --bind "$D/vault/Agents" "$D/vault/Agents"
race h-bind Agents Agents "$D" "$H" vault/Agents/.stage "" ""
mkdir -p "$D/vault/Probe"; sudo mount --bind "$D/vault/Probe" "$D/vault/Probe"
node "$H/probe-rm.mjs" "$D/vault/Probe" "$RESULTS/h-bind.probe-rm.json" || true
sudo umount "$D/vault/Probe" "$D/vault/Agents" || true

log "host: bind mount, stage outside the mount (PR #338 private stage)"
setup h-bind-extstage Agents
D="$WORK/h-bind-extstage/data"
sudo mount --bind "$D/vault/Agents" "$D/vault/Agents"
race h-bind-extstage Agents Agents "$D" "$H" stage "" ""
sudo umount "$D/vault/Agents" || true

log "host: nested allowed directory, bind mount on the leaf, parent renamed"
setup h-bind-nested Team/Agents
D="$WORK/h-bind-nested/data"; mkdir -p "$D/vault/Team/Agents/.stage"; chmod a+rwx "$D/vault/Team/Agents/.stage"
sudo mount --bind "$D/vault/Team/Agents" "$D/vault/Team/Agents"
race h-bind-nested Team/Agents Team "$D" "$H" vault/Team/Agents/.stage "" ""
sudo umount "$D/vault/Team/Agents" 2>/dev/null || sudo umount "$D/vault/Out/Team/Agents" 2>/dev/null || sudo umount -l "$D/vault/Team/Agents" || true

# ---------------------------------------------------------------- containers
start() { # start NAME EXTRA_DOCKER_ARGS...
  local name="$1"; shift
  docker rm -f "$name" >/dev/null 2>&1 || true
  docker run -d --name "$name" "$@" -v "$H:$S:ro" "$IMG" sleep infinity >/dev/null
}
stopall() { docker rm -f srv syn one >/dev/null 2>&1 || true; }
CAP=(--cap-add SYS_ADMIN --security-opt apparmor=unconfined)

log "docker: witness, server and sync client in two plain containers"
setup d-witness Agents; D="$WORK/d-witness/data"
start srv -v "$D:/data"; start syn -v "$D:/data"
race d-witness Agents Agents /data "$S" stage "docker exec syn" "docker exec srv"; stopall

log "docker: one container (one mount namespace), Agents bind-mounted on itself"
setup d-same-ns-bind Agents; D="$WORK/d-same-ns-bind/data"; mkdir -p "$D/vault/Agents/.stage"; chmod a+rwx "$D/vault/Agents/.stage"
start one "${CAP[@]}" -v "$D:/data"
docker exec one mount --bind /data/vault/Agents /data/vault/Agents
race d-same-ns-bind Agents Agents /data "$S" vault/Agents/.stage "docker exec one" "docker exec one"; stopall

log "docker: two containers, bind mount only in the server's namespace"
setup d-server-bind Agents; D="$WORK/d-server-bind/data"; mkdir -p "$D/vault/Agents/.stage"; chmod a+rwx "$D/vault/Agents/.stage"
start srv "${CAP[@]}" -v "$D:/data"; start syn -v "$D:/data"
docker exec srv mount --bind /data/vault/Agents /data/vault/Agents
race d-server-bind Agents Agents /data "$S" vault/Agents/.stage "docker exec syn" "docker exec srv"; stopall

log "docker: two containers, Agents is a separate volume mount in the sync container"
setup d-sync-submount Agents; D="$WORK/d-sync-submount/data"; mkdir -p "$D/vault/Probe"
start srv -v "$D:/data"
start syn -v "$D:/data" -v "$D/vault/Agents:/data/vault/Agents" -v "$D/vault/Probe:/data/vault/Probe"
race d-sync-submount Agents Agents /data "$S" stage "docker exec syn" "docker exec srv"
docker exec syn node $S/probe-rm.mjs /data/vault/Probe /data/control/probe-rm.json || true
sudo cp "$D/control/probe-rm.json" "$RESULTS/d-sync-submount.probe-rm.json"; stopall

log "docker: sync-container submount on a nested leaf, parent renamed"
setup d-sync-submount-nested Team/Agents; D="$WORK/d-sync-submount-nested/data"
start srv -v "$D:/data"
start syn -v "$D:/data" -v "$D/vault/Team/Agents:/data/vault/Team/Agents"
race d-sync-submount-nested Team/Agents Team /data "$S" stage "docker exec syn" "docker exec srv"; stopall

log "docker: submount in both containers, server stage outside the submount"
setup d-submount-both Agents; D="$WORK/d-submount-both/data"
start srv -v "$D:/data" -v "$D/vault/Agents:/data/vault/Agents"
start syn -v "$D:/data" -v "$D/vault/Agents:/data/vault/Agents"
race d-submount-both Agents Agents /data "$S" stage "docker exec syn" "docker exec srv"; stopall

log "docker: separate write space, server sees only an outbox"
setup d-outbox Agents; D="$WORK/d-outbox/data"; mkdir -p "$D/outbox"; chmod a+rwx "$D/outbox"
start srv -v "$D/outbox:/outbox" -v "$D/control:/control"
docker exec srv node $S/probe-write.mjs /data/vault/Agents/server-direct.md /control/probe-server-vault.json || true
docker exec srv node $S/probe-write.mjs /outbox/server-note.md /control/probe-server-outbox.json || true
sudo cp "$D/control/probe-server-vault.json" "$RESULTS/d-outbox.probe-server-vault.json"
sudo cp "$D/control/probe-server-outbox.json" "$RESULTS/d-outbox.probe-server-outbox.json"; stopall

log "docker: separate write space, publisher container races a plain sync container"
setup d-outbox-publisher Agents; D="$WORK/d-outbox-publisher/data"; mkdir -p "$D/outbox"; chmod a+rwx "$D/outbox"
start pub -v "$D:/data"; start syn -v "$D:/data"
race d-outbox-publisher Agents Agents /data "$S" outbox "docker exec syn" "docker exec pub"; docker rm -f pub >/dev/null; stopall

log "docker: separate write space, publisher, sync container with the Agents submount"
setup d-outbox-publisher-submount Agents; D="$WORK/d-outbox-publisher-submount/data"; mkdir -p "$D/outbox"; chmod a+rwx "$D/outbox"
start pub -v "$D:/data"; start syn -v "$D:/data" -v "$D/vault/Agents:/data/vault/Agents"
race d-outbox-publisher-submount Agents Agents /data "$S" outbox "docker exec syn" "docker exec pub"; docker rm -f pub >/dev/null; stopall

log "docker: Unix permissions, only Agents writable by the server user"
setup d-perms Agents; D="$WORK/d-perms/data"
sudo chown -R root:root "$D/vault"; sudo chmod -R 755 "$D/vault"
sudo chown 12345:12345 "$D/vault/Agents" "$D/stage"; sudo chmod 777 "$D/control"
start srv --user 12345:12345 -v "$D:/data"; start syn -v "$D:/data"
docker exec srv node $S/probe-write.mjs /data/vault/forbidden.md /data/control/probe-write.json || true
sudo cp "$D/control/probe-write.json" "$RESULTS/d-perms.probe-write.json"
race d-perms Agents Agents /data "$S" stage "docker exec syn" "docker exec srv"; stopall

log "docker: vault mounted read-only in the server, Agents read-write"
setup d-ro Agents; D="$WORK/d-ro/data"; mkdir -p "$D/vault/Agents/.stage"; chmod a+rwx "$D/vault/Agents/.stage"
start srv -v "$D/vault:/data/vault:ro" -v "$D/vault/Agents:/data/vault/Agents" -v "$D/control:/data/control"
start syn -v "$D:/data"
docker exec srv node $S/probe-write.mjs /data/vault/forbidden.md /data/control/probe-write.json || true
sudo cp "$D/control/probe-write.json" "$RESULTS/d-ro.probe-write.json"
race d-ro Agents Agents /data "$S" vault/Agents/.stage "docker exec syn" "docker exec srv"; stopall

sudo chmod a+r "$RESULTS"/*.json
log "done"; ls -1 "$RESULTS"
