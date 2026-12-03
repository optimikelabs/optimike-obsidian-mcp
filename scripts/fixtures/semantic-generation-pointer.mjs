import { rename, writeFile } from "node:fs/promises";

// Mirror the standalone producer's publish step; readers see one complete ID.
export async function activateGeneration(pointer, id) {
  const temp = pointer + ".next";
  await writeFile(temp, id + "\n");
  await rename(temp, pointer);
}
