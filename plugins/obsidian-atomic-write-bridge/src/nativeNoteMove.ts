import {
  NATIVE_MOVE_BASE_NEIGHBORS,
  NATIVE_MOVE_BASE_REFERENCES,
  NATIVE_MOVE_MAX_NEIGHBORS,
  NATIVE_MOVE_MAX_REFERENCES,
  isShortSeal,
  nativeDigest,
  nativeGraphDigest,
  nativeMovePaths,
  nativeMoveRepairWindowMs,
  sealNativeMove,
  type NativeMoveApply,
  type NativeMoveObservation,
  type NativeMovePreflight,
  type NativeMovePreflightAnswer,
  type NativeSemanticNote,
} from "../../../src/services/nativeNoteMoveContract.js";

export class NativeMoveBeforeEffectConflict extends Error {}

/** A file or the links changed while they were read: reading again a little later may give a stable answer. */
export class NativeMoveUnsettled extends Error { constructor() { super("metadata_snapshot_unavailable"); } }
/** After a move, a date plugin writes each rewritten note again: about five seconds for two hundred of them. */
const SETTLE_WAIT_MS = 10_000;
const SETTLE_POLL_MS = 200;

/** A refusal caused by one precise file: one that cites the note, or the note itself. The file is named, nothing else is. */
export class NativeMoveBlockedByFile extends Error {
  constructor(readonly reason: "note_being_edited" | "citing_file_unsupported" | "move_reference_limit", readonly path: string) { super(reason); }
}

/** Closed refusal vocabulary the routes may disclose; anything else is reported as native_move_failed. */
export const NATIVE_MOVE_SAFE_REASONS: ReadonlySet<string> = new Set([
  "invalid_native_request", "invalid_note_path", "same_or_case_only_path", "native_moves_disabled",
  "native_preference_unavailable", "destination_not_free", "move_neighborhood_limit", "move_reference_limit",
  "move_snapshot_byte_limit", "metadata_snapshot_unavailable", "physical_path_unsupported",
  "update_links_disabled_for_linked_note", "native_operation_identity_conflict",
]);

type LinkCoverage = Record<"outgoing" | "unresolved" | "backlinks", { available: boolean; truncated: boolean }>;

/** A note whose links are unobservable is refused as unavailable; one whose links, unresolved links or
 * backlinks exceed the per-note bound cannot be sealed completely and is refused as move_reference_limit,
 * never a partial seal. move_neighborhood_limit stays reserved for the source's incoming-note bound. */
export function linkCoverageRefusal(coverage: LinkCoverage): string | null {
  if (Object.values(coverage).some((part) => !part.available)) return "metadata_snapshot_unavailable";
  if (Object.values(coverage).some((part) => part.truncated)) return "move_reference_limit";
  return null;
}

/** Public 400 payload of a refused native-move route; never echoes paths or messages. */
export function nativeMoveRefusal(error: unknown) {
  const message = error instanceof Error ? error.message : "";
  if (error instanceof NativeMoveBlockedByFile) {
    return { ok: false as const, contractVersion: 1 as const, retryable: false,
      error: { code: "native_move_rejected", reasonCode: error.reason, blockingPath: error.path,
        message: "The native move request could not be admitted or observed." } };
  }
  return { ok: false as const, contractVersion: 1 as const, retryable: false,
    error: { code: "native_move_rejected", reasonCode: NATIVE_MOVE_SAFE_REASONS.has(message) ? message : "native_move_failed",
      message: "The native move request could not be admitted or observed." } };
}
export type NativeMoveClock = { epoch: string; resolved: number };
export interface NativeMoveHost {
  binding(): string;
  enabled(): boolean;
  preference(): boolean | null;
  clock(): NativeMoveClock;
  absent(path: string): Promise<boolean>;
  /** Folders to create for this destination, parents first; `null` when another file or a name differing by case is in the way. */
  missingFolders(path: string): string[] | null;
  /** Throws `NativeMoveBlockedByFile` when one of the files has changes Obsidian has not saved yet. */
  assertSettled(paths: readonly string[]): void;
  /** `moved`: the note to move, refused as `move_neighborhood_limit` when more files cite it than any move allows.
   * `maxReferences`: the most links it may hold, `NATIVE_MOVE_MAX_REFERENCES` unless named. */
  note(path: string, moved?: boolean, maxReferences?: number): Promise<NativeSemanticNote>;
  /** Files that cite another note of the name this one leaves or takes, by a link Obsidian will write again. */
  attracted(sourcePath: string, destinationPath: string): string[];
  /** Must revalidate the source/destination/preference immediately before renameFile,
   * then admit the effect fence token in the same tick that starts the first effect.
   * `renamed` is called when Obsidian has returned, before any wait for the repaired files. */
  rename(plan: NativeMovePreflight, fence?: NativeMoveApply["fence"], renamed?: () => void): Promise<{ afterSha256: string; barrier: NativeMoveClock;
    /** Whether the destination still holds the file that was moved, whatever was written in it since. */
    sameFile?: () => boolean }>;
}

type Entry = {
  requestDigest: string;
  request: NativeMoveApply;
  observation: NativeMoveObservation;
  plan?: NativeMovePreflight;
  barrier?: NativeMoveClock;
  sameFile?: () => boolean;
  renamedAt?: number;
  lastMatch?: { digest: string; at: number; resolved: number };
  bytes: number;
  settledAt?: number;
  lastAccess: number;
};

const repairWindow = (entry: Entry): number => nativeMoveRepairWindowMs(entry.plan?.notes.length ?? 0);

/** Backend acknowledgements are bounded and process-local; the MCP journal is durable. */
export class NativeNoteMoveService {
  private readonly entries = new Map<string, Entry>();
  private executing = false;
  private bytes = 0;
  constructor(private readonly host: NativeMoveHost, private readonly now = Date.now) {}

  /** Keep in-flight/uncertain receipts; bounded completed receipts have a 10-minute TTL.
   * Under pressure the least recently observed completed receipt may be evicted after
   * the graph observation window. Durable MCP rows still prevent replay;
   * an evicted backend status honestly returns outcome_unknown, never absence proof.
   */
  private reserve(extraBytes: number, extraEntries: number): boolean {
    const now = this.now();
    const completed = [...this.entries.entries()]
      .filter(([, entry]) => entry.settledAt !== undefined && now - entry.settledAt >= repairWindow(entry))
      .sort((a, b) => a[1].lastAccess - b[1].lastAccess);
    for (const [id, entry] of completed) {
      const expired = now - entry.lastAccess >= 10 * 60 * 1000;
      if (!expired && this.entries.size + extraEntries <= 128 && this.bytes + extraBytes <= 8 * 1024 * 1024) continue;
      this.entries.delete(id);
      this.bytes -= entry.bytes;
    }
    return this.entries.size + extraEntries <= 128 && this.bytes + extraBytes <= 8 * 1024 * 1024;
  }

  /** `limit`: how many citing files the caller can follow. A server that names none reads only the seal that keeps every link. */
  async preflight(source: string, destination: string, limit: number = NATIVE_MOVE_BASE_NEIGHBORS): Promise<NativeMovePreflightAnswer> {
    const { plan, linked } = await this.settled(source, destination, limit);
    return isShortSeal(plan.notes) ? { ...plan, linked } : plan;
  }
  private async settled(source: string, destination: string, limit: number): Promise<{ plan: NativeMovePreflight; linked: string[] }> {
    for (const until = Date.now() + SETTLE_WAIT_MS; ;) {
      try { return await this.observe(source, destination, limit); }
      catch (error) { if (!(error instanceof NativeMoveUnsettled) || Date.now() >= until) throw error; }
      await new Promise((resolve) => setTimeout(resolve, SETTLE_POLL_MS));
    }
  }
  private async observe(source: string, destination: string, limit: number): Promise<{ plan: NativeMovePreflight; linked: string[] }> {
    const paths = nativeMovePaths(source, destination);
    if (!this.host.enabled()) throw new Error("native_moves_disabled");
    const updateLinks = this.host.preference();
    if (updateLinks === null) throw new Error("native_preference_unavailable");
    const createsFolders = this.host.missingFolders(paths.destinationPath);
    if (createsFolders === null || !(await this.host.absent(paths.destinationPath))) {
      throw new Error("destination_not_free");
    }
    const maxReferences = limit > NATIVE_MOVE_BASE_NEIGHBORS ? NATIVE_MOVE_MAX_REFERENCES : NATIVE_MOVE_BASE_REFERENCES;
    const first = await this.host.note(paths.sourcePath, true, maxReferences);
    const attracted = this.host.attracted(paths.sourcePath, paths.destinationPath);
    // Obsidian would ask the person about these links, and the move would wait for the answer.
    if (!updateLinks && attracted.length) throw new Error("update_links_disabled_for_linked_note");
    const incoming = [...new Set([...first.backlinks.map((item) => item.sourcePath), ...attracted])]
      .filter((path) => path !== paths.sourcePath);
    if (incoming.length > limit) throw new Error("move_neighborhood_limit");
    const notes = [first];
    for (const path of incoming) notes.push(await this.host.note(path, false, maxReferences));
    this.host.assertSettled(notes.map((note) => note.path));
    const cites = new Set(first.backlinks.map((item) => item.sourcePath)), known = new Set(notes.map((note) => note.path)), linked = new Set<string>();
    for (const note of notes) {
      for (const { targetPath } of note.references) if (targetPath !== null && !known.has(targetPath)) linked.add(targetPath);
      for (const { sourcePath } of note.backlinks) if (!known.has(sourcePath)) linked.add(sourcePath);
    }
    return { linked: [...linked], plan: sealNativeMove({ ...paths, bindingFingerprint: this.host.binding(), updateLinks,
      ...(createsFolders.length ? { createsFolders } : {}), attracted: attracted.filter((path) => path !== paths.sourcePath && !cites.has(path)), notes }) };
  }

  async apply(request: NativeMoveApply): Promise<NativeMoveObservation> {
    nativeMovePaths(request.sourcePath, request.destinationPath);
    if (request.contractVersion !== 1 || !/^[a-f0-9-]{36}$/u.test(request.operationId) ||
        !/^[a-f0-9]{64}$/u.test(request.bindingFingerprint) ||
        !/^[a-f0-9]{64}$/u.test(request.preconditionDigest)) throw new Error("invalid_native_move_request");
    const requestDigest = nativeDigest(request);
    const existing = this.entries.get(request.operationId);
    if (existing) {
      if (existing.requestDigest !== requestDigest) throw new Error("native_operation_identity_conflict");
      return this.status(request.operationId, request.preconditionDigest);
    }
    const observation: NativeMoveObservation = {
      contractVersion: 1, operationId: request.operationId,
      // This acknowledges this request, including when a new host generation
      // rejects its stale binding before dispatch. It is not a host-status claim.
      // The binding check below must still precede every effect.
      bindingFingerprint: request.bindingFingerprint, preconditionDigest: request.preconditionDigest,
      outcome: "outcome_unknown", reason: "in_flight", graphPostflight: "pending",
      scope: "sealed_neighborhood_only", replayAllowed: false,
    };
    if (this.executing || !this.reserve(1024, 1)) {
      return { ...observation, outcome: "rejected", reason: "native_move_capacity", graphPostflight: "indeterminate" };
    }
    const entry: Entry = { request: { ...request }, requestDigest, observation, bytes: 1024, lastAccess: this.now() };
    this.entries.set(request.operationId, entry);
    this.bytes += entry.bytes;
    this.executing = true;
    let mayHaveDispatched = false;
    try {
      if (request.bindingFingerprint !== this.host.binding()) throw new NativeMoveBeforeEffectConflict();
      const { plan } = await this.settled(request.sourcePath, request.destinationPath, NATIVE_MOVE_MAX_NEIGHBORS);
      if (plan.preconditionDigest !== request.preconditionDigest) throw new NativeMoveBeforeEffectConflict();
      const cost = Buffer.byteLength(JSON.stringify(plan), "utf8");
      if (!this.reserve(cost, 0)) throw new Error("native_move_capacity");
      entry.plan = plan;
      entry.bytes += cost;
      this.bytes += cost;
      if (!this.host.enabled()) throw new Error("native_moves_disabled");
      if (this.host.preference() !== plan.updateLinks) throw new NativeMoveBeforeEffectConflict();
      mayHaveDispatched = true;
      const result = await this.host.rename(plan, request.fence, () => { entry.renamedAt = this.now(); });
      if (!/^[a-f0-9]{64}$/u.test(result.afterSha256)) throw new Error("invalid_native_move_result");
      entry.barrier = result.barrier;
      entry.sameFile = result.sameFile;
      entry.observation = {
        ...observation, outcome: "committed", reason: "native_rename_returned",
        afterSha256: result.afterSha256,
      };
    } catch (error) {
      const blocked = error instanceof NativeMoveBlockedByFile && error.reason !== "move_reference_limit";
      const before = !mayHaveDispatched || blocked || error instanceof NativeMoveBeforeEffectConflict;
      entry.observation = {
        ...observation,
        outcome: before ? "conflict" : "outcome_unknown",
        reason: blocked ? error.reason : before ? "precondition_failed_replan_required" : "native_effect_uncertain",
        graphPostflight: "indeterminate",
      };
    } finally {
      if (["committed", "conflict", "rejected"].includes(entry.observation.outcome)) entry.settledAt = this.now();
      this.executing = false;
    }
    return { ...entry.observation };
  }

  async status(operationId: string, preconditionDigest: string): Promise<NativeMoveObservation> {
    const entry = this.entries.get(operationId);
    if (!entry || entry.request.preconditionDigest !== preconditionDigest) {
      return {
        contractVersion: 1, operationId, preconditionDigest, bindingFingerprint: this.host.binding(),
        outcome: "outcome_unknown", reason: "backend_receipt_unavailable",
        graphPostflight: "indeterminate", scope: "sealed_neighborhood_only", replayAllowed: false,
      };
    }
    entry.lastAccess = this.now();
    if (entry.observation.outcome !== "committed" || !entry.plan || !entry.barrier) return { ...entry.observation };
    // Counted from the return of the rename: with many files, Obsidian takes seconds to write them all before it.
    const waiting = this.now() - (entry.renamedAt ?? entry.settledAt!) < repairWindow(entry);
    const clock = this.host.clock();
    if (this.host.binding() !== entry.request.bindingFingerprint || clock.epoch !== entry.barrier.epoch) {
      return { ...entry.observation, graphPostflight: "indeterminate", reason: "backend_generation_changed" };
    }
    if (clock.resolved <= entry.barrier.resolved) {
      return { ...entry.observation, graphPostflight: waiting ? "pending" : "indeterminate", reason: "cache_resolution_barrier_not_observed" };
    }
    try {
      if (!(await this.host.absent(entry.request.sourcePath))) throw new Error("source_path_reused");
      const notes: NativeSemanticNote[] = [];
      for (const note of entry.plan.notes) {
        const moved = note.path === entry.request.sourcePath;
        notes.push(await this.host.note(moved ? entry.request.destinationPath : note.path, moved));
      }
      const target = notes.find((note) => note.path === entry.request.destinationPath)!;
      // A date plugin, or the person, may have written in it since: the links are what is checked here.
      if (target.sha256 !== entry.observation.afterSha256 && !entry.sameFile?.()) throw new Error("destination_content_drift");
      const digest = nativeGraphDigest(notes);
      const afterClock = this.host.clock();
      if (afterClock.epoch !== clock.epoch || afterClock.resolved !== clock.resolved) {
        entry.lastMatch = undefined;
        return { ...entry.observation, graphPostflight: "pending", reason: "graph_changed_during_observation" };
      }
      if (digest !== entry.plan.expectedGraphDigest) {
        entry.lastMatch = undefined;
        return { ...entry.observation, observedGraphDigest: digest,
          graphPostflight: waiting ? "pending" : "failed", reason: "observed_semantic_effects_differ" };
      }
      const previous = entry.lastMatch;
      const quiet = previous?.digest === digest && previous.resolved === clock.resolved && this.now() - previous.at >= 100;
      if (!previous || previous.digest !== digest || previous.resolved !== clock.resolved) {
        entry.lastMatch = { digest, at: this.now(), resolved: clock.resolved };
      }
      return { ...entry.observation, observedGraphDigest: digest,
        graphPostflight: quiet ? "verified" : "pending",
        reason: quiet ? "sealed_neighborhood_verified" : "awaiting_second_stable_observation" };
    } catch {
      return { ...entry.observation, graphPostflight: waiting ? "pending" : "indeterminate", reason: "graph_observation_unavailable_or_drifted" };
    }
  }
}
