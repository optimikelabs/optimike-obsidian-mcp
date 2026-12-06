/* R3 increment (06/12): run a save journal settlement under the vault effect lock.
 *
 * The lock is the one every governed filesystem writer of this operating system account takes before its
 * first effect and holds until it exits (headlessWriteAuthorityWorker.ts): same file, same path resolution
 * (filesystemLockDirectory), same `BEGIN IMMEDIATE`. The order is fixed: this lock first, then the save
 * journal's own transaction (inside `run`), never the reverse, so a journal transaction never waits on it.
 *
 * What it guarantees: while `run` executes, no governed writer that resolves the same lock file is between
 * taking the lock and exiting; a worker orphaned by its server keeps the lock until the kernel releases it
 * at its death. What it does not guarantee: writers that never take this lock (human saves in Obsidian,
 * Sync, the Local REST API) and writers that resolve another file (another account, another home directory,
 * another kernel or machine; the same text path in two containers is not proof of the same file); plans
 * admitted and not started, or workers waiting for the lock, are not excluded once it is released. Vault
 * bytes read under it are an observation at that time, not a lasting fact.
 *
 * Not wired to any tool, command or startup path: nothing calls it by default. */
import { lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { vaultIdentity } from "./filesystemVaultIdentity.js";
import { filesystemLockDirectory } from "./headlessWriteAuthority.js";

export type VaultEffectLockError = Error & { code: "VAULT_EFFECT_LOCK_BUSY" | "VAULT_EFFECT_LOCK_OVERDUE" | "VAULT_EFFECT_LOCK_INVALID" | "VAULT_CHANGED" };
const refusal = (code: VaultEffectLockError["code"], message: string) => Object.assign(new Error(message), { code }) as VaultEffectLockError;

/** The lock file a governed writer of this account takes for this vault, checked as the writer checks it. */
export function vaultEffectLockFile(vaultRoot: string) {
  const root = realpathSync.native(vaultRoot);
  const binding = vaultIdentity(root);
  const directory = filesystemLockDirectory(root, binding);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (path.relative(directory, realpathSync.native(directory))) {
    throw refusal("VAULT_EFFECT_LOCK_INVALID", "The vault effect lock directory changed; nothing was settled.");
  }
  const file = path.join(directory, "vault.sqlite");
  const entry = lstatSync(file, { throwIfNoEntry: false });
  if (entry && (!entry.isFile() || entry.nlink !== 1)) {
    throw refusal("VAULT_EFFECT_LOCK_INVALID", "The vault effect lock is not an ordinary file; nothing was settled.");
  }
  return { root, binding, directory, file };
}

/**
 * Take the vault effect lock, then run `run` (the save journal's transaction), then release the lock.
 * A held lock gives VAULT_EFFECT_LOCK_BUSY after `waitMs` (retry later: a governed writer is active), or
 * VAULT_EFFECT_LOCK_OVERDUE when its owner marker is past its deadline (stop that process; the lock is never
 * broken). Nothing is run unless the lock is held and the vault is still the one bound.
 */
export async function underVaultEffectLock<T>(vaultRoot: string, run: () => T | Promise<T>, { waitMs = 0 }: { waitMs?: number } = {}): Promise<T> {
  if (!Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > 15_000) throw new Error("Invalid vault effect lock wait.");
  const { root, binding, directory, file } = vaultEffectLockFile(vaultRoot);
  const db = new DatabaseSync(file);
  try {
    const deadline = performance.now() + waitMs;
    for (;;) {
      try { db.exec("BEGIN IMMEDIATE"); break; } catch (error) {
        if (((error as { errcode?: number }).errcode ?? 0) % 256 !== 5) throw error;
        try {
          const owner = JSON.parse(readFileSync(path.join(directory, "owner.json"), "utf8")) as { until: number };
          if (Date.now() >= owner.until) {
            throw refusal("VAULT_EFFECT_LOCK_OVERDUE", "A governed writer holds the vault lock past its deadline. Stop that process; nothing was settled.");
          }
        } catch (marker) {
          if ((marker as { code?: string }).code === "VAULT_EFFECT_LOCK_OVERDUE") throw marker;
          // The marker may be absent or being replaced: only the kernel lock decides.
        }
        if (performance.now() >= deadline) {
          throw refusal("VAULT_EFFECT_LOCK_BUSY", "A governed writer holds the vault lock; nothing was settled. Retry once it has finished.");
        }
        await delay(25);
      }
    }
    if (vaultIdentity(root) !== binding) throw refusal("VAULT_CHANGED", "The vault changed; nothing was settled.");
    return await run();
  } finally {
    db.close();
  }
}
