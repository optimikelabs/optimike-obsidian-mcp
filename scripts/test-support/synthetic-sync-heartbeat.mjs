import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { syncVaultBinding } from "../../dist/services/syncVaultBinding.js";

export async function syntheticSyncHeartbeat(vault, filename, epochMs = Date.now()) {
  const resolved = path.relative(path.resolve(vault), path.resolve(filename));
  if (!path.isAbsolute(resolved) && resolved !== ".." && !resolved.startsWith(".." + path.sep)) {
    throw new Error("The synthetic receipt must be outside the test vault.");
  }
  const now = new Date(epochMs).toISOString();
  await mkdir(path.dirname(filename), { recursive: true });
  await writeFile(filename, JSON.stringify({
    version: 3, vaultBinding: await syncVaultBinding(vault), clientBinding: "a".repeat(64),
    heartbeatAt: now, state: "ok", lastSuccessfulPull: { startedAt: now, completedAt: now },
  }));
  return filename;
}
