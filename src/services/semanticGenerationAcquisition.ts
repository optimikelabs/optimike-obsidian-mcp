import { lstat } from "node:fs/promises";
import { isMainThread } from "node:worker_threads";
import {
  captureSemanticGenerationPointer, fitsSemanticGenerationBudget, observeSemanticGeneration,
  validateGenerationAdmission, type ExternalSemanticGeneration,
} from "./externalSemanticGeneration.js";
import { readProducedSemanticSnapshot, type ProducedSemanticSnapshot } from "./producedSemanticSnapshot.js";
import { SemanticGenerationError } from "./semanticGenerationError.js";

type Pointer = NonNullable<Awaited<ReturnType<typeof captureSemanticGenerationPointer>>>;
type Slot = { generation: ExternalSemanticGeneration; loading: Promise<ProducedSemanticSnapshot>; users: number };

function publicationError(cause: unknown) {
  return cause instanceof SemanticGenerationError ? cause :
    new SemanticGenerationError("semantic_publication_invalid", "Invalid external semantic publication", { cause });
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
  private selecting = Promise.resolve();

  constructor(private readonly load = readProducedSemanticSnapshot) {
    if (isMainThread) throw new Error("Semantic generation acquisition requires a search worker");
  }

  async withSnapshot<T>(use: (snapshot: ProducedSemanticSnapshot) => T | Promise<T>): Promise<T> {
    // Order CURRENT observations and slot reservations, never the cold loads
    // or search callbacks. A slow load cannot publish over a later observation.
    const selected = this.selecting.then(() => this.select());
    this.selecting = selected.then(() => {}, () => { this.forgetCurrent(); });
    const slot = await selected.catch(error => { throw publicationError(error); });
    try {
      const snapshot = await slot.loading.catch(error => {
        if (this.current === slot) this.forgetCurrent();
        throw error;
      });
      try {
        validateGenerationAdmission(slot.generation.manifest);
      } catch (error) {
        throw publicationError(error);
      }
      return await use(snapshot);
    } finally {
      slot.users--;
      this.retire(slot);
    }
  }

  private retire(slot: Slot) {
    if (!slot.users && slot !== this.current) this.slots.delete(slot.generation.cacheKey);
  }

  private forgetCurrent() {
    const old = this.current;
    this.current = undefined;
    if (old) this.retire(old);
  }

  private async select(): Promise<Slot> {
    const pointer = await captureSemanticGenerationPointer();
    if (!pointer) throw new Error("Missing external semantic generation pointer");
    // A pointer with no published target is invalid. Once observed, loss of
    // this directory during validation is a retryable retirement.
    if (!(await lstat(pointer.directory)).isDirectory()) throw new Error("Invalid generation directory");
    let generation: ExternalSemanticGeneration;
    try {
      generation = await observeSemanticGeneration(pointer, this.current?.generation);
    } catch (error) {
      throw await generationError(pointer, error);
    }
    const { cacheKey } = generation;
    if (this.current?.generation.cacheKey !== cacheKey) this.forgetCurrent();
    let slot = this.slots.get(cacheKey);
    if (!slot) {
      if (!fitsSemanticGenerationBudget(generation)) throw new Error("Semantic generation exceeds the worker memory budget");
      if (this.slots.size >= 2)
        throw new SemanticGenerationError("semantic_generation_busy", "Both generation slots are in use");
      const loading = this.loadPinned(pointer, generation);
      slot = { generation, loading, users: 0 };
      this.slots.set(cacheKey, slot);
    }
    slot.users++;
    this.current = slot;
    return slot;
  }

  private async loadPinned(pointer: Pointer, generation: ExternalSemanticGeneration) {
    try {
      const snapshot = await this.load(generation);
      // Fence every file consumed during loading against the original cache key.
      // Re-observe the captured directory even if CURRENT now points elsewhere.
      const after = await observeSemanticGeneration(pointer, generation);
      if (after.cacheKey !== generation.cacheKey) throw new Error("Generation changed during acquisition");
      return snapshot;
    } catch (error) {
      throw await generationError(pointer, error);
    }
  }
}
