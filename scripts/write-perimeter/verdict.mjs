#!/usr/bin/env node
// Reads the race results and classifies every mechanism.
//   PREVENTS            no note outside the allowed directory, the directory
//                       chain never changed during a creation, enough notes
//                       were created, and the paired witness (same topology
//                       without the mechanism) did put notes outside.
//   DOES_NOT_PREVENT    at least one created note was observed outside.
//   BLOCKS_PUBLICATION  (almost) no note could be created at all.
//   INCONCLUSIVE        anything else (too few attempts, silent witness...).
// The expected verdicts below are the claims of docs/write-perimeter-prevention.md;
// the script exits 1 when a result disagrees, so CI fails on a changed claim.
//   node verdict.mjs <results-dir> [linux|windows|all] [summary.md]
import { existsSync, readFileSync, appendFileSync } from "node:fs";
import path from "node:path";

const [dir, scope = "all", summary] = process.argv.slice(2);
const SCENARIOS = [
  // id, platform, mechanism, witness, expected
  ["h-witness", "linux", "Witness: no mechanism (host namespace)", null, "DOES_NOT_PREVENT"],
  ["h-bind", "linux", "Bind mount of Agents on itself, same namespace, stage inside Agents", "h-witness", "PREVENTS"],
  ["h-bind-extstage", "linux", "Bind mount, same namespace, stage outside Agents (#338 private stage)", "h-witness", "BLOCKS_PUBLICATION"],
  ["h-bind-nested", "linux", "Bind mount on Team/Agents, parent Team renamed", "h-witness", "DOES_NOT_PREVENT"],
  ["d-witness", "linux", "Witness: two plain containers", null, "DOES_NOT_PREVENT"],
  ["d-same-ns-bind", "linux", "One container, Agents bind-mounted on itself", "d-witness", "PREVENTS"],
  ["d-server-bind", "linux", "Two containers, bind mount only in the server namespace", "d-witness", "DOES_NOT_PREVENT"],
  ["d-sync-submount", "linux", "Two containers, Agents is a separate volume mount in the sync container", "d-witness", "PREVENTS"],
  ["d-sync-submount-nested", "linux", "Sync-container submount on Team/Agents, parent Team renamed", "d-witness", "DOES_NOT_PREVENT"],
  ["d-submount-both", "linux", "Submount in both containers, server stage outside it", "d-witness", "BLOCKS_PUBLICATION"],
  ["d-outbox-publisher", "linux", "Separate write space: publisher vs plain sync container", "d-witness", "DOES_NOT_PREVENT"],
  ["d-outbox-publisher-submount", "linux", "Separate write space: publisher vs sync container with Agents submount", "d-outbox-publisher", "PREVENTS"],
  ["d-perms", "linux", "Unix permissions: only Agents writable by the server user", "d-witness", "DOES_NOT_PREVENT"],
  ["d-ro", "linux", "Vault read-only in the server, Agents read-write submount", "d-witness", "DOES_NOT_PREVENT"],
  ["win-witness", "windows", "Witness: no handle", null, "DOES_NOT_PREVENT"],
  ["win-hold-perop", "windows", "Handle without FILE_SHARE_DELETE on Agents, held per creation", "win-witness", "PREVENTS"],
  ["win-hold-perop-sharedelete", "windows", "Control: same handle WITH FILE_SHARE_DELETE", "win-witness", "DOES_NOT_PREVENT"],
  ["win-hold-persistent", "windows", "Handle without FILE_SHARE_DELETE held for the whole run", "win-witness", "PREVENTS"],
  ["win-nested-witness", "windows", "Witness: Team/Agents, parent Team renamed", null, "DOES_NOT_PREVENT"],
  ["win-nested-hold-leaf", "windows", "Handle on the leaf Team/Agents, parent Team renamed", "win-nested-witness", "PREVENTS"],
  ["win-nested-hold-chain", "windows", "Handles on Team and Team/Agents, parent Team renamed", "win-nested-witness", "PREVENTS"],
];

const read = file => existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined;
const load = id => ({ creator: read(path.join(dir, `${id}.creator.json`)), racer: read(path.join(dir, `${id}.racer.json`)) });

function classify(id, witness) {
  const { creator, racer } = load(id);
  if (!creator || !racer) return { verdict: "MISSING" };
  const minimum = Math.max(20, Math.floor(creator.attempts * 0.005));
  let verdict;
  if (creator.displaced > 0) verdict = "DOES_NOT_PREVENT";
  else if (creator.created < minimum) verdict = "BLOCKS_PUBLICATION";
  else if (creator.chainChanged === 0 && racer.attempts >= 50) {
    const control = witness ? load(witness).creator : undefined;
    verdict = !witness || (control && control.displaced > 0) ? "PREVENTS" : "INCONCLUSIVE";
  } else verdict = "INCONCLUSIVE";
  return { verdict, creator, racer };
}

const rows = [];
let failed = false;
for (const [id, platform, mechanism, witness, expected] of SCENARIOS) {
  if (scope !== "all" && scope !== platform) continue;
  const { verdict, creator, racer } = classify(id, witness);
  const ok = verdict === expected;
  if (!ok) failed = true;
  const errors = racer ? Object.entries(racer.errors).map(([k, v]) => `${k}:${v}`).join(" ") || "none" : "-";
  const linkErrors = creator ? [...Object.entries(creator.stageErrors ?? {}).map(([k, v]) => `stage:${k}:${v}`), ...Object.entries(creator.linkErrors).map(([k, v]) => `${k}:${v}`)].join(" ") || "none" : "-";
  rows.push(`| ${id} | ${mechanism} | **${verdict}**${ok ? "" : ` (expected ${expected})`} | ${witness ?? "-"} | ${creator ? `${creator.created}/${creator.attempts}` : "-"} | ${creator?.displaced ?? "-"} | ${creator?.chainChanged ?? "-"} | ${linkErrors} | ${racer ? `${racer.renamed}/${racer.attempts}` : "-"} | ${errors} |`);
}
const probes = [];
for (const file of ["h-bind.probe-rm.json", "d-sync-submount.probe-rm.json", "win-probe-held.probe.json",
  "d-outbox.probe-server-vault.json", "d-outbox.probe-server-outbox.json", "d-perms.probe-write.json", "d-ro.probe-write.json"]) {
  const probe = read(path.join(dir, file));
  if (probe) probes.push(`| ${file.replace(/\.json$/u, "")} | ${probe.probe} | ${probe.result}${probe.directoryStillExists === undefined ? "" : `, directory still exists: ${probe.directoryStillExists}`} |`);
}
const text = [
  `### Write-perimeter race (${scope})`, "",
  "| Scenario | Mechanism | Verdict | Witness | Created/attempts | Notes outside | Chain changed | Creation errors | Racer renames ok/attempts | Racer errors |",
  "|---|---|---|---|---|---|---|---|---|---|", ...rows, "",
  "| Probe | Kind | Result |", "|---|---|---|", ...probes, "",
].join("\n");
console.log(text);
if (summary) appendFileSync(summary, text + "\n");
if (failed) { console.error("A verdict differs from the documented claim."); process.exit(1); }
