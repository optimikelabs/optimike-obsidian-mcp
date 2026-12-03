import type { ObsidianGlobalSearchInput } from "../mcp-server/tools/obsidianGlobalSearchTool/logic.js";
import { BaseErrorCode, McpError } from "../types-global/errors.js";
import { queryTerms } from "./rankedVaultSearch.js";

export const MAX_QUERY_CHARS = 1024;
const MAX_QUERY_TERMS = 64;
const MAX_PAGE_SIZE = 500;
const MAX_CONTEXT_CHARS = 1000;
const MAX_SNIPPETS_PER_FILE = 20;

type SearchReason = "ranked_unavailable" | "invalid_input" | "unsupported_query" | "no_indexable_terms" | "invalid_regex" | "budget" |
  "regex_timeout" | "regex_failed" | "scan_timeout" | "scope_unavailable" | "scope_ambiguous" |
  "scope_unreadable_note" | "snapshot_changed" | "snapshot_unavailable" | "busy" | "cancelled";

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
  if (!params.useRegex) {
    // Refuse the operator, boolean, phrase, negation, property, grouping and
    // slash-delimited regex forms of Obsidian's query language.
    const nativeSyntax = /[:()[\]"\\/]|(?:^|\s)-|(?:^|\s)(?:AND|OR|NOT)(?=\s|$)/u;
    if (nativeSyntax.test(params.query)) {
      throw headlessSearchError(BaseErrorCode.VALIDATION_ERROR, "unsupported_query");
    }
  }
  if (params.mode === "ranked") {
    if (!/^[\p{L}\p{M}\p{N}\s’'-]+$/u.test(params.query)) {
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
  // PR #238 applied line anchors with the m flag. On main this is local only.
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

export function searchStopError(reason: SearchStop) {
  return reason === SearchStop.Cancelled
    ? headlessSearchError(BaseErrorCode.SERVICE_UNAVAILABLE, "cancelled")
    : headlessSearchError(BaseErrorCode.TIMEOUT, "scan_timeout");
}
