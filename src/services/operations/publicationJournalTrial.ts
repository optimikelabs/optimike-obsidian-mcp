/* Copy of a headless creation kept in this device's save journal before publication. Inactive unless
 * OBSIDIAN_HEADLESS_CREATE_SAVE_JOURNAL_DIR is set; the module is then this repository's store, never another.
 * Under NODE_ENV=test only, OPTIMIKE_TEST_R3_MODULE / _ROOT may name a test module and root, and crash points apply. */
import { createRequire } from "node:module";
import { config } from "../../config/index.js";
import { logger } from "../../utils/internal/logger.js";
import { constants } from "node:fs";
import { lstat, open, readdir, readlink, realpath, type FileHandle } from "node:fs/promises";
import { createHash } from "node:crypto";
import { filesystemIdentity } from "./filesystemVaultIdentity.js";
import path from "node:path";
import type { ObsidianNoteReplacePlan } from "./obsidianNoteReplaceJournal.js";
import type { ReplacePublication } from "./headlessReplacePublication.js";

type Status = { planId: string; sha256: string; size: number; preparedAt: string; state: string; copy: string; publishedSeq?: number };
/** The save journal's answer to a confirmation: confirmed, or the copy it keeps for the plan (if it could be read). */
export type TrialConfirmation = { confirmed: boolean; kept?: Status };
type Journal = {
  confirmPublication(request: {planId:string; bytes:Buffer|null}): Status;
  abandonPublication(request: {planId:string}): unknown;
  watchedPaths(): Set<string>;
  reconcile(name: string, bytes: Buffer | null): void;
  reconciliationHead(name: string): { sha256: string } | null;
  publicationPlanOf(name: string): string | null;
  relocateIdentified(source: string, destination: string, bytes: Buffer): { changed: boolean } | null;
  checkDisappearances(): unknown;
  directory: string;
  close(): void;
};
const require = createRequire(import.meta.url);
/** Same window as reconcileChanged in plugins/optimike-save-journal/worker.cjs (not exported: that file is a worker). */
const RECENT_WRITE_MS = 2_000;
/** Same limit as MAX_CAPTURE_BYTES in plugins/optimike-save-journal/capture.cjs. */
const MAX_READ_BYTES = 64 * 1024 * 1024;
/** Why a watched note was not read now. Each is counted (ServerReconciliation.skipped), never silent. */
export type SkipReason = "identity-unavailable" | "identity-mismatch" | "not-regular-file" | "link-count" | "too-large" |
  "recent-write" | "changed-while-read" | "unreadable";
type GuardedRead = { bytes: Buffer | null; identity?: string } | { skipped: SkipReason };
/** What this server's save journal reads of a watched note in the vault. One invariant: the bytes come from the file
 * whose path, as the kernel resolves it once opened (/proc/self/fd), is exactly the note's expected real path in the
 * vault (real vault path + note path), at the open and again after the read. The file is opened once, without following
 * a final symlink, then must be a regular file with a single link (a hard link can share an outside file), and is read
 * through that descriptor; its version (dev, ino, size, mtime, ctime in ns) must not change during the read. With
 * `settled`, a note written within RECENT_WRITE_MS is not judged yet (an in-place write can be caught half-way). Outside
 * Linux, or without a readable /proc/self/fd, the identity cannot be checked: the note is skipped, never read at random.
 * `null` bytes: the note is absent. `skipped`: not read now, with why; the caller leaves it for a later run. */
async function guardedRead(name: string, settled: boolean): Promise<GuardedRead> {
  const { notePath } = require(path.join(path.dirname(config.headlessCreateSaveJournalModule), "paths.cjs")) as { notePath(name: string): string };
  const expected = path.join(await realpath(config.obsidianVaultPath!), ...notePath(name).split("/"));
  if (process.platform !== "linux") return { skipped: "identity-unavailable" };
  let file: FileHandle;
  try { file = await open(expected, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { bytes: null };
    if (code === "ELOOP") return { skipped: "identity-mismatch" };
    throw error;
  }
  try {
    const identity = async (): Promise<SkipReason | undefined> => {
      let resolved: string;
      try { resolved = await readlink(`/proc/self/fd/${file.fd}`); } catch { return "identity-unavailable"; }
      return resolved === expected ? undefined : "identity-mismatch";
    };
    const before = await file.stat({ bigint: true });
    const opened = await identity();
    if (opened) return { skipped: opened };
    if (!before.isFile()) return { skipped: "not-regular-file" };
    if (before.nlink !== 1n) return { skipped: "link-count" };
    if (before.size > BigInt(MAX_READ_BYTES)) return { skipped: "too-large" };
    if (settled) {
      const now = Date.now();
      if ([before.mtimeNs, before.ctimeNs].some(ns => Math.abs(now - Number(ns) / 1e6) < RECENT_WRITE_MS)) return { skipped: "recent-write" };
    }
    const bytes = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const after = await file.stat({ bigint: true });
    if (offset !== bytes.length || (["dev", "ino", "size", "mtimeNs", "ctimeNs", "nlink"] as const).some(key => before[key] !== after[key])) {
      return { skipped: "changed-while-read" };
    }
    const closing = await identity();
    return closing ? { skipped: closing } : { bytes, identity: filesystemIdentity(after) };
  } finally { await file.close(); }
}
/** N6: the file identity (dev:ino:birth) that R2 recorded for the creation of a plan, or null. Registered by the
 * headless planner, which owns the operation journal; nothing else answers it. */
let creationIdentity: ((planId: string) => string | null) | undefined;
export function registerCreationIdentity(lookup: (planId: string) => string | null): void { creationIdentity = lookup; }
type Found = { path: string; bytes: Buffer } | null;
/** N6: every vault name of the file with this identity, by identity only (never by name or content). A move is
 * proven only with exactly one such name, outside hidden folders (.trash, .obsidian...), a note, one kernel link,
 * not written within RECENT_WRITE_MS and unchanged while read. Anything else proves nothing: null, and the caller
 * records what the old path holds now, so a loss alert opens there (never deferred: a destination that keeps changing
 * would otherwise hold a loss back indefinitely). An identity without a birth time (dev:ino only, or birth 0 on a file
 * system that does not keep it) proves nothing either: a freed inode number can be given to another file. */
async function findByIdentity(identity: string, source: string): Promise<Found> {
  if (!/^\d+:\d+:[1-9]\d*$/u.test(identity)) return null;
  const root = await realpath(config.obsidianVaultPath!);
  const matches: string[] = [];
  const pending = [root];
  try {
    for (let directory = pending.pop(); directory !== undefined; directory = pending.pop()) {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const full = path.join(directory, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) { pending.push(full); continue; }
        if (!entry.isFile()) continue;
        const stat = await lstat(full, { bigint: true }).catch(() => undefined);
        if (stat?.isFile() && filesystemIdentity(stat) === identity) matches.push(path.relative(root, full).split(path.sep).join("/"));
      }
    }
  } catch { return null; }
  if (matches.length !== 1) return null;
  const name = matches[0]!;
  if (name === source || name.split("/").some(part => part.startsWith(".")) || !/\.md$/iu.test(name)) return null;
  const read = await guardedRead(name, true);
  if ("skipped" in read || !read.bytes || read.identity !== identity) return null;
  return { path: name, bytes: read.bytes };
}
function trial(): Journal | undefined {
  const testModule = process.env.NODE_ENV === "test" ? process.env.OPTIMIKE_TEST_R3_MODULE : undefined;
  const root = config.headlessCreateSaveJournalDirectory ?? (testModule ? process.env.OPTIMIKE_TEST_R3_ROOT : undefined);
  if (!testModule && !root) return undefined;
  const vault = config.obsidianVaultPath;
  if (!root || !vault) throw new Error("The save journal needs explicit vault and journal paths");
  return (require(testModule ?? config.headlessCreateSaveJournalModule) as {openJournal(config:{root:string;vault:string;syncRoots:string[]}): Journal})
    .openJournal({root,vault,syncRoots:[]});
}
function crash(point: string) {
  if (process.env.NODE_ENV === "test" && process.env.OPTIMIKE_TEST_R3_CRASH === point) process.kill(process.pid, "SIGKILL");
}
const causeOf = (error: unknown) => {
  const code = (error as { code?: unknown })?.code;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/u.test(code) ? code : "UNKNOWN";
};
/** Where the worker of a creation keeps its dated bytes before any effect, under the vault lock (same journal as
 * `trial()`), or undefined without a save journal. */
export function saveJournalOf(planId: string): ReplacePublication | undefined {
  const testModule = process.env.NODE_ENV === "test" ? process.env.OPTIMIKE_TEST_R3_MODULE : undefined;
  const journalRoot = config.headlessCreateSaveJournalDirectory ?? (testModule ? process.env.OPTIMIKE_TEST_R3_ROOT : undefined);
  if (!journalRoot) return undefined;
  return { planId, journalRoot, journalModule: testModule ?? config.headlessCreateSaveJournalModule };
}
export async function confirmTrialPublication(plan: ObsidianNoteReplacePlan): Promise<TrialConfirmation> {
  const journal = trial();
  // Without the journal, only a plan it never prepared is confirmed: a prepared one stays unconfirmed (uncertain,
  // visible) until a server with its journal confirms it.
  if (!journal) return { confirmed: plan.saveJournalPrepared !== true };
  try {
    crash("after_publication");
    // R2 has attested its effect; current file bytes are only the R3 reconciliation input. A note that cannot be read
    // through the guarded read is left unconfirmed (uncertain, retried by the next status), never confirmed from a read
    // of another file than the note, or one that caught the file changing.
    const read = await guardedRead(plan.path, false);
    if ("skipped" in read) return { confirmed: false };
    const status = journal.confirmPublication({planId:plan.operationId,bytes:read.bytes});
    return { confirmed: status.state === "published" && status.copy === "intact", kept: status };
  } catch { return { confirmed: false }; }
  finally { journal.close(); }
}
export function abandonTrialPublication(plan: ObsidianNoteReplacePlan): void {
  const journal = trial();
  if (!journal) return;
  // A plan the journal never kept (its worker stopped before the preparation) has nothing to abandon.
  try { journal.abandonPublication({planId:plan.operationId}); }
  catch (error) { if (causeOf(error) !== "PREPARED_UNKNOWN") throw error; }
  finally { journal.close(); }
}
/** The journal after a reconciliation of this server's creations, or why it could not run. */
/** `unread`: watched paths skipped this time; `skipped`: the same, counted by reason. */
export type Relocated = { from: string; to: string; changed: boolean; proof: "identity" };
export type ServerReconciliation = { done: true; directory: string; unread: number; skipped: Partial<Record<SkipReason, number>>; relocated: Relocated[] } |
  { done: false; cause: string };
/** What starts a reconciliation: server startup, a note-create plan or apply, or, while replacements are published
 * without Obsidian, a note-replace plan or apply (tools that already write). */
export type ReconciliationTrigger = "startup" | "obsidian_note_create_plan" | "obsidian_note_create_apply" |
  "obsidian_note_replace_plan" | "obsidian_note_replace_apply";
/** The last reconciliation run by this server process since it started, as obsidian_save_journal_alerts reports it. */
export type LastReconciliation = { at: string; trigger: ReconciliationTrigger } &
  ({ done: true; unread: number; skipped: Partial<Record<SkipReason, number>>; relocated: Relocated[] } | { done: false; cause: string });
let last: LastReconciliation | undefined;
export function lastServerReconciliation(): LastReconciliation | undefined { return last; }
/** The folder in which the save journal of OBSIDIAN_HEADLESS_CREATE_SAVE_JOURNAL_DIR keeps this vault, resolved as the
 * store resolves it, without opening the store or creating anything (for a read-only reader). */
export function serverJournalDirectory(): string {
  const root = config.headlessCreateSaveJournalDirectory, vault = config.obsidianVaultPath;
  if (!root || !vault) throw new Error("The save journal needs explicit vault and journal paths");
  const { validateLocation, vaultIdFor } = require(path.join(path.dirname(config.headlessCreateSaveJournalModule), "paths.cjs")) as {
    validateLocation(directory: string, vault: string, syncRoots: string[]): string; vaultIdFor(vault: string): string };
  return validateLocation(path.join(validateLocation(root, vault, []), vaultIdFor(vault)), vault, []);
}
/** Only with OBSIDIAN_HEADLESS_CREATE_SAVE_JOURNAL_DIR (undefined otherwise): records in the save journal what each
 * path of this server's creations holds now (its watched paths: the plans the server prepared), then runs the journal's
 * own loss check. A creation replaced or removed after `committed`, for example by a Sync pass, then opens a loss
 * alert that names its plan and path; its kept copy is restorable. Run at startup and at each note-create plan and
 * apply, and while replacements are published at each note-replace plan and apply, never by a read-only tool and
 * never in the background: a loss is recorded at the latest at the next of these events. It writes the save journal
 * only, never the vault. The store, its schema and the receipt are unchanged.
 * Never throws: a failure is logged and returned. A path that the guarded read does not read now (see SkipReason: not
 * provably the note, written within the last RECENT_WRITE_MS, changed while read, unreadable) is skipped, counted by
 * reason (unread, skipped), until the next run. */
export async function reconcileServerCreations(trigger: ReconciliationTrigger): Promise<ServerReconciliation | undefined> {
  if (!config.headlessCreateSaveJournalDirectory) return undefined;
  const result = await reconcile();
  last = { at: new Date(Date.now()).toISOString(), trigger,
    ...(result.done ? { done: true, unread: result.unread, skipped: result.skipped, relocated: result.relocated } : result) };
  return result;
}
async function reconcile(): Promise<ServerReconciliation> {
  let journal: Journal | undefined;
  try {
    journal = trial()!;
    let unread = 0;
    const skipped: Partial<Record<SkipReason, number>> = {};
    const skip = (reason: SkipReason) => { unread++; skipped[reason] = (skipped[reason] ?? 0) + 1; };
    const relocated: Relocated[] = [];
    for (const name of journal.watchedPaths()) {
      let bytes: Buffer | null;
      let identity: string | undefined;
      try {
        // Guarded read, and a note written within the last RECENT_WRITE_MS is not judged yet: a loss that happened
        // less than that before this run is recorded at the next one.
        const read = await guardedRead(name, true);
        if ("skipped" in read) { skip(read.skipped); continue; }
        bytes = read.bytes;
        identity = read.identity;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOTDIR") { skip("unreadable"); continue; }
        bytes = null;
      }
      // N6: the creation's own file left this path (absent, or another file in its place with other bytes). Only a
      // proof of identity (R2's recorded dev:ino:birth found under exactly one other note name) records a move.
      const head = journal.reconciliationHead(name)?.sha256 ?? null;
      const changed = bytes === null || createHash("sha256").update(bytes).digest("hex") !== head;
      const planId = head && changed && creationIdentity ? journal.publicationPlanOf(name) : null;
      const own = planId ? creationIdentity!(planId) : null;
      if (own && identity !== own) {
        const found = await findByIdentity(own, name);
        if (found) {
          const moved = journal.relocateIdentified(name, found.path, found.bytes);
          if (moved) {
            relocated.push({ from: name, to: found.path, changed: moved.changed, proof: "identity" });
            // Another file now holds the old path: a first observation there, judged as such.
            if (bytes !== null) journal.reconcile(name, bytes);
            continue;
          }
        }
      }
      journal.reconcile(name, bytes);
    }
    journal.checkDisappearances();
    if (unread) logger.info(`Save journal reconciliation skipped ${unread} path(s) until the next run: ${JSON.stringify(skipped)}.`);
    return { done: true, directory: journal.directory, unread, skipped, relocated };
  } catch (error) {
    logger.warning(`Save journal reconciliation of this server's creations failed (${causeOf(error)}).`);
    return { done: false, cause: causeOf(error) };
  } finally {
    try { journal?.close(); } catch { /* what was recorded stands */ }
  }
}
