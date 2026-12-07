export type SemanticGenerationReason =
  | "semantic_publication_invalid"
  | "semantic_publication_unavailable"
  | "semantic_generation_too_old"
  | "semantic_coverage_insufficient"
  | "semantic_generation_disappeared"
  | "semantic_generation_busy";

export type SemanticCoverage = {
  indexedNotes: number; indexedSections: number; candidateNotes: number; coveragePercent: number;
  minCoveragePercent: number; defaultMinCoveragePercent: number;
  excludedNotes?: Record<string, number>; unexplainedExcludedNotes: number;
};

export class SemanticGenerationError extends Error {
  readonly coverage?: SemanticCoverage;
  readonly generation?: { id: string; builtAt: string };
  constructor(readonly reasonCode: SemanticGenerationReason, message: string,
    options?: ErrorOptions & { coverage?: SemanticCoverage; generation?: { id: string; builtAt: string } }) {
    super(message, options);
    this.name = "SemanticGenerationError";
    if (options?.coverage) this.coverage = options.coverage;
    if (options?.generation) this.generation = options.generation;
  }

  get retryable(): boolean {
    return this.reasonCode === "semantic_generation_disappeared" || this.reasonCode === "semantic_generation_busy" ||
      this.reasonCode === "semantic_publication_unavailable";
  }
}
