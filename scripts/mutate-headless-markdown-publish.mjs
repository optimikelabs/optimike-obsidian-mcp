import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Run after the build in an isolated checkout. Each mutation edits compiled
// files only, runs the sections that should catch it, and restores the exact
// original bytes in finally. Usage: node scripts/mutate-headless-markdown-publish.mjs [name...]
const root = fileURLToPath(new URL("../", import.meta.url));
const publication = "dist/services/operations/headlessMarkdownPublication.js";
const planner = "dist/services/operations/headlessMarkdownPlanner.js";
const policy = "dist/services/operations/headlessMarkdownPlanPolicy.js";
const journal = "dist/services/operations/headlessOperationJournal.js";
const replacementOnly = process.platform === "win32";
const intentLate = `await pauseAt("after_exchange");
    journal.transaction(tx => tx.recordPublicationIntent(applying.id, { path: command.relativePath, kind: create ? "create" : "replace", beforeSha256: command.expectedBefore, afterSha256: after }));`;
const cases = [
  ["non-atomic-exchange", publication, [
    "            exchange(admitted.target, stage);",
    "        if (!displaced || displaced.digest !== command.expectedBefore) {",
  ], [
    "            await (await import(\"node:fs/promises\")).rename(stage, admitted.target);",
    "        if (false) {",
  ], "lastminute", true],
  ["cas-ignored-under-lock", publication, "current.digest !== command.expectedBefore || ", "", "lastminute", true],
  ["sync-not-rechecked-under-lock", publication,
    "if (verdict.refusal || !verdict.receiptFingerprint || verdict.receiptFingerprint !== command.sync.fingerprint) {", "if (false) {",
    "refusals,lastminute"],
  ["renewed-receipt-accepted-under-lock", publication, " || verdict.receiptFingerprint !== command.sync.fingerprint", "", "refusals"],
  ["intent-after-effect", [journal, publication], ["        if (publication)\n            this.recordPublicationIntent(row.id, publication);", 'await pauseAt("after_exchange");'],
    ["", intentLate], "crashes"],
  ["never-published-after-recovery", publication, '"unconfirmed", untouched ? PUBLICATION_UNCONFIRMED', 'untouched ? "not_published" : "unconfirmed", untouched ? PUBLICATION_UNCONFIRMED', "crashes"],
  ["never-published-after-readback", publication, 'settle(journal, applying, "conflict", "unconfirmed", PUBLICATION_UNCONFIRMED)',
    'settle(journal, applying, "conflict", "not_published", PUBLICATION_UNCONFIRMED)', "lastminute"],
  ["never-published-after-rollback", publication, '"unconfirmed", "headless_exchange_rolled_back"', '"not_published", "headless_exchange_rolled_back"', "lastminute", true],
  ["committed-without-readback", publication,
    "if (!published || published.digest !== after || published.identity !== stagedIdentity || published.nlink !== 1n) {", "if (false) {", "lastminute"],
  ["unconfirmed-reported-committed", planner, 'return { status: "failed", reason: publication === "published"', 'return { status: "committed", reason: publication === "published"', "crashes,lastminute"],
  ["seal-refusal-ignored", planner, '        if ("refusal" in checked)\n            return checked;\n        const seal', "        const seal", "refusals"],
  ["worker-root-check-removed", publication, /async function admit\([\s\S]*?\n\}\n/u,
    block => block.replaceAll("assertVaultBinding(context.root, context.binding);", ""), "refusals"],
  ["hard-link-accepted", [publication, planner], [/[\s\S]+/u, /[\s\S]+/u],
    [text => text.replaceAll("nlink !== 1n", "false"), text => text.replaceAll("nlink !== 1n", "false")], "refusals", true],
  ["collision-accepted-under-lock", publication, 'throw name === segment ? refused("headless_create_target_exists", "The create target already exists.")\n                    : refused(PATH_NORMALIZATION_COLLISION, "A sibling uses this vault path identity.");',
    'if (name === segment) throw refused("headless_create_target_exists", "The create target already exists.");', "refusals"],
  ["create-overwrites", publication, "            await link(stage, admitted.target);", "            await (await import(\"node:fs/promises\")).rename(stage, admitted.target);", "lastminute"],
  ["protected-recheck-removed", planner, '                if (!isDeepStrictEqual(entries(before), entries(after)))\n                    return { refusal: "protected_field" };', "", "refusals"],
  ["apply-exposed-without-opt-in", policy, "config.headlessMarkdownApplyFamilies.includes(family)", "true", "inert"],
  ["readonly-policy-ignored", policy, 'config.mcpWriteMode !== "guarded"', "false", "inert,refusals"],
];
const only = process.argv.slice(2);
const results = [];
for (const [name, files, searches, replacements, sections, replacement] of cases) {
  if (only.length && !only.includes(name)) continue;
  if (replacement && replacementOnly) { results.push([name, "not applicable (no atomic exchange)"]); continue; }
  const targets = [files].flat();
  const finds = [searches].flat();
  const replaces = typeof replacements === "function" ? [replacements] : [replacements].flat();
  const originals = new Map(targets.map(file => [file, readFileSync(path.join(root, file), "utf8")]));
  try {
    finds.forEach((search, index) => {
      const file = targets[Math.min(index, targets.length - 1)];
      const current = readFileSync(path.join(root, file), "utf8");
      const found = typeof search === "string" ? current.includes(search) : search.test(current);
      if (!found) throw new Error(`${name}: anchor not found in ${file}`);
      writeFileSync(path.join(root, file), current.replace(search, replaces[index]));
    });
    const run = spawnSync(process.execPath, ["scripts/test-headless-markdown-publish.mjs", `--only=${sections}`, "--trials=1"],
      { cwd: root, encoding: "utf8", timeout: 20 * 60_000 });
    const failure = (run.stdout ?? "").split(/\r?\n/u).find(line => line.startsWith("FAIL")) ?? `exit ${run.status}`;
    results.push([name, run.status === 0 ? "SURVIVED" : "killed: " + failure.slice(0, 220)]);
  } finally {
    for (const [file, bytes] of originals) writeFileSync(path.join(root, file), bytes);
  }
  console.log(`${name}: ${results.at(-1)[1]}`);
}
console.log(JSON.stringify(results, null, 1));
if (results.some(([, outcome]) => outcome === "SURVIVED")) process.exitCode = 1;
