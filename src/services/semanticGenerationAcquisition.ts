import { lstat } from "node:fs/promises";
import { isMainThread } from "node:worker_threads";
import {
  captureSemanticGenerationPointer, fitsSemanticGenerationBudget, observeSemanticGeneration,
  validateGenerationAdmission, type ExternalSemanticGeneration,
} from "./externalSemanticGeneration.js";
import { readProducedSemanticSnapshot, type ProducedSemanticSnapshot } from "./producedSemanticSnapshot.js";
import { SemanticGenerationError } from "./semanticGenerationError.js";

type Pointer = NonNullable<Awaited<ReturnType<typeof captureSemanticGenerationPointer>>>;
const ROTATION_LIMIT = 2;
const transientIo = new Set(["EMFILE", "EIO", "EAGAIN", "EBUSY", "ETIMEDOUT"]);
const checkAgeWithoutLimit = { requireFresh: false };

type Slot = { generation: ExternalSemanticGeneration; loading: Promise<ProducedSemanticSnapshot>; users: number };

function publicationError(cause: unknown) {
  if (cause instanceof SemanticGenerationError) return cause;
  if (cause instanceof Error &&
      (cause.name === "TimeoutError" || transientIo.has((cause as NodeJS.ErrnoException).code ?? ""))) {
    return new SemanticGenerationError("semantic_publication_unavailable", "External semantic publication is temporarily unavailable", { cause });
  }
  return new SemanticGenerationError("semantic_publication_invalid", "Invalid external semantic publication", { cause });
}

async function generationError(pointer: Pointer, cause: unknown) {
  try {
    await lstat(pointer.directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return new SemanticGenerationError("semantic_generation_disappeared", "The captured generation disappeared", { cause });
  }
  return publicationError(cause);
}

/**
 * One store per search worker. The request keeps its snapshot across awaits
 * inside use(). Only its result crosses the MCP worker boundary. Two slots
 * allow a pinned reader of A to finish while B serves new requests.
 */
export class SemanticGenerationAcquisition {
  private readonly slots = new Map<string, Slot>();
  private current?: Slot;
  private readonly observing = new Map<string, Promise<ExternalSemanticGeneration>>();
  private nextRequest = 0;
  private newestSelection = 0;

  constructor(private readonly load = readProducedSemanticSnapshot) {
    if (isMainThread) throw new Error("Semantic generation acquisition requires a search worker");
  }

  async withSnapshot<T>(
    use: (snapshot: ProducedSemanticSnapshot, generation: ExternalSemanticGeneration) => T | Promise<T>,
    { requireFresh = false } = {},
  ): Promise<{ result: T; checkedAt: string; ageSeconds: number }> {
    const request = ++this.nextRequest;
    const slot = await this.select(request, requireFresh).catch(error => {
      this.setCurrent(request, undefined);
      throw publicationError(error);
    });
    try {
      const manifest = slot.generation.manifest;
      const snapshot = await slot.loading.catch(error => {
        if (this.current === slot) this.current = undefined;
        throw error;
      });
      this.checkAdmission(manifest, { requireFresh });
      const result = await use(snapshot, slot.generation);
      return { result, ...this.checkAdmission(manifest, { requireFresh }) };
    } finally {
      slot.users--;
      this.retire(slot);
    }
  }

  private checkAdmission(manifest: ExternalSemanticGeneration["manifest"], agePolicy: { requireFresh: boolean }) {
    try {
      return validateGenerationAdmission(manifest, agePolicy);
    } catch (error) {
      throw publicationError(error);
    }
  }

  private retire(slot: Slot) {
    if (!slot.users && slot !== this.current) this.slots.delete(slot.generation.cacheKey);
  }

  private setCurrent(request: number, slot: Slot | undefined) {
    // Reservations can complete out of order even during the first manifest
    // read. Old requests may use their own slot but cannot retire a newer one.
    if (request < this.newestSelection) return;
    this.newestSelection = request;
    const old = this.current;
    this.current = slot;
    if (old) this.retire(old);
  }

  private async observe(pointer: Pointer) {
    // A pointer with no published target is invalid. Once observed, loss of
    // this directory during validation is a retryable retirement.
    if (!(await lstat(pointer.directory)).isDirectory()) throw new Error("Invalid generation directory");
    try {
      return await observeSemanticGeneration(pointer, this.current?.generation, checkAgeWithoutLimit);
    } catch (error) {
      throw await generationError(pointer, error);
    }
  }

  private async select(request: number, requireFresh: boolean): Promise<Slot> {
    const pointer = await captureSemanticGenerationPointer().catch(error => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        throw new SemanticGenerationError("semantic_publication_unavailable", "No semantic generation has been published");
      throw error;
    });
    if (!pointer) throw new Error("Missing external semantic generation pointer");
    const target = pointer.device + ":" + pointer.directory;
    let observation = this.observing.get(target);
    if (!observation) {
      if (this.observing.size >= ROTATION_LIMIT)
        throw new SemanticGenerationError("semantic_generation_busy", "Both generation observations are in use");
      observation = this.observe(pointer).finally(() => this.observing.delete(target));
      this.observing.set(target, observation);
    }
    const generation = await observation;
    this.checkAdmission(generation.manifest, { requireFresh });
    const { cacheKey } = generation;
    if (this.current?.generation.cacheKey !== cacheKey) this.setCurrent(request, undefined);
    let slot = this.slots.get(cacheKey);
    if (!slot) {
      if (!fitsSemanticGenerationBudget(generation)) throw new Error("Semantic generation exceeds the worker memory budget");
      if (this.slots.size >= ROTATION_LIMIT)
        throw new SemanticGenerationError("semantic_generation_busy", "Both generation slots are in use");
      const loading = this.loadPinned(pointer, generation);
      slot = { generation, loading, users: 0 };
      this.slots.set(cacheKey, slot);
    }
    slot.users++;
    this.setCurrent(request, slot);
    return slot;
  }

  private async loadPinned(pointer: Pointer, generation: ExternalSemanticGeneration) {
    try {
      const snapshot = await this.load(generation);
      // Fence every file consumed during loading against the original cache key.
      // Re-observe the captured directory even if CURRENT now points elsewhere.
      const after = await observeSemanticGeneration(pointer, generation, checkAgeWithoutLimit);
      if (after.cacheKey !== generation.cacheKey) throw new Error("Generation changed during acquisition");
      return snapshot;
    } catch (error) {
      throw await generationError(pointer, error);
    }
  }
}
