import { lstat, open, realpath } from "node:fs/promises";
import { join } from "node:path";
import versions from "./nativeOracleVersions.json" with { type: "json" };

export const ORACLE_VERSION_UNVERIFIED = "headless_oracle_version_unverified";
const limit = 32 * 1024;
const validVersion = /^\d{1,3}\.\d{1,3}\.\d{1,3}$/u;

async function versionAt(root: string, relative: string, property: string, pluginId?: string) {
  try {
    let path = root;
    let file;
    const parts = relative.split("/");
    for (const [index, segment] of parts.entries()) {
      path = join(path, segment);
      const entry = await lstat(path);
      if (index < parts.length - 1) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) return null;
      } else file = entry;
    }
    if (!file?.isFile() || file.isSymbolicLink() || file.size > limit) return null;
    const handle = await open(path, "r");
    try {
      const stat = await handle.stat();
      if (stat.dev !== file.dev || stat.ino !== file.ino || stat.size > limit) return null;
      const buffer = Buffer.alloc(limit + 1);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      if (bytesRead > limit) return null;
      const value = JSON.parse(buffer.toString("utf8", 0, bytesRead));
      if (!value || Array.isArray(value) || (pluginId && value.id !== pluginId)) return null;
      const version: unknown = value[property];
      return typeof version === "string" && validVersion.test(version) ? version : null;
    } finally { await handle.close(); }
  } catch { return null; }
}

export async function readHeadlessOracleVersions(vaultRoot: string) {
  const root = await realpath(vaultRoot).catch(() => undefined);
  const observed = async (path: string, key: string, pluginId?: string) =>
    root ? versionAt(root, path, key, pluginId) : null;
  const [obsidian, operon, basesBridge] = await Promise.all([
    observed(".obsidian/optimike-oracle-versions.json", "obsidian"),
    observed(".obsidian/plugins/operon/manifest.json", "version", "operon"),
    observed(".obsidian/plugins/obsidian-bases-bridge/manifest.json", "version", "obsidian-bases-bridge"),
  ]);
  const components = { obsidian, operon, basesBridge };
  return {
    observed: components, verified: versions,
    bases: obsidian === versions.obsidian && basesBridge === versions.basesBridge,
    operon: obsidian === versions.obsidian && operon === versions.operon,
  };
}

export type HeadlessOracleVersions = Awaited<ReturnType<typeof readHeadlessOracleVersions>>;

export function toolOracleDomain(name: string): "bases" | "operon" | undefined {
  // Existing durable receipts and recovery must remain reachable. These calls
  // reconcile an earlier seal and do not compile new domain behavior.
  if ((name !== "operon_status" && name.endsWith("_status")) || name.endsWith("_recover") || name === "operon_recover_mutation" ||
      name === "operon_list_pending_recoveries") return undefined;
  if (name.startsWith("bases_")) return "bases";
  if (name.startsWith("operon_")) return "operon";
  return undefined;
}
