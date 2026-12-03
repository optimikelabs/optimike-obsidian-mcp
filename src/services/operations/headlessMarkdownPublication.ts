import { randomUUID } from "node:crypto";
import {
  appendFileSync, closeSync, constants as fsConstants, fstatSync, linkSync, lstatSync, openSync, renameSync, unlinkSync, writeFileSync,
  type BigIntStats,
} from "node:fs";
import { link, lstat, open, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { BaseErrorCode, McpError } from "../../types-global/errors.js";
import { assertNoFoldedSibling } from "../noteNameMcp.js";
import { readHeadlessSyncWriteVerdict, syncReceiptAdmitsSeal } from "../upstreamSyncReceipt.js";
import { PATH_NORMALIZATION_COLLISION, resolveUniqueVaultDiskPath, uniqueVaultDiskName } from "../vaultPathIdentity.js";
import { operationDigest } from "./contract.js";
import {
  ATOMIC_EXCHANGE_UNAVAILABLE, atomicExchangeUnavailable, nativeFilesystemExchange, nativeRemovalPin, nativeRemovalWatch, nativeRenameNoReplace,
  nativeWriterLease, REMOVAL_RACE_DETECTION_UNAVAILABLE, removalRaceDetection, removalRaceDetectionUnavailable,
} from "./filesystemAtomicExchange.js";
import { readFilesystemDatePolicy } from "./filesystemDatePolicy.js";
import { assertVaultBinding, filesystemIdentity } from "./filesystemVaultIdentity.js";
import { blockedFile, digest, observe } from "./filesystemWriteObservation.js";
import {
  MAX_RECOVERY_NOTE_BYTES, type BeforeWrite, type HeadlessOperationJournal, type HeadlessPublicationState, type HeadlessRow,
} from "./headlessOperationJournal.js";
import {
  overdue, type FilesystemWriteCommand, type FilesystemWriteResult, type FilesystemWriteWorkerContext, type MarkdownPublication,
} from "./headlessWriteAuthority.js";

type Control = { cancelled: () => boolean; prepared: () => void };
type Publish = Extract<FilesystemWriteCommand, { kind: "publish" }>;
type Settled = Exclude<HeadlessPublicationState, "intent">;
export const PUBLICATION_INTENT_UNAVAILABLE = "headless_publication_intent_unavailable";
export const PUBLICATION_UNCONFIRMED = "publication_unconfirmed";
/** The note holds the sealed bytes but is not the file this worker staged:
 * the MCP may have published and another writer rewritten the same bytes, or
 * another writer brought them. Treat it as possibly published. */
export const MATCHING_BYTES_UNATTRIBUTED = "matching_bytes_unattributed";
/** Sync was running when the worker checked it, before any intent: the plan
 * stays applicable and the same apply can be sent again. */
export const SYNC_RUNNING_RETRY = "headless_markdown_sync_running_retry";
export const STAGE_IDENTITY_UNAVAILABLE = "headless_stage_identity_unavailable";
/** A folder on the note's path was replaced (renamed, or swapped for a link or
 * junction) after admission: names below it may now lead outside the vault. */
export const PARENT_DIRECTORY_CHANGED = "headless_parent_directory_changed";
const STAGE = /^\.optimike-[0-9a-f-]{36}\.tmp$/u;

export function publicationPlanDigest(relativePath: string, expectedBefore: string | null, after: string) {
  return operationDigest(["publish", expectedBefore === null ? "create" : "replace", relativePath, expectedBefore, after]);
}

/** Test seam: pause at a named point until the marker disappears or the
 * process is killed. Inert unless NODE_ENV=test sets the variable. */
async function pauseAt(point: string) {
  const setting = process.env.NODE_ENV === "test" ? process.env.OPTIMIKE_TEST_HEADLESS_PUBLISH_PAUSE : undefined;
  if (!setting) return;
  const split = setting.indexOf(":");
  if (setting.slice(0, split) !== point) return;
  const marker = setting.slice(split + 1);
  writeFileSync(marker, String(process.pid));
  for (;;) {
    await delay(20);
    if (!await lstat(marker).catch(() => undefined)) return;
  }
}

/** Test seam: mark the effect in a trace file, so a test spy can check that the
 * stage was synced before it. Inert unless NODE_ENV=test sets the variable. */
function trace(step: string) {
  const file = process.env.NODE_ENV === "test" ? process.env.OPTIMIKE_TEST_HEADLESS_PUBLISH_TRACE : undefined;
  if (file) appendFileSync(file, step + "\n");
}

/** On POSIX the stage identity includes the birth time: without it, an inode
 * reused under the same name would look like the worker's own file. */
function birthIdentityAvailable(stat: BigIntStats) {
  if (process.platform === "win32") return true;
  if (process.env.NODE_ENV === "test" && process.env.OPTIMIKE_TEST_HEADLESS_NO_BIRTHTIME === "1") return false;
  return stat.birthtimeNs !== 0n;
}

function usableIdentity(identity: string | null) {
  return identity !== null && (process.platform === "win32" || !identity.endsWith(":0"));
}

function refused(reason: string, message: string, extra: Record<string, unknown> = {}, code = BaseErrorCode.CONFLICT) {
  return new McpError(code, message, { reasonCode: reason, mutationMayHaveApplied: false, retryable: false, ...extra });
}

async function syncDirectory(directory: string) {
  if (process.platform === "win32") return;
  const handle = await open(directory, "r");
  try { await handle.sync(); } finally { await handle.close(); }
}

/** Exact physical spelling, ordinary directories and an absent or single-link
 * regular target. A creation also refuses any sibling of the same identity. */
async function locate(root: string, relative: string, create: boolean) {
  const parts = relative.split("/");
  if (!relative.toLowerCase().endsWith(".md") || relative.length > 1024
    || parts.some(part => !part || part === "." || part === ".." || part.startsWith(".") || /[:\\\x00-\x1f]/u.test(part))) {
    throw refused("headless_markdown_plan_changed", "The sealed Markdown path is invalid.");
  }
  let directory = root;
  for (const [index, segment] of parts.entries()) {
    const names = await readdir(directory);
    const name = uniqueVaultDiskName(names, segment);
    const last = index === parts.length - 1;
    if (last && create) {
      if (name !== undefined) {
        throw name === segment ? refused("headless_create_target_exists", "The create target already exists.")
          : refused(PATH_NORMALIZATION_COLLISION, "A sibling uses this vault path identity.");
      }
      assertNoFoldedSibling(segment, names);
      const parent = await lstat(directory, { bigint: true });
      if (!parent.isDirectory()) throw refused("headless_markdown_plan_non_ordinary_path", "The parent is not an ordinary directory.");
      const identity = filesystemIdentity(parent);
      return { target: path.join(directory, segment), directory, identity, directoryIdentity: identity };
    }
    if (name === undefined) throw refused("headless_markdown_plan_target_missing", "The sealed Markdown target no longer exists.");
    if (name !== segment) throw refused("headless_note_path_spelling", "The physical spelling of the sealed path changed.");
    const filename = path.join(directory, name);
    const entry = await lstat(filename, { bigint: true });
    if (last) {
      if (!entry.isFile() || entry.nlink !== 1n) {
        throw refused("headless_markdown_plan_non_ordinary_path", "Governed filesystem paths require single-link regular files.");
      }
      const parent = await lstat(directory, { bigint: true });
      if (!parent.isDirectory()) throw refused("headless_markdown_plan_non_ordinary_path", "The parent is not an ordinary directory.");
      return { target: filename, directory, identity: filesystemIdentity(entry), directoryIdentity: filesystemIdentity(parent) };
    }
    if (!entry.isDirectory()) throw refused("headless_markdown_plan_non_ordinary_path", "Governed filesystem paths require ordinary directories.");
    directory = filename;
  }
  throw refused("headless_markdown_plan_changed", "The sealed Markdown path is invalid.");
}

function parentChanged() {
  return refused(PARENT_DIRECTORY_CHANGED, "A folder on the note's path changed after admission. Nothing is written or removed through it.");
}

/**
 * The folders from the vault root to an admitted note's folder, checked again
 * synchronously: each one an ordinary directory, never a link or a junction,
 * and the note's folder the very one admitted. Run right before every name
 * this worker creates, publishes or removes there, so a folder replaced after
 * admission cannot redirect a write, the effect or a cleanup outside the vault.
 * No call here opens a name relative to a held folder, so a swap inside the
 * last synchronous step stays possible; it is checked again after the effect.
 */
function assertParentChain(root: string, directory: string, identity: string) {
  const relative = path.relative(root, directory);
  if (relative.startsWith("..") || path.isAbsolute(relative)) throw parentChanged();
  let current = root;
  try {
    for (const segment of relative ? relative.split(path.sep) : []) {
      current = path.join(current, segment);
      if (!lstatSync(current, { bigint: true }).isDirectory()) throw parentChanged();
    }
    const folder = lstatSync(directory, { bigint: true });
    if (!folder.isDirectory() || filesystemIdentity(folder) !== identity) throw parentChanged();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") throw parentChanged();
    throw error;
  }
}

/** Whether the admitted folder chain still holds (see `assertParentChain`). */
function parentChainHolds(root: string, directory: string, identity: string) {
  try { assertParentChain(root, directory, identity); return true; } catch (error) {
    if (error instanceof McpError && error.details?.reasonCode === PARENT_DIRECTORY_CHANGED) return false;
    throw error;
  }
}

async function datePolicyDigest(root: string) {
  const policy = await readFilesystemDatePolicy(async (relative, optional) => {
    try {
      const filename = await resolveUniqueVaultDiskPath(root, relative);
      if (path.relative(root, filename).split(path.sep).join("/") !== relative) throw new Error("Date configuration spelling.");
      const entry = await lstat(filename);
      if (!entry.isFile() || entry.nlink !== 1 || entry.size > 1024 * 1024) throw new Error("Date configuration entry.");
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await readFile(filename));
    } catch (error) {
      if (optional && error instanceof McpError && error.code === BaseErrorCode.NOT_FOUND) return undefined;
      throw error;
    }
  });
  return policy.digest;
}

type Observed = { bytes: Uint8Array | undefined; digest: string; mode: number; identity: string; nlink: bigint };

async function inspect(filename: string, relative: string): Promise<Observed | undefined> {
  let entry: BigIntStats;
  try {
    faultAt(filename.endsWith(".quarantine") ? "inspect_quarantine" : STAGE.test(path.basename(filename)) ? "inspect_stage" : "inspect_note");
    entry = await lstat(filename, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (!entry.isFile()) throw blockedFile(relative, "Move the directory or special entry aside and restore an ordinary file.");
  if (entry.nlink !== 1n) return { bytes: undefined, digest: "", mode: 0, identity: filesystemIdentity(entry), nlink: entry.nlink };
  try {
    const state = await observe(filename, relative);
    return { ...state, identity: filesystemIdentity(entry), nlink: 1n };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** The Sync receipt read now under the lock must admit the seal: the recorded
 * receipt, or a newer one from the same vault and client, `ok`, fresh, with a
 * pull that started no earlier. */
async function admitSync(context: FilesystemWriteWorkerContext, command: MarkdownPublication) {
  const verdict = await readHeadlessSyncWriteVerdict(context.root, command.sync.file, command.sync.maximumAge);
  const admitted = syncReceiptAdmitsSeal(verdict, command.sync.sealed);
  if (!admitted) {
    throw refused("upstream_sync_write_blocked", "A fresh Sync receipt that admits the seal is required before publishing a headless Markdown plan.",
      { syncWriteRefusal: verdict.refusal ?? (verdict.receiptFingerprint ? "receipt_changed" : "evidence_unavailable") },
      BaseErrorCode.SERVICE_UNAVAILABLE);
  }
  return { fingerprint: verdict.receipt!.fingerprint, renewed: admitted === "renewed" };
}

/** Admission under the vault lock, in the order required before any effect. */
async function admit(context: FilesystemWriteWorkerContext, command: MarkdownPublication) {
  assertVaultBinding(context.root, context.binding);
  const sync = await admitSync(context, command);
  if (await datePolicyDigest(context.root) !== command.datePolicyDigest) {
    throw refused("headless_markdown_plan_changed", "The date policy changed after planning.", { sealRefusal: "date_policy" });
  }
  const create = command.expectedBefore === null;
  const located = await locate(context.root, command.relativePath, create);
  assertVaultBinding(context.root, context.binding);
  if (located.identity !== command.expectedIdentity) {
    throw refused("headless_markdown_plan_changed", "The sealed basis changed identity.", { sealRefusal: "basis" });
  }
  if (create) return { ...located, current: undefined, sync };
  const current = await inspect(located.target, command.relativePath);
  if (!current || current.nlink !== 1n || current.digest !== command.expectedBefore || current.identity !== command.expectedIdentity) {
    throw refused("headless_markdown_plan_changed", "The note changed since planning.", { sealRefusal: "basis" });
  }
  return { ...located, current, sync };
}

/** Bytes this worker wrote into its own stage: a prefix of the sealed bytes. */
function prefixOf(bytes: Uint8Array | undefined, sealed: Uint8Array) {
  return bytes !== undefined && bytes.byteLength <= sealed.byteLength
    && Buffer.from(sealed.buffer, sealed.byteOffset, bytes.byteLength).equals(bytes);
}

/** `raced`: a file renamed onto the removed name between the last check and
 * the unlink may have been removed in place of ours (Linux, seen by the folder
 * watch). Such a removal is never reported as committed. */
type Removal = "removed" | "absent" | "kept" | "raced";

/** Reason of a cleanup interrupted by an error (access, I/O, a reader that does
 * not share deletion), not by another writer. */
export const HEADLESS_TRANSIENT_FILESYSTEM_ERROR = "headless_transient_filesystem_error";
/** Reason of a removal that may have removed a file another process renamed
 * onto the removed name in the last step. */
export const REMOVAL_RACED_EXTERNAL_CHANGE = "removal_raced_external_change";

/** An error, not a change: the file is still ours, under its name or in
 * quarantine. Thrown so the publication stays unsettled; a later recovery
 * judges the same names again. */
function transientError(cause?: unknown) {
  if (cause instanceof McpError && cause.details?.reasonCode === HEADLESS_TRANSIENT_FILESYSTEM_ERROR) return cause;
  // Not an error of the names: the removal was refused before any step.
  if (cause instanceof McpError && cause.details?.reasonCode === REMOVAL_RACE_DETECTION_UNAVAILABLE) return cause;
  const code = (cause as NodeJS.ErrnoException | undefined)?.code;
  const error = new McpError(BaseErrorCode.SERVICE_UNAVAILABLE,
    "A filesystem error interrupted the cleanup. No other writer is involved; send recover again later.",
    { reasonCode: HEADLESS_TRANSIENT_FILESYSTEM_ERROR, retryable: true, ...(typeof code === "string" ? { errorCode: code } : {}) });
  if (cause !== undefined) error.cause = cause;
  return error;
}

/**
 * The one classification of an error met while moving a file into quarantine
 * or removing it, shared by every removal path. Only a change seen on the
 * names settles the file as not ours (`kept`): another file holds the
 * quarantine name (`EEXIST`), a name changed during the checked fallback move
 * (`ECHANGED`), or the file left its name (`ENOENT`) while something now holds
 * the quarantine name. `ENOENT` with nothing in quarantine is `absent`, and
 * `ERACED` is `raced`. Any other error (access refused, read-only folder or
 * filesystem, busy, no space, I/O, a writer waiting on the lease, a watch that
 * cannot be armed) is thrown as `headless_transient_filesystem_error`: the file
 * is still ours, the publication stays unsettled (`outcome_unknown`), and a
 * later recovery judges the same names again.
 */
async function classifyRemovalError(error: unknown, quarantine: string): Promise<Removal> {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ERACED") return "raced";
  if (code === "EEXIST" || code === "ECHANGED") return "kept";
  if (code === "ENOENT") return await lstat(quarantine).catch(() => undefined) ? "kept" : "absent";
  throw transientError(error);
}

/** The quarantine name of a stage: derived from it, so a recovery finds it. */
export function quarantineName(stage: string) {
  return stage.replace(/\.tmp$/u, ".quarantine");
}

/** A changed or blocked file is not ours: `inspect` reports it as an McpError.
 * Any other error (access, I/O) is thrown, so the caller retries later. */
function foreignOnly(error: unknown): undefined {
  if (error instanceof McpError) return undefined;
  throw error;
}

/** Test seam, inert unless NODE_ENV=test: right after the last check, queue a
 * rename of a foreign file onto the removed name. It lands after a synchronous
 * removal, and before it if an `await` ever slips between the two. */
function queueRenameOnto(file: string) {
  const spare = process.env.NODE_ENV === "test" ? process.env.OPTIMIKE_TEST_HEADLESS_RENAME_ONTO_REMOVED : undefined;
  if (spare) queueMicrotask(() => { try { renameSync(spare, file); } catch { /* Gone or refused. */ } });
}

/** Test seam, inert unless NODE_ENV=test: rename a foreign file onto the
 * removed name inside the last step, right after the last read of the name and
 * before the removal, as a racing process could. */
function renameInWindow(file: string) {
  const spare = process.env.NODE_ENV === "test" ? process.env.OPTIMIKE_TEST_HEADLESS_RENAME_IN_REMOVAL_WINDOW : undefined;
  if (spare) { try { renameSync(spare, file); } catch { /* Gone, or the name is held. */ } }
}

/** Test seam, inert unless NODE_ENV=test. With
 * `OPTIMIKE_TEST_HEADLESS_REMOVAL_FAULT=<step>:<code>:<marker file>`, the first
 * pass through `step` while the marker exists removes it and throws an error
 * with that code, once across processes. */
function faultAt(step: string) {
  const setting = process.env.NODE_ENV === "test" ? process.env.OPTIMIKE_TEST_HEADLESS_REMOVAL_FAULT : undefined;
  if (!setting) return;
  const [want, code, ...marker] = setting.split(":");
  if (want !== step) return;
  try { unlinkSync(marker.join(":")); } catch { return; }
  throw Object.assign(new Error(`Injected ${code} at ${step}.`), { code });
}

function busy() {
  return Object.assign(new Error("Another process holds the file open for writing."), { code: "EBUSY" });
}

/** No name is ever removed where a file renamed onto it in the last step would
 * go unseen (macOS, or no FFI runtime): a removed foreign file could then hide
 * behind a `removed` result. Every removal path refuses first, so a status or a
 * recovery leaves the publication open instead of settling it. */
function assertRemovalRaceDetection() {
  if (!removalRaceDetection().available) throw removalRaceDetectionUnavailable();
}

/**
 * Remove `file` only while it still designates `identity` and, when given,
 * passes `check`. Never a file that another process renamed onto the name, nor
 * one held open for writing. `kept` means the file is not ours (changed or
 * replaced); a writer that holds the file, and any error (access, I/O), are
 * thrown instead, so the publication stays unsettled and a later recovery
 * tries again.
 * - Windows: a handle that admits readers only holds the name, so no other
 *   process can replace, rename or delete it, nor open it for writing, until
 *   the file is deleted through that handle. A writer that already holds the
 *   file open makes the hold fail.
 * - Linux: a read lease fails while any writer holds the file open. A process
 *   that opens it for writing during the lease breaks it and waits; the last
 *   step sees the broken lease and keeps the file. The kernel grants the lease
 *   only to the file owner or to a process with `CAP_LEASE`. No call removes a
 *   name only if it still designates a given file, so the last identity check
 *   and the unlink run back to back, synchronously, under an inotify watch of
 *   the folder armed before the check: a rename onto the name between those
 *   two calls cannot be prevented, but the watch sees it, and the removal is
 *   then `raced`, never `removed`.
 * - Without the native runtime, or where leases are refused: the same
 *   synchronous check and unlink, without writer detection (and, without the
 *   native runtime or off Linux, without race detection).
 */
async function removeIfSame(file: string, identity: string, check?: () => Promise<boolean>): Promise<Removal> {
  assertRemovalRaceDetection();
  const pin = nativeRemovalPin();
  if (pin) {
    let held;
    try { held = pin(file); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "absent";
      throw error;
    }
    try {
      if (filesystemIdentity(await lstat(file, { bigint: true })) !== identity) return "kept";
      if (check && !await check()) return "kept";
      await pauseAt("remove_before_unlink");
      faultAt("last");
      queueRenameOnto(file);
      renameInWindow(file);
      held.remove();
      return "removed";
    } finally { held.close(); }
  }
  let fd: number;
  try { fd = openSync(file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0)); } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return "absent";
    // A symbolic link or a special file under our name is not ours.
    if (code === "ELOOP" || code === "ENXIO") return "kept";
    throw error;
  }
  let lease, watched;
  try {
    lease = nativeWriterLease()?.(fd);
    if (filesystemIdentity(fstatSync(fd, { bigint: true })) !== identity) return "kept";
    if (check && !await check()) return "kept";
    await pauseAt("remove_before_unlink");
    // Armed before the last check: any change to the name from here is queued.
    watched = nativeRemovalWatch()?.(path.dirname(file));
    // Back to back, no await in between: the window left on this path.
    let entry;
    try { faultAt("last"); entry = lstatSync(file, { bigint: true }); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "absent";
      throw error;
    }
    // At the very start of the window, so a watch armed any later misses it.
    renameInWindow(file);
    queueRenameOnto(file);
    if (filesystemIdentity(entry) !== identity) return "kept";
    if (lease?.writerWaiting()) throw busy();
    unlinkSync(file);
    // A rename onto the name in the window: the unlink may have removed that file.
    if (watched && !watched.removedOnly(path.basename(file))) return "raced";
    return "removed";
  } finally {
    watched?.close();
    lease?.release();
    closeSync(fd);
  }
}

/**
 * Move a file without ever overwriting, in one native rename that refuses an
 * existing target. Without that call (no FFI runtime, or a filesystem that
 * lacks it), link the new name, then remove the old name only if it still
 * designates the linked file (see `removeIfSame`); otherwise undo the link,
 * only while the new name still designates that file, and refuse.
 */
async function moveNoReplace(from: string, to: string) {
  const native = process.env.NODE_ENV === "test" && process.env.OPTIMIKE_TEST_HEADLESS_NO_NATIVE_RENAME === "1"
    ? undefined : nativeRenameNoReplace();
  if (native) {
    try { native(from, to); return; } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EMOVEFAILED") {
        // Windows reports failure only: classify it from the two names.
        if (await lstat(to).catch(() => undefined)) throw Object.assign(new Error("The target name exists."), { code: "EEXIST" });
        if (!await lstat(from).catch(() => undefined)) throw Object.assign(new Error("The source name is gone."), { code: "ENOENT" });
        throw Object.assign(new Error("The rename was refused."), { code: "EPERM" });
      }
      if (code !== "ENOTSUP") throw error;
    }
  }
  // The fallback removes a name: refuse before linking, so no extra link is left.
  assertRemovalRaceDetection();
  const moving = filesystemIdentity(await lstat(from, { bigint: true }));
  await link(from, to);
  await pauseAt("move_after_link");
  const changed = () => Object.assign(new Error("A name changed during the move."), { code: "ECHANGED" });
  const linked = await lstat(to, { bigint: true }).catch(() => undefined);
  // Another file took the new name after the link: it is not ours to remove.
  if (!linked || filesystemIdentity(linked) !== moving) throw changed();
  const source = await lstat(from, { bigint: true }).catch(() => undefined);
  let removal: Removal | Error = "kept";
  if (source && filesystemIdentity(source) === moving) removal = await removeIfSame(from, moving).catch((error: Error) => error);
  const raced = () => Object.assign(new Error("A file renamed onto a removed name may have been removed."), { code: "ERACED" });
  // Our file is safe under the new name; another file may have been removed in place of the old one.
  if (removal === "raced") throw raced();
  if (removal !== "removed") {
    // Another file took the old name, the file is held, or an error: undo our own link only.
    // The undo is a removal like any other: a race there may have removed a
    // foreign file renamed onto the new name, and an error there leaves our
    // link in place. Neither may be dropped.
    const undo = await removeIfSame(to, moving).catch((error: Error) => error);
    if (undo === "raced") throw raced();
    if (undo instanceof Error) throw undo;
    throw removal instanceof Error ? removal : changed();
  }
}

/**
 * Remove a file found under the stage name only after moving it to the stage's
 * quarantine name and checking it again there: the first check and the removal
 * are otherwise separate, and a writer could change or replace the file in
 * between. The move never overwrites an existing quarantine file, and the
 * removal goes through `removeIfSame`. A file that no longer matches is never
 * removed: it goes back to its name when that name is free, or stays under the
 * quarantine name, where a recovery judges it again. A file that cannot be
 * moved because another file holds the quarantine name is kept. Every error
 * goes through `classifyRemovalError`: a file held by a writer, or any error
 * that is not a change seen on the names, is thrown as a transient error with
 * the file left under its name or in quarantine, where a later recovery judges
 * it. A removal that may have hit a file renamed onto the quarantine name is
 * `raced`.
 */
async function removeVerified(stage: string, relative: string, checked: string, expected: (observed: Observed) => boolean,
  point: string): Promise<Removal> {
  await pauseAt(point);
  assertRemovalRaceDetection();
  const quarantine = quarantineName(stage);
  try { await moveNoReplace(stage, quarantine); } catch (error) { return classifyRemovalError(error, quarantine); }
  await pauseAt(point + "_quarantined");
  const removal = await removeIfSame(quarantine, checked, async () => {
    const observed = await inspect(quarantine, relative).catch(foreignOnly);
    return Boolean(observed && observed.identity === checked && expected(observed));
  }).catch((error: unknown) => classifyRemovalError(error, quarantine));
  if (removal === "removed" || removal === "raced") return removal;
  return moveBack(quarantine, stage);
}

/**
 * Put a file that is not ours back under its name, never overwriting: if the
 * name is taken, it stays in quarantine. The checked fallback move removes a
 * name too, so a race there is `raced`, and an error is thrown as transient
 * (the file stays in quarantine, where a later recovery judges it again).
 */
async function moveBack(quarantine: string, stage: string): Promise<"kept" | "raced"> {
  try { await moveNoReplace(quarantine, stage); return "kept"; } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    // The stage name is taken, or a name changed: the file stays where it is.
    if (code === "ERACED" || code === "EEXIST" || code === "ECHANGED" || code === "ENOENT") return code === "ERACED" ? "raced" : "kept";
    throw transientError(error);
  }
}

function changedStage() {
  return refused("headless_publication_stage_changed", "The stage file changed identity while it was written.");
}

function settle(journal: HeadlessOperationJournal, row: HeadlessRow,
  phase: "committed" | "abandoned" | "conflict", publication: Settled, reason?: string): FilesystemWriteResult {
  journal.transaction(tx => {
    tx.finishWrite(row, phase, reason);
    tx.setPublicationState(row.id, publication, reason);
  }, true);
  return { operationId: row.id, phase, ...(reason ? { reason } : {}), publication };
}

function failBeforeAdmission(journal: HeadlessOperationJournal, row: HeadlessRow, error: unknown): never {
  // A Sync run seen before any intent leaves the row planned: the same apply can run again.
  if (error instanceof McpError && error.details?.reasonCode === "upstream_sync_write_blocked"
    && error.details.syncWriteRefusal === "running") {
    error.details = { ...error.details, reasonCode: SYNC_RUNNING_RETRY, retryable: true, mutationMayHaveApplied: false };
    throw error;
  }
  const reason = error instanceof McpError && typeof error.details?.reasonCode === "string"
    && /^[a-z][a-z0-9_]{0,95}$/u.test(error.details.reasonCode) ? error.details.reasonCode : "publication_refused";
  try { journal.transaction(tx => tx.settle(row, "rejected", reason)); } catch { /* The row stays planned and unpublished. */ }
  throw error;
}

/** One sealed Markdown publication under the vault lock. Every check runs before
 * the ranked intent, and the intent is durable before the note can change. */
export async function publishMarkdown(
  context: FilesystemWriteWorkerContext, journal: HeadlessOperationJournal, row: HeadlessRow,
  command: Publish, control: Control,
): Promise<FilesystemWriteResult> {
  const create = command.expectedBefore === null;
  const after = digest(command.bytes);
  if (row.payload.planDigest !== publicationPlanDigest(command.relativePath, command.expectedBefore, after)
    || !(command.bytes instanceof Uint8Array) || command.bytes.byteLength > MAX_RECOVERY_NOTE_BYTES) {
    throw refused("headless_markdown_plan_changed", "The publication does not match its journaled plan.");
  }
  const exchange = create ? undefined : nativeFilesystemExchange();
  let admitted: Awaited<ReturnType<typeof admit>>;
  await pauseAt("before_admission");
  try {
    if (!create && !exchange) throw atomicExchangeUnavailable();
    // Every publication removes names. Without a way to see a file renamed onto
    // a removed name, a foreign file could be lost under a committed outcome.
    if (!removalRaceDetection().available) throw removalRaceDetectionUnavailable();
    admitted = await admit(context, command);
    if (control.cancelled()) throw overdue();
  } catch (error) { failBeforeAdmission(journal, row, error); }
  await pauseAt("before_intent");

  const stageName = ".optimike-" + randomUUID() + ".tmp";
  const stage = path.join(admitted.directory, stageName);
  const image: BeforeWrite = { id: row.id, relativePath: command.relativePath, stageName,
    before: admitted.current?.bytes ?? new Uint8Array(), after: command.bytes, mode: admitted.current?.mode ?? 0o600 };
  let applying: HeadlessRow;
  try {
    if (!create && !admitted.current?.bytes) {
      throw refused("headless_before_image_capacity", "The original note exceeds the 2 MiB recovery limit.");
    }
    applying = journal.prepareWrite(row, image, { path: command.relativePath, kind: create ? "create" : "replace",
      beforeSha256: command.expectedBefore, afterSha256: after, baseIdentity: create ? null : command.expectedIdentity });
  } catch (error) {
    // Fail closed: a publication whose intent is not durable never happens.
    const intentError = error instanceof McpError && error.details?.reasonCode === "headless_before_image_capacity" ? error
      : refused(PUBLICATION_INTENT_UNAVAILABLE, "The publication intent could not be recorded durably. The note was not changed.",
        {}, BaseErrorCode.SERVICE_UNAVAILABLE);
    intentError.cause = error;
    failBeforeAdmission(journal, row, intentError);
  }
  control.prepared();
  await pauseAt("after_intent");

  // Until the exchange or link succeeds in this run, nothing was published.
  let stagedIdentity: string | undefined;
  let parentMoved = false;
  try {
    // A folder replaced since admission would take the stage outside the vault.
    assertParentChain(context.root, admitted.directory, admitted.directoryIdentity);
    const file = await open(stage, "wx", image.mode);
    try {
      await pauseAt("stage_opened");
      // The stage identity is durable before its first byte, so a recovery can
      // recognize this file, even partial, and attribute only it to the MCP.
      const created = await file.stat({ bigint: true });
      // The file opened is the one under the admitted folder, before any byte.
      assertParentChain(context.root, admitted.directory, admitted.directoryIdentity);
      if (filesystemIdentity(lstatSync(stage, { bigint: true })) !== filesystemIdentity(created)) throw parentChanged();
      if (!birthIdentityAvailable(created)) {
        throw refused(STAGE_IDENTITY_UNAVAILABLE, "This filesystem reports no file birth time, so the stage file cannot be identified safely.");
      }
      const identity = filesystemIdentity(created);
      stagedIdentity = identity;
      journal.transaction(tx => tx.recordPublicationStage(row.id, identity));
      await pauseAt("stage_created");
      await file.writeFile(command.bytes);
      await pauseAt("stage_written");
      await file.chmod(image.mode);
      await file.sync();
      if (filesystemIdentity(await file.stat({ bigint: true })) !== stagedIdentity) throw changedStage();
    } finally { await file.close(); }
    await syncDirectory(admitted.directory);
    await pauseAt("after_stage");
    // The last admission before the effect: root, Sync receipt, date policy,
    // identity and CAS again. The admitted receipt is recorded durably.
    const last = await admit(context, command);
    if (last.directoryIdentity !== admitted.directoryIdentity) throw parentChanged();
    if (control.cancelled()) throw overdue();
    journal.transaction(tx => tx.recordPublicationSync(row.id, last.sync.fingerprint, last.sync.renewed));
    await pauseAt("before_exchange");
    // Sync publishes `running` without the vault lock: read it once more right
    // before the system call. The remaining window is that call alone.
    if ((await admitSync(context, command)).fingerprint !== last.sync.fingerprint) {
      throw refused("upstream_sync_write_blocked", "The Sync receipt changed just before publishing.",
        { syncWriteRefusal: "receipt_changed" }, BaseErrorCode.SERVICE_UNAVAILABLE);
    }
    trace("effect");
    // Back to back, no await in between: the folders, our stage under its name, the effect.
    assertParentChain(context.root, admitted.directory, admitted.directoryIdentity);
    if (filesystemIdentity(lstatSync(stage, { bigint: true })) !== stagedIdentity) throw changedStage();
    if (exchange) exchange(admitted.target, stage);
    else linkSync(stage, admitted.target);
  } catch (error) {
    // Nothing was published: remove our stage only if it is still ours.
    const code = (error as NodeJS.ErrnoException)?.code;
    const cause = code === "EEXIST" ? "headless_create_target_exists"
      : error instanceof McpError && typeof error.details?.reasonCode === "string" ? error.details.reasonCode as string
      : "publication_not_started";
    const reason = /^[a-z][a-z0-9_]{0,95}$/u.test(cause) ? cause : "publication_not_started";
    const phase = (error instanceof McpError && error.details?.reasonCode === ATOMIC_EXCHANGE_UNAVAILABLE)
      || reason === "upstream_sync_write_blocked" ? "abandoned" : "conflict";
    let cleared: Removal = "absent";
    try {
      // A replaced folder: its names may lead outside the vault. Touch nothing there.
      parentMoved = !parentChainHolds(context.root, admitted.directory, admitted.directoryIdentity);
      // A file that is not an ordinary one under our name is not ours; any other error is thrown.
      const staged = parentMoved ? undefined : await inspect(stage, command.relativePath).catch(foreignOnly);
      if (staged) {
        cleared = await removeVerified(stage, command.relativePath, staged.identity, observed => observed.nlink === 1n && (stagedIdentity === undefined
          ? observed.bytes?.byteLength === 0 : observed.identity === stagedIdentity && prefixOf(observed.bytes, command.bytes)),
        "publish_before_clear");
      }
    } catch (cleanup) {
      // An error, not a change: our stage is still under its name or in
      // quarantine. Record that this worker stopped before its effect, with the
      // reason, and leave the publication open: status removes the stage and
      // settles it as not published.
      journal.transaction(tx => tx.setPublicationState(applying.id, "not_published", reason));
      throw transientError(cleanup);
    }
    if (cleared === "raced") {
      // The note was not published, but the removal of our stage may have
      // removed a foreign file renamed onto its quarantine name.
      return settle(journal, applying, "conflict", "not_published", REMOVAL_RACED_EXTERNAL_CHANGE);
    }
    if (parentMoved) {
      // Nothing was published; any stage left behind stays where the folder went.
      settle(journal, applying, "conflict", "not_published", PARENT_DIRECTORY_CHANGED);
      throw parentChanged();
    }
    const result = settle(journal, applying, phase, "not_published", reason);
    if (error instanceof McpError) {
      error.details = { ...error.details, mutationMayHaveApplied: false };
      throw error;
    }
    if (code === "EEXIST") throw refused("headless_create_target_exists", "The create target already exists.");
    return result;
  }
  await pauseAt("after_exchange");

  // From here the note may hold the publication. No path below may conclude
  // "never published"; a failure keeps the intent unconfirmed.
  const ownStage = stagedIdentity!;
  // A folder replaced inside the last step: the effect may have landed outside
  // the vault. Remove nothing through it, and claim nothing.
  if (!parentChainHolds(context.root, admitted.directory, admitted.directoryIdentity)) {
    return settle(journal, applying, "conflict", "unconfirmed", PARENT_DIRECTORY_CHANGED);
  }
  let removal: Removal = "absent";
  if (exchange) {
    const displaced = await inspect(stage, command.relativePath);
    if (!displaced || displaced.digest !== command.expectedBefore) {
      return rollbackExchange(context, journal, applying, command, admitted.target, stage, ownStage, exchange);
    }
    // The displaced original keeps the base identity and the CAS-verified bytes.
    removal = await removeVerified(stage, command.relativePath, displaced.identity, observed => observed.nlink === 1n
      && observed.identity === command.expectedIdentity && observed.digest === command.expectedBefore, "publish_before_clear");
  } else {
    // The stage is the second link of the created note: remove only that name.
    // A changed or blocked entry is not ours; an access or I/O error leaves the publication open.
    const second = await inspect(stage, command.relativePath).catch(foreignOnly).catch(error => { throw transientError(error); });
    if (second?.identity === ownStage) {
      // Still a link of the note, or our own file alone once the note name was replaced.
      removal = await removeVerified(stage, command.relativePath, ownStage,
        observed => observed.nlink === 2n || (observed.nlink === 1n && prefixOf(observed.bytes, command.bytes)), "publish_before_clear");
    }
  }
  if (removal === "raced") return settle(journal, applying, "conflict", "unconfirmed", REMOVAL_RACED_EXTERNAL_CHANGE);
  if (removal === "kept") return settle(journal, applying, "conflict", "unconfirmed", "displaced_external_change");
  await syncDirectory(admitted.directory);
  const published = await inspect(admitted.target, command.relativePath);
  assertVaultBinding(context.root, context.binding);
  if (!published || published.digest !== after || published.identity !== ownStage || published.nlink !== 1n
    || !parentChainHolds(context.root, admitted.directory, admitted.directoryIdentity)) {
    return settle(journal, applying, "conflict", "unconfirmed", PUBLICATION_UNCONFIRMED);
  }
  await pauseAt("after_check");
  const result = settle(journal, applying, "committed", "published");
  await pauseAt("after_receipt");
  return result;
}

/** A writer replaced the note between the last CAS and the exchange. Put its
 * bytes back when our staged note still holds the target, and keep anything
 * unexpected in the witness. Our bytes were visible, so stay unconfirmed. */
async function rollbackExchange(
  context: FilesystemWriteWorkerContext, journal: HeadlessOperationJournal, row: HeadlessRow, command: Publish,
  target: string, stage: string, stagedIdentity: string, exchange: (target: string, stage: string) => void,
) {
  const after = digest(command.bytes);
  let raced = false;
  // A file that is not an ordinary one is not ours; any other error is thrown
  // as transient, with the publication left open for status to judge.
  const current = await inspect(target, command.relativePath).catch(foreignOnly).catch(error => { throw transientError(error); });
  if (current?.identity === stagedIdentity && current.digest === after && current.nlink === 1n) {
    assertVaultBinding(context.root, context.binding);
    try { exchange(target, stage); } catch { /* Classify the observed names below. */ }
    const witness = await inspect(stage, command.relativePath).catch(foreignOnly).catch(error => { throw transientError(error); });
    if (witness?.identity === stagedIdentity && witness.digest === after) {
      // An error here leaves our staged file under its name or in quarantine:
      // thrown, so the publication stays open and status removes it.
      raced = await removeVerified(stage, command.relativePath, stagedIdentity, observed => observed.nlink === 1n && observed.digest === after,
        "publish_before_clear") === "raced";
    }
    await syncDirectory(path.dirname(target));
  }
  return settle(journal, row, "conflict", "unconfirmed", raced ? REMOVAL_RACED_EXTERNAL_CHANGE : "headless_exchange_rolled_back");
}

/** Settle an interrupted publication from the observed names only. A proof of
 * the published bytes confirms it. Anything else stays unconfirmed. */
export async function resolvePublication(
  context: FilesystemWriteWorkerContext, journal: HeadlessOperationJournal, row: HeadlessRow, control: Control,
): Promise<FilesystemWriteResult> {
  let image: BeforeWrite | undefined;
  try { image = journal.transaction(tx => tx.beforeWrite(row.id), true); }
  catch (error) { if (!journal.discardCorruptRecovery(row.id, error)) throw error; }
  const publication = journal.transaction(tx => tx.publication(row.id));
  if (!image || !publication || typeof image.stageName !== "string" || !STAGE.test(image.stageName)
    || !(image.after instanceof Uint8Array) || image.relativePath !== publication.path
    || digest(image.after) !== publication.afterSha256
    || row.payload.planDigest !== publicationPlanDigest(publication.path, publication.beforeSha256, publication.afterSha256)) {
    return settle(journal, row, "conflict", "unconfirmed", "recovery_image_unavailable");
  }
  const parts = image.relativePath.split("/");
  const parentRelative = parts.slice(0, -1).join("/");
  let directory: string;
  try {
    directory = parentRelative ? await resolveUniqueVaultDiskPath(context.root, parentRelative) : context.root;
  } catch (error) {
    if (error instanceof McpError && error.code === BaseErrorCode.NOT_FOUND) {
      return settle(journal, row, "conflict", "unconfirmed", "aborted_external_change");
    }
    throw error;
  }
  assertVaultBinding(context.root, context.binding);
  const directoryIdentity = filesystemIdentity(await lstat(directory, { bigint: true }));
  const target = path.join(directory, parts.at(-1)!);
  const stage = path.join(directory, image.stageName);
  control.prepared();
  const ownStage = usableIdentity(publication.stageIdentity) ? publication.stageIdentity : null;
  let current = await inspect(target, image.relativePath);
  const after = image.after;
  /** The rule a file under the stage or quarantine name must keep to be removed. */
  const ours = (found: Observed): ((observed: Observed) => boolean) | undefined => {
    if (ownStage !== null && found.identity === ownStage) {
      return publication.kind === "create" && current?.identity === ownStage
        // An interrupted creation left the stage as a second link of the note.
        ? observed => observed.nlink === 2n || (observed.nlink === 1n && prefixOf(observed.bytes, after))
        // Our stage, never left under the note's name: remove it, even partial.
        : observed => observed.nlink === 1n && prefixOf(observed.bytes, after);
    }
    if (found.nlink === 1n && publication.stageIdentity === null && found.bytes?.byteLength === 0) {
      // The worker writes no byte before recording the stage identity, so an
      // unrecorded stage of ours is empty.
      return observed => observed.nlink === 1n && observed.bytes?.byteLength === 0;
    }
    if (found.nlink === 1n && publication.kind === "replace" && usableIdentity(publication.baseIdentity)
      && found.identity === publication.baseIdentity && found.digest === publication.beforeSha256) {
      // The original note displaced by our exchange: base identity and CAS-verified bytes.
      return observed => observed.nlink === 1n && observed.digest === publication.beforeSha256;
    }
    return undefined;
  };
  const quarantine = quarantineName(stage);
  let parked: Observed | undefined;
  try { parked = await inspect(quarantine, image.relativePath); } catch (error) {
    // An access or I/O error is not an absence: the publication stays open.
    if (!(error instanceof McpError)) throw transientError(error);
    // A directory or special entry under the quarantine name is not ours: keep it, claim nothing.
    return settle(journal, row, "conflict", "unconfirmed", "displaced_external_change");
  }
  let witness = await inspect(stage, image.relativePath);
  if (parked || witness) {
    // Every step below may remove a name: without race detection it would not
    // see a foreign file lost in the last step, so nothing is removed and the
    // publication stays open until a runtime that detects it settles it.
    assertRemovalRaceDetection();
    assertParentChain(context.root, directory, directoryIdentity);
  }
  if (parked && witness && parked.identity === witness.identity) {
    // A move into quarantine stopped between its link and its unlink: the stage
    // name still holds the file, so the extra name loses nothing.
    const linked = await removeIfSame(quarantine, parked.identity).catch((error: unknown) => classifyRemovalError(error, quarantine));
    if (linked === "raced") return settle(journal, row, "conflict", "unconfirmed", REMOVAL_RACED_EXTERNAL_CHANGE);
    if (linked === "kept") {
      return settle(journal, row, "conflict", "unconfirmed", "displaced_external_change");
    }
    parked = undefined;
    witness = await inspect(stage, image.relativePath);
  }
  if (parked) {
    // A removal stopped while the file was in quarantine: judge it by the same
    // rules. A file that is not ours goes back to the stage name when it is free.
    const expected = ours(parked);
    await pauseAt("recovery_quarantine_check");
    const parkedIdentity = parked.identity;
    // An error leaves the file in quarantine and the publication unsettled.
    const removal = expected ? await removeIfSame(quarantine, parkedIdentity, async () => {
      const recheck = await inspect(quarantine, image.relativePath).catch(foreignOnly);
      return Boolean(recheck && recheck.identity === parkedIdentity && expected(recheck));
    }).catch((error: unknown) => classifyRemovalError(error, quarantine)) : "kept";
    if (removal === "raced") return settle(journal, row, "conflict", "unconfirmed", REMOVAL_RACED_EXTERNAL_CHANGE);
    if (removal === "kept") {
      if (!witness && await moveBack(quarantine, stage) === "raced") {
        return settle(journal, row, "conflict", "unconfirmed", REMOVAL_RACED_EXTERNAL_CHANGE);
      }
      return settle(journal, row, "conflict", "unconfirmed", "displaced_external_change");
    }
    await syncDirectory(directory);
    current = await inspect(target, image.relativePath);
  }
  if (witness) {
    const expected = ours(witness);
    // Anything else under the stage name came from another writer, and so does
    // a file that changed between the check and the removal: keep it.
    const removal = expected ? await removeVerified(stage, image.relativePath, witness.identity, expected, "recovery_before_clear") : "kept";
    if (removal === "raced") return settle(journal, row, "conflict", "unconfirmed", REMOVAL_RACED_EXTERNAL_CHANGE);
    if (removal === "kept") {
      return settle(journal, row, "conflict", "unconfirmed", "displaced_external_change");
    }
    await syncDirectory(directory);
    current = await inspect(target, image.relativePath);
  }
  if (publication.state === "not_published") {
    // The worker stopped before its exchange or link and recorded why, then
    // met an error while removing its stage. The stage is gone now.
    const reason = publication.reason ?? "publication_not_started";
    return settle(journal, row, reason === "upstream_sync_write_blocked" || reason === ATOMIC_EXCHANGE_UNAVAILABLE ? "abandoned" : "conflict",
      "not_published", reason);
  }
  if (current?.nlink === 1n && current.digest === publication.afterSha256) {
    // Matching bytes are attributed to the MCP only when the note is the file it staged.
    return ownStage !== null && current.identity === ownStage
      ? settle(journal, row, "committed", "published")
      : settle(journal, row, "conflict", "unconfirmed", MATCHING_BYTES_UNATTRIBUTED);
  }
  const untouched = publication.kind === "create" ? !current : current?.digest === publication.beforeSha256;
  return settle(journal, row, untouched ? "abandoned" : "conflict", "unconfirmed",
    untouched ? PUBLICATION_UNCONFIRMED : "aborted_external_change");
}

/** Status reconciliation of one publication, without any new write. */
export async function reconcilePublication(
  context: FilesystemWriteWorkerContext, journal: HeadlessOperationJournal, operationId: string,
  abandonUnstarted: boolean, control: Control,
): Promise<FilesystemWriteResult> {
  assertVaultBinding(context.root, context.binding);
  const { row, pending, publication } = journal.transaction(tx => ({
    row: tx.read(operationId), pending: tx.pending(), publication: tx.publication(operationId),
  }));
  if (!row) return { operationId, phase: "idle" };
  if (row.phase === "planned") {
    // No intent can exist before the reservation, so this plan never changed the note.
    if (!abandonUnstarted) return { operationId, phase: "idle" };
    journal.transaction(tx => tx.settle(row, "abandoned", "publication_not_started"));
    return { operationId, phase: "abandoned", reason: "publication_not_started", publication: "not_published" };
  }
  if (row.phase === "applying" && pending === row.id) return resolvePublication(context, journal, row, control);
  return { operationId, phase: row.phase === "applying" ? "idle" : row.phase as FilesystemWriteResult["phase"],
    ...(row.reason ? { reason: row.reason } : {}),
    ...(publication && publication.state !== "intent" ? { publication: publication.state } : {}) };
}
