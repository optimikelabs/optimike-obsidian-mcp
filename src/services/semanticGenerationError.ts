export type SemanticGenerationReason =
  | "semantic_publication_invalid"
  | "semantic_publication_unavailable"
  | "semantic_observation_expired"
  | "semantic_vault_unavailable"
  | "semantic_sections_unavailable"
  | "semantic_generation_too_old"
  | "semantic_coverage_insufficient"
  | "semantic_generation_disappeared"
  | "semantic_generation_busy";

export class SemanticGenerationError extends Error {
  constructor(readonly reasonCode: SemanticGenerationReason, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SemanticGenerationError";
  }

  get retryable(): boolean {
    return this.reasonCode === "semantic_generation_disappeared" || this.reasonCode === "semantic_generation_busy" ||
      this.reasonCode === "semantic_publication_unavailable";
  }
}
