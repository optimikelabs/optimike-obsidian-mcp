import { createHash } from "node:crypto";
import { realpath, stat } from "node:fs/promises";

export async function syncVaultBinding(vault: string): Promise<string> {
  return createHash("sha256").update(await realpath(vault), "utf8").digest("hex");
}

export async function syncReplicaBinding(vault: string): Promise<string> {
  const root = await realpath(vault);
  const { dev, ino } = await stat(root, { bigint: true });
  return createHash("sha256").update(JSON.stringify([root, String(dev), String(ino)])).digest("hex");
}
