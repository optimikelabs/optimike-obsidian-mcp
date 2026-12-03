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
const applyModule = dist("headlessMarkdownApply");
const recovery = "scripts/test-headless-markdown-recovery.mjs";
const exchangeOnly = process.platform === "win32";
// [name, file, search(es), replacement(s), test, sections, needs an atomic exchange]
const cases = [
  ["status-resumes-publication", planner, "            return this.outcome(await this.authority.lock.run({\n                kind: \"reconcile-publication\"",
    "            if (hold) return this.recover(plan);\n            return this.outcome(await this.authority.lock.run({\n                kind: \"reconcile-publication\"", recovery, "crashes --points=after_intent,after_dispatch,after_exchange"],
  ["status-abandons-resumable", planner, "abandonUnstarted: abandonUnstarted && !hold,\n                ...(hold ? { hold } : {}),",
    "abandonUnstarted: abandonUnstarted,", recovery, "crashes --points=after_intent,after_dispatch,after_exchange"],
  ["dispatch-not-recorded", publication, "journal.transaction(tx => tx.markDispatched(applying.id));", "void 0;", recovery, "crashes --points=after_intent,after_dispatch,after_exchange"],
  ["resume-after-dispatch", publication, "dispatch !== \"unsent\" || !command.resume", "!command.resume", recovery, "crashes --points=after_intent,after_dispatch,after_exchange"],
  ["not-published-without-proof", publication, "if (tracked === \"unsent\") {", "if (tracked !== undefined) {", recovery, "crashes --points=after_intent,after_dispatch,after_exchange"],
  ["confirmation-any-digest", journal, "current.afterSha256 !== observedSha256 || ", "", recovery, "confirmation"],
  ["recover-confirms-without-bytes", publication, "tx.confirmPublication(row.id, observed, true)", "tx.confirmPublication(row.id, publication.afterSha256, true)", recovery, "confirmation", true],
  ["revert-overwrites-external", planner, "if (basis.sha256 !== published) {", "if (false) {", recovery, "external"],
  ["removal-unverified", publication,
    "if (!moved || moved.identity !== command.expectedIdentity || moved.digest !== command.expectedBefore || moved.nlink !== 1n) {",
    "if (!moved) {", recovery, "external"],
  ["removal-not-rolled-back", publication, "            if (moved)\n                move(stage, target);", "", recovery, "external"],
  ["witness-not-recorded", publication, "if (!tracked || !observed || !/^[0-9a-f]{64}$/u.test(observed.digest))", "if (true)", recovery, "witness"],
  ["witness-deleted", publication, "        const left = await inspect(stage, command.relativePath).catch(() => undefined);",
    "        await rm(stage).catch(() => {});\n        const left = await inspect(stage, command.relativePath).catch(() => undefined);", recovery, "witness"],
  ["revert-identity-unchecked", planner,
    "if (intent?.state !== \"published\" || !usableIdentity(intent.stageIdentity) || intent.stageIdentity !== basis.identity) {", "if (false) {",
    recovery, "identity"],
  ["status-settles-under-hold", publication, "        if (hold)\n            return { operationId, phase: \"idle\" };\n", "", recovery,
    "crashes --points=after_stage"],
  ["displaced-not-restored", publication, "                    nativeRenameNoReplace()?.(stage, target);", "                    void 0;", recovery, "displaced"],
  // Equivalent since the shared quarantine: the recheck refuses the same foreign
  // file and links it back under its name, so the observable outcome is unchanged.
  ["resume-clears-foreign-stage", publication, "if (leftover && (command.bytes === null || !ownStageBytes(leftover, publication.stageIdentity, command.bytes))) {",
    "if (leftover && command.bytes === null) {", recovery, "foreign"],
  ["any-unrecorded-stage-is-ours", publication, ": entry.bytes?.byteLength === 0;", ": true;", recovery, "foreign,window"],
  // The quarantine is the shared #311 helper: its rechecks are mutated by the tranche 13 runner;
  // here they must also hold on the tranche 14 paths.
  ["shared-quarantine-recheck-skipped", publication, "return Boolean(observed && observed.identity === checked && expected(observed));", "return true;", recovery, "window"],
  // The moved note of a removal, stopped in quarantine, must be judged ours and removed.
  ["parked-removal-not-ours", publication, "return ownStage !== null && found.identity === ownStage && found.nlink === 1n && found.digest",
    "return false && ownStage !== null && found.identity === ownStage && found.nlink === 1n && found.digest", recovery, "parked"],
  // A note written in place after the move keeps its identity: only the digest sees it.
  ["removal-ignores-digest", publication,
    "found.nlink === 1n && found.digest === publication.beforeSha256\n                ? observed => observed.nlink === 1n && observed.identity === ownStage && observed.digest === publication.beforeSha256",
    "found.nlink === 1n\n                ? observed => observed.nlink === 1n && observed.identity === ownStage", recovery, "parked"],
  // The plan is authorized without content, the apply with the real bytes.
  ["revert-apply-unauthorized", revert, "        if (row.status === \"planned\")\n            this.authorize(\"apply\", row, row.headlessMarkdown.revert === \"absence\");\n",
    "", recovery, "policy"],
  // The source seal recheck also covers the retained image: both checks are removed together.
  ["revert-before-image-unchecked", planner, ["if (sourceDigest !== this.sealDigest(sourceSeal, source.afterSha256)) {", "hash(restored) !== origin.basis.sha256"],
    ["if (false) {", "false"], recovery, "policy"],
  // Second independent review: each case of the "review2" section.
  ["quarantine-witness-refused", journal, "\.(?:tmp|quarantine)$/u.test(witness.name)", "\.tmp$/u.test(witness.name)", recovery, "review2"],
  ["parked-same-identity-any", publication,
    ["if (parked && witness && parked.identity === witness.identity) {",
      "async () => (await inspect(stage, image.relativePath).catch(() => undefined))?.identity === linked)"],
    ["if (parked && witness) {", "async () => true)"], recovery, "review2"],
  ["parked-recheck-skipped", publication, "return Boolean(recheck && recheck.identity === parkedIdentity && expected(recheck));",
    "return Boolean(recheck);", recovery, "review2"],
  ["removal-ours-without-identity", publication,
    "found.identity === ownStage && found.nlink === 1n && found.digest === publication.beforeSha256\n                ? observed => observed.nlink === 1n && observed.identity === ownStage && observed.digest",
    "found.nlink === 1n && found.digest === publication.beforeSha256\n                ? observed => observed.nlink === 1n && observed.digest", recovery, "review2"],
  ["multi-link-witness-unrecorded", publication, "if (!tracked || !observed || !/^[0-9a-f]{64}$/u.test(observed.digest))",
    "if (!tracked || !observed || observed.nlink !== 1n)", recovery, "review2"],
  ["foreign-stage-unrecorded-after-removal", publication, "undefined, expected ? undefined : keep);", "undefined, undefined);", recovery, "review2"],
  ["apply-bypasses-hold", applyModule, "return reconcileHeadlessMarkdown(journal, planner, plan, recovery);",
    "return reconcileHeadlessMarkdown(journal, planner, plan);", recovery, "review2"],
  ["source-seal-unchecked", planner, "if (sourceDigest !== this.sealDigest(sourceSeal, source.afterSha256)) {", "if (false) {", recovery, "review2"],
  ["revert-unverified-source", revert, "if (source.status !== \"committed\") {", "if (false) {", recovery, "revert"],
  ["recover-exposed-without-opt-in", policy, "return config.headlessMarkdownRecovery && publicationFamilies().length > 0;",
    "return publicationFamilies().length > 0;", recovery, "inert", true],
  ["revert-exposed-without-opt-in", policy, "return config.headlessMarkdownRevert && publicationFamilies().length > 0;",
    "return publicationFamilies().length > 0;", recovery, "inert"],
  ["dispatch-tracked-without-opt-in", planner, "...(headlessMarkdownRecoveryEnabled() ? { recovery: true } : {}),", "recovery: true,", recovery, "inert"],
  ["revert-image-without-opt-in", planner, "...(config.headlessMarkdownRevert && source &&", "...(source &&", recovery, "inert", true],
  // Third review: the three survivors of the second review, and the transient-error rule.
  ["resume-over-parked", publication, "    if (await inspect(quarantineName(stage), image.relativePath).catch(() => undefined))\n        return resolvePublication(context, journal, row, control);\n",
    "", recovery, "review3", true],
  ["revert-source-path-unchecked", revert, "source.path !== input.path", "false", recovery, "review3"],
  ["revert-replay-identity-unchecked", revert, "if (replay.idempotencyIdentity !== identity)", "if (false)", recovery, "review3"],
  ["parked-error-settles", publication, "}).catch((error) => classifyRemovalError(error, quarantine)) : \"kept\";", "}).catch(() => \"kept\") : \"kept\";", recovery, "review3"],
  // Since the #311 merge, the one classification of removal errors.
  ["move-error-blames-writer", publication, "    throw transientError(error);\n}", "    return \"kept\";\n}", recovery, "review3"],
  ["transient-reason-dropped", planner, "reason: reason === HEADLESS_TRANSIENT_FILESYSTEM_ERROR ? reason : \"publication_unverified\"",
    "reason: \"publication_unverified\"", recovery, "review3"],
  ["transient-refusal-hidden", applyModule, "if (plan.headlessMarkdown && plan.status === \"outcome_unknown\" && plan.failure === HEADLESS_TRANSIENT_FILESYSTEM_ERROR) {",
    "if (false) {", recovery, "review3"],
  // Mutant calibration: C1, C5 and the attribution of a digest-only confirmation.
  ["confirm-unknown-operation", journal, "if (!current || current.afterSha256 !== observedSha256 ||",
    "if (!current) return !!this.db.prepare(\"SELECT 1 FROM headless_markdown_publications WHERE after_sha256 = ?\").get(observedSha256);\n        if (!current || current.afterSha256 !== observedSha256 ||", recovery, "confirmation"],
  ["intent-page-includes-cursor", journal, "WHERE rank > ? ORDER BY rank", "WHERE rank >= ? ORDER BY rank", recovery, "confirmation"],
  ["confirm-without-dispatch", journal, "if (!attributed && current.state !== \"published\" && !this.effected(id))",
    "if (false)", recovery, "confirmation"],
  // Fourth review. D1: only the effect mark, recorded after the exchange or
  // link returned and withdrawn before an undo, lets a digest confirm.
  ["confirm-on-dispatch-only", journal, "if (!attributed && current.state !== \"published\" && !this.effected(id))",
    "if (!attributed && current.state !== \"published\" && this.dispatchState(id) !== \"sent\")", recovery, "review4"],
  ["effect-not-recorded", publication, "journal.transaction(tx => tx.markEffected(applying.id));", "void 0;", recovery, "confirmation"],
  ["effect-mark-kept-on-rollback", publication, "if (command.recovery === true)\n            journal.transaction(tx => tx.clearEffected(row.id));", "", recovery,
    "review4", true],
  // D2: a read error during recovery is named, and the open operation bounded.
  ["transient-read-unnamed", publication, "return typeof code === \"string\" && /^E[A-Z0-9]+$/u.test(code) ? transientError(error) : undefined;",
    "return undefined;", recovery, "review4"],
  ["transient-unbounded", publication, "if (failures < bound.failures || Date.now() - firstAt < bound.windowMs)", "if (true)", recovery, "review4"],
  ["transient-bound-ignores-window", publication, "if (failures < bound.failures || Date.now() - firstAt < bound.windowMs)",
    "if (failures < bound.failures)", recovery, "review4"],
  // Merge of #311: a raced removal in quarantineRemove is never reported removed.
  ["raced-quarantine-reported-removed", publication, "if (state === \"removed\" || state === \"absent\")", "if (state !== \"kept\")", recovery,
    "review4", true],
];
const only = process.argv.slice(2);
const results = [];
for (const [name, file, search, replacement, test, sections, needsExchange] of cases) {
  if (only.length && !only.includes(name)) continue;
  if (needsExchange && exchangeOnly) { results.push([name, "not applicable (no atomic exchange)"]); console.log(`${name}: n/a`); continue; }
  const target = path.join(root, file);
  const original = readFileSync(target, "utf8");
  try {
    // Several anchors in one file are mutated together.
    const searches = [search].flat(), replacements = [replacement].flat();
    let mutated = original;
    searches.forEach((anchor, index) => {
      if (mutated.split(anchor).length !== 2) throw new Error(`${name}: anchor not unique in ${file}`);
      mutated = mutated.replace(anchor, replacements[index]);
    });
    writeFileSync(target, mutated);
    const args = [test, ...(sections ? [`--only=${sections}`.split(" ")].flat() : [])];
    const run = spawnSync(process.execPath, args, { cwd: root, encoding: "utf8", timeout: 30 * 60_000 });
    const failure = (run.stdout ?? "").split(/\r?\n/u).find(line => line.startsWith("FAIL")) ?? `exit ${run.status}`;
    results.push([name, run.status === 0 ? "SURVIVED" : "killed: " + failure.slice(0, 200)]);
  } finally { writeFileSync(target, original); }
  console.log(`${name}: ${results.at(-1)[1]}`);
}
console.log(JSON.stringify(results, null, 1));
if (results.some(([, outcome]) => outcome === "SURVIVED")) process.exitCode = 1;
