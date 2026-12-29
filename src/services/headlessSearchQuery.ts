import type { ObsidianGlobalSearchInput } from "../mcp-server/tools/obsidianGlobalSearchTool/logic.js";
import { BaseErrorCode, McpError } from "../types-global/errors.js";
import { queryTerms } from "./rankedVaultSearch.js";

export const MAX_QUERY_CHARS = 1024;
const MAX_QUERY_TERMS = 64;
const MAX_PAGE_SIZE = 500;
const MAX_CONTEXT_CHARS = 1000;
const MAX_SNIPPETS_PER_FILE = 20;

type SearchReason = "ranked_unavailable" | "fresh_read_unavailable" | "invalid_input" | "unsupported_query" | "no_indexable_terms" | "invalid_regex" | "budget" |
  "regex_timeout" | "regex_failed" | "scan_timeout" | "scope_unavailable" | "scope_ambiguous" |
  "scope_unreadable_note" | "snapshot_changed" | "snapshot_unavailable" | "busy" | "cancelled";

// Refuse the operator, boolean, phrase, negation, property, grouping and
// slash-delimited regex forms of Obsidian's query language.
const nativeSyntax = /[:()[\]"\\/]|(?:^|\s)-|(?:^|\s)(?:AND|OR|NOT)(?=\s|$)/u;
// Ranked mode also accepts sentence punctuation that Obsidian's query language
// does not interpret and that the tokenizer drops. \s already covers no-break spaces.
// An apostrophe (’ or ') inside a word stays part of it, as in l’éclair; at the
// edge of a word it is a quotation mark, so ‘NOT’ is still an operator.
const sentencePunctuation = /[,.;!?…«»“”‘]|(?<![\p{L}\p{M}\p{N}])[’']|[’'](?![\p{L}\p{M}\p{N}])/gu;

export function headlessSearchError(code: BaseErrorCode, reason: SearchReason): McpError {
  return new McpError(code, "The local filesystem search could not be completed.", {
    reasonCode: "headless_search_" + reason,
  });
}

export function budgetExceeded(): McpError {
  return headlessSearchError(BaseErrorCode.VALIDATION_ERROR, "budget");
}

export function queryPlan(params: ObsidianGlobalSearchInput) {
  if (params.query.length > MAX_QUERY_CHARS || params.pageSize > MAX_PAGE_SIZE ||
      params.contextLength > MAX_CONTEXT_CHARS || params.maxMatchesPerFile > MAX_SNIPPETS_PER_FILE ||
      !Number.isSafeInteger((params.page - 1) * params.pageSize)) throw budgetExceeded();

  if (params.mode === "ranked" && (params.useRegex || params.caseSensitive)) {
    throw headlessSearchError(BaseErrorCode.VALIDATION_ERROR, "invalid_input");
  }
  if (!params.useRegex && nativeSyntax.test(params.query)) {
    throw headlessSearchError(BaseErrorCode.VALIDATION_ERROR, "unsupported_query");
  }
  if (params.mode === "ranked") {
    // Sentence punctuation stands for a space here, so an operator cannot hide
    // behind it ("“-word”", "word OR?") and every other symbol stays refused.
    const words = params.query.replace(sentencePunctuation, " ");
    if (nativeSyntax.test(words) || !/^[\p{L}\p{M}\p{N}\s’'-]+$/u.test(words)) {
      throw headlessSearchError(BaseErrorCode.VALIDATION_ERROR, "unsupported_query");
    }
    const terms = queryTerms(params.query);
    if (terms.size > MAX_QUERY_TERMS) throw budgetExceeded();
    if (!terms.size) {
      throw headlessSearchError(BaseErrorCode.VALIDATION_ERROR, "no_indexable_terms");
    }
    return { terms };
  }

  const pattern = params.useRegex ? params.query : params.query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const flags = `g${params.useRegex ? "m" : ""}${params.caseSensitive ? "" : "i"}`;
  try {
    new RegExp(pattern, flags);
  } catch {
    throw headlessSearchError(BaseErrorCode.VALIDATION_ERROR, "invalid_regex");
  }
  return { pattern, flags };
}

export enum SearchStop {
  Running,
  Cancelled,
  Timeout,
}

// Shared by the semantic worker and its supervisor. ONNX Runtime loads and runs
// a model synchronously on the worker's thread, and its Node binding aborts the
// whole process when that thread is terminated inside such a call. Only a worker
// that is not encoding is terminated; an encoding one leaves by itself on "stop",
// which its event loop reads once the native call has returned.
export enum SemanticPhase { Idle, Encoding, Stopping }

export function searchStopError(reason: SearchStop) {
  return reason === SearchStop.Cancelled
    ? headlessSearchError(BaseErrorCode.SERVICE_UNAVAILABLE, "cancelled")
    : headlessSearchError(BaseErrorCode.TIMEOUT, "scan_timeout");
}
