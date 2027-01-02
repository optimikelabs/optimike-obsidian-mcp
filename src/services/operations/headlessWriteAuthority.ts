import { fork, type ChildProcess } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BaseErrorCode, McpError } from "../../types-global/errors.js";
import type { SealedSyncReceipt, SyncWriteVerdict } from "../upstreamSyncReceipt.js";
import type { SealedDates } from "./filesystemDatePolicy.js";
import type { CreateProtection } from "./headlessCreateProtection.js";
import { HeadlessOperationJournal } from "./headlessOperationJournal.js";
import type { ReplacePublication } from "./headlessReplacePublication.js";
import { vaultIdentity } from "./filesystemVaultIdentity.js";
export { FILESYSTEM_AUTHORITY, filesystemIdentity, vaultIdentity } from "./filesystemVaultIdentity.js";

const absent = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";

function resolveStatePath(target: string, rereads = 2): string {
  try { return realpathSync.native(target); } catch (error) {
    if (!absent(error) || path.dirname(target) === target) throw error;
    try { lstatSync(target); } catch (missing) {
      if (absent(missing)) return path.join(resolveStatePath(path.dirname(target)), path.basename(target));
      throw missing;
    }
    // It is there now: another process may just have created it. Only a link that leads nowhere stays unresolved.
    if (rereads > 0) return resolveStatePath(target, rereads - 1);
    throw Object.assign(new Error("A headless journal path contains an unresolved link."), { code: "headless_state_path_unresolved_link" });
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

/**
 * The vault lock belongs to the operating system account, not to a profile:
 * it ignores LOCALAPPDATA, XDG_STATE_HOME and the state directory argument, so
 * two instances with different state directories still share one lock per
 * vault. With NODE_ENV=test only, test suites may move it with
 * OPTIMIKE_TEST_HEADLESS_LOCK_ROOT. An account without a passwd entry (a
 * container started with an unmapped UID) falls back to the home directory.
 */
export function filesystemLockRoot() {
  const test = process.env.NODE_ENV === "test" ? process.env.OPTIMIKE_TEST_HEADLESS_LOCK_ROOT : undefined;
  if (test && path.isAbsolute(test)) return test;
  let home: string;
  try { home = os.userInfo().homedir; } catch { home = os.homedir(); }
  return process.platform === "win32" ? path.join(home, "AppData", "Local", "optimike-mcp", "headless")
    : path.join(home, ".local", "state", "optimike-mcp", "headless");
}

export function filesystemLockDirectory(root: string, binding: string) {
  return filesystemJournalPath(root, path.join(filesystemLockRoot(), "locks", binding));
}

/** Creation without Obsidian: allowed directories, protection and the private
 * staging directory, which must be outside the vault on the same volume. */
export type NoteCreationContext = { prefixes: string[]; protection?: CreateProtection; staging: string };
export type FilesystemWriteWorkerContext = { root: string; binding: string; journal: string; creation?: NoteCreationContext };
type Replacement = { relativePath: string; expectedBefore: string; bytes: Uint8Array };
/** The sealed bytes are dated by the worker under the lock, after every refusal (`stampSealedDates`). */
type Dated = { dates?: SealedDates };
/** A published replacement (note-replace option): the save journal that keeps both versions before the
 * effect, and the sealed Sync receipt rechecked under the lock. */
export type ReplacementPublication = { journal: ReplacePublication; sync: NoteCreationCommand["sync"] };
/** One sealed note creation, rechecked under the lock before any effect. */
export type NoteCreationCommand = {
  relativePath: string;
  bytes: Uint8Array;
  /** Identity of the parent directory recorded by the seal. */
  expectedParent: string;
  datePolicyDigest: string;
  sync: { file?: string; maximumAge: number; sealed: SealedSyncReceipt };
  /** Where the worker keeps the dated bytes before any effect, when the save journal is configured. */
  saveJournal?: ReplacePublication;
} & Dated;
/** `settled` carries the final verdict; `pending` asks for status again. */
export type NoteCreationResult = {
  operationId: string; state: "settled" | "pending" | "absent"; verdict?: string; reason?: string;
  /** A private file left behind: its name, its vault path if it is in the vault, and its SHA-256. */
  privateFile?: { name: string; path: string | null; sha256: string };
};
export type FilesystemWriteCommand =
  | { kind: "startup-recover"; operationId: string; saveJournal?: ReplacePublication }
  | { kind: "replace"; operationId: string; publication?: ReplacementPublication; epoch?: number } & Replacement & Dated
  /** Recover of a replacement whose row is still planned: under the lock, either the row is fenced (no worker admitted
   * before runs any more) and the plan can be applied again, or a dated attempt stopped before its effect is closed. */
  | { kind: "fence-replace"; operationId: string; saveJournal: ReplacePublication }
  | { kind: "recover"; operationId: string; expectedCurrent: string | null; disposition: "abandon" | "finish"; plan?: Replacement }
  | { kind: "create-note"; operationId: string } & NoteCreationCommand
  | { kind: "reconcile-note-create"; operationId: string; fence: boolean };
export type FilesystemWriteResult = { operationId: string; phase: "committed" | "abandoned" | "conflict" | "idle"; reason?: string };
type SyncAdmissionCommand = { kind: "sync-admission"; file?: string; maximumAge: number };
export type FilesystemWriteDeadlines = { waitMs?: number; holdMs?: number; forceAfterMs?: number };
export type FilesystemWriteWorkerRequest = {
  command: FilesystemWriteCommand | SyncAdmissionCommand;
  context: FilesystemWriteWorkerContext;
  lockDirectory: string;
  waitMs: number;
  holdMs: number;
};
export type FilesystemWriteWorkerMessage =
  | { kind: "locked" }
  | { kind: "prepared" }
  | { kind: "ok"; value: FilesystemWriteResult | SyncWriteVerdict | NoteCreationResult }
  | { kind: "failure"; code: BaseErrorCode; message: string; details?: Record<string, unknown> };

const MAX_HOLD_MS = 60_000;

export function overdue() {
  return new McpError(BaseErrorCode.CONFLICT, "The current filesystem write exceeded its cooperative deadline. Check operation status before attempting another write.",
    { reasonCode: "headless_vault_lock_overdue", retryable: false });
}

class VaultWriteLock {
  constructor(private readonly request: Omit<FilesystemWriteWorkerRequest, "command" | "waitMs" | "holdMs">) {}

  /** `saveJournal`: where a displaced version found by the recovery is kept (published replacements). */
  recoverOnStartup(saveJournal?: ReplacePublication): Promise<FilesystemWriteResult> {
    return this.run({ kind: "startup-recover", operationId: "0".repeat(64), ...(saveJournal ? { saveJournal } : {}) });
  }

  async run(command: FilesystemWriteCommand, options?: FilesystemWriteDeadlines): Promise<FilesystemWriteResult> {
    const result = await this.dispatch(command, options);
    if ("phase" in result) return result;
    throw new McpError(BaseErrorCode.INTERNAL_ERROR, "Unexpected filesystem write worker result.");
  }

  async createNote(command: Extract<FilesystemWriteCommand, { kind: "create-note" | "reconcile-note-create" }>,
    options?: FilesystemWriteDeadlines): Promise<NoteCreationResult> {
    const result = await this.dispatch(command, options);
    if ("state" in result) return result;
    throw new McpError(BaseErrorCode.INTERNAL_ERROR, "Unexpected note creation worker result.");
  }

  async checkSyncAdmission(file: string | undefined, maximumAge: number, options?: FilesystemWriteDeadlines): Promise<SyncWriteVerdict> {
    const result = await this.dispatch({ kind: "sync-admission", file, maximumAge }, options);
    if ("evidence" in result) return result;
    throw new McpError(BaseErrorCode.INTERNAL_ERROR, "Unexpected Sync admission worker result.");
  }

  private dispatch(command: FilesystemWriteWorkerRequest["command"], options: FilesystemWriteDeadlines = {}) {
    const { waitMs = 15_000, holdMs = MAX_HOLD_MS, forceAfterMs } = options;
    if (!Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > 15_000
      || !Number.isSafeInteger(holdMs) || holdMs < 1 || holdMs > MAX_HOLD_MS
      || (forceAfterMs !== undefined && (!Number.isSafeInteger(forceAfterMs) || forceAfterMs <= holdMs || forceAfterMs > 30 * 60_000))) {
      return Promise.reject(new McpError(BaseErrorCode.VALIDATION_ERROR, "Invalid filesystem write lock deadline."));
    }
    const request = { ...this.request, command, waitMs, holdMs };
    const child = fork(fileURLToPath(new URL("./headlessWriteAuthorityWorker.js", import.meta.url)), [], {
      execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"], serialization: "advanced",
    });
    return superviseFilesystemWrite(child, request, forceAfterMs);
  }
}

/** Internal supervisor, separated from process creation so IPC ordering can be tested. */
export function superviseFilesystemWrite(
  child: ChildProcess, request: FilesystemWriteWorkerRequest, forceAfterMs?: number,
): Promise<FilesystemWriteResult | SyncWriteVerdict | NoteCreationResult> {
  return new Promise((resolve, reject) => {
    let result: Extract<FilesystemWriteWorkerMessage, { kind: "ok" | "failure" }> | undefined;
    let cooperativeTimer: ReturnType<typeof setTimeout>;
    let forceTimer: ReturnType<typeof setTimeout>;
    let forceDue = false;
    let prepared = false;
    const forceIfRecoverable = () => {
      if (forceDue && prepared && !result) child.kill("SIGKILL");
    };
    child.on("message", (incoming: FilesystemWriteWorkerMessage) => {
      if (incoming.kind === "locked") {
        cooperativeTimer = setTimeout(() => {
          if (child.connected) child.send({ kind: "cancel" }, () => {});
        }, request.holdMs);
        if (forceAfterMs !== undefined) {
          forceTimer = setTimeout(() => { forceDue = true; forceIfRecoverable(); }, forceAfterMs);
        }
      } else if (incoming.kind === "prepared") {
        prepared = true;
        forceIfRecoverable();
      } else {
        result = incoming;
        clearTimeout(cooperativeTimer);
        clearTimeout(forceTimer);
      }
    });
    child.on("error", () => {});
    child.once("close", () => {
      clearTimeout(cooperativeTimer);
      clearTimeout(forceTimer);
      if (result?.kind === "ok") {
        resolve(result.value);
      } else if (result?.kind === "failure") {
        reject(new McpError(result.code, result.message, result.details));
      } else {
        // A worker can exit after the durable commit but before the IPC result.
        try {
          if (prepared) {
            const { command } = request;
            if (command.kind !== "sync-admission" && command.kind !== "create-note" && command.kind !== "reconcile-note-create") {
              const row = new HeadlessOperationJournal(request.context).transaction(tx => tx.read(command.operationId));
              if (row?.phase === "committed" || row?.phase === "abandoned" || row?.phase === "conflict") {
                resolve({ operationId: row.id, phase: row.phase, ...(row.reason ? { reason: row.reason } : {}) });
                return;
              }
            }
          }
        } catch { /* The public result below explicitly requires reconciliation. */ }
        reject(new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, "The filesystem write worker stopped. Check the operation journal before retrying.",
          { reasonCode: "headless_vault_lock_worker_stopped", retryable: false }));
      }
    });
    child.send(request, () => {});
  });
}

/** Construction reads identity only. All profiles must use the same local
 * authority directory for a physical vault, even with separate profile state. */
export function createFilesystemWriteAuthority(vaultRoot: string, sharedStateDirectory = defaultFilesystemAuthorityStateDirectory(),
  creation?: NoteCreationContext) {
  const root = realpathSync.native(vaultRoot);
  if (process.platform === "linux" && /microsoft|wsl/iu.test(os.release()) && /^\/mnt\/[a-z](?:\/|$)/iu.test(root)) {
    throw new McpError(BaseErrorCode.CONFIGURATION_ERROR, "Filesystem write authority cannot coordinate Windows-mounted vaults from WSL.");
  }
  const binding = vaultIdentity(root);
  const journal = filesystemJournalPath(root, path.join(sharedStateDirectory, binding + ".sqlite"));
  const pathParts = path.dirname(journal).split(path.sep);
  const knownRoots = [process.env.OneDrive, process.env.OneDriveCommercial, process.env.OneDriveConsumer];
  if (pathParts.some(part => /^(?:onedrive(?: - .+)?|dropbox(?: \(.+\))?|google drive|icloud drive|iclouddrive)$/iu.test(part))
    || knownRoots.some(folder => {
      if (!folder || !path.isAbsolute(folder)) return false;
      const relative = path.relative(resolveStatePath(folder), journal);
      return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep);
    })) {
    throw new McpError(BaseErrorCode.CONFIGURATION_ERROR, "The headless recovery directory must be outside known synchronization roots.");
  }
  const lockDirectory = filesystemLockDirectory(root, binding);
  const lock = new VaultWriteLock({ context: { root, binding, journal, ...(creation ? { creation } : {}) }, lockDirectory });
  return { root, binding, journal, lock, ...(creation ? { creation } : {}) };
}

export type FilesystemWriteAuthority = ReturnType<typeof createFilesystemWriteAuthority>;
