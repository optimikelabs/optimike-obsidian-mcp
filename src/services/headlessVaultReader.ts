import {
  closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync,
  realpathSync, type BigIntStats, type Dirent,
} from "node:fs";
import { lstat, open, opendir, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { config } from "../config/index.js";
import { BaseErrorCode, McpError } from "../types-global/errors.js";
import type { readConfiguredHeadlessSync } from "./upstreamSyncEvidence.js";
import { createVaultExclusionMatcher, isVaultPathExcluded } from "./vaultExclusions.js";
import {
  findSiblingPathCollisions,
  normalizeVaultPathIdentity,
  resolveUniqueVaultDiskPath,
} from "./vaultPathIdentity.js";

export const MAX_NOTE_BYTES = 16 * 1024 * 1024;
const READ_FLAGS = constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0);
type FileSnapshot = {
  path: string;
  content: string;
  ctime: number;
  ctimeObservation: {
    milliseconds: number;
    source: "filesystem-reported-birthtime" | "filesystem-change-time";
  };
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

export function directVaultFreshness(sync: Awaited<ReturnType<typeof readConfiguredHeadlessSync>>) {
  return {
    source: "filesystem-direct" as const,
    freshness: "local-disk" as const,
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

function requireSafeNote(stat: BigIntStats): void {
  if (!stat.isFile()) throw missing();
  if (stat.nlink > 1n) {
    throw new McpError(BaseErrorCode.FORBIDDEN, "The note has multiple hard links.", {
      reasonCode: "headless_note_hard_link",
    });
  }
  if (stat.size > MAX_NOTE_BYTES) {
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
    if (data.includes(0)) throw new TypeError("NUL in Markdown");
    content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
  } catch {
    throw new McpError(BaseErrorCode.VALIDATION_ERROR, "Direct note reads require UTF-8 Markdown.", {
      reasonCode: "headless_note_unsupported_encoding",
    });
  }
  const hasBirthtime = after.birthtimeNs > 0n;
  const observedCtimeNs = hasBirthtime ? after.birthtimeNs : after.ctimeNs;
  // Match Stats' millisecond conversion without casting epoch nanoseconds to a float.
  const observedCtimeMs = Number(observedCtimeNs / 1_000_000_000n) * 1_000 +
    Number(observedCtimeNs % 1_000_000_000n) / 1_000_000;
  return {
    path: "/" + diskPath,
    content,
    ctime: Math.round(Number(after.ctimeNs) / 1e6),
    ctimeObservation: {
      milliseconds: Math.round(observedCtimeMs),
      source: hasBirthtime ? "filesystem-reported-birthtime" : "filesystem-change-time",
    },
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
export type VaultFileObservation = VaultEntry & { version: BigIntStats };

export class HeadlessVaultReader {
  private canonicalRoot: Promise<string> | undefined;
  private readonly exclusions = createVaultExclusionMatcher(config.obsidianVaultExcludePatterns);

  constructor(private readonly vault: string) {}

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

  private async target(requested: string, directory: boolean) {
    const relative = relativeVaultPath(requested);
    if (!this.visible(relative, directory) || (!directory && !/\.md$/iu.test(relative))) throw missing();
    const root = await (this.canonicalRoot ??= realpath(this.vault).then(root => {
      // Resolve an alias again on the next read, since it can be retargeted.
      if (path.relative(this.vault, root) !== "") this.canonicalRoot = undefined;
      return root;
    }, error => {
      this.canonicalRoot = undefined;
      throw error;
    }));
    let entry = root;
    if (relative) {
      try {
        entry = await observe(() => resolveUniqueVaultDiskPath(root, relative));
        if (!directory && !(await checkedStat(root, entry)).isFile()) throw missing();
      } catch (error) {
        if (directory || !(error instanceof McpError) || error.code !== BaseErrorCode.NOT_FOUND) throw error;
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

  private async readSnapshot(requested: string): Promise<FileSnapshot> {
    const { root, entry, diskPath } = await this.target(requested, false);
    const initial = await checkedStat(root, entry);
    requireSafeNote(initial);
    const handle = await open(entry, READ_FLAGS);
    try {
      const opened = await handle.stat({ bigint: true });
      if (!sameVersion(initial, opened)) throw changed();
      const bytes = noteBuffer(opened);
      let length = 0;
      while (length < bytes.length) {
        const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      const [after, current] = await Promise.all([
        handle.stat({ bigint: true }), checkedStat(root, entry),
      ]);
      if (!sameVersion(after, current)) throw changed();
      return noteSnapshot(diskPath, opened, after, bytes, length);
    } finally {
      await handle.close();
    }
  }

  // Runs only in the bulk search worker. File I/O here stays off the shared
  // libuv pool. Its caller verifies the whole inventory again after matching.
  readObservedNote({ root, entry, diskPath, version }: VaultFileObservation): FileSnapshot {
    requireSafeNote(version);
    const descriptor = openSync(entry, READ_FLAGS);
    try {
      const opened = fstatSync(descriptor, { bigint: true });
      if (!sameVersion(version, opened)) throw changed();
      requireCanonicalPath(root, entry, realpathSync.native(entry));
      const bytes = noteBuffer(opened);
      let length = 0;
      while (length < bytes.length) {
        const bytesRead = readSync(descriptor, bytes, length, bytes.length - length, length);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      return noteSnapshot(diskPath, opened, fstatSync(descriptor, { bigint: true }), bytes, length);
    } finally {
      closeSync(descriptor);
    }
  }

  listDirectory(requested: string): Promise<{ entries: string[]; omittedAmbiguousEntries: number }> {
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
      const listing = this.visibleChildren({ root, entry, diskPath }, children);
      return {
        entries: listing.children.map(child =>
          normalizeVaultPathIdentity(path.basename(child.entry)) + (child.directory ? "/" : "")),
        omittedAmbiguousEntries: listing.omittedAmbiguousEntries,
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
    return { ...this.visibleChildren(directory, entries, limit), version: after };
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
    limit = Infinity,
  ) {
    const children: Array<VaultEntry & { directory: boolean }> = [];
    let omittedAmbiguousEntries = 0;
    const collisions = findSiblingPathCollisions(entries.map(child => child.name));
    for (const child of entries) {
      if (invalidSegment(child.name)) continue;
      const directory = child.isDirectory();
      if (!directory && !(child.isFile() && /\.md$/iu.test(child.name))) continue;
      const relative = diskPath ? diskPath + "/" + child.name : child.name;
      if (!this.visible(relative, directory)) continue;
      if (collisions.has(child.name)) {
        omittedAmbiguousEntries++;
        continue;
      }
      children.push({ root, entry: path.join(entry, child.name), diskPath: relative, directory });
      if (children.length > limit) break;
    }
    return { children, omittedAmbiguousEntries };
  }
}

export function configuredHeadlessVaultReader(): HeadlessVaultReader | undefined {
  const vault = config.obsidianVaultPath;
  if (config.obsidianRuntimeMode !== "headless-readonly" || !config.obsidianHeadlessDirectReads || !vault) {
    return undefined;
  }
  return config.obsidianHeadlessReadProvenance ? provenanceVaultReader(vault) : new HeadlessVaultReader(vault);
}

let provenanceReader: { vault: string; reader: HeadlessVaultReader } | undefined;

export function provenanceVaultReader(vault: string): HeadlessVaultReader {
  if (provenanceReader?.vault !== vault) {
    provenanceReader = { vault, reader: new HeadlessVaultReader(vault) };
  }
  return provenanceReader.reader;
}
