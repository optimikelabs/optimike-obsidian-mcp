import { existsSync, lstatSync, mkdirSync, realpathSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { BaseErrorCode, McpError } from "../../types-global/errors.js";
import { executeFilesystemWrite } from "./filesystemWriteEffect.js";
import { assertVaultBinding } from "./filesystemVaultIdentity.js";
import { HEADLESS_VAULT_LOCK_BUSY } from "./contract.js";
import {
  filesystemJournalPath, overdue,
  type FilesystemWriteWorkerContext,
  type FilesystemWriteWorkerMessage,
  type FilesystemWriteWorkerRequest,
} from "./headlessWriteAuthority.js";

/** What failed, by code only: a message can hold a path. */
function errorCause(error: unknown) {
  const { name, code, errcode } = (error ?? {}) as { name?: string; code?: string; errcode?: number };
  return [code ?? name ?? "unknown", errcode].filter(part => part !== undefined).join(" ");
}

async function execute(request: FilesystemWriteWorkerRequest, cancelled: () => boolean) {
  const { lockDirectory, context, waitMs } = request;
  try {
    if (filesystemJournalPath(context.root, lockDirectory) !== lockDirectory) {
      throw new McpError(BaseErrorCode.CONFLICT, "The headless lock directory changed.");
    }
  } catch (error) {
    // Lock path resolution needs an existing root. Preserve the binding
    // refusal if it is the root, rather than the lock directory, that changed.
    assertVaultBinding(context.root, context.binding);
    throw error;
  }
  mkdirSync(lockDirectory, { recursive: true, mode: 0o700 });
  if (path.relative(lockDirectory, realpathSync.native(lockDirectory))) {
    throw new McpError(BaseErrorCode.CONFLICT, "The headless lock directory changed.");
  }
  const lockPath = path.join(lockDirectory, "vault.sqlite");
  const entry = lstatSync(lockPath, { throwIfNoEntry: false });
  if (entry && (!entry.isFile() || entry.nlink !== 1)) {
    throw new McpError(BaseErrorCode.CONFLICT, "The headless lock is not an ordinary file.");
  }
  const ownerPath = path.join(lockDirectory, "owner.json");
  let db: DatabaseSync;
  try { db = new DatabaseSync(lockPath); }
  catch (error) {
    if (process.platform === "win32" && lockPath.length >= 260
      && ((error as { errcode?: number })?.errcode ?? 0) % 256 === 14) {
      throw new McpError(BaseErrorCode.CONFLICT,
        `SQLite could not open the headless lock at the long Windows path "${lockPath}". Use a shorter private state directory.`,
        { reasonCode: "headless_vault_lock_path_too_long", filePath: lockPath, retryable: false });
    }
    throw error;
  }
  let ownerPublished = false;
  try {
    const deadline = performance.now() + waitMs;
    for (;;) {
      try { db.exec("BEGIN IMMEDIATE"); break; } catch (error) {
        if (((error as { errcode?: number }).errcode ?? 0) % 256 !== 5) throw error;
        // Test seam, inert unless NODE_ENV=test: record that this worker met a held lock.
        const contended = process.env.NODE_ENV === "test" ? process.env.OPTIMIKE_TEST_HEADLESS_LOCK_CONTENDED : undefined;
        if (contended && !existsSync(contended)) writeFileSync(contended, String(process.pid));
        try {
          const owner = JSON.parse(readFileSync(ownerPath, "utf8")) as { until: number };
          if (Date.now() >= owner.until) throw overdue();
        } catch (error) {
          if (error instanceof McpError) throw error;
          // A contender may race publication or removal of the marker.
        }
        if (performance.now() >= deadline) {
          throw new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, "The headless vault lock is busy. No write was started.",
            { reasonCode: HEADLESS_VAULT_LOCK_BUSY, retryable: true, mutationMayHaveApplied: false });
        }
        await delay(25);
      }
    }
    const until = performance.now() + request.holdMs;
    // The marker is read only after the kernel lock has refused admission.
    rmSync(ownerPath, { force: true });
    writeFileSync(ownerPath, JSON.stringify({ until: Date.now() + request.holdMs }), { flag: "wx", mode: 0o600 });
    ownerPublished = true;
    process.send?.({ kind: "locked" } satisfies FilesystemWriteWorkerMessage);
    const isCancelled = () => cancelled() || performance.now() >= until;
    const { command } = request;
    if (command.kind === "sync-admission") {
      assertVaultBinding(context.root, context.binding);
      const { readHeadlessSyncWriteVerdict } = await import("../upstreamSyncReceipt.js");
      const verdict = await readHeadlessSyncWriteVerdict(context.root, command.file, command.maximumAge);
      assertVaultBinding(context.root, context.binding);
      if (isCancelled()) throw overdue();
      return verdict;
    }
    if (command.kind === "create-note" || command.kind === "reconcile-note-create") {
      const { runNoteCreation } = await import("./headlessNoteCreate.js");
      return await runNoteCreation(context, command, { cancelled: isCancelled });
    }
    return await executeFilesystemWrite(context, command, {
      cancelled: isCancelled,
      prepared: () => { if (process.connected) process.send?.({ kind: "prepared" }, () => {}); },
    });
  } finally {
    if (ownerPublished) {
      try { rmSync(ownerPath, { force: true }); } catch { /* The next owner clears its marker. */ }
    }
    db.close();
  }
}

if (process.send) {
  let cancelled = false;
  process.once("disconnect", () => { cancelled = true; });
  process.once("message", async (message: FilesystemWriteWorkerRequest) => {
    process.on("message", (signal: { kind?: string }) => { if (signal.kind === "cancel") cancelled = true; });
    let reply: FilesystemWriteWorkerMessage;
    try {
      reply = { kind: "ok", value: await execute(message, () => cancelled) };
    } catch (error) {
      reply = error instanceof McpError
        ? { kind: "failure", code: error.code, message: error.message, details: error.details }
        : { kind: "failure", code: BaseErrorCode.SERVICE_UNAVAILABLE, message: "The filesystem write worker failed. Consult the operation journal before retrying.",
          details: { reasonCode: "headless_vault_lock_worker_stopped", retryable: false, cause: errorCause(error) } };
    }
    if (process.connected) process.send?.(reply, () => process.exit(0));
    else process.exit(0);
  });
}
