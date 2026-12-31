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
import { ATOMIC_EXCHANGE_UNAVAILABLE, atomicExchangeUnavailable, nativeFilesystemExchange } from "./filesystemAtomicExchange.js";
import { captureDisplaced, closeStoppedCopy, prepareReplacement, provenKept, replacementAuthorized, stagingNameOf, VAULT_UNMARKED, VAULT_UNMARKED_MESSAGE, type KeptCopy, type ReplacePublication, type SealedCopies } from "./headlessReplacePublication.js";
import { readHeadlessSyncWriteVerdict, syncReceiptAdmitsSeal } from "../upstreamSyncReceipt.js";
import { readVaultDatePolicy, stampSealedDates } from "./filesystemDatePolicy.js";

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
    return { bytes: keep ? buffer.subarray(0, bytesRead) : undefined, digest: hash.digest("hex"), mode: entry.mode & 0o777,
      birthtimeMs: entry.birthtimeMs };
  } finally {
    await file.close();
  }
}

declare const plainBrand: unique symbol;
/** The staging file of the dormant effect (rename, no save journal) only ever holds this plan's bytes. */
type PlainTemporary = { readonly [plainBrand]: true };
/** What removes a staging file. After an exchange, a published replacement's staging file may hold another writer's
 * version, and a stop may leave part of the sealed bytes in it: only the save journal's proof that its exact bytes are
 * kept removes it (KeptCopy). Without the save journal no such proof exists, so the file stays. */
type Removal = KeptCopy | PlainTemporary | SealedPrefix;
/** A staging file before any exchange: removed only when its bytes, read right before the removal, are a prefix of the
 * sealed bytes the save journal read back. Whoever wrote it, removing it then loses nothing. */
type SealedPrefix = { readonly sealed: Uint8Array; readonly kept: KeptCopy };

/** Tag of the worker row of a replacement published by exchange (note-replace option). Recovery reads it from the
 * durable row, never from the settings of the server that restarts. */
export const PUBLISHED_REPLACEMENT = "replace-exchange";
function plainTemporary(row: HeadlessRow, relativePath: string, before: string, after: string): PlainTemporary | undefined {
  return row.payload.planDigest === operationDigest(["replace", relativePath, before, after]) ? {} as PlainTemporary : undefined;
}

/** False when a published staging file does not hold the bytes proven kept: it then stays. */
async function clearStage(stage: string, notePath: string, removal: Removal): Promise<boolean> {
  const relative = path.posix.join(path.posix.dirname(notePath), path.basename(stage));
  const entry = await lstat(stage).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (!entry) return true;
  if (!entry.isFile() || entry.nlink !== 1) throw blockedFile(relative,
    "Move the unexpected staging entry aside without touching the note.");
  // Known windows, not closed here. The first runs from the opening of the re-read below to the `rm`, on recovery and on
  // the apply path right after the exchange: a writer that held the note open by descriptor before the exchange writes
  // into this file (the displaced note), and what it writes after the re-read, or after the removal, is lost unseen.
  // Nothing but a race can show it. The second: after the exchange, finishEffect ignores the returned false, so a staging
  // file kept because it changed stays on disk and appears in no receipt; only the startup listing names it.
  if ("sealed" in removal) {
    const bytes = await readFile(stage);
    if (digest(removal.sealed) !== removal.kept.sha256 || bytes.byteLength > removal.sealed.byteLength
      || !bytes.equals(removal.sealed.subarray(0, bytes.byteLength))) return false;
  } else if ("sha256" in removal && digest(await readFile(stage)) !== removal.sha256) return false;
  try { await rm(stage); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    if (["EACCES", "EBUSY", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) {
      throw blockedFile(relative, "Close processes using the staging file and check its permissions.");
    }
    throw error;
  }
  return true;
}

/** After an exchange, or once it may have run: the removal is marked first, durably, so that a recovery tells this
 * server's removal, of bytes proven kept, from a file someone else took away. */
async function clearExchanged(journal: HeadlessOperationJournal, row: HeadlessRow, stage: string, notePath: string, removal: KeptCopy) {
  journal.transaction(tx => tx.markRemoving(row.id));
  const cleared = await clearStage(stage, notePath, removal);
  crash("after_stage_removed");
  return cleared;
}

/** A published replacement whose staging file the save journal cannot prove kept: nothing is removed or settled. The
 * worker's durable mark says whether the exchange may have run: `mayHaveApplied` is true once the mark exists. */
function recoveryUnproven(image: BeforeWrite, mayHaveApplied: boolean) {
  const name = path.posix.join(path.posix.dirname(image.relativePath), image.stageName);
  return new McpError(BaseErrorCode.CONFLICT, `The interrupted replacement of "${image.relativePath}" is settled only with the save journal (OBSIDIAN_HEADLESS_CREATE_SAVE_JOURNAL_DIR), which must prove that "${name}" is kept before it is removed. Nothing was removed or settled.`,
    { reasonCode: "headless_replace_recovery_unproven", filePath: name, mutationMayHaveApplied: mayHaveApplied, retryable: false });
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
/** The same, while the save journal has not recorded that version and its alert: nothing is settled, the staging file is
 * the only copy to rely on, and the next recovery tries again. */
export const DISPLACED_VERSION_ON_DISK = "displaced_version_kept_on_disk";
/** The exchange ran (the staging name held the replaced version), then the note changed again. */
export const CHANGED_AFTER_EXCHANGE = "changed_after_exchange";
/** Another plan's replacement waits for that record, so this one was refused before any effect. */
export const PREVIOUS_UNSETTLED = "headless_replace_previous_unsettled";
/** The note holds this plan's version, but its staging file went away without this server removing it: another writer's
 * version may have been in it. Never committed. */
export const DISPLACED_FILE_MISSING = "displaced_file_missing";
/** The exchange may have run, and nothing proves whether it did. */
export const EFFECT_UNPROVEN = "replacement_effect_unproven";
/** No exchange ran, and the staging name holds bytes that are not part of the sealed ones: kept, offered as a version. */
export const STAGE_UNIDENTIFIED_KEPT = "staging_unidentified_kept";
type Publication = { exchange: Exchange; journal: ReplacePublication; copies: SealedCopies };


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

/** The exchange took `displaced`, another writer's version, out of the note. Unless those bytes are the ones published,
 * or are in the note again (`current`, its digest now), the save journal opens the loss that names them. The operation is
 * settled only once the save journal answers for them: until then its reservation, its images and the staging file stay. */
function settleDisplaced(context: FilesystemWriteWorkerContext, journal: HeadlessOperationJournal, row: HeadlessRow, image: BeforeWrite,
  saveJournal: ReplacePublication, displaced: Uint8Array, current: string | null | undefined): FilesystemWriteResult {
  const hash = digest(displaced);
  journal.transaction(tx => tx.unmarkRemoving(row.id));
  const lost = hash !== digest(image.after) && hash !== current;
  const captured = captureDisplaced(saveJournal, context.root, image.relativePath, displaced,
    lost ? { stageName: image.stageName, published: image.after } : undefined);
  crash("after_displaced_capture");
  if (captured) return settle(journal, row, "conflict", DISPLACED_VERSION_KEPT);
  const filePath = path.posix.join(path.posix.dirname(image.relativePath), image.stageName);
  throw new McpError(BaseErrorCode.CONFLICT, `The save journal has not recorded the version of "${image.relativePath}" kept in "${filePath}". Nothing was removed or settled.`,
    { reasonCode: DISPLACED_VERSION_ON_DISK, filePath, mutationMayHaveApplied: true, retryable: true });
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
  isReplacement: boolean, written: Removal, publication?: Publication,
): Promise<FilesystemWriteResult> {
  const stage = path.join(path.dirname(target), image.stageName);
  const verify = async (expected: string) => {
    const current = await currentFile(context.root, image.relativePath);
    assertVaultBinding(context.root, context.binding);
    if (!current || current.target !== target || current.state.digest !== expected) throw changed();
  };
  const cancel = async () => {
    if (!control.cancelled()) return;
    await clearStage(stage, image.relativePath, written);
    if (isReplacement) settle(journal, row, "abandoned");
    throw overdue();
  };
  // Set once the exchange call has returned: from then on the note may hold this plan's bytes.
  let exchanged = false;
  const exchange: Exchange | undefined = publication && ((note, staging) => { publication.exchange(note, staging); exchanged = true; });
  try {
    await verify(from);
    await cancel();
    if (!isReplacement) await clearStage(stage, image.relativePath, written);
    const desiredHash = digest(desired);
    if (from !== desiredHash) {
      const checkpoint = async () => { await verify(from); await cancel(); };
      const displaced = await replace(target, stage, desired, image.mode, async () => {
        await checkpoint();
        // Durable before the exchange: recovery takes the absence of this mark as the proof that it never ran.
        if (publication) journal.transaction(tx => tx.markStaged(row.id));
      }, exchange);
      if (displaced && digest(displaced) !== from) {
        const current = await currentFile(context.root, image.relativePath).catch(() => undefined);
        return settleDisplaced(context, journal, row, image, publication!.journal, displaced, current?.state.digest);
      }
      if (displaced) await clearExchanged(journal, row, stage, image.relativePath, publication!.copies.before);
    }
    await verify(desiredHash);
    return settle(journal, row, phase);
  } catch (error) {
    if (publication && error instanceof McpError && error.details?.reasonCode === ATOMIC_EXCHANGE_UNAVAILABLE) {
      // Refused by the filesystem at the call: nothing was exchanged, and the staging file holds the sealed bytes the
      // save journal keeps. It is removed and the reservation released before the refusal is answered.
      if (await clearStage(stage, image.relativePath, written)) settle(journal, row, "abandoned", ATOMIC_EXCHANGE_UNAVAILABLE);
      throw error;
    }
    if (isFileChange(error)) {
      // Only remove this operation's ordinary staging entry. A replaced
      // parent must never redirect cleanup outside the physical vault.
      await clearStage(await stageFor(context, image), image.relativePath, written);
      const reason = exchanged ? CHANGED_AFTER_EXCHANGE : externalReason;
      settle(journal, row, "conflict", reason);
      throw new McpError(BaseErrorCode.CONFLICT, error instanceof Error ? error.message : "The file changed.",
        { reasonCode: "headless_operation_file_changed", outcome: reason, retryable: false });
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
    || (row.payload.planDigest !== operationDigest([PUBLISHED_REPLACEMENT, image.relativePath, digest(image.before), digest(image.after)])
      && row.payload.planDigest !== operationDigest(["replace", image.relativePath, digest(image.before), digest(image.after)]))) {
    // No trusted stage locator remains. Do not inspect, rename or remove any
    // vault entry. Record the loss and release the metadata reservation.
    return settle(journal, row, "conflict", missingImage);
  }
  const plain = plainTemporary(row, image.relativePath, digest(image.before), digest(image.after));
  if (!plain) return resolvePublished(context, journal, row, image, control, expected, disposition, saveJournal);
  const current = await currentFile(context.root, image.relativePath);
  assertVaultBinding(context.root, context.binding);
  const from = current ? current.state.digest : null;
  if (expected !== undefined && expected !== from) throw changed();
  control.prepared();
  if (!current || (from !== digest(image.before) && from !== digest(image.after))) {
    try { await clearStage(await stageFor(context, image), image.relativePath, plain); } catch (error) {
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
  return finishEffect(context, journal, row, image, current.target, from!, desired, phase, control, false, plain);
}

/** Recovery of a replacement published by exchange (H1 of the counter-review): its staging file is removed only on the
 * save journal's proof that its bytes are kept. Whether the exchange may have run is read from the worker's durable
 * mark, never from content. Once it may have, bytes other than the two sealed versions are another writer's version:
 * kept under that name and in the save journal, never removed, never committed. Without the save journal the file and
 * the reservation stay, and the plan stays unknown until a recovery with it. */
async function resolvePublished(
  context: FilesystemWriteWorkerContext, journal: HeadlessOperationJournal, row: HeadlessRow, image: BeforeWrite,
  control: Control, expected: string | null | undefined, disposition: "abandon" | "finish" | undefined, saveJournal?: ReplacePublication,
): Promise<FilesystemWriteResult> {
  if (expected !== undefined || disposition !== undefined) throw changed();
  const [marked, removing] = journal.transaction(tx => [tx.staged(row.id), tx.removing(row.id)] as const);
  if (!saveJournal) throw recoveryUnproven(image, marked);
  const stage = await stageFor(context, image);
  const entry = await lstat(stage).catch(error => { if (error.code === "ENOENT") return undefined; throw error; });
  if (entry && (!entry.isFile() || entry.nlink !== 1)) throw blockedFile(path.posix.join(path.posix.dirname(image.relativePath),
    image.stageName), "Move the unexpected staging entry aside without touching the note.");
  const staged = entry ? await readFile(stage) : undefined;
  const current = await currentFile(context.root, image.relativePath);
  assertVaultBinding(context.root, context.binding);
  const from = current ? current.state.digest : null, before = digest(image.before), after = digest(image.after);
  control.prepared();
  if (!marked) {
    // No exchange ran (the mark is durable before it), whatever the files hold: this plan never changed the note.
    const kept = provenKept(saveJournal, context.root, image.after);
    if (!kept) throw recoveryUnproven(image, false);
    if (!await clearStage(stage, image.relativePath, { sealed: image.after, kept })) {
      captureDisplaced(saveJournal, context.root, image.relativePath, await readFile(stage));
      return settle(journal, row, "conflict", STAGE_UNIDENTIFIED_KEPT);
    }
    if (from === after) return settle(journal, row, "committed");
    return from === before ? settle(journal, row, "abandoned") : settle(journal, row, "conflict", externalReason);
  }
  // The exchange may have run: any bytes other than the two sealed versions are a version it displaced, even bytes
  // that look like a fragment.
  if (staged && digest(staged) !== before && digest(staged) !== after) {
    return settleDisplaced(context, journal, row, image, saveJournal, staged, from);
  }
  if (staged) {
    const proof = provenKept(saveJournal, context.root, staged);
    if (!proof || !await clearExchanged(journal, row, stage, image.relativePath, proof)) throw recoveryUnproven(image, true);
  }
  // A file missing without this server's removal mark may have held a displaced version, which nothing else recorded.
  // A row left by a version that did not mark its removals reads the same: a conflict to check, never a silent commit.
  if (from === after) return staged || removing ? settle(journal, row, "committed") : settle(journal, row, "conflict", DISPLACED_FILE_MISSING);
  // The staging name held the replaced version: the exchange ran. Otherwise nothing says whether it did.
  return settle(journal, row, "conflict", staged && digest(staged) === before ? CHANGED_AFTER_EXCHANGE : EFFECT_UNPROVEN);
}

const utf8 = (bytes: Uint8Array) => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);

/** Recover of a plan left unknown while its row is still planned, decided under the lock. Dates recorded on the row are
 * those of an attempt that stopped before its effect: the copy the save journal may keep for it is abandoned, and the
 * row too (the plan is then rejected, to plan again). Without them, nothing was dated: the row is fenced (`idle`), so a
 * worker admitted before never runs, and the plan can be applied again. Any other row is settled as at activation. */
async function fence(context: FilesystemWriteWorkerContext, journal: HeadlessOperationJournal, row: HeadlessRow, control: Control,
  saveJournal: ReplacePublication): Promise<FilesystemWriteResult> {
  if (row.phase === "applying") return resolvePending(context, journal, row, control, undefined, undefined, saveJournal);
  if (row.phase !== "planned") return { operationId: row.id, phase: row.phase as FilesystemWriteResult["phase"], ...(row.reason ? { reason: row.reason } : {}) };
  if (journal.transaction(tx => tx.appliedDates(row.id))) {
    closeStoppedCopy(saveJournal, context.root);
    return settle(journal, row, "abandoned", DATED_ATTEMPT_STOPPED);
  }
  journal.transaction(tx => tx.bumpEpoch(row.id));
  return { operationId: row.id, phase: "idle" };
}

/** A dated attempt stopped before its effect: nothing was written, and its dates are never published. */
export const DATED_ATTEMPT_STOPPED = "dated_attempt_stopped";

/** Fixed commands only. Effects cannot call a subprocess, a plugin or an external handler. */
export async function executeFilesystemWrite(
  context: FilesystemWriteWorkerContext,
  command: Exclude<FilesystemWriteCommand, { kind: "create-note" | "reconcile-note-create" }>, control: Control,
): Promise<FilesystemWriteResult> {
  if ((command.kind !== "replace" && command.kind !== "recover" && command.kind !== "startup-recover" && command.kind !== "fence-replace")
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
    return pending ? resolvePending(context, journal, pending, control, undefined, undefined, command.saveJournal)
      : { operationId: command.operationId, phase: "idle" };
  }
  if (!row) throw new McpError(BaseErrorCode.NOT_FOUND, "The headless write plan is unavailable.");
  if (command.kind === "fence-replace") return fence(context, journal, row, control, command.saveJournal);

  // An inherited reservation can only be inspected after the old owner has
  // released the kernel lock. A new plan first reconciles that reservation.
  if (command.kind === "replace" && pending && pending.id !== row.id) {
    const recovered = await resolvePending(context, journal, pending, control, undefined, undefined, command.publication?.journal)
      .catch(error => {
        if (!(error instanceof McpError) || error.details?.reasonCode !== DISPLACED_VERSION_ON_DISK) throw error;
        throw new McpError(BaseErrorCode.CONFLICT, error.message, { ...error.details, reasonCode: PREVIOUS_UNSETTLED, mutationMayHaveApplied: false });
      });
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
  // A worker admitted before the last fence of this row (recover gave its plan back to apply) never runs, nor one
  // after a dated attempt that stopped: a plan is dated once. Its row is planned, so nothing was written.
  if (command.kind === "replace" && row.phase === "planned") {
    const [epoch, dated] = journal.transaction(tx => [tx.epoch(row.id), tx.appliedDates(row.id)] as const);
    if (dated || (command.epoch ?? 0) !== epoch) {
      throw new McpError(BaseErrorCode.CONFLICT, "This replacement was superseded, so the note was not changed.",
        { reasonCode: dated ? DATED_ATTEMPT_STOPPED : "headless_replacement_superseded", mutationMayHaveApplied: false, retryable: false });
    }
  }
  if (row.phase !== "planned") throw changed();
  // From here the row is planned and the lock held: a refusal proves that nothing was written.
  const unchanged = (reasonCode = "headless_operation_file_changed") => new McpError(BaseErrorCode.CONFLICT,
    "The file does not match the verified state for this operation, so it was not changed.",
    { reasonCode, retryable: false, ...(command.kind === "replace" ? { mutationMayHaveApplied: false } : {}) });
  if (!plan || !(plan.bytes instanceof Uint8Array)
    || plan.bytes.byteLength > MAX_RECOVERY_NOTE_BYTES || !plan.relativePath.toLowerCase().endsWith(".md")
    || plan.relativePath.length > 1024) throw unchanged();
  const afterHash = digest(plan.bytes);
  const published = command.kind === "replace" && command.publication !== undefined;
  if (row.payload.planDigest !== operationDigest([published ? PUBLISHED_REPLACEMENT : "replace", plan.relativePath, plan.expectedBefore, afterHash])) throw unchanged();
  const current = await currentFile(context.root, plan.relativePath);
  assertVaultBinding(context.root, context.binding);
  const from = current ? current.state.digest : null;
  if (command.kind === "recover" && command.expectedCurrent !== from) throw changed();
  if (from !== plan.expectedBefore || !current) {
    if (command.kind === "recover") return settle(journal, row, "conflict", externalReason);
    throw unchanged("headless_markdown_seal_basis");
  }
  if (command.kind === "recover" && command.disposition === "abandon") return settle(journal, row, "abandoned");
  if (!current.state.bytes) {
    throw new McpError(BaseErrorCode.VALIDATION_ERROR, "The original note exceeds the 2 MiB recovery limit.",
      { reasonCode: "headless_before_image_capacity", retryable: false, mutationMayHaveApplied: false });
  }
  let publication: Publication | undefined;
  let dated: Uint8Array = plan.bytes;
  if (command.kind === "replace" && command.publication) {
    // Published replacement: authorized vault, Linux exchange, fresh Sync, then the save journal keeps both versions; all
    // before any effect.
    if (!replacementAuthorized(context.root, context.binding, command.publication.journal.vaultIdentity)) throw new McpError(BaseErrorCode.FORBIDDEN, VAULT_UNMARKED_MESSAGE, { reasonCode: VAULT_UNMARKED, mutationMayHaveApplied: false, retryable: false });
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
    crash("before_replace_dates");
    // The dates of the attempt that publishes: taken now, under the lock, once nothing can refuse it but the save
    // journal. The row is bound to the dated bytes before they are kept, so recovery reads its images against them.
    if (command.dates) {
      // An unreadable date policy is a refusal too: nothing has been written yet, and the caller must be told so.
      const policy = await readVaultDatePolicy(context.root).catch(() => undefined);
      const stamped = policy ? stampSealedDates(policy, command.dates, plan.relativePath, utf8(plan.bytes),
        { content: utf8(current.state.bytes), birthtimeMs: current.state.birthtimeMs }, Date.now()) : { refusal: "policy" as const };
      assertVaultBinding(context.root, context.binding);
      if ("refusal" in stamped) {
        throw new McpError(BaseErrorCode.CONFLICT, "The sealed plan cannot be dated now, so the note was not changed.",
          { reasonCode: "headless_markdown_seal_" + stamped.refusal, mutationMayHaveApplied: false, retryable: false });
      }
      dated = Buffer.from(stamped.content, "utf8");
      journal.transaction(tx => tx.recordDates(row.id, stamped,
        operationDigest([PUBLISHED_REPLACEMENT, plan.relativePath, plan.expectedBefore, stamped.sha256])));
    }
    const copies = prepareReplacement(command.publication.journal, context.root, plan.relativePath, current.state.bytes, dated,
      journal.refusedPreparations());
    crash("after_replace_prepare");
    publication = { exchange, journal: command.publication.journal, copies };
  }
  const written = publication?.copies.after ?? plainTemporary(row, plan.relativePath, plan.expectedBefore, afterHash);
  if (!written) throw changed();
  if (control.cancelled()) throw overdue();
  const image = { id: row.id, relativePath: plan.relativePath,
    stageName: publication ? stagingNameOf(publication.journal.planId) : ".optimike-" + randomUUID() + ".tmp",
    before: current.state.bytes, after: dated, mode: current.state.mode };
  const applying = journal.prepareWrite(row, image);
  control.prepared();
  return finishEffect(context, journal, applying, image, current.target, from, image.after, "committed", control, true, written, publication);
}
