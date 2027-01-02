import path from "node:path";
import { readIfPresent } from "./files.js";

export const LOCAL_REST_ID = "obsidian-local-rest-api";

/**
 * The Local REST API release this package was tested with. The hashes are the
 * SHA-256 digests GitHub publishes for the release files.
 */
export const LOCAL_REST_RELEASE = {
  version: "5.6.0",
  minimum: "5.0.2",
  url: "https://github.com/coddingtonbear/obsidian-local-rest-api/releases/download/5.6.0/",
  files: {
    "main.js": "fbc84c28c35f16f531bfe89c8994e440613bf498bfc96fa747acd32cd653e67e",
    "manifest.json": "0686ebfc418b54ac271ef4f1149079eddd405947614474d5c5dfb3e730b27d6a",
    "styles.css": "86fc3abdee5de4a1b3f2b9b533a0c5483c0fd6c5dbbde244b679a63a7c679e59",
  } as Record<string, string>,
};

export const pluginDirectory = (vault: string, id: string): string =>
  path.join(vault, ".obsidian", "plugins", id);

export const localRestSettingsFile = (vault: string): string =>
  path.join(pluginDirectory(vault, LOCAL_REST_ID), "data.json");

/** The key stays in the plugin's own settings: it is read when needed, never copied or printed. */
export function readLocalRest(vault: string): { key?: string; port: number; http: boolean } | undefined {
  const bytes = readIfPresent(localRestSettingsFile(vault));
  if (!bytes) return undefined;
  let settings: Record<string, unknown>;
  try {
    settings = JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/u, "")) as Record<string, unknown>;
  } catch {
    // Obsidian may be writing it at this very moment.
    return undefined;
  }
  return {
    key: typeof settings.apiKey === "string" && settings.apiKey ? settings.apiKey : undefined,
    port: typeof settings.insecurePort === "number" ? settings.insecurePort : 27123,
    http: settings.enableInsecureServer === true,
  };
}
