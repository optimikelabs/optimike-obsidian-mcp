/* Copy of a headless creation kept in this device's save journal before publication. Inactive unless
 * OBSIDIAN_HEADLESS_CREATE_SAVE_JOURNAL_DIR is set; the module is then this repository's store, never another.
 * Under NODE_ENV=test only, OPTIMIKE_TEST_R3_MODULE / _ROOT may name a test module and root, and crash points apply. */
import { createRequire } from "node:module";
import { config } from "../../config/index.js";
import { logger } from "../../utils/internal/logger.js";
import { closeSync, constants, fstatSync, openSync, readlinkSync, readSync, realpathSync } from "node:fs";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { ObsidianNoteReplacePlan } from "./obsidianNoteReplaceJournal.js";
import type { ReplacePublication } from "./headlessReplacePublication.js";
import type { HeadlessReplacementFamily } from "./headlessMarkdownPlanPolicy.js";

type Status = { planId: string; sha256: string; size: number; preparedAt: string; state: string; copy: string; publishedSeq?: number };
/** The save journal's answer to a confirmation: confirmed, or the copy it keeps for the plan (if it could be read). */
export type TrialConfirmation = { confirmed: boolean; kept?: Status };
type Journal = {
  confirmPublication(request: {planId:string; bytes:Buffer|null}): Status;
  abandonPublication(request: {planId:string}): unknown;
  watchedPaths(): Set<string>;
  reconcile(name: string, bytes: Buffer | null): void;
  recordUnreadable(run: { watched: Set<string>; unread: string[]; settled: string[] }): void;
  checkDisappearances(): unknown;
  directory: string;
  close(): void;
};
const require = createRequire(import.meta.url);
/** Same window as reconcileChanged in plugins/optimike-save-journal/worker.cjs (not exported: that file is a worker). */
const RECENT_WRITE_MS = 2_000;
/** Same limit as MAX_CAPTURE_BYTES in plugins/optimike-save-journal/capture.cjs. */
const MAX_READ_BYTES = 64 * 1024 * 1024;
/** A read of the vault blocks the server at most for one chunk, a reconciliation about TURN_MS at a time. */
const READ_CHUNK_BYTES = 1024 * 1024;
const TURN_MS = 20;
/** Why a watched note was not read now. Each is counted (ServerReconciliation.skipped) and named, never silent. */
export type SkipReason = "identity-unavailable" | "identity-mismatch" | "not-regular-file" | "link-count" | "too-large" |
  "recent-write" | "changed-while-read" | "unreadable";
/** The skips of a note being written: the next run reads it. Any other lasts until someone changes the note's place,
 * type or rights, so its path is also kept in the journal (retention_unreadable), across restarts. */
const PASSING_SKIPS = new Set<SkipReason>(["recent-write", "changed-while-read"]);
/** Skipped paths named in `last`; `unread` counts them all. */
const NAMED_SKIPS = 50;
export type UnreadPath = { path: string; reason: SkipReason };
type GuardedRead = { bytes: Buffer | null } | { skipped: SkipReason };
/** What this server's save journal reads of a watched note in the vault. One invariant: the bytes come from the file
 * whose path, as the kernel resolves it once opened (/proc/self/fd), is exactly the note's expected real path in the
 * vault (real vault path + note path), at the open and again after the read. The file is opened once, without following
 * a final symlink, then must be a regular file with a single link (a hard link can share an outside file), and is read
 * through that descriptor; its version (dev, ino, size, mtime, ctime in ns) must not change during the read. With
 * `settled`, a note written within RECENT_WRITE_MS is not judged yet (an in-place write can be caught half-way). Outside
 * Linux, or without a readable /proc/self/fd, the identity cannot be checked: the note is skipped, never read at random.
 * The calls are synchronous: eight thread-pool round trips for each note cost over ten times the read itself, at every
 * plan and apply. `null` bytes: the note is absent. `skipped`: not read now, with why; the caller leaves it for a later run. */
async function guardedRead(name: string, settled: boolean): Promise<GuardedRead> {
  const { notePath } = require(path.join(path.dirname(config.headlessCreateSaveJournalModule), "paths.cjs")) as { notePath(name: string): string };
  const expected = path.join(realpathSync.native(config.obsidianVaultPath!), ...notePath(name).split("/"));
  if (process.platform !== "linux") return { skipped: "identity-unavailable" };
  let file: number;
  try { file = openSync(expected, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { bytes: null };
    if (code === "ELOOP") return { skipped: "identity-mismatch" };
    throw error;
  }
  try {
    const identity = (): SkipReason | undefined => {
      let resolved: string;
      try { resolved = readlinkSync(`/proc/self/fd/${file}`); } catch { return "identity-unavailable"; }
      return resolved === expected ? undefined : "identity-mismatch";
    };
    const before = fstatSync(file, { bigint: true });
    const opened = identity();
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
      const bytesRead = readSync(file, bytes, offset, Math.min(READ_CHUNK_BYTES, bytes.length - offset), offset);
      if (!bytesRead) break;
      offset += bytesRead;
      if (offset < bytes.length) await nextTurn();
    }
    const after = fstatSync(file, { bigint: true });
    if (offset !== bytes.length || (["dev", "ino", "size", "mtimeNs", "ctimeNs", "nlink"] as const).some(key => before[key] !== after[key])) {
      return { skipped: "changed-while-read" };
    }
    const closing = identity();
    return closing ? { skipped: closing } : { bytes };
  } finally { closeSync(file); }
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
/** `unread`: watched paths skipped this time; `skipped`: the same, counted by reason; `unreadPaths`: the first NAMED_SKIPS. */
export type ServerReconciliation = { done: true; directory: string; unread: number; skipped: Partial<Record<SkipReason, number>>; unreadPaths: UnreadPath[] } |
  { done: false; cause: string };
/** The public tool prefix of each family that changes an existing note. */
export const REPLACEMENT_TOOLS = { "note-replace": "obsidian_note_replace", "text-patch": "obsidian_text_patch",
  "frontmatter-patch": "obsidian_frontmatter_patch" } as const satisfies Record<HeadlessReplacementFamily, string>;
/** What starts a reconciliation: server startup, a note-create plan or apply, or a plan or apply of a family that
 * changes existing notes while it is published without Obsidian (tools that already write). */
export type ReconciliationTrigger = "startup" | "obsidian_note_create_plan" | "obsidian_note_create_apply" |
  `${(typeof REPLACEMENT_TOOLS)[HeadlessReplacementFamily]}_${"plan" | "apply"}`;
/** The last reconciliation run by this server process since it started, as obsidian_save_journal_alerts reports it. */
export type LastReconciliation = { at: string; trigger: ReconciliationTrigger } &
  ({ done: true; unread: number; skipped: Partial<Record<SkipReason, number>>; unreadPaths: UnreadPath[] } | { done: false; cause: string });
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
 * apply, and at each plan and apply of a published replacement or patch family, never by a read-only tool and
 * never in the background: a loss is recorded at the latest at the next of these events. It writes the save journal
 * only, never the vault. The store, its schema and the receipt are unchanged.
 * Never throws: a failure is logged and returned. A path that the guarded read does not read now (see SkipReason: not
 * provably the note, written within the last RECENT_WRITE_MS, changed while read, unreadable) is skipped, counted by
 * reason (unread, skipped) and named (unreadPaths), until the next run. A skip that lasts is also kept in the journal,
 * until a run reads the note, finds it absent or no longer watches it: not verified, which is neither a loss nor an alert. */
export async function reconcileServerCreations(trigger: ReconciliationTrigger): Promise<ServerReconciliation | undefined> {
  if (!config.headlessCreateSaveJournalDirectory) return undefined;
  const result = await reconcile();
  last = { at: new Date(Date.now()).toISOString(), trigger,
    ...(result.done ? { done: true, unread: result.unread, skipped: result.skipped, unreadPaths: result.unreadPaths } : result) };
  return result;
}
async function reconcile(): Promise<ServerReconciliation> {
  let journal: Journal | undefined;
  try {
    journal = trial()!;
    let unread = 0;
    const skipped: Partial<Record<SkipReason, number>> = {};
    const unreadPaths: UnreadPath[] = [];
    const lasting: string[] = [], settled: string[] = [];
    const skip = (name: string, reason: SkipReason) => {
      unread++;
      skipped[reason] = (skipped[reason] ?? 0) + 1;
      if (unreadPaths.length < NAMED_SKIPS) unreadPaths.push({ path: name, reason });
      if (!PASSING_SKIPS.has(reason)) lasting.push(name);
    };
    // A path that moved, even one whose move file identity could prove, is recorded as it is now: its loss alert opens
    // and stays open until a person handles it (equal content found elsewhere is shown on it, unproven). Each path is
    // read and recorded in turn, so no more than one note is held at a time. Guarded read, and a note written within
    // the last RECENT_WRITE_MS is not judged yet: a loss that happened less than that before this run is recorded at
    // the next. One path that cannot be recorded never keeps the others, nor the loss check, from running.
    let failure: unknown;
    let failed = false;
    let turn = performance.now();
    const watched = new Set(journal.watchedPaths());
    for (const name of watched) {
      if (performance.now() - turn >= TURN_MS) {
        await nextTurn();
        turn = performance.now();
      }
      let bytes: Buffer | null;
      try {
        const read = await guardedRead(name, true);
        if ("skipped" in read) { skip(name, read.skipped); continue; }
        bytes = read.bytes;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOTDIR") { skip(name, "unreadable"); continue; }
        bytes = null;
      }
      settled.push(name);
      try { journal.reconcile(name, bytes); } catch (error) { if (!failed) { failed = true; failure = error; } }
    }
    // A trace that cannot be written (a full journal) keeps neither the loss check nor the answer from coming.
    try { journal.recordUnreadable({ watched, unread: lasting, settled }); }
    catch (error) { logger.warning(`Save journal: the unread paths could not be recorded (${causeOf(error)}).`); }
    journal.checkDisappearances();
    if (failed) throw failure;
    if (unread) logger.info(`Save journal reconciliation skipped ${unread} path(s) until the next run: ${JSON.stringify(skipped)}.`);
    return { done: true, directory: journal.directory, unread, skipped, unreadPaths };
  } catch (error) {
    logger.warning(`Save journal reconciliation of this server's creations failed (${causeOf(error)}).`);
    return { done: false, cause: causeOf(error) };
  } finally {
    try { journal?.close(); } catch { /* what was recorded stands */ }
  }
}
