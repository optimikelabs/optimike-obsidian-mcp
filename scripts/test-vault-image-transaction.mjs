import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Multi-image transactions (tranche 14, ported from #274): a real stop of the
// lock worker at every disk call, resume, inverse and divergence. Synthetic
// vaults and receipts only. Replacement needs a native exchange (not Windows).
const id = "443c6631-8087-46c4-9440-20eeab30ab4b";
const names = ["Note.md", "Registry.json", "Source.md"];
const original = [null, Buffer.from("old registry\n"), Buffer.from("original source\n")];
const published = [Buffer.from("agent note\n"), Buffer.from("new registry\n"), null];
const exchange = process.platform !== "win32";
const edits = () => names.flatMap((name, index) => !exchange && index === 1 ? [] : [
  { path: name, before: original[index], after: published[index] },
]);

if (process.argv[2] === "child") {
  const [vault, state, action, receipt] = process.argv.slice(3);
  const { createFilesystemWriteAuthority } = await import("../dist/services/operations/headlessWriteAuthority.js");
  const { VaultImageTransaction } = await import("../dist/services/operations/vaultImageTransaction.js");
  const transaction = new VaultImageTransaction(createFilesystemWriteAuthority(vault, state), { file: receipt, maximumAge: 180 });
  try {
    const seal = transaction.seal(edits(), id);
    let result = await transaction.apply(id, seal.digest);
    if (action === "rollback") {
      assert.equal(result.state, "committed");
      const inverse = transaction.revertPlan(id);
      result = await transaction.apply(inverse.id, inverse.digest);
    } else if (action === "revert-divergent") {
      const inverse = transaction.revertPlan(id);
      result = { source: result, inverse: await transaction.apply(inverse.id, inverse.digest) };
    }
    process.stdout.write(JSON.stringify(result) + "\n");
  } catch (error) {
    process.stdout.write(JSON.stringify({ error: error.message, details: error.details }) + "\n");
    process.exit(98);
  }
} else {
  const scratch = await realpath(await mkdtemp(path.join(os.tmpdir(), "vault-image-transaction-")));
  const entry = fileURLToPath(import.meta.url);
  const { syncVaultBinding } = await import("../dist/services/syncVaultBinding.js");
  const sha = value => createHash("sha256").update(value).digest("hex");
  async function setup(tag) {
    const folder = path.join(scratch, tag);
    const vault = path.join(folder, "vault");
    const state = path.join(folder, "state");
    await mkdir(vault, { recursive: true });
    await Promise.all(names.map((file, index) => original[index] && writeFile(path.join(vault, file), original[index])));
    const receipt = path.join(folder, "receipt.json");
    const now = Date.now();
    await writeFile(receipt, JSON.stringify({ version: 3, vaultBinding: await syncVaultBinding(vault), clientBinding: "b".repeat(64),
      heartbeatAt: new Date(now - 1_000).toISOString(), state: "ok",
      lastSuccessfulPull: { startedAt: new Date(now - 3_000).toISOString(), completedAt: new Date(now - 2_000).toISOString() } }));
    const launch = (action = "apply", extra = {}) => {
      const result = spawnSync(process.execPath, [entry, "child", vault, state, action, receipt], {
        cwd: process.cwd(), encoding: "utf8", timeout: 60_000, windowsHide: true,
        env: { ...process.env, NODE_ENV: "test", TZ: "UTC", LOCALAPPDATA: folder, XDG_STATE_HOME: folder, ...extra },
      });
      assert.ifError(result.error);
      return { status: result.status, body: result.stdout.trim() ? JSON.parse(result.stdout.trim().split("\n").at(-1)) : undefined, stderr: result.stderr };
    };
    return { folder, vault, launch };
  }
  const contents = vault => Promise.all(names.map(name => readFile(path.join(vault, name)).catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  })));
  const leftovers = async vault => (await readdir(vault)).filter(name => name.startsWith(".mcp-tx-"));
  const expected = published.map((bytes, index) => !exchange && index === 1 ? original[index] : bytes);
  const outcomes = [];
  try {
    const regular = await setup("normal");
    const tracePath = path.join(regular.folder, "trace.txt");
    const run = regular.launch("apply", { OPTIMIKE_TEST_IMAGE_TRANSACTION_TRACE: tracePath });
    assert.equal(run.status, 0, JSON.stringify(run.body) + run.stderr);
    assert.equal(run.body.state, "committed");
    const trace = (await readFile(tracePath, "utf8")).trim().split("\n");
    assert.ok(trace.includes("stage.fsync") && trace.includes("publish.link") && trace.includes("publish.remove"), trace.join(","));
    if (exchange) assert.ok(trace.includes("publish.exchange") && trace.includes("directory.fsync"));
    assert.deepEqual(await contents(regular.vault), expected);
    assert.deepEqual(await leftovers(regular.vault), []);
    const again = regular.launch();
    assert.equal(again.body.state, "committed", "idempotent apply");
    assert.deepEqual(await contents(regular.vault), expected);
    outcomes.push(`normal: ${trace.length} disk calls`);

    // A real worker stop after each disk call, then the same apply resumes.
    let half = 0;
    for (const [index, call] of trace.entries()) {
      const fixture = await setup("cut-" + index);
      const cut = fixture.launch("apply", { OPTIMIKE_TEST_IMAGE_TRANSACTION_CUT: String(index + 1) });
      assert.equal(cut.status, 98, `${call}: the stop is reported as an error ${JSON.stringify(cut.body)}`);
      assert.equal(cut.body.details?.reasonCode, "headless_vault_lock_worker_stopped", call);
      const atStop = await contents(fixture.vault);
      atStop.forEach((value, file) => {
        const allowed = [original[file], expected[file]].map(item => item === null ? null : sha(item));
        if (!allowed.includes(value === null ? null : sha(value))) half++;
      });
      const resumed = fixture.launch();
      assert.equal(resumed.status, 0, call + " " + JSON.stringify(resumed.body) + resumed.stderr);
      assert.equal(resumed.body.state, "committed", call);
      assert.deepEqual(await contents(fixture.vault), expected, call);
      assert.deepEqual(await leftovers(fixture.vault), [], call + ": witness left");
    }
    assert.equal(half, 0, "no half-written file at any stop");
    outcomes.push(`stops: ${trace.length} points, 0 half-written files, all resumed`);

    const rollback = await setup("rollback");
    const reverted = rollback.launch("rollback");
    assert.equal(reverted.body.state, "committed", JSON.stringify(reverted.body));
    assert.deepEqual(await contents(rollback.vault), original);
    assert.deepEqual(await leftovers(rollback.vault), []);
    outcomes.push("inverse restores every original image");

    // External change before apply: nothing is touched.
    const before = await setup("conflict");
    await writeFile(path.join(before.vault, "Source.md"), "external\n");
    const refused = before.launch();
    assert.equal(refused.body.state, "conflict", JSON.stringify(refused.body));
    assert.deepEqual(await contents(before.vault), [null, original[1], Buffer.from("external\n")]);
    assert.deepEqual(await leftovers(before.vault), []);
    outcomes.push("external change before apply: conflict, vault unchanged");

    // External change of a later file: the earlier effects stay witnessed, the
    // external bytes are never overwritten, and the inverse restores the rest.
    const midway = await setup("midway");
    const sourcePath = path.join(midway.vault, "Source.md");
    const tx = path.join(midway.folder, "midway-trace.txt");
    // Stop the worker after the earlier files are published, then edit the last one.
    const lastIndex = edits().length - 1;
    const probe = await setup("midway-probe");
    probe.launch("apply", { OPTIMIKE_TEST_IMAGE_TRANSACTION_TRACE: tx });
    const calls = (await readFile(tx, "utf8")).trim().split("\n");
    let commits = 0;
    const cutAt = calls.findIndex(call => call === "journal.commit" && ++commits === 1 + 3 * lastIndex) + 1;
    assert.ok(cutAt > 0);
    const stopped = midway.launch("apply", { OPTIMIKE_TEST_IMAGE_TRANSACTION_CUT: String(cutAt) });
    assert.equal(stopped.status, 98);
    await writeFile(sourcePath, "external\n");
    const diverged = midway.launch("revert-divergent");
    assert.equal(diverged.body.source.state, "uncertain", JSON.stringify(diverged.body));
    assert.equal(diverged.body.inverse.state, "committed", JSON.stringify(diverged.body));
    assert.deepEqual(await contents(midway.vault), [null, original[1], Buffer.from("external\n")]);
    assert.deepEqual(await leftovers(midway.vault), []);
    outcomes.push("divergence midway: uncertain, external bytes kept, earlier effects reverted");
    for (const line of outcomes) console.log("PASS " + line);
  } catch (error) {
    console.log("FAIL " + (error.stack ?? error.message));
    process.exitCode = 1;
  } finally {
    await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
  }
}
