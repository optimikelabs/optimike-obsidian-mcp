import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";

const require = createRequire(import.meta.url);
export const pluginId = "optimike-save-journal";
const profileStartup = process.env.SAVE_JOURNAL_STARTUP_PROFILE === "1";
export const count = 9_000;
export const recent = 2_250;
export const changed = recent - 1;
export const totalBytes = 94 * 1024 * 1024;
const day = 86_400_000;
const folders = Array.from({ length: 300 }, (_, i) => "Folder " + i);
export const title = i => folders[i % folders.length] + "/Note " + i + ".md";
const rest = totalBytes - 100 * 256 * 1024 - 900 * 24 * 1024;

function markdown(i) {
  const size = i < 100 ? 256 * 1024 : i < 1_000 ? 24 * 1024
    : Math.floor(rest / 8_000) + Number(i - 1_000 < rest % 8_000);
  const bytes = Buffer.alloc(size, "A synthetic project note with a paragraph of ordinary Markdown text.\n\n");
  bytes.write("# Fixture note " + i + "\n\n");
  return bytes;
}

export async function prepareVault(vault, { local, pluginDir }, base, { watchedExample = false, notes = count } = {}) {
  const { openJournal, DB_NAME, DEVICE_NAME } = require(join(resolve(base), "store.cjs"));
  const { vaultIdFor } = require(join(resolve(base), "paths.cjs"));
  if (profileStartup) {
    await copyFile(new URL("./startup-profile.cjs", import.meta.url), join(pluginDir, "startup-profile.cjs"));
    const worker = join(pluginDir, "worker.cjs");
    const source = await readFile(worker, "utf8");
    await writeFile(worker, 'if (!require("node:worker_threads").isMainThread) require("./startup-profile.cjs");\n' + source);
  }
  // Seed the same durable editor receipts and exact note bytes in both arms
  // using the base schema. This models an existing vault at plugin activation.
  for (const folder of folders.slice(0, notes)) await mkdir(join(vault, folder));
  for (let i = 0; i < notes; i += 16) {
    await Promise.all(Array.from({ length: Math.min(16, notes - i) }, (_, offset) => {
      const index = i + offset;
      const bytes = markdown(index);
      if (!watchedExample && index === changed) bytes.write("# External change");
      return writeFile(join(vault, title(index)), bytes);
    }));
  }
  const now = Date.now();
  const root = join(local, pluginId);
  const journal = openJournal({ root, vault, syncRoots: [], now: () => now });
  const directory = journal.directory;
  journal.close();
  const db = new DatabaseSync(join(directory, DB_NAME));
  const device = new DatabaseSync(join(root, DEVICE_NAME));
  try {
    const { id, actorId } = device.prepare("SELECT id, actorId FROM device").get();
    const vaultId = vaultIdFor(vault);
    const add = db.prepare(`INSERT INTO entries
      (seq, deviceId, vaultId, path, savedAt, capturedMs, sha256, size, origin, event, actorId)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'editor-save', 'modify', ?)`);
    const head = db.prepare("INSERT INTO heads VALUES (?, ?)");
    const blob = db.prepare("INSERT INTO blobs VALUES (?, ?)");
    db.exec("BEGIN IMMEDIATE");
    let storedBytes = 0;
    for (let i = 0; i < notes; i++) {
      const bytes = markdown(i);
      storedBytes += bytes.length;
      const digest = createHash("sha256").update(bytes).digest("hex");
      const captured = now - (i < recent ? 10 : 60) * day;
      blob.run(digest, bytes);
      head.run(title(i), digest);
      add.run(i + 1, id, vaultId, title(i), new Date(captured).toISOString(), captured, digest, bytes.length, actorId);
    }
    if (notes === count) assert.equal(storedBytes, totalBytes);
    if (watchedExample) {
      const bytes = Buffer.from("Initial\n");
      const digest = createHash("sha256").update(bytes).digest("hex");
      blob.run(digest, bytes);
      head.run("Example.md", digest);
      add.run(notes + 1, id, vaultId, "Example.md", new Date(now - day).toISOString(),
        now - day, digest, bytes.length, actorId);
      db.prepare("INSERT INTO retention_active (path, seq) VALUES (?, ?)").run("Example.md", notes + 1);
    }
    db.exec("COMMIT");
    device.prepare("UPDATE device SET seq = ?").run(notes + Number(watchedExample));
  } finally { db.close(); device.close(); }
}
