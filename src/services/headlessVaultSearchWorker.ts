import path from "node:path/posix";
import { parentPort, Worker } from "node:worker_threads";
import type {
  GlobalSearchResult, ObsidianGlobalSearchInput, ObsidianGlobalSearchResponse,
} from "../mcp-server/tools/obsidianGlobalSearchTool/logic.js";
import { projectSearchResponse } from "../mcp-server/tools/obsidianGlobalSearchTool/projection.js";
import { BaseErrorCode, McpError, type ErrorResponse } from "../types-global/errors.js";
import type { RequestContext } from "../utils/index.js";
import { formatTimestamp } from "../utils/obsidian/obsidianStatUtils.js";
import { exactMatches, type ExactMatches, type ExactSearchWork } from "./headlessExactSearch.js";
import { budgetExceeded, headlessSearchError, type queryPlan } from "./headlessSearchQuery.js";
import {
  directVaultFreshness, HeadlessVaultReader, MAX_NOTE_BYTES, sameVersion, type VaultFileObservation,
} from "./headlessVaultReader.js";
import {
  comparePaths, indexLexicalNote, lexicalSnippets, rankLexical, type LexicalIndex,
} from "./rankedVaultSearch.js";
import { readConfiguredHeadlessSync } from "./upstreamSyncEvidence.js";
import { normalizeVaultPathIdentity, PATH_NORMALIZATION_COLLISION } from "./vaultPathIdentity.js";

const MAX_ENTRIES = 12_000;
const MAX_CORPUS_BYTES = 128 * 1024 * 1024;
const MAX_SNIPPET_CHARS = 256 * 1024;
const REGEX_TIMEOUT_MS = 1000;

export type SearchJob = {
  vault: string;
  scope: string;
  params: ObsidianGlobalSearchInput;
  dates: { sinceDate: Date | null; untilDate: Date | null };
  context: RequestContext;
  plan: ReturnType<typeof queryPlan>;
  scanStartedAt: number;
};

export type SearchReply = { response: ObsidianGlobalSearchResponse } | { error: ErrorResponse };

type Document = ReturnType<HeadlessVaultReader["readObservedNote"]> & { diskPath: string };
type CachedNote = { version: VaultFileObservation["version"]; document: Document; index?: LexicalIndex };
const cache = new Map<string, CachedNote>();
let cachedBytes = 0;

function snapshotChanged() {
  return headlessSearchError(BaseErrorCode.CONFLICT, "snapshot_changed");
}

function snapshotError(error: unknown) {
  const reason = error instanceof McpError ? error.details?.reasonCode : undefined;
  const code = (error as NodeJS.ErrnoException)?.code;
  if (reason === "headless_entry_changed" || code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") {
    return snapshotChanged();
  }
  if (reason === PATH_NORMALIZATION_COLLISION) {
    return headlessSearchError(BaseErrorCode.CONFLICT, "scope_ambiguous");
  }
  return headlessSearchError(BaseErrorCode.SERVICE_UNAVAILABLE, "snapshot_unavailable");
}

async function inventory(reader: HeadlessVaultReader, scope: string) {
  const root = await reader.searchScope(scope).catch((error: unknown) => {
    if (error instanceof McpError && error.code === BaseErrorCode.NOT_FOUND) {
      throw headlessSearchError(BaseErrorCode.NOT_FOUND, "scope_unavailable");
    }
    throw snapshotError(error);
  });
  const pendingDirs = [root];
  const directories: VaultFileObservation[] = [];
  const files: Array<typeof root> = [];
  let entries = 0;
  let bytes = 0;

  for (const directory of pendingDirs) {
    let listing;
    try {
      listing = reader.inventoryDirectory(directory, MAX_ENTRIES - entries);
    } catch (error) {
      throw snapshotError(error);
    }
    if (listing.omittedAmbiguousEntries) {
      throw headlessSearchError(BaseErrorCode.CONFLICT, "scope_ambiguous");
    }
    entries += listing.children.length;
    if (entries > MAX_ENTRIES) throw budgetExceeded();
    directories.push({ ...directory, version: listing.version });
    for (const child of listing.children) {
      if (child.directory) pendingDirs.push(child);
      else files.push(child);
    }
  }

  const notes = files.map(file => {
    let note;
    try {
      note = reader.observeSearchFile(file);
    } catch (error) {
      throw snapshotError(error);
    }
    bytes += Number(note.version.size);
    if (bytes > MAX_CORPUS_BYTES || note.version.size > MAX_NOTE_BYTES) throw budgetExceeded();
    return note;
  });
  return { directories, notes };
}

function loadNote(reader: HeadlessVaultReader, file: VaultFileObservation): CachedNote {
  const stored = cache.get(file.entry);
  if (stored) {
    cache.delete(file.entry);
    cachedBytes -= stored.document.size;
  }
  let note: CachedNote;
  if (stored && sameVersion(stored.version, file.version)) {
    note = stored;
  } else {
    let snapshot;
    try {
      snapshot = reader.readObservedNote(file);
    } catch (error) {
      if (error instanceof McpError) {
        if (error.details?.reasonCode === "headless_note_too_large") throw budgetExceeded();
        if (error.details?.reasonCode === "headless_entry_changed") throw snapshotChanged();
      }
      const failure = snapshotError(error);
      if (failure.code === BaseErrorCode.CONFLICT) throw failure;
      throw headlessSearchError(BaseErrorCode.SERVICE_UNAVAILABLE, "scope_unreadable_note");
    }
    note = {
      version: file.version,
      document: { ...snapshot, diskPath: file.diskPath, path: normalizeVaultPathIdentity(file.diskPath) },
    };
  }
  cache.set(file.entry, note);
  cachedBytes += note.document.size;
  while (cachedBytes > MAX_CORPUS_BYTES || cache.size > MAX_ENTRIES) {
    const oldest = cache.keys().next().value!;
    cachedBytes -= cache.get(oldest)!.document.size;
    cache.delete(oldest);
  }
  return note;
}

async function regexMatches(work: ExactSearchWork): Promise<ExactMatches[]> {
  // A disposable worker bounds synchronous backtracking without dropping the
  // validated cache of the search worker when the expression times out.
  let worker: Worker;
  const failure = () => headlessSearchError(BaseErrorCode.SERVICE_UNAVAILABLE, "regex_failed");
  try {
    worker = new Worker(new URL("./headlessExactSearchWorker.js", import.meta.url), {
      workerData: work,
      resourceLimits: { maxOldGenerationSizeMb: 384, stackSizeMb: 4 },
    });
  } catch {
    throw failure();
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<ExactMatches[]>((resolve, reject) => {
      timer = setTimeout(() => reject(headlessSearchError(BaseErrorCode.TIMEOUT, "regex_timeout")), REGEX_TIMEOUT_MS);
      worker.once("message", resolve);
      worker.once("error", () => reject(failure()));
      worker.once("exit", () => reject(failure()));
    });
  } finally {
    clearTimeout(timer);
    await worker.terminate();
  }
}

async function search({ vault, scope, params, dates, context, plan, scanStartedAt }: SearchJob) {
  // Create the reader per search so replacing the configured root or its
  // symlink cannot equate the old root with the new one on a warm search.
  const reader = new HeadlessVaultReader(vault);
  const syncPromise = readConfiguredHeadlessSync();
  const { directories, notes } = await inventory(reader, scope);
  const selected = notes.filter(({ version }) => {
    const mtime = Math.round(Number(version.mtimeNs) / 1e6);
    return !(dates.sinceDate && mtime < dates.sinceDate.getTime()) &&
      !(dates.untilDate && mtime > dates.untilDate.getTime());
  });
  const documents = selected.map(file => loadNote(reader, file));
  const terms = plan.terms;
  const detailed = params.responseMode === "detailed";
  let matches: ExactMatches[] = [];
  if (!terms) {
    const work = {
      pattern: plan.pattern!,
      flags: plan.flags!,
      texts: documents.map(note => note.document.content),
      snippets: detailed ? params.maxMatchesPerFile : 0,
    };
    matches = params.useRegex ? await regexMatches(work) : exactMatches(work);
  }
  const exactDetails = new Map(matches.map((hit, id) => [documents[id]!.document.path, hit.spans]));
  const hits = terms
    ? rankLexical(documents.map(note => note.document), documents.map(note =>
        note.index ??= indexLexicalNote(note.document.content, note.document.path)), terms)
    : documents.map(({ document }, id) => ({ document, matchCount: matches[id]!.matchCount, score: undefined }))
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
      modifiedTime: inPage ? formatTimestamp(document.mtime, context) : "",
      createdTime: inPage ? formatTimestamp(document.ctime, context) : "",
      numericMtime: document.mtime,
      ...(score !== undefined && { score }),
    };
  });
  const sync = await syncPromise;
  // Check all candidates, including date-filtered files, and check directories
  // last so that additions, removals and ambiguous renames invalidate the result.
  try {
    for (const note of notes) reader.confirmInventoryEntry(note);
    for (const directory of directories) reader.confirmInventoryEntry(directory);
  } catch {
    throw snapshotChanged();
  }
  const currentScope = await new HeadlessVaultReader(vault).searchScope(scope)
    .catch(() => { throw snapshotChanged(); });
  if (currentScope.entry !== directories[0]!.entry || currentScope.root !== directories[0]!.root) throw snapshotChanged();
  const totalMatches = results.reduce((sum, result) => sum + result.matchCount, 0);
  return projectSearchResponse(params, results, totalMatches, "Searched the local filesystem. ", {
    headlessRead: directVaultFreshness(sync), scanStartedAt, ...(terms && { mode: "ranked" }),
  });
}

parentPort!.on("message", async (job: SearchJob) => {
  let reply: SearchReply;
  try {
    reply = { response: await search(job) };
  } catch (error) {
    const failure = error instanceof McpError ? error : snapshotError(error);
    reply = { error: { code: failure.code, message: failure.message, details: failure.details } };
  }
  parentPort!.postMessage(reply);
});
