// D8 Read-Only Guard Verifier: snapshots exact path, size, mtimeNs, sha256 of every file in a directory tree.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import path from "node:path";

async function shaFile(p) {
  const h = createHash("sha256");
  for await (const c of createReadStream(p)) h.update(c);
  return h.digest("hex");
}

export async function snapshotTree(rootDir) {
  const out = {};
  async function walk(rel) {
    const abs = rel ? path.join(rootDir, rel) : rootDir;
    const entries = (await readdir(abs)).sort();
    for (const name of entries) {
      const childRel = rel ? `${rel}/${name}` : name;
      const childAbs = path.join(rootDir, childRel);
      const st = await lstat(childAbs, { bigint: true });
      if (st.isDirectory()) await walk(childRel);
      else if (st.isFile()) {
        out[childRel] = {
          size: Number(st.size),
          mtimeNs: st.mtimeNs.toString(),
          ino: st.ino.toString(),
          sha256: await shaFile(childAbs),
        };
      }
    }
  }
  await walk("");
  return out;
}

export function diffTrees(before, after) {
  const diffs = [];
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const k of [...keys].sort()) {
    if (!before[k]) diffs.push({ path: k, kind: "added" });
    else if (!after[k]) diffs.push({ path: k, kind: "deleted" });
    else if (before[k].sha256 !== after[k].sha256 || before[k].size !== after[k].size || before[k].mtimeNs !== after[k].mtimeNs) {
      diffs.push({ path: k, kind: "modified", before: before[k], after: after[k] });
    }
  }
  return diffs;
}
