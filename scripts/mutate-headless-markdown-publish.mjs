import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Run after the build in an isolated checkout. Each mutation edits compiled
// files only, runs the sections that should catch it, and restores the exact
// original bytes in finally. Usage: node scripts/mutate-headless-markdown-publish.mjs [name...]
// Origins: "author" (first round), "review" (independent review of #311),
// "sync-rule" (newer Sync receipt rule), "fix" (review corrections), "review-N" (Nth review round).
const root = fileURLToPath(new URL("../", import.meta.url));
const operations = "dist/services/operations/";
const publication = operations + "headlessMarkdownPublication.js";
const planner = operations + "headlessMarkdownPlanner.js";
const policy = operations + "headlessMarkdownPlanPolicy.js";
const journal = operations + "headlessOperationJournal.js";
const authority = operations + "headlessWriteAuthority.js";
const exchange = operations + "filesystemAtomicExchange.js";
const receipt = "dist/services/upstreamSyncReceipt.js";
const windows = process.platform === "win32";
const intentLate = `await pauseAt("after_exchange");
    journal.transaction(tx => tx.recordPublicationIntent(applying.id, { path: command.relativePath, kind: command.expectedBefore === null ? "create" : "replace", beforeSha256: command.expectedBefore, afterSha256: after }));`;

// [name, origin, files, searches, replacements, sections, options]
// options.posix: needs a native exchange or POSIX modes; options.windows: Windows only;
// options.equivalent: why a survivor cannot change observable behaviour.
const cases = [
  ["non-atomic-exchange", "author", publication, [
    "            swap(admitted.target, stage);",
    "        if (!displaced || displaced.digest !== command.expectedBefore || displaced.identity !== command.expectedIdentity) {",
  ], [
    "            await (await import(\"node:fs/promises\")).rename(stage, admitted.target);",
    "        if (false) {",
  ], "lastminute", { posix: true }],
  ["cas-ignored-under-lock", "author", publication, "current.digest !== command.expectedBefore || ", "", "lastminute", { posix: true }],
  ["sync-not-rechecked-under-lock", "author", publication,
    ["const admitted = syncReceiptAdmitsSeal(verdict, command.sync.sealed);", "return { fingerprint: verdict.receipt.fingerprint,"],
    ["const admitted = \"same\";", "return { fingerprint: verdict.receipt?.fingerprint ?? command.sync.sealed.fingerprint,"], "refusals,lastminute"],
  ["any-receipt-accepted-under-lock", "sync-rule", publication, "const admitted = syncReceiptAdmitsSeal(verdict, command.sync.sealed);",
    "const admitted = verdict.refusal || !verdict.receipt ? undefined : \"renewed\";", "refusals"],
  ["intent-after-effect", "author", [journal, publication, publication, publication], [
    "        if (publication)\n            this.recordPublicationIntent(row.id, publication);",
    "                journal.transaction(tx => tx.recordPublicationStage(applying.id, stagedIdentity));",
    "        journal.transaction(tx => tx.recordPublicationSync(applying.id, last.sync.fingerprint, last.sync.renewed));",
    'await pauseAt("after_exchange");'], ["", "", "", intentLate], "crashes"],
  ["never-published-after-recovery", "author", publication, '"unconfirmed", untouched ? PUBLICATION_UNCONFIRMED',
    'untouched ? "not_published" : "unconfirmed", untouched ? PUBLICATION_UNCONFIRMED', "crashes"],
  ["never-published-after-readback", "author", publication, 'settle(journal, applying, "conflict", "unconfirmed", PUBLICATION_UNCONFIRMED)',
    'settle(journal, applying, "conflict", "not_published", PUBLICATION_UNCONFIRMED)', "lastminute"],
  ["never-published-after-rollback", "author", publication,
    '"unconfirmed", !removal.removed && removal.reason === REMOVAL_RACED_EXTERNAL_CHANGE ? REMOVAL_RACED_EXTERNAL_CHANGE : "headless_exchange_rolled_back", kept(tracked, row.id, removal)',
    '"not_published", !removal.removed && removal.reason === REMOVAL_RACED_EXTERNAL_CHANGE ? REMOVAL_RACED_EXTERNAL_CHANGE : "headless_exchange_rolled_back", kept(tracked, row.id, removal)',
    "lastminute", { posix: true }],
  ["committed-without-readback", "author", publication,
    "if (!published || published.digest !== after || published.identity !== stagedIdentity || published.nlink !== 1n\n        || !parentChainHolds(context.root, admitted.directory, admitted.directoryIdentity)) {", "if (false) {", "lastminute"],
  ["unconfirmed-reported-committed", "author", planner, 'return { status: "failed", reason: publication === "published"',
    'return { status: "committed", reason: publication === "published"', "crashes,lastminute"],
  ["seal-refusal-ignored", "author", planner, '        if ("refusal" in checked)\n            return checked;\n        const seal', "        const seal", "refusals"],
  ["worker-root-check-removed", "author", publication, /async function admit\([\s\S]*?\n\}\n/u,
    block => block.replaceAll("assertVaultBinding(context.root, context.binding);", ""), "refusals"],
  ["hard-link-accepted", "author", [publication, planner], [/[\s\S]+/u, /[\s\S]+/u],
    [text => text.replaceAll("nlink !== 1n", "false"), text => text.replaceAll("nlink !== 1n", "false")], "refusals", { posix: true }],
  ["collision-accepted-under-lock", "author", publication, 'throw name === segment ? refused("headless_create_target_exists", "The create target already exists.")\n                    : refused(PATH_NORMALIZATION_COLLISION, "A sibling uses this vault path identity.");',
    'if (name === segment) throw refused("headless_create_target_exists", "The create target already exists.");', "refusals"],
  ["create-overwrites", "author", publication, "            linkSync(stage, admitted.target);",
    "            renameSync(stage, admitted.target);", "lastminute"],
  ["protected-recheck-removed", "author+review", planner, '                    if (!isDeepStrictEqual(entries(before), entries(after)))\n                        return { refusal: "protected_field" };', "", "refusals",
    { equivalent: "the existing write policy refuses a protected key (FORBIDDEN) before this recheck, in every family" }],
  ["apply-exposed-without-opt-in", "author", policy, "config.headlessMarkdownApplyFamilies.includes(family)", "true", "inert"],
  ["readonly-policy-ignored", "author", policy, 'config.mcpWriteMode !== "guarded"', "false", "inert,refusals"],

  ["rewrite-sealed-bytes", "review", publication, "await file.writeFile(command.bytes);",
    "await file.writeFile(Buffer.concat([command.bytes, Buffer.from([10])]));", "functional"],
  ["journal-wrong-after-hash", "review", publication, "afterSha256: after," + "\n            baseIdentity", "afterSha256: '0'.repeat(64)," + "\n            baseIdentity", "functional"],
  ["ignore-seal-digest", "review", planner, / \|\| digest !== this\.sealDigest\(seal, plan\.afterSha256\)/u, "", "refusals",
    { equivalentOnWindows: "only creation publishes there, and a creation row is also bound by its request digest (create_seal_mismatch); the replacement families reach this check on Linux and macOS" }],
  ["ignore-create-parent-identity", "review", publication, "if (located.identity !== command.expectedIdentity)",
    "if (!create && located.identity !== command.expectedIdentity)", "refusals"],
  ["forget-create-stage-unlink", "review", publication, "if (second?.identity === stagedIdentity)", "if (false)", "functional"],
  ["skip-status-recovery", "review", publication, '            return { operationId, phase: "idle" };\n        return boundedRecovery(context, journal, row, () => resolvePublication(context, journal, row, control));\n    }',
    '            return { operationId, phase: "idle" };\n        return { operationId, phase: "idle" };\n    }', "crashes"],
  ["recover-marks-untouched-published", "review", publication, 'untouched ? "abandoned" : "conflict", "unconfirmed"',
    'untouched ? "abandoned" : "conflict", "published"', "crashes"],
  ["recover-accepts-any-present-note", "review", publication, "current?.nlink === 1n && current.digest === publication.afterSha256",
    "current?.nlink === 1n", "attribution"],
  ["skip-date-policy-under-lock", "review", publication, "if (await datePolicyDigest(context.root) !== command.datePolicyDigest) {", "if (false) {", "lastminute"],
  ["native-exchange-advertised-on-windows", "review", exchange, /if \(process\.platform !== "linux" && process\.platform !== "darwin"\)\s*return undefined;/u,
    'if (process.platform === "win32") { exchange = () => {}; return exchange; }', "activation", { windows: true }],
  ["skip-final-admission", "review", publication, "const last = await admit(context, command);",
    "const last = { sync: { fingerprint: command.sync.sealed.fingerprint, renewed: false } };", "lastminute"],
  ["skip-plan-opt-in-for-apply", "review", policy, "config.headlessMarkdownApplyFamilies.includes(family)", "config.headlessMarkdownPlanFamilies.includes(family)", "inert"],
  ["worker-stop-reported-rejected", "review", planner,
    'if (row.phase === "applying") {\n            return { status: "outcome_unknown", reason: reason === HEADLESS_TRANSIENT_FILESYSTEM_ERROR || reason === REMOVAL_RACE_DETECTION_UNAVAILABLE\n                    ? reason : "publication_unverified" };',
    'if (row.phase === "applying") {\n            return { status: "rejected", reason: "publication_not_started", mutationMayHaveApplied: false };', "workerkill"],
  ["supervisor-close-applying-committed", "review", authority, ['if (row?.phase === "committed" ||', "resolve({ operationId: row.id, phase: row.phase,"],
    ['if (row?.phase === "applying" || row?.phase === "committed" ||', 'resolve({ operationId: row.id, phase: "committed",'], "workerkill"],
  ["stage-chmod-removed", "review", publication, "await file.chmod(image.mode);", "", "functional", { posix: true }],
  ["stage-fsync-removed", "review", publication, "            await file.sync();\n", "", "functional"],
  ["displaced-check-skipped", "review", publication, "if (!displaced || displaced.digest !== command.expectedBefore || displaced.identity !== command.expectedIdentity) {", "if (false) {", "lastminute", { posix: true }],
  ["readback-identity-ignored", "review", publication, "published.identity !== stagedIdentity || ", "", "lastminute"],
  ["recovery-deletes-foreign-stage", "review", publication,
    // Tranche 14 keeps foreign files through its witness rule: a foreign stage is treated as ours.
    "const expected = ours(witness);", "const expected = ours(witness) ?? (() => true);", "attribution"],
  ["rollback-without-exchange-back", "review", publication, "        exchange(target, stage);", "        void 0;", "lastminute", { posix: true }],
  ["outcome-ignores-intent-state", "review", planner, 'if (publication === "unconfirmed" || publication === "intent" || publication === "published")',
    'if (publication === "unconfirmed")', "crashes,lastminute",
    { equivalent: "the row phase and the intent state are written in one transaction, so a non-applying row never carries `intent`, and `published` only comes with `committed`, which returns earlier" }],
  ["sync-age-relaxed-under-lock", "review", publication, "command.sync.file, command.sync.maximumAge)", "command.sync.file, 600)", "refusals,renewal"],

  ["client-binding-ignored", "sync-rule", receipt, "        || !sealed.clientBinding || current.clientBinding !== sealed.clientBinding\n", "", "refusals"],
  ["pull-order-ignored", "sync-rule", receipt, "now >= then ? \"renewed\"", "true ? \"renewed\"", "refusals"],
  ["refusal-ignored-for-renewal", "sync-rule", [receipt, receipt], ["if (verdict.refusal || !current ||", "return refusal ? { evidence, refusal }"],
    ["if (!current ||", "return refusal ? { evidence, refusal, receiptFingerprint: sample.receiptFingerprint, ...(sample.receipt ? { receipt: sample.receipt } : {}) }"],
    "refusals,renewal"],
  ["seal-omits-receipt-bindings", "sync-rule", planner,
    "            syncReceipt: { vaultBinding: receipt.vaultBinding, clientBinding: receipt.clientBinding, pullStartedAt: receipt.pullStartedAt },\n", "", "renewal"],
  ["final-sync-read-removed", "sync-rule", publication, "if ((await admitSync(context, command)).fingerprint !== last.sync.fingerprint) {", "if (false) {", "lastminute"],
  ["renewal-not-recorded", "sync-rule", publication, "last.sync.fingerprint, last.sync.renewed));", "last.sync.fingerprint, false));", "renewal"],
  ["planner-requires-same-receipt", "sync-rule", planner, "if (!syncReceiptAdmitsSeal(await this.requireFreshSync(), sealedSyncReceipt(seal)))",
    "if (syncReceiptAdmitsSeal(await this.requireFreshSync(), sealedSyncReceipt(seal)) !== \"same\")", "renewal"],

  ["matching-bytes-attributed", "fix", publication, "return ownStage !== null && current.identity === ownStage", "return true", "attribution"],
  ["own-stage-left-in-vault", "fix", publication, ": observed => observed.nlink === 1n && prefixOf(observed.bytes, after);",
    ": undefined;", "crashes"],
  ["unrecorded-nonempty-stage-removed", "review-2", [publication, publication],
    ["if (found.nlink === 1n && publication.stageIdentity === null && found.bytes?.byteLength === 0) {",
      "return observed => observed.nlink === 1n && observed.bytes?.byteLength === 0;"],
    ["if (found.nlink === 1n && publication.stageIdentity === null) {", "return observed => observed.nlink === 1n;"], "attribution"],
  ["empty-rule-despite-recorded-identity", "review-2", publication,
    "if (found.nlink === 1n && publication.stageIdentity === null && found.bytes?.byteLength === 0) {",
    "if (found.nlink === 1n && found.bytes?.byteLength === 0) {", "attribution"],
  ["base-copy-without-base-identity", "review-2", publication,
    "\n            && found.identity === publication.baseIdentity && found.digest", "\n            && found.digest", "attribution", { posix: true }],
  ["identity-recorded-after-bytes", "review-2", publication,
    ["                journal.transaction(tx => tx.recordPublicationStage(applying.id, stagedIdentity));\n", '                await pauseAt("stage_written");\n'],
    ["", '                await pauseAt("stage_written");\n                journal.transaction(tx => tx.recordPublicationStage(applying.id, stagedIdentity));\n'], "crashes"],
  ["final-read-accepts-another-admitted-receipt", "review-2", publication,
    "if ((await admitSync(context, command)).fingerprint !== last.sync.fingerprint) {", "if (!(await admitSync(context, command))) {", "lastminute"],
  ["renewal-strictly-newer-pull", "review-2", receipt, "now >= then ? \"renewed\"", "now > then ? \"renewed\"", "renewal"],
  ["running-final-under-lock", "review-2", publication, '&& error.details.syncWriteRefusal === "running") {', '&& false) {', "refusals"],
  ["running-final-before-lock", "review-2", planner, '"running" ? "sync_running" : "sync_receipt"', '"running" ? "sync_receipt" : "sync_receipt"', "refusals"],
  ["delete-by-name-after-check", "review-3", publication,
    "    const quarantine = quarantineName(stage);\n    try {\n        await moveNoReplace(stage, quarantine);",
    "    try { await (await import(\"node:fs/promises\")).rm(stage); return \"removed\"; } catch { return \"absent\"; }\n    const quarantine = quarantineName(stage);\n    try {\n        await moveNoReplace(stage, quarantine);",
    "quarantine"],
  ["quarantine-recheck-skipped", "review-3", publication, "return Boolean(observed && observed.identity === checked && expected(observed));",
    "return true;", "quarantine"],
  ["quarantine-identity-not-rechecked", "review-3", publication, "return Boolean(observed && observed.identity === checked && expected(observed));",
    "return Boolean(observed && expected(observed));", "quarantine",
    { equivalent: "removeIfSame compares the same identity (held name or open descriptor) before this check, and again after it on Linux" }],
  ["quarantine-content-not-rechecked", "review-3", publication, "return Boolean(observed && observed.identity === checked && expected(observed));",
    "return Boolean(observed && observed.identity === checked);", "quarantine"],
  ["quarantine-not-restored", "review-3", publication,
    "        await moveNoReplace(quarantine, stage);\n        return \"kept\";",
    "        return \"kept\";", "quarantine"],
  ["quarantine-restore-overwrites", "review-3", publication,
    "        await moveNoReplace(quarantine, stage);\n        return \"kept\";",
    "        await (await import(\"node:fs/promises\")).rename(quarantine, stage);\n        return \"kept\";", "quarantine"],
  ["quarantine-move-overwrites", "review-4", publication, "        await moveNoReplace(stage, quarantine);",
    "        await (await import(\"node:fs/promises\")).rename(stage, quarantine);", "quarantine"],
  ["quarantine-name-random", "review-4", publication, "    return stage.replace(/\\.tmp$/u, \".quarantine\");",
    "    return stage.replace(/\\.tmp$/u, \"-\" + Math.random().toString(16).slice(2) + \".quarantine\");", "quarantine"],
  ["recovery-ignores-quarantine", "review-4", publication, "parked = await inspect(quarantine, image.relativePath);",
    "parked = undefined;", "quarantine"],
  ["recovery-removes-foreign-quarantine", "review-4", publication,
    ["return Boolean(recheck && recheck.identity === parkedIdentity && expected(recheck));", "const removal = expected ? await removeIfSame("],
    ["return true;", "const removal = true ? await removeIfSame("], "quarantine"],
  ["quarantine-kept-still-committed", "review-3", publication,
    "            // Another writer changed the displaced note meanwhile: keep its bytes, claim nothing.\n            return settle(journal, applying, \"conflict\", \"unconfirmed\", removal.reason, kept(command.recovery === true, applying.id, removal));\n",
    "            // Another writer changed the displaced note meanwhile: keep its bytes, claim nothing.\n", "quarantine", { posix: true }],
  ["engine-dates-checked-as-caller-keys", "fdm", "dist/services/operations/noteCreateOperationAdapter.js",
    ".filter(name => !engine.has(normalizeDateKey(name)))", "", "functional"],
  ["native-rename-replaces", "review-5", exchange,
    ["const result = linux ? call(-100, from, -100, to, 1) : call(from, to, 4);", "if (move(path.toNamespacedPath(from), path.toNamespacedPath(to), 0) === 0)"],
    ["const result = linux ? call(-100, from, -100, to, 0) : call(from, to, 0);", "if (move(path.toNamespacedPath(from), path.toNamespacedPath(to), 1) === 0)"], "quarantine"],
  ["fallback-identity-not-checked", "review-5", publication,
    "if (source && filesystemIdentity(source) === moving)\n        removal = await removeIfSame(from, moving).catch((error) => error);", "removal = await (await import(\"node:fs/promises\")).rm(from).then(() => \"removed\");", "quarantine"],
  ["link-then-unlink-move", "review-5", publication,
    ["? undefined : nativeRenameNoReplace();", "if (source && filesystemIdentity(source) === moving)\n        removal = await removeIfSame(from, moving).catch((error) => error);"],
    ["? undefined : undefined;", "removal = await (await import(\"node:fs/promises\")).rm(from).then(() => \"removed\");"], "quarantine"],
  // Review 6: long paths, the fallback's undo, and the removal itself (hold, lease, last check).
  ["long-path-not-namespaced", "review-6", exchange, "if (move(path.toNamespacedPath(from), path.toNamespacedPath(to), 0) === 0)",
    "if (move(from, to, 0) === 0)", "quarantine", { windows: true }],
  ["hold-not-namespaced", "review-6", exchange, "create(path.toNamespacedPath(file),", "create(file,", "quarantine", { windows: true }],
  ["fallback-undo-unchecked", "review-6", publication, "    if (!linked || filesystemIdentity(linked) !== moving)\n        throw changed();",
    "    if (!linked || filesystemIdentity(linked) !== moving) {\n        await (await import(\"node:fs/promises\")).rm(to, { force: true });\n        throw changed();\n    }", "quarantine"],
  ["removal-not-held", "review-6", publication, "    const pin = nativeRemovalPin();", "    const pin = undefined;", "quarantine", { windows: true }],
  ["hold-shares-writers", "review-6", exchange, "FILE_SHARE_READ, null, OPEN_EXISTING", "7, null, OPEN_EXISTING", "quarantine", { windows: true }],
  ["held-check-skipped", "review-6", publication,
    "            if (check && !await check())\n                return \"kept\";\n            await pauseAt(\"remove_before_unlink\");",
    "            await pauseAt(\"remove_before_unlink\");", "quarantine", { windows: true }],
  ["writer-lease-skipped", "review-6", publication, "lease = nativeWriterLease()?.(fd);", "lease = undefined;", "quarantine", { posix: true }],
  ["lease-busy-ignored", "review-6", exchange, "if (error === errno.EAGAIN)\n                    throw codedError(\"EBUSY\"",
    "if (false)\n                    throw codedError(\"EBUSY\"", "quarantine", { posix: true }],
  ["last-identity-check-skipped", "review-6", publication,
    "        if (filesystemIdentity(entry) !== identity)\n            return \"kept\";\n        if (lease?.writerWaiting())",
    "        if (lease?.writerWaiting())", "quarantine", { posix: true }],
  ["descriptor-check-skipped", "review-6", publication,
    "        if (check && !await check())\n            return \"kept\";\n        await pauseAt(\"remove_before_unlink\");",
    "        await pauseAt(\"remove_before_unlink\");", "quarantine", { posix: true }],
  // Review 7: errors are retried, a writer waiting on the lease is seen, the last step stays synchronous.
  ["last-check-async", "review-7", publication, "        queueRenameOnto(file);\n        if (filesystemIdentity(entry) !== identity)",
    "        queueRenameOnto(file);\n        await new Promise(resolve => setTimeout(resolve, 1));\n        if (filesystemIdentity(entry) !== identity)", "quarantine", { posix: true }],
  ["writer-waiting-ignored", "review-7", publication, "        if (lease?.writerWaiting())\n            throw busy();\n", "", "quarantine", { posix: true }],
  ["errors-settle-as-kept", "review-7", publication, "async function removeIfSame(file, identity, check) {",
    "async function removeIfSame(file, identity, check) { return removeIfSameRaw(file, identity, check).catch(() => \"kept\"); }\nasync function removeIfSameRaw(file, identity, check) {",
    "quarantine", { posix: true }],
  ["readonly-attribute-dropped", "review-7", exchange, "const FILE_DISPOSITION_DELETE_POSIX = 0x1 | 0x2 | 0x10,", "const FILE_DISPOSITION_DELETE_POSIX = 0x1 | 0x2,",
    "quarantine", { windows: true }],
  ["race-watch-ignored", "review-8", publication,
    "        if (watched && !watched.removedOnly(path.basename(file)))\n            return \"raced\";\n", "", "quarantine", { posix: true }],
  ["move-errors-settle-as-kept", "review-8", publication, "    throw transientError(error);\n}", "    return \"kept\";\n}",
    "quarantine", { posix: true }],
  ["birth-time-check-removed", "review-2", publication, "if (!birthIdentityAvailable(created)) {", "if (false) {", "functional", { posix: true }],
  // review-9: the three survivors of the 8th review, then one mutant per correction of the 9th round.
  ["overflow-ignored", "review-9", exchange, "if (mask & WATCH_LOST)", "if (mask & WATCH_LOST & ~IN_Q_OVERFLOW)", "quarantine", { posix: true }],
  ["raced-as-success-on-recovery", "review-9", publication,
    /        if \(removal === "raced"\)\n            return settle\(journal, row, "conflict", "unconfirmed", REMOVAL_RACED_EXTERNAL_CHANGE, await keptNames\(\)\);\n/gu,
    "", "quarantine", { posix: true }],
  ["eraced-as-removed", "review-9", publication, '    if (code === "ERACED")\n        return "raced";',
    '    if (code === "ERACED")\n        return "removed";', "quarantine", { posix: true }],
  ["fallback-undo-race-dropped", "review-9", publication, '        if (undo === "raced")\n            throw raced();\n', "", "quarantine", { posix: true }],
  ["stage-clear-error-swallowed", "review-9", publication, '            throw transientError(cleanup);\n        }\n        if (cleared && !cleared.removed',
    '            cleared = undefined;\n        }\n        if (cleared && !cleared.removed', "quarantine"],
  ["raced-reported-as-plain-conflict", "review-9", planner,
    '        if (reason === REMOVAL_RACED_EXTERNAL_CHANGE)\n            return { status: "failed", reason, mutationMayHaveApplied: true };\n', "", "quarantine", { posix: true }],
  ["move-back-race-as-kept", "review-9", publication, 'return code === "ERACED" ? "raced" : "kept";', 'return "kept";', "quarantine", { posix: true }],
  ["rollback-clear-error-swallowed", "review-9", publication, 'entry => entry.nlink === 1n && entry.digest === after, "publish_before_clear");',
    'entry => entry.nlink === 1n && entry.digest === after, "publish_before_clear").catch(() => ({ removed: false, reason: "headless_exchange_rolled_back" }));',
    "quarantine", { posix: true }],
  ["publishes-without-race-detection", "review-9", publication,
    "        if (!removalRaceDetection().available)\n            throw removalRaceDetectionUnavailable();\n", "", "quarantine"],
  ["removes-without-race-detection", "review-10", publication,
    "function assertRemovalRaceDetection() {\n    if (!removalRaceDetection().available)\n        throw removalRaceDetectionUnavailable();\n}",
    "function assertRemovalRaceDetection() {\n}", "hardening"],
  ["quarantine-error-as-absence", "review-10", publication,
    "parked = await inspect(quarantine, image.relativePath);\n    }\n    catch (error) {",
    "parked = await inspect(quarantine, image.relativePath);\n    }\n    catch (error) { parked = undefined; }\n    if (false) {", "hardening"],
  ["parent-chain-ignored", "review-10", publication, "function assertParentChain(root, directory, identity) {",
    "function assertParentChain(root, directory, identity) {\n    return;", "hardening"],
];

const fromIndex = process.argv.findIndex(value => value.startsWith("--from="));
const from = fromIndex >= 0 ? process.argv[fromIndex].slice(7) : undefined;
const only = process.argv.slice(2).filter(value => !value.startsWith("--"));
let started = from === undefined;
const results = [];
for (const [name, origin, files, searches, replacements, sections, options = {}] of cases) {
  if (name === from) started = true;
  if (!started || (only.length && !only.includes(name))) continue;
  if ((options.posix && windows) || (options.windows && !windows)) { results.push([name, origin, "not applicable on this platform"]); continue; }
  const targets = [files].flat();
  const finds = [searches].flat();
  const replaces = typeof replacements === "function" ? [replacements] : [replacements].flat();
  const originals = new Map(targets.map(file => [file, readFileSync(path.join(root, file), "utf8")]));
  try {
    finds.forEach((search, index) => {
      const file = targets[Math.min(index, targets.length - 1)];
      const current = readFileSync(path.join(root, file), "utf8");
      const found = typeof search === "string" ? current.includes(search) : search.test(current);
      if (!found) throw Object.assign(new Error(`${name}: anchor not found in ${file}`), { anchor: true });
      writeFileSync(path.join(root, file), current.replace(search, replaces[index]));
    });
    if (process.argv.includes("--anchors")) { results.push([name, origin, "anchor present"]); continue; }
    const run = spawnSync(process.execPath, ["scripts/test-headless-markdown-publish.mjs", `--only=${sections}`, "--trials=1"],
      { cwd: root, encoding: "utf8", timeout: 30 * 60_000 });
    const failure = (run.stdout ?? "").split(/\r?\n/u).find(line => line.startsWith("FAIL")) ?? `exit ${run.status}`;
    const equivalent = options.equivalent ?? (windows ? options.equivalentOnWindows : undefined);
    void 0;
    results.push([name, origin, run.status === 0
      ? equivalent ? "SURVIVED (equivalent: " + equivalent + ")" : "SURVIVED"
      : "killed: " + failure.slice(0, 200)]);
  } catch (error) {
    if (!error.anchor) throw error;
    results.push([name, origin, "ANCHOR MISSING"]);
  } finally {
    for (const [file, bytes] of originals) writeFileSync(path.join(root, file), bytes);
  }
  console.log(`${name} [${origin}]: ${results.at(-1)[2]}`);
}
const applicable = results.filter(([, , outcome]) => !outcome.startsWith("not applicable"));
const killed = applicable.filter(([, , outcome]) => outcome.startsWith("killed")).length;
console.log(`Killed ${killed}/${applicable.length}; equivalent survivors ${applicable.filter(([, , o]) => o.startsWith("SURVIVED (")).length}.`);
if (results.some(([, , outcome]) => outcome === "SURVIVED" || outcome === "ANCHOR MISSING")) process.exitCode = 1;
