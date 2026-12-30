import { logger } from "../../utils/internal/logger.js";
import { requestContextService } from "../../utils/internal/requestContext.js";
import type { ClosureKindProfile } from "./administrativeClosure.js";
import type { ObsidianNoteReplaceJournal, UnsettledOperation } from "./obsidianNoteReplaceJournal.js";

/** One operation family: its `reconcile` reads the note and may settle the journal row, never the vault. */
export type ObservedFamily = Pick<ClosureKindProfile, "binding" | "reconcile">;

export type UnsettledOperationObserverOptions = {
  intervalMs?: number;
  /** Operations observed in one pass: a long history is worked through without a burst of reads. */
  batchSize?: number;
  /** In [0, 1): spreads the first pass, so that servers started together do not all read the history at once. */
  random?: () => number;
};

const DEFAULT_INTERVAL_MS = 30_000;
const DEFAULT_BATCH_SIZE = 10;
const MAX_SKIPPED_PASSES = 20;
/**
 * Reads of one unchanged row that may teach nothing before they are spaced out: ten minutes for a recent write, longer
 * than any sealed delay or completion proof.
 */
const UNSPACED_READS = 20;
/** Then an uncertain row waits twice as long each time, up to about two hours. */
const MAX_UNCERTAIN_WAIT_PASSES = 240;
/** Someone may still be waiting for a returned write: ten minutes at most. */
const MAX_APPLYING_WAIT_PASSES = 20;
/** Payloads read in one pass to learn which vault rows were sealed for; each row is read once. */
const MAX_SEAL_READS = 200;
/** The first pass comes one interval after the start, plus a random share of this. */
const MAX_FIRST_PASS_SPREAD_MS = 120_000;

/**
 * Asks `status` for the operations nobody came back for.
 *
 * A deferred write is settled by a later `status`. When the agent never calls it, or the server restarts first, the
 * row stayed unsettled although the note held exactly the sealed content. This observer makes that same read-only
 * call: the row becomes `committed` only on the family's own sealed proof, and stays `outcome_unknown` otherwise.
 * It never plans, applies, recovers or closes anything. The open vault may not be the one a row was sealed for: such a
 * row is left exactly as it is, for the day its own vault answers.
 */
export class UnsettledOperationObserver {
  /** Revision of each uncertain row this process has read after its sealed delay: read again only if the row changes. */
  private readonly observed = new Map<string, string>();
  private readonly lastPass = new Map<string, number>();
  /** Rows read without a conclusion: how often at this revision, and the first pass that may read them again. */
  private readonly inconclusive = new Map<string, { updatedAt: string; reads: number; due: number }>();
  /** What each row was sealed for. It never changes, so whether a row concerns the open vault is decided afresh in
   * every pass. No family: a kind this server does not observe, or a damaged row. */
  private readonly sealed = new Map<string, { family?: ObservedFamily; binding?: string }>();
  private readonly batchSize: number;
  private readonly intervalMs: number;
  private readonly random: () => number;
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
    private readonly families: ReadonlyMap<string, ObservedFamily>,
    options: UnsettledOperationObserverOptions = {},
  ) {
    this.intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
    this.batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
    this.random = options.random ?? Math.random;
  }

  start(): void {
    if (this.timer || this.stopped) return;
    this.timer = setTimeout(() => {
      this.timer = setInterval(() => void this.tick(), this.intervalMs);
      this.timer.unref();
      void this.tick();
    }, this.intervalMs + Math.floor(this.random() * MAX_FIRST_PASS_SPREAD_MS));
    this.timer.unref();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer); // also clears an interval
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
    this.passes += 1;
    try {
      const due = this.due(this.journal.listUnsettledOperations());
      if (due.length === 0) return 0;
      const batch = this.next(due, await this.probe());
      let observed = 0;
      for (const { row, family } of batch) {
        if (this.stopped) break;
        this.lastPass.set(row.operationId, this.passes);
        const plan = this.journal.get(row.operationId);
        // An executor may still own an `applying` row until its write attempt has returned: leave it alone.
        if (!plan || (plan.status === "applying" && !plan.settlementDeferred)) continue;
        observed += 1;
        let concluded = false;
        try {
          // The vault may have been switched during the read, so its identity is checked again before the row is put
          // aside.
          concluded = await family.reconcile(row.operationId) === true && row.status === "outcome_unknown" &&
            family.binding(await this.probe()) === plan.bindingFingerprint;
        } catch { /* Unreadable note or damaged row: it keeps its state, and the next rows still get their turn. */ }
        // Not read, or read too early: the row comes back in a later pass.
        if (concluded) this.observed.set(row.operationId, row.updatedAt);
        else this.postpone(row);
      }
      return observed;
    } finally {
      this.running = false;
    }
  }

  /** A family reports a failed read and an early one alike: only their number tells a row that will not settle. */
  private postpone(row: UnsettledOperation): void {
    const last = this.inconclusive.get(row.operationId);
    const reads = last?.updatedAt === row.updatedAt ? last.reads + 1 : 1;
    const longest = row.status === "applying" ? MAX_APPLYING_WAIT_PASSES : MAX_UNCERTAIN_WAIT_PASSES;
    const wait = reads < UNSPACED_READS ? 1 : Math.min(2 ** (reads - UNSPACED_READS + 1), longest);
    this.inconclusive.set(row.operationId, { updatedAt: row.updatedAt, reads, due: this.passes + wait });
  }

  /** The family that can read this row in the vault that answers; none when the row concerns another vault. */
  private familyFor(row: UnsettledOperation, bridge: unknown, budget: { seals: number }): ObservedFamily | undefined {
    let sealed = this.sealed.get(row.operationId);
    if (!sealed) {
      if (budget.seals <= 0) return undefined;
      budget.seals -= 1;
      sealed = {};
      try {
        const plan = this.journal.get(row.operationId);
        if (!plan) return undefined;
        sealed = { family: this.families.get(plan.projection?.kind ?? "obsidian.note.replace"), binding: plan.bindingFingerprint };
      } catch (error) {
        // A journal that cannot be read ends the pass; a damaged row only loses its own turn.
        if ((error as NodeJS.ErrnoException).code === "ERR_SQLITE_ERROR") throw error;
      }
      this.sealed.set(row.operationId, sealed);
    }
    return sealed.family?.binding(bridge) === sealed.binding ? sealed.family : undefined;
  }

  private isDue(row: UnsettledOperation): boolean {
    if (row.status !== "applying" && this.observed.get(row.operationId) === row.updatedAt) return false;
    const last = this.inconclusive.get(row.operationId);
    return last?.updatedAt !== row.updatedAt || this.passes >= last.due;
  }

  private due(rows: UnsettledOperation[]): UnsettledOperation[] {
    const present = new Set(rows.map((row) => row.operationId));
    for (const map of [this.observed, this.lastPass, this.inconclusive, this.sealed]) {
      for (const id of map.keys()) if (!present.has(id)) map.delete(id);
    }
    return rows.filter((row) => this.isDue(row));
  }

  /**
   * Half a pass for the newest rows, because the proof of a recent write expires; the rest for the least recently
   * observed ones, so that a row that cannot settle never blocks the others. Another vault may answer on this port, or
   * this Bridge may lack a family: nothing it says concerns such a row, which takes nobody's place.
   */
  private next(due: UnsettledOperation[], bridge: unknown): Array<{ row: UnsettledOperation; family: ObservedFamily }> {
    const batch: Array<{ row: UnsettledOperation; family: ObservedFamily }> = [], budget = { seals: MAX_SEAL_READS };
    const fill = (rows: UnsettledOperation[], size: number) => {
      for (const row of rows) {
        if (batch.length >= size) return;
        const family = this.familyFor(row, bridge, budget);
        if (family) batch.push({ row, family });
      }
    };
    // The journal lists the newest row first.
    fill(due, Math.floor(this.batchSize / 2));
    const newest = new Set(batch.map(({ row }) => row));
    fill(due.filter((row) => !newest.has(row))
      .sort((a, b) => (this.lastPass.get(a.operationId) ?? 0) - (this.lastPass.get(b.operationId) ?? 0)), this.batchSize);
    return batch;
  }
}
