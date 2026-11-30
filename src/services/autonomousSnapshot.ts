import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, link, lstat, mkdir, open, readFile, readdir, realpath, rm, statfs, writeFile } from "node:fs/promises";
import path from "node:path";

const maxFileBytes = 64 * 1024 * 1024;
const maxFiles = 100_000;
const noFollow = constants.O_NOFOLLOW ?? 0;
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

export function inside(root: string, candidate: string) {
  const relative = path.relative(root, candidate);
  return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep));
}

export async function lowSpace(root: string, minimum: number) {
  const info = await statfs(root, { bigint: true });
  return info.bavail * info.bsize < BigInt(minimum);
}

type Entry = { path: string; sha256: string };
type Inventory = Map<string, string>;

async function inventory(root: string) {
  const files: Inventory = new Map();
  let count = 0;
  async function visit(directory: string, depth: number) {
    if (depth > 64) throw new Error("Snapshot directory depth exceeded.");
    for (const { name } of await readdir(directory, { withFileTypes: true })) {
      if (++count > maxFiles) throw new Error("Snapshot entry limit exceeded.");
      const absolute = path.join(directory, name);
      const entry = await lstat(absolute, { bigint: true });
      if (entry.isDirectory()) {
        if (await realpath(absolute) !== absolute) throw new Error("Snapshot contains a directory alias.");
        const relative = path.relative(root, absolute).split(path.sep).join("/");
        files.set(relative + "/", "");
        await visit(absolute, depth + 1);
      } else {
        if (!entry.isFile() || entry.nlink !== 1n || entry.size > BigInt(maxFileBytes)) {
          throw new Error("Snapshot contains an unsupported file.");
        }
        const relative = path.relative(root, absolute).split(path.sep).join("/");
        if (relative.includes("\\")) throw new Error("Snapshot contains an ambiguous path.");
        files.set(relative, fingerprint(entry));
      }
    }
  }
  await visit(root, 0);
  return files;
}

function fingerprint(entry: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }) {
  return [entry.dev, entry.ino, entry.size, entry.mtimeNs, entry.ctimeNs].join(":");
}

export async function snapshotVault(vault: string, state: string, minimum: number) {
  const blobs = path.join(state, "blobs");
  await mkdir(blobs, { recursive: true, mode: 0o700 });
  const files = await inventory(vault);
  const entries: Entry[] = [];
  for (const [relative, identity] of files) {
    if (!identity) continue;
    const handle = await open(path.join(vault, relative), constants.O_RDONLY | noFollow);
    let bytes: Buffer;
    try {
      if (fingerprint(await handle.stat({ bigint: true })) !== identity) throw new Error("Vault changed during snapshot.");
      bytes = await handle.readFile();
      if (fingerprint(await handle.stat({ bigint: true })) !== identity || bytes.length > maxFileBytes) {
        throw new Error("Vault changed during snapshot.");
      }
    } finally {
      await handle.close();
    }
    const sha256 = digest(bytes);
    const blob = path.join(blobs, sha256);
    try {
      if (!(await lstat(blob)).isFile()) throw new Error("Invalid snapshot blob.");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (await lowSpace(state, minimum + bytes.length)) throw new Error("Insufficient snapshot capacity.");
      const temporary = path.join(blobs, randomUUID());
      try {
        await writeFile(temporary, bytes, { flag: "wx", mode: 0o600, flush: true });
        await link(temporary, blob);
      } finally {
        await rm(temporary, { force: true });
      }
    }
    entries.push({ path: relative, sha256 });
  }
  const final = await inventory(vault);
  if (files.size !== final.size || [...files].some(([name, value]) => final.get(name) !== value)) {
    throw new Error("Vault changed during snapshot.");
  }
  const manifest = JSON.stringify({ version: 1, entries, directories: [...files.keys()].filter(name => name.endsWith("/")) });
  if (await lowSpace(state, minimum + Buffer.byteLength(manifest))) throw new Error("Insufficient snapshot capacity.");
  const id = randomUUID();
  await writeFile(path.join(state, id + ".snapshot.json"), manifest, { flag: "wx", mode: 0o600, flush: true });
  return id;
}

export async function restoreSnapshot(state: string, id: string, destination: string, minimum: number) {
  if (!/^[a-f0-9-]{36}$/u.test(id)) throw new Error("Invalid snapshot ID.");
  const manifest = JSON.parse(await readFile(path.join(state, id + ".snapshot.json"), "utf8")) as {
    version: number; entries: Entry[]; directories: string[];
  };
  if (manifest.version !== 1 || !Array.isArray(manifest.entries) || !Array.isArray(manifest.directories)) {
    throw new Error("Invalid snapshot manifest.");
  }
  // Restore into a fresh directory. A failed restore is kept for inspection.
  await mkdir(destination);
  const root = await realpath(destination);
  const resolve = (relative: string) => {
    const parts = relative.replace(/\/$/u, "").split("/");
    const target = path.resolve(root, ...parts);
    if (parts.some(part => !part || part === "." || part === ".." || /[\\:\x00-\x1f]/u.test(part)) ||
        !inside(root, target) || root === target) throw new Error("Invalid snapshot path.");
    return target;
  };
  for (const directory of manifest.directories) await mkdir(resolve(directory), { recursive: true });
  for (const entry of manifest.entries) {
    if (!/^[a-f0-9]{64}$/u.test(entry.sha256)) throw new Error("Invalid snapshot digest.");
    const blob = path.join(state, "blobs", entry.sha256);
    const info = await lstat(blob);
    if (!info.isFile() || info.size > maxFileBytes || digest(await readFile(blob)) !== entry.sha256) {
      throw new Error("Invalid snapshot blob.");
    }
    if (await lowSpace(root, minimum + info.size)) throw new Error("Insufficient restore capacity.");
    const restored = resolve(entry.path);
    await copyFile(blob, restored, constants.COPYFILE_EXCL);
    if (digest(await readFile(restored)) !== entry.sha256) throw new Error("Restored snapshot bytes differ.");
  }
  return manifest.entries.length;
}
