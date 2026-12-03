import { createHash } from "node:crypto";
import { constants, lstatSync, type BigIntStats } from "node:fs";
import { lstat, open, rm } from "node:fs/promises";
import path from "node:path";
import { BaseErrorCode, McpError } from "../../types-global/errors.js";
import { sameVersion } from "../headlessVaultFilesystem.js";
import { resolveUniqueVaultDiskPath } from "../vaultPathIdentity.js";
import { MAX_RECOVERY_NOTE_BYTES } from "./headlessOperationJournal.js";

/** Observation helpers shared by the filesystem write effects. */
export const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

export function changed() {
  return new McpError(BaseErrorCode.CONFLICT, "The file does not match the verified state for this operation.",
    { reasonCode: "headless_operation_file_changed", retryable: false });
}

export function blockedFile(name: string, action: string) {
  return new McpError(BaseErrorCode.CONFLICT, `Recovery is blocked by "${name}". ${action} Then run recovery again.`,
    { reasonCode: "headless_recovery_path_blocked", retryable: false, filePath: name });
}

const READ_FLAGS = constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0);

export function pathStillObserved(target: string, version: BigIntStats) {
  try {
    const current = lstatSync(target, { bigint: true, throwIfNoEntry: false });
    return current?.isFile() === true && sameVersion(version, current) && version.birthtimeNs === current.birthtimeNs;
  } catch { return false; }
}

/**
 * The metadata of the file a name designates, from one fstat of a descriptor
 * opened without following links. Nothing is read from the file: a decision
 * based on this observation cannot read bytes, even if a concurrent rename has
 * already moved the file elsewhere. `undefined` when the name is absent.
 */
export async function observeVersion(target: string, relative: string): Promise<BigIntStats | undefined> {
  const absent = (error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  };
  const entry = await lstat(target, { bigint: true }).catch(absent);
  if (!entry) return undefined;
  if (!entry.isFile()) throw blockedFile(relative, "Move the directory or special entry aside and restore an ordinary file.");
  const file = await open(target, READ_FLAGS).catch(absent);
  if (!file) return undefined;
  try {
    const version = await file.stat({ bigint: true });
    if (!version.isFile()) throw blockedFile(relative, "Move the directory or special entry aside and restore an ordinary file.");
    return version;
  } finally {
    await file.close();
  }
}

/** Read a file the caller may read: the worker's private stage, or a note for
 * a direct filesystem writer. Headless publication status never calls it on a
 * vault name; it uses `observeVersion`. */
export async function observe(target: string, relative: string, expected?: BigIntStats) {
  const stat = expected ?? await lstat(target, { bigint: true });
  if (!stat.isFile()) throw blockedFile(relative, "Move the directory or special entry aside and restore an ordinary file.");
  if (stat.nlink !== 1n) throw blockedFile(relative, "Remove the extra hard link or replace this entry with an independent file.");
  const file = await open(target, READ_FLAGS);
  try {
    const entry = await file.stat({ bigint: true });
    if (!entry.isFile() || !sameVersion(stat, entry) || entry.birthtimeNs !== stat.birthtimeNs) throw changed();
    const keep = entry.size <= BigInt(MAX_RECOVERY_NOTE_BYTES);
    const buffer = Buffer.alloc(keep ? Number(entry.size) + 1 : 64 * 1024);
    const hash = createHash("sha256");
    let bytesRead = 0;
    for (;;) {
      const offset = keep ? bytesRead : 0;
      const available = keep ? buffer.length - offset : buffer.length;
      const result = await file.read(buffer, offset, available, bytesRead);
      if (result.bytesRead === 0) break;
      bytesRead += result.bytesRead;
      if (BigInt(bytesRead) > entry.size) throw changed();
      hash.update(buffer.subarray(offset, offset + result.bytesRead));
    }
    const after = await file.stat({ bigint: true });
    if (BigInt(bytesRead) !== entry.size || !sameVersion(entry, after)) throw changed();
    return { bytes: keep ? buffer.subarray(0, bytesRead) : undefined, digest: hash.digest("hex"),
      mode: Number(entry.mode & 0o777n), version: after };
  } finally {
    await file.close();
  }
}

export async function clearStage(stage: string, notePath: string) {
  const relative = path.posix.join(path.posix.dirname(notePath), path.basename(stage));
  const entry = await lstat(stage).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (!entry) return;
  if (!entry.isFile() || entry.nlink !== 1) throw blockedFile(relative,
    "Move the unexpected staging entry aside without touching the note.");
  try { await rm(stage); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    if (["EACCES", "EBUSY", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) {
      throw blockedFile(relative, "Close processes using the staging file and check its permissions.");
    }
    throw error;
  }
}

export type Observation = Awaited<ReturnType<typeof observe>>;

export async function currentFile(root: string, relative: string): Promise<{ target: string; state: Observation } | undefined> {
  try {
    const target = await resolveUniqueVaultDiskPath(root, relative);
    return { target, state: await observe(target, relative) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT"
      || (error instanceof McpError && error.code === BaseErrorCode.NOT_FOUND)) return undefined;
    if (error instanceof McpError && error.code === BaseErrorCode.FORBIDDEN) {
      throw blockedFile(relative, "Restore the note under ordinary vault directories and remove the junction or symbolic link.");
    }
    throw error;
  }
}
