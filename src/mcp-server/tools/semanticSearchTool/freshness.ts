import { constants, type BigIntStats } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import {
  MAX_NOTE_BYTES,
  sameVersion,
  type VaultFileObservation,
} from "../../../services/headlessVaultFilesystem.js";
import type { HeadlessVaultReader } from "../../../services/headlessVaultReader.js";
import type {
  SemanticCacheSnapshot,
  SemanticSectionSnapshot,
} from "../../../services/semanticCache.js";
import type { SmartVec } from "../../../services/smartEnv.js";
import { smartTextHash } from "../../../services/smartEnvV3.js";

type FileState = "missing" | "unavailable";
type Observation =
  | { state: FileState | "excluded" }
  | { state: "observed"; mtime: number; observation: VaultFileObservation };
type CurrentNote = {
  state: FileState | "observed";
  verified?: boolean;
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
  constructor(private readonly identities: HeadlessVaultReader) {}

  isPolicyAllowed(notePath: string): boolean {
    return this.identities.isPolicyAllowedNotePath(notePath);
  }

  async observe(notePath: string): Promise<Observation> {
    const observed = await this.identities.observeNoteForFreshness(notePath);
    if (observed.state !== "observed") return observed;
    return {
      state: "observed",
      mtime: Number(observed.observation.version.mtimeNs) / 1e6,
      observation: observed.observation,
    };
  }

  async read(
    notePath: string,
    { needText, needHash, withSnippets }: {
      needText: boolean;
      needHash: boolean;
      withSnippets: boolean;
    },
    verified?: VaultFileObservation,
  ): Promise<CurrentNote> {
    const obs = verified ?? (await this.identities.observeReadableNotePath(notePath));
    if (!obs) return { state: "unavailable", verified: false };
    const stillMatches = (current: VaultFileObservation | undefined): current is VaultFileObservation =>
      current !== undefined &&
      current.entry === obs.entry &&
      sameFileVersion(obs.version, current.version);

    if (!needText && !needHash) {
      const current = await this.identities.observeReadableNotePath(notePath);
      if (!stillMatches(current)) return { state: "unavailable", verified: false };
      return {
        state: "observed",
        verified: true,
        mtime: Number(current.version.mtimeNs) / 1e6,
      };
    }
    if (!withSnippets && obs.version.size > MAX_NOTE_BYTES) {
      const current = await this.identities.observeReadableNotePath(notePath);
      if (!stillMatches(current)) return { state: "unavailable", verified: false };
      return { state: "unavailable", verified: true };
    }

    try {
      const handle = await open(obs.entry, readFlags | (constants.O_NOFOLLOW ?? 0));
      try {
        const [opened, before] = await Promise.all([
          handle.stat({ bigint: true }),
          this.identities.observeReadableNotePath(notePath),
        ]);
        if (!before ||
            before.entry !== obs.entry ||
            !sameFileVersion(obs.version, opened) ||
            !sameFileVersion(opened, before.version))
          return { state: "unavailable", verified: false };
        const text = await readCompleteText(handle, opened.size, withSnippets);
        if (text === undefined) return { state: "unavailable", verified: false };
        const [after, current] = await Promise.all([
          handle.stat({ bigint: true }),
          this.identities.observeReadableNotePath(notePath),
        ]);
        if (!current ||
            current.entry !== obs.entry ||
            !sameFileVersion(opened, after) ||
            !sameFileVersion(after, current.version))
          return { state: "unavailable", verified: false };
        return {
          state: "observed",
          verified: true,
          mtime: Number(after.mtimeNs) / 1e6,
          text,
          hash: needHash ? smartTextHash(text) : undefined,
        };
      } finally {
        await handle.close();
      }
    } catch {
      return { state: "unavailable", verified: false };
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
  const allowedPaths = new Set<string>();
  let latest = 0,
    indexedNotes = 0,
    staleNotes = 0,
    missingNotes = 0,
    unknownNotes = 0;
  for (const note of snapshot.items) {
    if (snapshot.dominantDim && note.vec.length !== snapshot.dominantDim)
      continue;
    if (!files.isPolicyAllowed(note.notePath)) continue;
    sources.set(note.notePath, note);
  }
  const iterator = sources.values();
  async function count() {
    for (const note of iterator) {
      const observed = await files.observe(note.notePath);
      if (observed.state === "excluded") continue;
      allowedPaths.add(note.notePath);
      indexedNotes++;
      latest = Math.max(latest, note.encodedAt ?? 0);
      if (observed.state === "missing") missingNotes++;
      else if (observed.state !== "observed" || !note.encodedAt) unknownNotes++;
      else if (isNewer(observed.mtime, note.encodedAt)) staleNotes++;
    }
  }
  await Promise.all(Array.from({ length: Math.min(32, sources.size) }, count));
  return {
    sources,
    allowedPaths,
    latest,
    counts: {
      indexedNotes,
      staleNotes,
      staleNotesBasis: "mtime_lower_bound" as const,
      missingNotes,
      unknownNotes,
      countedAt: new Date().toISOString(),
      method: mtimeMethod,
    },
  };
}

const FRESHNESS_OBSERVATION_TTL_MS = 60_000;
type ObservationEntry = {
  revision?: string;
  expiresAt: number;
  inFlight: boolean;
  notes: ReturnType<typeof countNotes>;
  sectionTimes: WeakMap<SemanticSectionSnapshot, number>;
};
const observations = new WeakMap<SemanticCacheSnapshot, WeakMap<HeadlessVaultReader, ObservationEntry>>();

async function observeIndex(
  snapshot: SemanticCacheSnapshot,
  identities: HeadlessVaultReader,
  files: IndexedFiles,
  inventoryRevision?: () => string | undefined,
): Promise<ObservationEntry> {
  let byReader = observations.get(snapshot);
  if (!byReader) {
    byReader = new WeakMap();
    observations.set(snapshot, byReader);
  }
  for (;;) {
    const now = performance.now();
    const revision = inventoryRevision?.();
    const previous = byReader.get(identities);
    if (previous && previous.revision === revision && (previous.inFlight || now < previous.expiresAt)) {
      return previous;
    }
    if (previous?.inFlight) {
      // A commit during a scan invalidates its reuse. Let the scan finish
      // before observing the new revision to avoid concurrent rescans.
      await previous.notes.catch(() => undefined);
      continue;
    }
    const entry: ObservationEntry = {
      revision,
      expiresAt: now + FRESHNESS_OBSERVATION_TTL_MS,
      inFlight: true,
      notes: countNotes(snapshot, files),
      sectionTimes: new WeakMap(),
    };
    byReader.set(identities, entry);
    const cache = byReader;
    entry.notes.then(
      () => { entry.inFlight = false; },
      () => { if (cache.get(identities) === entry) cache.delete(identities); },
    );
    return entry;
  }
}

export async function inspectIndex(
  snapshot: SemanticCacheSnapshot,
  sections: SemanticSectionSnapshot | undefined,
  identities: HeadlessVaultReader,
  inventoryRevision?: () => string | undefined,
) {
  const files = new IndexedFiles(identities);
  const observed = await observeIndex(snapshot, identities, files, inventoryRevision);
  const { sources, allowedPaths, latest, counts } = await observed.notes;
  let sectionTime = 0;
  if (sections) {
    const cachedSection = observed.sectionTimes.get(sections);
    if (cachedSection !== undefined) {
      sectionTime = cachedSection;
    } else {
      sectionTime = sections.refs.reduce(
        (max, ref) =>
          allowedPaths.has(ref.notePath) ||
          (!sources.has(ref.notePath) && files.isPolicyAllowed(ref.notePath))
            ? Math.max(max, ref.encodedAt ?? 0)
            : max,
        0,
      );
      observed.sectionTimes.set(sections, sectionTime);
    }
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
