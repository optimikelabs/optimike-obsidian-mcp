import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export const readiness = {
  "ParityJudgeReady.md": "# Metadata readiness target\n",
  "ParityJudgeProbe.md": "[[ParityJudgeReady]]\n",
};
export const snapshotCorpusId = "snapshot-parity";
export const probe = { source: "ParityJudgeProbe.md", target: "ParityJudgeReady.md" };

export function safeRelativePath(path) {
  return typeof path === "string" && !/[\x00-\x1f\\]/u.test(path) &&
    path.split("/").every((part) => part.length > 0 && !part.startsWith("."));
}

export async function readSnapshotInput(input) {
  const { files, bases } = JSON.parse(await readFile(input, "utf8"));
  if (!files || typeof files !== "object" || Array.isArray(files) || !Array.isArray(bases) ||
      Object.entries(files).some(([path, content]) => !safeRelativePath(path) || typeof content !== "string") ||
      !Object.entries(readiness).every(([path, content]) => files[path] === content) ||
      bases.some(({ path, view }) => !safeRelativePath(path) || !path.endsWith(".base") ||
        !Object.hasOwn(files, path) || typeof view !== "string" || !view)) {
    throw new Error("Invalid snapshot oracle input");
  }
  return {
    files, bases, probe, corpusId: snapshotCorpusId,
    corpusDigest: createHash("sha256").update(JSON.stringify({ files, bases })).digest("hex"),
  };
}

export async function writeSnapshotFiles(root, files) {
  for (const [path, content] of Object.entries(files)) {
    const target = join(root, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content, { flag: "wx" });
  }
}
