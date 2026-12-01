import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { benchDirectory, benchMarkers } from "./fixtures.mjs";

export async function requireBenchMarkers(root) {
  try {
    if ((await lstat(root)).isDirectory() &&
        (await lstat(join(root, benchDirectory))).isDirectory() &&
        (await Promise.all(benchMarkers.map(path => lstat(join(root, path))))).every(stat => stat.isFile())) {
      return;
    }
  } catch (error) {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
  }
  throw new Error("missing-test-vault-markers");
}
