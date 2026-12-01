import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Run after the build in an isolated worktree. Only compiled files are
// mutated, one at a time, and their original bytes are restored in finally.
const root = fileURLToPath(new URL("../", import.meta.url));
const sync = "dist/services/upstreamSyncReceipt.js";
const evidence = "dist/services/upstreamSyncEvidence.js";
const configuration = "dist/config/index.js";
const worker = "dist/services/operations/headlessWriteAuthorityWorker.js";
const admission = "scripts/test-headless-sync-admission.mjs";
const status = "scripts/test-headless-sync-status.mjs";
const cases = [
  ["ignore-age", sync, "evidence.lagSecondsUpperBound > maximumAge", "false",
    /one millisecond past the write-age boundary/u],
  ["reject-exact-boundary", sync, "evidence.lagSecondsUpperBound > maximumAge", "evidence.lagSecondsUpperBound >= maximumAge",
    /at the write-age boundary/u],
  ["ignore-vault-binding", sync, "receipt.data.vaultBinding !== vaultBinding", "false", /wrong vault/u],
  ["accept-v2", sync, "receipt.data.version !== 3 || !receipt.data.clientBinding", "!receipt.data.clientBinding",
    /v2 even with a client binding/u],
  ["ignore-client-binding", sync, "receipt.data.version !== 3 || !receipt.data.clientBinding", "receipt.data.version !== 3",
    /missing client binding/u],
  ["allow-future-heartbeat", sync, "heartbeat > now ||", "false ||", /future heartbeat/u],
  ["ignore-running", sync, 'sample.running ? "running"', 'false ? "running"',
    /running without an earlier pull|actual: undefined,[\s\S]*expected: 'running'/u],
  ["allow-receipt-in-vault", sync, 'if (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep))', "if (false)",
    /reject a receipt inside the vault/u],
  ["allow-hard-linked-receipt", sync, "requireClientBinding && stat.nlink !== 1n", "false", /reject an external hard link/u],
  ["fallback-after-opt-in-removed", evidence, "const maximumAge = config.upstreamSyncWriteMaxAgeSeconds;",
    "const maximumAge = config.upstreamSyncWriteMaxAgeSeconds ?? 180;", /removing the write-age opt-in/u],
  ["read-before-lock", worker, /    let ownerPublished = false;[\s\S]*?const verdict = await readHeadlessSyncWriteVerdict\(context\.root, command\.file, command\.maximumAge\);/u,
    block => block.replace("    let ownerPublished = false;", [
      '    const preLockVerdict = request.command.kind === "sync-admission"',
      '        ? await (await import("../upstreamSyncReceipt.js")).readHeadlessSyncWriteVerdict(context.root, request.command.file, request.command.maximumAge)',
      '        : undefined;',
      '    let ownerPublished = false;',
    ].join("\n")).replace('            const { readHeadlessSyncWriteVerdict } = await import("../upstreamSyncReceipt.js");\n', "")
      .replace("const verdict = await readHeadlessSyncWriteVerdict(context.root, command.file, command.maximumAge);", "const verdict = preLockVerdict;"),
    /a v3 proof is read with the vault lock held/u],
  ["wire-public-status-without-opt-in", evidence, "    if (inFlight)\n",
    [
      '    if (config.obsidianRuntimeMode === "headless-filesystem") {',
      '        const { createFilesystemWriteAuthority } = await import("./operations/headlessWriteAuthority.js");',
      '        await createFilesystemWriteAuthority(vault).lock.checkSyncAdmission(file, 60);',
      '    }',
      '    if (inFlight)',
      '',
    ].join("\n"), /status in all five modes leaves filesystem write authority dormant without opt-in/u, status],
  ["drop-post-read-root-check", worker, /(const verdict = await readHeadlessSyncWriteVerdict[^\n]*\n\s*)assertVaultBinding\(context\.root, context\.binding\);/u, "$1",
    /reject a vault root replaced during the receipt read/u],
  ["drop-cancel-after-read", worker, /if \(isCancelled\(\)\)\s*throw overdue\(\);(\s*return verdict;)/u, "$1",
    /reject a receipt read that exceeds the lock deadline/u],
  ["allow-started-after-completed", sync, "(started > completed || completed > heartbeat)", "(completed > heartbeat)",
    /pull started after completion/u],
  ["allow-symlink-receipt", sync, [
    "    if (requireClientBinding && path.relative(filename, receiptPath))\n        return () => unknownEvidence;\n",
    "readReceipt(requireClientBinding ? filename : receiptPath, requireClientBinding)",
  ], ["", "readReceipt(receiptPath, requireClientBinding)"], /reject a receipt behind a (file symlink|parent symlink|parent junction)/u],
  ["allow-parent-link", sync, "    if (requireClientBinding && path.relative(filename, receiptPath))\n        return () => unknownEvidence;\n", "",
    /reject a receipt behind a (parent symlink|parent junction)/u],
  ["worker-loads-config", worker, 'await import("../upstreamSyncReceipt.js")', 'await import("../upstreamSyncEvidence.js")',
    /headless_vault_lock_worker_stopped/u],
  ["uncapped-config-age", configuration, " || maximumAge > STALL_SECONDS", "", /Missing expected rejection/u],
  ["uncapped-verdict-age", sync, " || maximumAge > STALL_SECONDS)", ")", /an age above the stall window/u],
  ["invalid-age-in-every-mode", configuration, 'env.OBSIDIAN_RUNTIME_MODE === "headless-filesystem" && env.MCP_WRITE_MODE !== "readonly" && raw !== undefined',
    "raw !== undefined", /Invalid environment configuration/u],
];
const selected = cases.filter(([name]) => process.argv.length <= 2 || process.argv.slice(2).includes(name));
if (!selected.length) throw Error("No matching mutation");
let killed = 0;
for (const [name, file, before, after, expectation, test = admission] of selected) {
  const target = path.join(root, file);
  const bytes = readFileSync(target);
  const original = bytes.toString("utf8");
  const steps = Array.isArray(before) ? before.map((item, index) => [item, after[index]]) : [[before, after]];
  const changed = steps.reduce((text, [from, to]) => {
    const next = text.replace(from, to);
    if (next === text) throw Error("Mutation anchor missing for " + name);
    return next;
  }, original);
  let result;
  try {
    writeFileSync(target, changed, "utf8");
    result = spawnSync(process.execPath, [test], { cwd: root, encoding: "utf8", timeout: 90_000 });
  } finally {
    writeFileSync(target, bytes);
  }
  const output = (result.stdout ?? "") + "\n" + (result.stderr ?? "");
  if (!result.error && result.status !== null && result.status !== 0 && expectation.test(output)) {
    console.log("KILLED " + name);
    killed++;
  } else {
    console.error("UNPROVEN " + name + "\n" + (result.error ?? "") + "\n" + output.slice(-3500));
  }
}
console.log(killed + "/" + selected.length + " mutations killed");
process.exitCode = killed === selected.length ? 0 : 1;
