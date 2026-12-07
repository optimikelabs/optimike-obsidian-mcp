// Separate OS process simulating Obsidian Sync (`ob sync`) writing modified Markdown files.
import { open, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

const mode = process.argv[2]; // "single" | "bulk" | "restore"
const vaultDir = process.argv[3];
const queriesPath = process.argv[4];
const { f1Scenario } = JSON.parse(await readFile(queriesPath, "utf8"));

async function atomicWrite(targetPath, content) {
  const tmp = targetPath + ".sync-tmp-" + process.pid;
  const h = await open(tmp, "w", 0o644);
  try {
    await h.writeFile(content, "utf8");
    await h.sync();
  } finally {
    await h.close();
  }
  await rename(tmp, targetPath);
}

if (mode === "single") {
  const target = path.join(vaultDir, f1Scenario.targetPath);
  const tBefore = Date.now();
  await atomicWrite(target, f1Scenario.newContent);
  const tAfter = Date.now();
  console.log(JSON.stringify({ mode, pid: process.pid, path: f1Scenario.targetPath, tBefore, tAfter }));
} else if (mode === "bulk") {
  const count = Number(process.argv[5] || 15);
  const { readdir } = await import("node:fs/promises");
  const files = [];
  for (const dir of ["Architecture", "Operations", "Guides", "Recherches", "Projets", "Notes"]) {
    const entries = (await readdir(path.join(vaultDir, dir))).sort();
    for (const e of entries) {
      if (e.endsWith(".md") && (e.startsWith("fr-") || e.startsWith("en-"))) {
        files.push(path.join(dir, e));
      }
    }
  }
  const picked = files.slice(0, count);
  const tBefore = Date.now();
  for (const rel of picked) {
    const full = path.join(vaultDir, rel);
    const prev = await readFile(full, "utf8");
    await atomicWrite(full, prev + `\n<!-- sync-bulk-edit ${tBefore} -->\nMise à jour externe simulée par écrivain séparé à ${tBefore}.\n`);
  }
  const tAfter = Date.now();
  console.log(JSON.stringify({ mode, pid: process.pid, modifiedCount: picked.length, tBefore, tAfter }));
} else {
  throw new Error("Unknown writer mode: " + mode);
}
