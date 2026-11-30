import type { McpServer } from "@modelcontextprotocol/server";
import { config } from "../config/index.js";
import { BaseErrorCode, McpError } from "../types-global/errors.js";
import { ORACLE_VERSION_UNVERIFIED, readHeadlessOracleVersions, toolOracleDomain } from "../services/headlessOracleVersions.js";

export async function installHeadlessOracleGate(server: McpServer, mode: string) {
  if (!mode.startsWith("headless-") || !config.obsidianVaultPath) return undefined;
  const versionPolicy = config.headlessOracleVersionPolicy;
  if (versionPolicy === "off") return { policy: versionPolicy } as const;
  const versions = await readHeadlessOracleVersions(config.obsidianVaultPath);
  const register = server.registerTool.bind(server) as (...args: any[]) => any;
  server.registerTool = ((name: string, configuration: unknown, handler: (...args: any[]) => any) => {
    const domain = toolOracleDomain(name);
    if (!domain || versions[domain]) return register(name, configuration, handler);
    return register(name, configuration, async () => {
      throw new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, "The vault has no matching native oracle capture.",
        { reasonCode: ORACLE_VERSION_UNVERIFIED });
    });
  }) as typeof server.registerTool;
  return { policy: versionPolicy, ...versions } as const;
}
