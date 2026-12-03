import { constants, type BigIntStats } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { MAX_NOTE_BYTES, sameVersion } from "../../../services/headlessVaultFilesystem.js";
import type {
  SemanticCacheSnapshot,
  SemanticSectionSnapshot,
} from "../../../services/semanticCache.js";
import type { SmartVec } from "../../../services/smartEnv.js";
import { smartTextHash } from "../../../services/smartEnvV3.js";
import { resolveNoteAbsolutePath } from "./resolvePath.js";

type FileState = "missing" | "unavailable";
type Observation =
  | { state: FileState }
  | { state: "linked"; entry: string }
  | { state: "observed"; mtime: number; entry: string; version: BigIntStats };
type CurrentNote = {
  state: FileState | "observed";
  mtime?: number;
  text?: string;
  hash?: string;
};

export const isoTime = (ms?: number) =>
  ms ? new Date(ms).toISOString() : null;
const mtimeMethod = "mtime_gt_vector_at_plus_1s" as const;
const isNewer = (mtime: number, vectorAt: number) => mtime > vectorAt + 1000;

const readFlags = constants.O_RDONLY | constants.O_NONBLOCK;

function sameFileVersion(first: BigIntStats, second: BigIntStats): boolean {
  return sameVersion(first, second) && first.birthtimeNs === second.birthtimeNs;
}

async function hasLinkedParent(entry: string, root: string): Promise<boolean> {
  for (let parent = path.dirname(entry); parent !== root; parent = path.dirname(parent)) {
    if ((await lstat(parent)).isSymbolicLink()) return true;
  }
  return false;
}

async function readCompleteText(
  handle: FileHandle,
  size: bigint,
  withSnippets: boolean,
): Promise<string | undefined> {
  if (withSnippets) return handle.readFile("utf8");
  if (size > MAX_NOTE_BYTES) return undefined;
  // Bound actual bytes read even when the file grows after stat.
  const bytes = Buffer.allocUnsafe(Number(size));
  let offset = 0;
  while (offset < bytes.length) {
    const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
    if (!bytesRead) return undefined;
    offset += bytesRead;
  }
  return bytes.toString("utf8");
}


class IndexedFiles {
  private readonly root: Promise<string | undefined>;

  constructor(
    private readonly vault: string,
    private readonly allowLinkedSnippets: boolean,
  ) {
    this.root = vault
      ? realpath(vault).catch(() => undefined)
      : Promise.resolve(undefined);
  }

  async observe(notePath: string): Promise<Observation> {
    const root = await this.root;
    if (!root) return { state: "unavailable" };
    const relative = path.relative(
      this.vault,
      resolveNoteAbsolutePath(notePath, this.vault),
    );
    if (
      !relative ||
      relative === ".." ||
      relative.startsWith(".." + path.sep) ||
      path.isAbsolute(relative)
    )
      return { state: "unavailable" };
    const entry = path.join(root, relative);
    try {
      const [canonical, version] = await Promise.all([
        realpath(entry),
        lstat(entry, { bigint: true }),
      ]);
      if (version.isSymbolicLink() || (version.isFile() && version.nlink > 1n))
        return { state: "linked", entry };
      if (!version.isFile() || version.nlink !== 1n)
        return { state: "unavailable" };
      if (entry !== canonical) {
        // An APFS case or Unicode spelling can differ even for the same file.
        // Directory links still change the traversal, even if the inode matches.
        if (await hasLinkedParent(entry, root)) return { state: "linked", entry };
        const target = path.relative(root, canonical);
        if (!target || target === ".." || target.startsWith(".." + path.sep) ||
            path.isAbsolute(target) ||
            !sameFileVersion(version, await lstat(canonical, { bigint: true })))
          return { state: "unavailable" };
      }
      return {
        state: "observed",
        mtime: Number(version.mtimeNs) / 1e6,
        entry,
        version,
      };
    } catch (error) {
      return {
        state:
          (error as NodeJS.ErrnoException).code === "ENOENT"
            ? "missing"
            : "unavailable",
      };
    }
  }

  async read(
    notePath: string,
    { needText, needHash, withSnippets }: {
      needText: boolean;
      needHash: boolean;
      withSnippets: boolean;
    },
  ): Promise<CurrentNote> {
    const obs = await this.observe(notePath);
    if (obs.state === "linked") {
      let text: string | undefined;
      if (this.allowLinkedSnippets && needText) {
        // Preserve the live snippet, while treating the vector comparison as
        // unavailable for a linked path.
        try {
          const handle = await open(obs.entry, readFlags);
          try {
            const opened = await handle.stat({ bigint: true });
            if (opened.isFile()) text = await readCompleteText(handle, opened.size, withSnippets);
          } finally {
            await handle.close();
          }
        } catch {
          return { state: "unavailable" };
        }
      }
      return { state: "unavailable", text };
    }
    if (obs.state !== "observed") return obs;
    if (!needText && !needHash) return { state: obs.state, mtime: obs.mtime };
    if (!withSnippets && obs.version.size > MAX_NOTE_BYTES) return { state: "unavailable" };

    try {
      const handle = await open(obs.entry, readFlags | (constants.O_NOFOLLOW ?? 0));
      try {
        const [opened, before] = await Promise.all([
          handle.stat({ bigint: true }),
          this.observe(notePath),
        ]);
        if (before.state !== "observed" ||
            !sameFileVersion(obs.version, opened) ||
            !sameFileVersion(opened, before.version))
          return { state: "unavailable" };
        const text = await readCompleteText(handle, opened.size, withSnippets);
        if (text === undefined) return { state: "unavailable" };
        const [after, current] = await Promise.all([
          handle.stat({ bigint: true }),
          this.observe(notePath),
        ]);
        if (current.state !== "observed" ||
            !sameFileVersion(opened, after) ||
            !sameFileVersion(after, current.version))
          return { state: "unavailable" };
        return {
          state: obs.state,
          mtime: obs.mtime,
          text,
          hash: needHash ? smartTextHash(text) : undefined,
        };
      } finally {
        await handle.close();
      }
    } catch {
      return { state: "unavailable" };
    }
  }
}

export function contentChange(
  current: CurrentNote,
  vectorAt?: number,
  hashMatches?: boolean | null,
) {
  if (current.state !== "observed")
    return { changed_since_vector: null, change_method: current.state };
  const newer =
    vectorAt !== undefined && current.mtime !== undefined
      ? isNewer(current.mtime, vectorAt)
      : undefined;
  if (hashMatches === true && newer)
    return {
      changed_since_vector: null,
      change_method: "read_hash_match_mtime_newer" as const,
    };
  if (hashMatches !== undefined)
    return {
      changed_since_vector: hashMatches === null ? null : !hashMatches,
      change_method: "read_hash" as const,
    };
  if (newer !== undefined)
    return { changed_since_vector: newer ? true : null, change_method: mtimeMethod };
  return { changed_since_vector: null, change_method: "unavailable" as const };
}

export function noteChange(
  current: CurrentNote,
  ref?: Pick<SmartVec, "readHash" | "encodedAt">,
) {
  const match = ref?.readHash && current.hash !== undefined
    ? current.hash === ref.readHash
    : undefined;
  return contentChange(current, ref?.encodedAt, match);
}

async function countNotes(
  snapshot: SemanticCacheSnapshot,
  files: IndexedFiles,
) {
  const sources = new Map<string, SmartVec>();
  let latest = 0,
    staleNotes = 0,
    missingNotes = 0,
    unknownNotes = 0;
  for (const note of snapshot.items) {
    if (snapshot.dominantDim && note.vec.length !== snapshot.dominantDim)
      continue;
    sources.set(note.notePath, note);
    latest = Math.max(latest, note.encodedAt ?? 0);
  }
  const iterator = sources.values();
  async function count() {
    for (const note of iterator) {
      const observed = await files.observe(note.notePath);
      if (observed.state === "missing") missingNotes++;
      else if (observed.state !== "observed" || !note.encodedAt) unknownNotes++;
      else if (isNewer(observed.mtime, note.encodedAt)) staleNotes++;
    }
  }
  await Promise.all(Array.from({ length: Math.min(32, sources.size) }, count));
  return {
    sources,
    latest,
    counts: {
      indexedNotes: sources.size,
      staleNotes,
      staleNotesBasis: "mtime_lower_bound" as const,
      missingNotes,
      unknownNotes,
      countedAt: new Date().toISOString(),
      method: mtimeMethod,
    },
  };
}

const noteCounts = new WeakMap<
  SemanticCacheSnapshot,
  { vault: string; pending: ReturnType<typeof countNotes> }
>();
const sectionTimes = new WeakMap<SemanticSectionSnapshot, number>();

export async function inspectIndex(
  snapshot: SemanticCacheSnapshot,
  sections: SemanticSectionSnapshot | undefined,
  vault: string,
  allowLinkedSnippets: boolean,
) {
  const files = new IndexedFiles(vault, allowLinkedSnippets);
  let cached = noteCounts.get(snapshot);
  if (!cached || cached.vault !== vault) {
    cached = { vault, pending: countNotes(snapshot, files) };
    noteCounts.set(snapshot, cached);
  }
  const { sources, latest, counts } = await cached.pending;
  let sectionTime = 0;
  if (sections) {
    sectionTime =
      sectionTimes.get(sections) ??
      sections.refs.reduce((max, ref) => Math.max(max, ref.encodedAt ?? 0), 0);
    sectionTimes.set(sections, sectionTime);
  }
  return {
    files,
    sources,
    indexFreshness: {
      freshness: "approximate" as const,
      model: snapshot.dominantModel ?? null,
      latestVectorAt: isoTime(Math.max(latest, sectionTime)),
      storeModifiedAt: isoTime(
        Math.max(snapshot.storeModifiedAt ?? 0, sections?.storeModifiedAt ?? 0),
      ),
      ...counts,
    },
  };
}
