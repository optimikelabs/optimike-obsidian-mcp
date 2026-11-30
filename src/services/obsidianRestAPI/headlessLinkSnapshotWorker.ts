import { lstatSync, opendirSync, realpathSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import { normalizeVaultPathIdentity } from "../vaultPathIdentity.js";
import type { HeadlessNoteLinksResponse, LinkSnapshotQuery, LinkSnapshotResult } from "./headlessNoteLinks.js";
import { defaultLinkExtraction, extractBoundedLinkSource } from "./vaultCache/boundedLinkReferences.js";
import { extractMarkdownLinkReferences } from "./vaultCache/markdownLinkReferences.js";
import { MarkdownLinkResolver } from "./vaultCache/markdownLinkResolver.js";

const MAX_NOTES = 12_000;
const MAX_PATH_BYTES = 2 * 1024 * 1024;
const TOTAL_BYTES = 128 * 1024 * 1024;
const MAX_NOTE_BYTES = 2 * 1024 * 1024;
const MAX_ATTACHMENT_PROBES = 256;
const MAX_REFERENCES = 65_536;
const canonical = (path: string) => "/" + normalizeVaultPathIdentity(path.replace(/^\/+/, ""));
const attachmentExtensions = new Set("avif bmp gif jpeg jpg png svg webp flac m4a mp3 ogg wav webm mkv mov mp4 ogv pdf canvas base".split(" "));
const MAX_ATTACHMENT_ENTRIES = 32_768;
const folded = (name: string) => normalizeVaultPathIdentity(name).toLowerCase();

function attachment(root: string, source: string, target: string): string | undefined {
  if (!target || target.includes("\\") || target.includes(":")) return;
  const relative = target.replace(/^\/+/, "");
  const local = path.posix.join(path.posix.dirname(source).slice(1), target);
  const candidates = target.startsWith("/") ? [relative] : [local, relative];
  for (const candidate of new Set(candidates)) {
    const absolute = path.resolve(root, candidate);
    const inside = path.relative(root, absolute);
    if (!inside || path.isAbsolute(inside) || inside === ".." || inside.startsWith(".." + path.sep)) continue;
    try {
      const file = lstatSync(absolute);
      if (file.isFile() && path.relative(root, realpathSync.native(absolute)) === inside) return inside.split(path.sep).join("/");
    } catch (error) {
      if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
  }
}

function scanAttachments(root: string, wanted: Set<string>) {
  const found = new Map<string, string[]>();
  let left = MAX_ATTACHMENT_ENTRIES;
  let pathBytes = 0;
  let complete = true;
  function scan(relative: string, depth: number) {
    if (depth > 64 || left <= 0) { complete = false; return; }
    const absolute = path.join(root, relative);
    if (path.relative(absolute, realpathSync.native(absolute))) { complete = false; return; }
    const directory = opendirSync(absolute);
    try {
      while (left > 0) {
        const entry = directory.readSync();
        if (!entry) return;
        left--;
        const child = relative ? relative + "/" + entry.name : entry.name;
        if (entry.isDirectory() && entry.name !== ".obsidian" && entry.name !== ".git") {
          scan(child, depth + 1);
        } else if (entry.isFile() && !entry.name.toLowerCase().endsWith(".md")) {
          const key = folded(entry.name);
          if (!wanted.has(key)) continue;
          pathBytes += Buffer.byteLength(child);
          if (pathBytes > MAX_PATH_BYTES) { complete = false; continue; }
          const matches = found.get(key) ?? [];
          matches.push(child);
          found.set(key, matches);
        }
      }
      complete = false;
    } finally { directory.closeSync(); }
  }
  try { scan("", 0); } catch { complete = false; }
  return { found, complete };
}

function preferredAttachment(source: string, target: string, matches: readonly string[]) {
  const local = folded(path.posix.join(path.posix.dirname(source).slice(1), target));
  const relative = folded(path.posix.normalize(target.replace(/^\/+/, "")));
  let best: string | undefined;
  let bestRank = Infinity;
  for (const candidate of matches) {
    const key = folded(candidate);
    const rank = key === local && !target.startsWith("/") ? 0 : key === relative ? 1
      : !target.startsWith("/") && !target.startsWith(".") && key.endsWith("/" + relative) ? 2 : Infinity;
    if (rank < bestRank || (best && rank === bestRank
      && (candidate.length < best.length || (candidate.length === best.length && candidate < best)))) {
      bestRank = rank;
      best = candidate;
    }
  }
  return best;
}

type Metadata = { path: string; mtime: number };

function coverage(total: number, returned: number) {
  return { available: true as const, total, returned, truncated: total > returned };
}

function snapshot(query: LinkSnapshotQuery): LinkSnapshotResult {
  const db = new DatabaseSync(query.databasePath, { readOnly: true });
  try {
    // All reads use one committed generation of the existing filesystem cache.
    db.exec("BEGIN");
    if (db.prepare("SELECT value FROM shared_cache_metadata WHERE key='last_refresh_source'").get()?.value !== "filesystem") {
      return { error: "unavailable" };
    }
    const inventory = db.prepare(`
      SELECT count(*) AS count, sum(length(CAST(path AS BLOB))) AS bytes
      FROM (SELECT path FROM file_cache LIMIT ?)
    `).get(MAX_NOTES + 1);
    if (Number(inventory?.count) > MAX_NOTES || Number(inventory?.bytes) > MAX_PATH_BYTES) {
      return { error: "capacity" };
    }
    const rows = db.prepare("SELECT path, mtime FROM file_cache ORDER BY path").all() as unknown as Metadata[];

    const physicalByIdentity = new Map<string, string>();
    const collisions = new Set<string>();
    const prefixes = (name: string) => {
      const parts = name.slice(1).split("/");
      return parts.map((_, index) => "/" + parts.slice(0, index + 1).join("/"));
    };
    for (const row of rows) {
      for (const physical of prefixes(row.path)) {
        const logical = canonical(physical);
        const previous = physicalByIdentity.get(logical);
        if (previous !== undefined && previous !== physical) collisions.add(logical);
        else physicalByIdentity.set(logical, physical);
      }
    }
    const target = canonical(query.path);
    if (prefixes(target).some(prefix => collisions.has(prefix))) return { error: "collision" };
    const visible = rows.filter(row => !prefixes(canonical(row.path)).some(prefix => collisions.has(prefix)));
    const note = visible.find(row => canonical(row.path) === target);
    if (!note) return { error: "missing" };

    const resolver = MarkdownLinkResolver.fromPaths(rows.map(row => canonical(row.path)));
    const fetch = db.prepare("SELECT CASE WHEN length(CAST(content AS BLOB)) <= ? THEN content END AS content FROM file_cache WHERE path=?");
    const outgoing: HeadlessNoteLinksResponse["outgoing"] = [];
    const backlinks: HeadlessNoteLinksResponse["backlinks"] = [];
    const unresolvedCounts = new Map<string, number>();
    const vaultRoot = query.vaultRoot ? realpathSync.native(query.vaultRoot) : undefined;
    let attachmentProbes = 0;
    let attachments: ReturnType<typeof scanAttachments> | undefined;
    let outgoingCount = 0;
    let backlinkCount = 0;
    let bytes = 0;
    let referencesSeen = 0;
    let sourceComplete = true;
    let backlinksComplete = collisions.size === 0;
    for (const row of [note, ...visible.filter(row => row !== note)]) {
      const source = canonical(row.path);
      const isTarget = source === target;
      const content = fetch.get(Math.min(MAX_NOTE_BYTES, TOTAL_BYTES - bytes), row.path)?.content;
      if (typeof content !== "string") {
        if (isTarget) sourceComplete = false;
        backlinksComplete = false;
        continue;
      }

      const length = Buffer.byteLength(content);
      bytes += length;
      const maxReferences = Math.min(defaultLinkExtraction.maxReferences, MAX_REFERENCES - referencesSeen);
      if (maxReferences === 0) {
        if (isTarget) sourceComplete = false;
        backlinksComplete = false;
        continue;
      }
      const parsed = length > defaultLinkExtraction.largeNoteBytes
        ? extractBoundedLinkSource(content, { ...defaultLinkExtraction, maxReferences })
        : { references: extractMarkdownLinkReferences(content, { maxReferences: maxReferences + 1 }), complete: true };
      const complete = parsed.complete && parsed.references.length <= maxReferences;
      if (!complete) {
        if (isTarget) sourceComplete = false;
        backlinksComplete = false;
      }
      referencesSeen += Math.min(parsed.references.length, maxReferences);
      let incoming = 0;
      const wantedAttachments = isTarget ? new Set(parsed.references.slice(0, maxReferences)
        .map(reference => folded(path.posix.basename(reference.linkPath)))) : undefined;
      for (const reference of parsed.references.slice(0, maxReferences)) {
        const { edit: _edit, ...display } = reference;
        const chosen = resolver.resolve(source, normalizeVaultPathIdentity(display.linkPath));
        const resolvedPath = chosen && !chosen.ambiguous && !prefixes(chosen.path).some(prefix => collisions.has(prefix))
          ? chosen.path : undefined;
        if (resolvedPath === target && !isTarget) incoming++;
        if (!isTarget) continue;

        outgoingCount++;
        const extension = path.posix.extname(display.linkPath).toLowerCase();
        const knownAttachment = attachmentExtensions.has(extension.slice(1));
        const name = folded(path.posix.basename(display.linkPath));
        const canCheck = !!vaultRoot && !!name && extension !== ".md" && attachmentProbes < MAX_ATTACHMENT_PROBES;
        let checkedAttachment: string | undefined;
        let inconclusive = (knownAttachment || !!vaultRoot && !!name && extension !== ".md") && !canCheck;
        if (!chosen && canCheck) {
          attachmentProbes++;
          checkedAttachment = attachment(vaultRoot, source, display.linkPath);
          if (!checkedAttachment && wantedAttachments?.has(name) && !display.linkPath.includes("\\")
            && !display.linkPath.includes(":") && !display.linkPath.startsWith("../")) {
            attachments ??= scanAttachments(vaultRoot, wantedAttachments);
            const candidate = preferredAttachment(source, display.linkPath, attachments.found.get(name) ?? []);
            if (candidate) checkedAttachment = attachment(vaultRoot, source, "/" + candidate);
            inconclusive = !attachments.complete;
          }
        }
        const resolution = resolvedPath
          ? { status: "resolved" as const, targetPath: resolvedPath.slice(1) }
          : chosen
            ? { status: "ambiguous" as const }
            : checkedAttachment
              ? { status: "attachment" as const, targetPath: checkedAttachment }
              : inconclusive
                ? { status: "non_markdown_target_unindexed" as const }
                : { status: "unresolved" as const };
        if (resolution.status === "unresolved") {
          unresolvedCounts.set(display.linkText, (unresolvedCounts.get(display.linkText) ?? 0) + 1);
        }
        if (outgoing.length < query.limit) {
          outgoing.push({
            ...display,
            resolution,
            subpathValidation: display.subpath ? { status: "unknown", reason: "target_cache_unavailable" } : { status: "not_requested" },
            provenance: "filesystem-cache",
          });
        }
      }
      if (incoming > 0) {
        backlinkCount++;
        if (backlinks.length < query.limit) backlinks.push({ sourcePath: source.slice(1), count: incoming });
      }
    }

    const unresolved = [...unresolvedCounts].sort(([a], [b]) => a.localeCompare(b))
      .slice(0, query.limit).map(([linkText, count]) => ({ linkText, count }));
    return {
      ok: true, contractVersion: 1, path: target.slice(1),
      backend: { kind: "filesystem" },
      cache: {
        available: true, consistency: "best_effort_non_atomic_snapshot",
        freshness: {
          status: "unknown", observedAt: new Date().toISOString(), observedFileMtimeMs: note.mtime,
          reason: "filesystem_cache_may_lag_disk",
        },
      },
      provenance: {
        sourceMetadata: "filesystem", resolution: "filesystem", subpath: "unavailable",
        backlinks: "filesystem", unresolved: "filesystem",
      },
      outgoing, unresolved, backlinks,
      coverage: {
        outgoing: coverage(outgoingCount, outgoing.length),
        unresolved: coverage(unresolvedCounts.size, unresolved.length),
        backlinks: coverage(backlinkCount, backlinks.length),
      },
      indexCoverage: { sourceComplete, backlinksComplete },
    };
  } finally {
    db.close();
  }
}

if (parentPort) {
  const query = workerData as LinkSnapshotQuery;
  let result: LinkSnapshotResult;
  try {
    result = snapshot(query);
  } catch {
    result = { error: "unavailable" };
  }
  parentPort.postMessage(result);
}
