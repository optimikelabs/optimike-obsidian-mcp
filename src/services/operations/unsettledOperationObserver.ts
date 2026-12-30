import { logger } from "../../utils/internal/logger.js";
import { requestContextService } from "../../utils/internal/requestContext.js";
import type { ObsidianNoteReplaceJournal, UnsettledOperation } from "./obsidianNoteReplaceJournal.js";

/** One `status` call for an operation family: it reads the note and may settle the journal row, never the vault. */
export type OperationObserver = (operationId: string) => Promise<unknown>;

export type UnsettledOperationObserverOptions = {
  intervalMs?: number;
  /** Operations observed in one pass: a long history is worked through without a burst of reads. */
  batchSize?: number;
};

const DEFAULT_INTERVAL_MS = 30_000;
const DEFAULT_BATCH_SIZE = 10;
const MAX_SKIPPED_PASSES = 20;

/**
 * Asks `status` for the operations nobody came back for.
 *
 * A deferred write is settled by a later `status`. When the agent never calls it, or the server restarts first, the
 * row stayed unsettled although the note held exactly the sealed content. This observer makes that same read-only
 * call: the row becomes `committed` only on the family's own sealed proof, and stays `outcome_unknown` otherwise.
 * It never plans, applies, recovers or closes anything.
 */
export class UnsettledOperationObserver {
  /** Revision of each uncertain row already observed by this process: it is read again only if the row changes. */
  private readonly observed = new Map<string, string>();
  private readonly lastPass = new Map<string, number>();
  private readonly batchSize: number;
  private readonly intervalMs: number;
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private stopped = false;
  private passes = 0;
  private failures = 0;
  private skip = 0;

  constructor(
    private readonly journal: Pick<ObsidianNoteReplaceJournal, "listUnsettledOperations" | "get">,
    /** Rejects while Obsidian cannot answer: an unreachable Bridge says nothing about a note. */
    private readonly probe: () => Promise<unknown>,
    private readonly families: ReadonlyMap<string, OperationObserver>,
    options: UnsettledOperationObserverOptions = {},
  ) {
    this.intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
    this.batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
  }

  start(): void {
    if (this.timer || this.stopped) return;
    this.timer = setInterval(() => void this.tick(), this.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  private async tick(): Promise<void> {
    if (this.skip > 0) {
      this.skip -= 1;
      return;
    }
    try {
      await this.pass();
      this.failures = 0;
    } catch (error) {
      // Obsidian closed or journal busy: wait longer each time, up to about ten minutes.
      this.skip = Math.min(2 ** this.failures, MAX_SKIPPED_PASSES);
      this.failures += 1;
      if (this.stopped || this.failures > 1) return;
      logger.debug(
        `Unsettled operations were not observed; the next pass will retry: ${error instanceof Error ? error.message : String(error)}`,
        requestContextService.createRequestContext({ operation: "unsettledOperationObserver" }),
      );
    }
  }

  /** One bounded pass. Resolves to the number of operations observed. */
  async pass(): Promise<number> {
    if (this.running || this.stopped) return 0;
    this.running = true;
    try {
      const batch = this.next(this.journal.listUnsettledOperations());
      if (batch.length === 0) return 0;
      await this.probe();
      this.passes += 1;
      let observed = 0;
      for (const row of batch) {
        if (this.stopped) break;
        this.lastPass.set(row.operationId, this.passes);
        if (row.status === "outcome_unknown") this.observed.set(row.operationId, row.updatedAt);
        const plan = this.journal.get(row.operationId);
        // An executor may still own an `applying` row until its write attempt has returned: leave it alone.
        if (!plan || (plan.status === "applying" && !plan.settlementDeferred)) continue;
        const observe = this.families.get(plan.projection?.kind ?? "obsidian.note.replace");
        if (!observe) continue;
        try { await observe(row.operationId); }
        catch { /* Unreadable note or damaged row: it keeps its state, and the next rows still get their turn. */ }
        observed += 1;
      }
      return observed;
    } finally {
      this.running = false;
    }
  }

  /** Never observed first, then the least recently observed, so a row that cannot settle never blocks the others. */
  private next(rows: UnsettledOperation[]): UnsettledOperation[] {
    const present = new Set(rows.map((row) => row.operationId));
    for (const map of [this.observed, this.lastPass]) {
      for (const id of map.keys()) if (!present.has(id)) map.delete(id);
    }
    return rows
      .filter((row) => row.status === "applying" || this.observed.get(row.operationId) !== row.updatedAt)
      .sort((a, b) => (this.lastPass.get(a.operationId) ?? 0) - (this.lastPass.get(b.operationId) ?? 0))
      .slice(0, this.batchSize);
  }
}
