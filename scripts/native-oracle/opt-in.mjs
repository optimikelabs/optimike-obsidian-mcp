import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

export function isOracleEntryPoint(url) {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === fileURLToPath(url);
  } catch (error) {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
    return false;
  }
}

export function requireOracleLab() {
  const OBSIDIAN_NATIVE_ORACLE_ENABLED = process.env.OBSIDIAN_NATIVE_ORACLE_ENABLED;
  if (OBSIDIAN_NATIVE_ORACLE_ENABLED !== "true") {
    throw new Error("Native oracle lab is disabled. Set OBSIDIAN_NATIVE_ORACLE_ENABLED=true to opt in.");
  }
  return { OBSIDIAN_NATIVE_ORACLE_ENABLED };
}
