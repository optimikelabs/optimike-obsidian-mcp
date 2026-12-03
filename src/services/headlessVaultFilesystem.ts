import {
  constants, lstatSync, readdirSync,
  realpathSync, type BigIntStats, type Dirent,
} from "node:fs";
import { lstat, open, opendir, readdir, realpath, stat as followStat } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { BaseErrorCode, McpError } from "../types-global/errors.js";
import type { readConfiguredHeadlessSync } from "./upstreamSyncEvidence.js";
import { createVaultExclusionMatcher, isVaultPathExcluded } from "./vaultExclusions.js";
import {
  findSiblingPathCollisions,
  normalizeVaultPathIdentity,
  resolveUniqueVaultDiskPath,
} from "./vaultPathIdentity.js";

export const MAX_NOTE_BYTES = 16 * 1024 * 1024;
const MAX_BASE_BYTES = 256 * 1024;
const READ_FLAGS = constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0);
type CtimeObservation = {
  milliseconds: number;
  source: "filesystem-reported-birthtime" | "filesystem-change-time";
};
type FileSnapshot = {
  path: string;
  content: string;
  ctime: number;
  ctimeObservation: CtimeObservation;
  // Direct reads answer as Desktop does, which trusts the Windows epoch birthtime.
  directCtimeObservation: CtimeObservation;
  mtime: number;
  size: number;
  observedAt?: number;
};

export function sameVersion(first: BigIntStats, second: BigIntStats): boolean {
  return first.dev === second.dev && first.ino === second.ino &&
    first.ctimeNs === second.ctimeNs && first.mtimeNs === second.mtimeNs &&
    first.size === second.size && first.nlink === second.nlink;
}

function invalidSegment(part: string): boolean {
  return !part || part === "." || part === ".." || /[:\\\x00-\x1f]/u.test(part);
}

function relativeVaultPath(requested: string): string {
  const relative = requested.replace(/\\/gu, "/").replace(/^\/+|\/+$/gu, "");
  if (relative && relative.split("/").some(invalidSegment)) {
    throw new McpError(BaseErrorCode.VALIDATION_ERROR, "Expected a vault-relative path.");
  }
  return relative;
}

function missing(): McpError {
  return new McpError(BaseErrorCode.NOT_FOUND, "The requested vault entry is unavailable.");
}

const ENTRY_CHANGED = "headless_entry_changed";

function changed(): McpError {
  return new McpError(BaseErrorCode.CONFLICT, "The vault entry changed during a filesystem read.", {
    reasonCode: ENTRY_CHANGED,
  });
}

export type CachedVaultObservation = {
  observedAt: number;
  maxCacheAgeSeconds: number;
};

export function directVaultFreshness(
  sync: Awaited<ReturnType<typeof readConfiguredHeadlessSync>>,
  cachedRead?: CachedVaultObservation,
) {
  return {
    source: "filesystem-direct" as const,
    ...(cachedRead
      ? { freshness: "cached" as const, observedAt: cachedRead.observedAt, maxCacheAgeSeconds: cachedRead.maxCacheAgeSeconds }
      : { freshness: "local-disk" as const }),
    ...sync,
    upstreamSync: sync?.upstreamSync ?? "unknown",
    syncWarning: "The local disk can be behind Obsidian Sync.",
  };
}

export type DirectVaultFreshness = ReturnType<typeof directVaultFreshness>;

async function observe<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof McpError) throw error;
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") throw missing();
    throw new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, "The vault filesystem could not be read.");
  }
}

async function retryChangedEntry<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await observe(read);
  } catch (error) {
    if (!(error instanceof McpError) || error.details?.reasonCode !== ENTRY_CHANGED) throw error;
    await delay(25);
    return observe(read);
  }
}

function requireCanonicalPath(root: string, entry: string, canonical: string): void {
  const relative = path.relative(root, canonical);
  if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative) ||
      path.relative(entry, canonical) !== "") {
    throw new McpError(BaseErrorCode.FORBIDDEN, "The vault entry could not be confined to its filesystem path.");
  }
}

async function checkedStat(root: string, entry: string): Promise<BigIntStats> {
  const [canonical, stat] = await Promise.all([realpath(entry), lstat(entry, { bigint: true })]);
  requireCanonicalPath(root, entry, canonical);
  if (stat.isSymbolicLink()) {
    throw new McpError(BaseErrorCode.FORBIDDEN, "The vault entry could not be confined to its filesystem path.");
  }
  return stat;
}

function requireSafeNote(stat: BigIntStats, maxBytes: number): void {
  if (!stat.isFile()) throw missing();
  if (stat.nlink > 1n) {
    throw new McpError(BaseErrorCode.FORBIDDEN, "The note has multiple hard links.", {
      reasonCode: "headless_note_hard_link",
    });
  }
  if (stat.size > maxBytes) {
    throw new McpError(BaseErrorCode.VALIDATION_ERROR, "The note exceeds the direct read size limit.", {
      reasonCode: "headless_note_too_large",
    });
  }
}

function noteBuffer(stat: BigIntStats): Buffer {
  // One extra byte detects growth without loading an unbounded file.
  return Buffer.allocUnsafe(Number(stat.size) + 1);
}

function noteSnapshot(
  diskPath: string, opened: BigIntStats, after: BigIntStats, bytes: Buffer, length: number,
): FileSnapshot {
  if (!sameVersion(opened, after) || length !== Number(opened.size)) throw changed();
  let content: string;
  try {
    const data = bytes.subarray(0, length);
    if (diskPath.toLowerCase().endsWith(".base") && data.includes(0)) throw new TypeError("NUL in Bases file");
    content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
  } catch {
    throw new McpError(BaseErrorCode.VALIDATION_ERROR, "Direct note reads require UTF-8 Markdown.", {
      reasonCode: "headless_note_unsupported_encoding",
    });
  }
  const observe = (useBirthtime: boolean): CtimeObservation => {
    const ns = useBirthtime ? after.birthtimeNs : after.ctimeNs;
    // Match Stats' millisecond conversion without casting epoch nanoseconds to a float.
    const ms = Number(ns / 1_000_000_000n) * 1_000 + Number(ns % 1_000_000_000n) / 1_000_000;
    return {
      milliseconds: Math.round(ms),
      source: useBirthtime ? "filesystem-reported-birthtime" : "filesystem-change-time",
    };
  };
  // A zero birthtime means the filesystem keeps none. Windows always reports a
  // creation time, the epoch included: only direct reads trust that epoch, the
  // other routes keep their earlier answer.
  const reported = after.birthtimeNs > 0n;
  return {
    path: "/" + diskPath,
    content,
    ctime: Math.round(Number(after.ctimeNs) / 1e6),
    ctimeObservation: observe(reported),
    directCtimeObservation: observe(reported || process.platform === "win32"),
    mtime: Math.round(Number(after.mtimeNs) / 1e6),
    size: Number(after.size),
  };
}

function checkedDirectorySync({ root, entry }: VaultEntry): BigIntStats {
  const stat = lstatSync(entry, { bigint: true });
  if (!stat.isDirectory()) throw changed();
  requireCanonicalPath(root, entry, realpathSync.native(entry));
  return stat;
}

type VaultEntry = { root: string; entry: string; diskPath: string };

/**
 * Obsidian's adapter follows a symbolic link to a file or folder unless the
 * target is the vault, contains it, or lies inside it. Broken links are skipped.
 */
async function desktopFollowsLink(root: string, link: string): Promise<boolean> {
  try {
    const target = await realpath(link);
    if (target === root || root.startsWith(target + path.sep) || target.startsWith(root + path.sep)) return false;
    const stat = await lstat(target);
    return stat.isFile() || stat.isDirectory();
  } catch {
    return false;
  }
}
export type VaultFileObservation = VaultEntry & { version: BigIntStats };

/** Entries read, per listed directory, to find a file Desktop lists under an omitted entry. */
export const DESKTOP_LISTING_PROBE_LIMITS = { entries: 4096, depth: 32 } as const;

function listingRequiresObsidian(): McpError {
  return new McpError(BaseErrorCode.SERVICE_UNAVAILABLE,
    "Comparing this listing with Obsidian Desktop's file index would read too much outside the listed entries.", {
      reasonCode: "listing_requires_obsidian",
    });
}

function absentEntry(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * How Local REST lists this entry: as a file, as a folder (only for a file
 * Desktop's index holds under it), or not at all. Obsidian skips dot-prefixed
 * names and follows links by the rule of desktopFollowsLink. The walk stops at
 * the first file. Past its budget, or on an unreadable folder, it refuses
 * instead of guessing.
 */
async function desktopListedEntry(
  root: string, entry: string, budget: { entries: number },
): Promise<"file" | "directory" | undefined> {
  const visited = new Set<string>();
  const search = async (current: string, depth: number): Promise<"file" | "directory" | undefined> => {
    let stat;
    try {
      stat = await lstat(current);
      if (stat.isSymbolicLink()) {
        if (!(await desktopFollowsLink(root, current))) return undefined;
        stat = await followStat(current);
      }
    } catch (error) {
      if (absentEntry(error)) return undefined;
      throw listingRequiresObsidian();
    }
    if (stat.isFile()) return "file";
    if (!stat.isDirectory()) return undefined;
    if (depth >= DESKTOP_LISTING_PROBE_LIMITS.depth) throw listingRequiresObsidian();
    let names: string[];
    try {
      const real = await realpath(current);
      // A cycle of links adds no file that its first visit did not find.
      if (visited.has(real)) return undefined;
      visited.add(real);
      names = await readdir(current);
    } catch (error) {
      if (absentEntry(error)) return undefined;
      throw listingRequiresObsidian();
    }
    budget.entries -= names.length;
    if (budget.entries < 0) throw listingRequiresObsidian();
    for (const name of names) {
      if (!name.startsWith(".") && await search(path.join(current, name), depth + 1)) return "directory";
    }
    return undefined;
  };
  return search(entry, 0);
}

/** The name filters of a listing, applied to entries under an omitted folder. */
export type DesktopListingFilter = {
  file(name: string): boolean;
  folder(name: string): boolean;
  /** Folder levels listed below the omitted folder; Infinity for a full recursion. */
  levels: number;
};

/**
 * What Desktop's file index holds at an exact lookup path. "beyond-file": a
 * file followed by more segments, which Local REST can read as a target.
 * "unknown": names that only differ before normalization, or an unreadable entry.
 */
export type DesktopIndexEntry = "file" | "directory" | "beyond-file" | "absent" | "unknown";

export class HeadlessVaultReader {
  private canonicalRoot: Promise<string> | undefined;
  private readonly exclusions: ReturnType<typeof createVaultExclusionMatcher>;

  constructor(
    private readonly vault: string,
    excludePatterns: string[],
    private readonly observationTime?: () => number | undefined,
  ) {
    this.exclusions = createVaultExclusionMatcher(excludePatterns);
  }

  async isAvailable(): Promise<boolean> {
    try {
      const directory = await opendir(this.vault);
      await directory.close();
      return true;
    } catch {
      return false;
    }
  }

  private visible(relative: string, directory: boolean): boolean {
    if (!relative) return directory;
    if (relative.split("/").some(part => part.startsWith("."))) return false;
    const suffix = directory ? "/" : "";
    return !isVaultPathExcluded(relative + suffix, this.exclusions) &&
      !isVaultPathExcluded(normalizeVaultPathIdentity(relative) + suffix, this.exclusions);
  }

  // The cache compares the full path after an exact miss. Search all matching
  // directory spellings before deciding whether the note itself is ambiguous.
  private async caseInsensitiveNote(root: string, relative: string): Promise<string> {
    const parts = normalizeVaultPathIdentity(relative).toLowerCase().split("/");
    let match: string | undefined;
    const search = async (directory: string, prefix: string, depth: number): Promise<void> => {
      await checkedStat(root, directory);
      for (const child of await readdir(directory, { withFileTypes: true })) {
        if (normalizeVaultPathIdentity(child.name).toLowerCase() !== parts[depth]) continue;
        const isDirectory = depth < parts.length - 1;
        if (!(isDirectory ? child.isDirectory() : child.isFile())) continue;
        const diskPath = prefix + child.name;
        if (!this.visible(diskPath, isDirectory)) continue;
        const entry = path.join(directory, child.name);
        if (isDirectory) {
          await search(entry, diskPath + "/", depth + 1);
        } else {
          if (match !== undefined) {
            throw new McpError(BaseErrorCode.CONFLICT, "Multiple notes match this case-insensitive vault path.", {
              reasonCode: "headless_note_case_ambiguous",
            });
          }
          match = diskPath;
        }
      }
    };
    await search(root, "", 0);
    if (match === undefined) throw missing();
    // Recheck the selected spelling against the normal path identity and link rules.
    return resolveUniqueVaultDiskPath(root, match);
  }

  private root(): Promise<string> {
    return this.canonicalRoot ??= realpath(this.vault).then(root => {
      // Resolve an alias again on the next read, since it can be retargeted.
      if (path.relative(this.vault, root) !== "") this.canonicalRoot = undefined;
      return root;
    }, error => {
      this.canonicalRoot = undefined;
      throw error;
    });
  }

  /**
   * Look up a path as Desktop's file index keys it (NFC, NBSP folded, exact
   * case), following links as Desktop does. For a path the direct note reader
   * does not serve: another extension, an MCP exclusion, a name it refuses or
   * a symbolic link. Dot-prefixed names are outside Desktop's index.
   */
  async desktopIndexEntry(relative: string): Promise<DesktopIndexEntry> {
    const parts = relative.split("/");
    if (parts.some(part => !part || part.startsWith("."))) return "absent";
    const root = await this.root();
    let current = root;
    for (const [index, part] of parts.entries()) {
      let matches: string[];
      try {
        matches = (await readdir(current)).filter(name => normalizeVaultPathIdentity(name) === part);
      } catch (error) {
        return absentEntry(error) ? "absent" : "unknown";
      }
      if (matches.length !== 1) return matches.length ? "unknown" : "absent";
      current = path.join(current, matches[0]!);
      let stat;
      try {
        stat = await lstat(current);
        if (stat.isSymbolicLink()) {
          if (!(await desktopFollowsLink(root, current))) return "absent";
          stat = await followStat(current);
        }
      } catch (error) {
        return absentEntry(error) ? "absent" : "unknown";
      }
      if (stat.isFile()) return index === parts.length - 1 ? "file" : "beyond-file";
      if (!stat.isDirectory()) return "absent";
    }
    return "directory";
  }

  // "base" keeps the exact spelling the Bases selector reads from its inventory.
  // "baseFile" is a note read of a Bases file: like a note, any letter case of
  // the extension and a unique case-insensitive match are accepted.
  private async target(requested: string, directory: boolean, kind: "note" | "base" | "baseFile" = "note") {
    const relative = relativeVaultPath(requested);
    // Lower-case comparison, not a Unicode case-insensitive pattern: that one
    // also folds the long s (U+017F) onto "s" and would accept other extensions.
    const allowed = kind === "base" ? relative.endsWith(".base")
      : kind === "baseFile" ? relative.toLowerCase().endsWith(".base")
      : relative.toLowerCase().endsWith(".md");
    if (!this.visible(relative, directory) || (!directory && !allowed)) throw missing();
    const root = await this.root();
    let entry = root;
    if (relative) {
      try {
        entry = await observe(() => resolveUniqueVaultDiskPath(root, relative));
        if (!directory && !(await checkedStat(root, entry)).isFile()) throw missing();
      } catch (error) {
        if (directory || kind === "base" || !(error instanceof McpError) || error.code !== BaseErrorCode.NOT_FOUND) throw error;
        entry = await this.caseInsensitiveNote(root, relative);
      }
    }
    const diskPath = path.relative(root, entry).split(path.sep).join("/");
    if (!this.visible(diskPath, directory)) throw missing();
    return { root, entry, diskPath };
  }

  readNote(requested: string): Promise<FileSnapshot> {
    return retryChangedEntry(() => this.readSnapshot(requested));
  }

  readBase(requested: string): Promise<FileSnapshot> {
    return retryChangedEntry(() => this.readSnapshot(requested, "base"));
  }

  /** A Bases file read as a note: same text and lookup rules as Desktop's note read. */
  readBaseFile(requested: string): Promise<FileSnapshot> {
    return retryChangedEntry(() => this.readSnapshot(requested, "baseFile"));
  }

  private async readSnapshot(requested: string, kind: "note" | "base" | "baseFile" = "note"): Promise<FileSnapshot> {
    const { root, entry, diskPath } = await this.target(requested, false, kind);
    const version = await checkedStat(root, entry);
    return this.readObservation({ root, entry, diskPath, version }, true, kind === "note" ? MAX_NOTE_BYTES : MAX_BASE_BYTES);
  }

  // The bulk caller checks path membership for the whole inventory again after
  // matching. Before reading bytes, still prove the path and opened file.
  readObservedNote(observation: VaultFileObservation): Promise<FileSnapshot> {
    return this.readObservation(observation, false);
  }

  private async readObservation(
    { root, entry, diskPath, version }: VaultFileObservation,
    pathAlreadyChecked: boolean,
    maxBytes = MAX_NOTE_BYTES,
  ): Promise<FileSnapshot> {
    requireSafeNote(version, maxBytes);
    const handle = await open(entry, READ_FLAGS);
    try {
      const [opened, canonical] = await Promise.all([
        handle.stat({ bigint: true }), pathAlreadyChecked ? undefined : realpath(entry),
      ]);
      if (!sameVersion(version, opened)) throw changed();
      if (canonical !== undefined) requireCanonicalPath(root, entry, canonical);
      const bytes = noteBuffer(opened);
      let length = 0;
      while (length < bytes.length) {
        const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      const [after, current] = await Promise.all([
        handle.stat({ bigint: true }), pathAlreadyChecked ? checkedStat(root, entry) : undefined,
      ]);
      if (current && !sameVersion(after, current)) throw changed();
      const snapshot = noteSnapshot(diskPath, opened, after, bytes, length);
      const observedAt = this.observationTime?.();
      return observedAt === undefined ? snapshot : { ...snapshot, observedAt };
    } finally {
      await handle.close();
    }
  }

  listDirectory(requested: string): Promise<{
    entries: string[];
    omittedAmbiguousEntries: number;
    /**
     * Entries Local REST lists but this reader does not: the name as Desktop
     * keys it, the name on disk, and whether Local REST lists a folder.
     */
    omittedUnsupported: Array<{ name: string; diskName: string; directory: boolean }>;
  }> {
    return retryChangedEntry(async () => {
      const { root, entry, diskPath } = await this.target(requested, true);
      const before = await checkedStat(root, entry);
      if (!before.isDirectory()) throw missing();
      const children = await readdir(entry, { withFileTypes: true });
      // Directory metadata alone cannot confirm that the membership is stable.
      const confirmation = await readdir(entry, { withFileTypes: true });
      const after = await checkedStat(root, entry);
      if (!sameVersion(before, after) || children.length !== confirmation.length) throw changed();
      const observed = new Map(children.map(child => [child.name, child]));
      for (const child of confirmation) {
        const previous = observed.get(child.name);
        if (!previous || previous.isDirectory() !== child.isDirectory() ||
            previous.isFile() !== child.isFile()) throw changed();
        observed.delete(child.name);
      }
      const listing = this.visibleChildren({ root, entry, diskPath }, children, "all");
      // Keep only the omitted entries that give Local REST's listing a file:
      // it shows a folder only for a visible file under it.
      const omittedUnsupported = [];
      const budget = { entries: DESKTOP_LISTING_PROBE_LIMITS.entries };
      for (const child of listing.unsupported) {
        const listed = await desktopListedEntry(root, path.join(entry, child.name), budget);
        if (listed) {
          omittedUnsupported.push({
            name: normalizeVaultPathIdentity(child.name), diskName: child.name, directory: listed === "directory",
          });
        }
      }
      return {
        entries: listing.children.map(child =>
          normalizeVaultPathIdentity(path.basename(child.entry)) + (child.directory ? "/" : "")),
        omittedAmbiguousEntries: listing.omittedAmbiguousEntries,
        omittedUnsupported,
      };
    });
  }

  /**
   * Whether a listing filtered by name keeps a folder that listDirectory
   * reported as omitted: Local REST's listing keeps a folder whose name the
   * filter accepts, or a kept file or folder found within the listed levels.
   */
  desktopKeepsOmittedFolder(
    requested: string, diskName: string, filter: DesktopListingFilter,
  ): Promise<boolean> {
    return observe(async () => {
      const { root, entry } = await this.target(requested, true);
      const budget = { entries: DESKTOP_LISTING_PROBE_LIMITS.entries };
      const keepsContent = async (folder: string, levels: number, depth: number): Promise<boolean> => {
        if (levels <= 0) return false;
        if (depth >= DESKTOP_LISTING_PROBE_LIMITS.depth) throw listingRequiresObsidian();
        let names: string[];
        try {
          names = await readdir(folder);
        } catch (error) {
          if (absentEntry(error)) return false;
          throw listingRequiresObsidian();
        }
        budget.entries -= names.length;
        if (budget.entries < 0) throw listingRequiresObsidian();
        for (const name of names) {
          if (name.startsWith(".")) continue;
          const child = path.join(folder, name);
          const listed = await desktopListedEntry(root, child, budget);
          const key = normalizeVaultPathIdentity(name);
          if (listed === "file" && filter.file(key)) return true;
          if (listed === "directory" &&
              (filter.folder(key) || await keepsContent(child, levels - 1, depth + 1))) return true;
        }
        return false;
      };
      return keepsContent(path.join(entry, diskName), filter.levels, 0);
    });
  }

  // Bulk consumers resolve the scope once and keep the physical spellings
  // from the same directory inventory used to detect ambiguous names.
  searchScope(requested: string): Promise<VaultEntry> {
    return observe(() => this.target(requested, true));
  }

  inventoryDirectory(directory: VaultEntry, limit: number) {
    const before = checkedDirectorySync(directory);
    const entries = readdirSync(directory.entry, { withFileTypes: true });
    const after = checkedDirectorySync(directory);
    if (!sameVersion(before, after)) throw changed();
    const { children, omittedAmbiguousEntries } = this.visibleChildren(directory, entries, "markdown", limit);
    return { children, omittedAmbiguousEntries, version: after };
  }

  observeSearchFile(file: VaultEntry): VaultFileObservation {
    const version = lstatSync(file.entry, { bigint: true });
    if (!version.isFile()) throw changed();
    return { ...file, version };
  }

  confirmInventoryEntry(observation: VaultFileObservation): void {
    const { entry, version } = observation;
    const current = version.isDirectory()
      ? checkedDirectorySync(observation)
      : lstatSync(entry, { bigint: true });
    if (!sameVersion(version, current)) throw changed();
  }

  private visibleChildren(
    { root, entry, diskPath }: VaultEntry,
    entries: Dirent[],
    files: "all" | "markdown",
    limit = Infinity,
  ) {
    const children: Array<VaultEntry & { directory: boolean }> = [];
    // Entries Desktop can list that this reader skips: names Desktop accepts
    // but the reader refuses, symbolic links, and MCP exclusions. A link is
    // only a candidate; the caller checks whether Desktop would follow it.
    const unsupported: Dirent[] = [];
    let omittedAmbiguousEntries = 0;
    const collisions = findSiblingPathCollisions(entries.map(child => child.name));
    for (const child of entries) {
      if (child.name.startsWith(".")) continue;
      const directory = child.isDirectory();
      const relative = diskPath ? diskPath + "/" + child.name : child.name;
      if (invalidSegment(child.name) || child.isSymbolicLink()) {
        unsupported.push(child);
        continue;
      }
      if (!directory && !(child.isFile() && (files === "all" || /\.md$/iu.test(child.name)))) continue;
      if (!this.visible(relative, directory)) {
        unsupported.push(child);
        continue;
      }
      if (collisions.has(child.name)) {
        omittedAmbiguousEntries++;
        continue;
      }
      children.push({ root, entry: path.join(entry, child.name), diskPath: relative, directory });
      if (children.length > limit) break;
    }
    return { children, omittedAmbiguousEntries, unsupported };
  }
}
