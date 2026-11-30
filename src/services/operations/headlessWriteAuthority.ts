import { fork } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BaseErrorCode, McpError } from "../../types-global/errors.js";
import { vaultIdentity } from "./filesystemVaultIdentity.js";
export { FILESYSTEM_AUTHORITY, filesystemIdentity, vaultIdentity } from "./filesystemVaultIdentity.js";

const absent = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";

function resolveStatePath(target: string): string {
  try { return realpathSync.native(target); } catch (error) {
    if (!absent(error) || path.dirname(target) === target) throw error;
    try { lstatSync(target); } catch (missing) {
      if (absent(missing)) return path.join(resolveStatePath(path.dirname(target)), path.basename(target));
      throw missing;
    }
    throw new Error("A headless journal path contains an unresolved link.");
  }
}

/** Resolve existing ancestors before creating state so a configured junction
 * or symlink cannot place authority files in the vault. */
export function filesystemJournalPath(vaultRoot: string, candidate: string, fallback?: string): string {
  const root = realpathSync.native(vaultRoot);
  const resolved = resolveStatePath(path.resolve(candidate));
  const relative = path.relative(root, resolved);
  if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(".." + path.sep)) return resolved;
  if (fallback) return filesystemJournalPath(vaultRoot, fallback);
  throw new Error("The headless governed journal must be outside the vault.");
}

/** Global within an OS user's state namespace, independently of MCP profiles. */
export function defaultFilesystemAuthorityStateDirectory() {
  return path.join(process.env.LOCALAPPDATA || process.env.XDG_STATE_HOME
    || path.join(os.homedir(), ".local", "state"), "optimike-mcp", "headless");
}

export function filesystemLockDirectory(root: string, binding: string, sharedStateDirectory: string) {
  return filesystemJournalPath(root, path.join(sharedStateDirectory, "locks", binding));
}

export type FilesystemWriteWorkerContext = { root: string; binding: string; journal: string };
export type FilesystemWriteWorkerRequest = {
  module: string;
  input: unknown;
  context: FilesystemWriteWorkerContext;
  lockDirectory: string;
  waitMs: number;
};
export type FilesystemWriteWorkerMessage =
  | { kind: "locked" }
  | { kind: "ok"; value: unknown }
  | { kind: "failure"; code: BaseErrorCode; message: string; details?: Record<string, unknown> };

const MAX_HOLD_MS = 60_000;

class VaultWriteLock {
  constructor(private readonly request: Omit<FilesystemWriteWorkerRequest, "module" | "input" | "waitMs">) {}

  /** Trusted handlers run in an owned process and perform effects there. The
   * kernel lock stays held until the handler finishes or its process exits. */
  run<T>(handler: URL, input: unknown, { waitMs = 15_000, holdMs = MAX_HOLD_MS } = {}): Promise<T> {
    if (!Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > 15_000
      || !Number.isSafeInteger(holdMs) || holdMs < 1 || holdMs > MAX_HOLD_MS) {
      return Promise.reject(new McpError(BaseErrorCode.VALIDATION_ERROR, "Invalid filesystem write lock deadline."));
    }
    const request: FilesystemWriteWorkerRequest = { ...this.request, module: handler.href, input, waitMs };
    return new Promise<T>((resolve, reject) => {
      const child = fork(fileURLToPath(new URL("./headlessWriteAuthorityWorker.js", import.meta.url)), [], {
        execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"], serialization: "advanced",
      });
      let result: Exclude<FilesystemWriteWorkerMessage, { kind: "locked" }> | undefined;
      let expired = false;
      const expire = () => {
        expired = true;
        child.kill("SIGKILL");
      };
      let deadline = setTimeout(expire, waitMs + 10_000);
      child.on("message", (incoming: FilesystemWriteWorkerMessage) => {
        if (expired) return;
        if (incoming.kind === "locked") {
          clearTimeout(deadline);
          deadline = setTimeout(expire, holdMs);
        } else {
          result = incoming;
        }
      });
      // close follows exit, or a spawn failure where no process was created.
      child.on("error", () => {});
      child.once("close", () => {
        clearTimeout(deadline);
        if (expired) {
          reject(new McpError(BaseErrorCode.TIMEOUT, "The filesystem write worker exceeded its deadline. Consult the operation journal before retrying.",
            { reasonCode: "headless_vault_lock_expired", retryable: false }));
        } else if (result?.kind === "ok") {
          resolve(result.value as T);
        } else if (result?.kind === "failure") {
          reject(new McpError(result.code, result.message, result.details));
        } else {
          reject(new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, "The filesystem write worker stopped. Consult the operation journal before retrying.",
            { reasonCode: "headless_vault_lock_worker_stopped", retryable: false }));
        }
      });
      child.send(request, error => { if (error) child.kill("SIGKILL"); });
    });
  }
}

/** Construction reads identity only. All profiles must use the same local
 * authority directory for a physical vault, even with separate profile state. */
export function createFilesystemWriteAuthority(vaultRoot: string, sharedStateDirectory = defaultFilesystemAuthorityStateDirectory()) {
  const root = realpathSync.native(vaultRoot);
  const binding = vaultIdentity(root);
  const journal = filesystemJournalPath(root, path.join(sharedStateDirectory, binding + ".sqlite"));
  const lockDirectory = filesystemLockDirectory(root, binding, sharedStateDirectory);
  const lock = new VaultWriteLock({ context: { root, binding, journal }, lockDirectory });
  return { root, binding, journal, lock };
}

export type FilesystemWriteAuthority = ReturnType<typeof createFilesystemWriteAuthority>;
