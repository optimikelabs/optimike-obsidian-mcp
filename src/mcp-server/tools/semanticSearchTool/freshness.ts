import { constants, type BigIntStats } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";
import { sameVersion } from "../../../services/headlessVaultFilesystem.js";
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

class IndexedFiles {
  private readonly root: Promise<string | undefined>;

  constructor(private readonly vault: string) {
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
      if (
        path.relative(entry, canonical) !== "" ||
        !version.isFile() ||
        version.nlink !== 1n
      )
        return { state: "unavailable" };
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
    needText: boolean,
    needHash: boolean,
  ): Promise<CurrentNote> {
    const obs = await this.observe(notePath);
    if (obs.state !== "observed") return obs;
    if (needText || needHash) {
      try {
        const { entry, version } = obs;
        const handle = await open(
          entry,
          constants.O_RDONLY |
            constants.O_NONBLOCK |
            (constants.O_NOFOLLOW ?? 0),
        );
        try {
          const [opened, canonical] = await Promise.all([
            handle.stat({ bigint: true }),
            realpath(entry),
          ]);
          if (
            !sameVersion(version, opened) ||
            path.relative(entry, canonical) !== ""
          )
            return { state: "unavailable" };
          const text = await handle.readFile("utf8");
          if (!sameVersion(opened, await handle.stat({ bigint: true })))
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
        // A read failure cannot confirm content equality. The observed file
        // timestamp is still available as a weaker, explicitly named signal.
      }
    }
    return { state: obs.state, mtime: obs.mtime };
  }
}

export function noteChange(
  current: CurrentNote,
  ref?: Pick<SmartVec, "readHash" | "encodedAt">,
) {
  if (current.state !== "observed")
    return { changed_since_vector: null, change_method: current.state };
  if (ref?.readHash && current.hash !== undefined)
    return {
      changed_since_vector: current.hash !== ref.readHash,
      change_method: "read_hash" as const,
    };
  if (ref?.encodedAt && current.mtime !== undefined)
    return {
      changed_since_vector: isNewer(current.mtime, ref.encodedAt),
      change_method: mtimeMethod,
    };
  return { changed_since_vector: null, change_method: "unavailable" as const };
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
) {
  const files = new IndexedFiles(vault);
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
