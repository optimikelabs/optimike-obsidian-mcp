import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BaseErrorCode, McpError } from "../../types-global/errors.js";
import { readHeadlessSyncWriteVerdict } from "../upstreamSyncReceipt.js";
import { normalizeVaultPathIdentity, resolveUniqueVaultDiskPath } from "../vaultPathIdentity.js";
import { operationDigest } from "./contract.js";
import { atomicExchangeUnavailable, nativeExclusiveFilesystemMove, nativeFilesystemExchange } from "./filesystemAtomicExchange.js";
import { assertVaultBinding, filesystemIdentity } from "./filesystemVaultIdentity.js";
import { filesystemJournalPath, type FilesystemWriteAuthority, type FilesystemWriteResult, type FilesystemWriteWorkerContext } from "./headlessWriteAuthority.js";

/**
 * Durable multi-image transaction over byte images already authorized by a
 * domain service (ported from #274). Each edit is staged as a witness, fenced
 * by a CAS on name identity and bytes, published by link, exchange or
 * exclusive move under the vault lock, and recorded before and after its
 * dispatch. External processes can observe intermediate states; a divergence
 * stops the transaction and keeps its evidence. No consumer exists yet: moves
 * (tranche 15) and Base rows (tranche 18) adopt it with their own admission.
 */
export type VaultImageEdit = { path: string; before: Buffer | null; after: Buffer | null };
type Image = { sha256: string; bytes: string };
type Edit = { path: string; before: Image | null; after: Image | null };
type State = "planned" | "applying" | "committed" | "conflict" | "uncertain";
type Stage = { original: string | null; prepared: string | null; dispatched?: boolean };
type Row = {
  id: string; digest: string; edits: Edit[]; status: State; next: number; stage?: Stage;
  witnessed?: Array<string | null>; settledAt?: string; cleanupVerified?: boolean; reason?: string;
  divergence?: { path: string; current: Image | null; witness: Image | null; restoreDisplaced: boolean };
};
export type ImageTransactionCommand = {
  kind: "image-transaction"; operationId: string; transactionId: string; digest: string;
  store: string; sync: { file?: string; maximumAge: number };
};
type Observed = { absolute: string; identity: string; hash: string; bytes: Buffer; mode: number };

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const image = (bytes: Buffer | null): Image | null => bytes === null ? null : { sha256: sha256(bytes), bytes: bytes.toString("base64") };
const bytesOf = (img: Image | null) => img && Buffer.from(img.bytes, "base64");
const matches = (state: { hash: string } | undefined, img: Image | null) => img === null ? state === undefined : state?.hash === img.sha256;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const MAX_IMAGES = 128;
const MAX_BYTES = 12 * 1024 * 1024;

function conflict(message: string, reasonCode = "headless_transaction_conflict") {
  return new McpError(BaseErrorCode.CONFLICT, message, { reasonCode, mutationMayHaveApplied: false });
}

function safeRelativePath(value: string): string {
  if (typeof value !== "string" || value.length > 1024 || /[\\:\u0000-\u001f<>"|?*]/u.test(value) || value.split("/").some(part =>
    !part || part !== part.trim() || /[. ]$/u.test(part) || part.startsWith(".") ||
    /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/iu.test(part))) {
    throw new McpError(BaseErrorCode.VALIDATION_ERROR, "Expected an ordinary vault-relative file path.");
  }
  return value;
}

/** Private store next to the authority journal, outside the vault. */
export function imageTransactionStorePath(authority: Pick<FilesystemWriteAuthority, "root" | "journal">) {
  return filesystemJournalPath(authority.root, authority.journal + ".transactions");
}

class Store {
  constructor(private readonly file: string, private readonly binding: string) {}

  private db<T>(work: (db: DatabaseSync) => T): T {
    mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const entry = lstatSync(this.file, { throwIfNoEntry: false });
    if (entry && (!entry.isFile() || entry.nlink !== 1)) throw conflict("The transaction store is not an ordinary file.");
    const db = new DatabaseSync(this.file);
    try {
      // busy_timeout first, so BEGIN IMMEDIATE waits instead of failing.
      db.exec(`PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL; PRAGMA max_page_count=16384;
        CREATE TABLE IF NOT EXISTS vault_image_transactions (vault TEXT NOT NULL, id TEXT NOT NULL, row TEXT NOT NULL, PRIMARY KEY(vault, id));`);
      return work(db);
    } finally { db.close(); }
  }

  load(id: string): Row | undefined {
    const encoded = this.db(db => db.prepare("SELECT row FROM vault_image_transactions WHERE vault=? AND id=?").get(this.binding, id)?.row);
    return typeof encoded === "string" ? JSON.parse(encoded) as Row : undefined;
  }

  /** Only rows are written inside the transaction; no disk observation runs there. */
  save(row: Row, insertOnly = false): Row {
    return this.db(db => {
      db.exec("BEGIN IMMEDIATE");
      try {
        const previous = db.prepare("SELECT row FROM vault_image_transactions WHERE vault=? AND id=?").get(this.binding, row.id)?.row;
        if (insertOnly && typeof previous === "string") {
          db.exec("COMMIT");
          return JSON.parse(previous) as Row;
        }
        db.prepare(`INSERT INTO vault_image_transactions(vault,id,row) VALUES(?,?,?)
          ON CONFLICT(vault,id) DO UPDATE SET row=excluded.row`).run(this.binding, row.id, JSON.stringify(row));
        db.prepare(`DELETE FROM vault_image_transactions WHERE vault=?
          AND json_extract(row,'$.cleanupVerified')=1 AND json_extract(row,'$.settledAt')<?`)
          .run(this.binding, new Date(Date.now() - 30 * 86_400_000).toISOString());
        db.exec("COMMIT");
        return row;
      } catch (error) {
        if (db.isTransaction) db.exec("ROLLBACK");
        throw error;
      }
    });
  }
}

export function transactionStatus(row: Row) {
  return { id: row.id, digest: row.digest, state: row.status,
    files: row.edits.map((edit, index) => ({ path: edit.path,
      state: row.divergence?.path === edit.path ? "uncertain" : index < row.next ? "published" : "pending",
      beforeSha256: edit.before?.sha256 ?? null, afterSha256: edit.after?.sha256 ?? null })),
    ...(row.divergence ? { divergedPath: row.divergence.path } : {}),
    ...(row.reason ? { reasonCode: row.reason } : {}) };
}

/** Main-process side: sealing, status and dispatch to the vault lock worker. */
export class VaultImageTransaction {
  private readonly store: Store;
  private readonly file: string;

  constructor(private readonly authority: FilesystemWriteAuthority, private readonly sync: { file?: string; maximumAge: number }) {
    this.file = imageTransactionStorePath(authority);
    this.store = new Store(this.file, authority.binding);
  }

  private require(id: string): Row {
    const row = UUID.test(id) ? this.store.load(id) : undefined;
    if (!row) throw new McpError(BaseErrorCode.NOT_FOUND, "The filesystem transaction is unavailable.");
    return row;
  }

  /** Durable seal. The same id with other images is refused. */
  seal(requested: readonly VaultImageEdit[], id: string = randomUUID()) {
    if (!UUID.test(id) || !requested.length || requested.length > MAX_IMAGES
      || requested.reduce((size, edit) => size + (edit.before?.length ?? 0) + (edit.after?.length ?? 0), 0) > MAX_BYTES) {
      throw new McpError(BaseErrorCode.VALIDATION_ERROR, "The filesystem transaction exceeds its seal bounds.");
    }
    const edits = requested.map(edit => ({ path: safeRelativePath(edit.path), before: image(edit.before), after: image(edit.after) }));
    if (new Set(edits.map(edit => normalizeVaultPathIdentity(edit.path).toLowerCase())).size !== edits.length
      || edits.some(edit => edit.before?.sha256 === edit.after?.sha256)) {
      throw new McpError(BaseErrorCode.VALIDATION_ERROR, "Each transaction path must change exactly once.");
    }
    const digest = operationDigest({ binding: this.authority.binding, edits });
    const row = this.store.save({ id, digest, edits, status: "planned", next: 0 }, true);
    if (row.digest !== digest) throw conflict("The transaction seal changed.");
    return transactionStatus(row);
  }

  status(id: string) { return transactionStatus(this.require(id)); }

  /** Platform capability: replacements need an exchange, removals an exclusive move. */
  assertSupported(requested: readonly Pick<VaultImageEdit, "before" | "after">[]) {
    if (requested.some(edit => edit.before && edit.after) && !nativeFilesystemExchange()
      || requested.some(edit => !edit.after) && !nativeExclusiveFilesystemMove()) throw atomicExchangeUnavailable();
  }

  async apply(id: string, digest: string) {
    this.require(id);
    await this.authority.lock.run({ kind: "image-transaction", operationId: sha256(Buffer.from(id)), transactionId: id, digest,
      store: this.file, sync: this.sync });
    return this.status(id);
  }

  /** Seal the governed inverse of the witnessed effects. A divergent file stays
   * as evidence and is not a target, unless its displaced edit is restorable. */
  revertPlan(id: string, inverseId?: string) {
    const row = this.require(id);
    const displaced = row.divergence?.restoreDisplaced ? row.divergence : undefined;
    const witnessed = row.status === "committed" || (row.status === "uncertain" && (row.next > 0 || displaced));
    if (!witnessed) throw conflict("The transaction does not have a verified effect to revert.");
    const edits = row.edits.slice(0, row.next).filter(edit => edit.path !== row.divergence?.path);
    if (!edits.length && !displaced) throw conflict("The transaction does not have a verified effect to revert.");
    const inverse = edits.reverse().map(edit => ({ path: edit.path, before: bytesOf(edit.after), after: bytesOf(edit.before) }));
    if (displaced) inverse.unshift({ path: displaced.path, before: bytesOf(displaced.current), after: bytesOf(displaced.witness) });
    return this.seal(inverse, inverseId);
  }
}

/** Test seam, inert unless NODE_ENV=test: trace disk calls, exit at the n-th. */
function cutAfter(): ((call: string) => void) | undefined {
  if (process.env.NODE_ENV !== "test") return undefined;
  const cut = Number(process.env.OPTIMIKE_TEST_IMAGE_TRANSACTION_CUT ?? 0);
  const trace = process.env.OPTIMIKE_TEST_IMAGE_TRANSACTION_TRACE;
  if (!cut && !trace) return undefined;
  let calls = 0;
  return call => {
    if (trace) appendFileSync(trace, call + "\n");
    if (++calls === cut) process.exit(97);
  };
}

/** Worker side, under the vault kernel lock. */
export async function executeImageTransaction(
  context: FilesystemWriteWorkerContext, command: ImageTransactionCommand,
): Promise<FilesystemWriteResult> {
  if (filesystemJournalPath(context.root, command.store) !== command.store || command.store !== context.journal + ".transactions") {
    throw conflict("The transaction store changed.");
  }
  const store = new Store(command.store, context.binding);
  const after = cutAfter();
  const disk = <T>(call: string, work: () => T): T => { const value = work(); after?.(call); return value; };
  const save = (row: Row) => disk("journal.commit", () => store.save(row));
  const row = UUID.test(command.transactionId) ? store.load(command.transactionId) : undefined;
  if (!row) throw new McpError(BaseErrorCode.NOT_FOUND, "The filesystem transaction is unavailable.");
  if (row.digest !== command.digest) throw conflict("The sealed transaction digest does not match.");
  const result = (): FilesystemWriteResult => ({ operationId: command.operationId,
    phase: row.status === "committed" ? "committed" : row.status === "planned" || row.status === "applying" ? "idle" : "conflict",
    ...(row.status === "uncertain" ? { reason: "headless_transaction_uncertain" } : row.reason ? { reason: row.reason } : {}) });

  const admitSync = async () => {
    assertVaultBinding(context.root, context.binding);
    const verdict = await readHeadlessSyncWriteVerdict(context.root, command.sync.file, command.sync.maximumAge);
    if (verdict.refusal) {
      throw new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, "Fresh, bound Sync evidence is required before a filesystem transaction step.",
        { reasonCode: "upstream_sync_write_blocked", syncWriteRefusal: verdict.refusal, mutationMayHaveApplied: row.next > 0 });
    }
  };
  const locate = async (relative: string) => {
    const parent = path.posix.dirname(relative);
    const directory = parent === "." ? context.root : await resolveUniqueVaultDiskPath(context.root, parent);
    assertVaultBinding(context.root, context.binding);
    return path.join(directory, path.posix.basename(relative));
  };
  const snapshot = async (relative: string): Promise<Observed | undefined> => {
    const absolute = await locate(relative);
    return disk("file.observe", () => {
      const entry = lstatSync(absolute, { bigint: true, throwIfNoEntry: false });
      if (!entry) return undefined;
      if (!entry.isFile() || entry.size > BigInt(MAX_BYTES)) throw conflict("A transaction path is not an ordinary file.");
      const bytes = readFileSync(absolute);
      const again = lstatSync(absolute, { bigint: true, throwIfNoEntry: false });
      if (!again || filesystemIdentity(again) !== filesystemIdentity(entry)) throw conflict("A transaction path changed while it was read.");
      return { absolute, identity: filesystemIdentity(entry), hash: sha256(bytes), bytes, mode: Number(entry.mode) & 0o777 };
    });
  };
  const witness = (index: number) => {
    const target = row.edits[index]!.path;
    return path.posix.join(path.posix.dirname(target), `.mcp-tx-${row.id}-${index}.tmp`);
  };
  const syncParent = (file: string) => {
    if (process.platform === "win32") return;
    const handle = disk("directory.open", () => openSync(path.dirname(file), "r"));
    try { disk("directory.fsync", () => fsyncSync(handle)); } finally { closeSync(handle); }
  };
  const cleanWitness = async (index: number) => {
    const observed = await snapshot(witness(index));
    if (!observed) return true;
    const edit = row.edits[index]!;
    if (observed.identity !== row.witnessed?.[index] || !matches(observed, edit.before ?? edit.after)) return false;
    disk("witness.unlink", () => unlinkSync(observed.absolute));
    syncParent(observed.absolute);
    return true;
  };
  const cleanUnpublished = async () => {
    if (!row.stage || row.stage.dispatched || row.next >= row.edits.length) return;
    const staged = await snapshot(witness(row.next));
    if (staged && staged.identity === row.stage.prepared && matches(staged, row.edits[row.next]!.after)) {
      disk("unpublished-stage.unlink", () => unlinkSync(staged.absolute));
      syncParent(staged.absolute);
    }
  };
  // A stopped transaction keeps every image in its row: a published step's
  // witness that is still exactly the recorded entry can go. The divergent
  // file and anything unexpected stay as evidence.
  const cleanStopped = async () => {
    await cleanUnpublished();
    for (let index = 0; index < row.next; index++) {
      if (row.edits[index]!.path !== row.divergence?.path) await cleanWitness(index);
    }
  };
  const diverged = async (edit: Edit, name: string) => {
    const staged = await snapshot(name);
    const untouched = row.next === 0 && !row.stage?.dispatched;
    const actual = await snapshot(edit.path);
    const restoreDisplaced = Boolean(row.stage?.dispatched && edit.before && staged
      && matches(actual, edit.after) && (actual?.identity ?? null) === row.stage.prepared);
    row.divergence = { path: edit.path, current: image(actual?.bytes ?? null), witness: image(staged?.bytes ?? null), restoreDisplaced };
    row.status = untouched ? "conflict" : "uncertain";
    row.settledAt = new Date().toISOString();
    save(row);
    await cleanStopped();
  };
  const prepare = async (edit: Edit, name: string): Promise<Stage | undefined> => {
    const current = await snapshot(edit.path);
    if (!matches(current, edit.before)) return undefined;
    let prepared: string | null = null;
    if (edit.after) {
      const old = await snapshot(name);
      if (old) {
        // The intent was durable before this name was opened; a process can die
        // before recording its identity or even before writing its bytes.
        const proposed = bytesOf(edit.after)!;
        if (!proposed.subarray(0, old.bytes.length).equals(old.bytes)) return undefined;
        disk("unfinished-stage.unlink", () => unlinkSync(old.absolute));
      }
      const absolute = await locate(name);
      const fd = disk("stage.open", () => openSync(absolute, "wx", current?.mode ?? 0o600));
      try {
        disk("stage.write", () => writeFileSync(fd, bytesOf(edit.after)!));
        disk("stage.fsync", () => fsyncSync(fd));
      } finally { disk("stage.close", () => closeSync(fd)); }
      syncParent(absolute);
      const verified = await snapshot(name);
      if (!verified || !matches(verified, edit.after)) return undefined;
      prepared = verified.identity;
    } else if (await snapshot(name)) return undefined;
    row.stage = { original: current?.identity ?? null, prepared };
    save(row);
    return row.stage;
  };
  const finishStep = async (edit: Edit, name: string, stage: Stage): Promise<boolean> => {
    const read = async () => [await snapshot(edit.path), await snapshot(name)] as const;
    const originalMatches = (entry?: Observed) => matches(entry, edit.before) && (entry?.identity ?? null) === stage.original;
    const preparedMatches = (entry?: Observed) => matches(entry, edit.after) && (entry?.identity ?? null) === stage.prepared;
    let [current, staged] = await read();
    // A recorded dispatch is retried only while the CAS still holds the original.
    if (originalMatches(current) && (edit.after ? preparedMatches(staged) : !staged)) {
      await admitSync();
      [current, staged] = await read();
      if (!originalMatches(current) || (edit.after ? !preparedMatches(staged) : Boolean(staged))) return false;
      const target = await locate(edit.path);
      const temporary = await locate(name);
      stage.dispatched = true;
      save(row);
      try {
        if (!edit.before) disk("publish.link", () => linkSync(temporary, target));
        else if (!edit.after) disk("publish.remove", () => nativeExclusiveFilesystemMove()!(target, temporary));
        else disk("publish.exchange", () => nativeFilesystemExchange()!(target, temporary));
      } catch (error) {
        [current, staged] = await read();
        if (originalMatches(current) && (edit.after ? preparedMatches(staged) : !staged)) {
          stage.dispatched = false;
          row.reason = error instanceof McpError && typeof error.details?.reasonCode === "string"
            ? error.details.reasonCode : "headless_publication_failed";
          return false;
        }
        // The name effect can succeed even if its caller fails: classify below.
      }
      [current, staged] = await read();
    }
    if (!preparedMatches(current) || !(edit.before ? originalMatches(staged) : preparedMatches(staged))) return false;
    syncParent(await locate(edit.path));
    [current, staged] = await read();
    return preparedMatches(current) && (edit.before ? originalMatches(staged) : preparedMatches(staged));
  };

  if (row.status === "planned") {
    await admitSync();
    const states: Array<Observed | undefined> = [];
    for (const edit of row.edits) states.push(await snapshot(edit.path));
    if (row.edits.some((edit, index) => !matches(states[index], edit.before))) {
      Object.assign(row, { status: "conflict", settledAt: new Date().toISOString(), cleanupVerified: true });
      save(row);
      return result();
    }
    if (row.edits.some(edit => edit.before && edit.after) && !nativeFilesystemExchange()
      || row.edits.some(edit => !edit.after) && !nativeExclusiveFilesystemMove()) throw atomicExchangeUnavailable();
    row.status = "applying";
    save(row);
  }
  while (row.status === "applying" && row.next < row.edits.length) {
    const edit = row.edits[row.next]!;
    const name = witness(row.next);
    const stage = row.stage ?? await prepare(edit, name);
    if (!stage || !await finishStep(edit, name, stage)) {
      await diverged(edit, name);
      return result();
    }
    row.witnessed ??= [];
    row.witnessed[row.next] = edit.before ? stage.original : stage.prepared;
    row.next++;
    delete row.stage;
    save(row);
  }
  if (row.status === "applying") {
    for (const [index, edit] of row.edits.entries()) {
      const displaced = await snapshot(witness(index));
      if (!matches(await snapshot(edit.path), edit.after)
        || !displaced || displaced.identity !== row.witnessed?.[index] || !matches(displaced, edit.before ?? edit.after)) {
        await diverged(edit, witness(index));
        return result();
      }
    }
    Object.assign(row, { status: "committed", settledAt: new Date().toISOString() });
    save(row);
  }
  if (row.status === "committed" && !row.cleanupVerified) {
    const cleaned: boolean[] = [];
    for (const index of row.edits.keys()) cleaned.push(await cleanWitness(index));
    if (cleaned.every(Boolean)) {
      row.cleanupVerified = true;
      save(row);
    }
  } else if (row.status === "conflict" || row.status === "uncertain") await cleanStopped();
  return result();
}
