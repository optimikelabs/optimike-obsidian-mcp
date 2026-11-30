import { createHash, randomUUID } from "node:crypto";
import { lstat, open, rename, rm } from "node:fs/promises";
import path from "node:path";
import { BaseErrorCode, McpError } from "../../types-global/errors.js";
import { resolveUniqueVaultDiskPath } from "../vaultPathIdentity.js";
import { operationDigest } from "./contract.js";
import { HeadlessOperationJournal, MAX_RECOVERY_NOTE_BYTES, type BeforeWrite } from "./headlessOperationJournal.js";
import { overdue, type FilesystemWriteCommand, type FilesystemWriteResult, type FilesystemWriteWorkerContext } from "./headlessWriteAuthority.js";

const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const validDigest = /^[a-f0-9]{64}$/u;

function changed() {
  return new McpError(BaseErrorCode.CONFLICT, "The file does not match the verified state for this operation.",
    { reasonCode: "headless_operation_file_changed", retryable: false });
}

async function observe(target: string) {
  const stat = await lstat(target);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_RECOVERY_NOTE_BYTES) throw changed();
  const file = await open(target, "r");
  try {
    const entry = await file.stat();
    if (entry.ino !== stat.ino || entry.dev !== stat.dev || entry.nlink !== 1 || !entry.isFile()) throw changed();
    const buffer = Buffer.alloc(MAX_RECOVERY_NOTE_BYTES + 1);
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const result = await file.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);
      if (result.bytesRead === 0) break;
      bytesRead += result.bytesRead;
    }
    if (bytesRead > MAX_RECOVERY_NOTE_BYTES || bytesRead !== entry.size) throw changed();
    return { bytes: buffer.subarray(0, bytesRead), mode: entry.mode & 0o777 };
  } finally {
    await file.close();
  }
}

async function clearStage(stage: string) {
  const entry = await lstat(stage).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (!entry) return;
  if (!entry.isFile() || entry.nlink !== 1) throw changed();
  await rm(stage);
}

async function replace(target: string, stage: string, picked: Uint8Array, mode: number, checkpoint: () => Promise<void>) {
  const file = await open(stage, "wx", mode);
  try {
    await file.writeFile(picked);
    await file.chmod(mode);
    await file.sync();
  } finally {
    await file.close();
  }
  await checkpoint();
  await rename(stage, target);
  if (process.platform !== "win32") {
    const directory = await open(path.dirname(target), "r");
    try { await directory.sync(); } finally { await directory.close(); }
  }
}

/** Fixed commands only. Effects cannot call a subprocess, a plugin or an external handler. */
export async function executeFilesystemWrite(
  context: FilesystemWriteWorkerContext,
  command: FilesystemWriteCommand,
  control: { cancelled: () => boolean; prepared: () => void },
): Promise<FilesystemWriteResult> {
  if ((command.kind !== "replace" && command.kind !== "recover") || !validDigest.test(command.operationId)) {
    throw new McpError(BaseErrorCode.VALIDATION_ERROR, "Invalid filesystem write command.");
  }
  const journal = new HeadlessOperationJournal(context);
  const row = journal.transaction(tx => tx.read(command.operationId), true);
  if (!row) throw new McpError(BaseErrorCode.NOT_FOUND, "The headless write plan is unavailable.");
  const finish = (phase: "committed" | "abandoned", applying: typeof row) => {
    journal.transaction(tx => tx.finishWrite(applying, phase), true);
    return { operationId: row.id, phase };
  };
  if (row.phase === "committed" || row.phase === "abandoned") return { operationId: row.id, phase: row.phase };
  if (control.cancelled()) throw overdue();

  let image: BeforeWrite;
  let applying = row;
  let from: string;
  let desired: Uint8Array;
  let phase: "committed" | "abandoned" = "committed";
  if (command.kind === "replace") {
    if (row.phase !== "planned" || !(command.bytes instanceof Uint8Array)
      || command.bytes.byteLength > MAX_RECOVERY_NOTE_BYTES || !command.relativePath.toLowerCase().endsWith(".md")
      || command.relativePath.length > 1024) throw changed();
    const afterHash = digest(command.bytes);
    if (row.payload.planDigest !== operationDigest(["replace", command.relativePath, command.expectedBefore, afterHash])) throw changed();
    const target = await resolveUniqueVaultDiskPath(context.root, command.relativePath);
    const current = await observe(target);
    from = digest(current.bytes);
    if (from !== command.expectedBefore) throw changed();
    if (control.cancelled()) throw overdue();
    image = { id: row.id, relativePath: command.relativePath, stageName: ".optimike-" + randomUUID() + ".tmp",
      before: current.bytes, after: command.bytes, mode: current.mode };
    applying = journal.transaction(tx => tx.prepareWrite(row, image), true);
    desired = image.after;
  } else {
    if (row.phase !== "applying" || (command.disposition !== "finish" && command.disposition !== "abandon")) throw changed();
    const saved = journal.transaction(tx => tx.beforeWrite(row.id), true);
    if (!saved || !/^\.optimike-[0-9a-f-]{36}\.tmp$/u.test(saved.stageName)
      || saved.before.byteLength > MAX_RECOVERY_NOTE_BYTES || saved.after.byteLength > MAX_RECOVERY_NOTE_BYTES
      || row.payload.planDigest !== operationDigest(["replace", saved.relativePath, digest(saved.before), digest(saved.after)])) {
      throw changed();
    }
    image = saved;
    phase = command.disposition === "abandon" ? "abandoned" : "committed";
    desired = phase === "abandoned" ? image.before : image.after;
    from = command.expectedCurrent;
    if (from !== digest(image.before) && from !== digest(image.after)) throw changed();
  }
  control.prepared();
  const target = await resolveUniqueVaultDiskPath(context.root, image.relativePath);
  const stage = path.join(path.dirname(target), image.stageName);
  const verify = async (expected: string) => {
    if (await resolveUniqueVaultDiskPath(context.root, image.relativePath) !== target
      || digest((await observe(target)).bytes) !== expected) throw changed();
  };
  const cancel = async () => {
    if (!control.cancelled()) return;
    if (command.kind === "replace") {
      await verify(from);
      await clearStage(stage);
      finish("abandoned", applying);
    } else {
      await clearStage(stage);
    }
    throw overdue();
  };
  await verify(from);
  await cancel();
  if (command.kind === "recover") await clearStage(stage);
  const desiredHash = digest(desired);
  if (from !== desiredHash) {
    await replace(target, stage, desired, image.mode, async () => { await verify(from); await cancel(); });
  }
  // The replacement is already at its commit point. An overdue signal cannot
  // turn a published and verified result into a failed reply.
  await verify(desiredHash);
  return finish(phase, applying);
}
