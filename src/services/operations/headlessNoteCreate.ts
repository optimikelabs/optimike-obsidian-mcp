import { createHash, randomUUID } from "node:crypto";
import { constants, existsSync, lstatSync, mkdirSync, writeFileSync, type BigIntStats } from "node:fs";
import { link, lstat, open, readdir, readFile, unlink } from "node:fs/promises";
import path from "node:path";
import { BaseErrorCode, McpError } from "../../types-global/errors.js";
import { readHeadlessSyncWriteVerdict, syncReceiptAdmitsSeal } from "../upstreamSyncReceipt.js";
import { findSiblingPathCollisions, resolveUniqueVaultDiskPath, uniqueVaultDiskName, vaultDirectoryName } from "../vaultPathIdentity.js";
import { operationDigest } from "./contract.js";
import { readFilesystemDatePolicy } from "./filesystemDatePolicy.js";
import { assertVaultBinding, filesystemIdentity } from "./filesystemVaultIdentity.js";
import { assertProtectionAvailable, publicationSite, within } from "./headlessCreateProtection.js";
import { PUBLICATION_SCOPE, PUBLICATION_SCOPE_MESSAGE } from "./headlessPublicationScope.js";
import { filesystemJournalPath, overdue, type FilesystemWriteCommand, type FilesystemWriteWorkerContext,
  type NoteCreationCommand, type NoteCreationContext, type NoteCreationResult } from "./headlessWriteAuthority.js";
import { HeadlessOperationJournal, type NoteCreation, type NoteCreationState } from "./headlessOperationJournal.js";

/*
 * Creation of a new note without Obsidian. The only operation on a vault path
 * is link(private file, new note): nothing in the vault is ever removed,
 * renamed, truncated or opened for writing. The private file lives in a
 * staging directory outside the vault, on the same volume; only that file is
 * ever removed, after checking that it is still the file this worker created.
 */

export const VERDICT = {
  committed: "committed",
  /** Nothing was linked: the vault is unchanged by this operation. */
  notPublished: "not_published",
  /** Linked, then the note or one of its directories moved: never committed. */
  moved: "moved",
  /** Linked, then the note changed before verification: never committed. */
  modified: "modified",
  /** Linked next to a name with the same identity for Obsidian. */
  collision: "collision",
  /** The link may have happened, but the note cannot be found as ours. */
  unconfirmed: "unconfirmed",
} as const;

export const SYNC_RUNNING_RETRY = "headless_markdown_sync_running_retry";
const CLEANUP_PENDING = "publication_private_cleanup_pending";
const UNSETTLED_BATCH = 16;

type Control = { cancelled: () => boolean };
type CreateCommand = Extract<FilesystemWriteCommand, { kind: "create-note" }>;
type Admitted = { parent: string; target: string; writeTarget: string; chain: string };

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const version = (stat: BigIntStats) => `${filesystemIdentity(stat)}:${stat.size}:${stat.mtimeNs}`;
const errno = (error: unknown) => (error as NodeJS.ErrnoException)?.code;
/** The one rule for names Obsidian cannot tell apart in a directory: the same
 * identity after NFC, NBSP folding and lower case (vaultPathIdentity). */
const collides = (names: string[], leaf: string) => findSiblingPathCollisions([...names, leaf], true).has(leaf);

function refused(reasonCode: string, message: string, code = BaseErrorCode.CONFLICT, extra: Record<string, unknown> = {}) {
  return new McpError(code, message, { reasonCode, mutationMayHaveApplied: false, retryable: false, ...extra });
}

/** Test seam, inert unless NODE_ENV=test: stop the worker abruptly at a named
 * point, and with OPTIMIKE_TEST_HEADLESS_CREATE_CRASH_SERVER=1 its server too. */
function crashAt(point: string) {
  if (process.env.NODE_ENV !== "test" || process.env.OPTIMIKE_TEST_HEADLESS_CREATE_CRASH !== point) return;
  if (process.env.OPTIMIKE_TEST_HEADLESS_CREATE_CRASH_SERVER === "1") process.kill(process.ppid, "SIGKILL");
  process.kill(process.pid, "SIGKILL");
  process.exit(137);
}

/**
 * Test seam, inert unless NODE_ENV=test, with
 * OPTIMIKE_TEST_HEADLESS_PUBLISH_PAUSE=<point>:<marker>: at `point`, write the
 * worker's pid to the marker and wait until the marker is removed (or the
 * worker is killed). Points: before_intent, after_intent, stage_written,
 * before_exchange, after_exchange, publish_before_clear, after_receipt.
 */
let creating = false;
async function pauseAt(point: string) {
  // Only along a creation: a status or recovery run never pauses.
  if (!creating) return;
  const setting = process.env.NODE_ENV === "test" ? process.env.OPTIMIKE_TEST_HEADLESS_PUBLISH_PAUSE : undefined;
  const separator = setting?.indexOf(":") ?? -1;
  if (!setting || separator < 0 || setting.slice(0, separator) !== point) return;
  const marker = setting.slice(separator + 1);
  writeFileSync(marker, String(process.pid));
  while (existsSync(marker)) await new Promise(resolve => setTimeout(resolve, 20));
}

function creationContext(context: FilesystemWriteWorkerContext): NoteCreationContext {
  if (!context.creation) throw refused("headless_publication_create_only", "Note creation is not configured.", BaseErrorCode.FORBIDDEN);
  return context.creation;
}

/**
 * The private directory for one vault, outside the vault, owner-only. Checked
 * before it is created, so nothing is ever made in the vault: not under the
 * vault root nor under an allowed directory `grants`, compared by device and
 * inode, which also covers a mount source and any other name of it.
 */
export function stagingDirectory(context: Pick<FilesystemWriteWorkerContext, "root" | "binding">, staging: string,
  grants: readonly string[] = []) {
  const invalid = () => refused("headless_create_staging_invalid",
    "The staging directory must be an ordinary directory outside the vault and outside every allowed directory's source.",
    BaseErrorCode.CONFIGURATION_ERROR);
  let directory: string;
  try { directory = filesystemJournalPath(context.root, path.join(staging, context.binding)); } catch { throw invalid(); }
  if ([context.root, ...grants].some(forbidden => within(directory, forbidden))) throw invalid();
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (filesystemJournalPath(context.root, directory) !== directory || !lstatSync(directory).isDirectory()) throw invalid();
  return directory;
}

/** Identities of every directory from the vault root to `directory`. */
function directoryChain(root: string, directory: string): string | null {
  const relative = path.relative(root, directory);
  if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) return null;
  const identities: string[] = [];
  let current = root;
  for (const segment of ["", ...relative.split(path.sep).filter(Boolean)]) {
    current = path.join(current, segment);
    const entry = lstatSync(current, { bigint: true, throwIfNoEntry: false });
    if (!entry?.isDirectory()) return null;
    identities.push(filesystemIdentity(entry));
  }
  return operationDigest(identities);
}

async function datePolicyDigest(root: string) {
  return (await readFilesystemDatePolicy(async (relative, optional) => {
    try {
      const filename = await resolveUniqueVaultDiskPath(root, relative);
      if (path.relative(root, filename).split(path.sep).join("/") !== relative) throw new Error("Date configuration spelling.");
      const entry = await lstat(filename);
      if (!entry.isFile() || entry.size > 1024 * 1024) throw new Error("Date configuration entry.");
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await readFile(filename));
    } catch (error) {
      if (optional && error instanceof McpError && error.code === BaseErrorCode.NOT_FOUND) return undefined;
      throw error;
    }
  })).digest;
}

/** Every check before the effect, in order. Reads only; throws a refusal. */
async function admit(context: FilesystemWriteWorkerContext, command: NoteCreationCommand): Promise<Admitted> {
  const creation = creationContext(context);
  assertVaultBinding(context.root, context.binding);
  const verdict = await readHeadlessSyncWriteVerdict(context.root, command.sync.file, command.sync.maximumAge);
  if (!syncReceiptAdmitsSeal(verdict, command.sync.sealed)) {
    throw refused(verdict.refusal === "running" ? SYNC_RUNNING_RETRY : "upstream_sync_write_blocked",
      "A fresh Sync receipt that admits the seal is required before creating a note.", BaseErrorCode.SERVICE_UNAVAILABLE,
      { syncWriteRefusal: verdict.refusal ?? "receipt_changed", retryable: verdict.refusal === "running" });
  }
  if (await datePolicyDigest(context.root) !== command.datePolicyDigest) {
    throw refused("headless_markdown_plan_changed", "The date policy changed after planning.");
  }
  const parts = command.relativePath.split("/");
  const leaf = parts.pop()!;
  if (!leaf.toLowerCase().endsWith(".md") || !parts.length || command.relativePath.length > 1024
    || [...parts, leaf].some(part => !part || part.startsWith(".") || /[:\\\x00-\x1f]/u.test(part))) {
    throw refused("headless_markdown_invalid_path", "The sealed Markdown path is invalid.");
  }
  let parent = context.root;
  for (const segment of parts) {
    const name = await vaultDirectoryName(parent, await readdir(parent), segment);
    if (name === undefined) throw refused("headless_markdown_plan_target_missing", "The parent directory no longer exists.");
    parent = path.join(parent, name);
    if (!(await lstat(parent)).isDirectory()) throw refused("headless_markdown_plan_non_ordinary_path", "Ordinary directories are required.");
  }
  const names = await readdir(parent);
  const existing = uniqueVaultDiskName(names, leaf);
  if (existing !== undefined) throw refused("headless_create_target_exists", "The create target already exists.");
  if (collides(names, leaf)) throw refused("note_name_case_collision", "A sibling differs only by case or Unicode form.");
  if (filesystemIdentity(await lstat(parent, { bigint: true })) !== command.expectedParent) {
    throw refused("headless_markdown_plan_changed", "The parent directory changed identity since planning.");
  }
  // The longest allowed directory that contains the parent.
  let grant: { directory: string; prefix: string } | undefined;
  for (const prefix of creation.prefixes) {
    const directory = await resolveUniqueVaultDiskPath(context.root, prefix, { directoryAliases: true }).catch(() => undefined);
    if (directory && (parent === directory || parent.startsWith(directory + path.sep))
      && (!grant || directory.length > grant.directory.length)) grant = { directory, prefix };
  }
  if (!grant) throw refused(PUBLICATION_SCOPE, PUBLICATION_SCOPE_MESSAGE, BaseErrorCode.FORBIDDEN);
  const site = publicationSite(creation.protection, context.root, grant.directory, grant.prefix,
    stagingDirectory(context, creation.staging, [grant.directory]));
  const chain = directoryChain(context.root, parent);
  if (!chain) throw refused("headless_markdown_plan_non_ordinary_path", "Ordinary directories are required.");
  assertVaultBinding(context.root, context.binding);
  return { parent, target: path.join(parent, leaf), chain,
    writeTarget: path.join(site.writeBase, path.relative(site.vaultBase, parent), leaf) };
}

function journalOf(context: FilesystemWriteWorkerContext) {
  return new HeadlessOperationJournal(context);
}

function advance(context: FilesystemWriteWorkerContext, row: NoteCreation, to: NoteCreationState,
  fields: Partial<Pick<NoteCreation, "stageIdentity" | "stageVersion" | "verdict" | "reason">> = {}) {
  return journalOf(context).transaction(tx => tx.advanceCreation(row.id, row.state, to, fields));
}

/** Remove the private file only if it is still the one this worker created. */
async function removePrivate(stage: string, identity: string | null): Promise<"removed" | "absent" | "kept" | "pending"> {
  let entry: BigIntStats;
  try { entry = await lstat(stage, { bigint: true }); } catch (error) {
    if (errno(error) === "ENOENT") return "absent";
    return "pending";
  }
  // Without a recorded identity the file was never linked: it has one name.
  if (!entry.isFile() || (identity ? filesystemIdentity(entry) !== identity : entry.nlink !== 1n)) return "kept";
  try { await unlink(stage); return "removed"; } catch (error) {
    return errno(error) === "ENOENT" ? "absent" : "pending";
  }
}

type Verdict = { verdict: string; reason: string | null };
const MISSING = "missing";
// Never follows a link and never waits on a special file put in its place.
const READ_NOTE = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

/**
 * The one check of a published note, run after the link and again before any
 * `committed`: under its recorded path, the file we linked (device and inode),
 * the sealed bytes (size, time and SHA-256, read through the note's own name),
 * the recorded directories, and no sibling that Obsidian cannot tell apart.
 * Opens the note for reading only. `missing`: our file is not under this name.
 */
async function checkPublished(context: FilesystemWriteWorkerContext, row: NoteCreation): Promise<Verdict | typeof MISSING> {
  const target = path.join(context.root, ...row.path.split("/"));
  const parent = path.dirname(target);
  const ours = (entry?: BigIntStats) => Boolean(entry?.isFile() && row.stageIdentity && filesystemIdentity(entry) === row.stageIdentity);
  if (!ours(lstatSync(target, { bigint: true, throwIfNoEntry: false }))) return MISSING;
  let file;
  try { file = await open(target, READ_NOTE); } catch (error) {
    if (["ENOENT", "ENOTDIR", "ELOOP", "EISDIR"].includes(errno(error) ?? "")) return MISSING;
    throw error;
  }
  try {
    const before = await file.stat({ bigint: true });
    if (!ours(before)) return MISSING;
    const bytes = await file.readFile();
    const after = await file.stat({ bigint: true });
    if (version(before) !== row.stageVersion || version(after) !== row.stageVersion || sha256(bytes) !== row.afterSha256) {
      return { verdict: VERDICT.modified, reason: "publication_modified_before_verification" };
    }
  } finally { await file.close(); }
  // After the read: the name still holds our file, in the same directories.
  if (!ours(lstatSync(target, { bigint: true, throwIfNoEntry: false }))) return MISSING;
  if (directoryChain(context.root, parent) !== row.chain) return { verdict: VERDICT.moved, reason: "publication_directory_moved" };
  if (collides(await readdir(parent), path.basename(target))) return { verdict: VERDICT.collision, reason: "publication_name_collision" };
  return { verdict: VERDICT.committed, reason: null };
}

/** The verdict of a creation whose link may have run. */
async function verify(context: FilesystemWriteWorkerContext, row: NoteCreation, stage: string): Promise<Verdict> {
  const unconfirmed = (reason: string) => ({ verdict: VERDICT.unconfirmed, reason });
  const own = await lstat(stage, { bigint: true }).catch(error => {
    if (errno(error) === "ENOENT") return undefined;
    throw error;
  });
  if (!own || !row.stageIdentity || filesystemIdentity(own) !== row.stageIdentity) {
    return unconfirmed("publication_private_file_missing");
  }
  const published = await checkPublished(context, row);
  if (published !== MISSING) return published;
  // A second name of our file exists elsewhere: published, then moved.
  if (own.nlink >= 2n) return { verdict: VERDICT.moved, reason: "publication_moved_after_create" };
  return unconfirmed(row.state === "linking" ? "publication_unconfirmed" : "publication_removed_or_replaced");
}

/** After the private file is gone: the same check, before the verdict is final. */
async function finalVerdict(context: FilesystemWriteWorkerContext, row: NoteCreation): Promise<Verdict> {
  if (row.verdict !== VERDICT.committed) return { verdict: row.verdict!, reason: row.reason };
  const published = await checkPublished(context, row);
  return published === MISSING ? { verdict: VERDICT.moved, reason: "publication_moved_after_create" } : published;
}

/**
 * Drive one recorded creation to its end, from whatever state a crash left.
 * Idempotent: every step is a compare-and-set on the journal, and only the
 * private file is ever removed.
 */
async function settle(context: FilesystemWriteWorkerContext, row: NoteCreation): Promise<NoteCreationResult> {
  const stage = path.join(stagingDirectory(context, creationContext(context).staging), row.stageName);
  const result = (current: NoteCreation): NoteCreationResult => current.state === "settled"
    ? { operationId: current.id, state: "settled", verdict: current.verdict!, ...(current.reason ? { reason: current.reason } : {}) }
    : { operationId: current.id, state: "pending", reason: CLEANUP_PENDING };
  if (row.state === "settled") return result(row);
  if (row.state === "intent" || row.state === "staged" || row.state === "link_refused") {
    // No link ran: the private file has no other name, the vault is unchanged.
    const removal = await removePrivate(stage, row.stageIdentity);
    if (removal === "pending") return result(row);
    if (removal === "kept") {
      // Our private file has a second name although no link was recorded.
      row = advance(context, row, "verified", { verdict: VERDICT.unconfirmed, reason: "publication_private_file_unexpected" });
    } else if (row.state === "link_refused" && row.reason === SYNC_RUNNING_RETRY) {
      // Sync started after the first admission: nothing was linked and the
      // private file is gone. The record is withdrawn so that the same plan
      // can run again, as when the first admission sees Sync running.
      journalOf(context).transaction(tx => tx.withdrawCreation(row.id, "link_refused"));
      return { operationId: row.id, state: "absent" };
    } else {
      return result(advance(context, row, "settled", { verdict: VERDICT.notPublished,
        reason: row.state === "link_refused" ? row.reason : "publication_not_started" }));
    }
  }
  if (row.state === "linking" || row.state === "linked") {
    const { verdict, reason } = await verify(context, row, stage);
    row = advance(context, row, "verified", { verdict, reason });
    crashAt("after_verdict");
  }
  // `verified`: only the private cleanup remains before the verdict is final.
  await pauseAt("publish_before_clear");
  const removal = await removePrivate(stage, row.stageIdentity);
  if (removal === "pending") return result(row);
  crashAt("after_cleanup");
  // `kept` (an unrelated file under the private name) or a removal: ours is gone.
  return result(advance(context, row, "settled", await finalVerdict(context, row)));
}

async function settleUnsettled(context: FilesystemWriteWorkerContext, except?: string) {
  const rows = journalOf(context).transaction(tx => tx.unsettledCreations(UNSETTLED_BATCH));
  for (const row of rows) {
    if (row.id === except) continue;
    // A row that cannot be settled now stays unsettled; nothing is decided for it here.
    try { await settle(context, row); } catch { /* Its own status call reports the error. */ }
  }
}

async function create(context: FilesystemWriteWorkerContext, command: CreateCommand, control: Control): Promise<NoteCreationResult> {
  const existing = journalOf(context).transaction(tx => tx.creation(command.operationId));
  // A recorded creation is never started again: its recorded outcome stands.
  // Only a creation withdrawn before any link (Sync running) has no record.
  if (existing) {
    const recorded = await settle(context, existing);
    if (recorded.state !== "absent") return recorded;
  }
  await settleUnsettled(context);
  creating = true;
  const after = sha256(command.bytes);
  const admitted = await admit(context, command);
  if (control.cancelled()) throw overdue();
  await pauseAt("before_intent");
  crashAt("before_intent");
  const stageName = "create-" + randomUUID() + ".tmp";
  const stage = path.join(stagingDirectory(context, creationContext(context).staging), stageName);
  // The disk spelling: an existing parent may be named in NFD or with an NBSP.
  const recorded = path.relative(context.root, admitted.target).split(path.sep).join("/");
  journalOf(context).transaction(tx => tx.insertCreation({ id: command.operationId, path: recorded, afterSha256: after,
    stageName, state: "intent", chain: admitted.chain, verdict: null, reason: null }));
  let row = journalOf(context).transaction(tx => tx.creation(command.operationId))!;
  await pauseAt("after_intent");
  crashAt("after_intent");

  const file = await open(stage, "wx", 0o600);
  let created: BigIntStats;
  try {
    created = await file.stat({ bigint: true });
    if (process.env.NODE_ENV === "test" && process.env.OPTIMIKE_TEST_HEADLESS_CREATE_CRASH === "stage_partial") {
      await file.write(command.bytes.subarray(0, command.bytes.byteLength >> 1));
      await file.sync();
      crashAt("stage_partial");
    }
    await file.writeFile(command.bytes);
    await pauseAt("stage_written");
    await file.sync();
  } finally { await file.close(); }
  // The version after close: a filesystem may stamp the write time when the
  // last handle closes. Nothing else writes in the staging directory.
  const written = await lstat(stage, { bigint: true });
  if (!written.isFile() || written.nlink !== 1n || filesystemIdentity(written) !== filesystemIdentity(created)
    || written.size !== BigInt(command.bytes.byteLength)) {
    throw refused("headless_publication_stage_changed", "The private file changed while it was written.");
  }
  row = advance(context, row, "staged", { stageIdentity: filesystemIdentity(written), stageVersion: version(written) });
  crashAt("before_link");

  // Last admission: Sync, date policy, absence, scope and directories again.
  let last: Admitted;
  try {
    last = await admit(context, command);
    if (last.chain !== admitted.chain || last.target !== admitted.target || last.writeTarget !== admitted.writeTarget) {
      throw refused("publication_directory_changed", "The publication directory changed before the link.");
    }
    if (control.cancelled()) throw overdue();
  } catch (error) {
    const reason = error instanceof McpError && typeof error.details?.reasonCode === "string" ? error.details.reasonCode : "publication_not_started";
    row = advance(context, row, "link_refused", { reason });
    await settle(context, row);
    throw error;
  }
  row = advance(context, row, "linking");
  await pauseAt("before_exchange");
  crashAt("linking_recorded");
  try {
    await link(stage, last.writeTarget);
  } catch (error) {
    // A failed link names nothing new: our file still has exactly one name.
    const own = lstatSync(stage, { bigint: true, throwIfNoEntry: false });
    if (own && filesystemIdentity(own) === row.stageIdentity && own.nlink === 1n) {
      const code = errno(error);
      const reason = code === "EEXIST" ? "headless_create_target_exists" : code === "EXDEV" ? "publication_requires_same_volume"
        : "publication_link_failed";
      return settle(context, advance(context, row, "link_refused", { reason }));
    }
    return settle(context, row);
  }
  await pauseAt("after_exchange");
  row = advance(context, row, "linked");
  crashAt("after_link");
  if (process.platform !== "win32") {
    // Durability of the new name. Directories cannot be synced on Windows.
    // A directory moved away since the link is reported by the verification.
    const directory = await open(path.dirname(last.writeTarget), "r").catch(error => {
      if (errno(error) === "ENOENT" || errno(error) === "ENOTDIR") return undefined;
      throw error;
    });
    if (directory) try { await directory.sync(); } finally { await directory.close(); }
  }
  return settle(context, row);
}

/** Status: settle a recorded creation without any new effect. With `fence`, a
 * missing record is fenced as never started, so no late worker can start it. */
async function reconcile(context: FilesystemWriteWorkerContext, id: string, fence: boolean): Promise<NoteCreationResult> {
  const row = journalOf(context).transaction(tx => tx.creation(id));
  if (row) {
    const recorded = await settle(context, row);
    if (recorded.state !== "absent") return recorded;
  }
  if (!fence) return { operationId: id, state: "absent" };
  journalOf(context).transaction(tx => tx.insertCreation({ id, path: "", afterSha256: id, stageName: "create-" + randomUUID() + ".tmp",
    state: "settled", chain: null, verdict: VERDICT.notPublished, reason: "publication_not_started" }));
  return { operationId: id, state: "settled", verdict: VERDICT.notPublished, reason: "publication_not_started" };
}

export async function runNoteCreation(context: FilesystemWriteWorkerContext,
  command: Extract<FilesystemWriteCommand, { kind: "create-note" | "reconcile-note-create" }>, control: Control) {
  if (!/^[a-f0-9]{64}$/u.test(command.operationId)) throw refused("headless_markdown_plan_changed", "Invalid creation identifier.");
  if (command.kind === "reconcile-note-create") return reconcile(context, command.operationId, command.fence);
  if (!(command.bytes instanceof Uint8Array)) throw refused("headless_markdown_plan_changed", "Invalid creation bytes.");
  const result = await create(context, command, control);
  await pauseAt("after_receipt");
  return result;
}


/**
 * Startup check of a creation configuration, before the server accepts any
 * plan: the staging directory is outside the vault, the protection is
 * available, and every existing allowed directory is on the staging volume.
 * Throws an explicit refusal.
 */
export async function checkNoteCreationConfiguration(context: Pick<FilesystemWriteWorkerContext, "root" | "binding">,
  creation: NoteCreationContext) {
  assertProtectionAvailable(creation.protection);
  const grants = new Map<string, string | undefined>();
  for (const prefix of creation.prefixes) {
    grants.set(prefix, await resolveUniqueVaultDiskPath(context.root, prefix, { directoryAliases: true }).catch(() => undefined));
  }
  const staging = stagingDirectory(context, creation.staging, [...grants.values()].filter((directory): directory is string => directory !== undefined));
  for (const [prefix, directory] of grants) {
    // A missing directory is checked before each creation; a mount cannot be missing.
    if (directory || creation.protection === "linux-mount") {
      publicationSite(creation.protection, context.root, directory ?? path.join(context.root, prefix), prefix, staging);
    }
  }
}
