import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

// Run after npm run build in an isolated worktree. The compiled file is
// restored byte-for-byte before moving on to the next assertion.
const root = fileURLToPath(new URL("../", import.meta.url));

const supervisor = "dist/services/operations/headlessWriteAuthority.js";
const worker = "dist/services/operations/headlessWriteAuthorityWorker.js";
const effect = "dist/services/operations/filesystemWriteEffect.js";
const journal = "dist/services/operations/headlessOperationJournal.js";
const cases = [
  ["first-deadline-kills", supervisor, 'if (child.connected)', 'if (child.kill("SIGKILL"), child.connected)', /the first deadline never kills/u],
  ["kill-without-before-image", supervisor, "forceDue && prepared && !result", "forceDue && !result", /force requires durable recovery data/u],
  ["discard-late-result", supervisor, /let forceDue = false;[\s\S]*?result = incoming;/u, block => block.replace("let forceDue = false;", "let forceDue = false; let cancelled = false;").replace("if (child.connected)", "if (cancelled = true, child.connected)").replace("result = incoming;", "if (cancelled) return; result = incoming;"), /Check the operation journal before retrying/u],
  ["no-lost-result-reconciliation", supervisor, "if (prepared) {", "if (false) {", /Check the operation journal before retrying/u],
  ["allow-arbitrary-command", effect, 'if ((command.kind !== "replace"', 'if (command.kind === "arbitrary-handler") return { operationId: command.operationId, phase: "committed" }; if ((command.kind !== "replace"', /worker only accepts fixed commands/u],
  ["ignore-vault-root-binding", effect, /^.*assertVaultBinding\((?:context\.root, context\.binding|root, binding)\);\r?\n/gmu, "",
    /a replaced vault root must refuse the sealed command/u],
  ["no-before-image", journal, "tx.prepareWrite(row, image)", "tx.claim(row)", /reading 'relativePath'/u],
  ["accept-corrupt-image", effect, /row\.payload\.planDigest !== operationDigest\(\["replace", image\.relativePath, digest\(image\.before\), digest\(image\.after\)\]\)/u, "false", /recovery must close a corrupt image/u],
  ["unverified-abandon", effect, "if (expected !== undefined && expected !== from)", "if (false)", /Missing expected rejection/u],
  ["review-r1-no-pre-rename-check", effect, "async () => { await verify(from); await cancel(); }", "async () => { await cancel(); }", /pre-rename comparison must preserve the intervening edit/u],
  ["review-r3-ignore-disconnect", worker, 'process.once("disconnect", () => { cancelled = true; });', "", /IPC disconnect must cancel/u, "--disconnect-only"],
  ["orphan-stage", effect, "await clearStage(stage, image.relativePath, written);", "await Promise.resolve();", /cooperation cleans the staged file/u],
  ["omit-blocking-path", effect, 'filePath: name', 'filePath: undefined', /The validation function is expected to return/u],
  ["unreadable-image-strands-reservation", effect, /if \(!journal\.discardCorruptRecovery\(row\.id, error\)\)\s+throw error;/u, "throw error;", /The headless journal is blocked at .*images\.sqlite/u],
  ["missing-backup-strands-reservation", effect, 'return settle(journal, row, "conflict", missingImage);', 'throw changed();', /file does not match the verified state/u],
  ["review-v3-rewrite-after-publication", effect, 'disposition === "finish" || (disposition === undefined && from === digest(image.after))', 'disposition === "finish"', /automatic recovery preserves a published replacement/u],
  ["review-v4-ignore-env-sync-root", supervisor, '|| knownRoots.some(folder => {', '|| [].some(folder => {', /environment sync root must be rejected/u],
  ["review-v5-ignore-named-sync-roots", supervisor, String.raw`dropbox(?: \(.+\))?|google drive|icloud drive|iclouddrive`, 'fixture-unused', /known provider root must be rejected/u],
  ["review-r2-extend-admission-marker", worker, 'until: Date.now() + request.holdMs', 'until: Date.now() + request.holdMs * 10', /owner admission marker tracks/u, "--disconnect-only"],
  ["review-r4-leave-private-payload", journal, 'PRAGMA recovery.secure_delete = ON;', 'PRAGMA recovery.secure_delete = OFF;', /secure deletion removes the private payload/u],
  ["review-r5-unbounded-private-file", journal, 'PRAGMA recovery.max_page_count = ${Math.floor(5 * 1024 * 1024 / recoveryPageSize)};', '', /private image growth stops/u],
  ["unproven-refusal-always-unmarked", effect, "mutationMayHaveApplied: mayHaveApplied", "mutationMayHaveApplied: false", /the unproven recovery refusal must report/u],
  ["unproven-refusal-always-marked", effect, "mutationMayHaveApplied: mayHaveApplied", "mutationMayHaveApplied: true", /the unproven recovery refusal must report/u],
  ["unproven-refusal-marked-branch-false", effect, "recoveryUnproven(image, true)", "recoveryUnproven(image, false)", /the unproven recovery refusal must report/u],
  ["unproven-refusal-unmarked-branch-true", effect, "recoveryUnproven(image, false)", "recoveryUnproven(image, true)", /the unproven recovery refusal must report/u],
  ["staged-mark-main-not-extra", journal, "PRAGMA synchronous = EXTRA;", "PRAGMA synchronous = FULL;", /the staged mark's commit must sync the directory/u],
  ["staged-mark-recovery-not-extra", journal, "PRAGMA recovery.synchronous = EXTRA;", "PRAGMA recovery.synchronous = FULL;", /the staged mark's commit must sync the directory/u],
  ["grow-over-eight-mib", journal, "PRAGMA max_page_count = ${maximumPages};", "PRAGMA busy_timeout = 5000;", /journal growth must stop at 8 MiB/u],
  ["overdue-reported-as-busy", worker, "if (Date.now() >= owner.until)", "if (false)", /headless vault lock is busy/u],
  ["accept-hard-linked-lock", worker, "entry.nlink !== 1", "false", /lock is not an ordinary file/u],
  ["review-w1-discard-without-proof", journal, 'if (typeof check !== "string" || check === "ok")\n                        return false;',
    "", /metadata corruption must not discard a healthy image database/u],
  ["review-w2-discard-on-transient-error", journal, "[11, 26].includes((error?.errcode ?? 0) % 256)", "true",
    /a transient SQLite lock must not discard a healthy image database/u],
  ["review-w3-discard-unsafe-sidecar", journal, /if \(!item\.isFile\(\) \|\| item\.nlink !== 1\) \{\s+throw recoveryBlocked\(file,[^\n]+\n\s*\}/u, "",
    /unsafe SQLite sidecars must be preserved/u],
  ["review-w4-settle-lost-image-as-abandoned", effect, 'return settle(journal, row, "conflict", missingImage);',
    'return settle(journal, row, "abandoned", missingImage);', /Expected values to be strictly equal:[\s\S]*abandoned[\s\S]*conflict/u],
  ["review-w5-write-after-lost-image", effect, "if (recovered.reason === missingImage) {", "if (false) {",
    /new apply must refuse after detecting a lost image/u],
  ["review-w6-open-images-during-admission", effect, /return \{ row: tx\.read\(command\.operationId\), pending: pendingId \? tx\.read\(pendingId\) : undefined \};\s*\}\);/u,
    "return { row: tx.read(command.operationId), pending: pendingId ? tx.read(pendingId) : undefined }; }, true);",
    /The headless journal is blocked at .*images\.sqlite/u],
  ["review-w7-allow-hard-linked-note", effect, "if (stat.nlink !== 1)", "if (false)",
    /The validation function is expected to return/u],
];
const selected = cases.filter(([name]) => process.argv.length <= 2 || process.argv.slice(2).includes(name));
if (!selected.length) throw new Error("No matching mutation");
let killed = 0;
for (const [name, file, before, after, expected, focus] of selected) {
  const target = path.join(root, file);
  const bytes = readFileSync(target);
  const original = bytes.toString("utf8");
  const changed = original.replace(before, after);
  if (changed === original) throw new Error("Mutation anchor missing for " + name);
  let result;
  try {
    writeFileSync(target, changed, "utf8");
    const args = ["scripts/test-headless-filesystem-authority.mjs", "--effects-only"];
    if (focus) args.push(focus);
    result = spawnSync(process.execPath, args, { cwd: root, encoding: "utf8", timeout: 180_000 });
  } finally {
    writeFileSync(target, bytes);
  }
  const output = (result.stdout ?? "") + "\n" + (result.stderr ?? "");
  if (!result.error && result.status !== null && result.status !== 0 && expected.test(output)) {
    console.log("KILLED " + name);
    killed++;
  } else {
    console.error("UNPROVEN " + name + "\n" + (result.error ?? "") + "\n" + output.slice(-3500));
  }
}
console.log(killed + "/" + selected.length + " mutations killed");
process.exitCode = killed === selected.length ? 0 : 1;
