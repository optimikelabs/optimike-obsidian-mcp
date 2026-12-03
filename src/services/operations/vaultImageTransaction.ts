import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, linkSync, mkdirSync, openSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BaseErrorCode, McpError } from "../../types-global/errors.js";
import { requestContextService } from "../../utils/index.js";
import { assertHeadlessSyncWriteAllowed } from "../upstreamSyncEvidence.js";
import { assertWriteAllowed } from "../writePolicy.js";
import { operationDigest } from "./contract.js";
import { atomicExchangeUnavailable, nativeExclusiveFilesystemMove, nativeFilesystemExchange } from "./filesystemAtomicExchange.js";
import { HeadlessVaultFiles, foldedPath, missing, safeRelativePath, sha256 } from "./headlessVaultFiles.js";
import { filesystemJournalPath, headlessVaultWriteLock, headlessWriteJournalPath, vaultIdentity } from "./headlessWriteAuthority.js";
import { headlessWriteHistorySchema } from "./headlessWriteHistory.js";

export type VaultImageEdit = { path: string; before: Buffer | null; after: Buffer | null };
type Image = { sha256: string; bytes: string };
type Edit = { path: string; before: Image | null; after: Image | null };
type State = "planned" | "applying" | "committed" | "conflict" | "uncertain";
type Stage = { original: string | null; prepared: string | null; dispatched?: boolean };
type Row = {
  id: string; digest: string; edits: Edit[]; status: State; next: number; stage?: Stage;
  witnessed?: Array<string | null>;
  settledAt?: string; cleanupVerified?: boolean;
  reason?: string;
  divergence?: { path: string; current: Image | null; witness: Image | null; restoreDisplaced: boolean };
};
const image = (bytes: Buffer | null): Image | null => bytes === null
  ? null : { sha256: sha256(bytes), bytes: bytes.toString("base64") };
const bytes = (img: Image | null) => img && Buffer.from(img.bytes, "base64");
const matches = (state: { hash: string } | undefined, img: Image | null) => img === null
  ? state === undefined : state?.hash === img.sha256;
const maxImages = 128;
const maxBytes = 12 * 1024 * 1024;

/** Durable local transaction over byte images already authorized and compiled by
 * the domain service. Effects are ordered, individually fenced, and reversible.
 * External processes can observe intermediate states. */
export class VaultImageTransaction {
  private readonly root: string;
  private readonly journal: string;
  private readonly binding: string;
  private readonly files: HeadlessVaultFiles;
  private readonly context = requestContextService.createRequestContext({ operation: "VaultImageTransaction" });

  constructor(root: string, journal = headlessWriteJournalPath(root),
    private readonly afterDiskCall?: (call: string) => void, private readonly trashFolder?: string) {
    this.root = realpathSync.native(root);
    this.journal = filesystemJournalPath(this.root, journal);
    this.binding = vaultIdentity(this.root);
    this.files = new HeadlessVaultFiles(this.root);
  }

  private disk<T>(call: string, work: () => T): T {
    const result = work();
    this.afterDiskCall?.(call);
    return result;
  }

  private db<T>(work: (db: DatabaseSync) => T): T {
    mkdirSync(path.dirname(this.journal), { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(this.journal);
    try {
      db.exec(`PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS vault_image_transactions (
          vault TEXT NOT NULL, id TEXT NOT NULL, row TEXT NOT NULL, PRIMARY KEY(vault, id)
        );
        ${headlessWriteHistorySchema}`);
      return work(db);
    } finally { db.close(); }
  }

  private load(id: string): Row | undefined {
    const encoded = this.db(db => db.prepare("SELECT row FROM vault_image_transactions WHERE vault=? AND id=?")
      .get(this.binding, id)?.row);
    return typeof encoded === "string" ? JSON.parse(encoded) as Row : undefined;
  }

  private save(row: Row, audit = true): void {
    this.disk("journal.commit", () => this.db(db => {
      db.exec("BEGIN IMMEDIATE");
      db.prepare(`INSERT INTO vault_image_transactions(vault,id,row) VALUES(?,?,?)
        ON CONFLICT(vault,id) DO UPDATE SET row=excluded.row`).run(this.binding, row.id, JSON.stringify(row));
      const event = row.status === "planned" ? "requested" : row.status === "committed" ? "confirmed"
        : row.status === "conflict" ? "failed" : row.status;
      if (audit) db.prepare(`INSERT INTO headless_write_history(family,operation_id,state,observed_at,proof_json)
        VALUES('images',?,?,?,?)`)
        .run(row.id, event, new Date().toISOString(), JSON.stringify({ next: row.next,
          ...(event === "requested" ? { edits: row.edits.map(edit => ({ path: edit.path,
            beforeSha256: edit.before?.sha256 ?? null, afterSha256: edit.after?.sha256 ?? null })) } : {}) }));
      db.prepare(`DELETE FROM vault_image_transactions WHERE vault=?
        AND json_extract(row,'$.cleanupVerified')=1 AND json_extract(row,'$.settledAt')<?`)
        .run(this.binding, new Date(Date.now() - 30 * 86_400_000).toISOString());
      db.exec("COMMIT");
    }));
  }

  private require(id: string): Row {
    const row = this.load(id);
    if (!row) throw new McpError(BaseErrorCode.NOT_FOUND, "The filesystem transaction is unavailable.");
    return row;
  }

  async seal(requested: readonly VaultImageEdit[], id = randomUUID() as string) {
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(id) ||
        !requested.length || requested.length > maxImages ||
        requested.reduce((size, edit) => size + (edit.before?.length ?? 0) + (edit.after?.length ?? 0), 0) > maxBytes) {
      throw new McpError(BaseErrorCode.VALIDATION_ERROR, "The filesystem transaction exceeds its seal bounds.");
    }
    const edits = requested.map(edit => ({ path: safeRelativePath(edit.path, this.isTrash(edit.path)),
      before: image(edit.before), after: image(edit.after) }));
    if (new Set(edits.map(edit => foldedPath(edit.path))).size !== edits.length ||
        edits.some(edit => edit.before?.sha256 === edit.after?.sha256)) {
      throw new McpError(BaseErrorCode.VALIDATION_ERROR, "Each transaction path must change exactly once.");
    }
    return headlessVaultWriteLock(this.root, this.journal).run(async () => {
      const digest = operationDigest({ binding: this.binding, edits });
      const previous = this.load(id);
      if (previous && previous.digest !== digest) throw this.conflict("The transaction seal changed.");
      if (!previous) this.save({ id, digest, edits, status: "planned", next: 0 });
      return this.status(id);
    });
  }

  status(id: string) {
    const row = this.require(id);
    return { id: row.id, digest: row.digest, state: row.status,
      files: row.edits.map((edit, index) => ({ path: edit.path,
        state: row.divergence?.path === edit.path ? "uncertain" : index < row.next ? "published" : "pending",
        beforeSha256: edit.before?.sha256 ?? null, afterSha256: edit.after?.sha256 ?? null })),
      ...(row.divergence ? { divergedPath: row.divergence.path } : {}),
      ...(row.reason ? { reasonCode: row.reason } : {}) };
  }

  has(id: string) { return this.load(id) !== undefined; }

  cleanupCommitted(id: string) {
    return headlessVaultWriteLock(this.root, this.journal).run(async () => {
      const row = this.require(id);
      if (row.status === "committed") this.cleanKnownWitnesses(row);
    });
  }

  assertSupported(requested: readonly VaultImageEdit[]) {
    if (requested.some(edit => edit.before && edit.after) && !nativeFilesystemExchange() ||
        requested.some(edit => !edit.after) && !nativeExclusiveFilesystemMove()) throw atomicExchangeUnavailable();
  }

  private conflict(message: string) {
    return new McpError(BaseErrorCode.CONFLICT, message, { reasonCode: "headless_transaction_conflict" });
  }

  private isTrash(relative: string) {
    return this.trashFolder !== undefined && relative.startsWith(this.trashFolder + "/");
  }

  private snapshot(relative: string) {
    return this.disk("file.observe", () => this.files.state(relative, {
      readBytes: true, allowMissingParents: this.isTrash(relative),
    }));
  }

  private witness(row: Row, index: number) {
    const target = row.edits[index]!.path;
    return path.posix.join(path.posix.dirname(target), `.mcp-tx-${row.id}-${index}.tmp`);
  }

  private syncParent(file: string) {
    if (process.platform === "win32") return;
    const handle = this.disk("directory.open", () => openSync(path.dirname(file), "r"));
    try { this.disk("directory.fsync", () => fsyncSync(handle)); }
    finally { this.disk("directory.close", () => closeSync(handle)); }
  }

  private cleanWitness(row: Row, index: number) {
    const witness = this.witness(row, index);
    const observed = this.snapshot(witness);
    if (!observed) return true;
    const edit = row.edits[index]!;
    const known = edit.before ?? edit.after;
    if (observed.identity !== row.witnessed?.[index] || !matches(observed, known)) return false;
    const absolute = this.files.locate(witness);
    this.disk("witness.unlink", () => unlinkSync(absolute));
    this.syncParent(absolute);
    return true;
  }

  private cleanKnownWitnesses(row: Row) {
    if (row.cleanupVerified) return;
    if (row.edits.map((_edit, index) => this.cleanWitness(row, index)).every(Boolean)) {
      row.cleanupVerified = true;
      this.save(row, false);
    }
  }

  private prepare(row: Row, edit: Edit, witness: string) {
    const current = this.snapshot(edit.path);
    if (!matches(current, edit.before)) return;
    let prepared: string | null = null;
    if (edit.after) {
      const old = this.snapshot(witness);
      if (old) {
        // Intent was durable before this stage name was opened. A process can
        // die before recording its inode or even before writing its bytes.
        const proposed = bytes(edit.after)!;
        if (!old.bytes || !proposed.subarray(0, old.bytes.length).equals(old.bytes)) return;
        this.disk("unfinished-stage.unlink", () => unlinkSync(old.absolute));
      }
      const absolute = this.files.locate(witness);
      const fd = this.disk("stage.open", () => openSync(absolute, "wx", current?.mode ?? 0o600));
      try {
        this.disk("stage.write", () => writeFileSync(fd, bytes(edit.after)!));
        this.disk("stage.fsync", () => fsyncSync(fd));
      } finally { this.disk("stage.close", () => closeSync(fd)); }
      this.syncParent(absolute);
      const verified = this.snapshot(witness);
      if (!verified || !matches(verified, edit.after)) return;
      prepared = verified.identity;
    } else if (this.snapshot(witness)) return;
    row.stage = { original: current?.identity ?? null, prepared };
    this.save(row);
    return row.stage;
  }

  private diverged(row: Row, edit: Edit, witness: string) {
    const staged = this.snapshot(witness);
    const untouched = row.next === 0 && !row.stage?.dispatched;
    const actual = this.snapshot(edit.path);
    const restoreDisplaced = Boolean(row.stage?.dispatched && edit.before && staged &&
      matches(actual, edit.after) && (actual?.identity ?? null) === row.stage.prepared);
    row.divergence = { path: edit.path,
      current: image(actual?.bytes ?? null), witness: image(staged?.bytes ?? null), restoreDisplaced };
    row.status = untouched ? "conflict" : "uncertain";
    row.settledAt = new Date().toISOString();
    this.save(row);
    this.cleanUnpublished(row);
  }

  private cleanUnpublished(row: Row) {
    if (!row.stage || row.stage.dispatched || row.next >= row.edits.length) return;
    const staged = this.snapshot(this.witness(row, row.next));
    const edit = row.edits[row.next]!;
    if (staged && staged.identity === row.stage.prepared && matches(staged, edit.after)) {
      this.disk("unpublished-stage.unlink", () => unlinkSync(staged.absolute));
      this.syncParent(staged.absolute);
    }
  }

  private async finishStep(row: Row, edit: Edit, witness: string, stage: Stage): Promise<boolean> {
    const read = () => [this.snapshot(edit.path), this.snapshot(witness)] as const;
    const originalMatches = (entry: ReturnType<HeadlessVaultFiles["state"]>) =>
      matches(entry, edit.before) && (entry?.identity ?? null) === stage.original;
    const preparedMatches = (entry: ReturnType<HeadlessVaultFiles["state"]>) =>
      matches(entry, edit.after) && (entry?.identity ?? null) === stage.prepared;
    let [current, staged] = read();
    if (originalMatches(current) && (edit.after ? preparedMatches(staged) : !staged)) {
      await assertHeadlessSyncWriteAllowed(this.context, this.root);
      [current, staged] = read();
      if (!originalMatches(current) || (edit.after ? !preparedMatches(staged) : Boolean(staged))) return false;
      const target = this.files.locate(edit.path);
      const temporary = this.files.locate(witness);
      stage.dispatched = true;
      this.save(row);
      try {
        if (!edit.before) this.disk("publish.link", () => linkSync(temporary, target));
        else if (!edit.after) this.disk("publish.remove", () => nativeExclusiveFilesystemMove()!(target, temporary));
        else this.disk("publish.exchange", () => nativeFilesystemExchange()!(target, temporary));
      } catch (error) {
        [current, staged] = read();
        if (originalMatches(current) && (edit.after ? preparedMatches(staged) : !staged)) {
          stage.dispatched = false;
          row.reason = error instanceof McpError && typeof error.details?.reasonCode === "string"
            ? error.details.reasonCode : "headless_publication_failed";
          return false;
        }
        // The name effect can succeed even if its caller fails. Classify it
        // by rereading the current name and its witness below.
      }
      [current, staged] = read();
    }
    if (!preparedMatches(current) || !(edit.before ? originalMatches(staged) : preparedMatches(staged))) return false;
    this.syncParent(this.files.locate(edit.path));
    [current, staged] = read();
    return preparedMatches(current) && (edit.before ? originalMatches(staged) : preparedMatches(staged));
  }

  apply(id: string, digest: string) {
    return headlessVaultWriteLock(this.root, this.journal).run(async () => {
      if (vaultIdentity(this.root) !== this.binding) throw this.conflict("The vault binding changed.");
      const row = this.require(id);
      if (row.digest !== digest) throw this.conflict("The sealed transaction digest does not match.");
      for (const edit of row.edits) assertWriteAllowed({
        operation: "headless_vault_transaction", action: "apply", allowInGuarded: true,
        target: edit.path, targetType: "filePath", destructive: edit.after === null, batchCount: row.edits.length,
      });
      if (row.status === "planned") {
        await assertHeadlessSyncWriteAllowed(this.context, this.root);
        if (row.edits.some(edit => !matches(this.snapshot(edit.path), edit.before))) {
          row.status = "conflict";
          row.settledAt = new Date().toISOString();
          row.cleanupVerified = true;
          this.save(row);
          return this.status(id);
        }
        this.assertSupported(row.edits.map(edit => ({ path: edit.path, before: bytes(edit.before), after: bytes(edit.after) })));
        row.status = "applying";
        this.save(row);
      }
      while (row.status === "applying" && row.next < row.edits.length) {
        const edit = row.edits[row.next]!;
        const witness = this.witness(row, row.next);
        if (!edit.before && this.isTrash(edit.path)) {
          await assertHeadlessSyncWriteAllowed(this.context, this.root);
          this.disk("trash.parents", () => this.files.createTrashParents(edit.path));
        }
        const stage = row.stage ?? this.prepare(row, edit, witness);
        if (!stage || !await this.finishStep(row, edit, witness, stage)) {
          this.diverged(row, edit, witness);
          return this.status(id);
        }
        row.witnessed ??= [];
        row.witnessed[row.next] = edit.before ? stage.original : stage.prepared;
        row.next++;
        delete row.stage;
        this.save(row);
      }
      if (row.status === "applying") {
        for (const [index, edit] of row.edits.entries()) {
          const witness = this.witness(row, index);
          const displaced = this.snapshot(witness);
          if (!matches(this.snapshot(edit.path), edit.after) ||
              !displaced || displaced.identity !== row.witnessed?.[index] || !matches(displaced, edit.before ?? edit.after)) {
            this.diverged(row, edit, witness);
            return this.status(id);
          }
        }
        row.status = "committed";
        row.settledAt = new Date().toISOString();
        this.save(row);
      }
      if (row.status === "committed") this.cleanKnownWitnesses(row);
      else if (row.status === "conflict" || row.status === "uncertain") this.cleanUnpublished(row);
      return this.status(id);
    });
  }

  /** Seal a governed inverse of the witnessed effects. Divergent files stay
   * available as evidence and do not become write targets of a partial inverse. */
  async revertPlan(id: string, inverseId?: string) {
    const row = this.require(id);
    const displaced = row.divergence?.restoreDisplaced ? row.divergence : undefined;
    const witnessed = row.status === "committed" || row.status === "uncertain" && (row.next > 0 || displaced);
    if (!witnessed) throw this.conflict("The transaction does not have a verified effect to revert.");
    const edits = row.edits.slice(0, row.next).filter(edit => edit.path !== row.divergence?.path);
    if (!edits.length && !displaced) throw this.conflict("The transaction does not have a verified effect to revert.");
    const inverse = edits.reverse().map(edit => ({
      path: edit.path, before: bytes(edit.after), after: bytes(edit.before),
    }));
    if (displaced) inverse.unshift({ path: displaced.path, before: bytes(displaced.current), after: bytes(displaced.witness) });
    return this.seal(inverse, inverseId);
  }
}
