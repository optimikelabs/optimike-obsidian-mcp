#!/usr/bin/env node
// Reads the race results and classifies every scenario. The independent
// observer (observer.py on Linux, the NTFS change journal on Windows) decides
// whether a note was created outside; the creator's own check only describes.
//
//   DOES_NOT_PREVENT    the observer saw at least one note created outside the
//                       allowed directory.
//   NO_ESCAPE_OBSERVED  witness only: the race ran during the creations, the
//                       observer is complete and saw no note created outside.
//   PREVENTS            no note created outside, observer complete, no note
//                       absent or different at the check, none outside at the
//                       end, the racer kept trying during the creation window,
//                       and the paired witness (same setup, only the studied
//                       setting removed) is DOES_NOT_PREVENT with enough notes
//                       that zero escapes by chance has probability <= 0.001.
//                       On Linux, also no successful move of the chain during
//                       the run (the inotify order caveat, see observer.py).
//   NOTHING_TO_PREVENT  same as PREVENTS but the witness is NO_ESCAPE_OBSERVED.
//   BLOCKS_PUBLICATION  zero notes created out of at least 100 link attempts,
//                       all refused with one single cause (e.g. EXDEV).
//   INCONCLUSIVE        anything else: no overlap with the racer, too few
//                       notes, incomplete observer, several causes...
// The expected verdicts below are the claims of docs/write-perimeter-prevention.md;
// the script exits 1 when a result or a probe disagrees, so CI fails on a changed claim.
//   node verdict.mjs <results-dir> [linux|windows|all] [summary.md]
import { existsSync, readFileSync, appendFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const [dir, scope = "all", summary] = process.argv.slice(2);
const MIN_OVERLAP = 50;
const MIN_LINK_ATTEMPTS = 100;
const MIN_CREATED = 100;
const MAX_CHANCE = 0.001;

// [id, mechanism, witness, expected verdict, expected blocking cause]
const LINUX = [
  ["h-witness", "Witness: host namespace, stage outside Agents", null, "DOES_NOT_PREVENT"],
  ["h-bind-extstage", "Bind mount of Agents on itself, same namespace, stage outside Agents (#338 private stage)", "h-witness", "BLOCKS_PUBLICATION", "EXDEV"],
  ["h-instage-witness", "Witness: host namespace, stage inside Agents", null, "DOES_NOT_PREVENT"],
  ["h-bind", "Bind mount of Agents on itself, same namespace, stage inside Agents", "h-instage-witness", "PREVENTS"],
  ["h-nested-witness", "Witness: Team/Agents, parent Team renamed, stage inside Agents", null, "DOES_NOT_PREVENT"],
  ["h-bind-nested", "Bind mount on Team/Agents only, parent Team renamed", "h-nested-witness", "DOES_NOT_PREVENT"],
  ["d-witness", "Witness: two plain containers (server, sync)", null, "DOES_NOT_PREVENT"],
  ["d-sync-submount", "Two containers, Agents is a separate volume mount in the sync container only", "d-witness", "PREVENTS"],
  ["d-submount-both", "Two containers, Agents submount in both, server stage outside it", "d-witness", "BLOCKS_PUBLICATION", "EXDEV"],
  ["d-same-ns-witness", "Witness: one container with SYS_ADMIN, stage inside Agents", null, "DOES_NOT_PREVENT"],
  ["d-same-ns-bind", "One container, Agents bind-mounted on itself", "d-same-ns-witness", "PREVENTS"],
  ["d-server-witness", "Witness: two containers, server with SYS_ADMIN, stage inside Agents", null, "DOES_NOT_PREVENT"],
  ["d-server-bind", "Two containers, bind mount only in the server namespace", "d-server-witness", "DOES_NOT_PREVENT"],
  ["d-nested-witness", "Witness: two plain containers, Team/Agents, parent Team renamed", null, "DOES_NOT_PREVENT"],
  ["d-sync-submount-nested", "Sync-container submount on Team/Agents only, parent Team renamed", "d-nested-witness", "DOES_NOT_PREVENT"],
  ["d-outbox-publisher", "Witness: server writes to an outbox, a publisher container links into the vault, plain sync container", null, "DOES_NOT_PREVENT"],
  ["d-outbox-publisher-submount", "Same, sync container has the Agents submount", "d-outbox-publisher", "PREVENTS"],
  ["d-perms-witness", "Witness: server user 12345 owns the whole vault", null, "DOES_NOT_PREVENT"],
  ["d-perms", "Unix permissions: vault root:755, only Agents owned by the server user", "d-perms-witness", "DOES_NOT_PREVENT"],
  ["d-ro-witness", "Witness: server mounts the vault read-write plus an Agents submount", null, "DOES_NOT_PREVENT"],
  ["d-ro", "Vault read-only in the server, Agents read-write submount", "d-ro-witness", "DOES_NOT_PREVENT"],
];
const WINDOWS = [
  ["win-witness", "Witness: no handle", null, "DOES_NOT_PREVENT"],
  ["win-hold-perop", "Handle without FILE_SHARE_DELETE on Agents, held per creation", "win-witness", "PREVENTS"],
  ["win-hold-perop-sharedelete", "Control: same handle WITH FILE_SHARE_DELETE", "win-witness", "DOES_NOT_PREVENT"],
  ["win-hold-persistent", "Handle without FILE_SHARE_DELETE held for the whole run (not deployable)", "win-witness", "PREVENTS"],
  ["win-nested-witness", "Witness: Team/Agents, parent Team renamed", null, "NO_ESCAPE_OBSERVED"],
  ["win-nested-hold-leaf", "Handle on the leaf Team/Agents, parent Team renamed", "win-nested-witness", "NOTHING_TO_PREVENT"],
  ["win-nested-hold-chain", "Handles on Team and Team/Agents, parent Team renamed", "win-nested-witness", "NOTHING_TO_PREVENT"],
];
// Variants of every effective setting: [variant, description, expected witness, expected setting]
const VARIANTS = [
  ["sub", "note in Agents/Sub, Sub moved out of Agents", "DOES_NOT_PREVENT", "PREVENTS"],
  ["delete", "Agents deleted recursively and recreated", "NO_ESCAPE_OBSERVED", "NOTHING_TO_PREVENT"],
  ["link", "Agents moved away and replaced by a directory link to it", "DOES_NOT_PREVENT", "PREVENTS"],
  ["unicode", "note names in NFC and NFD", "DOES_NOT_PREVENT", "PREVENTS"],
];
const LINUX_SETTINGS = [["h-bind", "h-instage-witness"], ["d-same-ns-bind", "d-same-ns-witness"], ["d-sync-submount", "d-witness"], ["d-outbox-publisher-submount", "d-outbox-publisher"]];
for (const [variant, text, expectWitness, expectSetting] of VARIANTS) {
  for (const [setting, witness] of LINUX_SETTINGS) {
    if (!LINUX.some(row => row[0] === `${witness}-${variant}`)) LINUX.push([`${witness}-${variant}`, `Witness of ${setting}, variant: ${text}`, null, expectWitness]);
    LINUX.push([`${setting}-${variant}`, `${setting}, variant: ${text}`, `${witness}-${variant}`, expectSetting]);
  }
  WINDOWS.push([`win-${variant}-witness`, `Witness, variant: ${text}`, null, expectWitness]);
  // NTFS keeps a removed directory link "delete pending" while the creator
  // still has it open, and refuses to move the directory back while the
  // creator writes through the link: the racer stalls during the creations.
  const windowsSetting = variant === "link" ? "INCONCLUSIVE" : expectSetting;
  WINDOWS.push([`win-${variant}-hold-perop`, `Handle per creation, variant: ${text}`, `win-${variant}-witness`, windowsSetting]);
}
// Probes cited as evidence in the report, with the asserted result.
const PROBES = {
  linux: [
    ["h-bind.probe-rm", { result: "EBUSY", directoryStillExists: true }],
    ["h-bind.probe-rm-content", { result: "EBUSY", directoryStillExists: true, contentStillExists: true }],
    ["d-sync-submount.probe-rm", { result: "EBUSY", directoryStillExists: true }],
    ["d-sync-submount.probe-rm-content", { result: "EBUSY", directoryStillExists: true, contentStillExists: true }],
    ["d-outbox.probe-server-vault", { result: "ENOENT" }],
    ["d-outbox.probe-server-outbox", { result: "ok" }],
    ["d-perms.probe-write", { result: "EACCES" }],
    ["d-ro.probe-write", { result: "EROFS" }],
  ],
  windows: [
    ["win-identity.selftest", { result: "ok", structSize: 52 }],
    ["win-probe-held.probe", { result: "EBUSY", directoryStillExists: true }],
    ["win-probe-held-content.probe", { result: "EBUSY", directoryStillExists: true, contentStillExists: true }],
  ],
};

const read = file => existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined;
const load = id => Object.fromEntries(["creator", "racer", "observer", "inventory"].map(kind => [kind, read(path.join(dir, `${id}.${kind}.json`))]));
const sum = object => Object.values(object ?? {}).reduce((a, b) => a + b, 0);

/** Racer counters at the start and the end of the creation window. */
function overlap(racer, creator) {
  const at = time => {
    let point = [time, 0, 0];
    for (const p of racer.series ?? []) { if (p[0] <= time) point = p; else break; }
    return point;
  };
  const start = at(creator.windowStartMs), end = at(creator.windowEndMs);
  return { attempts: end[1] - start[1], ok: end[2] - start[2], start, end };
}

const cache = new Map();
function classify(id, witness) {
  if (cache.has(id)) return cache.get(id);
  const data = load(id);
  const { creator, racer, observer, inventory } = data;
  const out = { ...data, reasons: [] };
  cache.set(id, out);
  if (!creator || !racer || !observer || !inventory) { out.verdict = "MISSING"; return out; }
  out.overlap = overlap(racer, creator);
  // Complete: every creation seen and placed. Also sufficient: no directory of
  // the chain ever moved (chainMoves 0) without overflow, since a creation can
  // then only land at the allowed path, even one the observer missed (a
  // directory recreated before the observer watched it again).
  out.observerComplete = !observer.overflow && ((observer.ambiguous === 0 && observer.observedCreations === creator.created) || observer.chainMoves === 0);
  const linkAttempts = creator.created + sum(creator.linkErrors);
  if (creator.identitySelfTest && creator.identitySelfTest.ok !== true) { out.verdict = "INVALID"; out.reasons.push("identity self-test failed"); return out; }
  if (observer.createdOutside > 0) { out.verdict = "DOES_NOT_PREVENT"; return out; }
  if (out.overlap.attempts < MIN_OVERLAP) { out.verdict = "INCONCLUSIVE"; out.reasons.push(`racer made ${out.overlap.attempts} attempts during the creations`); return out; }
  if (creator.created === 0) {
    const causes = Object.keys(creator.linkErrors ?? {});
    if (linkAttempts >= MIN_LINK_ATTEMPTS && causes.length === 1) { out.verdict = "BLOCKS_PUBLICATION"; out.cause = causes[0]; return out; }
    out.verdict = "INCONCLUSIVE"; out.reasons.push(`no note, ${linkAttempts} link attempts, causes ${causes.join(",") || "none"}`); return out;
  }
  if (!out.observerComplete) { out.verdict = "INCONCLUSIVE"; out.reasons.push(`observer incomplete (${observer.observedCreations}/${creator.created}, overflow ${observer.overflow}, ambiguous ${observer.ambiguous})`); return out; }
  if (!witness) {
    if (out.overlap.ok > 0 || (racer.ok > 0 && observer.chainMoves > 0)) { out.verdict = "NO_ESCAPE_OBSERVED"; return out; }
    out.verdict = "INCONCLUSIVE"; out.reasons.push("the racer changed nothing during the creations"); return out;
  }
  const w = classify(witness);
  if (creator.created < MIN_CREATED) { out.verdict = "INCONCLUSIVE"; out.reasons.push(`only ${creator.created} notes`); return out; }
  const strict = creator.checkAbsentOrDifferent === 0 && inventory.outside === 0;
  if (w.verdict === "NO_ESCAPE_OBSERVED") {
    out.verdict = "NOTHING_TO_PREVENT"; return out;
  }
  if (w.verdict !== "DOES_NOT_PREVENT") { out.verdict = "INCONCLUSIVE"; out.reasons.push(`witness ${witness} is ${w.verdict}`); return out; }
  const rate = w.observer.createdOutside / w.creator.created;
  out.chance = (1 - rate) ** creator.created;
  if (out.chance > MAX_CHANCE) { out.verdict = "INCONCLUSIVE"; out.reasons.push(`zero escapes by chance has probability ${out.chance.toFixed(4)}`); return out; }
  if (!strict) { out.verdict = "INCONCLUSIVE"; out.reasons.push("a note was absent at the check or outside at the end"); return out; }
  if (observer.orderCaveat && observer.chainMoves > 0) { out.verdict = "INCONCLUSIVE"; out.reasons.push(`${observer.chainMoves} chain moves: inotify order caveat`); return out; }
  out.verdict = "PREVENTS";
  return out;
}

const fmt = (value, fallback = "-") => value === undefined || value === null ? fallback : value;
const rows = [];
const verdicts = [];
let failed = false;
for (const [platform, list] of [["linux", LINUX], ["windows", WINDOWS]]) {
  if (scope !== "all" && scope !== platform) continue;
  for (const [id, mechanism, witness, expected, cause] of list) {
    const r = classify(id, witness);
    const ok = r.verdict === expected && (!cause || r.cause === cause);
    if (!ok) failed = true;
    const c = r.creator, o = r.observer;
    const errors = c ? [...Object.entries(c.stageErrors ?? {}).map(([k, v]) => `stage:${k}:${v}`), ...Object.entries(c.linkErrors ?? {}).map(([k, v]) => `${k}:${v}`)].join(" ") || "none" : "-";
    const verdictText = `**${r.verdict}${r.cause ? `:${r.cause}` : ""}**${ok ? "" : ` (expected ${expected}${cause ? `:${cause}` : ""})`}${r.reasons.length ? ` (${r.reasons.join("; ")})` : ""}`;
    rows.push(`| ${id} | ${mechanism} | ${witness ?? "-"} | ${verdictText} | ${c ? `${c.created}/${c.attempts}` : "-"} | ${fmt(o?.createdOutside)} | ${o ? `${o.observedCreations}${r.observerComplete ? "" : " (incomplete)"}` : "-"} | ${c ? `${c.checkAbsentOrDifferent} (${c.checkLocatedInside}/${c.checkLocatedOutside}/${c.checkUnlocated})` : "-"} | ${fmt(c?.chainChanged)} | ${errors} | ${r.overlap ? `${r.overlap.ok}/${r.overlap.attempts}` : "-"} | ${r.racer ? `${r.racer.ok}/${r.racer.attempts}` : "-"} | ${fmt(r.inventory?.outside)} |`);
    verdicts.push({ id, platform, witness, expected, cause, verdict: r.verdict, verdictCause: r.cause, ok, reasons: r.reasons,
      created: c?.created, attempts: c?.attempts, createdOutside: o?.createdOutside, observed: o?.observedCreations, chainMoves: o?.chainMoves,
      checkAbsentOrDifferent: c?.checkAbsentOrDifferent, overlap: r.overlap && { attempts: r.overlap.attempts, ok: r.overlap.ok }, chance: r.chance });
  }
}
const probeRows = [];
for (const [platform, list] of Object.entries(PROBES)) {
  if (scope !== "all" && scope !== platform) continue;
  for (const [file, expected] of list) {
    const probe = read(path.join(dir, `${file}.json`));
    const mismatches = probe ? Object.entries(expected).filter(([k, v]) => probe[k] !== v).map(([k, v]) => `${k}=${probe[k]} (expected ${v})`) : ["missing"];
    if (mismatches.length) failed = true;
    probeRows.push(`| ${file} | ${probe ? Object.entries(expected).map(([k]) => `${k}=${probe[k]}`).join(", ") : "-"} | ${mismatches.length ? `**MISMATCH** ${mismatches.join(", ")}` : "ok"} |`);
  }
}
const text = [
  `### Write-perimeter race (${scope})`, "",
  "Created outside: notes the independent observer saw created while their directory was outside the allowed path.",
  "Absent/different at check: the creator's own check right after the link (located inside / outside / unknown at search time); descriptive only.", "",
  "| Scenario | Mechanism | Witness | Verdict | Created/attempts | Created outside (observer) | Observed creations | Absent/different at check (in/out/unknown) | Chain changed | Creation errors | Racer ok/attempts during creations | Racer ok/attempts total | Outside at end |",
  "|---|---|---|---|---|---|---|---|---|---|---|---|---|", ...rows, "",
  "| Probe | Result | Assertion |", "|---|---|---|", ...probeRows, "",
].join("\n");
console.log(text);
if (summary) appendFileSync(summary, text + "\n");
writeFileSync(path.join(dir, `verdicts-${scope}.json`), JSON.stringify(verdicts, null, 2));
if (failed) { console.error("A verdict or a probe differs from the documented claim."); process.exit(1); }
