import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Tranche 14 mutations. Run after the build in an isolated checkout. Each
// mutation edits compiled files only, runs the sections that should catch it,
// and restores the exact original bytes in finally.
// Usage: node scripts/mutate-headless-markdown-recovery.mjs [name...]
const root = fileURLToPath(new URL("../", import.meta.url));
const dist = file => `dist/services/operations/${file}.js`;
const publication = dist("headlessMarkdownPublication");
const planner = dist("headlessMarkdownPlanner");
const journal = dist("headlessOperationJournal");
const policy = dist("headlessMarkdownPlanPolicy");
const revert = dist("headlessMarkdownRevert");
const transaction = dist("vaultImageTransaction");
const recovery = "scripts/test-headless-markdown-recovery.mjs";
const images = "scripts/test-vault-image-transaction.mjs";
const exchangeOnly = process.platform === "win32";
// [name, file(s), search(es), replacement(s), test, sections, needs an atomic exchange]
const cases = [
  ["status-resumes-publication", planner, "            return this.outcome(await this.authority.lock.run({\n                kind: \"reconcile-publication\"",
    "            if (hold) return this.recover(plan);\n            return this.outcome(await this.authority.lock.run({\n                kind: \"reconcile-publication\"", recovery, "crashes"],
  ["status-abandons-resumable", planner, "abandonUnstarted: abandonUnstarted && !hold,\n                ...(hold ? { hold } : {}),",
    "abandonUnstarted: abandonUnstarted,", recovery, "crashes"],
  ["dispatch-not-recorded", publication, "journal.transaction(tx => tx.markDispatched(applying.id));", "void 0;", recovery, "crashes"],
  ["resume-after-dispatch", publication, "if (dispatch !== \"unsent\" || !command.resume)", "if (!command.resume)", recovery, "crashes"],
  ["not-published-without-proof", publication, "if (untouched && tracked === \"unsent\") {", "if (untouched) {", recovery, "crashes"],
  ["resume-skips-lock-admission", publication,
    "throw atomicExchangeUnavailable();\n        admitted = await admit(context, command, true);\n        if (control.cancelled())\n            throw overdue();\n    }\n    catch (error) {\n        const reason = reasonOf(error, \"publication_not_started\");",
    "throw atomicExchangeUnavailable();\n        admitted = await admit(context, { ...command, sync: { ...command.sync, fingerprint: (await readHeadlessSyncWriteVerdict(context.root, command.sync.file, command.sync.maximumAge)).receiptFingerprint } }, true);\n        if (control.cancelled())\n            throw overdue();\n    }\n    catch (error) {\n        const reason = reasonOf(error, \"publication_not_started\");",
    recovery, "resume-refusals"],
  ["confirmation-any-digest", journal, "current.afterSha256 !== observedSha256 || ", "", recovery, "confirmation"],
  ["recover-confirms-without-bytes", publication, "tx.confirmPublication(row.id, observed)", "tx.confirmPublication(row.id, publication.afterSha256)", recovery, "crashes"],
  ["revert-overwrites-external", planner, "if (basis.sha256 !== published) {", "if (false) {", recovery, "external"],
  ["removal-unverified", publication,
    "if (!moved || moved.identity !== command.expectedIdentity || moved.digest !== command.expectedBefore || moved.nlink !== 1n) {",
    "if (!moved) {", recovery, "external"],
  ["removal-not-rolled-back", publication, "            if (moved)\n                move(stage, target);", "", recovery, "external"],
  ["witness-not-recorded", publication, "if (!tracked || !observed || observed.nlink !== 1n)", "if (true)", recovery, "witness"],
  ["witness-deleted", publication, "        const left = await inspect(stage, command.relativePath).catch(() => undefined);",
    "        await rm(stage).catch(() => {});\n        const left = await inspect(stage, command.relativePath).catch(() => undefined);", recovery, "witness"],
  ["revert-unverified-source", revert, "if (source.status !== \"committed\") {", "if (false) {", recovery, "revert"],
  ["recover-exposed-without-opt-in", policy, "return config.headlessMarkdownRecovery && publicationFamilies().length > 0;",
    "return publicationFamilies().length > 0;", recovery, "inert", true],
  ["revert-exposed-without-opt-in", policy, "return config.headlessMarkdownRevert && publicationFamilies().length > 0;",
    "return publicationFamilies().length > 0;", recovery, "inert"],
  ["dispatch-tracked-without-opt-in", planner, "...(headlessMarkdownRecoveryEnabled() ? { recovery: true } : {}),", "recovery: true,", recovery, "inert"],
  ["revert-image-without-opt-in", planner, "...(config.headlessMarkdownRevert && source &&", "...(source &&", recovery, "inert", true],
  ["transaction-cas-skipped", transaction, "if (row.edits.some((edit, index) => !matches(states[index], edit.before))) {", "if (false) {", images, ""],
  ["transaction-inverse-wrong", transaction, "before: bytesOf(edit.after), after: bytesOf(edit.before)", "before: bytesOf(edit.before), after: bytesOf(edit.after)", images, ""],
  ["transaction-redispatch-without-cas", transaction, "if (originalMatches(current) && (edit.after ? preparedMatches(staged) : !staged)) {",
    "if ((edit.after ? preparedMatches(staged) : !staged)) {", images, ""],
];
const only = process.argv.slice(2);
const results = [];
for (const [name, file, search, replacement, test, sections, needsExchange] of cases) {
  if (only.length && !only.includes(name)) continue;
  if (needsExchange && exchangeOnly) { results.push([name, "not applicable (no atomic exchange)"]); console.log(`${name}: n/a`); continue; }
  const target = path.join(root, file);
  const original = readFileSync(target, "utf8");
  try {
    if (!original.includes(search)) throw new Error(`${name}: anchor not found in ${file}`);
    writeFileSync(target, original.replace(search, replacement));
    const args = [test, ...(sections ? [`--only=${sections}`] : [])];
    const run = spawnSync(process.execPath, args, { cwd: root, encoding: "utf8", timeout: 30 * 60_000 });
    const failure = (run.stdout ?? "").split(/\r?\n/u).find(line => line.startsWith("FAIL")) ?? `exit ${run.status}`;
    results.push([name, run.status === 0 ? "SURVIVED" : "killed: " + failure.slice(0, 200)]);
  } finally { writeFileSync(target, original); }
  console.log(`${name}: ${results.at(-1)[1]}`);
}
console.log(JSON.stringify(results, null, 1));
if (results.some(([, outcome]) => outcome === "SURVIVED")) process.exitCode = 1;
