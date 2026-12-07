import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { lstat, open, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import { BaseErrorCode, McpError } from "../../types-global/errors.js";
import { resolveUniqueVaultDiskPath } from "../vaultPathIdentity.js";
import { operationDigest } from "./contract.js";
import { assertVaultBinding } from "./filesystemVaultIdentity.js";
import { HeadlessOperationJournal, MAX_RECOVERY_NOTE_BYTES, type BeforeWrite, type HeadlessRow } from "./headlessOperationJournal.js";
import { overdue, type FilesystemWriteCommand, type FilesystemWriteResult, type FilesystemWriteWorkerContext } from "./headlessWriteAuthority.js";
import { atomicExchangeUnavailable, nativeFilesystemExchange } from "./filesystemAtomicExchange.js";
import { captureDisplaced, prepareReplacement, type ReplacePublication } from "./headlessReplacePublication.js";
import { readHeadlessSyncWriteVerdict, syncReceiptAdmitsSeal } from "../upstreamSyncReceipt.js";

const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const validDigest = /^[a-f0-9]{64}$/u;

function changed() {
  return new McpError(BaseErrorCode.CONFLICT, "The file does not match the verified state for this operation.",
    { reasonCode: "headless_operation_file_changed", retryable: false });
}

const missingImage = "recovery_image_unavailable";

function blockedFile(name: string, action: string) {
  return new McpError(BaseErrorCode.CONFLICT, `Recovery is blocked by "${name}". ${action} Then run recovery again.`,
    { reasonCode: "headless_recovery_path_blocked", retryable: false, filePath: name });
}

async function observe(target: string, relative: string) {
  const stat = await lstat(target);
  if (!stat.isFile()) throw blockedFile(relative, "Move the directory or special entry aside and restore an ordinary file.");
  if (stat.nlink !== 1) throw blockedFile(relative, "Remove the extra hard link or replace this entry with an independent file.");
  const file = await open(target, "r");
  try {
    const entry = await file.stat();
    if (entry.ino !== stat.ino || entry.dev !== stat.dev || entry.nlink !== 1 || !entry.isFile()) throw changed();
    const keep = entry.size <= MAX_RECOVERY_NOTE_BYTES;
    const buffer = Buffer.alloc(keep ? entry.size + 1 : 64 * 1024);
    const hash = createHash("sha256");
    let bytesRead = 0;
    for (;;) {
      const offset = keep ? bytesRead : 0;
      const available = keep ? buffer.length - offset : buffer.length;
      const result = await file.read(buffer, offset, available, bytesRead);
      if (result.bytesRead === 0) break;
      bytesRead += result.bytesRead;
      if (bytesRead > entry.size) throw changed();
      hash.update(buffer.subarray(offset, offset + result.bytesRead));
    }
    const after = await file.stat();
    if (bytesRead !== entry.size || after.mtimeMs !== entry.mtimeMs || after.ctimeMs !== entry.ctimeMs) throw changed();
    return { bytes: keep ? buffer.subarray(0, bytesRead) : undefined, digest: hash.digest("hex"), mode: entry.mode & 0o777 };
  } finally {
    await file.close();
  }
}

async function clearStage(stage: string, notePath: string) {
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

/** Test seams, inert unless NODE_ENV=test: stop the worker at a point, log an exchange, or write another
 * version of the note right before the exchange, as a person saving it would. */
const testing = () => process.env.NODE_ENV === "test";
function crash(point: string) {
  if (testing() && process.env.OPTIMIKE_TEST_R3_CRASH === point) process.kill(process.pid, "SIGKILL");
}
function beforeExchange(target: string) {
  const directory = testing() ? process.env.OPTIMIKE_TEST_HEADLESS_FAULT_DIR : undefined;
  if (!directory) return;
  const fault = path.join(directory, "before-exchange");
  let bytes: Buffer;
  try { bytes = readFileSync(fault); } catch { return; }
  unlinkSync(fault);
  writeFileSync(target, bytes);
}

type Exchange = NonNullable<ReturnType<typeof nativeFilesystemExchange>>;

/** With `exchange`, the note and the staged bytes swap names: the displaced file stays under the staging name
 * and its bytes are returned, so the caller can compare them with the version it checked. */
async function replace(target: string, stage: string, picked: Uint8Array, mode: number, checkpoint: () => Promise<void>,
  exchange?: Exchange): Promise<Buffer | undefined> {
  const file = await open(stage, "wx", mode);
  try {
    if (testing() && process.env.OPTIMIKE_TEST_R3_CRASH === "during_stage_write") {
      await file.write(picked.subarray(0, picked.byteLength >> 1));
      await file.sync();
      crash("during_stage_write");
    }
    await file.writeFile(picked);
    await file.chmod(mode);
    await file.sync();
  } finally {
    await file.close();
  }
  await checkpoint();
  if (exchange) {
    beforeExchange(target);
    exchange(target, stage);
    if (testing() && process.env.OPTIMIKE_TEST_HEADLESS_EXCHANGE_LOG) appendFileSync(process.env.OPTIMIKE_TEST_HEADLESS_EXCHANGE_LOG, target + "\n");
  } else {
    await rename(stage, target);
  }
  if (process.platform !== "win32") {
    const directory = await open(path.dirname(target), "r");
    try { await directory.sync(); } finally { await directory.close(); }
  }
  if (!exchange) return undefined;
  crash("after_exchange");
  return readFile(stage);
}

/** The exchange displaced bytes other than the version checked: they stay under the staging name and in the
 * save journal, and the operation is never committed. */
export const DISPLACED_VERSION_KEPT = "displaced_version_kept";
type Publication = { exchange: Exchange; journal: ReplacePublication };


const externalReason = "aborted_external_change";
type Control = { cancelled: () => boolean; prepared: () => void };
type Observation = Awaited<ReturnType<typeof observe>>;

async function currentFile(root: string, relative: string): Promise<{ target: string; state: Observation } | undefined> {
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

function settle(journal: HeadlessOperationJournal, row: HeadlessRow,
  phase: Exclude<FilesystemWriteResult["phase"], "idle">, reason?: string): FilesystemWriteResult {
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
  isReplacement: boolean, publication?: Publication,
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
      const displaced = await replace(target, stage, desired, image.mode, async () => { await verify(from); await cancel(); },
        publication?.exchange);
      if (displaced && digest(displaced) !== from) {
        captureDisplaced(publication!.journal, context.root, image.relativePath, displaced);
        return settle(journal, row, "conflict", DISPLACED_VERSION_KEPT);
      }
      if (displaced) await clearStage(stage, image.relativePath);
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
  control: Control, expected?: string | null, disposition?: "abandon" | "finish", saveJournal?: ReplacePublication,
): Promise<FilesystemWriteResult> {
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
  // A published replacement only moves bytes by exchange: after one, the staging name holds the displaced
  // file. Bytes other than the two sealed versions are another writer's version: kept under that name and in
  // the save journal, never removed, never committed. Without a save journal the stage is a plain temporary.
  const stage = saveJournal && await stageFor(context, image);
  const staged = stage ? await lstat(stage).catch(() => undefined) : undefined;
  if (saveJournal && stage && staged?.isFile() && staged.nlink === 1) {
    const displaced = await readFile(stage);
    const known = digest(displaced);
    if (known !== digest(image.before) && known !== digest(image.after)) {
      control.prepared();
      captureDisplaced(saveJournal, context.root, image.relativePath, displaced);
      return settle(journal, row, "conflict", DISPLACED_VERSION_KEPT);
    }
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
  context: FilesystemWriteWorkerContext,
  command: Exclude<FilesystemWriteCommand, { kind: "create-note" | "reconcile-note-create" }>, control: Control,
): Promise<FilesystemWriteResult> {
  if ((command.kind !== "replace" && command.kind !== "recover" && command.kind !== "startup-recover") || !validDigest.test(command.operationId)) {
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
    return pending ? resolvePending(context, journal, pending, control, undefined, undefined, command.saveJournal)
      : { operationId: command.operationId, phase: "idle" };
  }
  if (!row) throw new McpError(BaseErrorCode.NOT_FOUND, "The headless write plan is unavailable.");

  // An inherited reservation can only be inspected after the old owner has
  // released the kernel lock. A new plan first reconciles that reservation.
  if (command.kind === "replace" && pending && pending.id !== row.id) {
    const recovered = await resolvePending(context, journal, pending, control, undefined, undefined, command.publication?.journal);
    if (recovered.reason === missingImage) {
      const filePath = journal.recoveryPath();
      throw new McpError(BaseErrorCode.CONFLICT, `The previous recovery image at "${filePath}" was unavailable. The reservation was released without touching any note. Inspect orphaned staging files before submitting the plan again.`,
        { reasonCode: missingImage, operationId: pending.id, filePath, retryable: false });
    }
  }
  if (row.phase === "committed" || row.phase === "abandoned" || row.phase === "conflict") {
    return { operationId: row.id, phase: row.phase, ...(row.reason ? { reason: row.reason } : {}) };
  }
  if (row.phase === "applying") {
    if (command.kind !== "recover") return resolvePending(context, journal, row, control, undefined, undefined,
      command.kind === "replace" ? command.publication?.journal : undefined);
    if (command.disposition !== "finish" && command.disposition !== "abandon") throw changed();
    return resolvePending(context, journal, row, control, command.expectedCurrent, command.disposition);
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
      { reasonCode: "headless_before_image_capacity", retryable: false, mutationMayHaveApplied: false });
  }
  let publication: Publication | undefined;
  if (command.kind === "replace" && command.publication) {
    // Published replacement: Linux exchange, fresh Sync, then the save journal keeps both versions; all before any effect.
    const exchange = nativeFilesystemExchange();
    if (!exchange) throw atomicExchangeUnavailable();
    const { sync } = command.publication;
    const verdict = await readHeadlessSyncWriteVerdict(context.root, sync.file, sync.maximumAge);
    assertVaultBinding(context.root, context.binding);
    if (!syncReceiptAdmitsSeal(verdict, sync.sealed)) {
      throw new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, "A fresh Sync receipt that admits the seal is required before replacing a note.",
        { reasonCode: verdict.refusal === "running" ? "headless_markdown_sync_running_retry" : "upstream_sync_write_blocked",
          syncWriteRefusal: verdict.refusal ?? "receipt_changed", retryable: verdict.refusal === "running", mutationMayHaveApplied: false });
    }
    if (control.cancelled()) throw overdue();
    prepareReplacement(command.publication.journal, context.root, plan.relativePath, current.state.bytes, plan.bytes);
    crash("after_replace_prepare");
    publication = { exchange, journal: command.publication.journal };
  }
  if (control.cancelled()) throw overdue();
  const image = { id: row.id, relativePath: plan.relativePath, stageName: ".optimike-" + randomUUID() + ".tmp",
    before: current.state.bytes, after: plan.bytes, mode: current.state.mode };
  const applying = journal.prepareWrite(row, image);
  control.prepared();
  return finishEffect(context, journal, applying, image, current.target, from, image.after, "committed", control, true, publication);
}
