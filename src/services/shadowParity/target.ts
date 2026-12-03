import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { fingerprint } from "./fingerprint.js";
export { fingerprint } from "./fingerprint.js";
import { activeReadSettings, packageVersion, resolveReadSettings } from "../../config/index.js";
import { readRoutes } from "../../mcp-server/readRoutes.js";

export function referenceReadEnvironment(): NodeJS.ProcessEnv {
  const values = parseEnv(readFileSync(new URL("../../../profiles/guarded-read-target.env", import.meta.url), "utf8"));
  return {
    OBSIDIAN_RUNTIME_MODE: values.OBSIDIAN_RUNTIME_MODE, OBSIDIAN_CACHE_SOURCE: values.OBSIDIAN_CACHE_SOURCE,
    OBSIDIAN_ENABLE_CACHE: values.OBSIDIAN_ENABLE_CACHE, MCP_TOOL_PROFILE: values.MCP_TOOL_PROFILE,
    // An optional declared time zone. Without one, the target must run in the
    // live time zone; the serving identity check refuses any other.
    ...(values.TZ && { TZ: values.TZ }),
  };
}

// Only this public preset is supported. Never serialize the host environment,
// vault path, database path or caller-supplied exclusion patterns.
export function shadowTarget(env = process.env, source: NodeJS.ProcessEnv = referenceReadEnvironment()) {
  const settings = resolveReadSettings({ ...source, OBSIDIAN_VAULT: "target" });
  const initial = (value: string | undefined) => value === "empty" ? "empty" : "unverified";
  return {
    ...readIdentity(settings, source.MCP_TOOL_PROFILE ?? "standard", source.TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone, false, settings.obsidianEnableCache),
    initialState: { cache: initial(env.MCP_SHADOW_TARGET_INITIAL_CACHE), snapshot: initial(env.MCP_SHADOW_TARGET_INITIAL_SNAPSHOT) },
  };
}

export type ShadowTarget = ReturnType<typeof shadowTarget>;

function readIdentity(settings: typeof activeReadSettings, profile: string, timezone: string, rest: boolean, cache: boolean) {
  const { obsidianVaultExcludePatterns: exclusions, operonTimeZone, ...read } = settings;
  return { version: packageVersion, protocol: 1, profile,
    configuration: { ...read, exclusions: { count: exclusions.length, digest: fingerprint(exclusions) },
      operonTimeZone: operonTimeZone ?? timezone },
    routes: readRoutes(settings, rest, cache, true),
  };
}

export function runningReadFingerprint(profile: string, rest: boolean, cache: boolean) {
  return fingerprint(readIdentity(activeReadSettings, profile, Intl.DateTimeFormat().resolvedOptions().timeZone, rest, cache));
}
