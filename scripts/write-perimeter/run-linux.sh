#!/usr/bin/env bash
# Write-perimeter race on Linux: host mount namespace and Docker containers.
# Synthetic vaults in a new directory created by this run (mktemp). Needs sudo
# (mount, chown) and Docker. A racer process (racer.mjs) changes a directory in
# a loop, standing in for a sync client; creator.mjs publishes notes like PR
# #338; observer.py watches the whole run; inventory.mjs counts at the end.
# Each mechanism has a witness that differs only by the studied setting.
# Cleanup touches only what this run created: its directory, its mounts and
# its containers (names prefixed with a run-specific tag).
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
RESULTS="${RESULTS:-$HERE/results}"
COUNT="${COUNT:-3000}"
IMG="${IMG:-node:22-bookworm-slim}"
if ! [[ "$COUNT" =~ ^[1-9][0-9]{0,4}$ ]] || (( COUNT > 20000 )); then
  echo "COUNT must be an integer between 1 and 20000" >&2; exit 2
fi
mkdir -p "$RESULTS"
WORK="$(mktemp -d "${RUNNER_TEMP:-/tmp}/write-perimeter.XXXXXXXX")"
RUN="wp-$(basename "$WORK" | sed 's/.*\.//' | tr 'A-Z' 'a-z')"
S=/scripts  # scripts inside containers
CONTAINERS=()
MOUNTS=()

drop_scenario() {
  local c m
  for c in "${CONTAINERS[@]}"; do docker rm -f "$c" >/dev/null 2>&1 || true; done
  for ((m = ${#MOUNTS[@]} - 1; m >= 0; m--)); do sudo umount -l "${MOUNTS[m]}" 2>/dev/null || true; done
  CONTAINERS=(); MOUNTS=()
}
cleanup() { drop_scenario; sudo rm -rf --one-file-system "$WORK"; }
trap cleanup EXIT

log() { printf '\n== %s\n' "$*"; }
# Runs a command on the host or in one of this run's containers. No eval.
inx() { local target="$1"; shift; if [[ "$target" == host ]]; then "$@"; else docker exec "$target" "$@"; fi; }
scripts_for() { if [[ "$1" == host ]]; then printf '%s' "$HERE"; else printf '%s' "$S"; fi; }
start() { # start SHORTNAME DOCKER_ARGS... -> container named $RUN-SHORTNAME
  local name="$RUN-$1"; shift
  docker run -d --name "$name" "$@" -v "$HERE:$S:ro" "$IMG" sleep infinity >/dev/null
  CONTAINERS+=("$name")
}
hostmount() { sudo mount --bind "$1" "$1"; MOUNTS+=("$1"); }
waitfile() { local i; for i in $(seq 1 300); do [[ -e "$1" ]] && return 0; sleep 0.1; done; echo "$2 did not start" >&2; return 1; }
CAP=(--cap-add SYS_ADMIN --security-opt apparmor=unconfined)

# race ID ALLOWED RENAME MODE NAMES HOSTDATA BASE STAGE RACER_TARGET CREATOR_TARGET
race() {
  local id="$1" allowed="$2" rename="$3" mode="$4" names="$5" d="$6" base="$7" stage="$8" rt="$9" ct="${10}"
  python3 "$HERE/observer.py" --vault "$d/vault" --allowed "$allowed" --ready "$d/control/obs-ready" \
    --stop "$d/control/obs-stop" --out "$RESULTS/$id.observer.json" >/dev/null &
  local opid=$!
  waitfile "$d/control/obs-ready" "observer for $id"
  inx "$rt" node "$(scripts_for "$rt")/racer.mjs" --mode "$mode" --from "$base/vault/$rename" --to "$base/vault/Out/${rename##*/}" \
    --stop "$base/control/stop" --ready "$base/control/ready" --out "$base/control/racer.json" &
  local rpid=$!
  waitfile "$d/control/ready" "racer for $id"
  sleep 0.2
  inx "$ct" node "$(scripts_for "$ct")/creator.mjs" --vault "$base/vault" --allowed "$allowed" --stage "$base/$stage" \
    --count "$COUNT" --tag "$id" --names "$names" --out "$base/control/creator.json" >/dev/null || echo "creator failed for $id"
  touch "$d/control/stop"
  wait "$rpid" || echo "racer failed for $id"
  touch "$d/control/obs-stop"
  wait "$opid" || echo "observer failed for $id"
  node "$HERE/inventory.mjs" --vault "$d/vault" --allowed "$allowed" --out "$RESULTS/$id.inventory.json" >/dev/null || echo "inventory failed for $id"
  local kind
  for kind in creator racer; do sudo cp "$d/control/$kind.json" "$RESULTS/$id.$kind.json" || echo "$kind result missing for $id"; done
  sudo chmod a+r "$RESULTS/$id".*.json
  node -e 'for (const k of ["creator","observer","inventory"]) { const r = require(process.argv[1] + "." + k + ".json"); delete r.series; console.log(k, JSON.stringify(r)); }' "$RESULTS/$id" || true
}

# scenario ID TOPOLOGY MECHANISM(on|off|both) VARIANT(base|sub|delete|link|unicode)
scenario() {
  local id="$1" topo="$2" mech="$3" variant="$4"
  local allowed=Agents rename=Agents mode=rename names=ascii top=Agents
  if [[ "$topo" == *nested ]]; then allowed=Team/Agents; rename=Team; top=Team/Agents; fi
  case "$variant" in
    base) ;;
    sub) allowed=Agents/Sub; rename=Agents/Sub ;;
    delete) mode=delete ;;
    link) mode=link ;;
    unicode) names=unicode ;;
    *) echo "unknown variant $variant" >&2; return 1 ;;
  esac
  log "$id: topology $topo, studied setting $mech, variant $variant"
  local d="$WORK/$id/data" stage=stage base=/data rt ct
  mkdir -p "$d/vault/$allowed" "$d/vault/Out" "$d/control" "$d/stage" "$d/outbox"
  echo seed > "$d/vault/$allowed/seed.md"
  case "$topo" in
    h-extstage|h-instage|h-nested)
      base="$d"; rt=host; ct=host
      [[ "$topo" != h-extstage ]] && { stage="vault/$top/.stage"; mkdir -p "$d/$stage"; }
      [[ "$mech" == on ]] && hostmount "$d/vault/$top" ;;
    d-plain|d-nested)
      chmod -R a+rwX "$d"
      local syn=(-v "$d:/data") srv=(-v "$d:/data")
      [[ "$mech" == on || "$mech" == both ]] && syn+=(-v "$d/vault/$top:/data/vault/$top")
      [[ "$mech" == both ]] && srv+=(-v "$d/vault/$top:/data/vault/$top")
      start srv "${srv[@]}"; start syn "${syn[@]}"; rt="$RUN-syn"; ct="$RUN-srv" ;;
    d-same)
      stage=vault/Agents/.stage; mkdir -p "$d/$stage"; chmod -R a+rwX "$d"
      start one "${CAP[@]}" -v "$d:/data"; rt="$RUN-one"; ct="$RUN-one"
      [[ "$mech" == on ]] && docker exec "$RUN-one" mount --bind /data/vault/Agents /data/vault/Agents ;;
    d-server)
      stage=vault/Agents/.stage; mkdir -p "$d/$stage"; chmod -R a+rwX "$d"
      start srv "${CAP[@]}" -v "$d:/data"; start syn -v "$d:/data"; rt="$RUN-syn"; ct="$RUN-srv"
      [[ "$mech" == on ]] && docker exec "$RUN-srv" mount --bind /data/vault/Agents /data/vault/Agents ;;
    d-pub)
      stage=outbox; chmod -R a+rwX "$d"
      local syn=(-v "$d:/data")
      [[ "$mech" == on ]] && syn+=(-v "$d/vault/Agents:/data/vault/Agents")
      start pub -v "$d:/data"; start syn "${syn[@]}"; rt="$RUN-syn"; ct="$RUN-pub" ;;
    d-perms)
      chmod -R a+rwX "$d"
      if [[ "$mech" == on ]]; then
        sudo chown -R root:root "$d/vault"; sudo chmod -R 755 "$d/vault"; sudo chown 12345:12345 "$d/vault/Agents" "$d/stage"
      else
        sudo chown -R 12345:12345 "$d/vault" "$d/stage"
      fi
      start srv --user 12345:12345 -v "$d:/data"; start syn -v "$d:/data"; rt="$RUN-syn"; ct="$RUN-srv"
      if [[ "$mech" == on ]]; then
        docker exec "$RUN-srv" node "$S/probe-write.mjs" /data/vault/forbidden.md /data/control/probe-write.json || true
        sudo cp "$d/control/probe-write.json" "$RESULTS/d-perms.probe-write.json"
      fi ;;
    d-ro)
      stage=vault/Agents/.stage; mkdir -p "$d/$stage"; chmod -R a+rwX "$d"
      local ro=""; [[ "$mech" == on ]] && ro=":ro"
      start srv -v "$d/vault:/data/vault$ro" -v "$d/vault/Agents:/data/vault/Agents" -v "$d/control:/data/control"
      start syn -v "$d:/data"; rt="$RUN-syn"; ct="$RUN-srv"
      if [[ "$mech" == on ]]; then
        docker exec "$RUN-srv" node "$S/probe-write.mjs" /data/vault/forbidden.md /data/control/probe-write.json || true
        sudo cp "$d/control/probe-write.json" "$RESULTS/d-ro.probe-write.json"
      fi ;;
    *) echo "unknown topology $topo" >&2; return 1 ;;
  esac
  race "$id" "$allowed" "$rename" "$mode" "$names" "$d" "$base" "$stage" "$rt" "$ct"
  drop_scenario
}

uname -a
docker pull -q "$IMG" >/dev/null
# The observer reads inotify events after the run; give the kernel queue room.
# Only on CI runners: a local replay keeps its own setting and the observer
# reports an overflow instead.
if [[ "${CI:-}" == true ]]; then sudo sysctl -q -w fs.inotify.max_queued_events=4194304; fi

# ---------------------------------------------------------------- base table
scenario h-witness h-extstage off base
scenario h-bind-extstage h-extstage on base
scenario h-instage-witness h-instage off base
scenario h-bind h-instage on base
scenario h-nested-witness h-nested off base
scenario h-bind-nested h-nested on base
scenario d-witness d-plain off base
scenario d-sync-submount d-plain on base
scenario d-submount-both d-plain both base
scenario d-same-ns-witness d-same off base
scenario d-same-ns-bind d-same on base
scenario d-server-witness d-server off base
scenario d-server-bind d-server on base
scenario d-nested-witness d-nested off base
scenario d-sync-submount-nested d-nested on base
scenario d-outbox-publisher d-pub off base
scenario d-outbox-publisher-submount d-pub on base
scenario d-perms-witness d-perms off base
scenario d-perms d-perms on base
scenario d-ro-witness d-ro off base
scenario d-ro d-ro on base

# ---------------------------------------------------------------- variants of the effective settings
for v in sub delete link unicode; do
  scenario "h-instage-witness-$v" h-instage off "$v"; scenario "h-bind-$v" h-instage on "$v"
  scenario "d-same-ns-witness-$v" d-same off "$v"; scenario "d-same-ns-bind-$v" d-same on "$v"
  scenario "d-witness-$v" d-plain off "$v"; scenario "d-sync-submount-$v" d-plain on "$v"
  scenario "d-outbox-publisher-$v" d-pub off "$v"; scenario "d-outbox-publisher-submount-$v" d-pub on "$v"
done

# ---------------------------------------------------------------- probes
# The client's folder deletion call against a protected directory, empty and
# with one note inside (does the recursive call delete the content first?).
probe_rm() { # probe_rm NAME KIND(host|container) CONTENT(yes|no)
  local name="$1" kind="$2" content="$3" p="$WORK/probes/$1"
  mkdir -p "$p/vault/Probe"; chmod -R a+rwX "$p"
  local file=""; [[ "$content" == yes ]] && { echo note > "$p/vault/Probe/note.md"; file=note.md; }
  if [[ "$kind" == host ]]; then
    hostmount "$p/vault/Probe"
    node "$HERE/probe-rm.mjs" "$p/vault/Probe" "$RESULTS/$name.json" ${file:+"$p/vault/Probe/$file"} || true
  else
    start probe -v "$p:/data" -v "$p/vault/Probe:/data/vault/Probe"
    docker exec "$RUN-probe" node "$S/probe-rm.mjs" /data/vault/Probe /data/out.json ${file:+"/data/vault/Probe/$file"} || true
    sudo cp "$p/out.json" "$RESULTS/$name.json"
  fi
  drop_scenario
}
log "probes"
probe_rm h-bind.probe-rm host no
probe_rm h-bind.probe-rm-content host yes
probe_rm d-sync-submount.probe-rm container no
probe_rm d-sync-submount.probe-rm-content container yes
# Separate write space: the server container sees only an outbox.
d="$WORK/probes/outbox"; mkdir -p "$d/outbox" "$d/control"; chmod -R a+rwX "$d"
start srv -v "$d/outbox:/outbox" -v "$d/control:/control"
docker exec "$RUN-srv" node "$S/probe-write.mjs" /data/vault/Agents/server-direct.md /control/probe-server-vault.json || true
docker exec "$RUN-srv" node "$S/probe-write.mjs" /outbox/server-note.md /control/probe-server-outbox.json || true
sudo cp "$d/control/probe-server-vault.json" "$RESULTS/d-outbox.probe-server-vault.json"
sudo cp "$d/control/probe-server-outbox.json" "$RESULTS/d-outbox.probe-server-outbox.json"
drop_scenario

sudo chmod a+r "$RESULTS"/*.json
log "done"
