// Self-test for scripts/test-support/vault-fs-audit.mjs (--import preload).
// Verifies on both Windows and Linux that every disk-mutating fs and fs/promises
// call targeting the vault is logged and flagged, while link(outside -> allowed)
// and mutations outside the vault pass cleanly.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildVaultFsAuditEnv, evaluateVaultFsAuditLog } from "./test-support/vault-fs-audit.mjs";

function parseWorkDir() {
  const flag = process.argv.find(arg => arg.startsWith("--work-dir="));
  if (flag) return path.resolve(flag.slice("--work-dir=".length));
  if (process.env.HEADLESS_CORPUS_WORK_DIR) return path.resolve(process.env.HEADLESS_CORPUS_WORK_DIR);
  return os.tmpdir();
}

const baseWork = parseWorkDir();
await mkdir(baseWork, { recursive: true });
const root = await mkdtemp(path.join(baseWork, "vault-fs-audit-test-"));
const vault = path.join(root, "vault");
const allowed = path.join(vault, "Agents");
const forbidden = path.join(vault, "Human");
const outside = path.join(root, "private");
const auditLog = path.join(root, "audit.jsonl");
const auditLogAllowed = path.join(root, "audit-allowed.jsonl");
const probeScript = path.join(root, "probe-mutations.mjs");
const allowedScript = path.join(root, "probe-allowed.mjs");

try {
  await mkdir(allowed, { recursive: true });
  await mkdir(forbidden, { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(path.join(vault, "Agents", "Existing.md"), "existing\n", "utf8");
  await writeFile(path.join(outside, "source-allowed.tmp"), "new note\n", "utf8");
  await writeFile(path.join(outside, "source-forbidden.tmp"), "bad\n", "utf8");
  await writeFile(path.join(outside, "copy-src.tmp"), "copy\n", "utf8");

  // 1. Positive test: mutations outside vault + link(outside -> Agents/New.md) must have 0 violations.
  await writeFile(allowedScript, `
import { open, writeFile, chmod, unlink, link, mkdir } from "node:fs/promises";
import { unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

const vault = process.env.PROBE_VAULT;
const outside = process.env.PROBE_OUTSIDE;

// Private dir mutations: allowed
const sub = path.join(outside, "nested");
await mkdir(sub, { recursive: true });
const priv = path.join(sub, "stage.tmp");
const fh = await open(priv, "wx");
await fh.writeFile("hello\\n", "utf8");
await fh.sync();
await fh.close();
await chmod(priv, 0o600);
// Allowed single gesture into vault: link(outside -> allowed prefix)
await link(priv, path.join(vault, "Agents", "Created.md"));
// Clean private stage: allowed
await unlink(priv);
// Extra outside sync ops: allowed
const scratch = path.join(outside, "scratch.tmp");
writeFileSync(scratch, "ok");
unlinkSync(scratch);
// Read-only open inside vault: allowed
const ro = await open(path.join(vault, "Agents", "Created.md"), "r");
await ro.stat();
await ro.close();
`, "utf8");

  const allowedRun = spawnSync(process.execPath, [allowedScript], {
    env: {
      ...process.env,
      ...buildVaultFsAuditEnv(auditLogAllowed, ""),
      PROBE_VAULT: vault,
      PROBE_OUTSIDE: outside,
    },
    encoding: "utf8",
  });
  assert.equal(allowedRun.status, 0, `allowed probe failed: ${allowedRun.stderr}`);

  const allowedEval = evaluateVaultFsAuditLog(auditLogAllowed, {
    vaultRoot: vault,
    allowedPrefixes: ["Agents"],
    allowMkdir: false,
  });
  assert.equal(allowedEval.violations.length, 0, `expected 0 violations, got: ${JSON.stringify(allowedEval.violations)}`);
  assert.equal(allowedEval.allowedVaultEvents.length, 1, "expected exactly 1 allowed link event into vault");
  assert.equal(allowedEval.allowedVaultEvents[0].op, "link");

  // 2. Negative test: every listed forbidden syscall targeting the vault MUST be caught.
  await writeFile(probeScript, `
import {
  unlink, rm, rmdir, rename, truncate, open, writeFile, appendFile,
  copyFile, mkdir, symlink, link, utimes, chmod,
} from "node:fs/promises";
import {
  openSync, closeSync, ftruncateSync, createWriteStream,
} from "node:fs";
import path from "node:path";

const vault = process.env.PROBE_VAULT;
const outside = process.env.PROBE_OUTSIDE;
const agents = path.join(vault, "Agents");
const human = path.join(vault, "Human");

// mkdir inside vault (forbidden by default)
await mkdir(path.join(agents, "SubDir"), { recursive: true });
// writeFile inside vault
await writeFile(path.join(agents, "W.md"), "hello", "utf8");
// appendFile inside vault
await appendFile(path.join(agents, "W.md"), " world", "utf8");
// truncate inside vault
await truncate(path.join(agents, "W.md"), 5);
// open for write + FileHandle.truncate (ftruncate) inside vault
const fh = await open(path.join(agents, "W.md"), "r+");
await fh.truncate(3);
await fh.close();
// openSync for write + ftruncateSync inside vault
const fd = openSync(path.join(agents, "W.md"), "r+");
ftruncateSync(fd, 2);
closeSync(fd);
// createWriteStream inside vault (wait for close so Windows releases fd before rm)
await new Promise((resolve, reject) => {
  const ws = createWriteStream(path.join(agents, "Stream.md"));
  ws.on("close", resolve);
  ws.on("error", reject);
  ws.end("streamed");
});
// copyFile into vault
await copyFile(path.join(outside, "copy-src.tmp"), path.join(agents, "Copied.md"));
// utimes inside vault
const now = new Date();
await utimes(path.join(agents, "Copied.md"), now, now);
// chmod inside vault
await chmod(path.join(agents, "Copied.md"), 0o644);
// link into forbidden prefix
await link(path.join(outside, "source-forbidden.tmp"), path.join(human, "ForbiddenLink.md"));
// link from vault to vault
await link(path.join(agents, "Copied.md"), path.join(agents, "VaultToVaultLink.md"));
// symlink inside vault (may fail EPERM on Windows without dev mode, still logged before syscall!)
await symlink(path.join(outside, "copy-src.tmp"), path.join(agents, "Sym.md")).catch(() => {});
// rename inside vault
await rename(path.join(agents, "Copied.md"), path.join(agents, "Renamed.md"));
// unlink inside vault
await unlink(path.join(agents, "Renamed.md"));
// rm inside vault
await rm(path.join(agents, "Stream.md"));
// rmdir inside vault
await rmdir(path.join(agents, "SubDir"));
`, "utf8");

  const probeRun = spawnSync(process.execPath, [probeScript], {
    env: {
      ...process.env,
      ...buildVaultFsAuditEnv(auditLog, ""),
      PROBE_VAULT: vault,
      PROBE_OUTSIDE: outside,
    },
    encoding: "utf8",
  });
  assert.equal(probeRun.status, 0, `forbidden probe failed: ${probeRun.stderr}`);

  const forbiddenEval = evaluateVaultFsAuditLog(auditLog, {
    vaultRoot: vault,
    allowedPrefixes: ["Agents"],
    allowMkdir: false,
  });

  const caughtOps = new Set(forbiddenEval.violations.map(v => v.op));
  const caughtReasons = new Set(forbiddenEval.violations.map(v => v.verdict.reason));

  for (const requiredOp of [
    "mkdir",
    "writeFile",
    "appendFile",
    "truncate",
    "open_write",
    "ftruncate",
    "createWriteStream",
    "copyFile",
    "utimes",
    "chmod",
    "link",
    "symlink",
    "rename",
    "unlink",
    "rm",
    "rmdir",
  ]) {
    assert.ok(
      caughtOps.has(requiredOp),
      `audit missed forbidden op "${requiredOp}". Caught ops: ${[...caughtOps].sort().join(", ")}`,
    );
  }
  assert.ok(caughtReasons.has("link_target_outside_authorized_dir"), "must flag link into forbidden prefix");
  assert.ok(caughtReasons.has("link_source_inside_vault"), "must flag link from vault to vault");
  assert.ok(caughtReasons.has("forbidden_vault_mkdir"), "must flag mkdir inside vault by default");

  // 3. Also verify that forked child processes inherit the preload via NODE_OPTIONS even with execArgv: [].
  const forkParent = path.join(root, "fork-parent.mjs");
  const forkChild = path.join(root, "fork-child.mjs");
  const forkLog = path.join(root, "audit-fork.jsonl");
  await writeFile(forkChild, `
import { unlink } from "node:fs/promises";
import path from "node:path";
await unlink(path.join(process.env.PROBE_VAULT, "Agents", "Existing.md"));
`, "utf8");
  await writeFile(forkParent, `
import { fork } from "node:child_process";
const child = fork(${JSON.stringify(forkChild)}, [], { execArgv: [], stdio: "inherit" });
child.on("exit", code => process.exit(code ?? 1));
`, "utf8");

  const forkRun = spawnSync(process.execPath, [forkParent], {
    env: {
      ...process.env,
      ...buildVaultFsAuditEnv(forkLog, ""),
      PROBE_VAULT: vault,
    },
    encoding: "utf8",
  });
  assert.equal(forkRun.status, 0, `fork probe failed: ${forkRun.stderr}`);
  const forkEval = evaluateVaultFsAuditLog(forkLog, { vaultRoot: vault, allowedPrefixes: ["Agents"] });
  assert.ok(
    forkEval.violations.some(v => v.op === "unlink" && v.proc === "fork-child.mjs"),
    `expected forked worker unlink to be audited, got: ${JSON.stringify(forkEval.violations)}`,
  );

  console.log(
    `PASS vault-fs-audit self-test (${process.platform}): allowed=1/1, forbidden=${caughtOps.size} ops caught, forked-worker=ok`,
  );
} finally {
  await rm(root, { recursive: true, force: true });
}
