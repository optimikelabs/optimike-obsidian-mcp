/* Copy of a headless creation kept in this device's save journal before publication. Inactive unless
 * OBSIDIAN_HEADLESS_CREATE_SAVE_JOURNAL_DIR is set; the module is then this repository's store, never another.
 * Under NODE_ENV=test only, OPTIMIKE_TEST_R3_MODULE / _ROOT may name a test module and root, and crash points apply. */
import { createRequire } from "node:module";
import { config } from "../../config/index.js";
import { logger } from "../../utils/internal/logger.js";
import { constants } from "node:fs";
import { open, readlink, realpath, type FileHandle } from "node:fs/promises";
import path from "node:path";
import type { ObsidianNoteReplacePlan } from "./obsidianNoteReplaceJournal.js";

type Status = { planId: string; sha256: string; size: number; preparedAt: string; state: string; copy: string; publishedSeq?: number };
/** The save journal's answer to a confirmation: confirmed, or the copy it keeps for the plan (if it could be read). */
export type TrialConfirmation = { confirmed: boolean; kept?: Status };
type Journal = {
  preparePublication(request: {planId:string; path:string; bytes:Buffer; sha256:string; baseSha256:null}): unknown;
  confirmPublication(request: {planId:string; bytes:Buffer|null}): Status;
  abandonPublication(request: {planId:string}): unknown;
  capacityStatus(): {saturated: boolean};
  preparedStatus(planId: string): Status | null;
  watchedPaths(): Set<string>;
  reconcile(name: string, bytes: Buffer | null): void;
  checkDisappearances(): unknown;
  directory: string;
  close(): void;
};
const require = createRequire(import.meta.url);
/** The save journal's identifier of a plan's publication attempt. A plan whose date values were set by one application
 * attempt only (and every plan without dates set at application) keeps its own identifier; the n-th attempt dated
 * again, after the earlier ones were proven to have published nothing, is `<operationId>~<n>`. The journal binds one
 * identifier to one set of bytes, so an attempt that sets other date values is another publication of the plan. */
export function saveJournalPlanId(plan: Pick<ObsidianNoteReplacePlan, "operationId" | "headlessDates">): string {
  const attempt = plan.headlessDates?.attempt ?? 0;
  return attempt ? `${plan.operationId}~${attempt}` : plan.operationId;
}

/** Same window as reconcileChanged in plugins/optimike-save-journal/worker.cjs (not exported: that file is a worker). */
const RECENT_WRITE_MS = 2_000;
/** Same limit as MAX_CAPTURE_BYTES in plugins/optimike-save-journal/capture.cjs. */
const MAX_READ_BYTES = 64 * 1024 * 1024;
/** Why a watched note was not read now. Each is counted (ServerReconciliation.skipped), never silent. */
export type SkipReason = "identity-unavailable" | "identity-mismatch" | "not-regular-file" | "link-count" | "too-large" |
  "recent-write" | "changed-while-read" | "unreadable";
type GuardedRead = { bytes: Buffer | null } | { skipped: SkipReason };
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
    return closing ? { skipped: closing } : { bytes };
  } finally { await file.close(); }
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
/** The save journal's answer to a preparation, given before any vault effect. Three answers, never a boolean:
 * - `refused`: no receipt, so no agent write starts. The journal could not open (for example a generation that
 *   cannot become writable, A3b), was saturated, or refused the plan in its write transaction.
 * - `admitted`: a durable receipt. A failure of `close()` afterwards (it records a clock sample and can meet
 *   SQLITE_BUSY) does not undo the receipt; `closeFailed` names it.
 * - `uncertain`: the preparation failed without one of the journal's own refusals, and a receipt was found
 *   kept anyway, or could not be read back. No effect starts now; the same plan can be applied again (the exact
 *   replay of a kept plan is accepted, one that names another request is refused).
 * `cause` is the journal's error code, never a message or a path. */
export type TrialPreparation =
  | { outcome: "refused"; cause: string }
  | { outcome: "admitted"; closeFailed?: string; kept?: true }
  | { outcome: "uncertain"; cause: string };
const causeOf = (error: unknown) => {
  const code = (error as { code?: unknown })?.code;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/u.test(code) ? code : "UNKNOWN";
};
/** A refusal the journal decides itself (before or inside its write transaction): it gives no receipt. */
const DECIDED = /^(?:JOURNAL_|PLAN_|PREPARED_|GENERATION_|CAPTURE_CONFLICT$)/u;
export function prepareTrialPublication(plan: ObsidianNoteReplacePlan): TrialPreparation {
  let journal: Journal | undefined;
  // Opening is part of the preparation: a journal that cannot open gives no receipt, like a full one.
  try { journal = trial(); } catch (error) { return { outcome: "refused", cause: causeOf(error) }; }
  if (!journal) return { outcome: "admitted" };
  let result: TrialPreparation;
  try {
    // A saturated journal (any cause, including one another connection persisted) gives no receipt to a
    // new plan, so no agent write starts. This read is only a quick answer: it may be stale, and the
    // journal itself refuses a new plan in its write transaction (preparePublication, JOURNAL_SATURATED).
    // A replay of a plan already kept stays accepted: the journal refuses one that names another request.
    if (journal.capacityStatus().saturated && !journal.preparedStatus(saveJournalPlanId(plan))) {
      result = { outcome: "refused", cause: "JOURNAL_SATURATED" };
    } else {
      journal.preparePublication({planId:saveJournalPlanId(plan),path:plan.path,bytes:Buffer.from(plan.nextContent,"utf8"),sha256:plan.afterSha256,baseSha256:null});
      result = { outcome: "admitted", kept: true };
    }
  } catch (error) {
    const cause = causeOf(error);
    // A replay the journal could not check while the plan's receipt is kept (receiptKept, e.g. JOURNAL_CAPACITY on a
    // transient SQLITE_FULL) is not a refusal: it is read back below, and stays uncertain and retryable.
    if (DECIDED.test(cause) && (error as { receiptKept?: unknown })?.receiptKept !== true) result = { outcome: "refused", cause };
    else {
      // Not one of the journal's refusals: the receipt may be durable. Read it back before refusing.
      let kept: unknown;
      try { kept = journal.preparedStatus(saveJournalPlanId(plan)); } catch { kept = undefined; }
      result = kept === null ? { outcome: "refused", cause } : { outcome: "uncertain", cause };
    }
  }
  try { journal.close(); } catch (error) {
    if (result.outcome === "admitted") result = { outcome: "admitted", closeFailed: causeOf(error), kept: true };
  }
  if (result.outcome === "admitted") crash("after_prepare");
  return result;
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
    const status = journal.confirmPublication({planId:saveJournalPlanId(plan),bytes:read.bytes});
    return { confirmed: status.state === "published" && status.copy === "intact", kept: status };
  } catch { return { confirmed: false }; }
  finally { journal.close(); }
}
export function abandonTrialPublication(plan: ObsidianNoteReplacePlan): void {
  const journal = trial();
  if (!journal) return;
  try { journal.abandonPublication({planId:saveJournalPlanId(plan)}); }
  finally { journal.close(); }
}
/** Abandon the copy the save journal may keep for a plan's attempt proven to have published nothing (kept, never
 * released). True when the journal holds no live copy for it any more (abandoned now or before, or never kept);
 * false when that cannot be established. */
export function abandonTrialPublicationIfKept(plan: ObsidianNoteReplacePlan): boolean {
  try {
    abandonTrialPublication(plan);
    return true;
  } catch (error) {
    return causeOf(error) === "PREPARED_UNKNOWN";
  }
}
/** True when the save journal is saturated and keeps, intact and unsettled, the exact copy of the plan's current
 * attempt: the exact replay of that attempt is then the only publication the journal still admits for it (a new
 * attempt would be a new plan for the journal, refused while it is saturated). */
export function savedCopyOnlyReplayable(plan: ObsidianNoteReplacePlan): boolean {
  let journal: Journal | undefined;
  try { journal = trial(); } catch { return false; }
  if (!journal) return false;
  try {
    const kept = journal.preparedStatus(saveJournalPlanId(plan)) as (Status & { abandonedAt?: string }) | null;
    return kept !== null && kept.copy === "intact" && kept.sha256 === plan.afterSha256 && kept.abandonedAt === undefined
      && kept.publishedSeq === undefined && journal.capacityStatus().saturated;
  } catch { return false; } finally { try { journal.close(); } catch { /* read only */ } }
}
/** The journal after a reconciliation of this server's creations, or why it could not run. */
/** `unread`: watched paths skipped this time; `skipped`: the same, counted by reason. */
export type ServerReconciliation = { done: true; directory: string; unread: number; skipped: Partial<Record<SkipReason, number>> } |
  { done: false; cause: string };
/** What starts a reconciliation: server startup, a note-create plan or apply, or, while replacements are published
 * without Obsidian, a note-replace plan or apply (tools that already write). */
export type ReconciliationTrigger = "startup" | "obsidian_note_create_plan" | "obsidian_note_create_apply" |
  "obsidian_note_replace_plan" | "obsidian_note_replace_apply";
/** The last reconciliation run by this server process since it started, as obsidian_save_journal_alerts reports it. */
export type LastReconciliation = { at: string; trigger: ReconciliationTrigger } &
  ({ done: true; unread: number; skipped: Partial<Record<SkipReason, number>> } | { done: false; cause: string });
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
    ...(result.done ? { done: true, unread: result.unread, skipped: result.skipped } : result) };
  return result;
}
async function reconcile(): Promise<ServerReconciliation> {
  let journal: Journal | undefined;
  try {
    journal = trial()!;
    let unread = 0;
    const skipped: Partial<Record<SkipReason, number>> = {};
    const skip = (reason: SkipReason) => { unread++; skipped[reason] = (skipped[reason] ?? 0) + 1; };
    for (const name of journal.watchedPaths()) {
      let bytes: Buffer | null;
      try {
        // Guarded read, and a note written within the last RECENT_WRITE_MS is not judged yet: a loss that happened
        // less than that before this run is recorded at the next one.
        const read = await guardedRead(name, true);
        if ("skipped" in read) { skip(read.skipped); continue; }
        bytes = read.bytes;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOTDIR") { skip("unreadable"); continue; }
        bytes = null;
      }
      journal.reconcile(name, bytes);
    }
    journal.checkDisappearances();
    if (unread) logger.info(`Save journal reconciliation skipped ${unread} path(s) until the next run: ${JSON.stringify(skipped)}.`);
    return { done: true, directory: journal.directory, unread, skipped };
  } catch (error) {
    logger.warning(`Save journal reconciliation of this server's creations failed (${causeOf(error)}).`);
    return { done: false, cause: causeOf(error) };
  } finally {
    try { journal?.close(); } catch { /* what was recorded stands */ }
  }
}
