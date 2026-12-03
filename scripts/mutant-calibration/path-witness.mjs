// Run next to the pinned A suite. Measure actual directory aliasing before drawing a conclusion.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import "./test-support/isolated-state.mjs";

const dir = mkdtempSync(path.join(os.tmpdir(), "path-identity-"));
process.env.OBSIDIAN_RUNTIME_MODE = "headless-filesystem";
process.env.OBSIDIAN_VAULT = dir;
const { SyncReconciler } = await import("../dist/services/syncReconciler/reconciler.js");
const { SyncReconcilerLedger } = await import("../dist/services/syncReconciler/ledger.js");
const ledger = new SyncReconcilerLedger(path.join(dir, "ledger.sqlite"));
const service = new SyncReconciler({ vaultRoot: dir, ledger, serverDevices: ["server"],
  history: { close() {} } });
const sha = text => createHash("sha256").update(text).digest("hex");
try {
  const name = "Café.md";
  writeFileSync(path.join(dir, name), "one\n");
  service.recordWrite({ path: name, operationId: "first", beforeText: "", afterText: "one\n",
    beforeSha256: sha(""), afterSha256: sha("one\n") });
  const canonical = statSync(path.join(dir, name));
  for (const alias of ["café.md", name.normalize("NFD")]) {
    const actual = statSync(path.join(dir, alias), { throwIfNoEntry: false });
    if (!actual || actual.dev !== canonical.dev || actual.ino !== canonical.ino) {
      console.log(JSON.stringify({ alias, sameFile: false }));
      continue;
    }
    const ids = p => ledger.writesFor(p).map(w => w.operationId);
    assert.deepEqual(ids(name), ["first"]);
    console.log(JSON.stringify({ alias, sameFile: true, exact: ids(name), aliasReads: ids(alias) }));
  }
} finally {
  service.stop();
  ledger.close();
  rmSync(dir, { recursive: true, force: true });
}
