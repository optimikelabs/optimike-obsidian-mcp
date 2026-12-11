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
  publishedFiles(): { planId: string; path: string }[];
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
/** N6: an identity proves a move only with a birth time, and one finer than the millisecond. Without it (dev:ino
 * only, or birth 0 on a file system that does not keep it), or with one kept only to the millisecond or coarser, a
 * freed inode number given to another file can carry the same identity: it proves nothing. Node reads no inode
 * generation, so on a kernel that dates births at the clock tick, a file deleted and another created within the tick
 * of the first one's birth remain indistinguishable (documented limit). */
function provable(identity: string): boolean {
  const birth = /^\d+:\d+:([1-9]\d*)$/u.exec(identity)?.[1];
  return birth !== undefined && BigInt(birth) % 1_000_000n !== 0n;
}
const WALK_BATCH = 32;
/** N6: every name, in the whole vault (hidden folders included), of the files that carry one of these identities, by
 * identity only (never by name or content), in one walk for a whole reconciliation. Throws when the walk is not
 * complete (a folder that cannot be listed, a file that cannot be examined): "exactly one name" is then unknown. */
async function namesByIdentity(wanted: Set<string>): Promise<Map<string, string[]>> {
  const root = await realpath(config.obsidianVaultPath!);
  const names = new Map<string, string[]>();
  const pending = [root];
  for (let directory = pending.pop(); directory !== undefined; directory = pending.pop()) {
    const entries = await readdir(directory, { withFileTypes: true });
    for (let at = 0; at < entries.length; at += WALK_BATCH) {
      await Promise.all(entries.slice(at, at + WALK_BATCH).map(async entry => {
        if (entry.isSymbolicLink()) return;
        const full = path.join(directory!, entry.name);
        if (entry.isDirectory()) { pending.push(full); return; }
        let stat;
        try { stat = await lstat(full, { bigint: true }); } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
          throw error;
        }
        // A listing that does not tell the type of an entry: the entry itself does.
        if (stat.isDirectory()) { pending.push(full); return; }
        if (!stat.isFile()) return;
        const identity = filesystemIdentity(stat);
        if (!wanted.has(identity)) return;
        const name = path.relative(root, full).split(path.sep).join("/");
        names.set(identity, [...(names.get(identity) ?? []), name]);
      }));
    }
  }
  return names;
}
type Seen = Map<string, { bytes: Buffer | null; identity?: string }>;
/** N6: the moves of this server's creations that file identity proves, recorded in the journal; returns their
 * destinations. Decided once per reconciliation, from what the whole run observed (`seen`), before any observation is
 * recorded, so that the order in which paths are visited decides nothing.
 * A departure: a plan the journal still places at a path (publishedFiles: from the plan forward, never from a path
 * back) whose path, read now, no longer holds the identity R2 recorded for it, nor the bytes the journal last recorded
 * there (the same bytes: nothing new to explain, and no walk of the vault). It is recorded as a move only when that
 * identity is provable, claimed from this one place and alone there, found under exactly one name in the whole
 * vault, that name is a note outside hidden folders that the journal can hold and does not hold yet, has one kernel
 * link, was not written within RECENT_WRITE_MS and read back unchanged under the same identity.
 * Anything else, any error and any unreadable folder or file prove nothing: the caller then records what the old path
 * holds now, so a loss alert opens there (never deferred, never stopping the run). Never throws. */
async function recordProvenMoves(journal: Journal, seen: Seen, relocated: Relocated[]): Promise<Set<string>> {
  const destinations = new Set<string>();
  const lookup = creationIdentity;
  if (!lookup) return destinations;
  try {
    const owners = new Map<string, Set<string>>();
    const claims = new Map<string, number>();
    for (const { planId, path: place } of journal.publishedFiles()) {
      let own: string | null;
      try { own = lookup(planId); } catch { own = null; }
      if (!own || !provable(own) || owners.get(place)?.has(own)) continue;
      owners.set(place, (owners.get(place) ?? new Set()).add(own));
      claims.set(own, (claims.get(own) ?? 0) + 1);
    }
    const departures: { from: string; own: string }[] = [];
    for (const [from, identities] of owners) {
      const read = seen.get(from);
      const [own] = identities;
      if (!read || identities.size !== 1 || claims.get(own!) !== 1 || read.identity === own) continue;
      const head = journal.reconciliationHead(from)?.sha256;
      if (head && (read.bytes === null || createHash("sha256").update(read.bytes).digest("hex") !== head)) departures.push({ from, own: own! });
    }
    if (!departures.length) return destinations;
    const names = await namesByIdentity(new Set(departures.map(departure => departure.own)));
    const proven: { from: string; to: string; bytes: Buffer }[] = [];
    for (const { from, own } of departures) {
      const found = names.get(own);
      const to = found?.length === 1 ? found[0]! : undefined;
      if (to === undefined || to === from || to.split("/").some(part => part.startsWith(".")) || !/\.md$/iu.test(to)) continue;
      try {
        // Throws on a name the journal cannot hold, or a file that cannot be opened: no proof for this one.
        const read = await guardedRead(to, true);
        if (!("skipped" in read) && read.bytes && read.identity === own) proven.push({ from, to, bytes: read.bytes });
      } catch { /* no proof */ }
    }
    // A destination that another proven move leaves in the same run is free once that move is recorded: retried
    // until nothing more is recorded, whatever the order.
    for (let progress = true; progress && proven.length;) {
      progress = false;
      for (const move of [...proven]) {
        let moved: { changed: boolean } | null;
        try { moved = journal.relocateIdentified(move.from, move.to, move.bytes); } catch { moved = null; }
        if (!moved) continue;
        proven.splice(proven.indexOf(move), 1);
        relocated.push({ from: move.from, to: move.to, changed: moved.changed, proof: "identity" });
        destinations.add(move.to);
        progress = true;
      }
    }
  } catch { /* nothing more is proven: the paths left are recorded as they are */ }
  return destinations;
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
    // 1. Observe every watched path; nothing is recorded yet. Guarded read, and a note written within the last
    // RECENT_WRITE_MS is not judged yet: a loss that happened less than that before this run is recorded at the next.
    const seen: Seen = new Map();
    for (const name of journal.watchedPaths()) {
      try {
        const read = await guardedRead(name, true);
        if ("skipped" in read) skip(read.skipped);
        else seen.set(name, read);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOTDIR") seen.set(name, { bytes: null });
        else skip("unreadable");
      }
    }
    // 2. N6: record, once, the moves that file identity proves.
    const destinations = await recordProvenMoves(journal, seen, relocated);
    // 3. Record what every other path holds now (a proven destination was just recorded from a later read). The
    // source of a proven move is recorded like any path: another file there is a first observation, judged as such.
    // One path that cannot be recorded never keeps the others, nor the loss check, from running.
    let failure: unknown;
    let failed = false;
    for (const [name, read] of seen) {
      if (destinations.has(name)) continue;
      try { journal.reconcile(name, read.bytes); } catch (error) { if (!failed) { failed = true; failure = error; } }
    }
    journal.checkDisappearances();
    if (failed) throw failure;
    if (unread) logger.info(`Save journal reconciliation skipped ${unread} path(s) until the next run: ${JSON.stringify(skipped)}.`);
    return { done: true, directory: journal.directory, unread, skipped, relocated };
  } catch (error) {
    logger.warning(`Save journal reconciliation of this server's creations failed (${causeOf(error)}).`);
    return { done: false, cause: causeOf(error) };
  } finally {
    try { journal?.close(); } catch { /* what was recorded stands */ }
  }
}
