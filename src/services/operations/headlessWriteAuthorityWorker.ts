import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { BaseErrorCode, McpError } from "../../types-global/errors.js";
import { HEADLESS_VAULT_LOCK_BUSY } from "./contract.js";
import {
  filesystemJournalPath,
  type FilesystemWriteWorkerContext,
  type FilesystemWriteWorkerMessage,
  type FilesystemWriteWorkerRequest,
} from "./headlessWriteAuthority.js";

async function execute(request: FilesystemWriteWorkerRequest): Promise<unknown> {
  const { lockDirectory, context, waitMs } = request;
  if (filesystemJournalPath(context.root, lockDirectory) !== lockDirectory) {
    throw new McpError(BaseErrorCode.CONFLICT, "The headless lock directory changed.");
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
  const db = new DatabaseSync(lockPath);
  try {
    const deadline = performance.now() + waitMs;
    for (;;) {
      try { db.exec("BEGIN IMMEDIATE"); break; } catch (error) {
        if (((error as { errcode?: number }).errcode ?? 0) % 256 !== 5) throw error;
        if (performance.now() >= deadline) {
          throw new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, "The headless vault lock is busy. No write was started.",
            { reasonCode: HEADLESS_VAULT_LOCK_BUSY, retryable: true });
        }
        await delay(25);
      }
    }
    process.send?.({ kind: "locked" } satisfies FilesystemWriteWorkerMessage);
    const handler = (await import(request.module)).default as
      (context: FilesystemWriteWorkerContext, input: unknown) => unknown;
    return await handler(context, request.input);
  } finally {
    db.close();
  }
}

if (process.send) {
  process.once("disconnect", () => process.exit(1));
  process.once("message", async (message: FilesystemWriteWorkerRequest) => {
    let reply: FilesystemWriteWorkerMessage;
    try {
      reply = { kind: "ok", value: await execute(message) };
    } catch (error) {
      reply = error instanceof McpError
        ? { kind: "failure", code: error.code, message: error.message, details: error.details }
        : { kind: "failure", code: BaseErrorCode.SERVICE_UNAVAILABLE, message: "The filesystem write worker failed. Consult the operation journal before retrying.",
          details: { reasonCode: "headless_vault_lock_worker_stopped", retryable: false } };
    }
    process.send?.(reply, () => process.exit(0));
  });
}
