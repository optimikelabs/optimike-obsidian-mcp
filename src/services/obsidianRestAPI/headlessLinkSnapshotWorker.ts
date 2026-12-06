import { realpathSync, statSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import { normalizeVaultPathIdentity } from "../vaultPathIdentity.js";
import { createVaultExclusionMatcher, isVaultPathExcluded } from "../vaultExclusions.js";
import { rowsOf } from "../sqliteRows.js";
import type { HeadlessNoteLinksResponse, LinkSnapshotQuery, LinkSnapshotResult } from "./headlessNoteLinks.js";
import { indexVersionRelation, VISIBLE_NOTE } from "./headlessLinkIndexSchema.js";
import { attachment, attachmentExtensions, folded, preferredAttachment } from "./headlessLinkAttachments.js";
import { basenameKey, MarkdownLinkResolver } from "./vaultCache/markdownLinkResolver.js";
import { cannotBeLinked, proofSources, targetNames, type ProofCache, type ProofSources } from "./headlessBacklinkProof.js";

const MAX_NOTES = 50_000;
const MAX_PATH_BYTES = 8 * 1024 * 1024;
const MAX_ATTACHMENT_PROBES = 256;
const MAX_INCOMPLETE_SOURCES = 100;
const canonical = (path: string) => "/" + normalizeVaultPathIdentity(path.replace(/^\/+/, ""));
const prefixes = (name: string) => {
  const parts = name.slice(1).split("/");
  return parts.map((_, index) => "/" + parts.slice(0, index + 1).join("/"));
};

function inventory(db: DatabaseSync) {
  const size = db.prepare("SELECT count(*) AS count, sum(length(CAST(path AS BLOB))) AS bytes FROM"
    + " (SELECT f.path FROM file_cache f WHERE " + VISIBLE_NOTE + " LIMIT ?)").get(MAX_NOTES + 1);
  if (Number(size?.count) > MAX_NOTES || Number(size?.bytes) > MAX_PATH_BYTES) return;
  const rows = db.prepare("SELECT f.path FROM file_cache f WHERE " + VISIBLE_NOTE).all();
  const physicalByIdentity = new Map<string, string>();
  const collisions = new Set<string>();
  for (const row of rows) {
    for (const physical of prefixes(String(row.path))) {
      const logical = canonical(physical);
      const previous = physicalByIdentity.get(logical);
      if (previous !== undefined && previous !== physical) collisions.add(logical);
      else physicalByIdentity.set(logical, physical);
    }
  }
  const collides = (name: string) => prefixes(name).some(prefix => collisions.has(prefix));
  return {
    collides, physicalByIdentity,
    resolver: MarkdownLinkResolver.fromPaths(rows.map(row => canonical(String(row.path)))),
    collisions: collisions.size ? rows.map(row => String(row.path)).filter(name => collides(canonical(name))) : [],
  };
}

function freshness(db: DatabaseSync, collisions: string[]) {
  const incomplete = new Map<string, string>(collisions.map(name => [name, "path_collision"]));
  const rows = db.prepare("SELECT f.path, CASE WHEN s.hash=f.hash THEN s.reason ELSE 'pending' END AS reason"
    + " FROM file_cache f LEFT JOIN headless_link_sources s ON s.path=f.path"
    + " WHERE " + VISIBLE_NOTE + " AND (s.hash IS NULL OR s.hash<>f.hash OR s.reason IS NOT NULL) ORDER BY f.path");
  let lagNotes = 0;
  for (const row of rowsOf(rows)) {
    const reason = String(row.reason);
    if (reason === "pending") lagNotes++;
    if (!incomplete.has(String(row.path))) incomplete.set(String(row.path), reason);
  }
  const incompleteSources: HeadlessNoteLinksResponse["indexCoverage"]["incompleteSources"] = [];
  for (const [source, reason] of incomplete) {
    if (incompleteSources.length === MAX_INCOMPLETE_SOURCES) break;
    incompleteSources.push({ path: source.slice(1), reason });
  }
  return { incomplete, lagNotes, incompleteSources };
}

function coverage(total: number, returned: number) {
  return { available: true as const, total, returned, truncated: total > returned };
}

function verifiedVaultRoot(root: string, expected: unknown): string | undefined {
  try {
    const physical = realpathSync.native(root);
    const stat = statSync(physical, { bigint: true });
    if (stat.isDirectory() && stat.dev + ":" + stat.ino === expected) return physical;
  } catch {
    // Serve cached Markdown observations even when the mount cannot be read.
  }
}

type Indexed = {
  inventory: NonNullable<ReturnType<typeof inventory>>;
  freshness: ReturnType<typeof freshness>;
  /** Reduced incomplete sources, built on first use; null once they cannot be proven. */
  proof?: ProofSources | null;
};

function incompleteSourcesCannotLink(db: DatabaseSync, cached: Indexed, target: string, reductions: ProofCache) {
  cached.proof ??= proofSources(db, cached.freshness.incomplete.keys(), reductions) ?? null;
  const names = cached.proof ? targetNames(db, target) : undefined;
  return !!cached.proof && !!names && cannotBeLinked(cached.proof, target, names);
}

type Reference = Omit<HeadlessNoteLinksResponse["outgoing"][number], "resolution" | "subpathValidation" | "provenance">;

export class LinkSnapshot {
  constructor(private db?: DatabaseSync) {}
  private version = -1;
  private indexedSnapshot?: Indexed;
  private readonly reductions: ProofCache = new Map();

  read(query: LinkSnapshotQuery): LinkSnapshotResult {
    const db = this.db ??= new DatabaseSync(query.databasePath, { readOnly: true });
    db.exec("BEGIN");
    try {
      const dataVersion = Number(db.prepare("PRAGMA data_version").get()?.data_version);
      const cacheMeta = db.prepare("SELECT value FROM shared_cache_metadata WHERE key=?");
      const hasIndex = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='headless_link_meta'").get();
      if (cacheMeta.get("last_refresh_source")?.value !== "filesystem" || !hasIndex) return { error: "building" };
      const indexMeta = db.prepare("SELECT value FROM headless_link_meta WHERE key=?");
      const relation = indexVersionRelation(indexMeta.get("version")?.value);
      if (relation === "newer") return { error: "newer" };
      if (relation !== "current" || !indexMeta.get("built")) return { error: "building" };

      if (dataVersion !== this.version) {
        const paths = inventory(db);
        this.indexedSnapshot = paths ? { inventory: paths, freshness: freshness(db, paths.collisions) } : undefined;
        this.version = dataVersion;
      }
      const cached = this.indexedSnapshot;
      if (!cached) return { error: "capacity" };
      const { collides, physicalByIdentity, resolver } = cached.inventory;
      const { incomplete, lagNotes, incompleteSources } = cached.freshness;
      const target = canonical(query.path);
      if (collides(target)) return { error: "collision" };
      const physical = physicalByIdentity.get(target);
      const note = physical && db.prepare("SELECT mtime FROM file_cache WHERE path=?").get(physical);
      if (!note || !physical) return { error: "missing" };

      const refreshState = String(cacheMeta.get("refresh_state")?.value ?? "unknown");
      const attachmentList = db.prepare("SELECT path FROM headless_link_attachments WHERE name=?");
      const matcher = createVaultExclusionMatcher(query.excludePatterns ?? []);
      const vaultRoot = query.vaultRoot && refreshState === "complete"
        ? verifiedVaultRoot(query.vaultRoot, cacheMeta.get("link_index_vault_identity")?.value)
        : undefined;
      const degraded = refreshState !== "complete" || (!!query.vaultRoot && !vaultRoot);
      const attachmentsComplete = indexMeta.get("attachments_complete")?.value === "1";
      const chosenNote = (source: string, link: string) => resolver.resolve(source, normalizeVaultPathIdentity(link));
      const outgoing: HeadlessNoteLinksResponse["outgoing"] = [];
      const unresolvedCounts = new Map<string, number>();
      let outgoingCount = 0;
      let attachmentProbes = 0;
      let unresolvedAttachment = false;
      const outgoingRows = db.prepare("SELECT r.payload FROM headless_link_refs r JOIN headless_link_sources s ON s.path=r.path"
        + " JOIN file_cache f ON f.path=r.path AND f.hash=s.hash WHERE r.path=? ORDER BY r.ordinal");
      for (const row of rowsOf(outgoingRows, physical)) {
        let display: Reference;
        try { display = JSON.parse(String(row.payload)); }
        catch { return { error: "corrupt" }; }
        if (typeof display?.linkPath !== "string" || typeof display.linkText !== "string" ||
          typeof display.subpath !== "string" || typeof display.original !== "string" ||
          !["link", "embed", "frontmatter"].includes(display.kind)) return { error: "corrupt" };
        const chosen = chosenNote(target, display.linkPath);
        const resolvedPath = chosen && !chosen.ambiguous && !collides(chosen.path) ? chosen.path : undefined;
        const extension = path.posix.extname(display.linkPath).toLowerCase();
        const name = folded(path.posix.basename(display.linkPath));
        const couldBeAttachment = !!name && extension !== ".md";
        const canCheck = !!vaultRoot && couldBeAttachment && attachmentProbes < MAX_ATTACHMENT_PROBES;
        let checkedAttachment: string | undefined;
        let inconclusive = couldBeAttachment && (vaultRoot ? !canCheck || !attachmentsComplete
          : !!query.vaultRoot || attachmentExtensions.has(extension.slice(1)));
        if (!chosen && canCheck) {
          attachmentProbes++;
          checkedAttachment = attachment(vaultRoot, target, display.linkPath);
          if (checkedAttachment && isVaultPathExcluded(checkedAttachment, matcher)) checkedAttachment = undefined;
          if (!checkedAttachment && !display.linkPath.includes("\\") && !display.linkPath.includes(":") && !display.linkPath.startsWith("../")) {
            const matches = attachmentList.all(name).map(row => String(row.path));
            const candidate = preferredAttachment(target, display.linkPath, matches);
            if (candidate) checkedAttachment = attachment(vaultRoot, target, "/" + candidate);
            if (candidate && !checkedAttachment) inconclusive = true;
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
        if (resolution.status === "non_markdown_target_unindexed") unresolvedAttachment = true;
        if (resolution.status === "unresolved") unresolvedCounts.set(display.linkText, (unresolvedCounts.get(display.linkText) ?? 0) + 1);
        outgoingCount++;
        if (outgoing.length < query.limit) {
          outgoing.push({
            ...display, resolution,
            subpathValidation: display.subpath ? { status: "unknown", reason: "target_cache_unavailable" } : { status: "not_requested" },
            provenance: "filesystem-cache",
          });
        }
      }

      const incomingRows = db.prepare("WITH matches AS MATERIALIZED (SELECT path, link_path, count(*) AS count"
        + " FROM headless_link_refs INDEXED BY headless_link_ref_targets WHERE target_key=? AND path<>?"
        + " GROUP BY path, link_path)"
        + " SELECT r.path, r.link_path, r.count FROM matches r"
        + " CROSS JOIN headless_link_sources s ON s.path=r.path"
        + " CROSS JOIN file_cache f ON f.path=r.path AND f.hash=s.hash ORDER BY r.path");
      const backlinks: HeadlessNoteLinksResponse["backlinks"] = [];
      let backlinkCount = 0;
      let previousSource: string | undefined;
      let previousReturned: HeadlessNoteLinksResponse["backlinks"][number] | undefined;
      for (const row of rowsOf(incomingRows, basenameKey(target), physical)) {
        const source = canonical(String(row.path));
        if (collides(source)) continue;
        const chosen = resolver.resolve(source, String(row.link_path));
        if (!chosen || chosen.ambiguous || chosen.path !== target) continue;
        if (source !== previousSource) {
          backlinkCount++;
          previousSource = source;
          previousReturned = undefined;
          if (backlinks.length < query.limit) {
            previousReturned = { sourcePath: source.slice(1), count: 0 };
            backlinks.push(previousReturned);
          }
        }
        if (previousReturned) previousReturned.count += Number(row.count);
      }
      const unresolved = [...unresolvedCounts].sort(([a], [b]) => a.localeCompare(b))
        .slice(0, query.limit).map(([linkText, count]) => ({ linkText, count }));
      const sourceReason = incomplete.get(physical);
      const sourceComplete = !sourceReason && !unresolvedAttachment;
      // Incomplete sources only withhold the backlinks of notes they might name.
      const backlinksComplete = !degraded && (incomplete.size === 0 || incompleteSourcesCannotLink(db, cached, physical, this.reductions));
      const extraReason = !sourceReason && unresolvedAttachment ? "attachment_lookup_incomplete" : undefined;
      const queriedSourceReason = sourceReason ?? extraReason;
      const namedSources = queriedSourceReason && !incompleteSources.some(source => source.path === physical.slice(1))
        ? [{ path: physical.slice(1), reason: queriedSourceReason }, ...incompleteSources.slice(0, MAX_INCOMPLETE_SOURCES - 1)]
        : incompleteSources;

      return {
        ok: true, contractVersion: 1, path: target.slice(1),
        backend: { kind: "filesystem" },
        cache: {
          available: true, consistency: "best_effort_non_atomic_snapshot",
          freshness: {
            status: "unknown", observedAt: new Date().toISOString(), observedFileMtimeMs: Number(note.mtime),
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
        indexFreshness: { status: degraded ? "degraded" : lagNotes ? "lagging" : "current", lagNotes, relativeTo: "filesystem_cache", cacheRefreshState: refreshState },
        indexCoverage: {
          sourceComplete, backlinksComplete,
          incompleteSources: namedSources,
          incompleteSourcesTotal: incomplete.size + (extraReason ? 1 : 0),
        },
      };
    } finally { db.exec("ROLLBACK"); }
  }
}

if (parentPort && workerData?.role === "query") {
  const snapshot = new LinkSnapshot();
  const port = parentPort;
  port.on("message", (query: LinkSnapshotQuery) => {
    try { port.postMessage(snapshot.read(query)); }
    catch { port.postMessage({ error: "unavailable" }); }
  });
}
