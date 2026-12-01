import { config } from "../config/index.js";
import { HeadlessVaultReader as FilesystemReader } from "./headlessVaultFilesystem.js";

export { directVaultFreshness, type DirectVaultFreshness } from "./headlessVaultFilesystem.js";

export class HeadlessVaultReader extends FilesystemReader {
  constructor(vault: string) {
    super(vault, config.obsidianVaultExcludePatterns,
      () => config.obsidianHeadlessReadProvenance ? Date.now() : undefined);
  }
}

export function configuredHeadlessVaultReader(): HeadlessVaultReader | undefined {
  const vault = config.obsidianVaultPath;
  if (config.obsidianRuntimeMode !== "headless-readonly" || !config.obsidianHeadlessDirectReads || !vault) {
    return undefined;
  }
  return config.obsidianHeadlessReadProvenance ? provenanceVaultReader(vault) : new HeadlessVaultReader(vault);
}

let provenanceReader: { vault: string; reader: HeadlessVaultReader } | undefined;

export function provenanceVaultReader(vault: string): HeadlessVaultReader {
  if (provenanceReader?.vault !== vault) {
    provenanceReader = { vault, reader: new HeadlessVaultReader(vault) };
  }
  return provenanceReader.reader;
}
