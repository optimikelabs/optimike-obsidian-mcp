import { readFileSync } from "node:fs";
import path from "node:path";
import { config } from "../config/index.js";
import { installedBySetup } from "./writeSwitchRefusals.js";

const BRIDGE_DIRECTORIES = {
  "obsidian-atomic-write-bridge": "obsidian-atomic-write-bridge",
  "obsidian-bases-bridge": "obsidian-bases-bridge",
  "optimike-operon-bridge": "obsidian-operon-bridge",
} as const;
export type BridgeId = keyof typeof BRIDGE_DIRECTORIES;

export interface BridgeUpdates {
  bridges: readonly { id: BridgeId; running: string; delivered: string }[];
  message: string;
}

const parts = (version: unknown) =>
  typeof version === "string" ? /^(\d+)\.(\d+)\.(\d+)$/u.exec(version)?.slice(1).map(Number) : undefined;

function older(running: unknown, delivered: unknown): boolean {
  const a = parts(running), b = parts(delivered);
  if (!a || !b) return false;
  const index = a.findIndex((part, position) => part !== b[position]);
  return index >= 0 && a[index]! < b[index]!;
}

/** The version in the plugin manifest of this very package; unknown where it ships without the plugins (Docker image). */
function deliveredVersion(id: BridgeId): unknown {
  try {
    return (JSON.parse(readFileSync(path.join(config.projectRoot, "plugins", BRIDGE_DIRECTORIES[id], "manifest.json"), "utf8")) as { version?: unknown }).version;
  } catch {
    return undefined;
  }
}

/** The Bridges that answer with a version older than the delivered one. A newer or unreadable version is not reported. */
export function bridgeUpdates(running: Readonly<Record<BridgeId, unknown>>): BridgeUpdates | undefined {
  const bridges = (Object.keys(BRIDGE_DIRECTORIES) as BridgeId[]).flatMap((id) => {
    const delivered = deliveredVersion(id);
    return older(running[id], delivered) ? [{ id, running: String(running[id]), delivered: String(delivered) }] : [];
  });
  if (!bridges.length) return undefined;
  return {
    bridges,
    message: `Obsidian runs plugins older than the ones delivered with this server: some tools may refuse or answer less. ${installedBySetup()
      ? "Ask the person to agree to one reload of Obsidian, then run: npx -y optimike-obsidian-mcp@latest update"
      : "Ask the person to install again the three Bridge plugins of this server's version, then to reload Obsidian."}`,
  };
}
