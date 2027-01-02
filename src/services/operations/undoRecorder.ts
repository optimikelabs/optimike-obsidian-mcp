import { randomUUID } from "node:crypto";
import path from "node:path";
import { BaseErrorCode, McpError } from "../../types-global/errors.js";
import { logger } from "../../utils/internal/logger.js";
import { requestContextService } from "../../utils/internal/requestContext.js";
import { NOTE_CREATE_MAX_BYTES } from "../noteCreateContract.js";
import { DISK_FULL_MESSAGES } from "../../utils/internal/diskFullMessages.js";
import { changeTrace, runTrace } from "./changeTrace.js";
import type { ObsidianNoteReplacePlan } from "./obsidianNoteReplaceJournal.js";
import type { ChangeImage, ChangeOutcome, ChangeRecorder, PreparedChange, UndoReasonCode } from "./undoContract.js";
import { sealsText, textSha256, UndoStore, type UndoStoreOptions } from "./undoStore.js";
import { withoutDates } from "./undoText.js";

/** Next to the note journal and named after it: one undo file per journal, so per vault profile. */
export function undoFileOf(journalPath: string): string {
  const { dir, name } = path.parse(journalPath);
  return path.join(dir, name.startsWith("obsidian-note-replace-") ? `${name.replace("note-replace", "undo")}.sqlite` : `${name}-undo.sqlite`);
}

const PURGE_CHECK_MS = 60 * 60 * 1000;
const RETRY_DELAY_MS = 100;
export const UNDO_CAPTURE_FAILED = "undo_capture_failed" as const;
const CAPTURE_MESSAGE = "The previous text could not be kept for undo, so nothing was written. Check whether another program holds the undo file, then plan again with a new idempotencyKey. Setting MCP_OBSIDIAN_UNDO_RETENTION_DAYS=0 switches undo off.";

/** Stored by every governed write that stops because its file is no longer the one that was previewed. */
export const CONTENT_CHANGED = "content_changed_since_plan" as const;
const CONTENT_CHANGED_MESSAGE = "The file changed since the preview, or someone is writing in it right now. Nothing was written. Read it again, then make a new preview with a new idempotencyKey.";

/** The refusal shown in the receipt of a write stopped just before its effect: the file changed, or its previous text could not be kept. */
export function undoCaptureRefusal(plan: Pick<ObsidianNoteReplacePlan, "status" | "failure">) {
  if (plan.status === "conflict" && plan.failure === CONTENT_CHANGED) return { refusal: { reasonCode: CONTENT_CHANGED, message: CONTENT_CHANGED_MESSAGE, mutationMayHaveApplied: false as const } };
  if (plan.status !== "rejected") return {};
  if (plan.failure === UNDO_CAPTURE_FAILED) return { refusal: { reasonCode: UNDO_CAPTURE_FAILED, message: CAPTURE_MESSAGE, mutationMayHaveApplied: false as const } };
  if (plan.failure === "disk_full") return { refusal: { reasonCode: "disk_full" as const, message: DISK_FULL_MESSAGES.disk_full, mutationMayHaveApplied: false as const } };
  return {};
}
/** Why a previous text could not be kept, as `prepare` threw it; undefined for any other error. */
export function undoCaptureFailure(error: unknown): string | undefined {
  const reason = error instanceof McpError ? error.details?.reasonCode : undefined;
  return reason === UNDO_CAPTURE_FAILED || reason === "disk_full" ? reason : undefined;
}

export const EARLIER_CHANGES_LOST = "The file of previous texts was damaged and a new one was started. Changes made before that can no longer be undone here; the notes themselves are not affected. Tell the person.";

/** Keeps the replaced texts. The store is opened again after a failure, so a passing problem heals by itself. */
export class UndoRecorder implements ChangeRecorder {
  private opened: UndoStore | undefined;
  private lossesTold = 0;
  private closed = false;
  private purge: NodeJS.Timeout | undefined;
  /** Outcomes not recorded yet, because another server held the file. */
  private readonly unsaved = new Map<string, Exclude<ChangeOutcome, "prepared">>();
  private saving: NodeJS.Timeout | undefined;
  readonly enabled: boolean;

  constructor(private readonly file: string, private readonly options: UndoStoreOptions,
    private readonly denied: (path: string) => boolean = () => false, deniesSome = false) {
    this.enabled = options.retentionDays > 0;
    // Erase what the settings no longer allow to keep, even if nothing is written today.
    try { this.store.forget(this.denied); } catch (error) { this.warn("undoStoreOpen", error); }
    if (deniesSome) try { this.store.eraseDamaged(); } catch (error) { this.warn("undoStoreErase", error); }
    if (this.enabled) this.purgeLater(PURGE_CHECK_MS);
  }

  private purgeLater(delay: number): void {
    this.purge = setTimeout(() => {
      let done = true;
      try { done = this.store.withoutWaiting(() => this.store.purgeIfDue()); } catch (error) { this.warn("undoPurge", error); }
      this.purgeLater(done ? PURGE_CHECK_MS : 1_000);
    }, delay);
    this.purge.unref();
  }

  get store(): UndoStore {
    if (this.closed) throw new Error("The undo store is closed.");
    return this.opened ??= new UndoStore(this.file, this.options);
  }

  /** For the runtime status, which never gives a path. */
  get summary(): string {
    const { retentionDays, maxBytes } = this.options;
    return this.enabled
      ? `Previous texts of changed notes, deleted ones included, are kept ${retentionDays} days for undo (${Math.round(maxBytes / 1024 / 1024)} MB at most): compressed, not encrypted, outside the vault, next to the operation journal. The server prints the file at startup. MCP_OBSIDIAN_UNDO_RETENTION_DAYS=0 keeps none and erases them.`
      : "No previous text is kept for undo (MCP_OBSIDIAN_UNDO_RETENTION_DAYS=0).";
  }
  /** For the person who starts the server, on stderr. */
  get startupLine(): string | undefined {
    return this.enabled ? `Undo: previous texts of changed notes are kept ${this.options.retentionDays} days, not encrypted, in ${this.file}` : undefined;
  }

  /** What the next successful write must say, once: a damaged file was left since the last answer. */
  get untoldLoss(): string | undefined { return (this.opened?.replacements ?? 0) > this.lossesTold ? EARLIER_CHANGES_LOST : undefined; }
  lossTold(): void { this.lossesTold = this.opened?.replacements ?? 0; }

  isDenied(path: string): boolean { return this.denied(path); }

  prepare(change: PreparedChange, images: readonly ChangeImage[]): void {
    if (!this.enabled) return;
    this.unsaved.delete(change.operationId); // An earlier attempt of the same operation: this one starts again.
    const trace = changeTrace.getStore(), run = runTrace.getStore();
    try {
      this.store.putChange({
        operationId: change.operationId, changeRef: change.changeRef, kind: change.kind, tool: change.tool,
        path: change.path, newPath: change.newPath ?? null, otherPaths: [], connection: trace?.connection ?? null, client: null,
        runId: run?.runId ?? null, runIndex: run?.index ?? null, outcome: "prepared", binding: change.bindingFingerprint,
        dateKeys: [...change.dateKeys],
        afterUndatedSha256: change.afterText === undefined ? null
          : [...new Set([change.afterText, ...change.rewrittenTexts ?? []].map((text) => textSha256(withoutDates(text, change.dateKeys))))].join(" "),
        unavailableReason: change.unavailableReason ?? null,
      }, images.filter((image) => !this.denied(image.path)));
    } catch (error) {
      this.warn("undoCapture", error);
      if (undoCaptureFailure(error)) throw error;
      throw new McpError(BaseErrorCode.FORBIDDEN, CAPTURE_MESSAGE, { reasonCode: UNDO_CAPTURE_FAILED, mutationMayHaveApplied: false });
    }
    if (trace) trace.recorded = true;
  }

  settled(operationId: string, outcome: Exclude<ChangeOutcome, "prepared">): void {
    if (!this.enabled || this.closed) return;
    this.unsaved.set(operationId, outcome);
    this.saveOutcomes();
  }
  /** Often learned by a check in the background. Until it is recorded, an undo asks the operation itself. */
  private saveOutcomes(): void {
    clearTimeout(this.saving);
    for (const [operationId, outcome] of this.unsaved) {
      try {
        if (!this.store.withoutWaiting(() => this.store.setOutcome(operationId, outcome))) {
          this.saving = setTimeout(() => this.saveOutcomes(), RETRY_DELAY_MS).unref();
          return;
        }
      } catch (error) { this.warn("undoSettled", error); }
      this.unsaved.delete(operationId);
    }
  }

  /** `reference`: the `planRef` of a governed write; the same operation is listed once. */
  other(tool: string, paths: readonly string[], outcome: "committed" | "uncertain", reference?: string): void {
    if (!this.enabled || this.closed) return;
    try {
      this.store.putOther({
        operationId: reference ?? randomUUID(), changeRef: reference ?? null, kind: "other", tool, path: null, newPath: null,
        otherPaths: paths.filter((path) => !this.denied(path)).slice(0, 50), connection: changeTrace.getStore()?.connection ?? null,
        client: null, runId: null, runIndex: null, outcome, binding: null, dateKeys: [], afterUndatedSha256: null,
        unavailableReason: "undo_not_recorded",
      });
    } catch (error) { this.warn("undoOther", error); }
  }

  close(): void {
    clearTimeout(this.purge);
    // Without waiting for a held file: a server that stops has a few seconds, and an undo then asks the operation itself.
    this.saveOutcomes();
    clearTimeout(this.saving);
    this.closed = true;
    this.opened?.close();
  }

  private warn(operation: string, error: unknown): void {
    // SQLite messages carry no note text; the path of the file is not logged.
    logger.warning(`Undo bookkeeping failed: ${error instanceof Error ? error.name : "error"} ${(error as { errcode?: number })?.errcode ?? ""}`.trim(),
      requestContextService.createRequestContext({ operation }));
  }
}

export type CapturedNote = { path: string; content: string; sha256: string };
/** `undefined`: go on. Otherwise the write must stop before its effect, with this journal outcome and reason. */
export type CaptureRefusal = { outcome: "rejected" | "conflict"; reason: string } | undefined;

/** What the creation, move and deletion adapters call just before their effect. */
export class UndoCapture {
  constructor(private readonly recorder: ChangeRecorder, private readonly read: (path: string) => Promise<CapturedNote>,
    private readonly dateKeys: () => Promise<readonly string[]>) {}

  get enabled(): boolean { return this.recorder.enabled; }
  tooLarge(byteLength: number): UndoReasonCode | undefined {
    return this.enabled && byteLength > NOTE_CREATE_MAX_BYTES ? "undo_note_too_large" : undefined;
  }

  async before(row: ObsidianNoteReplacePlan, change: Pick<PreparedChange, "kind" | "changeRef" | "tool" | "newPath" | "afterText">,
    sealed: ReadonlyArray<{ path: string; sha256: string; byteLength?: number }>, waiting: readonly string[] = []): Promise<CaptureRefusal> {
    if (!this.enabled) return undefined;
    try {
      const unavailableReason = change.kind === "delete" ? this.tooLarge(sealed[0].byteLength ?? 0) : undefined;
      const images: ChangeImage[] = [];
      if (!unavailableReason) {
        for (let at = 0; at < sealed.length; at += 4) {
          const notes = await Promise.all(sealed.slice(at, at + 4).map(({ path }) => this.read(path)));
          for (const [index, note] of notes.entries()) {
            const expected = sealed[at + index];
            // What is kept must be exactly what the sealed operation is about to replace.
            if (note.path !== expected.path || !sealsText(expected.sha256, note.content))
              return { outcome: "conflict", reason: CONTENT_CHANGED };
            images.push({ path: note.path, text: note.content, role: note.path === row.path ? "self" : "neighbour" });
          }
        }
      }
      const prepared = { operationId: row.operationId, path: row.path, bindingFingerprint: row.bindingFingerprint,
        dateKeys: await this.dateKeys(), ...change, ...(unavailableReason ? { unavailableReason } : {}) };
      // The operation does not touch these: one that cannot be read or kept is no reason to stop it.
      const more: ChangeImage[] = [];
      for (let at = 0; at < waiting.length; at += 4)
        await Promise.all(waiting.slice(at, at + 4).map(async (path) => { try { more.push({ path, text: (await this.read(path)).content, role: "neighbour" }); } catch { /* Left out. */ } }));
      if (more.length) try { this.recorder.prepare(prepared, [...images, ...more]); return undefined; } catch { /* Without them, below. */ }
      this.recorder.prepare(prepared, images);
      return undefined;
    } catch (error) {
      return { outcome: "rejected", reason: undoCaptureFailure(error) ?? UNDO_CAPTURE_FAILED };
    }
  }
}
