import { BaseErrorCode, McpError } from "../types-global/errors.js";
import { deniedFolders, type DeniedFolders, DeniedFoldersSettingError } from "./deniedFolders.js";

/**
 * The stdio proxy answers the `external_*` tools itself, in front of a shared
 * server that may have been started with another OBSIDIAN_DENIED_FOLDERS.
 * The server states its setting on an authenticated route; the proxy compares
 * it with its own. Digests only: neither side learns a folder name.
 */
export const DENIED_FOLDERS_STATEMENT_PATH = "/statusz/denied-folders";
export const DENIED_FOLDERS_MISMATCH = "denied_folders_mismatch";
/** How long one statement stays known: less than a restart of the shared server. */
const STATEMENT_TTL_MS = 1_000;

type Statement = NonNullable<DeniedFolders["statement"]>;
/** `undefined`: the server closes no folder. `"unknown"`: it never answered. */
type Learned = Statement | undefined | "unknown";

/** "open": nothing to add. "same": both apply one setting. "vault": keep away from the vault. "all": the vault cannot be located from here. */
export type ExternalRootsPolicy = "open" | "same" | "vault" | "all";

export class DeniedFoldersPeer {
  private learned: Learned = "unknown";
  private readAt = 0;
  private reading: Promise<Learned> | undefined;

  constructor(private readonly url: URL, private readonly headers: Record<string, string>) {}

  private async read(): Promise<Learned> {
    try {
      const response = await fetch(this.url, { headers: this.headers, redirect: "error", signal: AbortSignal.timeout(5_000) });
      if (response.ok) this.learned = (await response.json() as { statement: Statement | null }).statement ?? undefined;
      else {
        await response.body?.cancel();
        // An older server has no such route, and applies no such setting.
        if (response.status === 404) this.learned = undefined;
      }
    } catch { /* unreachable: the last statement still holds */ }
    this.readAt = Date.now();
    return this.learned;
  }

  private async statement(): Promise<Learned> {
    if (Date.now() - this.readAt < STATEMENT_TTL_MS) return this.learned;
    return this.reading ??= this.read().finally(() => { this.reading = undefined; });
  }

  async externalRoots(): Promise<ExternalRootsPolicy> {
    const theirs = await this.statement(), own = deniedFolders().statement;
    if (theirs === undefined) return own ? "same" : "open";
    const vault = deniedFolders().vaultDigest;
    if (!vault || (theirs !== "unknown" && theirs.vault !== vault)) return "all";
    return theirs !== "unknown" && theirs.folders === own?.folders ? "same" : "vault";
  }

  /** The setting written next to this proxy is worth nothing if the shared server does not apply it. */
  private async applied(): Promise<boolean> {
    const own = deniedFolders().statement;
    if (!own) return true;
    const theirs = await this.statement();
    return theirs !== undefined && theirs !== "unknown" && theirs.folders === own.folders;
  }

  async mismatch(): Promise<McpError | undefined> {
    return await this.applied() ? undefined : new McpError(
      BaseErrorCode.CONFIGURATION_ERROR,
      "OBSIDIAN_DENIED_FOLDERS differs between this client and the shared server.",
      { reasonCode: DENIED_FOLDERS_MISMATCH },
    );
  }

  async assertStartable(): Promise<void> {
    if (!await this.applied()) throw new DeniedFoldersSettingError(
      "OBSIDIAN_DENIED_FOLDERS: this client closes folders, but the shared server already running does not close the same ones. " +
      "Give the server the same setting, restart it, then reconnect this client.",
    );
  }
}
