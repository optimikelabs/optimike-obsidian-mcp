import path from "node:path/posix";
import { Worker } from "node:worker_threads";
import { config } from "../config/index.js";
import { BaseErrorCode, McpError } from "../types-global/errors.js";
import { formatTimestamp, type RequestContext } from "../utils/index.js";
import type {
  GlobalSearchResult, HeadlessSearchMetadata, ObsidianGlobalSearchInput,
} from "../mcp-server/tools/obsidianGlobalSearchTool/logic.js";
import type { ExactMatches, ExactSearchWork } from "./headlessExactSearchWorker.js";
import { directVaultFreshness, HeadlessVaultReader } from "./headlessVaultReader.js";
import { comparePaths, lexicalSnippets, queryTerms, rankLexical } from "./rankedVaultSearch.js";
import { readConfiguredHeadlessSync } from "./upstreamSyncEvidence.js";
import { normalizeVaultPathIdentity } from "./vaultPathIdentity.js";

const MAX_QUERY_CHARS = 1024;
const MAX_QUERY_TERMS = 64;
const MAX_PAGE_SIZE = 500;
const MAX_CONTEXT_CHARS = 1000;
const MAX_SNIPPETS_PER_FILE = 20;
const MAX_ENTRIES = 5000;
const MAX_CORPUS_BYTES = 8 * 1024 * 1024;
const MAX_SNIPPET_CHARS = 256 * 1024;
const REGEX_TIMEOUT_MS = 1000;
let searching = false;

export function headlessSearchEnabled(): boolean {
  return config.obsidianRuntimeMode === "headless-readonly" && config.obsidianHeadlessSearch;
}

type SearchReason = "invalid_input" | "unsupported_query" | "invalid_regex" | "budget" |
  "regex_timeout" | "scope_unavailable" | "snapshot_unavailable" | "busy";

export function headlessSearchError(code: BaseErrorCode, reason: SearchReason): McpError {
  return new McpError(code, "The local filesystem search could not be completed.", {
    reasonCode: "headless_search_" + reason,
  });
}

function budgetExceeded(): McpError {
  return headlessSearchError(BaseErrorCode.VALIDATION_ERROR, "budget");
}

async function exactMatches(work: ExactSearchWork): Promise<ExactMatches[]> {
  // JavaScript regex evaluation is synchronous. Keep user patterns in a
  // disposable worker so a backtracking search cannot block the server.
  const worker = new Worker(new URL("./headlessExactSearchWorker.js", import.meta.url), {
    workerData: work,
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<ExactMatches[]>((resolve, reject) => {
      timer = setTimeout(() => reject(headlessSearchError(BaseErrorCode.TIMEOUT, "regex_timeout")), REGEX_TIMEOUT_MS);
      worker.once("message", resolve);
      worker.once("error", () => reject(headlessSearchError(BaseErrorCode.SERVICE_UNAVAILABLE, "snapshot_unavailable")));
      worker.once("exit", () => reject(headlessSearchError(BaseErrorCode.SERVICE_UNAVAILABLE, "snapshot_unavailable")));
    });
  } finally {
    clearTimeout(timer);
    await worker.terminate();
  }
}

function queryPlan(params: ObsidianGlobalSearchInput) {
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

async function readCorpus(
  reader: HeadlessVaultReader,
  scope: string,
  dates: { sinceDate: Date | null; untilDate: Date | null },
) {
  const directories = [scope];
  let entries = 0;
  let bytes = 0;
  const notes = [];
  for (const dir of directories) {
    const listing = await reader.listDirectory(dir).catch((error: unknown) => {
      if (dir === scope && error instanceof McpError && error.code === BaseErrorCode.NOT_FOUND) {
        throw headlessSearchError(BaseErrorCode.NOT_FOUND, "scope_unavailable");
      }
      throw headlessSearchError(BaseErrorCode.SERVICE_UNAVAILABLE, "snapshot_unavailable");
    });
    if (listing.omittedAmbiguousEntries) {
      throw headlessSearchError(BaseErrorCode.CONFLICT, "snapshot_unavailable");
    }
    entries += listing.entries.length;
    if (entries > MAX_ENTRIES) throw budgetExceeded();
    for (const entry of listing.entries) {
      const requested = dir ? `${dir}/${entry}` : entry;
      if (entry.endsWith("/")) {
        directories.push(requested.slice(0, -1));
        continue;
      }
      const note = await reader.readNote(requested).catch((error: unknown) => {
        if (error instanceof McpError && error.details?.reasonCode === "headless_note_too_large") {
          throw budgetExceeded();
        }
        throw headlessSearchError(BaseErrorCode.SERVICE_UNAVAILABLE, "snapshot_unavailable");
      });
      bytes += note.size;
      if (bytes > MAX_CORPUS_BYTES) throw budgetExceeded();
      if (dates.sinceDate && note.mtime < dates.sinceDate.getTime()) continue;
      if (dates.untilDate && note.mtime > dates.untilDate.getTime()) continue;
      const diskPath = note.path.slice(1);
      notes.push({ ...note, diskPath, path: normalizeVaultPathIdentity(diskPath) });
    }
  }
  return notes;
}

export async function searchHeadless(
  params: ObsidianGlobalSearchInput,
  context: RequestContext,
  dates: { sinceDate: Date | null; untilDate: Date | null },
): Promise<{ results: GlobalSearchResult[]; metadata: HeadlessSearchMetadata }> {
  if (searching) throw headlessSearchError(BaseErrorCode.RATE_LIMITED, "busy");
  const plan = queryPlan(params);
  const vault = config.obsidianVaultPath;
  if (!vault) throw headlessSearchError(BaseErrorCode.SERVICE_UNAVAILABLE, "snapshot_unavailable");
  const scope = (params.searchInPath ?? "").replace(/^\/+|\/+$/gu, "");
  if (scope.length > MAX_QUERY_CHARS || (scope && scope.split("/").some(part => !part || part === "." || part === ".." || /[:\\\x00-\x1f]/u.test(part)))) {
    throw headlessSearchError(BaseErrorCode.VALIDATION_ERROR, "invalid_input");
  }

  searching = true;
  try {
    const scanStartedAt = Date.now();
    const sync = await readConfiguredHeadlessSync();
    const notes = await readCorpus(new HeadlessVaultReader(vault), scope, dates);
    const detailed = params.responseMode === "detailed";
    const terms = plan.terms;
    const matches = terms ? [] : await exactMatches({
      pattern: plan.pattern!,
      flags: plan.flags!,
      texts: notes.map(note => note.content),
      snippets: detailed ? params.maxMatchesPerFile : 0,
    });
    const exactDetails = new Map(matches.map((hit, id) => [notes[id]!.path, hit.spans]));
    const hits = terms
      ? rankLexical(notes, terms)
      : notes.map((document, id) => ({ document, matchCount: matches[id]!.matchCount, score: undefined }))
        .filter(hit => hit.matchCount)
        .sort((a, b) => b.document.mtime - a.document.mtime || comparePaths(a.document.path, b.document.path));
    const start = (params.page - 1) * params.pageSize;
    let snippetChars = 0;
    const results = hits.map(({ document, matchCount, score }, id): GlobalSearchResult => {
      const inPage = id >= start && id - start < params.pageSize;
      const snippets = !detailed || !inPage ? [] : terms
        ? lexicalSnippets(document.content, terms, params.maxMatchesPerFile, params.contextLength)
        : exactDetails.get(document.path)!.map(({ index, length }) => {
          const left = Math.max(0, index - params.contextLength);
          const right = Math.min(document.content.length, index + length + params.contextLength);
          if (length + right - left > MAX_SNIPPET_CHARS) throw budgetExceeded();
          return {
            context: document.content.slice(left, right),
            matchText: document.content.slice(index, index + length),
            position: index - left,
          };
        });
      for (const snippet of snippets) {
        snippetChars += snippet.context.length + snippet.matchText.length;
        if (snippetChars > MAX_SNIPPET_CHARS) throw budgetExceeded();
      }
      return {
        path: document.path,
        ...(document.path !== document.diskPath && { diskPath: document.diskPath }),
        filename: path.basename(document.path),
        matches: snippets,
        matchCount,
        returnedMatchCount: snippets.length,
        modifiedTime: formatTimestamp(document.mtime, context),
        createdTime: formatTimestamp(document.ctime, context),
        numericMtime: document.mtime,
        ...(score !== undefined && { score }),
      };
    });
    return { results, metadata: { headlessRead: directVaultFreshness(sync), scanStartedAt, ...(terms && { mode: "ranked" }) } };
  } catch (error) {
    if (error instanceof McpError) throw error;
    throw headlessSearchError(BaseErrorCode.SERVICE_UNAVAILABLE, "snapshot_unavailable");
  } finally {
    searching = false;
  }
}
