import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { safeRelativePath } from "../snapshot-input.mjs";

import { benchMarkers } from "./fixtures.mjs";
import { requireBenchMarkers } from "./bench-markers.mjs";

const maxBytes = 8 * 1024 * 1024;

function entryLimit(value) {
  if (value === undefined || value === "") return 5_000;
  const limit = Number(value);
  if (!/^\d+$/u.test(value) || !Number.isInteger(limit) || limit < 1 || limit > 50_000) {
    throw new Error("invalid-entry-limit");
  }
  return limit;
}
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const signature = (stat) => [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");

async function inventory(root, maxEntries) {
  const manifest = new Map();
  let bytes = 0;
  async function visit(path) {
    const absolute = join(root, path);
    const stat = await lstat(absolute, { bigint: true });
    if (manifest.size >= maxEntries) throw new Error("snapshot-capacity");
    manifest.set(path, signature(stat));
    if (stat.isDirectory()) {
      for (const name of (await readdir(absolute)).sort()) {
        if (name.startsWith(".")) continue;
        const next = path ? path + "/" + name : name;
        if (!safeRelativePath(next)) throw new Error("snapshot-path");
        await visit(next);
      }
    } else {
      if (!stat.isFile() || !/\.(?:md|base)$/iu.test(path)) throw new Error("snapshot-unsupported-entry");
      bytes += Number(stat.size);
      if (bytes > maxBytes) throw new Error("snapshot-capacity");
    }
  }
  await visit("");
  return manifest;
}

export async function copyStable(root, configuredLimit) {
  const maxEntries = entryLimit(configuredLimit);
  await requireBenchMarkers(root);
  const before = await inventory(root, maxEntries);
  if (!benchMarkers.every(path => before.has(path))) throw new Error("missing-test-vault-markers");
  const files = Object.create(null);
  let bytes = 0;
  for (const [path, expected] of before) {
    if (!/\.(?:md|base)$/iu.test(path)) continue;
    const handle = await open(join(root, path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat({ bigint: true });
      if (signature(stat) !== expected || !stat.isFile()) throw new Error("snapshot-race");
      const length = Number(stat.size);
      bytes += length;
      if (bytes > maxBytes) throw new Error("snapshot-capacity");
      const buffer = Buffer.alloc(length + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (offset !== length || signature(await handle.stat({ bigint: true })) !== expected) {
        throw new Error("snapshot-race");
      }
      files[path] = decoder.decode(buffer.subarray(0, length));
    } finally {
      await handle.close();
    }
  }
  const after = await inventory(root, maxEntries);
  if (after.size !== before.size || [...before].some(([path, stat]) => after.get(path) !== stat)) {
    throw new Error("snapshot-race");
  }
  return files;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      process.stdout.write(JSON.stringify(await copyStable("/source", process.env.JUDGE_SNAPSHOT_MAX_ENTRIES)));
      break;
    } catch (error) {
      if (!(["ENOENT", "ENOTDIR", "ELOOP"].includes(error.code) || error.message === "snapshot-race") || attempt === 2) {
        // Never put filenames or vault content on a console or in the journal.
        console.error("Snapshot rejected");
        process.exitCode = 1;
        break;
      }
      await delay(250);
    }
  }
}
