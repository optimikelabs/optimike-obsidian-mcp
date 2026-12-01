import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { benchDirectory, benchMarkers } from "./fixtures.mjs";
import { publishVerdict } from "./publish.mjs";
import { copyStable } from "./snapshot.mjs";

async function withBench(run) {
  const root = await mkdtemp(join(tmpdir(), "native-judge-bench-"));
  const vault = join(root, "vault");
  try {
    await mkdir(join(vault, benchDirectory), { recursive: true });
    for (const path of benchMarkers) await writeFile(join(vault, path), "marker\n");
    await run(root, vault);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("the snapshot accepts 1,634 entries by default and enforces a configured limit", async () => {
  await withBench(async (_, vault) => {
    // Root + marker directory + three marker files + 1,629 more files.
    for (let i = 0; i < 1_629; i++) await writeFile(join(vault, "Note-" + i + ".md"), "sample\n");
    assert.equal(Object.keys(await copyStable(vault)).length, 1_632);
    await assert.rejects(copyStable(vault, "1633"), { message: "snapshot-capacity" });
    assert.equal(Object.keys(await copyStable(vault, "1634")).length, 1_632);
    await assert.rejects(copyStable(vault, "50001"), { message: "invalid-entry-limit" });
  });
});

test("marker checks precede snapshot traversal and fence verdict publication", async () => {
  await withBench(async (root, vault) => {
    const marker = join(vault, benchMarkers[0]);
    const unsupported = join(vault, "Unsupported.txt");
    await unlink(marker);
    await writeFile(unsupported, "not part of the bench");
    await assert.rejects(copyStable(vault), { message: "missing-test-vault-markers" });
    await unlink(unsupported);
    await writeFile(marker, "marker\n");
    assert.ok(Object.hasOwn(await copyStable(vault), benchMarkers[0]));

    const state = join(root, "state");
    await mkdir(state);
    const input = join(root, "verdict.json");
    await writeFile(input, JSON.stringify({
      recordedAt: "2026-11-30T00:00:00.000Z",
      runId: "12345678-1234-1234-1234-123456789abc",
      status: "pass",
    }));
    await unlink(marker); // The earlier successful snapshot must not authorize later writes.
    await assert.rejects(publishVerdict(vault, state, input), { message: "missing-test-vault-markers" });
    assert.deepEqual(await readdir(state), []);
    await mkdir(marker);
    await assert.rejects(publishVerdict(vault, state, input), { message: "missing-test-vault-markers" });
    assert.deepEqual(await readdir(state), []);
    await rmdir(marker);
    await writeFile(marker, "marker\n");
    assert.equal(JSON.parse(await publishVerdict(vault, state, input)).status, "pass");
    assert.ok((await readdir(join(state, "juge"))).includes("dernier.json"));
  });
});
