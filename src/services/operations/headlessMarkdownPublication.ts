import { randomUUID } from "node:crypto";
import {
  appendFileSync, closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, renameSync, unlinkSync, writeFileSync,
  type BigIntStats,
} from "node:fs";
import { chmod, link, lstat, open, readdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { BaseErrorCode, McpError } from "../../types-global/errors.js";
import { DEFAULT_VAULT_EXCLUDE_PATTERNS, vaultReadVisibility } from "../vaultExclusions.js";
import { assertNoFoldedSibling } from "../noteNameMcp.js";
import { readHeadlessSyncWriteVerdict, syncReceiptAdmitsSeal } from "../upstreamSyncReceipt.js";
import { withinPublicationDirectories, PUBLICATION_SCOPE, PUBLICATION_SCOPE_MESSAGE } from "./headlessPublicationScope.js";
import { findSiblingPathCollisions, PATH_NORMALIZATION_COLLISION, resolveUniqueVaultDiskPath, uniqueVaultDiskName, vaultDirectoryName } from "../vaultPathIdentity.js";
import { operationDigest } from "./contract.js";
import {
  ATOMIC_EXCHANGE_UNAVAILABLE, atomicExchangeUnavailable, nativeFilesystemExchange, nativeRemovalPin, nativeRemovalWatch, nativeRenameNoReplace,
  nativeWriterLease, removalRaceDetection, removalRaceDetectionUnavailable,
} from "./filesystemAtomicExchange.js";
import { readFilesystemDatePolicy } from "./filesystemDatePolicy.js";
import { assertVaultBinding, filesystemIdentity, filesystemVersion } from "./filesystemVaultIdentity.js";
import { blockedFile, digest, observe, observeVersion, pathStillObserved } from "./filesystemWriteObservation.js";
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
/** Sync was running when the worker checked it, before any intent: the plan
 * stays applicable and the same apply can be sent again. */
export const SYNC_RUNNING_RETRY = "headless_markdown_sync_running_retry";
export const STAGE_IDENTITY_UNAVAILABLE = "headless_stage_identity_unavailable";
export const STAGE_CLOCK_UNAVAILABLE = "headless_stage_clock_unavailable";
const STAGE = /^\.optimike-[0-9a-f-]{36}\.tmp$/u;

const PRIVATE_STAGE = /^create-([a-f0-9]{64})-[a-f0-9-]{36}\.tmp$/u;
const DIRECTORY_CHANGED = "publication_directory_changed";

function directoryChain(root: string, directory: string, expectedParent?: string) {
  const relative = path.relative(root, directory);
  if (relative.startsWith(".." + path.sep) || relative === ".." || path.isAbsolute(relative)) return null;
  let current = root;
  const identities: string[] = [];
  for (const segment of ["", ...relative.split(path.sep).filter(Boolean)]) {
    current = path.join(current, segment);
    let entry;
    try { entry = lstatSync(current, { bigint: true, throwIfNoEntry: false }); } catch { return null; }
    if (!entry?.isDirectory()) return null;
    identities.push(filesystemIdentity(entry));
  }
  if (expectedParent && identities.at(-1) !== expectedParent) return null;
  return operationDigest(identities);
}

export const DISPLACEMENT_UNRESOLVED = "publication_displacement_unresolved";
export const DISPLACEMENT_SEARCH_INCOMPLETE = "publication_displacement_search_incomplete";
export const OUTSIDE_PUBLICATION_SCOPE = "publication_outside_scope_content_unverified";
export const CLEANUP_PENDING = "publication_private_cleanup_pending";
export const OUTSIDE_SCOPE_CLEANUP_PENDING = "publication_private_cleanup_pending_outside_scope";
const AT_DISPLACED_PATH = "published_at_displaced_path";
export const AT_SEALED_PATH = "published_at_sealed_path";

export function isPublicationDisplacement(reason?: string) {
  return reason === DISPLACEMENT_UNRESOLVED || reason === DISPLACEMENT_SEARCH_INCOMPLETE
    || reason === OUTSIDE_PUBLICATION_SCOPE || reason === AT_DISPLACED_PATH || reason === AT_SEALED_PATH;
}

const vaultRelative = (root: string, filename: string) => path.relative(root, filename).split(path.sep).join("/");
const within = (filename: string, directory: string) => filename === directory || filename.startsWith(directory + path.sep);

function publicationVisibility(context: FilesystemWriteWorkerContext) {
  return vaultReadVisibility(context.vaultExcludePatterns ?? DEFAULT_VAULT_EXCLUDE_PATTERNS);
}

async function publicationDirectories(context: FilesystemWriteWorkerContext, visible: ReturnType<typeof publicationVisibility>) {
  const { root, publicationPathPrefixes = [] } = context;
  const resolveDirectory = async (name: string) => {
    if (!visible(name, true)) return undefined;
    return resolveUniqueVaultDiskPath(root, name, true, relative => visible(relative, true)).catch(() => undefined);
  };
  const grants = (await Promise.all(publicationPathPrefixes.map(resolveDirectory)))
    .filter((directory): directory is string => directory !== undefined);
  return { grants, resolveDirectory };
}

/** A matching inode can have more than one name. Compare one fstat of the
 * file with the stage version recorded before the link, without reading the
 * file, then check that the name and its directories still designate it. An
 * lstat first skips every other file without opening it. */
async function matchesDisplacedNote(root: string, filename: string, version: string | null) {
  try {
    if (!version) return false;
    const entry = await lstat(filename, { bigint: true });
    if (!entry.isFile() || filesystemVersion(entry) !== version) return false;
    const directory = path.dirname(filename);
    const chain = directoryChain(root, directory);
    if (!chain) return false;
    const observed = await observeVersion(filename, vaultRelative(root, filename));
    if (!observed || filesystemVersion(observed) !== version) return false;
    return pathStillObserved(filename, observed) && directoryChain(root, directory) === chain;
  } catch { return false; }
}

function matchesDisplacedIdentity(root: string, filename: string, identity: string) {
  try {
    const directory = path.dirname(filename);
    const chain = directoryChain(root, directory);
    if (!chain) return false;
    const entry = lstatSync(filename, { bigint: true, throwIfNoEntry: false });
    return entry?.isFile() && filesystemIdentity(entry) === identity && directoryChain(root, directory) === chain;
  } catch { return false; }
}

const DIRECTORY_SEARCH_BUDGET = 8192;

/** Resume the name-ordered depth-first scan without revisiting earlier subtrees. */
function precedesCursor(relative: string, cursor: string[]) {
  const parts = relative.split("/");
  for (let i = 0; i < Math.min(parts.length, cursor.length); i++) {
    if (parts[i] !== cursor[i]) return parts[i]! < cursor[i]!;
  }
  return false;
}

type Displacement = { reason: string; actual?: string; cursor?: string };

/** Check the sealed name before each scan. Search granted directories for the
 * recorded stage version, then visible ungranted directories for the original
 * basename by identity alone. No file is read. */
async function displacedNote(context: FilesystemWriteWorkerContext, relative: string, identity: string, version: string | null,
  previousCursor?: string): Promise<Displacement> {
  const { root } = context;
  const basename = path.posix.basename(relative);
  const parent = path.posix.dirname(relative);
  const visible = publicationVisibility(context);
  const { grants, resolveDirectory } = await publicationDirectories(context, visible);
  const inside = (directory: string) => grants.some(grant => within(directory, grant));
  const sealedParent = parent === "." ? root : await resolveDirectory(parent);
  if (sealedParent && directoryChain(root, sealedParent)) {
    const filename = path.join(sealedParent, basename);
    const actual = vaultRelative(root, filename);
    const hasSealedName = async () => {
      try { return uniqueVaultDiskName(await readdir(sealedParent), basename) === basename; }
      catch { return false; }
    };
    if (visible(actual, false) && await hasSealedName()) {
      if (inside(sealedParent) && await matchesDisplacedNote(root, filename, version)) {
        return { reason: AT_SEALED_PATH, actual };
      }
      if (!inside(sealedParent) && matchesDisplacedIdentity(root, filename, identity)) {
        return { reason: OUTSIDE_PUBLICATION_SCOPE, actual };
      }
    }
  }

  let remaining = DIRECTORY_SEARCH_BUDGET;
  for (const zone of previousCursor?.startsWith("outside:") ? ["outside"] : ["inside", "outside"]) {
    const cursor = previousCursor?.startsWith(zone + ":") ? previousCursor.slice(zone.length + 1) : undefined;
    const cursorParts = cursor?.split("/");
    const pending = [root];
    while (pending.length) {
      const directory = pending.pop()!;
      const diskPath = vaultRelative(root, directory);
      if (cursorParts && diskPath && precedesCursor(diskPath, cursorParts)) continue;
      const granted = inside(directory);
      if (zone === "outside" ? granted : !granted && !grants.some(grant => within(grant, directory))) continue;
      // Enumerate the ancestors of the cursor to reach the next subtree, but
      // process their files only once per scan.
      const visited = cursor !== undefined && cursor !== diskPath && (!diskPath || cursor.startsWith(diskPath + "/"));
      if (!visited && remaining-- === 0) {
        return { reason: DISPLACEMENT_SEARCH_INCOMPLETE, cursor: zone + ":" + diskPath };
      }
      if (await realpath(directory).catch(() => undefined) !== directory) continue;
      const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
      entries.sort((a, b) => a.name < b.name ? -1 : a.name === b.name ? 0 : 1);
      const collisions = findSiblingPathCollisions(entries.map(entry => entry.name));
      const children: string[] = [];
      for (const entry of entries) {
        const name = entry.name;
        if (collisions.has(name) || /[:\\\x00-\x1f]/u.test(name)) continue;
        const actual = diskPath ? diskPath + "/" + name : name;
        if (entry.isDirectory()) {
          if (visible(actual, true)) children.push(path.join(directory, name));
        } else if (!visited && entry.isFile() && (name === basename || granted) && (granted || zone === "outside")
            && /\.md$/iu.test(name) && visible(actual, false)) {
          const filename = path.join(directory, name);
          if (granted && await matchesDisplacedNote(root, filename, version)) {
            const reason = directory === sealedParent && name === basename ? AT_SEALED_PATH : AT_DISPLACED_PATH;
            return { reason, actual };
          }
          if (!granted && matchesDisplacedIdentity(root, filename, identity)) {
            return { reason: OUTSIDE_PUBLICATION_SCOPE, actual };
          }
        }
      }
      for (const child of children.reverse()) pending.push(child);
    }
  }
  return { reason: DISPLACEMENT_UNRESOLVED };
}

async function directoryAlert(journal: HeadlessOperationJournal, row: HeadlessRow,
  context: FilesystemWriteWorkerContext, relative: string, identity?: string | null) {
  const { image, publication } = journal.transaction(tx => {
    const publication = tx.publication(row.id);
    // Persist displacement before cleanup, which can be interrupted. The
    // path is observed after cleanup so any move during it is accounted for.
    if (identity && publication?.reason !== DISPLACEMENT_UNRESOLVED) tx.recordDisplacement(row.id);
    return { image: tx.beforeWrite(row.id), publication };
  }, true);
  if (identity && image && PRIVATE_STAGE.test(image.stageName)) {
    const privateStage = path.join(path.dirname(journal.recoveryPath()), image.stageName);
    const parked = quarantineName(privateStage);
    const parkedRemoval = await removeIfSame(parked, identity, async () => {
      const file = await inspect(parked, relative).catch(foreignOnly);
      return Boolean(file && file.identity === identity && (file.nlink >= 2n || prefixOf(file.bytes, image.after)));
    }).catch((error: unknown) => classifyRemovalError(error, parked));
    if (parkedRemoval === "raced") return settle(journal, row, "conflict", "unconfirmed", REMOVAL_RACED_EXTERNAL_CHANGE);
    const stageRemoval = await removeVerified(privateStage, relative, identity, observed =>
      observed.identity === identity && (observed.nlink >= 2n || prefixOf(observed.bytes, image.after)),
    "displaced_private_stage");
    if (stageRemoval === "raced") return settle(journal, row, "conflict", "unconfirmed", REMOVAL_RACED_EXTERNAL_CHANGE);
  }
  assertVaultBinding(context.root, context.binding);
  const { actual, reason, cursor }: Displacement = identity && publication
    ? await displacedNote(context, relative, identity, publication.stageVersion, publication.displacementCursor)
    : { reason: DIRECTORY_CHANGED };
  assertVaultBinding(context.root, context.binding);
  if (identity) journal.transaction(tx => {
    tx.recordDisplacement(row.id, actual);
    tx.saveDisplacementCursor(row.id, cursor);
  });
  const result = settle(journal, row, "conflict", "unconfirmed", reason, actual);
  process.send?.({ kind: "publication-alert", reason, operationId: row.id });
  if (result.phase === "idle" && reason === OUTSIDE_PUBLICATION_SCOPE) {
    return { ...result, reason: OUTSIDE_SCOPE_CLEANUP_PENDING, observedVaultPath: actual };
  }
  return { ...result, observedVaultPath: actual };
}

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

/** Test seam: mark steps in a trace file, so a test spy can check that the
 * stage was synced before the effect, and a test can time a move against the
 * journal COMMIT. Inert unless NODE_ENV=test sets the variable. */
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
    const last = index === parts.length - 1;
    const name = last || !create ? uniqueVaultDiskName(names, segment) : await vaultDirectoryName(directory, names, segment);
    if (last && create) {
      if (name !== undefined) {
        throw name === segment ? refused("headless_create_target_exists", "The create target already exists.")
          : refused(PATH_NORMALIZATION_COLLISION, "A sibling uses this vault path identity.");
      }
      assertNoFoldedSibling(segment, names);
      const parent = await lstat(directory, { bigint: true });
      if (!parent.isDirectory()) throw refused("headless_markdown_plan_non_ordinary_path", "The parent is not an ordinary directory.");
      return { target: path.join(directory, segment), directory, identity: filesystemIdentity(parent) };
    }
    if (name === undefined) throw refused("headless_markdown_plan_target_missing", "The sealed Markdown target no longer exists.");
    if ((last || !create) && name !== segment) throw refused("headless_note_path_spelling", "The physical spelling of the sealed path changed.");
    const filename = path.join(directory, name);
    const entry = await lstat(filename, { bigint: true });
    if (last) {
      if (!entry.isFile() || entry.nlink !== 1n) {
        throw refused("headless_markdown_plan_non_ordinary_path", "Governed filesystem paths require single-link regular files.");
      }
      return { target: filename, directory, identity: filesystemIdentity(entry) };
    }
    if (!entry.isDirectory()) throw refused("headless_markdown_plan_non_ordinary_path", "Governed filesystem paths require ordinary directories.");
    directory = filename;
  }
  throw refused("headless_markdown_plan_changed", "The sealed Markdown path is invalid.");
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

type Observed = {
  bytes: Uint8Array | undefined; digest: string | undefined; mode: number; identity: string; nlink: bigint; version: BigIntStats;
};

/** A file under a stage or quarantine name. The worker reads only its private
 * files. `vaultLocal` marks a name inside the vault, whose directory must be
 * unchanged: that file is observed by metadata alone, never read. */
async function inspect(filename: string, relative: string, vaultLocal?: () => boolean): Promise<Observed | undefined> {
  if (vaultLocal) {
    if (!vaultLocal()) return undefined;
    const version = await observeVersion(filename, relative);
    return version && { bytes: undefined, digest: undefined, mode: Number(version.mode & 0o777n),
      identity: filesystemIdentity(version), nlink: version.nlink, version };
  }
  let entry: BigIntStats;
  try { entry = await lstat(filename, { bigint: true }); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (!entry.isFile()) throw blockedFile(relative, "Move the directory or special entry aside and restore an ordinary file.");
  if (entry.nlink !== 1n) return { bytes: undefined, digest: undefined, mode: 0, identity: filesystemIdentity(entry), nlink: entry.nlink, version: entry };
  try {
    const state = await observe(filename, relative, entry);
    return { ...state, identity: filesystemIdentity(state.version), nlink: state.version.nlink };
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
  if (!await withinPublicationDirectories(context.root, located.directory, command.allowedPathPrefixes)) {
    throw refused(PUBLICATION_SCOPE, PUBLICATION_SCOPE_MESSAGE, {}, BaseErrorCode.FORBIDDEN);
  }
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
  point: string, parentUnchanged?: () => boolean): Promise<Removal> {
  await pauseAt(point);
  if (parentUnchanged && !parentUnchanged()) return "kept";
  const quarantine = quarantineName(stage);
  try { await moveNoReplace(stage, quarantine); } catch (error) { return classifyRemovalError(error, quarantine); }
  await pauseAt(point + "_quarantined");
  const removal = await removeIfSame(quarantine, checked, async () => {
    const observed = await inspect(quarantine, relative, parentUnchanged).catch(foreignOnly);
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

const WINDOWS_TIMESTAMP_MARGIN_NS = 32_000_000n;

/**
 * The version of the closed, synced stage, returned once the filesystem clock
 * has passed its modification time. Any later write to the note then sets a
 * later modification time, even where timestamps are coarse, so the recorded
 * version changes with every write. On POSIX a chmod marks the change time,
 * which overtakes the modification time once the clock has advanced. On
 * Windows a chmod restores the file times, so the worker waits on the system
 * clock, beyond the 15.6 ms timer resolution.
 */
async function settledStageVersion(stage: string, mode: number) {
  for (let attempt = 0; ; attempt++) {
    const version = await lstat(stage, { bigint: true });
    const passed = process.platform === "win32"
      ? BigInt(Date.now()) * 1_000_000n > version.mtimeNs + WINDOWS_TIMESTAMP_MARGIN_NS
      : version.ctimeNs > version.mtimeNs;
    if (passed) return version;
    if (attempt === 200) {
      throw refused(STAGE_CLOCK_UNAVAILABLE, "The filesystem clock did not advance past the stage's modification time.");
    }
    await delay(1);
    if (process.platform !== "win32") await chmod(stage, mode);
  }
}

function privateLinkPending(stage: string, identity: string) {
  return [stage, quarantineName(stage)].some(name => {
    try {
      const entry = lstatSync(name, { bigint: true, throwIfNoEntry: false });
      return entry && filesystemIdentity(entry) === identity && entry.nlink > 1n;
    } catch { return true; }
  });
}

function settle(journal: HeadlessOperationJournal, row: HeadlessRow,
  phase: "committed" | "abandoned" | "conflict", publication: Settled, reason?: string, observedPath?: string,
  confirm?: () => boolean): FilesystemWriteResult {
  const finished = journal.transaction(tx => {
    const image = tx.beforeWrite(row.id);
    const identity = tx.publication(row.id)?.stageIdentity;
    // A raced removal may have deleted a foreign file: settle it immediately
    // even if another private link remains, so a later status can never forget
    // the race and commit.
    if (reason !== REMOVAL_RACED_EXTERNAL_CHANGE && image && identity && PRIVATE_STAGE.test(image.stageName) &&
        privateLinkPending(path.join(path.dirname(journal.recoveryPath()), image.stageName), identity)) return false;
    if (confirm) trace("commit_checking");
    if (confirm && !confirm()) {
      phase = "conflict";
      publication = "unconfirmed";
      reason = PUBLICATION_UNCONFIRMED;
    } else if (confirm) trace("commit_checked");
    tx.finishWrite(row, phase, reason);
    tx.setPublicationState(row.id, publication, reason, observedPath);
    return true;
  }, true);
  if (confirm) trace("commit_done");
  if (!finished) return { operationId: row.id, phase: "idle", reason: CLEANUP_PENDING };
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

  const chain = create ? directoryChain(context.root, admitted.directory, command.expectedIdentity ?? undefined) : null;
  if (create && !chain) failBeforeAdmission(journal, row, refused(DIRECTORY_CHANGED, "The publication directory changed."));
  const stageName = chain ? "create-" + chain + "-" + randomUUID() + ".tmp" : ".optimike-" + randomUUID() + ".tmp";
  const stage = path.join(chain ? path.dirname(journal.recoveryPath()) : admitted.directory, stageName);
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
  let stagedVersion: string | undefined;
  let linkStarted: bigint | undefined;
  try {
    const file = await open(stage, "wx", image.mode);
    try {
      await pauseAt("stage_opened");
      // The stage identity is durable before its first byte, so a recovery can
      // recognize this file, even partial, and attribute only it to the MCP.
      const created = await file.stat({ bigint: true });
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
    await syncDirectory(path.dirname(stage));
    // The version every later decision compares, durable before the effect.
    const written = await settledStageVersion(stage, image.mode);
    if (filesystemIdentity(written) !== stagedIdentity || written.size !== BigInt(command.bytes.byteLength)) throw changedStage();
    stagedVersion = filesystemVersion(written);
    journal.transaction(tx => tx.recordPublicationVersion(row.id, stagedVersion!));
    await pauseAt("after_stage");
    // The last admission before the effect: root, Sync receipt, date policy,
    // identity and CAS again. The admitted receipt is recorded durably.
    const last = await admit(context, command);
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
    if (chain && directoryChain(context.root, admitted.directory) !== chain)
      throw refused(DIRECTORY_CHANGED, "The publication directory changed before creation.");
    if (chain && process.env.NODE_ENV === "test" && process.env.OPTIMIKE_TEST_HEADLESS_LINK_TIMING) linkStarted = process.hrtime.bigint();
    if (exchange) exchange(admitted.target, stage);
    else await link(stage, admitted.target);
  } catch (error) {
    // Nothing was published: remove our stage only if it is still ours.
    const code = (error as NodeJS.ErrnoException)?.code;
    const cause = code === "EXDEV" ? "publication_requires_same_volume" : code === "EEXIST" ? "headless_create_target_exists"
      : error instanceof McpError && typeof error.details?.reasonCode === "string" ? error.details.reasonCode as string
      : "publication_not_started";
    const reason = /^[a-z][a-z0-9_]{0,95}$/u.test(cause) ? cause : "publication_not_started";
    const phase = (error instanceof McpError && error.details?.reasonCode === ATOMIC_EXCHANGE_UNAVAILABLE)
      || reason === "upstream_sync_write_blocked" ? "abandoned" : "conflict";
    let cleared: Removal = "absent";
    try {
      // A file that is not an ordinary one under our name is not ours; any other error is thrown.
      // Only the file whose identity this worker recorded is ours: an
      // unattributed file, even empty, is kept.
      const staged = await inspect(stage, command.relativePath).catch(foreignOnly);
      if (staged && stagedIdentity && staged.identity === stagedIdentity) {
        cleared = await removeVerified(stage, command.relativePath, staged.identity, observed => observed.nlink === 1n
          && observed.identity === stagedIdentity && prefixOf(observed.bytes, command.bytes),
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
    const result = settle(journal, applying, phase, "not_published", reason);
    if (error instanceof McpError) {
      error.details = { ...error.details, mutationMayHaveApplied: false };
      throw error;
    }
    if (code === "EEXIST") throw refused("headless_create_target_exists", "The create target already exists.");
    return result;
  }
  if (chain && directoryChain(context.root, admitted.directory) !== chain)
    return directoryAlert(journal, applying, context, command.relativePath, stagedIdentity);
  if (linkStarted !== undefined) appendFileSync(process.env.OPTIMIKE_TEST_HEADLESS_LINK_TIMING!,
    String(process.hrtime.bigint() - linkStarted) + "\n");
  await pauseAt("after_exchange");

  // From here the note may hold the publication. No path below may conclude
  // "never published"; a failure keeps the intent unconfirmed.
  const ownStage = stagedIdentity!;
  if (chain && directoryChain(context.root, admitted.directory) !== chain) return directoryAlert(journal, applying, context, command.relativePath, ownStage);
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
    const second = await inspect(stage, command.relativePath).catch(() => undefined);
    if (second?.identity === ownStage) {
      // Still a link of the note, or our own file alone once the note name was replaced.
      removal = await removeVerified(stage, command.relativePath, ownStage,
        observed => observed.nlink === 2n || (observed.nlink === 1n && prefixOf(observed.bytes, command.bytes)), "publish_before_clear");
    }
  }
  if (removal === "raced") return settle(journal, applying, "conflict", "unconfirmed", REMOVAL_RACED_EXTERNAL_CHANGE);
  if (removal === "kept") return settle(journal, applying, "conflict", "unconfirmed", "displaced_external_change");
  // One fstat of the note, compared with the recorded stage version: the note
  // is never read, so a directory moved out of scope meanwhile leaks no byte.
  let published;
  try {
    await syncDirectory(admitted.directory);
    const parentUnchanged = chain ? () => directoryChain(context.root, admitted.directory) === chain : undefined;
    published = parentUnchanged && !parentUnchanged() ? undefined : await observeVersion(admitted.target, command.relativePath);
    assertVaultBinding(context.root, context.binding);
  } catch (error) {
    if (chain && directoryChain(context.root, admitted.directory) !== chain)
      return directoryAlert(journal, applying, context, command.relativePath, ownStage);
    throw error;
  }
  await pauseAt("after_check");
  if (chain && directoryChain(context.root, admitted.directory) !== chain)
    return directoryAlert(journal, applying, context, command.relativePath, ownStage);
  if (!published || published.nlink !== 1n || filesystemVersion(published) !== stagedVersion) {
    return settle(journal, applying, "conflict", "unconfirmed", PUBLICATION_UNCONFIRMED);
  }
  const verified = published;
  trace("decided");
  const result = settle(journal, applying, "committed", "published", undefined, undefined, () =>
    (!chain || directoryChain(context.root, admitted.directory) === chain) && pathStillObserved(admitted.target, verified));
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

/** Settle an interrupted publication from the observed names only. The note is
 * never read: it confirms the publication only as the staged file at the
 * version recorded before the link. Anything else stays unconfirmed. */
export async function resolvePublication(
  context: FilesystemWriteWorkerContext, journal: HeadlessOperationJournal, row: HeadlessRow, control: Control,
): Promise<FilesystemWriteResult> {
  let image: BeforeWrite | undefined;
  try { image = journal.transaction(tx => tx.beforeWrite(row.id), true); }
  catch (error) { if (!journal.discardCorruptRecovery(row.id, error)) throw error; }
  const publication = journal.transaction(tx => tx.publication(row.id));
  if (!image || !publication || typeof image.stageName !== "string" || (!STAGE.test(image.stageName) && !PRIVATE_STAGE.test(image.stageName))
    || !(image.after instanceof Uint8Array) || image.relativePath !== publication.path
    || digest(image.after) !== publication.afterSha256
    || row.payload.planDigest !== publicationPlanDigest(publication.path, publication.beforeSha256, publication.afterSha256)) {
    return settle(journal, row, "conflict", "unconfirmed", "recovery_image_unavailable");
  }
  if (publication.reason === DISPLACEMENT_UNRESOLVED)
    return directoryAlert(journal, row, context, image.relativePath, publication.stageIdentity);
  const chain = PRIVATE_STAGE.exec(image.stageName)?.[1];
  // An old vault-local creation stage has no durable directory witness.
  if (!chain && publication.kind === "create") return directoryAlert(journal, row, context, image.relativePath, publication.stageIdentity);
  const visible = publicationVisibility(context);
  const { grants, resolveDirectory } = await publicationDirectories(context, visible);
  const parentRelative = path.posix.dirname(image.relativePath);
  const directory = parentRelative === "." ? context.root : await resolveDirectory(parentRelative);
  assertVaultBinding(context.root, context.binding);
  const recoveredChain = directory && directoryChain(context.root, directory);
  if (!directory || !recoveredChain || (chain && recoveredChain !== chain)
    || !grants.some(grant => within(directory, grant))) {
    return chain ? directoryAlert(journal, row, context, image.relativePath, publication.stageIdentity)
      : settle(journal, row, "conflict", "unconfirmed", PUBLICATION_UNCONFIRMED);
  }
  const target = path.join(directory, path.posix.basename(image.relativePath));
  if (!visible(vaultRelative(context.root, target), false)) {
    return chain ? directoryAlert(journal, row, context, image.relativePath, publication.stageIdentity)
      : settle(journal, row, "conflict", "unconfirmed", PUBLICATION_UNCONFIRMED);
  }
  const parentUnchanged = () => directoryChain(context.root, directory) === recoveredChain;
  const stage = path.join(chain ? path.dirname(journal.recoveryPath()) : directory, image.stageName);
  // A private stage can be read; a vault-local stage (an earlier replacement)
  // is observed by metadata only, like the note.
  const stageParentUnchanged = chain ? undefined : parentUnchanged;
  control.prepared();
  const ownStage = usableIdentity(publication.stageIdentity) ? publication.stageIdentity : null;
  // Metadata only: `inspect` never reads a name inside the vault.
  let current = await inspect(target, image.relativePath, parentUnchanged);
  // The directory can be unchanged while Sync moves the note itself.
  if (chain && ownStage && current?.identity !== ownStage && privateLinkPending(stage, ownStage))
    return directoryAlert(journal, row, context, image.relativePath, ownStage);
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
    if (found.nlink === 1n && publication.kind === "replace" && usableIdentity(publication.baseIdentity)
      && found.identity === publication.baseIdentity && found.digest === publication.beforeSha256) {
      // The original note displaced by our exchange: base identity and CAS-verified bytes.
      return observed => observed.nlink === 1n && observed.digest === publication.beforeSha256;
    }
    return undefined;
  };
  const quarantine = quarantineName(stage);
  let parked = await inspect(quarantine, image.relativePath, stageParentUnchanged).catch(() => undefined);
  let witness = await inspect(stage, image.relativePath, stageParentUnchanged);
  if (parked && witness && parked.identity === witness.identity && ours(parked)) {
    // A move into quarantine stopped between its link and its unlink: the stage
    // name still holds the file, so the extra name loses nothing.
    const linked = await removeIfSame(quarantine, parked.identity).catch((error: unknown) => classifyRemovalError(error, quarantine));
    if (linked === "raced") return settle(journal, row, "conflict", "unconfirmed", REMOVAL_RACED_EXTERNAL_CHANGE);
    if (linked === "kept") {
      return settle(journal, row, "conflict", "unconfirmed", "displaced_external_change");
    }
    parked = undefined;
    witness = await inspect(stage, image.relativePath, stageParentUnchanged);
  }
  if (parked) {
    // A removal stopped while the file was in quarantine: judge it by the same
    // rules. A file that is not ours goes back to the stage name when it is free.
    const expected = ours(parked);
    await pauseAt("recovery_quarantine_check");
    const parkedIdentity = parked.identity;
    // An error leaves the file in quarantine and the publication unsettled.
    const removal = expected ? await removeIfSame(quarantine, parkedIdentity, async () => {
      const recheck = await inspect(quarantine, image.relativePath, stageParentUnchanged).catch(foreignOnly);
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
    current = await inspect(target, image.relativePath, parentUnchanged);
  }
  if (witness) {
    const expected = ours(witness);
    // Anything else under the stage name came from another writer, and so does
    // a file that changed between the check and the removal: keep it.
    const removal = expected ? await removeVerified(stage, image.relativePath, witness.identity, expected, "recovery_before_clear", stageParentUnchanged) : "kept";
    if (removal === "raced") return settle(journal, row, "conflict", "unconfirmed", REMOVAL_RACED_EXTERNAL_CHANGE);
    if (removal === "kept") {
      return settle(journal, row, "conflict", "unconfirmed", "displaced_external_change");
    }
    await syncDirectory(directory);
    current = await inspect(target, image.relativePath, parentUnchanged);
  }
  if (publication.state === "not_published") {
    // The worker stopped before its exchange or link and recorded why, then
    // met an error while removing its stage. The stage is gone now.
    const reason = publication.reason ?? "publication_not_started";
    return settle(journal, row, reason === "upstream_sync_write_blocked" || reason === ATOMIC_EXCHANGE_UNAVAILABLE ? "abandoned" : "conflict",
      "not_published", reason);
  }
  if (chain && directoryChain(context.root, directory) !== chain) return directoryAlert(journal, row, context, image.relativePath, publication.stageIdentity);
  // Only the file this worker staged, still at the version it recorded before
  // the link, is attributed to the MCP. Another file or another version under
  // the note's name cannot be compared with the sealed bytes without reading.
  if (ownStage !== null && current?.nlink === 1n && filesystemVersion(current.version) === publication.stageVersion) {
    const version = current.version;
    return settle(journal, row, "committed", "published", undefined, undefined, () =>
      parentUnchanged() && pathStillObserved(target, version));
  }
  const untouched = publication.kind === "create" ? !current
    : current !== undefined && usableIdentity(publication.baseIdentity) && current.identity === publication.baseIdentity;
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
  // The private image is gone. Recheck the retained proof even after a
  // location was reported, since that name may have moved again.
  if (row.phase === "conflict" && isPublicationDisplacement(row.reason) && publication?.stageIdentity) {
    const { actual, reason, cursor } = await displacedNote(context, publication.path, publication.stageIdentity,
      publication.stageVersion, publication.displacementCursor);
    assertVaultBinding(context.root, context.binding);
    journal.transaction(tx => {
      tx.locateDisplacedPublication(row.id, reason, actual);
      tx.saveDisplacementCursor(row.id, cursor);
    });
    return { operationId, phase: "conflict", publication: "unconfirmed", reason, observedVaultPath: actual };
  }
  return { operationId, phase: row.phase === "applying" ? "idle" : row.phase as FilesystemWriteResult["phase"],
    ...(row.reason ? { reason: row.reason } : {}),
    ...(publication && publication.state !== "intent" ? { publication: publication.state } : {}) };
}
