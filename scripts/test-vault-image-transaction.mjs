import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { verifyVaultWriteHistory } from "./vault-write-history.mjs";
import { syntheticSyncHeartbeat } from "./test-support/synthetic-sync-heartbeat.mjs";

const id = "443c6631-8087-46c4-9440-20eeab30ab4b";
const names = ["Note.md", "Registry.json", "Source.md"];
const original = [null, Buffer.from("old registry\n"), Buffer.from("original source\n")];
const published = [Buffer.from("agent note\n"), Buffer.from("new registry\n"), null];
const hash = value => value === null ? null : createHash("sha256").update(value).digest("hex");
const edits = () => names.flatMap((name, index) => process.platform === "win32" && index === 1 ? [] : [
  { path: name, before: original[index], after: published[index] },
]);

if (process.argv[2] === "child") {
  const vault = process.argv[3];
  const cut = Number(process.argv[4] ?? 0);
  const mutant = process.argv[5] === "omit-file-fsync";
  const descriptors = new Map();
  const flushed = new Set();
  if (mutant) {
    const { openSync, closeSync, fsyncSync } = fs;
    fs.openSync = (...args) => {
      const descriptor = openSync(...args);
      descriptors.set(descriptor, String(args[0]));
      return descriptor;
    };
    fs.closeSync = descriptor => { descriptors.delete(descriptor); closeSync(descriptor); };
    fs.fsyncSync = descriptor => {
      const filename = descriptors.get(descriptor);
      if (filename?.includes(".mcp-tx-") && filename.endsWith("-0.tmp")) return;
      flushed.add(filename);
      fsyncSync(descriptor);
    };
    syncBuiltinESMExports();
  }
  const { VaultImageTransaction } = await import("../dist/services/operations/vaultImageTransaction.js");
  const trace = [];
  const alternativeJournal = process.argv[5] === "other-journal"
    ? path.join(path.dirname(vault), "alternative.sqlite") : undefined;
  const transaction = new VaultImageTransaction(vault, alternativeJournal, call => {
    trace.push(call);
    if (cut === trace.length) process.exit(97);
  });
  if (alternativeJournal) {
    await assert.rejects(transaction.seal(edits(), id),
      error => error.details?.reasonCode === "headless_vault_journal_mismatch");
    process.exit(0);
  }
  const seal = await transaction.seal(edits(), id);
  const receipt = await transaction.apply(id, seal.digest);
  assert.equal(receipt.state, "committed");
  if (mutant) {
    // A process death alone does not discard OS buffers. Emulate that part
    // of power loss only for the acknowledged file with no durability barrier.
    const witness = path.join(vault, `.mcp-tx-${id}-0.tmp`);
    if (!flushed.has(witness)) await fsp.unlink(path.join(vault, names[0]));
  }
  if (process.argv[5] === "rollback") {
    const inverse = await transaction.revertPlan(id);
    assert.equal((await transaction.apply(inverse.id, inverse.digest)).state, "committed");
  }
  process.stdout.write(JSON.stringify({ trace, receipt }) + "\n");
} else {
  const base = await fsp.mkdtemp(path.join(os.tmpdir(), "vault-image-transaction-"));
  const entry = fileURLToPath(import.meta.url);
  async function setup(tag) {
    const folder = path.join(base, tag);
    const vault = path.join(folder, "vault");
    await fsp.mkdir(vault, { recursive: true });
    await Promise.all(names.map((file, index) => original[index] === null ? undefined :
      fsp.writeFile(path.join(vault, file), original[index])));
    const heartbeat = await syntheticSyncHeartbeat(vault, path.join(folder, "heartbeat.json"));
    const launch = (cut = 0, action = "") => {
      const system = process.platform === "win32" ? { SystemRoot: process.env.SystemRoot, Path: path.dirname(process.execPath) } :
        { PATH: path.dirname(process.execPath) + ":/usr/bin:/bin" };
      const result = spawnSync(process.execPath, [entry, "child", vault, String(cut), action], {
        cwd: process.cwd(), encoding: "utf8", timeout: 15_000, windowsHide: true,
        env: { ...system, TMPDIR: folder, TEMP: folder, TMP: folder, HOME: folder, USERPROFILE: folder, LOCALAPPDATA: folder,
          TZ: "UTC", XDG_STATE_HOME: folder, OBSIDIAN_RUNTIME_MODE: "headless-filesystem", OBSIDIAN_VAULT: vault,
          ...(action === "other-journal" ? { LOCALAPPDATA: path.join(folder, "other-profile"),
            XDG_STATE_HOME: path.join(folder, "other-profile") } : {}),
          MCP_HEADLESS_GOVERNED_JOURNAL_PATH: path.join(folder, "journal.sqlite"),
          OBSIDIAN_SYNC_HEARTBEAT_FILE: heartbeat, MCP_WRITE_MODE: "full", MCP_VAULT_INSTRUCTIONS: "off" },
      });
      assert.ifError(result.error);
      return result;
    };
    return { vault, launch };
  }
  async function verify(vault, expected, external = false) {
    const contents = await Promise.all(names.map(name =>
      fsp.readFile(path.join(vault, name)).catch(error => { if (error.code === "ENOENT") return null; throw error; })));
    assert.deepEqual(contents, expected);
    const artifacts = (await fsp.readdir(vault)).filter(name => name.startsWith(".mcp-tx-"));
    assert.deepEqual(artifacts, [], external ? "Unexplained witness paths remain" : "Recovered staging files remain");
  }
  const expected = published.map((bytes, index) => process.platform === "win32" && index === 1 ? original[index] : bytes);
  try {
    const regular = await setup("normal");
    const run = regular.launch();
    assert.equal(run.status, 0, run.stderr);
    const { trace } = JSON.parse(run.stdout);
    assert.ok(trace.includes("stage.fsync") && trace.includes("publish.link") && trace.includes("publish.remove"));
    if (process.platform !== "win32") assert.ok(trace.includes("publish.exchange") && trace.includes("directory.fsync"));
    await verify(regular.vault, expected);
    const alternative = regular.launch(0, "other-journal");
    assert.equal(alternative.status, 0, alternative.stderr);
    for (const [index, call] of trace.entries()) {
      const fixture = await setup("cut-" + index);
      const cut = fixture.launch(index + 1);
      assert.equal(cut.status, 97, call + "\n" + cut.stderr);
      const resumed = fixture.launch();
      assert.equal(resumed.status, 0, call + "\n" + resumed.stderr);
      await verify(fixture.vault, expected);
    }
    const rollback = await setup("rollback");
    assert.equal(rollback.launch(0, "rollback").status, 0);
    await verify(rollback.vault, original);

    const db = new DatabaseSync(path.join(path.dirname(regular.vault), "journal.sqlite"), { readOnly: true });
    let recorded;
    try {
      recorded = db.prepare(`SELECT state, proof_json FROM headless_write_history
        WHERE family='images' AND operation_id=? AND state IN ('requested','confirmed','failed','uncertain')
        ORDER BY sequence`).all(id).map(row => ({
          type: row.state, id, ...JSON.parse(row.proof_json),
        }));
    } finally { db.close(); }
    assert.deepEqual(recorded.map(event => event.type), ["requested", "confirmed"]);
    const history = [
      ...names.map((name, index) => ({ type: "initial", path: name, sha256: hash(original[index]) })),
      ...recorded,
    ];
    const audit = async vault => Promise.all(names.map(async name => ({ type: "observe", path: name,
      sha256: hash(await fsp.readFile(path.join(vault, name)).catch(error => {
        if (error.code === "ENOENT") return null;
        throw error;
      })),
    })));
    assert.deepEqual(verifyVaultWriteHistory([...history, ...await audit(regular.vault)]), []);
    const mutant = await setup("mutant");
    const defective = mutant.launch(0, "omit-file-fsync");
    assert.equal(defective.status, 0, defective.stderr);
    assert.deepEqual(verifyVaultWriteHistory([...history, { type: "crash" }, ...await audit(mutant.vault)]).map(e => e.path), ["Note.md"]);
    assert.deepEqual(verifyVaultWriteHistory([...history, { type: "external", path: "Note.md", sha256: null },
      ...await audit(mutant.vault)]), []);
    console.log(`PASS ${trace.length}/${trace.length} cut points, idempotent inverse, and missing-fsync history mutant`);
  } finally {
    await fsp.rm(base, { recursive: true, force: true });
  }
}
