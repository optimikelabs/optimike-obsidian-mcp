import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Run after the build in an isolated worktree. Only compiled files are
// mutated, one at a time, and their original bytes are restored in finally.
const root = fileURLToPath(new URL("../", import.meta.url));
const sync = "dist/services/upstreamSyncEvidence.js";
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
  ["allow-hard-linked-receipt", sync, "requireClientBinding && stat.nlink !== 1", "false", /reject an external hard link/u],
  ["fallback-after-opt-in-removed", sync, "const maximumAge = config.upstreamSyncWriteMaxAgeSeconds;",
    "const maximumAge = config.upstreamSyncWriteMaxAgeSeconds ?? CURRENT_SECONDS;", /removing the write-age opt-in/u],
  ["read-before-lock", worker, /    let ownerPublished = false;[\s\S]*?const verdict = await readHeadlessSyncWriteVerdict\(context\.root, command\.file, command\.maximumAge\);/u,
    block => block.replace("    let ownerPublished = false;", [
      '    const preLockVerdict = request.command.kind === "sync-admission"',
      '        ? await (await import("../upstreamSyncEvidence.js")).readHeadlessSyncWriteVerdict(context.root, request.command.file, request.command.maximumAge)',
      '        : undefined;',
      '    let ownerPublished = false;',
    ].join("\n")).replace('            const { readHeadlessSyncWriteVerdict } = await import("../upstreamSyncEvidence.js");\n', "")
      .replace("const verdict = await readHeadlessSyncWriteVerdict(context.root, command.file, command.maximumAge);", "const verdict = preLockVerdict;"),
    /a v3 proof is read with the vault lock held/u],
  ["wire-public-status-without-opt-in", sync, "    if (inFlight)\n",
    [
      '    if (config.obsidianRuntimeMode === "headless-filesystem") {',
      '        const { createFilesystemWriteAuthority } = await import("./operations/headlessWriteAuthority.js");',
      '        await createFilesystemWriteAuthority(vault).lock.checkSyncAdmission(file, 60);',
      '    }',
      '    if (inFlight)',
      '',
    ].join("\n"), /status in all five modes leaves filesystem write authority dormant without opt-in/u, status],
];
const selected = cases.filter(([name]) => process.argv.length <= 2 || process.argv.slice(2).includes(name));
if (!selected.length) throw Error("No matching mutation");
let killed = 0;
for (const [name, file, before, after, expectation, test = admission] of selected) {
  const target = path.join(root, file);
  const bytes = readFileSync(target);
  const original = bytes.toString("utf8");
  const changed = original.replace(before, after);
  if (changed === original) throw Error("Mutation anchor missing for " + name);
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
