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
  HEADLESS_TRANSIENT_FILESYSTEM_LIMIT, MAX_RECOVERY_NOTE_BYTES, type BeforeWrite, type HeadlessOperationJournal, type HeadlessPublicationIntent,
  type HeadlessPublicationState, type HeadlessRow,
} from "./headlessOperationJournal.js";
import {
  overdue, type FilesystemWriteCommand, type FilesystemWriteResult, type FilesystemWriteWorkerContext, type MarkdownPublication,
} from "./headlessWriteAuthority.js";

type Control = { cancelled: () => boolean; prepared: () => void };
type Publish = MarkdownPublication & { operationId: string };
type Recover = Extract<FilesystemWriteCommand, { kind: "recover-publication" }>;
type Settled = Exclude<HeadlessPublicationState, "intent">;
type Swap = (target: string, stage: string) => void;
type Journaled = (tx: Parameters<Parameters<HeadlessOperationJournal["transaction"]>[0]>[0]) => void;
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
const REASON = /^[a-z][a-z0-9_]{0,95}$/u;

export function publicationPlanDigest(relativePath: string, expectedBefore: string | null, after: string | null) {
  const kind = expectedBefore === null ? "create" : after === null ? "remove" : "replace";
  return operationDigest(["publish", kind, relativePath, expectedBefore, after]);
}

/** Test seam: pause at a named point until the marker disappears or the
 * process is killed. Inert unless NODE_ENV=test sets the variable. */
async function pauseAt(point: string) {
  const setting = process.env.NODE_ENV === "test" ? process.env.OPTIMIKE_TEST_HEADLESS_PUBLISH_PAUSE : undefined;
  if (!setting) return;
  const split = setting.indexOf(":");
  if (!setting.slice(0, split).split("|").includes(point)) return;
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
export function birthIdentityAvailable(stat: BigIntStats) {
  if (process.platform === "win32") return true;
  if (process.env.NODE_ENV === "test" && process.env.OPTIMIKE_TEST_HEADLESS_NO_BIRTHTIME === "1") return false;
  return stat.birthtimeNs !== 0n;
}

export function usableIdentity(identity: string | null) {
  return identity !== null && (process.platform === "win32" || !identity.endsWith(":0"));
}

/** The #311 rule for an entry under a stage name: it is ours only with its
 * recorded, usable identity, or, while no identity is recorded, when it is
 * empty (the worker writes no byte before recording it). */
function ownStageEntry(entry: Observed | undefined, recorded: string | null | undefined) {
  if (!entry || entry.nlink !== 1n) return false;
  return recorded ? usableIdentity(recorded) && entry.identity === recorded : entry.bytes?.byteLength === 0;
}

/** A file not removed: `displaced_external_change` with the entry kept (a
 * witness), or `removal_raced_external_change` when the removal may have hit a
 * file renamed onto the name in its last step. Never settled as removed. */
type Cleared = { removed: true } | { removed: false; reason: string; name?: string; observed?: Observed };

/** Tranche 14 deletions go through the shared removeVerified of #311 below. A
 * kept entry, under its own name when that name was free, otherwise under the
 * quarantine name, is observed again so the caller can record it as a witness;
 * the outcome is never verified. */
async function quarantineRemove(filename: string, relative: string, expected: (entry: Observed) => boolean,
  point = "recovery_before_clear", known?: string): Promise<Cleared> {
  let checked = known;
  if (checked === undefined) {
    // A changed or blocked entry is not ours; an access or I/O error is transient, never "removed".
    let found: Observed | undefined;
    try { found = await inspect(filename, relative); } catch (error) {
      if (!(error instanceof McpError)) throw transientError(error);
      return { removed: false, reason: "displaced_external_change" };
    }
    if (!found) return { removed: true };
    checked = found.identity;
  }
  // Every error is classified once, by classifyRemovalError inside removeVerified.
  const state = await removeVerified(filename, relative, checked, expected, point);
  await syncDirectory(path.dirname(filename));
  if (state === "removed" || state === "absent") return { removed: true };
  if (state === "raced") return { removed: false, reason: REMOVAL_RACED_EXTERNAL_CHANGE };
  const parked = await inspect(quarantineName(filename), relative).catch(() => undefined);
  return parked
    ? { removed: false, reason: "displaced_external_change", name: path.basename(quarantineName(filename)),
      observed: await witnessed(quarantineName(filename), parked) }
    : { removed: false, reason: "displaced_external_change", name: path.basename(filename),
      observed: await witnessed(filename, await inspect(filename, relative).catch(() => undefined)) };
}

/** A kept entry with its bytes digest, also when another writer linked it
 * elsewhere (inspect reads a single-link file only), for its witness record. */
async function witnessed(filename: string, observed: Observed | undefined): Promise<Observed | undefined> {
  if (!observed || observed.nlink === 1n) return observed;
  try { return { ...observed, digest: digest(await readFile(filename)) }; } catch { return observed; }
}

/** Witness record for an entry quarantineRemove kept. */
function kept(tracked: boolean, id: string, removal: Cleared): Journaled | undefined {
  return removal.removed || removal.name === undefined ? undefined
    : retain(tracked, id, removal.name, removal.observed, "displaced_external_change");
}

/** Our own stage: the recorded identity with a prefix of the sealed bytes,
 * or, while no identity is recorded, an empty file. Anything else stays. */
function ownStageBytes(entry: Observed, recorded: string | null | undefined, sealed: Uint8Array) {
  return ownStageEntry(entry, recorded) && (!recorded || prefixOf(entry.bytes, sealed));
}

async function clearOwnStage(stage: string, relative: string, recorded: string | null | undefined, sealed: Uint8Array):
  Promise<Cleared | undefined> {
  // A changed or blocked entry is not ours; any other error is thrown, never read as absent.
  const entry = await inspect(stage, relative).catch(foreignOnly);
  if (!entry || !ownStageBytes(entry, recorded, sealed)) return undefined;
  return quarantineRemove(stage, relative, observed => ownStageBytes(observed, recorded, sealed), "publish_before_clear", entry.identity);
}

function refused(reason: string, message: string, extra: Record<string, unknown> = {}, code = BaseErrorCode.CONFLICT) {
  return new McpError(code, message, { reasonCode: reason, mutationMayHaveApplied: false, retryable: false, ...extra });
}

function reasonOf(error: unknown, fallback: string) {
  return error instanceof McpError && typeof error.details?.reasonCode === "string" && REASON.test(error.details.reasonCode)
    ? error.details.reasonCode : fallback;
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
  phase: "committed" | "abandoned" | "conflict", publication: Settled, reason?: string, extra?: Journaled): FilesystemWriteResult {
  journal.transaction(tx => {
    tx.finishWrite(row, phase, reason);
    tx.setPublicationState(row.id, publication, reason);
    extra?.(tx);
  }, true);
  return { operationId: row.id, phase, ...(reason ? { reason } : {}), publication };
}

/** Keep an entry holding bytes this publication did not write as evidence. Only
 * a tracked publication (recovery opt-in) records it. */
function retain(tracked: boolean, id: string, name: string, observed: Observed | undefined, reason: string): Journaled | undefined {
  if (!tracked || !observed || !/^[0-9a-f]{64}$/u.test(observed.digest)) return undefined;
  return tx => tx.retainWitness(id, { name, sha256: observed.digest, identity: observed.identity, reason });
}

function failBeforeAdmission(journal: HeadlessOperationJournal, row: HeadlessRow, error: unknown): never {
  // A Sync run seen before any intent leaves the row planned: the same apply can run again.
  if (error instanceof McpError && error.details?.reasonCode === "upstream_sync_write_blocked"
    && error.details.syncWriteRefusal === "running") {
    error.details = { ...error.details, reasonCode: SYNC_RUNNING_RETRY, retryable: true, mutationMayHaveApplied: false };
    throw error;
  }
  try { journal.transaction(tx => tx.settle(row, "rejected", reasonOf(error, "publication_refused"))); }
  catch { /* The row stays planned and unpublished. */ }
  throw error;
}

function swapFor(command: MarkdownPublication): Swap | undefined {
  if (command.expectedBefore === null) return undefined;
  return command.bytes === null ? nativeRenameNoReplace() : nativeFilesystemExchange();
}

/** One sealed Markdown publication under the vault lock. Every check runs before
 * the ranked intent, and the intent is durable before the note can change. A
 * null byte image removes the note through an exclusive move. */
export async function publishMarkdown(
  context: FilesystemWriteWorkerContext, journal: HeadlessOperationJournal, row: HeadlessRow,
  command: Publish, control: Control,
): Promise<FilesystemWriteResult> {
  const create = command.expectedBefore === null;
  const remove = command.bytes === null;
  const after = command.bytes instanceof Uint8Array ? digest(command.bytes) : null;
  if ((create && remove) || (!remove && (!(command.bytes instanceof Uint8Array) || command.bytes.byteLength > MAX_RECOVERY_NOTE_BYTES))
    || row.payload.planDigest !== publicationPlanDigest(command.relativePath, command.expectedBefore, after)) {
    throw refused("headless_markdown_plan_changed", "The publication does not match its journaled plan.");
  }
  const swap = swapFor(command);
  let admitted: Awaited<ReturnType<typeof admit>>;
  await pauseAt("before_admission");
  try {
    if (!create && !swap) throw atomicExchangeUnavailable();
    // Every publication removes names. Without a way to see a file renamed onto
    // a removed name, a foreign file could be lost under a committed outcome.
    if (!removalRaceDetection().available) throw removalRaceDetectionUnavailable();
    admitted = await admit(context, command);
    if (control.cancelled()) throw overdue();
  } catch (error) { failBeforeAdmission(journal, row, error); }
  await pauseAt("before_intent");

  const image: BeforeWrite = { id: row.id, relativePath: command.relativePath, stageName: ".optimike-" + randomUUID() + ".tmp",
    before: admitted.current?.bytes ?? new Uint8Array(), after: command.bytes ?? new Uint8Array(), mode: admitted.current?.mode ?? 0o600 };
  let applying: HeadlessRow;
  try {
    if (!create && !admitted.current?.bytes) {
      throw refused("headless_before_image_capacity", "The original note exceeds the 2 MiB recovery limit.");
    }
    applying = journal.prepareWrite(row, image, { path: command.relativePath,
      kind: create ? "create" : remove ? "remove" : "replace", beforeSha256: command.expectedBefore, afterSha256: after,
      baseIdentity: create ? null : command.expectedIdentity }, command.recovery === true);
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
  return effect(context, journal, applying, command, admitted, image, swap, control);
}

/** Stage, last admission, dispatch and verification of an admitted publication. */
async function effect(
  context: FilesystemWriteWorkerContext, journal: HeadlessOperationJournal, applying: HeadlessRow,
  command: Publish, admitted: Awaited<ReturnType<typeof admit>>, image: BeforeWrite, swap: Swap | undefined, control: Control,
): Promise<FilesystemWriteResult> {
  const remove = command.bytes === null;
  const after = command.bytes === null ? null : digest(command.bytes);
  const tracked = command.recovery === true;
  const stage = path.join(admitted.directory, image.stageName);
  // Until the exchange, link or move succeeds in this run, nothing was published.
  let stagedIdentity: string | undefined;
  let parentMoved = false;
  try {
    if (command.bytes !== null) {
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
        stagedIdentity = filesystemIdentity(created);
        journal.transaction(tx => tx.recordPublicationStage(applying.id, stagedIdentity!));
        await pauseAt("stage_created");
        await file.writeFile(command.bytes);
        await pauseAt("stage_written");
        await file.chmod(image.mode);
        await file.sync();
        if (filesystemIdentity(await file.stat({ bigint: true })) !== stagedIdentity) throw changedStage();
      } finally { await file.close(); }
      await syncDirectory(admitted.directory);
    } else {
      // A removal moves the note itself under the stage name: its identity, the
      // base identity recorded with the intent, is the one attributed.
      stagedIdentity = command.expectedIdentity;
      journal.transaction(tx => tx.recordPublicationStage(applying.id, stagedIdentity!));
    }
    await pauseAt("after_stage");
    // The last admission before the effect: root, Sync receipt, date policy,
    // identity and CAS again. The admitted receipt is recorded durably.
    const last = await admit(context, command);
    if (last.directoryIdentity !== admitted.directoryIdentity) throw parentChanged();
    if (control.cancelled()) throw overdue();
    journal.transaction(tx => tx.recordPublicationSync(applying.id, last.sync.fingerprint, last.sync.renewed));
    await pauseAt("before_exchange");
    // Sync publishes `running` without the vault lock: read it once more right
    // before the system call. The remaining window is that call alone.
    if ((await admitSync(context, command)).fingerprint !== last.sync.fingerprint) {
      throw refused("upstream_sync_write_blocked", "The Sync receipt changed just before publishing.",
        { syncWriteRefusal: "receipt_changed" }, BaseErrorCode.SERVICE_UNAVAILABLE);
    }
    if (tracked) journal.transaction(tx => tx.markDispatched(applying.id));
    await pauseAt("after_dispatch");
    trace("effect");
    // Back to back, no await in between: the folders, our stage under its name
    // (a removal has none yet: what it moves is judged after the call), the effect.
    assertParentChain(context.root, admitted.directory, admitted.directoryIdentity);
    if (!remove && filesystemIdentity(lstatSync(stage, { bigint: true })) !== stagedIdentity) throw changedStage();
    if (swap) swap(admitted.target, stage);
    else linkSync(stage, admitted.target);
  } catch (error) {
    // An entry another writer left under the stage name is never removed.
    const code = (error as NodeJS.ErrnoException)?.code;
    const reason = code === "EEXIST" ? "headless_create_target_exists" : reasonOf(error, "publication_not_started");
    let cleared: Cleared | undefined;
    try {
      // A replaced folder: its names may lead outside the vault. Touch nothing there.
      parentMoved = !parentChainHolds(context.root, admitted.directory, admitted.directoryIdentity);
      cleared = remove || parentMoved ? undefined : await clearOwnStage(stage, command.relativePath, stagedIdentity, command.bytes!);
    } catch (cleanup) {
      // An error, not a change: our stage is still under its name or in
      // quarantine. Record that this worker stopped before its effect, with the
      // reason, and leave the publication open: status removes the stage and
      // settles it as not published.
      journal.transaction(tx => tx.setPublicationState(applying.id, "not_published", reason));
      throw transientError(cleanup);
    }
    if (cleared && !cleared.removed && cleared.reason === REMOVAL_RACED_EXTERNAL_CHANGE) {
      // The note was not published, but the removal of our stage may have
      // removed a foreign file renamed onto its quarantine name.
      return settle(journal, applying, "conflict", "not_published", REMOVAL_RACED_EXTERNAL_CHANGE);
    }
    if (parentMoved) {
      // Nothing was published; any stage left behind stays where the folder went.
      settle(journal, applying, "conflict", "not_published", PARENT_DIRECTORY_CHANGED);
      throw parentChanged();
    }
    const unavailable = error instanceof McpError && error.details?.reasonCode === ATOMIC_EXCHANGE_UNAVAILABLE;
    const result = settle(journal, applying, unavailable || reason === "upstream_sync_write_blocked" ? "abandoned" : "conflict",
      "not_published", reason);
    if (error instanceof McpError) {
      error.details = { ...error.details, mutationMayHaveApplied: false };
      throw error;
    }
    if (code === "EEXIST") throw refused("headless_create_target_exists", "The create target already exists.");
    return result;
  }
  // The call returned: the sealed file took the note's name in this run. Only
  // this mark, never the dispatch alone, lets a digest confirm the publication.
  if (tracked) {
    try { journal.transaction(tx => tx.markEffected(applying.id)); } catch { /* Unrecorded: a digest alone confirms nothing. */ }
  }
  await pauseAt("after_exchange");

  // From here the note may hold the publication. No path below may conclude
  // "never published"; a failure keeps the intent unconfirmed.
  // A folder replaced inside the last step: the effect may have landed outside
  // the vault. Remove nothing through it, and claim nothing.
  if (!parentChainHolds(context.root, admitted.directory, admitted.directoryIdentity)) {
    return settle(journal, applying, "conflict", "unconfirmed", PARENT_DIRECTORY_CHANGED);
  }
  if (remove) return verifyRemoval(context, journal, applying, command, admitted.target, stage, swap!);
  if (swap) {
    // The displaced entry is the base note only with its identity and bytes.
    const displaced = await inspect(stage, command.relativePath);
    if (!displaced || displaced.digest !== command.expectedBefore || displaced.identity !== command.expectedIdentity) {
      return rollbackExchange(context, journal, applying, command, admitted.target, stage, stagedIdentity!, swap);
    }
    const removal = await quarantineRemove(stage, command.relativePath, entry => entry.nlink === 1n
      && entry.identity === command.expectedIdentity && entry.digest === command.expectedBefore, "publish_before_clear");
    if (!removal.removed) {
      // Another writer changed the displaced note meanwhile: keep its bytes, claim nothing.
      return settle(journal, applying, "conflict", "unconfirmed", removal.reason, kept(command.recovery === true, applying.id, removal));
    }
  } else {
    // The stage is the second link of the created note: remove only that name.
    // A changed or blocked entry is not ours; an access or I/O error leaves the publication open.
    const second = await inspect(stage, command.relativePath).catch(foreignOnly).catch(error => { throw transientError(error); });
    if (second?.identity === stagedIdentity!) {
      // Still a link of the note, or our own file alone once the note name was replaced.
      const removal = await quarantineRemove(stage, command.relativePath,
        entry => entry.nlink === 2n || (entry.nlink === 1n && prefixOf(entry.bytes, command.bytes!)), "publish_before_clear");
      if (!removal.removed) {
        return settle(journal, applying, "conflict", "unconfirmed", removal.reason, kept(command.recovery === true, applying.id, removal));
      }
    }
  }
  await syncDirectory(admitted.directory);
  const published = await inspect(admitted.target, command.relativePath);
  assertVaultBinding(context.root, context.binding);
  if (!published || published.digest !== after || published.identity !== stagedIdentity || published.nlink !== 1n
    || !parentChainHolds(context.root, admitted.directory, admitted.directoryIdentity)) {
    return settle(journal, applying, "conflict", "unconfirmed", PUBLICATION_UNCONFIRMED);
  }
  await pauseAt("after_check");
  const result = settle(journal, applying, "committed", "published");
  await pauseAt("after_receipt");
  return result;
}

/** The exclusive move took whatever entry held the name. Keep it only if it is
 * the sealed note; otherwise move it back, or retain it as evidence. */
async function verifyRemoval(
  context: FilesystemWriteWorkerContext, journal: HeadlessOperationJournal, row: HeadlessRow, command: Publish,
  target: string, stage: string, move: Swap,
) {
  // A changed or blocked entry is not ours; an access or I/O error is not an
  // absence: thrown, the publication stays open with the note under the stage name.
  const moved = await inspect(stage, command.relativePath).catch(foreignOnly).catch(error => { throw transientError(error); });
  const tracked = command.recovery === true;
  if (!moved || moved.identity !== command.expectedIdentity || moved.digest !== command.expectedBefore || moved.nlink !== 1n) {
    assertVaultBinding(context.root, context.binding);
    if (tracked) journal.transaction(tx => tx.clearEffected(row.id));
    try { if (moved) move(stage, target); } catch { /* Classify the observed names below. */ }
    await syncDirectory(path.dirname(target));
    const left = await inspect(stage, command.relativePath).catch(() => undefined);
    return settle(journal, row, "conflict", "unconfirmed", "headless_exchange_rolled_back",
      retain(tracked, row.id, path.basename(stage), left, "displaced_external_change"));
  }
  assertVaultBinding(context.root, context.binding);
  if (await inspect(target, command.relativePath).catch(() => moved)) {
    return settle(journal, row, "conflict", "unconfirmed", PUBLICATION_UNCONFIRMED);
  }
  // Durable before the moved note goes: a recovery then attributes the absence.
  journal.transaction(tx => tx.recordRemovalVerified(row.id));
  const removal = await quarantineRemove(stage, command.relativePath, entry => entry.nlink === 1n
    && entry.identity === command.expectedIdentity && entry.digest === command.expectedBefore, "publish_before_clear");
  if (!removal.removed) {
    return settle(journal, row, "conflict", "unconfirmed", removal.reason, kept(tracked, row.id, removal));
  }
  await pauseAt("after_check");
  return settle(journal, row, "committed", "published");
}

/** A writer replaced the note between the last CAS and the exchange. Put its
 * bytes back when our staged note still holds the target, and keep anything
 * unexpected in the witness. Our bytes were visible, so stay unconfirmed. */
async function rollbackExchange(
  context: FilesystemWriteWorkerContext, journal: HeadlessOperationJournal, row: HeadlessRow, command: Publish,
  target: string, stage: string, stagedIdentity: string, exchange: Swap,
) {
  const after = digest(command.bytes!);
  // A file that is not an ordinary one is not ours; any other error is thrown
  // as transient, with the publication left open for status to judge.
  const current = await inspect(target, command.relativePath).catch(foreignOnly).catch(error => { throw transientError(error); });
  if (current?.identity === stagedIdentity && current.digest === after && current.nlink === 1n) {
    assertVaultBinding(context.root, context.binding);
    // Durable before the undo: the note is about to lose the sealed file.
    if (command.recovery === true) journal.transaction(tx => tx.clearEffected(row.id));
    try { exchange(target, stage); } catch { /* Classify the observed names below. */ }
  }
  const witness = await inspect(stage, command.relativePath).catch(foreignOnly).catch(error => { throw transientError(error); });
  const tracked = command.recovery === true;
  if (witness?.identity === stagedIdentity && witness.digest === after) {
    const removal = await quarantineRemove(stage, command.relativePath, entry => entry.nlink === 1n && entry.digest === after, "publish_before_clear");
    return settle(journal, row, "conflict", "unconfirmed",
      !removal.removed && removal.reason === REMOVAL_RACED_EXTERNAL_CHANGE ? REMOVAL_RACED_EXTERNAL_CHANGE : "headless_exchange_rolled_back",
      kept(tracked, row.id, removal));
  }
  await syncDirectory(path.dirname(target));
  return settle(journal, row, "conflict", "unconfirmed", "headless_exchange_rolled_back",
    retain(tracked, row.id, path.basename(stage), witness, "displaced_external_change"));
}

type Located = {
  image: BeforeWrite; publication: HeadlessPublicationIntent; directory: string; directoryIdentity: string; target: string; stage: string;
};

/** The journaled image and intent of a reserved publication, and its names. */
async function journaled(context: FilesystemWriteWorkerContext, journal: HeadlessOperationJournal, row: HeadlessRow):
  Promise<Located | "unavailable" | "parent_missing"> {
  let image: BeforeWrite | undefined;
  try { image = journal.transaction(tx => tx.beforeWrite(row.id), true); }
  catch (error) { if (!journal.discardCorruptRecovery(row.id, error)) throw error; }
  const publication = journal.transaction(tx => tx.publication(row.id));
  const removal = publication?.kind === "remove";
  if (!image || !publication || typeof image.stageName !== "string" || !STAGE.test(image.stageName)
    || !(image.after instanceof Uint8Array) || image.relativePath !== publication.path
    || (removal ? image.after.byteLength !== 0 : digest(image.after) !== publication.afterSha256)
    || row.payload.planDigest !== publicationPlanDigest(publication.path, publication.beforeSha256, publication.afterSha256)) {
    return "unavailable";
  }
  const parts = image.relativePath.split("/");
  const parentRelative = parts.slice(0, -1).join("/");
  let directory: string;
  try {
    directory = parentRelative ? await resolveUniqueVaultDiskPath(context.root, parentRelative) : context.root;
  } catch (error) {
    if (error instanceof McpError && error.code === BaseErrorCode.NOT_FOUND) return "parent_missing";
    throw error;
  }
  assertVaultBinding(context.root, context.binding);
  const directoryIdentity = filesystemIdentity(await lstat(directory, { bigint: true }));
  return { image, publication, directory, directoryIdentity, target: path.join(directory, parts.at(-1)!),
    stage: path.join(directory, image.stageName) };
}

/** Settle an interrupted publication from the observed names only. A proof of
 * the published bytes confirms it. A tracked intent whose dispatch was never
 * recorded proves that no exchange, link or move happened: with the note
 * untouched it is not published. Anything else stays unconfirmed. */
export async function resolvePublication(
  context: FilesystemWriteWorkerContext, journal: HeadlessOperationJournal, row: HeadlessRow, control: Control,
  unsentReason = "publication_not_started",
): Promise<FilesystemWriteResult> {
  const located = await journaled(context, journal, row);
  if (located === "unavailable") return settle(journal, row, "conflict", "unconfirmed", "recovery_image_unavailable");
  if (located === "parent_missing") return settle(journal, row, "conflict", "unconfirmed", "aborted_external_change");
  const { image, publication, directory, directoryIdentity, target, stage } = located;
  const tracked = journal.transaction(tx => tx.dispatchState(row.id));
  control.prepared();
  const ownStage = usableIdentity(publication.stageIdentity) ? publication.stageIdentity : null;
  let current = await inspect(target, image.relativePath);
  const after = image.after;
  /** The rule a file under the stage or quarantine name must keep to be removed. */
  const ours = (found: Observed): ((observed: Observed) => boolean) | undefined => {
    if (publication.kind === "remove") {
      // The note this worker moved aside: its identity and the CAS-verified bytes.
      return ownStage !== null && found.identity === ownStage && found.nlink === 1n && found.digest === publication.beforeSha256
        ? observed => observed.nlink === 1n && observed.identity === ownStage && observed.digest === publication.beforeSha256
        : undefined;
    }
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
  /** Record every file kept: the one under the quarantine name and the one under the stage name. */
  const keptNames = async (): Promise<Journaled> => {
    const left = await witnessed(quarantine, await inspect(quarantine, image.relativePath).catch(() => undefined));
    const back = await witnessed(stage, await inspect(stage, image.relativePath).catch(() => undefined));
    const records = [retain(tracked !== undefined, row.id, path.basename(quarantine), left, "displaced_external_change"),
      retain(tracked !== undefined, row.id, image.stageName, back, "displaced_external_change")];
    return tx => records.forEach(record => record?.(tx));
  };
  if (parked || witness) {
    // Every step below may remove a name: without race detection it would not
    // see a foreign file lost in the last step, so nothing is removed and the
    // publication stays open until a runtime that detects it settles it.
    assertRemovalRaceDetection();
    assertParentChain(context.root, directory, directoryIdentity);
  }
  if (parked && witness && parked.identity === witness.identity) {
    // A move into quarantine stopped between its link and its unlink: the stage
    // name still holds the file, so the extra name loses nothing. The quarantine
    // name goes only through removeIfSame, while the stage name still holds that
    // same file; anything else is kept and recorded.
    await pauseAt("recovery_quarantine_link_check");
    const linked = parked.identity;
    const removal = await removeIfSame(quarantine, linked,
      async () => (await inspect(stage, image.relativePath).catch(() => undefined))?.identity === linked)
      .catch((error: unknown) => classifyRemovalError(error, quarantine));
    if (removal === "raced") return settle(journal, row, "conflict", "unconfirmed", REMOVAL_RACED_EXTERNAL_CHANGE, await keptNames());
    if (removal === "kept") {
      return settle(journal, row, "conflict", "unconfirmed", "displaced_external_change", await keptNames());
    }
    parked = undefined;
    witness = await inspect(stage, image.relativePath);
  }
  // Set when the moved note of a removal was found ours in quarantine and removed.
  let parkedOurs = false;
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
    if (removal === "raced") return settle(journal, row, "conflict", "unconfirmed", REMOVAL_RACED_EXTERNAL_CHANGE, await keptNames());
    if (removal === "kept") {
      if (!witness && await moveBack(quarantine, stage) === "raced") {
        return settle(journal, row, "conflict", "unconfirmed", REMOVAL_RACED_EXTERNAL_CHANGE, await keptNames());
      }
      await syncDirectory(directory);
      return settle(journal, row, "conflict", "unconfirmed", "displaced_external_change", await keptNames());
    }
    parkedOurs = removal === "removed";
    await syncDirectory(directory);
    current = await inspect(target, image.relativePath);
  }
  const keep = retain(tracked !== undefined, row.id, image.stageName, await witnessed(stage, witness), "displaced_external_change");
  const untouchedSettle = (untouched: boolean) => {
    // No dispatch was recorded: whatever the note holds now, this run never changed it.
    if (tracked === "unsent") {
      return settle(journal, row, untouched ? "abandoned" : "conflict", "not_published",
        untouched || unsentReason !== "publication_not_started" ? unsentReason : "aborted_external_change");
    }
    return settle(journal, row, untouched ? "abandoned" : "conflict", "unconfirmed",
      untouched ? PUBLICATION_UNCONFIRMED : "aborted_external_change");
  };
  if (publication.kind === "remove") {
    // Absence is the published state. The moved note is removed only if it is ours.
    if (!current) {
      const expected = witness ? ours(witness) : undefined;
      if (witness && expected) {
        const removal = await quarantineRemove(stage, image.relativePath, expected, "recovery_before_clear", witness.identity);
        if (!removal.removed) {
          return settle(journal, row, "conflict", "unconfirmed", removal.reason, kept(tracked !== undefined, row.id, removal));
        }
      }
      // Absence is attributed to the MCP only through its moved note or its verified mark.
      const mine = parkedOurs || expected !== undefined;
      if (mine || publication.reason === "removal_verified") {
        // A foreign file left under the stage name is recorded even when the removal is ours.
        return settle(journal, row, "committed", "published", undefined, expected ? undefined : keep);
      }
      if (witness?.nlink === 1n) {
        // The move took another writer's note: put it back at its path when
        // the path is still free, otherwise keep it as recorded evidence.
        try { nativeRenameNoReplace()?.(stage, target); } catch { /* Classified below. */ }
        await syncDirectory(directory);
        const back = await inspect(target, image.relativePath).catch(() => undefined);
        const restored = back?.identity === witness.identity && !await inspect(stage, image.relativePath).catch(() => undefined);
        return settle(journal, row, "conflict", "unconfirmed",
          restored ? "displaced_external_change_restored" : "displaced_external_change", restored ? undefined : keep);
      }
      return settle(journal, row, "conflict", "unconfirmed", "removal_unattributed");
    }
    if (!witness) return untouchedSettle(current.nlink === 1n && current.digest === publication.beforeSha256);
    // Another writer's file sits under the stage name while the path is taken again: keep it.
    return settle(journal, row, "conflict", "unconfirmed", "displaced_external_change", keep);
  }
  if (witness) {
    const expected = ours(witness);
    // Anything else under the stage name came from another writer, and so does
    // a file that changed between the check and the removal: keep it.
    if (!expected) return settle(journal, row, "conflict", "unconfirmed", "displaced_external_change", keep);
    const removal = await quarantineRemove(stage, image.relativePath, expected, "recovery_before_clear", witness.identity);
    if (!removal.removed) {
      return settle(journal, row, "conflict", "unconfirmed", removal.reason, kept(tracked !== undefined, row.id, removal));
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
  return untouchedSettle(publication.kind === "create" ? !current : current?.digest === publication.beforeSha256);
}

/**
 * Bound of a reserved publication whose recovery keeps failing on filesystem
 * errors (`headless_transient_filesystem_error`): while it is open, no other
 * headless write runs in the vault. Once both bounds are reached, at least
 * `failures` failed recoveries or status reconciliations and `windowMs` since
 * the first one, the next failure settles it as a `conflict` with
 * `headless_transient_filesystem_limit`: `unconfirmed`, or `not_published`
 * when its dispatch was never recorded. Never `committed`. Every entry left
 * under its stage or quarantine name is recorded as a witness, with an empty
 * digest when it cannot be read.
 */
export const HEADLESS_TRANSIENT_RECOVERY_BOUND = { failures: 5, windowMs: 15 * 60_000 } as const;

function transientBound() {
  const window = process.env.NODE_ENV === "test" ? Number(process.env.OPTIMIKE_TEST_HEADLESS_TRANSIENT_WINDOW_MS) : NaN;
  return Number.isSafeInteger(window) && window >= 0 ? { ...HEADLESS_TRANSIENT_RECOVERY_BOUND, windowMs: window } : HEADLESS_TRANSIENT_RECOVERY_BOUND;
}

/** The transient error an error met during recovery stands for, if any: a
 * system error (access refused, busy, I/O) is one, a refusal is not. */
function asTransient(error: unknown): McpError | undefined {
  if (error instanceof McpError) return error.details?.reasonCode === HEADLESS_TRANSIENT_FILESYSTEM_ERROR ? error : undefined;
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" && /^E[A-Z0-9]+$/u.test(code) ? transientError(error) : undefined;
}

/** Run a recovery of a reserved publication: a filesystem error is thrown
 * named, and counted against the bound above. */
async function boundedRecovery(
  context: FilesystemWriteWorkerContext, journal: HeadlessOperationJournal, row: HeadlessRow, run: () => Promise<FilesystemWriteResult>,
): Promise<FilesystemWriteResult> {
  try { return await run(); } catch (error) {
    const transient = asTransient(error);
    if (!transient) throw error;
    const open = journal.transaction(tx => tx.read(row.id)?.phase === "applying" && tx.pending() === row.id);
    if (!open) throw transient;
    const { failures, firstAt } = journal.transaction(tx => tx.recordTransientFailure(row.id), true);
    const bound = transientBound();
    if (failures < bound.failures || Date.now() - firstAt < bound.windowMs) throw transient;
    return settleTransientLimit(context, journal, row);
  }
}

async function settleTransientLimit(context: FilesystemWriteWorkerContext, journal: HeadlessOperationJournal, row: HeadlessRow) {
  const tracked = journal.transaction(tx => tx.dispatchState(row.id));
  const located = await journaled(context, journal, row).catch(() => undefined);
  const records: Journaled[] = [];
  if (tracked !== undefined && typeof located === "object") {
    for (const name of [located.stage, quarantineName(located.stage)]) {
      const entry = await lstat(name, { bigint: true }).catch(() => undefined);
      if (!entry) continue;
      const seen = await inspect(name, located.image.relativePath).then(found => witnessed(name, found)).catch(() => undefined);
      const sha256 = seen && /^[0-9a-f]{64}$/u.test(seen.digest) ? seen.digest : "";
      records.push(tx => tx.retainWitness(row.id, {
        name: path.basename(name), sha256, identity: filesystemIdentity(entry), reason: HEADLESS_TRANSIENT_FILESYSTEM_LIMIT,
      }));
    }
  }
  return settle(journal, row, "conflict", tracked === "unsent" ? "not_published" : "unconfirmed", HEADLESS_TRANSIENT_FILESYSTEM_LIMIT,
    tx => records.forEach(record => record(tx)));
}

/** Status reconciliation of one publication, without any new write. */
export async function reconcilePublication(
  context: FilesystemWriteWorkerContext, journal: HeadlessOperationJournal, operationId: string,
  abandonUnstarted: boolean, control: Control, hold = false,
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
  if (row.phase === "applying" && pending === row.id) {
    // With recovery, status observes only: settling and cleaning up are left to recover.
    if (hold) return { operationId, phase: "idle" };
    return boundedRecovery(context, journal, row, () => resolvePublication(context, journal, row, control));
  }
  return { operationId, phase: row.phase === "applying" ? "idle" : row.phase as FilesystemWriteResult["phase"],
    ...(row.reason ? { reason: row.reason } : {}),
    ...(publication && publication.state !== "intent" ? { publication: publication.state } : {}) };
}

/**
 * Explicit recovery of one publication. A plan that never reached its intent
 * runs again only with a fresh admission. A reserved publication whose dispatch
 * was never recorded resumes from its journaled image, under the same intent,
 * after the same admission as a first attempt. An unconfirmed intent is
 * confirmed only by the exact published bytes. Nothing else writes.
 */
export async function recoverPublication(
  context: FilesystemWriteWorkerContext, journal: HeadlessOperationJournal, command: Recover, control: Control,
): Promise<FilesystemWriteResult> {
  assertVaultBinding(context.root, context.binding);
  const { row, pending, publication, dispatch } = journal.transaction(tx => ({
    row: tx.read(command.operationId), pending: tx.pending(), publication: tx.publication(command.operationId),
    dispatch: tx.dispatchState(command.operationId),
  }));
  if (!row) return { operationId: command.operationId, phase: "idle" };
  const refusal = command.refusal && REASON.test(command.refusal) ? command.refusal : "publication_not_started";
  if (row.phase === "planned") {
    if (command.resume) return publishMarkdown(context, journal, row, { ...command.resume, operationId: row.id }, control);
    journal.transaction(tx => tx.settle(row, "rejected", refusal));
    return { operationId: row.id, phase: "rejected", reason: refusal };
  }
  if (row.phase === "applying" && pending === row.id) {
    return boundedRecovery(context, journal, row, () => dispatch !== "unsent" || !command.resume
      ? resolvePublication(context, journal, row, control, refusal)
      : resumePublication(context, journal, row, { ...command.resume, operationId: row.id }, control));
  }
  if (publication?.state === "unconfirmed" && publication.kind !== "remove" && publication.stageIdentity !== null) {
    // Only the exact sealed bytes, in the very file this worker staged, confirm it.
    const located = await journaledTarget(context, publication.path);
    const current = located ? await inspect(located, publication.path) : undefined;
    const observed = current?.nlink === 1n && current.identity === publication.stageIdentity ? current.digest : undefined;
    if (observed !== undefined && journal.transaction(tx => tx.confirmPublication(row.id, observed, true))) {
      return { operationId: row.id, phase: "committed", reason: "late_confirmation", publication: "published" };
    }
  }
  return reconcilePublication(context, journal, row.id, false, control);
}

async function journaledTarget(context: FilesystemWriteWorkerContext, relative: string) {
  const parts = relative.split("/");
  try {
    const directory = parts.length > 1 ? await resolveUniqueVaultDiskPath(context.root, parts.slice(0, -1).join("/")) : context.root;
    assertVaultBinding(context.root, context.binding);
    return path.join(directory, parts.at(-1)!);
  } catch (error) {
    if (error instanceof McpError && error.code === BaseErrorCode.NOT_FOUND) return undefined;
    throw error;
  }
}

async function resumePublication(
  context: FilesystemWriteWorkerContext, journal: HeadlessOperationJournal, row: HeadlessRow, command: Publish, control: Control,
): Promise<FilesystemWriteResult> {
  const located = await journaled(context, journal, row);
  const after = command.bytes === null ? null : digest(command.bytes);
  if (typeof located === "string" || located.publication.beforeSha256 !== command.expectedBefore
    || located.publication.afterSha256 !== after || located.publication.path !== command.relativePath
    || row.payload.planDigest !== publicationPlanDigest(command.relativePath, command.expectedBefore, after)) {
    return resolvePublication(context, journal, row, control);
  }
  const { image, stage, publication } = located;
  // A resume publishes and removes names: never where a file renamed onto a
  // removed name would go unseen. The publication stays open, unsent.
  assertRemovalRaceDetection();
  // A file left under the quarantine name is judged by the settlement, never
  // resumed over. An error reading it is not an absence: thrown, nothing resumes.
  let parked: Observed | undefined;
  try { parked = await inspect(quarantineName(stage), image.relativePath); } catch (error) {
    if (!(error instanceof McpError)) throw transientError(error);
    return resolvePublication(context, journal, row, control);
  }
  if (parked) return resolvePublication(context, journal, row, control);
  const leftover = await inspect(stage, image.relativePath);
  if (leftover && (command.bytes === null || !ownStageBytes(leftover, publication.stageIdentity, command.bytes))) {
    return resolvePublication(context, journal, row, control);
  }
  if (leftover) {
    const removal = await quarantineRemove(stage, image.relativePath, entry => ownStageBytes(entry, publication.stageIdentity, command.bytes!));
    if (!removal.removed) {
      // Something arrived under the name meanwhile: nothing was dispatched, keep it and stop.
      return settle(journal, row, "conflict", "not_published", removal.reason, kept(true, row.id, removal));
    }
  }
  journal.transaction(tx => tx.reopenPublicationStage(row.id));
  const swap = swapFor(command);
  let admitted: Awaited<ReturnType<typeof admit>>;
  await pauseAt("before_resume");
  try {
    if (command.expectedBefore !== null && !swap) throw atomicExchangeUnavailable();
    admitted = await admit(context, command);
    if (control.cancelled()) throw overdue();
  } catch (error) {
    // Like a first apply: a running Sync changes nothing and the same recover can be sent again.
    if (error instanceof McpError && error.details?.syncWriteRefusal === "running") {
      error.details = { ...error.details, reasonCode: SYNC_RUNNING_RETRY, retryable: true, mutationMayHaveApplied: false };
      throw error;
    }
    const reason = reasonOf(error, "publication_not_started");
    settle(journal, row, reason === "upstream_sync_write_blocked" ? "abandoned" : "conflict", "not_published", reason);
    if (error instanceof McpError) error.details = { ...error.details, mutationMayHaveApplied: false };
    throw error;
  }
  control.prepared();
  return effect(context, journal, row, command, admitted, image, swap, control);
}
