import { AsyncLocalStorage } from "node:async_hooks";
import { lstatSync, mkdirSync, realpathSync, statSync, type BigIntStats } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { config } from "../../config/index.js";
import { BaseErrorCode, McpError } from "../../types-global/errors.js";
import { HEADLESS_VAULT_LOCK_BUSY, operationDigest } from "./contract.js";

export const FILESYSTEM_AUTHORITY = "headless-filesystem" as const;
const absent = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";

// NTFS may preserve a replaced entry's creation time (file name tunneling).
export const filesystemIdentity = (stat: BigIntStats) => process.platform === "win32"
  ? `${stat.dev}:${stat.ino}` : `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;

export function vaultIdentity(root: string) {
  return operationDigest({ backend: FILESYSTEM_AUTHORITY,
    root: process.platform === "win32" ? root.toLowerCase() : root,
    identity: filesystemIdentity(statSync(root, { bigint: true })) });
}

/** Resolve existing ancestors before creating state so a configured junction
 * or symlink cannot place the journal (including before images) in the vault. */
export function filesystemJournalPath(vaultRoot: string, candidate: string, fallback?: string): string {
  const root = realpathSync.native(vaultRoot);
  const resolve = (target: string): string => {
    try { return realpathSync.native(target); } catch (error) {
      if (!absent(error) || path.dirname(target) === target) throw error;
      try { lstatSync(target); } catch (missing) {
        if (absent(missing)) return path.join(resolve(path.dirname(target)), path.basename(target));
        throw missing;
      }
      throw new Error("A headless journal path contains an unresolved link.");
    }
  };
  const resolved = resolve(path.resolve(candidate));
  const relative = path.relative(root, resolved);
  if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(".." + path.sep)) return resolved;
  if (fallback) return filesystemJournalPath(vaultRoot, fallback);
  throw new Error("The headless governed journal must be outside the vault.");
}

export function filesystemLockDirectory(root: string, bindingFingerprint: string) {
  // Anchor the lock to the physical vault, even when servers use different
  // HOME, LOCALAPPDATA, cache paths or profiles. A readonly parent fails closed.
  return filesystemJournalPath(root, path.join(path.dirname(root), ".optimike-lock-" + bindingFingerprint));
}

export function defaultFilesystemJournal(vaultRoot: string) {
  const root = realpathSync.native(vaultRoot);
  return filesystemJournalPath(root, path.join(config.headlessGovernedStateDirectory, vaultIdentity(root) + ".sqlite"));
}

export function headlessWriteJournalPath(vaultRoot: string) {
  return config.headlessGovernedJournalPath
    ? filesystemJournalPath(vaultRoot, config.headlessGovernedJournalPath)
    : defaultFilesystemJournal(vaultRoot);
}

const held = new AsyncLocalStorage<Map<string, { active: boolean; journal?: string }>>();

/** One kernel-owned SQLite lock per physical vault. The lock database is separate
 * from the journal so durable journal commits can run while the lock is held. */
export class VaultWriteLock {
  private readonly filename: string;

  constructor(private readonly directory: string, private readonly journal?: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.filename = path.join(directory, "vault.sqlite");
  }

  async run<T>(work: () => Promise<T>, waitMs = 15_000): Promise<T> {
    const journal = process.platform === "win32" ? this.journal?.toLowerCase() : this.journal;
    const inherited = held.getStore()?.get(this.filename);
    const mismatch = () => new McpError(BaseErrorCode.CONFLICT, "The vault already uses another write journal.",
      { reasonCode: "headless_vault_journal_mismatch" });
    if (inherited?.active) {
      if (journal && inherited.journal !== journal) throw mismatch();
      return work();
    }
    if (path.relative(this.directory, realpathSync.native(this.directory))) {
      throw new Error("The headless lock directory changed.");
    }
    try {
      const entry = lstatSync(this.filename);
      if (!entry.isFile() || entry.nlink !== 1) throw new Error("The headless lock is not an ordinary file.");
    } catch (error) { if (!absent(error)) throw error; }
    const db = new DatabaseSync(this.filename);
    const owner = { active: true, journal };
    try {
      const deadline = performance.now() + waitMs;
      const acquire = async () => {
        for (;;) {
          try { db.exec("BEGIN IMMEDIATE"); return; } catch (error) {
            if (((error as { errcode?: number }).errcode ?? 0) % 256 !== 5) throw error;
            if (performance.now() >= deadline) throw new McpError(BaseErrorCode.SERVICE_UNAVAILABLE,
              "The headless vault lock is busy. No write was started.",
              { reasonCode: HEADLESS_VAULT_LOCK_BUSY, retryable: true });
            await delay(25);
          }
        }
      };
      await acquire();
      if (journal) {
        const digest = operationDigest(journal);
        const hasBinding = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='vault_journal_binding'").get();
        if (!hasBinding) {
          db.exec(`CREATE TABLE vault_journal_binding (id INTEGER PRIMARY KEY CHECK(id=1), digest TEXT NOT NULL)`);
          db.prepare("INSERT INTO vault_journal_binding VALUES(1,?)").run(digest);
          db.exec("COMMIT");
          await acquire();
        }
        if (db.prepare("SELECT digest FROM vault_journal_binding WHERE id=1").get()?.digest !== digest) {
          throw mismatch();
        }
      }
      const locks = new Map(held.getStore());
      locks.set(this.filename, owner);
      return await held.run(locks, work);
    } finally {
      owner.active = false;
      db.close();
    }
  }
}

export function headlessVaultWriteLock(root: string, journal = headlessWriteJournalPath(root)) {
  const canonical = realpathSync.native(root);
  return new VaultWriteLock(filesystemLockDirectory(canonical, vaultIdentity(canonical)), journal);
}
