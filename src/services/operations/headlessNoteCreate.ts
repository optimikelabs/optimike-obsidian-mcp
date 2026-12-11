import { createHash, randomUUID } from "node:crypto";
import { constants, existsSync, lstatSync, mkdirSync, writeFileSync, type BigIntStats } from "node:fs";
import { link, lstat, open, readdir, readFile, unlink } from "node:fs/promises";
import path from "node:path";
import { BaseErrorCode, McpError } from "../../types-global/errors.js";
import { readHeadlessSyncWriteVerdict, syncReceiptAdmitsSeal } from "../upstreamSyncReceipt.js";
import { findSiblingPathCollisions, resolveUniqueVaultDiskPath, uniqueVaultDiskName, vaultDirectoryName } from "../vaultPathIdentity.js";
import { operationDigest } from "./contract.js";
import { readVaultDatePolicy, stampSealedDates, type StampedDates } from "./filesystemDatePolicy.js";
import { prepareCreation } from "./headlessReplacePublication.js";
import { DATED_ATTEMPT_STOPPED } from "./filesystemWriteEffect.js";
import { assertVaultBinding, filesystemIdentity } from "./filesystemVaultIdentity.js";
import { assertProtectionAvailable, publicationSite, stagingVisibleThroughMounts, within } from "./headlessCreateProtection.js";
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
  /** Nothing was linked, and the private file this worker wrote, if any, has
   * no name left on its volume (kernel link count 0 after its removal). Says
   * nothing about any other change in the vault. */
  notPublished: "not_published",
  /** Linked, then the note or one of its directories moved: never committed. */
  moved: "moved",
  /** Linked, then the note changed before verification: never committed. */
  modified: "modified",
  /** Linked next to a name with the same identity for Obsidian. */
  collision: "collision",
  /** The link may have happened, but the note cannot be found as ours. */
  unconfirmed: "unconfirmed",
  /** The private file, which holds the sealed bytes, still exists where this
   * worker cannot remove it, possibly in the vault: never committed. */
  leftBehind: "private_file_left",
} as const;

export const SYNC_RUNNING_RETRY = "headless_markdown_sync_running_retry";
const CLEANUP_PENDING = "publication_private_cleanup_pending";
const ALLOWED_UNRESOLVED = "headless_create_allowed_directory_unresolved";
/** Before any link, the file under the private name is not ours alone. */
const UNEXPECTED = "publication_private_file_unexpected";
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
const reasonCode = (error: unknown) => error instanceof McpError && typeof error.details?.reasonCode === "string"
  ? error.details.reasonCode : "publication_not_started";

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
 * before it is created and before every write in it, so nothing is ever made
 * in the vault: not a link or junction itself, not under the vault root nor
 * under an allowed directory `grants`, compared by device and inode, which
 * also covers a mount source and any other name of it, and on Linux not shown
 * inside the vault by another mount.
 */
export function stagingDirectory(context: Pick<FilesystemWriteWorkerContext, "root" | "binding">, staging: string,
  grants: readonly string[], create = true) {
  const invalid = () => refused("headless_create_staging_invalid",
    "The staging directory must be an ordinary directory outside the vault and outside every allowed directory's source.",
    BaseErrorCode.CONFIGURATION_ERROR);
  const rawStaging = path.resolve(staging);
  const rawStat = lstatSync(rawStaging, { bigint: true, throwIfNoEntry: false });
  if (rawStat && !rawStat.isDirectory()) throw invalid();
  let base: string;
  try { base = filesystemJournalPath(context.root, rawStaging); } catch { throw invalid(); }
  let baseStat = lstatSync(base, { bigint: true, throwIfNoEntry: false });
  if (baseStat && !baseStat.isDirectory()) throw invalid();
  if (!baseStat) {
    if (!create) throw invalid();
    // Never mkdir recursively through missing or replaceable parents: the
    // immediate parent must already exist as an ordinary directory.
    const baseParent = path.dirname(base);
    const parentStat = lstatSync(baseParent, { bigint: true, throwIfNoEntry: false });
    if (!parentStat?.isDirectory() || filesystemJournalPath(context.root, baseParent) !== baseParent) throw invalid();
    if ([context.root, ...grants].some(place => within(base, place))
      || stagingVisibleThroughMounts(context.root, base)) throw invalid();
    try { mkdirSync(base, { mode: 0o700 }); } catch (error) {
      if (errno(error) !== "EEXIST") throw invalid();
    }
    baseStat = lstatSync(base, { bigint: true, throwIfNoEntry: false });
    if (!baseStat?.isDirectory() || filesystemJournalPath(context.root, base) !== base) throw invalid();
  }
  const baseIdentity = filesystemIdentity(baseStat);
  const directory = path.join(base, context.binding);
  const forbidden = () => [context.root, ...grants].some(place => within(directory, place))
    || stagingVisibleThroughMounts(context.root, directory);
  const existing = lstatSync(directory, { bigint: true, throwIfNoEntry: false });
  if ((existing && !existing.isDirectory()) || forbidden()) throw invalid();
  // Made only at startup (`create = true`), non-recursively, after confirming
  // the parent directory still has the same identity and is not a link.
  if (!existing) {
    if (!create) throw invalid();
    const recheckBase = lstatSync(base, { bigint: true, throwIfNoEntry: false });
    if (!recheckBase?.isDirectory() || filesystemIdentity(recheckBase) !== baseIdentity) throw invalid();
    try { mkdirSync(directory, { mode: 0o700 }); } catch (error) {
      if (errno(error) !== "EEXIST") throw invalid();
    }
  }
  if (filesystemJournalPath(context.root, directory) !== directory || !lstatSync(directory, { throwIfNoEntry: false })?.isDirectory() || forbidden()) throw invalid();
  return directory;
}

/**
 * Each configured allowed directory as the vault names it, or undefined when
 * it does not exist. Any other failure refuses: an allowed directory that
 * cannot be resolved to one directory (two names Obsidian cannot tell apart,
 * a link, an unreadable parent) cannot be checked against the staging directory.
 */
async function resolveGrants(root: string, prefixes: readonly string[]) {
  const grants = new Map<string, string | undefined>();
  for (const prefix of prefixes) {
    grants.set(prefix, await resolveUniqueVaultDiskPath(root, prefix, { directoryAliases: true }).catch(error => {
      if (error instanceof McpError && error.code === BaseErrorCode.NOT_FOUND) return undefined;
      throw refused(ALLOWED_UNRESOLVED, "An allowed directory cannot be resolved to a single directory of the vault, so the staging directory cannot be checked against it.",
        BaseErrorCode.CONFIGURATION_ERROR);
    }));
  }
  return grants;
}
const present = (grants: Map<string, string | undefined>) => [...grants.values()].filter((directory): directory is string => directory !== undefined);

/** Every allowed directory that exists, as the vault names it. */
async function allowedDirectories(context: FilesystemWriteWorkerContext) {
  return present(await resolveGrants(context.root, creationContext(context).prefixes));
}

/** The private directory, checked just before a write or removal (never creates it at runtime). */
async function checkedStaging(context: FilesystemWriteWorkerContext) {
  return stagingDirectory(context, creationContext(context).staging, await allowedDirectories(context), false);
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
  return (await readVaultDatePolicy(root)).digest;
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
  const resolved = await resolveGrants(context.root, creation.prefixes);
  const grants = present(resolved);
  for (const [prefix, directory] of resolved) {
    if (directory && (parent === directory || parent.startsWith(directory + path.sep))
      && (!grant || directory.length > grant.directory.length)) grant = { directory, prefix };
  }
  if (!grant) throw refused(PUBLICATION_SCOPE, PUBLICATION_SCOPE_MESSAGE, BaseErrorCode.FORBIDDEN);
  const site = publicationSite(creation.protection, context.root, grant.directory, grant.prefix,
    stagingDirectory(context, creation.staging, grants, false));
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

// Never follows a link and never waits on a special file put in its place.
const READ_NOTE = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

/**
 * Remove the private file only if it is still the one this worker created,
 * and only from the private directory as checked just before. Before any
 * link (`unlinked`), or without a recorded identity, it must also have no
 * other name: removing this one would hide a second name, possibly in the vault.
 *
 * The file is opened first and its link count read on that descriptor after
 * the removal. Before any link, `removed` is a kernel proof about this file:
 * it had one name, in the private directory, and now has none on its volume
 * (link count 0), so no name of it is in the vault and none can be made
 * again. `named`: the private name is gone but the file still has another
 * name, made by someone else, possibly in the vault.
 */
async function removePrivate(context: FilesystemWriteWorkerContext, stage: string,
  identity: string | null, unlinked: boolean): Promise<"removed" | "named" | "absent" | "kept" | "pending"> {
  let entry: BigIntStats;
  try { entry = await lstat(stage, { bigint: true }); } catch (error) {
    if (errno(error) === "ENOENT") return "absent";
    return "pending";
  }
  const alone = unlinked || identity === null;
  if (!entry.isFile() || (identity !== null && filesystemIdentity(entry) !== identity)
    || (alone && entry.nlink !== 1n)) return "kept";
  if (await checkedStaging(context).catch(() => undefined) !== path.dirname(stage)) return "pending";
  let file;
  try { file = await open(stage, READ_NOTE); } catch (error) {
    return errno(error) === "ENOENT" ? "absent" : "pending";
  }
  try {
    const opened = await file.stat({ bigint: true });
    // Another file under the private name since the lstat: decide again later.
    if (!opened.isFile() || filesystemIdentity(opened) !== filesystemIdentity(entry)) return "pending";
    let gone = false;
    try { await unlink(stage); } catch (error) {
      if (errno(error) !== "ENOENT") return "pending";
      gone = true;
    }
    const after = await file.stat({ bigint: true });
    if (!alone) return gone ? "absent" : "removed";
    return after.nlink === 0n ? "removed" : "named";
  } finally { await file.close(); }
}

type Verdict = { verdict: string; reason: string | null };
const MISSING = "missing";
/** The private file, which holds the sealed bytes, was found in the vault. */
const IN_VAULT = "publication_private_file_in_vault";
/** The note has another name that this worker could not remove: its private file, moved away. */
const NOT_REMOVED = "publication_private_file_not_removed";
/** Before any link, the private file was given another name before this worker removed its private name. */
const OTHER_NAME = "publication_private_file_other_name";
/** Stopped before the private file's identity was recorded: where that file is cannot be proven. */
const UNIDENTIFIED = "publication_private_file_unidentified";
/** The kernel counts a name of the note's file that the server could not
 * account for (outside the vault, through a symbolic link, or missed by the
 * vault walk): never `committed`, never "moved". */
const UNACCOUNTED = "publication_other_name_unaccounted";
const DIRECTORY_MOVED = "publication_directory_moved";

/** The vault could not be searched in full: nothing is concluded from it. */
const SEARCH_INCOMPLETE = "publication_private_file_search_incomplete";
class SearchIncomplete extends Error {}

const MAX_SEALED_SCAN_BYTES = 16 * 1024 * 1024;
/**
 * `matchByIdentity`: also match by filesystem identity (device + inode) only,
 * never by content: a file with the same bytes is not another name of ours.
 * `matchByIdentityAndContent`: also match by sealed content, but only for a
 * creation whose private file identity was never recorded (a copy is never
 * the private file once its identity is known).
 */
type VaultSearchOptions = { matchByIdentityAndContent?: boolean; matchByIdentity?: boolean; excludeTargetPath?: boolean };

/**
 * List ordinary files anywhere in the vault without following symbolic links.
 * ANY directory read failure (including ENOENT or ENOTDIR caused by a
 * concurrent rename) makes the search incomplete: never conclude "absent".
 */
async function listVaultFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  const pending = [root];
  for (let directory = pending.pop(); directory !== undefined; directory = pending.pop()) {
    let entries;
    try { entries = await readdir(directory, { withFileTypes: true }); } catch {
      throw new SearchIncomplete();
    }
    for (const entry of entries) {
      const full = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) pending.push(full);
      else if (entry.isFile()) files.push(full);
      else {
        // Filesystems reporting DT_UNKNOWN: resolve entry kind with lstat without following links.
        const stat = await lstat(full, { bigint: true }).catch(() => { throw new SearchIncomplete(); });
        if (stat.isSymbolicLink()) continue;
        if (stat.isDirectory()) pending.push(full);
        else if (stat.isFile()) files.push(full);
      }
    }
  }
  return files.sort();
}

type PrivateFile = NonNullable<NoteCreationResult["privateFile"]>;
/**
 * The private file left in the vault, if any: its vault path and SHA-256.
 * When `matchByIdentityAndContent` is true, searches by exact private name,
 * by filesystem identity (device + inode), AND by sealed content SHA-256 so a
 * renamed or hard-linked private file is never missed. Any ENOENT/ENOTDIR/I/O
 * error during traversal or inspection throws SearchIncomplete.
 */
async function privateFileInVault(
  context: FilesystemWriteWorkerContext,
  row: NoteCreation,
  options: VaultSearchOptions = {},
): Promise<PrivateFile | undefined> {
  const { matchByIdentityAndContent = false, matchByIdentity = matchByIdentityAndContent, excludeTargetPath = false } = options;
  const files = await listVaultFiles(context.root);
  let byIdentity: PrivateFile | undefined;
  let byContent: PrivateFile | undefined;
  let atTargetPath: PrivateFile | undefined;
  const incomplete = (): never => { throw new SearchIncomplete(); };

  for (const filename of files) {
    const basename = path.basename(filename);
    const rel = path.relative(context.root, filename).split(path.sep).join("/");
    const nameMatches = basename === row.stageName;
    if (!matchByIdentity && !nameMatches) continue;
    if (excludeTargetPath && !nameMatches && rel === row.path) continue;
    // lstat, then verify the same file once opened: Windows has no O_NOFOLLOW.
    const entry = await lstat(filename, { bigint: true }).catch(incomplete);
    if (!entry.isFile()) continue;
    const identityMatches = row.stageIdentity !== null && filesystemIdentity(entry) === row.stageIdentity;
    // Once the private file's identity is recorded, only that identity ties a
    // vault file to it: a file with its name or its bytes and another inode is
    // a copy, never the private file.
    if (row.stageIdentity !== null && !identityMatches) continue;
    if (!nameMatches && !identityMatches && !matchByIdentityAndContent) continue;
    if (!nameMatches && !identityMatches && entry.size > BigInt(MAX_SEALED_SCAN_BYTES)) continue;
    const file = await open(filename, READ_NOTE).catch(incomplete);
    let digest: string;
    try {
      const opened = await file.stat({ bigint: true }).catch(incomplete);
      if (!opened.isFile() || filesystemIdentity(opened) !== filesystemIdentity(entry)) throw new SearchIncomplete();
      const bytes = await file.readFile().catch(incomplete);
      digest = sha256(bytes);
    } finally { await file.close(); }
    const contentMatches = matchByIdentityAndContent && row.stageIdentity === null && digest === row.afterSha256;
    if (nameMatches) return { name: row.stageName, path: rel, sha256: digest };
    if (identityMatches || contentMatches) {
      const hit: PrivateFile = { name: row.stageName, path: rel, sha256: digest };
      // Another name of the file itself comes before a file that only has its bytes.
      if (rel !== row.path) {
        if (identityMatches) byIdentity ??= hit;
        else byContent ??= hit;
      } else if (!excludeTargetPath && !atTargetPath) atTargetPath = hit;
    }
  }
  return byIdentity ?? byContent ?? atTargetPath;
}
type VaultName = { path: string; sha256: string; nlink: bigint };
/**
 * Every vault name of the note's file found by identity (device + inode), with
 * the link count read on its opened descriptor. Never by name or content. The
 * walk is not a snapshot: it can miss a name, so its result only ever lowers
 * an answer (never `committed` from it). Throws SearchIncomplete.
 */
async function vaultNames(context: FilesystemWriteWorkerContext, row: NoteCreation): Promise<VaultName[]> {
  if (row.stageIdentity === null) return [];
  const incomplete = (): never => { throw new SearchIncomplete(); };
  const names: VaultName[] = [];
  for (const filename of await listVaultFiles(context.root)) {
    const entry = await lstat(filename, { bigint: true }).catch(incomplete);
    if (!entry.isFile() || filesystemIdentity(entry) !== row.stageIdentity) continue;
    const file = await open(filename, READ_NOTE).catch(incomplete);
    try {
      const opened = await file.stat({ bigint: true }).catch(incomplete);
      if (!opened.isFile() || filesystemIdentity(opened) !== row.stageIdentity) throw new SearchIncomplete();
      names.push({ path: path.relative(context.root, filename).split(path.sep).join("/"),
        sha256: sha256(await file.readFile().catch(incomplete)), nlink: opened.nlink });
    } finally { await file.close(); }
  }
  return names;
}

/** The link count of the private file under its private name, identity checked; 0 when that name does not hold it. */
async function privateLinks(row: NoteCreation, stage: string | undefined) {
  if (!stage || row.stageIdentity === null) return 0n;
  const entry = await lstat(stage, { bigint: true }).catch(error => {
    if (errno(error) === "ENOENT") return undefined;
    throw error;
  });
  return entry?.isFile() && filesystemIdentity(entry) === row.stageIdentity ? entry.nlink : 0n;
}

/**
 * The note left its sealed path. "Published, then moved" only when the kernel
 * count is fully accounted for: the identity search finds the note's file
 * under exactly one other vault path, and its link count (read on that name's
 * descriptor, and again on the private name if it still holds the file)
 * equals that path plus the private name. Otherwise the publication is
 * unconfirmed, never a success.
 */
async function movedOrUnaccounted(context: FilesystemWriteWorkerContext, row: NoteCreation, stage: string | undefined,
  privateBefore: bigint): Promise<Verdict> {
  const names = await vaultNames(context, row);
  const privateAfter = await privateLinks(row, stage);
  const privateNamed = privateAfter > 0n ? 1n : 0n;
  const expected = 1n + privateNamed;
  if (names.length === 1 && names[0]!.path !== row.path && names[0]!.nlink === expected
    && privateAfter === privateBefore && (privateNamed === 0n || privateAfter === expected)) {
    return { verdict: VERDICT.moved, reason: "publication_moved_after_create" };
  }
  if (!names.length && privateBefore <= 1n && privateAfter <= 1n) {
    // No other name of the file is known to exist: removed (or replaced) after the link.
    return { verdict: VERDICT.unconfirmed, reason: "publication_removed_or_replaced" };
  }
  return { verdict: VERDICT.unconfirmed, reason: UNACCOUNTED };
}

/**
 * The one check of a published note, run after the link and again before any
 * `committed`: under its recorded path, the file we linked (device and inode),
 * the sealed bytes (size, time and SHA-256, read through the note's own name),
 * the recorded directories, and no sibling that Obsidian cannot tell apart.
 * Opens the note for reading only. `missing`: our file is not under this name.
 */
async function checkPublished(context: FilesystemWriteWorkerContext, row: NoteCreation): Promise<(Verdict & { links?: bigint }) | typeof MISSING> {
  const target = path.join(context.root, ...row.path.split("/"));
  const parent = path.dirname(target);
  const ours = (entry?: BigIntStats) => Boolean(entry?.isFile() && row.stageIdentity && filesystemIdentity(entry) === row.stageIdentity);
  if (!ours(lstatSync(target, { bigint: true, throwIfNoEntry: false }))) return MISSING;
  let file;
  try { file = await open(target, READ_NOTE); } catch (error) {
    if (["ENOENT", "ENOTDIR", "ELOOP", "EISDIR"].includes(errno(error) ?? "")) return MISSING;
    throw error;
  }
  let opened: bigint;
  try {
    const before = await file.stat({ bigint: true });
    if (!ours(before)) return MISSING;
    const bytes = await file.readFile();
    const after = await file.stat({ bigint: true });
    if (version(before) !== row.stageVersion || version(after) !== row.stageVersion || sha256(bytes) !== row.afterSha256) {
      return { verdict: VERDICT.modified, reason: "publication_modified_before_verification" };
    }
    opened = after.nlink;
  } finally { await file.close(); }
  // After the read: the name still holds our file, in the same directories.
  const named = lstatSync(target, { bigint: true, throwIfNoEntry: false });
  if (!ours(named)) return MISSING;
  // The kernel link count of the note's file, read on its opened descriptor
  // and on the note path; -1 when the two reads disagree.
  const links = opened === named!.nlink ? opened : -1n;
  if (directoryChain(context.root, parent) !== row.chain) return { verdict: VERDICT.moved, reason: DIRECTORY_MOVED, links };
  if (collides(await readdir(parent), path.basename(target))) return { verdict: VERDICT.collision, reason: "publication_name_collision" };
  return { verdict: VERDICT.committed, reason: null, links };
}

/** A name of the note's file that the server cannot account for: in the vault
 * (other than the note's path), the private file in the vault; otherwise the
 * creation is unconfirmed. */
async function otherNameVerdict(context: FilesystemWriteWorkerContext, row: NoteCreation): Promise<Verdict> {
  if (await privateFileInVault(context, row, { matchByIdentity: true, excludeTargetPath: true })) {
    return { verdict: VERDICT.leftBehind, reason: IN_VAULT };
  }
  return { verdict: VERDICT.unconfirmed, reason: UNACCOUNTED };
}

/** The verdict of a creation whose link may have run. */
async function verify(context: FilesystemWriteWorkerContext, row: NoteCreation, stage: string): Promise<Verdict> {
  const unconfirmed = (reason: string) => ({ verdict: VERDICT.unconfirmed, reason });
  const own = await lstat(stage, { bigint: true }).catch(error => {
    if (errno(error) === "ENOENT") return undefined;
    throw error;
  });
  if (!own || !row.stageIdentity || filesystemIdentity(own) !== row.stageIdentity) {
    if (await privateFileInVault(context, row, { matchByIdentityAndContent: true, excludeTargetPath: true })) {
      return { verdict: VERDICT.leftBehind, reason: IN_VAULT };
    }
    return unconfirmed("publication_private_file_missing");
  }
  const published = await checkPublished(context, row);
  if (published !== MISSING) {
    // "Published, then moved" with its directory only when the kernel counts
    // the note and the private name, and nothing else.
    if (published.reason === DIRECTORY_MOVED && !(published.links === 2n && own.nlink === 2n)) {
      return otherNameVerdict(context, row);
    }
    return { verdict: published.verdict, reason: published.reason };
  }
  // A second name of our file exists elsewhere: the private file given a name
  // in the vault, or the note published, then moved. While the link is only
  // recorded as started (`linking`), nothing proves a publication: any name of
  // the file in the vault, under any name, is the private file in the vault,
  // and a name elsewhere is unconfirmed, never "moved".
  if (own.nlink >= 2n) {
    if (row.state === "linking") {
      if (await privateFileInVault(context, row, { matchByIdentity: true, excludeTargetPath: true })) {
        return { verdict: VERDICT.leftBehind, reason: IN_VAULT };
      }
      return unconfirmed("publication_unconfirmed");
    }
    // Linked: the private name in the vault is the private file left there.
    if (await privateFileInVault(context, row)) return { verdict: VERDICT.leftBehind, reason: IN_VAULT };
    return movedOrUnaccounted(context, row, stage, own.nlink);
  }
  return unconfirmed(row.state === "linking" ? "publication_unconfirmed" : "publication_removed_or_replaced");
}

/** After the private cleanup: the same check, before the verdict is final.
 * `committed` only when the kernel counts exactly one name of the note's file
 * (see checkPublished). Any other name is then searched for in the vault by
 * identity, only to report it: the private file in the vault, the private file
 * moved away with its directory, or a name the server cannot account for. */
async function finalVerdict(context: FilesystemWriteWorkerContext, row: NoteCreation,
  removal: "removed" | "named" | "absent" | "kept", stage: string | undefined): Promise<Verdict> {
  if (row.verdict !== VERDICT.committed) return { verdict: row.verdict!, reason: row.reason };
  const published = await checkPublished(context, row);
  // Verified at its sealed path before the cleanup, then gone from it.
  if (published === MISSING) return movedOrUnaccounted(context, row, stage, await privateLinks(row, stage));
  // `committed`, or "published, then moved" with its directory, only on a
  // kernel proof that the note's file has exactly one name: link count 1 on
  // its opened descriptor and on the note path, identity checked. Any other
  // name, wherever it is, is never `committed` nor a plain move.
  const oneName = published.links === 1n;
  if (published.verdict === VERDICT.committed && oneName) return { verdict: VERDICT.committed, reason: null };
  if (published.verdict !== VERDICT.committed && (published.reason !== DIRECTORY_MOVED || oneName)) {
    return { verdict: published.verdict, reason: published.reason };
  }
  // Another name of the note's file in the vault, other than the note's own
  // path, is the private file in the vault.
  if (await privateFileInVault(context, row, { matchByIdentity: true, excludeTargetPath: true })) {
    return { verdict: VERDICT.leftBehind, reason: IN_VAULT };
  }
  // The private name was moved away before this worker could remove it.
  if (removal !== "removed") return { verdict: VERDICT.leftBehind, reason: NOT_REMOVED };
  // A name the vault walk did not find: outside the vault, through a symbolic
  // link, or missed by the walk (it is not a snapshot).
  return { verdict: VERDICT.unconfirmed, reason: UNACCOUNTED };
}

/** What was left behind, for a creation settled with a private file left. */
async function leftBehind(context: FilesystemWriteWorkerContext, row: NoteCreation): Promise<PrivateFile | undefined> {
  if (row.reason === UNACCOUNTED) {
    // Another vault name of the note's file than its sealed path, found by
    // identity (first in path order), or no proof at all.
    const [found] = (await vaultNames(context, row)).filter(name => name.path !== row.path)
      .sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    return found && { name: row.stageName, path: found.path, sha256: found.sha256 };
  }
  if (row.reason !== IN_VAULT && row.reason !== NOT_REMOVED && row.reason !== OTHER_NAME) return undefined;
  return await privateFileInVault(context, row, { matchByIdentityAndContent: row.reason !== NOT_REMOVED, excludeTargetPath: false })
    ?? { name: row.stageName, path: null, sha256: row.afterSha256 };
}

/**
 * Drive one recorded creation to its end, from whatever state a crash left.
 * Idempotent: every step is a compare-and-set on the journal, and only the
 * private file is ever removed.
 */
async function settle(context: FilesystemWriteWorkerContext, row: NoteCreation): Promise<NoteCreationResult> {
  try { return await settleRow(context, row); } catch (error) {
    if (!(error instanceof SearchIncomplete)) throw error;
    // The vault could not be searched in full: the creation stays unknown, and
    // a later status searches again from the recorded state.
    return { operationId: row.id, state: "pending", reason: SEARCH_INCOMPLETE };
  }
}

async function settleRow(context: FilesystemWriteWorkerContext, row: NoteCreation): Promise<NoteCreationResult> {
  const result = async (current: NoteCreation): Promise<NoteCreationResult> => {
    if (current.state !== "settled") return { operationId: current.id, state: "pending", reason: CLEANUP_PENDING };
    const privateFile = await leftBehind(context, current);
    return { operationId: current.id, state: "settled", verdict: current.verdict!,
      ...(current.reason ? { reason: current.reason } : {}), ...(privateFile ? { privateFile } : {}) };
  };
  if (row.state === "settled") return result(row);
  // Check staging without creating it; distinguish a moved/absent binding
  // directory from a hijacked symlink/invalid staging parent.
  let stageDir: string | undefined;
  let stagingInvalid = false;
  try { stageDir = await checkedStaging(context); } catch {
    const rawBase = path.resolve(creationContext(context).staging);
    const rawDir = path.join(rawBase, context.binding);
    const baseStat = lstatSync(rawBase, { throwIfNoEntry: false });
    const dirStat = lstatSync(rawDir, { throwIfNoEntry: false });
    stagingInvalid = !baseStat?.isDirectory() || Boolean(dirStat);
  }
  const stage = stageDir ? path.join(stageDir, row.stageName) : undefined;
  if (row.state === "intent" || row.state === "staged" || row.state === "link_refused") {
    // No link ran. `not_published` needs a kernel proof about this worker's
    // own file: the recorded file, removed from the private directory, has
    // no name left (link count 0 on its open descriptor). A vault walk is
    // never that proof: it is not a snapshot, and a file moved from a
    // directory not yet read to one already read is never seen (A4). Without
    // the proof the answer is `failed` or unknown; the walk only reports
    // where the private file was seen, when it is.
    const removal = stage ? await removePrivate(context, stage, row.stageIdentity, true) : "absent";
    if (removal === "pending") return result(row);
    if (removal === "removed" && row.stageIdentity !== null) {
      const dated = journalOf(context).transaction(tx => tx.appliedDates(row.id)) !== undefined;
      if (row.state === "link_refused" && row.reason === SYNC_RUNNING_RETRY && !dated) {
        // Sync started after the first admission: nothing was linked and the
        // private file has no name left. An undated record is withdrawn so that the
        // same plan can run again, as when the first admission sees Sync running.
        journalOf(context).transaction(tx => tx.withdrawCreation(row.id, "link_refused"));
        return { operationId: row.id, state: "absent" };
      }
      // A plan is dated once: a dated creation stopped before its link is refused, to plan again.
      return result(advance(context, row, "settled", { verdict: VERDICT.notPublished,
        reason: row.state !== "link_refused" ? "publication_not_started" : row.reason === SYNC_RUNNING_RETRY ? DATED_ATTEMPT_STOPPED : row.reason }));
    }
    if (await privateFileInVault(context, row, { matchByIdentityAndContent: true, excludeTargetPath: false })) {
      row = advance(context, row, "verified", { verdict: VERDICT.leftBehind, reason: IN_VAULT });
    } else if (!stage && stagingInvalid) {
      return { operationId: row.id, state: "pending", reason: "headless_create_staging_invalid" };
    } else if (removal === "kept") {
      // Our private file has a second name although no link was recorded.
      row = advance(context, row, "verified", { verdict: VERDICT.unconfirmed, reason: UNEXPECTED });
    } else if (removal === "named") {
      // Another name of our private file was made before its removal: it may be in the vault.
      row = advance(context, row, "verified", { verdict: VERDICT.leftBehind, reason: OTHER_NAME });
    } else if (row.stageIdentity === null) {
      // Stopped before the private file was identified: nothing proves where it is.
      row = advance(context, row, "verified", { verdict: VERDICT.unconfirmed, reason: UNIDENTIFIED });
    } else {
      // The private file left the private directory: nothing proves it is not in the vault.
      row = advance(context, row, "verified", { verdict: VERDICT.unconfirmed, reason: "publication_private_file_missing" });
    }
  }
  if (row.state === "linking" || row.state === "linked") {
    if (!stage) {
      if (await privateFileInVault(context, row, { matchByIdentityAndContent: true, excludeTargetPath: true })) {
        row = advance(context, row, "verified", { verdict: VERDICT.leftBehind, reason: IN_VAULT });
      } else if (stagingInvalid) {
        return { operationId: row.id, state: "pending", reason: "headless_create_staging_invalid" };
      } else {
        row = advance(context, row, "verified", { verdict: VERDICT.unconfirmed, reason: "publication_private_file_missing" });
      }
    } else {
      const { verdict, reason } = await verify(context, row, stage);
      row = advance(context, row, "verified", { verdict, reason });
    }
    crashAt("after_verdict");
  }
  // `verified`: only the private cleanup remains before the verdict is final.
  // A file that was not ours alone before any link is kept, as the answer says.
  await pauseAt("publish_before_clear");
  const removal = stage ? await removePrivate(context, stage, row.stageIdentity, row.reason === UNEXPECTED) : "absent";
  if (removal === "pending") return result(row);
  crashAt("after_cleanup");
  // `kept` is an unrelated file under the private name: finalVerdict looks for ours.
  return result(advance(context, row, "settled", await finalVerdict(context, row, removal, stage)));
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
  const admitted = await admit(context, command);
  if (control.cancelled()) throw overdue();
  // The dates of the attempt that publishes: taken now, under the lock, after every check but the save journal. From
  // here the plan is dated once: its intent records them, so it never starts again with other dates.
  let stamped: StampedDates | undefined;
  if (command.dates) {
    const dated = stampSealedDates(await readVaultDatePolicy(context.root), command.dates, command.relativePath,
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(command.bytes), undefined, Date.now());
    if ("refusal" in dated) throw refused("headless_markdown_seal_" + dated.refusal, "The sealed plan cannot be dated now.");
    stamped = dated;
    command = { ...command, bytes: Buffer.from(dated.content, "utf8") };
  }
  if (command.saveJournal) {
    prepareCreation(command.saveJournal, context.root, command.relativePath, command.bytes, journalOf(context).refusedPreparations());
    if (process.env.NODE_ENV === "test" && process.env.OPTIMIKE_TEST_R3_CRASH === "after_prepare") process.kill(process.pid, "SIGKILL");
  }
  const after = sha256(command.bytes);
  await pauseAt("before_intent");
  crashAt("before_intent");
  const stageName = "create-" + randomUUID() + ".tmp";
  // The disk spelling: an existing parent may be named in NFD or with an NBSP.
  const recorded = path.relative(context.root, admitted.target).split(path.sep).join("/");
  journalOf(context).transaction(tx => {
    tx.insertCreation({ id: command.operationId, path: recorded, afterSha256: after, stageName, state: "intent",
      chain: admitted.chain, verdict: null, reason: null });
    if (stamped) tx.recordDates(command.operationId, stamped);
  });
  let row = journalOf(context).transaction(tx => tx.creation(command.operationId))!;
  await pauseAt("after_intent");
  crashAt("after_intent");

  // Just before the private write: the private directory, checked again.
  let directory: string;
  try { directory = await checkedStaging(context); } catch (error) {
    // The private file was never opened: nothing was written for this creation.
    advance(context, row, "settled", { verdict: VERDICT.notPublished, reason: reasonCode(error) });
    throw error;
  }
  const stage = path.join(directory, stageName);
  const file = await open(stage, "wx", 0o600);
  let created: BigIntStats;
  try {
    created = await file.stat({ bigint: true });
    // Persist the private file's filesystem identity as soon as it is created
    // so status can find it by device+inode even if a crash or hijack happens mid-write.
    row = advance(context, row, "intent", { stageIdentity: filesystemIdentity(created) });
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
  // last handle closes. Nothing else writes in the staging directory. The file
  // must be under the private directory as checked before and still now:
  // otherwise status looks for it in the vault.
  const written = await lstat(stage, { bigint: true }).catch(() => undefined);
  if (!written?.isFile() || written.nlink !== 1n || filesystemIdentity(written) !== filesystemIdentity(created)
    || written.size !== BigInt(command.bytes.byteLength) || await checkedStaging(context).catch(() => undefined) !== directory) {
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
    row = advance(context, row, "link_refused", { reason: reasonCode(error) });
    await settle(context, row);
    throw error;
  }
  row = advance(context, row, "linking");
  await pauseAt("before_exchange");
  crashAt("linking_recorded");
  // Just before the link: the private directory, checked again, and in it the
  // file as written, still with that one name. A file replaced or given a
  // second name since is never linked; status then looks for it in the vault.
  const unchanged = await checkedStaging(context).then(current => current === directory, () => false);
  if (!unchanged) return settle(context, advance(context, row, "link_refused", { reason: "headless_create_staging_invalid" }));
  const ready = await lstat(stage, { bigint: true }).catch(() => undefined);
  if (!ready?.isFile() || ready.nlink !== 1n || filesystemIdentity(ready) !== row.stageIdentity || version(ready) !== row.stageVersion) {
    return settle(context, advance(context, row, "link_refused", { reason: "headless_publication_stage_changed" }));
  }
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
  const grants = await resolveGrants(context.root, creation.prefixes);
  const staging = stagingDirectory(context, creation.staging, present(grants), true);
  for (const [prefix, directory] of grants) {
    // A missing directory is checked before each creation; a mount cannot be missing.
    if (directory || creation.protection === "linux-mount") {
      publicationSite(creation.protection, context.root, directory ?? path.join(context.root, prefix), prefix, staging);
    }
  }
}
