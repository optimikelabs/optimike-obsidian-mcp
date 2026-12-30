/* The save journal side of a headless note replacement, run by the write worker under the vault effect lock
 * (lock first, then the journal's own transaction, as underVaultEffectLock orders them). Before any effect:
 * the version the plan replaces is captured, the replacing bytes are prepared with that version as their base,
 * and both copies are read back. Any failure is a refusal: no receipt, no effect. The journal module and its
 * contract (store.cjs, reader.cjs) are used as they are. */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { BaseErrorCode, McpError } from "../../types-global/errors.js";

/** Where the worker finds this repository's save journal, and the plan it prepares there. `vaultIdentity`: the vault the
 * server's configuration authorizes for replacements, when it names one. */
export type ReplacePublication = { planId: string; journalRoot: string; journalModule: string; vaultIdentity?: string };
type Journal = {
  reconcile(name: string, bytes: Buffer | null): void;
  preparedPlanIds(name: string): string[];
  recordDisplacement(displacement: { planId: string; path: string; bytes: Buffer; published: Buffer }): void;
  preparePublication(request: { planId: string; path: string; bytes: Buffer; sha256: string; baseSha256: string | null }): unknown;
  preparedStatus(planId: string): { copy: string; abandonedAt?: string; publishedSeq?: number } | null;
  abandonPublication(request: { planId: string }): unknown;
  capacityStatus(): { saturated: boolean };
  refusalCauses?(options?: { history?: boolean }): { kind: string; planId: string | null; sha256?: string | null; liftedAt?: string }[];
  recoverRefusals?(options: { readNote(name: string): Buffer | null; planBytes(planId: string): Buffer | null }): unknown;
  generation?: number;
  generationStatus?(): { generation?: unknown; journal?: unknown; installedAt?: unknown };
  journalId?: string;
  directory: string;
  close(): void;
};
type Reader = { restore(hash: string): Buffer; close(): void };

export const SAVE_JOURNAL_PREPARE_REFUSED = "save_journal_prepare_refused";
/** Where this server keeps the bytes of its own preparations the save journal refused for an error neither its limit nor
 * the disk explains (its operation journal): the proof the journal's controlled recovery needs to lift that cause. */
export type RefusedPreparations = {
  /** False when these bytes were not kept (no room left, or not a valid plan copy): that cause is then left to a person. */
  keep(planId: string, sha256: string, bytes: Uint8Array, journalKey?: string): boolean;
  /** The kept copy as stored, unchecked: the bytes may be of any SQLite type when the row was altered. */
  bytes(planId: string): { sha256: unknown; bytes: unknown; journalKey?: unknown } | undefined;
  planIds(): string[];
  forget(planIds: string[]): void;
};
/** The marker of a test vault, at its root. It holds that vault's own identity (path, device, inode, birth time), so a
 * copy in another vault does not match: replacements are published only where it matches. */
export const TEST_VAULT_MARKER = ".optimike-headless-test-vault";
export const VAULT_UNMARKED = "headless_replace_vault_unmarked";
export const VAULT_UNMARKED_MESSAGE = `Note replacements are published only in a test vault whose root holds ${TEST_VAULT_MARKER} with its own identity, or in the vault whose identity is set in OBSIDIAN_HEADLESS_REPLACE_VAULT_IDENTITY, so the note was not changed.`;
/** The only answer to "may a note be replaced in this vault?", for the server (tools, startup) and for its worker under the
 * vault lock. An identity set in the server's configuration decides alone; without one, the marker decides. `binding` is
 * this vault's own identity: the worker checks it against the disk before and after this answer (assertVaultBinding). */
export function replacementAuthorized(root: string, binding: string, vaultIdentity: string | undefined) {
  if (vaultIdentity) return vaultIdentity === binding;
  try { return readFileSync(path.join(root, TEST_VAULT_MARKER), "utf8").trim() === binding; } catch { return false; }
}
declare const keptBrand: unique symbol;
/** The save journal's proof that these exact bytes (by SHA-256) are kept there, read back from it. The only key that
 * removes the staging file of a published replacement: nothing outside this module can build one. */
export type KeptCopy = { readonly sha256: string; readonly [keptBrand]: true };
const keptCopy = (sha256: string) => ({ sha256 }) as KeptCopy;
/** Both sealed versions, read back from the save journal before any effect. */
export type SealedCopies = { readonly before: KeptCopy; readonly after: KeptCopy };
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const causeOf = (error: unknown) => {
  const code = (error as { code?: unknown })?.code;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/u.test(code) ? code : "UNKNOWN";
};
function refused(cause: string) {
  return new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, "The save journal refused to keep this version of the note, so the note was not written.",
    { reasonCode: SAVE_JOURNAL_PREPARE_REFUSED, cause, mutationMayHaveApplied: false, retryable: false });
}

/** Before a preparation, under the vault lock: the save journal's own controlled recovery (recoverRefusals) of the
 * 'error' causes of preparations, given the exact bytes this server kept of its refused plans (proof plan-bytes). It writes
 * only the journal, never the vault. A plan whose bytes this server no longer has, or whose bytes differ, stays active and
 * is found unattested: a person decides on it (never this server). Capture causes keep their own proof (the exact
 * version captured again): this server reads no note here. The saturation check that follows refuses as before while any
 * cause remains. */
/** Stable digest binding a kept refused-plan copy to the save journal store that refused it (canonical journal
 * directory + persistent store journalId UUID + generation). A cloned store at another root, or a different
 * journalId substituted at the same path, produces a different key and can never forget a copy kept for the
 * origin store. Returns undefined when directory or journalId is absent (keep on doubt; never forget). */
function journalIdentity(journal: Journal): string | undefined {
  if (typeof journal.directory !== "string" || !journal.directory) return undefined;
  if (typeof journal.journalId !== "string" || !journal.journalId) return undefined;
  let canonical: string;
  try { canonical = realpathSync.native(journal.directory); } catch { return undefined; }
  let status: { generation?: unknown; journal?: unknown; installedAt?: unknown } | undefined;
  try { status = journal.generationStatus?.(); } catch { status = undefined; }
  const gen = status?.generation ?? journal.generation ?? "";
  const storeFile = status?.journal ?? "";
  return sha(Buffer.from(`save-journal-refused-plan\0${canonical}\0${journal.journalId}\0${String(gen)}\0${String(storeFile)}`, "utf8"));
}

function recoverOwnPreparations(journal: Journal, kept: RefusedPreparations | undefined) {
  if (!kept || typeof journal.refusalCauses !== "function" || typeof journal.recoverRefusals !== "function") return;
  try {
    if (journal.refusalCauses().some(cause => cause.kind === "preparation")) {
      try {
        journal.recoverRefusals({
          readNote: () => { throw new Error("This server attests only its own preparations"); },
          planBytes: planId => attestedPlanBytes(kept, planId),
        });
      } catch (error) {
        if ((error as { code?: unknown })?.code !== "RECOVERY_INCOMPLETE") throw error;
      }
    }
    // A copy is forgotten only when THIS store's canonical identity matches the store that refused it, and THIS
    // journal shows a positive proof that the cause of that plan and those bytes was lifted with none still active.
    // On doubt (missing or mismatched journalKey, or another store/clone), the copy stays for its origin store.
    const currentKey = journalIdentity(journal);
    if (typeof currentKey !== "string") return;
    const causes = journal.refusalCauses({ history: true }).filter(cause => cause.kind === "preparation");
    const done = kept.planIds().filter(planId => {
      const stored = kept.bytes(planId);
      const digest = stored?.sha256;
      return typeof digest === "string" && stored?.journalKey === currentKey
        && !causes.some(cause => cause.planId === planId && !cause.liftedAt)
        && causes.some(cause => cause.planId === planId && cause.sha256 === digest && Boolean(cause.liftedAt));
    });
    if (done.length) kept.forget(done);
  } catch { /* nothing is lifted: the saturation check refuses while a cause remains */ }
}
/** The bytes this server can attest for a refused plan: a BLOB whose SHA-256 is the one it recorded with it. Anything
 * else (no copy, a copy it cannot read, bytes stored as TEXT, INTEGER or NULL, a digest that is not theirs) is null, so the
 * recovery marks that cause unattested and a person decides on it; it never throws, so the cause is never left waiting
 * for bytes, and never lifted on bytes this server cannot vouch for. The journal still compares them with the cause. */
function attestedPlanBytes(kept: RefusedPreparations, planId: string): Buffer | null {
  try {
    const plan = kept.bytes(planId);
    if (!plan || !(plan.bytes instanceof Uint8Array) || typeof plan.sha256 !== "string") return null;
    const bytes = Buffer.from(plan.bytes);
    return sha(bytes) === plan.sha256 ? bytes : null;
  } catch { return null; }
}
/** A preparation refused for an error (neither the limit nor the disk: shortOf null) keeps its cause until the proof of
 * these exact bytes: this server keeps them. A refusal it cannot keep leaves the cause to a person. */
function keepRefused(kept: RefusedPreparations | undefined, journal: Journal, planId: string, bytes: Uint8Array, error: unknown) {
  const refusal = error as { code?: unknown; shortOf?: unknown; receiptKept?: unknown } | undefined;
  if (!kept || refusal?.code !== "JOURNAL_CAPACITY" || refusal.receiptKept || !("shortOf" in refusal) || refusal.shortOf !== null) return;
  try { kept.keep(planId, sha(bytes), bytes, journalIdentity(journal)); } catch { /* the cause stays active; a person decides on it */ }
}

/** Startup check of an authorized vault: the save journal opens (every opening commits a write to it), and it would admit a
 * preparation now, after the same controlled recovery as before one. Returns why not. Never touches the vault. */
export function saveJournalRefusal(publication: ReplacePublication, vault: string, kept: RefusedPreparations): string | undefined {
  try {
    const { journal } = open(publication, vault);
    try {
      recoverOwnPreparations(journal, kept);
      return journal.capacityStatus().saturated ? "JOURNAL_SATURATED" : undefined;
    } finally { journal.close(); }
  } catch (error) { return causeOf(error); }
}

function open(publication: ReplacePublication, vault: string) {
  const require = createRequire(import.meta.url);
  const store = require(publication.journalModule) as { openJournal(config: { root: string; vault: string; syncRoots: string[] }): Journal };
  const reader = () => require(path.join(path.dirname(publication.journalModule), "reader.cjs")) as { openReader(directory: string): Reader };
  return { journal: store.openJournal({ root: publication.journalRoot, vault, syncRoots: [] }), reader };
}

/** Capture the base, prepare the replacing bytes on it, read both copies back. Throws a refusal otherwise. */
export function prepareReplacement(publication: ReplacePublication, vault: string, relativePath: string,
  before: Uint8Array, after: Uint8Array, kept?: RefusedPreparations): SealedCopies {
  let opened: ReturnType<typeof open>;
  try { opened = open(publication, vault); } catch (error) { throw refused(causeOf(error)); }
  const { journal } = opened;
  try {
    const baseSha256 = sha(before), afterSha256 = sha(after);
    recoverOwnPreparations(journal, kept);
    if (journal.capacityStatus().saturated && !journal.preparedStatus(publication.planId)) throw refused("JOURNAL_SATURATED");
    journal.reconcile(relativePath, Buffer.from(before));
    try {
      journal.preparePublication({ planId: publication.planId, path: relativePath, bytes: Buffer.from(after), sha256: afterSha256, baseSha256 });
    } catch (error) { keepRefused(kept, journal, publication.planId, after, error); throw error; }
    if (journal.preparedStatus(publication.planId)?.copy !== "intact") throw refused("PREPARED_COPY_FAILED");
    const reader = opened.reader().openReader(journal.directory);
    try {
      if (sha(reader.restore(baseSha256)) !== baseSha256 || sha(reader.restore(afterSha256)) !== afterSha256) throw refused("COPY_UNREADABLE");
    } finally { reader.close(); }
    return { before: keptCopy(baseSha256), after: keptCopy(afterSha256) };
  } catch (error) {
    if (error instanceof McpError) throw error;
    throw refused(causeOf(error));
  } finally {
    try { journal.close(); } catch { /* what was recorded stands */ }
  }
}

/** Prepare the dated bytes of a creation (no base), under the vault lock, before any effect. A refusal, or an answer
 * that leaves the copy uncertain (it is then abandoned, so the plan can never publish it), throws before any effect. */
export function prepareCreation(publication: ReplacePublication, vault: string, relativePath: string, bytes: Uint8Array,
  kept?: RefusedPreparations) {
  let opened: ReturnType<typeof open>;
  try { opened = open(publication, vault); } catch (error) { throw refused(causeOf(error)); }
  const { journal } = opened;
  try {
    recoverOwnPreparations(journal, kept);
    if (journal.capacityStatus().saturated) throw refused("JOURNAL_SATURATED");
    try {
      journal.preparePublication({ planId: publication.planId, path: relativePath, bytes: Buffer.from(bytes), sha256: sha(bytes), baseSha256: null });
    } catch (error) { keepRefused(kept, journal, publication.planId, bytes, error); throw error; }
    if (journal.preparedStatus(publication.planId)?.copy !== "intact") throw refused("PREPARED_COPY_FAILED");
  } catch (error) {
    try { journal.abandonPublication({ planId: publication.planId }); } catch { /* none was kept */ }
    if (error instanceof McpError) throw error;
    throw refused(causeOf(error));
  } finally {
    try { journal.close(); } catch { /* what was recorded stands */ }
  }
}

/** Under the vault lock, for a dated attempt that stopped before its effect (its row still planned): the copy the save
 * journal may keep for it is abandoned (kept, never published). Throws when it cannot tell, or when it was published. */
export function closeStoppedCopy(publication: ReplacePublication, vault: string) {
  const { journal } = open(publication, vault);
  try {
    const kept = journal.preparedStatus(publication.planId);
    if (kept?.publishedSeq !== undefined) throw new Error("A published copy for a planned row.");
    if (kept && !kept.abandonedAt) journal.abandonPublication({ planId: publication.planId });
  } finally { journal.close(); }
}

/** At recovery: the save journal reads these exact bytes back now. Undefined when it cannot (absent, closed, no copy). */
export function provenKept(publication: ReplacePublication, vault: string, bytes: Uint8Array): KeptCopy | undefined {
  try {
    const { journal, reader } = open(publication, vault);
    try {
      const copy = reader().openReader(journal.directory);
      try { return Buffer.from(bytes).equals(copy.restore(sha(bytes))) ? keptCopy(sha(bytes)) : undefined; } finally { copy.close(); }
    } finally { journal.close(); }
  } catch { return undefined; }
}

/** The staging name of a published replacement, from its plan alone: a receipt names the file kept there even after
 * the worker's images are erased. */
export function stagingNameOf(planId: string) {
  const id = sha(Buffer.from("note-replace-staging\0" + planId, "utf8"));
  return `.optimike-${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20, 32)}.tmp`;
}

/** Keep the bytes an exchange displaced when they are not the version checked: a concurrent write. With `exchange` (the
 * staging name it used, and the bytes that took their place), the save journal also opens the lasting loss that names the
 * displaced version and the plan of that exchange. A recovery runs for any caller, so that plan is found from the staging
 * name among those this journal prepared; without it, this is not the journal that prepared it, and nothing is recorded.
 * True only once that is recorded and the bytes are read back; the displaced file stays under its staging name either way. */
export function captureDisplaced(publication: ReplacePublication, vault: string, relativePath: string, displaced: Uint8Array,
  exchange?: { stageName: string; published: Uint8Array }) {
  // Test seam, inert unless NODE_ENV=test: the save journal refuses this capture.
  const faults = process.env.NODE_ENV === "test" ? process.env.OPTIMIKE_TEST_HEADLESS_FAULT_DIR : undefined;
  if (faults && existsSync(path.join(faults, "fail-capture"))) return false;
  try {
    const { journal } = open(publication, vault);
    const bytes = Buffer.from(displaced);
    try {
      if (exchange) {
        const planId = journal.preparedPlanIds(relativePath).find(id => stagingNameOf(id) === exchange.stageName);
        if (planId === undefined) return false;
        journal.recordDisplacement({ planId, path: relativePath, bytes, published: Buffer.from(exchange.published) });
      } else journal.reconcile(relativePath, bytes);
    } finally { journal.close(); }
  } catch { return false; }
  return provenKept(publication, vault, displaced) !== undefined;
}
