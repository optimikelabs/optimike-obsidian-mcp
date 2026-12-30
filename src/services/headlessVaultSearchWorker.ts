import path from "node:path/posix";
import { parentPort, Worker, workerData, type MessagePort } from "node:worker_threads";
import type {
  GlobalSearchResult, ObsidianGlobalSearchInput, ObsidianGlobalSearchResponse,
} from "../mcp-server/tools/obsidianGlobalSearchTool/logic.js";
import { projectSearchResponse } from "../mcp-server/tools/obsidianGlobalSearchTool/projection.js";
import { BaseErrorCode, McpError, type ErrorResponse } from "../types-global/errors.js";
import { formatVaultTimestamp } from "../utils/obsidian/timestampFormat.js";
import { exactMatches, type ExactMatches, type ExactSearchWork } from "./headlessExactSearch.js";
import { budgetExceeded, headlessSearchError, searchStopError, type queryPlan } from "./headlessSearchQuery.js";
import {
  HeadlessVaultReader, MAX_NOTE_BYTES, sameVersion, type CachedVaultObservation, type VaultFileObservation,
} from "./headlessVaultFilesystem.js";
import {
  comparePaths, lexicalSnippets,
} from "./rankedVaultSearch.js";
import {
  compactLexicalIndexBytes, indexCompactLexicalNote, rankCompactLexical, type CompactLexicalIndex,
} from "./compactLexicalIndex.js";
import { normalizeVaultPathIdentity, PATH_NORMALIZATION_COLLISION } from "./vaultPathIdentity.js";

const DEFAULT_MAX_ENTRIES = 50_000;
const MAX_CORPUS_BYTES = 128 * 1024 * 1024;
const MAX_SNIPPET_CHARS = 256 * 1024;
const REGEX_TIMEOUT_MS = 1000;
const FILE_READ_CONCURRENCY = 16;
const CACHE_MAX_TEXT_BYTES = 128 * 1024 * 1024;
// Each slot gives its worker an estimated budget for reusable compact ranked
// indexes (see headlessVaultSearch.ts); the 16 MiB fallback is the overflow budget.
// Optional maxEntries lets tests exercise the entry ceiling without creating 50k files,
// and is strictly clamped below DEFAULT_MAX_ENTRIES.
export type SearchWorkerData = { indexBudgetBytes: number; maxEntries?: number; maxRequestIndexBytes?: number };
const workerConfig = workerData as Partial<SearchWorkerData> | null;
const indexBudget = workerConfig?.indexBudgetBytes;
const CACHE_MAX_INDEX_BYTES = Number.isSafeInteger(indexBudget) && indexBudget! >= 0 ? indexBudget! : 16 * 1024 * 1024;
const DEFAULT_MAX_REQUEST_INDEX_BYTES = Math.max(CACHE_MAX_INDEX_BYTES, 128 * 1024 * 1024);
const configuredMaxRequestIndexBytes = workerConfig?.maxRequestIndexBytes;
const MAX_REQUEST_INDEX_BYTES =
  Number.isSafeInteger(configuredMaxRequestIndexBytes) && configuredMaxRequestIndexBytes! >= 0
    ? Math.min(configuredMaxRequestIndexBytes!, DEFAULT_MAX_REQUEST_INDEX_BYTES)
    : DEFAULT_MAX_REQUEST_INDEX_BYTES;
const configuredMaxEntries = workerConfig?.maxEntries;
const MAX_ENTRIES = Number.isSafeInteger(configuredMaxEntries) && configuredMaxEntries! > 0
  ? Math.min(configuredMaxEntries!, DEFAULT_MAX_ENTRIES)
  : DEFAULT_MAX_ENTRIES;
const CACHE_MAX_AGE_MS = 60_000;
const CACHE_RACY_WINDOW_NS = 2_000_000_000n;
const REGEX_BATCH_CHARS = 4 * 1024 * 1024;

type HybridModule = typeof import("./headlessHybridSearch.js");
type HybridAttempt = { module: HybridModule; preparation: ReturnType<HybridModule["beginHybridSearch"]> };

export type SearchJob = {
  hybrid?: boolean;
  semanticPort?: MessagePort;
  semanticFallback?: import("./headlessHybridSearch.js").Fallback;
  vault: string;
  scope: string;
  params: ObsidianGlobalSearchInput;
  dates: { sinceDate: Date | null; untilDate: Date | null };
  excludePatterns: string[];
  plan: ReturnType<typeof queryPlan>;
  scanStartedAt: number;
  stop: Int32Array;
};

type SearchSuccess = {
  response: ObsidianGlobalSearchResponse;
  cachedRead?: CachedVaultObservation;
};
// Every reply, an error included, names the generation whose semantic metadata
// this worker holds when it replies: a fusion may have replaced it before a
// later step failed.
export type SearchReply = (SearchSuccess | { error: ErrorResponse }) & { semanticGenerationKey?: string };

type Document = Awaited<ReturnType<HeadlessVaultReader["readObservedNote"]>> & { diskPath: string };

function formatSearchTimestamps(document: Document) {
  try {
    return {
      createdTime: formatVaultTimestamp(document.directCtimeObservation.milliseconds),
      modifiedTime: formatVaultTimestamp(document.mtime),
    };
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    // Match direct read stats when either timestamp is outside the Date range.
    return { createdTime: "N/A", modifiedTime: "N/A" };
  }
}
type CachedNote = {
  version: VaultFileObservation["version"];
  document: Document;
  readAt: number;
  index?: { value: CompactLexicalIndex; bytes: number };
};
const cache = new Map<string, CachedNote>();
let cachedBytes = 0;
let cachedIndexBytes = 0;
// The index array of the last ranked search, kept only while every index in it
// is a persistent, budget-accounted cache entry. Passing the same array again
// lets rankCompactLexical reuse its postings. Any change to a cached index releases it,
// so no evicted or request-local index outlives its search through this array.
let lastRankedIndexes: { entries: string[]; indexes: CompactLexicalIndex[] } | undefined;
const releaseRankedIndexes = () => { lastRankedIndexes = undefined; };
// Loaded by the first hybrid search; it holds the semantic metadata of this worker.
let hybridModule: HybridModule | undefined;
// Entries of the running search. A note never loses its index to another note
// of the same search, so a scope above the budget keeps its cached part warm
// instead of cycling through the least recently used order on every search.
let requestEntries: ReadonlySet<string> = new Set();
// Cached indexes of other entries, least recently used first, collected on the
// first index that does not fit. evictableIndexBytes is the sum of those still
// cached: only notes of the running search enter or leave the cache meanwhile.
let evictable: Array<[string, CachedNote]> | undefined;
let evictableCursor = 0;
let evictableIndexBytes = 0;

type CheckStop = () => void;

function racy({ version, readAt }: CachedNote): boolean {
  const cutoff = BigInt(readAt) * 1_000_000n - CACHE_RACY_WINDOW_NS;
  return version.mtimeNs >= cutoff || version.ctimeNs >= cutoff;
}

function reusable(note: CachedNote, now: number): boolean {
  return now >= note.readAt && now - note.readAt < CACHE_MAX_AGE_MS && !racy(note);
}

function forget(entry: string, note: CachedNote): void {
  cache.delete(entry);
  cachedBytes -= note.document.size;
  if (!note.index) return;
  cachedIndexBytes -= note.index.bytes;
  if (evictable && !requestEntries.has(entry)) evictableIndexBytes -= note.index.bytes;
}

// Make room for an index of `bytes`, evicting only the indexes of notes that
// the running search does not use, least recently used first. Their text stays
// cached. Returns whether the index now fits in the budget.
function reserveIndexBytes(bytes: number): boolean {
  if (cachedIndexBytes + bytes <= CACHE_MAX_INDEX_BYTES) return true;
  if (bytes > CACHE_MAX_INDEX_BYTES) return false;
  if (!evictable) {
    evictable = [];
    for (const [entry, note] of cache) {
      if (!note.index || requestEntries.has(entry)) continue;
      evictable.push([entry, note]);
      evictableIndexBytes += note.index.bytes;
    }
  }
  if (cachedIndexBytes - evictableIndexBytes + bytes > CACHE_MAX_INDEX_BYTES) return false;
  while (cachedIndexBytes + bytes > CACHE_MAX_INDEX_BYTES && evictableCursor < evictable.length) {
    const [entry, note] = evictable[evictableCursor++]!;
    // Skip notes whose text, and therefore index, already left the cache.
    if (cache.get(entry) !== note || !note.index) continue;
    cachedIndexBytes -= note.index.bytes;
    evictableIndexBytes -= note.index.bytes;
    delete note.index;
    releaseRankedIndexes();
  }
  return cachedIndexBytes + bytes <= CACHE_MAX_INDEX_BYTES;
}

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

async function inventory(
  reader: HeadlessVaultReader, scope: string, useCachedVersions: boolean, checkStop: CheckStop,
) {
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
    checkStop();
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

  // With every file already in memory, compute an optimistic result without
  // a preliminary metadata pass. It can only be returned after the postflight
  // confirms every cached version. Any mismatch forces a fresh preflight.
  const now = Date.now();
  if (useCachedVersions && files.every(file => {
    checkStop();
    const note = cache.get(file.entry);
    return note && reusable(note, now);
  })) {
    const notes = files.map(file => ({ ...file, version: cache.get(file.entry)!.version }));
    return { directories, notes, usedCachedVersions: true };
  }

  const notes = files.map(file => {
    checkStop();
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
  return { directories, notes, usedCachedVersions: false };
}

async function loadNote(
  reader: HeadlessVaultReader, file: VaultFileObservation, freshRead: boolean, readInRequest: WeakSet<CachedNote>,
) {
  const stored = cache.get(file.entry);
  if (stored) forget(file.entry, stored);
  const readAt = Date.now();
  const versionMatches = stored && sameVersion(stored.version, file.version);
  let note: CachedNote;
  let reusedAt: number | undefined;
  if (!freshRead && versionMatches && reusable(stored, readAt)) {
    note = stored;
    if (!readInRequest.has(stored)) reusedAt = readAt;
  } else {
    let snapshot;
    try {
      snapshot = await reader.readObservedNote(file);
    } catch (error) {
      // The stored note, and its index, already left the cache.
      if (stored?.index) releaseRankedIndexes();
      if (error instanceof McpError) {
        if (error.details?.reasonCode === "headless_note_too_large") throw budgetExceeded();
        if (error.details?.reasonCode === "headless_entry_changed") throw snapshotChanged();
      }
      const failure = snapshotError(error);
      if (failure.code === BaseErrorCode.CONFLICT) throw failure;
      throw headlessSearchError(BaseErrorCode.SERVICE_UNAVAILABLE, "scope_unreadable_note");
    }
    const sameBytes = Boolean(stored && versionMatches && stored.document.content === snapshot.content);
    note = {
      version: file.version,
      readAt,
      document: { ...snapshot, diskPath: file.diskPath, path: normalizeVaultPathIdentity(file.diskPath) },
      // Give a previously indexed, byte-equivalent UTF-8 note its index back.
      ...(sameBytes && stored && { index: stored.index }),
    };
    if (sameBytes && stored && hybridModule) hybridModule.copyObservedSha256(stored.document, note.document);
    if (!sameBytes) releaseRankedIndexes();
    readInRequest.add(note);
  }
  cache.set(file.entry, note);
  cachedBytes += note.document.size;
  if (note.index && !reserveIndexBytes(note.index.bytes)) {
    delete note.index;
    releaseRankedIndexes();
  }
  cachedIndexBytes += note.index?.bytes ?? 0;
  while (cachedBytes > CACHE_MAX_TEXT_BYTES || cache.size > MAX_ENTRIES) {
    const oldest = cache.keys().next().value!;
    forget(oldest, cache.get(oldest)!);
    releaseRankedIndexes();
  }
  return { note, reusedAt };
}

function indexDocument(entry: string, note: CachedNote): { value: CompactLexicalIndex; bytes: number } {
  if (note.index) return note.index;
  releaseRankedIndexes();
  const value = indexCompactLexicalNote(note.document.content, note.document.path);
  // Conservative byte accounting for the packed UTF-8 buffer and wrapper.
  // Request-local indexes still cover every document when the persistent cache
  // budget is full, up to MAX_REQUEST_INDEX_BYTES (fail-closed guard).
  const bytes = compactLexicalIndexBytes(value);
  if (cache.get(entry) === note && reserveIndexBytes(bytes)) {
    note.index = { value, bytes };
    cachedIndexBytes += bytes;
  }
  return { value, bytes };
}

async function loadDocuments(
  reader: HeadlessVaultReader, files: VaultFileObservation[], ranked: boolean, freshRead: boolean,
  readInRequest: WeakSet<CachedNote>, checkStop: CheckStop,
) {
  const documents = new Array<CachedNote>(files.length);
  const indexes: CompactLexicalIndex[] = [];
  let oldestCachedRead = Infinity;
  let maxCacheAgeMs = 0;
  let requestIndexBytes = 0;
  let failed = false;
  const count = Math.min(FILE_READ_CONCURRENCY, files.length);
  requestEntries = new Set(files.map(file => file.entry));
  evictable = undefined;
  evictableCursor = 0;
  evictableIndexBytes = 0;
  const reads = Array.from({ length: count }, async (_, lane) => {
    for (let index = lane; index < files.length && !failed; index += count) {
      try {
        checkStop();
        const file = files[index]!;
        const { note, reusedAt } = await loadNote(reader, file, freshRead, readInRequest);
        checkStop();
        if (reusedAt !== undefined) {
          oldestCachedRead = Math.min(oldestCachedRead, note.readAt);
          maxCacheAgeMs = Math.max(maxCacheAgeMs, reusedAt - note.readAt);
        }
        // Index this note while the other reads are still in flight.
        if (ranked) {
          const indexed = indexDocument(file.entry, note);
          requestIndexBytes += indexed.bytes;
          if (requestIndexBytes > MAX_REQUEST_INDEX_BYTES) throw budgetExceeded();
          indexes[index] = indexed.value;
        }
        documents[index] = note;
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  });
  // Drain in-flight reads before reusing this worker after an error.
  const settled = await Promise.allSettled(reads);
  requestEntries = new Set();
  evictable = undefined;
  for (const result of settled) {
    if (result.status === "rejected") throw result.reason;
  }
  // Cached non-matches also affect totals and the corpus used for ranking.
  const cachedRead = oldestCachedRead === Infinity ? undefined : {
    observedAt: oldestCachedRead,
    maxCacheAgeSeconds: Math.ceil(maxCacheAgeMs / 1000),
  };
  if (!ranked) return { documents, indexes, cachedRead };
  // Nothing released the previous array during this request, so each of its
  // indexes is still the cached index of the same entry, at the same position.
  const previous = lastRankedIndexes;
  if (previous && previous.entries.length === files.length &&
      files.every((file, id) => previous.entries[id] === file.entry)) {
    return { documents, indexes: previous.indexes, cachedRead };
  }
  lastRankedIndexes = documents.every((note, id) =>
    cache.get(files[id]!.entry) === note && note.index?.value === indexes[id])
    ? { entries: files.map(file => file.entry), indexes } : undefined;
  return { documents, indexes, cachedRead };
}

async function regexMatches(work: ExactSearchWork, checkStop: CheckStop): Promise<ExactMatches[]> {
  // One disposable worker and one deadline for all batches. A batch never
  // splits a note, so multiline patterns see the same input as exactMatches.
  const failure = () => headlessSearchError(BaseErrorCode.SERVICE_UNAVAILABLE, "regex_failed");
  let worker: Worker;
  try {
    worker = new Worker(new URL("./headlessExactSearchWorker.js", import.meta.url), {
      resourceLimits: { maxOldGenerationSizeMb: 96, stackSizeMb: 4 },
    });
  } catch {
    throw failure();
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<ExactMatches[]>((resolve, reject) => {
      timer = setTimeout(() => reject(headlessSearchError(BaseErrorCode.TIMEOUT, "regex_timeout")), REGEX_TIMEOUT_MS);
      worker.once("error", () => reject(failure()));
      worker.once("exit", () => reject(failure()));
      const matches: ExactMatches[] = [];
      let cursor = 0;
      const send = () => {
        checkStop();
        if (cursor === work.texts.length) return resolve(matches);
        const texts: string[] = [];
        let chars = 0;
        do {
          const text = work.texts[cursor++]!;
          texts.push(text);
          chars += text.length;
        } while (cursor < work.texts.length && chars + work.texts[cursor]!.length <= REGEX_BATCH_CHARS);
        worker.postMessage({ ...work, texts });
      };
      worker.on("message", (batch: ExactMatches[]) => {
        try {
          matches.push(...batch);
          send();
        } catch (error) {
          reject(error);
        }
      });
      send();
    });
  } finally {
    clearTimeout(timer);
    await worker.terminate();
  }
}

async function search(
  job: SearchJob, hybrid?: HybridAttempt, useCachedVersions = true, readInRequest = new WeakSet<CachedNote>(),
): Promise<SearchSuccess> {
  const { vault, scope, params, dates, excludePatterns, plan, scanStartedAt } = job;
  const checkStop = () => {
    const reason = Atomics.load(job.stop, 0);
    if (reason) throw searchStopError(reason);
  };
  checkStop();
  // Create the reader per search so replacing the configured root or its
  // symlink cannot equate the old root with the new one on a warm search.
  const reader = new HeadlessVaultReader(vault, excludePatterns);
  const { directories, notes, usedCachedVersions } = await inventory(reader, scope,
    useCachedVersions && !params.freshRead && !params.useRegex, checkStop);
  const selected = notes.filter(({ version }) => {
    const mtime = Math.round(Number(version.mtimeNs) / 1e6);
    return !(dates.sinceDate && mtime < dates.sinceDate.getTime()) &&
      !(dates.untilDate && mtime > dates.untilDate.getTime());
  });
  const terms = plan.terms;
  const { documents, indexes, cachedRead } = await loadDocuments(
    reader, selected, terms !== undefined, params.freshRead === true, readInRequest, checkStop,
  );
  checkStop();
  const detailed = params.responseMode === "detailed";
  let matches: ExactMatches[] = [];
  if (!terms) {
    const work = {
      pattern: plan.pattern!,
      flags: plan.flags!,
      texts: documents.map(note => note.document.content),
      snippets: detailed ? params.maxMatchesPerFile : 0,
    };
    matches = params.useRegex ? await regexMatches(work, checkStop) : exactMatches(work, checkStop);
  }
  const exactDetails = new Map(matches.map((hit, id) => [documents[id]!.document.path, hit.spans]));
  const lexicalHits = terms
    ? rankCompactLexical(documents.map(note => note.document), indexes, terms, checkStop)
    : documents.map(({ document }, id) => ({ document, matchCount: matches[id]!.matchCount, score: undefined }))
      .filter(hit => hit.matchCount)
      .sort((a, b) => b.document.mtime - a.document.mtime || comparePaths(a.document.path, b.document.path));
  const start = (params.page - 1) * params.pageSize;
  const prepared = await hybrid?.preparation.finish();
  const attempt = prepared && "generation" in prepared ? {
    generation: prepared.generation,
    fusion: hybrid!.module.fuseHybrid(documents.map(note => note.document), lexicalHits, prepared, checkStop),
  } : undefined;
  function renderHits(hits: readonly { document: Document; matchCount: number; score: number | undefined }[]) {
    let snippetChars = 0;
    return hits.map(({ document, matchCount, score }, id): GlobalSearchResult => {
      checkStop();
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
        ...(inPage ? formatSearchTimestamps(document) : { createdTime: "", modifiedTime: "" }),
        numericMtime: document.mtime,
        ...(score !== undefined && { score }),
      };
    });
  }
  let results: ReturnType<typeof renderHits>;
  try {
    results = renderHits(attempt?.fusion.hits ?? lexicalHits);
  } catch (error) {
    checkStop();
    if (usedCachedVersions) return search(job, hybrid, false, readInRequest);
    throw error;
  }
  // Check all candidates, including date-filtered files, and check directories
  // last so that additions, removals and ambiguous renames invalidate the result.
  try {
    // A recent file's metadata may not tick between two writes. Compare its
    // text again after matching, before accepting any result based on it.
    const recheck = selected.flatMap((file, id) => racy(documents[id]!) ? [{ file, id }] : []);
    for (let offset = 0; offset < recheck.length; offset += FILE_READ_CONCURRENCY) {
      checkStop();
      const batch = recheck.slice(offset, offset + FILE_READ_CONCURRENCY);
      const results = await Promise.allSettled(batch.map(async ({ file, id }) => {
        const { content } = await reader.readObservedNote(file);
        if (content !== documents[id]!.document.content) throw snapshotChanged();
      }));
      for (const result of results) if (result.status === "rejected") throw result.reason;
    }
    for (const note of notes) {
      checkStop();
      reader.confirmInventoryEntry(note);
    }
    for (const directory of directories) {
      checkStop();
      reader.confirmInventoryEntry(directory);
    }
    const currentScope = await new HeadlessVaultReader(vault, excludePatterns).searchScope(scope);
    if (currentScope.entry !== directories[0]!.entry || currentScope.root !== directories[0]!.root) throw snapshotChanged();
  } catch {
    checkStop();
    if (usedCachedVersions) return search(job, hybrid, false, readInRequest);
    throw snapshotChanged();
  }
  let hybridSearch = prepared && "mode" in prepared ? prepared : attempt?.fusion.provenance;
  if (attempt && !await hybrid!.module.hybridGenerationStillCurrent(attempt.generation)) {
    hybridSearch = { mode: "lexical", semanticStatus: "stale",
      reason: "The external semantic generation changed during this search." };
    results = renderHits(lexicalHits);
  }
  checkStop();
  const totalMatches = results.reduce((sum, result) => sum + result.matchCount, 0);
  return {
    response: projectSearchResponse(params, results, totalMatches, "Searched the local filesystem. ", {
      scanStartedAt, ...(terms && { mode: "ranked" }),
      ...(hybridSearch && { hybridSearch }),
    }),
    cachedRead,
  };
}

parentPort!.on("message", async (job: SearchJob) => {
  let reply: SearchReply;
  let hybrid: HybridAttempt | undefined;
  try {
    if (job.hybrid) {
      const module = hybridModule ??= await import("./headlessHybridSearch.js");
      hybrid = { module, preparation: module.beginHybridSearch(job.semanticPort, job.semanticFallback) };
    }
    const readInRequest = new WeakSet<CachedNote>();
    reply = await search(job, hybrid, true, readInRequest).catch((error: unknown) => {
      // Obsidian Sync moves folder dates about once a minute, so a long scan often meets one. Scan once more:
      // unchanged notes come from the cache, and search() first checks that the request was not stopped.
      const failure = error instanceof McpError ? error : snapshotError(error);
      if (failure.details?.reasonCode !== "headless_search_snapshot_changed") throw failure;
      return search(job, hybrid, false, readInRequest);
    });
  } catch (error) {
    const failure = error instanceof McpError ? error : snapshotError(error);
    reply = { error: { code: failure.code, message: failure.message, details: failure.details } };
  } finally {
    hybrid?.preparation.close();
  }
  parentPort!.postMessage({ ...reply, semanticGenerationKey: hybridModule?.cachedSemanticMetaKey() } satisfies SearchReply);
});
