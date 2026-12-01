export function requireOracleLab() {
  const OBSIDIAN_NATIVE_ORACLE_ENABLED = process.env.OBSIDIAN_NATIVE_ORACLE_ENABLED;
  if (OBSIDIAN_NATIVE_ORACLE_ENABLED !== "true") {
    throw new Error("Native oracle lab is disabled. Set OBSIDIAN_NATIVE_ORACLE_ENABLED=true to opt in.");
  }
  return { OBSIDIAN_NATIVE_ORACLE_ENABLED };
}
