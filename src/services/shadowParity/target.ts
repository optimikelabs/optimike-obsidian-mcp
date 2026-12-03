import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { fingerprint } from "./fingerprint.js";
export { fingerprint } from "./fingerprint.js";
import { packageVersion, resolveReadSettings } from "../../config/index.js";
import { readRoutes } from "../../mcp-server/readRoutes.js";

export function referenceReadEnvironment(): NodeJS.ProcessEnv {
  const values = parseEnv(readFileSync(new URL("../../../profiles/guarded-read-target.env", import.meta.url), "utf8"));
  return {
    OBSIDIAN_RUNTIME_MODE: values.OBSIDIAN_RUNTIME_MODE, OBSIDIAN_CACHE_SOURCE: values.OBSIDIAN_CACHE_SOURCE,
    OBSIDIAN_ENABLE_CACHE: values.OBSIDIAN_ENABLE_CACHE, MCP_TOOL_PROFILE: values.MCP_TOOL_PROFILE,
  };
}

// Only this public preset is supported. Never serialize the host environment,
// vault path, database path or caller-supplied exclusion patterns.
export function shadowTarget(env = process.env, source: NodeJS.ProcessEnv = referenceReadEnvironment()) {
  const settings = resolveReadSettings({ ...source, OBSIDIAN_VAULT: "target" });
  const { obsidianVaultExcludePatterns: exclusions, operonTimeZone, ...read } = settings;
  const initial = (value: string | undefined) => value === "empty" ? "empty" : "unverified";
  return {
    version: packageVersion, protocol: 1, profile: source.MCP_TOOL_PROFILE ?? "standard",
    configuration: { ...read, exclusions: { preset: "default", count: exclusions.length,
      digest: fingerprint(exclusions) }, operonTimeZone: operonTimeZone ?? source.TZ ?? "UTC" },
    routes: readRoutes(settings, false, settings.obsidianEnableCache, true),
    initialState: { cache: initial(env.MCP_SHADOW_TARGET_INITIAL_CACHE), snapshot: initial(env.MCP_SHADOW_TARGET_INITIAL_SNAPSHOT) },
  };
}

export type ShadowTarget = ReturnType<typeof shadowTarget>;
