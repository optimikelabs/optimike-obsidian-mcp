import { randomUUID } from "node:crypto";
import { open, rename } from "node:fs/promises";
import path from "node:path";
import { BaseErrorCode, McpError } from "../../types-global/errors.js";
import { resolveUniqueVaultDiskPath } from "../vaultPathIdentity.js";
import { blockedFile, changed, clearStage, currentFile, digest } from "./filesystemWriteObservation.js";
import { operationDigest } from "./contract.js";
import { assertVaultBinding } from "./filesystemVaultIdentity.js";
import { publishMarkdown, reconcilePublication, recoverPublication, resolvePublication } from "./headlessMarkdownPublication.js";
import { HeadlessOperationJournal, MAX_RECOVERY_NOTE_BYTES, type BeforeWrite, type HeadlessRow } from "./headlessOperationJournal.js";
import { executeImageTransaction } from "./vaultImageTransaction.js";
import { overdue, type FilesystemWriteCommand, type FilesystemWriteResult, type FilesystemWriteWorkerContext } from "./headlessWriteAuthority.js";

const validDigest = /^[a-f0-9]{64}$/u;

const missingImage = "recovery_image_unavailable";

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


const externalReason = "aborted_external_change";
type Control = { cancelled: () => boolean; prepared: () => void };

function settle(journal: HeadlessOperationJournal, row: HeadlessRow,
  phase: Exclude<FilesystemWriteResult["phase"], "idle" | "rejected">, reason?: string): FilesystemWriteResult {
  journal.transaction(tx => tx.finishWrite(row, phase, reason), true);
  return { operationId: row.id, phase, ...(reason ? { reason } : {}) };
}

async function stageFor(context: FilesystemWriteWorkerContext, image: BeforeWrite) {
  const { root, binding } = context;
  const relativeParent = path.posix.dirname(image.relativePath);
  const parent = relativeParent === "." ? root : await resolveUniqueVaultDiskPath(root, relativeParent);
  assertVaultBinding(root, binding);
  return path.join(parent, image.stageName);
}

function isFileChange(error: unknown) {
  return error instanceof McpError && error.details?.reasonCode === "headless_operation_file_changed";
}

async function finishEffect(
  context: FilesystemWriteWorkerContext, journal: HeadlessOperationJournal, row: HeadlessRow,
  image: BeforeWrite, target: string, from: string, desired: Uint8Array, phase: "committed" | "abandoned", control: Control,
  isReplacement: boolean,
): Promise<FilesystemWriteResult> {
  const stage = path.join(path.dirname(target), image.stageName);
  const verify = async (expected: string) => {
    const current = await currentFile(context.root, image.relativePath);
    assertVaultBinding(context.root, context.binding);
    if (!current || current.target !== target || current.state.digest !== expected) throw changed();
  };
  const cancel = async () => {
    if (!control.cancelled()) return;
    await clearStage(stage, image.relativePath);
    if (isReplacement) settle(journal, row, "abandoned");
    throw overdue();
  };
  try {
    await verify(from);
    await cancel();
    if (!isReplacement) await clearStage(stage, image.relativePath);
    const desiredHash = digest(desired);
    if (from !== desiredHash) {
      await replace(target, stage, desired, image.mode, async () => { await verify(from); await cancel(); });
    }
    await verify(desiredHash);
    return settle(journal, row, phase);
  } catch (error) {
    if (isFileChange(error)) {
      // Only remove this operation's ordinary staging entry. A replaced
      // parent must never redirect cleanup outside the physical vault.
      await clearStage(await stageFor(context, image), image.relativePath);
      settle(journal, row, "conflict", externalReason);
      throw new McpError(BaseErrorCode.CONFLICT, error instanceof Error ? error.message : "The file changed.",
        { reasonCode: "headless_operation_file_changed", outcome: externalReason, retryable: false });
    }
    throw error;
  }
}

async function resolvePending(
  context: FilesystemWriteWorkerContext, journal: HeadlessOperationJournal, row: HeadlessRow,
  control: Control, expected?: string | null, disposition?: "abandon" | "finish",
): Promise<FilesystemWriteResult> {
  if (journal.transaction(tx => tx.publication(row.id))) return resolvePublication(context, journal, row, control);
  let image: BeforeWrite | undefined;
  try { image = journal.transaction(tx => tx.beforeWrite(row.id), true); }
  catch (error) {
    if (!journal.discardCorruptRecovery(row.id, error)) throw error;
  }
  if (!image || typeof image.relativePath !== "string" || typeof image.stageName !== "string"
    || !(image.before instanceof Uint8Array) || !(image.after instanceof Uint8Array)
    || !Number.isInteger(image.mode) || image.mode < 0 || image.mode > 0o777
    || !/^\.optimike-[0-9a-f-]{36}\.tmp$/u.test(image.stageName)
    || image.before.byteLength > MAX_RECOVERY_NOTE_BYTES || image.after.byteLength > MAX_RECOVERY_NOTE_BYTES
    || row.payload.planDigest !== operationDigest(["replace", image.relativePath, digest(image.before), digest(image.after)])) {
    // No trusted stage locator remains. Do not inspect, rename or remove any
    // vault entry. Record the loss and release the metadata reservation.
    return settle(journal, row, "conflict", missingImage);
  }
  const current = await currentFile(context.root, image.relativePath);
  assertVaultBinding(context.root, context.binding);
  const from = current ? current.state.digest : null;
  if (expected !== undefined && expected !== from) throw changed();
  control.prepared();
  if (!current || (from !== digest(image.before) && from !== digest(image.after))) {
    try { await clearStage(await stageFor(context, image), image.relativePath); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT"
        && !(error instanceof McpError && error.code === BaseErrorCode.NOT_FOUND)) throw error;
    }
    return settle(journal, row, "conflict", externalReason);
  }
  // Automatic restart settles the observed state. It never writes note bytes:
  // before means publication did not happen, after means it did.
  const phase = disposition === "finish" || (disposition === undefined && from === digest(image.after))
    ? "committed" : "abandoned";
  const desired = phase === "committed" ? image.after : image.before;
  return finishEffect(context, journal, row, image, current.target, from!, desired, phase, control, false);
}

/** Fixed commands only. Effects cannot call a subprocess, a plugin or an external handler. */
export async function executeFilesystemWrite(
  context: FilesystemWriteWorkerContext, command: FilesystemWriteCommand, control: Control,
): Promise<FilesystemWriteResult> {
  if (!["replace", "recover", "startup-recover", "publish", "reconcile-publication", "recover-publication", "image-transaction"].includes(command.kind)
    || !validDigest.test(command.operationId)) {
    throw new McpError(BaseErrorCode.VALIDATION_ERROR, "Invalid filesystem write command.");
  }
  assertVaultBinding(context.root, context.binding);
  const journal = new HeadlessOperationJournal(context);
  const { row, pending } = journal.transaction(tx => {
    const pendingId = tx.pending();
    return { row: tx.read(command.operationId), pending: pendingId ? tx.read(pendingId) : undefined };
  });
  if (control.cancelled()) throw overdue();
  if (command.kind === "startup-recover") {
    return pending ? resolvePending(context, journal, pending, control) : { operationId: command.operationId, phase: "idle" };
  }
  if (command.kind === "image-transaction") {
    // A reserved Markdown publication is settled first, as before any write.
    if (pending) await resolvePending(context, journal, pending, control);
    control.prepared();
    return executeImageTransaction(context, command);
  }
  if (command.kind === "reconcile-publication") {
    return reconcilePublication(context, journal, command.operationId, command.abandonUnstarted, control, command.hold === true);
  }
  if (!row) throw new McpError(BaseErrorCode.NOT_FOUND, "The headless write plan is unavailable.");

  // An inherited reservation can only be inspected after the old owner has
  // released the kernel lock. A new plan first reconciles that reservation.
  if ((command.kind === "replace" || command.kind === "publish" || command.kind === "recover-publication") && pending && pending.id !== row.id) {
    const recovered = await resolvePending(context, journal, pending, control);
    if (recovered.reason === missingImage) {
      const filePath = journal.recoveryPath();
      throw new McpError(BaseErrorCode.CONFLICT, `The previous recovery image at "${filePath}" was unavailable. The reservation was released without touching any note. Inspect orphaned staging files before submitting the plan again.`,
        { reasonCode: missingImage, operationId: pending.id, filePath, retryable: false });
    }
  }
  if (command.kind === "recover-publication") return recoverPublication(context, journal, command, control);
  if (row.phase === "committed" || row.phase === "abandoned" || row.phase === "conflict") {
    return { operationId: row.id, phase: row.phase, ...(row.reason ? { reason: row.reason } : {}) };
  }
  if (row.phase === "applying") {
    if (command.kind !== "recover") return resolvePending(context, journal, row, control);
    if (journal.transaction(tx => tx.publication(row.id))) throw changed();
    if (command.disposition !== "finish" && command.disposition !== "abandon") throw changed();
    return resolvePending(context, journal, row, control, command.expectedCurrent, command.disposition);
  }
  if (command.kind === "publish") {
    if (row.phase !== "planned") return { operationId: row.id, phase: "rejected", ...(row.reason ? { reason: row.reason } : {}) };
    return publishMarkdown(context, journal, row, command, control);
  }
  const plan = command.kind === "replace" ? command : command.plan;
  if (row.phase !== "planned" || !plan || !(plan.bytes instanceof Uint8Array)
    || plan.bytes.byteLength > MAX_RECOVERY_NOTE_BYTES || !plan.relativePath.toLowerCase().endsWith(".md")
    || plan.relativePath.length > 1024) throw changed();
  const afterHash = digest(plan.bytes);
  if (row.payload.planDigest !== operationDigest(["replace", plan.relativePath, plan.expectedBefore, afterHash])) throw changed();
  const current = await currentFile(context.root, plan.relativePath);
  assertVaultBinding(context.root, context.binding);
  const from = current ? current.state.digest : null;
  if (command.kind === "recover" && command.expectedCurrent !== from) throw changed();
  if (from !== plan.expectedBefore || !current) {
    if (command.kind === "recover") return settle(journal, row, "conflict", externalReason);
    throw changed();
  }
  if (command.kind === "recover" && command.disposition === "abandon") return settle(journal, row, "abandoned");
  if (!current.state.bytes) {
    throw new McpError(BaseErrorCode.VALIDATION_ERROR, "The original note exceeds the 2 MiB recovery limit.",
      { reasonCode: "headless_before_image_capacity", retryable: false });
  }
  if (control.cancelled()) throw overdue();
  const image = { id: row.id, relativePath: plan.relativePath, stageName: ".optimike-" + randomUUID() + ".tmp",
    before: current.state.bytes, after: plan.bytes, mode: current.state.mode };
  const applying = journal.prepareWrite(row, image);
  control.prepared();
  return finishEffect(context, journal, applying, image, current.target, from, image.after, "committed", control, true);
}
