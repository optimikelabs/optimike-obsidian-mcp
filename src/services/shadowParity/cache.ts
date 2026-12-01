import { config } from "../../config/index.js";
import { updateIndex } from "../obsidianRestAPI/headlessLinkIndexWorker.js";
import { LinkSnapshot } from "../obsidianRestAPI/headlessLinkSnapshotWorker.js";
import { requireLinkSnapshot } from "../obsidianRestAPI/headlessNoteLinks.js";
import { VaultCacheService } from "../obsidianRestAPI/vaultCache/index.js";

export class ShadowVaultCache extends VaultCacheService {
  constructor() { super(undefined, true); }

  override async readHeadlessLinks(path: string, limit: number) {
    const setup = { databasePath: ":memory:", vaultRoot: this.getFilesystemVaultRoot(),
      excludePatterns: config.obsidianVaultExcludePatterns };
    // The production index and query run here on the same connection. Separate
    // SQLite :memory: connections would see different databases.
    updateIndex(setup, { scanFiles: true }, { db: this.db }, () => {});
    return requireLinkSnapshot(new LinkSnapshot(this.db).read({ ...setup, path, limit }));
  }
}
