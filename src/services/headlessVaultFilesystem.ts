import {
  constants, lstatSync, readdirSync,
  realpathSync, type BigIntStats, type Dirent,
} from "node:fs";
import { lstat, open, opendir, readdir, realpath, stat as followStat } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { BaseErrorCode, McpError } from "../types-global/errors.js";
import type { readConfiguredHeadlessSync } from "./upstreamSyncEvidence.js";
import {
  createVaultExclusionMatcher, DEFAULT_VAULT_EXCLUDE_PATTERNS, isVaultPathExcluded,
} from "./vaultExclusions.js";
import {
  findSiblingPathCollisions,
  normalizeVaultPathIdentity,
  resolveUniqueVaultDiskPath,
} from "./vaultPathIdentity.js";

export const MAX_NOTE_BYTES = 16 * 1024 * 1024;
const MAX_BASE_BYTES = 256 * 1024;
const READ_FLAGS = constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0);
type VaultFileKind = "note" | "base" | "baseFile" | "folder";
type CtimeObservation = {
  milliseconds: number;
  source: "filesystem-reported-birthtime" | "filesystem-change-time";
};
type FileSnapshot = {
  path: string;
  content: string;
  ctime: number;
  ctimeObservation: CtimeObservation;
  // Direct reads and search use Desktop's creation-time rule, including the Windows epoch.
  directCtimeObservation: CtimeObservation;
  mtime: number;
  size: number;
  observedAt?: number;
};

export function sameVersion(first: BigIntStats, second: BigIntStats): boolean {
  return first.dev === second.dev && first.ino === second.ino &&
    first.ctimeNs === second.ctimeNs && first.mtimeNs === second.mtimeNs &&
    first.birthtimeNs === second.birthtimeNs && first.size === second.size && first.nlink === second.nlink;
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

function requireSafeNote(stat: BigIntStats, kind: VaultFileKind): void {
  if (!stat.isFile()) throw missing();
  if (stat.nlink > 1n) {
    throw new McpError(BaseErrorCode.FORBIDDEN, "The note has multiple hard links.", {
      reasonCode: "headless_note_hard_link",
    });
  }
  if (stat.size > (kind === "note" ? MAX_NOTE_BYTES : MAX_BASE_BYTES)) {
    throw new McpError(BaseErrorCode.VALIDATION_ERROR, "The note exceeds the direct read size limit.", {
      reasonCode: kind === "baseFile" ? "headless_base_file_too_large" : "headless_note_too_large",
    });
  }
}

function noteBuffer(stat: BigIntStats): Buffer {
  // One extra byte detects growth without loading an unbounded file.
  return Buffer.allocUnsafe(Number(stat.size) + 1);
}

export function observeFileCtimes(
  { birthtimeNs, ctimeNs }: Pick<BigIntStats, "birthtimeNs" | "ctimeNs">,
  platform = process.platform,
): Pick<FileSnapshot, "ctimeObservation" | "directCtimeObservation"> {
  const observe = (useBirthtime: boolean): CtimeObservation => {
    const ns = useBirthtime ? birthtimeNs : ctimeNs;
    // Match Stats' millisecond conversion without casting epoch nanoseconds to a float.
    const ms = Number(ns / 1_000_000_000n) * 1_000 + Number(ns % 1_000_000_000n) / 1_000_000;
    return {
      milliseconds: Math.round(ms),
      source: useBirthtime ? "filesystem-reported-birthtime" : "filesystem-change-time",
    };
  };
  // Timestamp provenance treats zero as a missing birthtime on every platform.
  const reported = birthtimeNs > 0n;
  // Direct reads and search accept the reported Windows epoch as Desktop does.
  // On Linux, a negative birthtime can be valid.
  const directReported = reported || platform === "win32" || (platform === "linux" && birthtimeNs !== 0n);
  return {
    ctimeObservation: observe(reported),
    directCtimeObservation: observe(directReported),
  };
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
  return {
    path: "/" + diskPath,
    content,
    ctime: Math.round(Number(after.ctimeNs) / 1e6),
    ...observeFileCtimes(after),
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

/**
 * Entries a direct listing may read, in one request, to find out whether
 * Desktop lists a folder below the requested depth. Every directory read
 * counts, the reads that resolve a folder from the vault root included. A
 * folder is read whole before it counts, so the last read can pass the budget.
 */
export const DIRECT_LISTING_PROBE_BUDGET = 65_536;

function absentEntry(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * What Desktop's file index holds at an exact lookup path. "beyond-file": a
 * file followed by more segments, which Local REST can read as a target.
 * "unknown": names that only differ before normalization, or an unreadable entry.
 */
export type DesktopIndexEntry = "file" | "directory" | "beyond-file" | "absent" | "unknown";

export class HeadlessVaultReader {
  private canonicalRoot: Promise<string> | undefined;
  private readonly exclusions: ReturnType<typeof createVaultExclusionMatcher>;
  // Local REST lists the names the built-in exclusions match. A listing only
  // withholds the patterns the user added, which can express a privacy need.
  private readonly listingExclusions: ReturnType<typeof createVaultExclusionMatcher>;

  constructor(
    private readonly vault: string,
    excludePatterns: string[],
    private readonly observationTime?: () => number | undefined,
  ) {
    this.exclusions = createVaultExclusionMatcher(excludePatterns);
    const defaults = DEFAULT_VAULT_EXCLUDE_PATTERNS.every((pattern, index) => excludePatterns[index] === pattern);
    this.listingExclusions = createVaultExclusionMatcher(
      defaults ? excludePatterns.slice(DEFAULT_VAULT_EXCLUDE_PATTERNS.length) : excludePatterns);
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

  private visible(relative: string, directory: boolean, exclusions = this.exclusions): boolean {
    if (!relative) return directory;
    if (relative.split("/").some(part => part.startsWith("."))) return false;
    const suffix = directory ? "/" : "";
    return !isVaultPathExcluded(relative + suffix, exclusions) &&
      !isVaultPathExcluded(normalizeVaultPathIdentity(relative) + suffix, exclusions);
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
  private async target(
    requested: string, directory: boolean, kind: VaultFileKind = "note",
    onRead?: (entries: number) => void,
  ) {
    const relative = relativeVaultPath(requested);
    // Lower-case comparison, not a Unicode case-insensitive pattern: that one
    // also folds the long s (U+017F) onto "s" and would accept other extensions.
    const allowed = kind === "base" ? relative.endsWith(".base")
      : kind === "baseFile" ? relative.toLowerCase().endsWith(".base")
      : relative.toLowerCase().endsWith(".md");
    const exclusions = kind === "folder" ? this.listingExclusions : this.exclusions;
    if (!this.visible(relative, directory, exclusions) || (!directory && !allowed)) throw missing();
    const root = await this.root();
    let entry = root;
    if (relative) {
      try {
        entry = await observe(() => resolveUniqueVaultDiskPath(root, relative, { onRead, foldCase: kind === "folder" }));
        if (!directory && !(await checkedStat(root, entry)).isFile()) throw missing();
      } catch (error) {
        if (directory || kind === "base" || !(error instanceof McpError) || error.code !== BaseErrorCode.NOT_FOUND) throw error;
        entry = await this.caseInsensitiveNote(root, relative);
      }
    }
    const diskPath = path.relative(root, entry).split(path.sep).join("/");
    if (!this.visible(diskPath, directory, exclusions)) throw missing();
    return { root, entry, diskPath };
  }

  readNote(requested: string): Promise<FileSnapshot> {
    return retryChangedEntry(() => this.readSnapshot(requested));
  }

  /**
   * Pure path-policy check for a candidate vault-relative Markdown note path:
   * exact relative syntax, `.md` extension, no dot-prefixed segments, and not
   * matched by MCP exclusions. Does not touch the filesystem.
   */
  isPolicyAllowedNotePath(requested: string): boolean {
    try {
      const relative = relativeVaultPath(requested);
      if (!relative || !relative.toLowerCase().endsWith(".md")) return false;
      if (normalizeVaultPathIdentity(relative) !== normalizeVaultPathIdentity(requested)) return false;
      return this.visible(relative, false);
    } catch {
      return false;
    }
  }

  /**
   * Observes a policy-allowed note path for freshness and direct-read identity.
   * Policy-refused paths (hidden, excluded, non-Markdown, links, collisions,
   * invalid syntax) return `{ state: "excluded" }`.
   */
  async observeNoteForFreshness(
    requested: string,
  ): Promise<
    | { state: "excluded" }
    | { state: "missing" }
    | { state: "unavailable" }
    | { state: "observed"; observation: VaultFileObservation }
  > {
    if (!this.isPolicyAllowedNotePath(requested)) return { state: "excluded" };
    try {
      const relative = relativeVaultPath(requested);
      const root = await this.root();
      const entry = await observe(() => resolveUniqueVaultDiskPath(root, relative));
      const diskPath = path.relative(root, entry).split(path.sep).join("/");
      if (
        normalizeVaultPathIdentity(diskPath) !== normalizeVaultPathIdentity(requested) ||
        !this.visible(diskPath, false)
      ) {
        return { state: "excluded" };
      }
      const version = await checkedStat(root, entry);
      if (!version.isFile() || version.nlink !== 1n) return { state: "excluded" };
      return { state: "observed", observation: { root, entry, diskPath, version } };
    } catch (error) {
      if (error instanceof McpError && error.code === BaseErrorCode.NOT_FOUND) {
        return { state: "missing" };
      }
      if (
        error instanceof McpError &&
        (error.code === BaseErrorCode.FORBIDDEN ||
          error.code === BaseErrorCode.VALIDATION_ERROR ||
          error.code === BaseErrorCode.CONFLICT)
      ) {
        return { state: "excluded" };
      }
      return { state: "unavailable" };
    }
  }

  /**
   * Resolves and verifies `requested` as an existing Markdown note that
   * `readNote` would serve, returning its verified disk observation.
   */
  async observeReadableNotePath(requested: string): Promise<VaultFileObservation | undefined> {
    const observed = await this.observeNoteForFreshness(requested);
    return observed.state === "observed" ? observed.observation : undefined;
  }

  /**
   * Whether `requested` is the exact vault path of an existing Markdown note
   * that `readNote` would serve: visible, not excluded, inside the vault,
   * reached without a symbolic link or junction, and a file with one link.
   * Another spelling that only resolves to the note (letter case, slashes)
   * is refused. The size limit is not a path rule and is not checked.
   */
  async isReadableNotePath(requested: string): Promise<boolean> {
    return (await this.observeReadableNotePath(requested)) !== undefined;
  }

  readBase(requested: string): Promise<FileSnapshot> {
    return retryChangedEntry(() => this.readSnapshot(requested, "base"));
  }

  /** A Bases file read as a note: same text and lookup rules as Desktop's note read. */
  readBaseFile(requested: string): Promise<FileSnapshot> {
    return retryChangedEntry(() => this.readSnapshot(requested, "baseFile"));
  }

  private async readSnapshot(requested: string, kind: VaultFileKind = "note"): Promise<FileSnapshot> {
    const { root, entry, diskPath } = await this.target(requested, false, kind);
    const version = await checkedStat(root, entry);
    return this.readObservation({ root, entry, diskPath, version }, true, kind);
  }

  // The bulk caller checks path membership for the whole inventory again after
  // matching. Before reading bytes, still prove the path and opened file.
  readObservedNote(observation: VaultFileObservation): Promise<FileSnapshot> {
    return this.readObservation(observation, false);
  }

  private async readObservation(
    { root, entry, diskPath, version }: VaultFileObservation,
    pathAlreadyChecked: boolean,
    kind: VaultFileKind = "note",
  ): Promise<FileSnapshot> {
    requireSafeNote(version, kind);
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

  /**
   * The entries of a folder, by the names Desktop's file index keys.
   * `unsupportedEntries` counts the entries Desktop can list that this reader
   * cannot show exactly: symbolic links, names the reader refuses, paths the
   * user excluded and name collisions. `onRead` receives the number of entries of each
   * directory read, those that resolve the path from the vault root included.
   */
  listDirectory(requested: string, onRead?: (entries: number) => void): Promise<{
    entries: string[];
    unsupportedEntries: number;
  }> {
    return retryChangedEntry(async () => {
      const { root, entry, diskPath } = await this.target(requested, true, "folder", onRead);
      const before = await checkedStat(root, entry);
      if (!before.isDirectory()) throw missing();
      const children = await readdir(entry, { withFileTypes: true });
      onRead?.(children.length);
      // Directory metadata alone cannot confirm that the membership is stable.
      const confirmation = await readdir(entry, { withFileTypes: true });
      onRead?.(confirmation.length);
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
      return {
        entries: listing.children.map(child =>
          normalizeVaultPathIdentity(path.basename(child.entry)) + (child.directory ? "/" : "")),
        unsupportedEntries: listing.unsupportedEntries + listing.omittedAmbiguousEntries,
      };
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
    // but the reader refuses, symbolic links, and excluded paths.
    let unsupportedEntries = 0;
    let omittedAmbiguousEntries = 0;
    // A listing also refuses case variants and every control character
    // (U+007F to U+009F included): Desktop may index them differently.
    const listing = files === "all";
    const collisions = findSiblingPathCollisions(entries.map(child => child.name), listing);
    for (const child of entries) {
      if (child.name.startsWith(".")) continue;
      const directory = child.isDirectory();
      const relative = diskPath ? diskPath + "/" + child.name : child.name;
      if (invalidSegment(child.name) || (listing && /\p{Cc}/u.test(child.name)) || child.isSymbolicLink()) {
        unsupportedEntries++;
        continue;
      }
      if (!directory && !(child.isFile() && (files === "all" || /\.md$/iu.test(child.name)))) continue;
      if (!this.visible(relative, directory, files === "all" ? this.listingExclusions : this.exclusions)) {
        unsupportedEntries++;
        continue;
      }
      if (collisions.has(child.name)) {
        omittedAmbiguousEntries++;
        continue;
      }
      children.push({ root, entry: path.join(entry, child.name), diskPath: relative, directory });
      if (children.length > limit) break;
    }
    return { children, omittedAmbiguousEntries, unsupportedEntries };
  }
}
