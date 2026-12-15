// Memory budget of the hybrid search worker. The defaults are the limits that
// shipped before these settings existed; an unset variable keeps them.
// Bounds:
// - rows: at least 1 (a lower cap only refuses more generations); at most
//   88,000, the largest generation qualified with the local e5-small query
//   encoder resident in the worker heap.
// - heap: at least 256 MiB, the default, below which the e5-small encoder
//   (about 175 MiB of heap) leaves too little room for any index; at most
//   1024 MiB, which catches a mistyped value such as 6400 (larger heaps were
//   not measured).
// A row limit above the default requires the heap it was qualified with:
// with the default heap, 88,000 rows left as little as 11 % of the configured
// heap at the peak, and V8 grants a smaller heap on Linux than on Windows.
// The byte limits on vectors and metadata stay fixed in code.
export const DEFAULT_SEMANTIC_GENERATION_MAX_ROWS = 60_000;
export const MAX_SEMANTIC_GENERATION_MAX_ROWS = 88_000;
export const DEFAULT_HYBRID_SEARCH_HEAP_MB = 256;
export const RAISED_ROWS_MIN_HEAP_MB = 640;

const settings = {
  SMART_ENV_GENERATION_MAX_ROWS: { min: 1, max: MAX_SEMANTIC_GENERATION_MAX_ROWS, unset: DEFAULT_SEMANTIC_GENERATION_MAX_ROWS },
  OBSIDIAN_HEADLESS_HYBRID_SEARCH_HEAP_MB: { min: 256, max: 1024, unset: DEFAULT_HYBRID_SEARCH_HEAP_MB },
} as const;
type Setting = keyof typeof settings;
type BudgetEnv = { readonly [name: string]: unknown };

export type SemanticGenerationBudget = { maxRows: number; heapMb: number };

/** A budget setting that is not an integer within its bounds. The message never repeats the value. */
export class SemanticGenerationBudgetError extends Error {
  constructor(readonly setting: Setting, message: string) {
    super(message);
    this.name = "SemanticGenerationBudgetError";
  }
}

function integerSetting(env: BudgetEnv, setting: Setting): number {
  const raw = env[setting];
  const { min, max, unset } = settings[setting];
  if (raw === undefined) return unset;
  const value = typeof raw === "string" && /^[0-9]{1,9}$/u.test(raw) ? Number(raw) : Number.NaN;
  if (!(value >= min && value <= max))
    throw new SemanticGenerationBudgetError(setting, `${setting} must be an integer from ${min} to ${max}.`);
  return value;
}

/** Reads both settings. An invalid value is refused, never replaced by a default. */
export function semanticGenerationBudget(env: BudgetEnv = process.env): SemanticGenerationBudget {
  const maxRows = integerSetting(env, "SMART_ENV_GENERATION_MAX_ROWS");
  const heapMb = integerSetting(env, "OBSIDIAN_HEADLESS_HYBRID_SEARCH_HEAP_MB");
  if (maxRows > DEFAULT_SEMANTIC_GENERATION_MAX_ROWS && heapMb < RAISED_ROWS_MIN_HEAP_MB)
    throw new SemanticGenerationBudgetError("OBSIDIAN_HEADLESS_HYBRID_SEARCH_HEAP_MB",
      `OBSIDIAN_HEADLESS_HYBRID_SEARCH_HEAP_MB must be at least ${RAISED_ROWS_MIN_HEAP_MB} when SMART_ENV_GENERATION_MAX_ROWS exceeds ${DEFAULT_SEMANTIC_GENERATION_MAX_ROWS}.`);
  return { maxRows, heapMb };
}
