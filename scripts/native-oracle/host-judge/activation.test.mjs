import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("both judge entry points exit successfully without Docker or filesystem effects by default", async () => {
  const root = await mkdtemp(join(tmpdir(), "native-judge-disabled-"));
  try {
    for (const entry of ["run.mjs", "fault-regression.mjs"]) {
      const result = spawnSync(process.execPath, [
        fileURLToPath(new URL(entry, import.meta.url)),
        "--deb", "unused.deb", "--out-dir", join(root, "out"),
      ], {
        cwd: root,
        env: { PATH: root, HOME: root, USERPROFILE: root },
        encoding: "utf8",
        timeout: 10_000,
      });
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /disabled/u);
      assert.deepEqual(await readdir(root), []);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
