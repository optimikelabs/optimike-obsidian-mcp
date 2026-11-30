import { constants, type BigIntStats } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { config } from "../config/index.js";
import { BaseErrorCode, McpError } from "../types-global/errors.js";
import { createVaultExclusionMatcher, isVaultPathExcluded } from "./vaultExclusions.js";
import {
  findSiblingPathCollisions,
  normalizeVaultPathIdentity,
  resolveUniqueVaultDiskPath,
} from "./vaultPathIdentity.js";

type FileSnapshot = { content: string; ctime: number; mtime: number; size: number };

function sameVersion(first: BigIntStats, second: BigIntStats): boolean {
  return first.dev === second.dev && first.ino === second.ino &&
    first.ctimeNs === second.ctimeNs && first.mtimeNs === second.mtimeNs &&
    first.size === second.size;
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

function changed(): McpError {
  return new McpError(BaseErrorCode.CONFLICT, "The vault entry changed during a filesystem read.");
}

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

async function checkedStat(root: string, entry: string): Promise<BigIntStats> {
  const [canonical, stat] = await Promise.all([realpath(entry), lstat(entry, { bigint: true })]);
  const relative = path.relative(root, canonical);
  if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative) ||
      path.relative(entry, canonical) !== "" || stat.isSymbolicLink()) {
    throw new McpError(BaseErrorCode.FORBIDDEN, "The vault entry could not be confined to its filesystem path.");
  }
  return stat;
}

class HeadlessVaultReader {
  private canonicalRoot: Promise<string> | undefined;
  private readonly exclusions = createVaultExclusionMatcher(config.obsidianVaultExcludePatterns);

  constructor(private readonly vault: string) {}

  private visible(relative: string, directory: boolean): boolean {
    if (!relative) return directory;
    if (relative.split("/").some(part => part.startsWith("."))) return false;
    const suffix = directory ? "/" : "";
    return !isVaultPathExcluded(relative + suffix, this.exclusions) &&
      !isVaultPathExcluded(normalizeVaultPathIdentity(relative) + suffix, this.exclusions);
  }

  private async target(requested: string, directory: boolean) {
    const relative = relativeVaultPath(requested);
    if (!this.visible(relative, directory) || (!directory && !/\.md$/iu.test(relative))) throw missing();
    const root = await (this.canonicalRoot ??= realpath(this.vault));
    const entry = relative ? await resolveUniqueVaultDiskPath(root, relative) : root;
    const diskPath = path.relative(root, entry).split(path.sep).join("/");
    if (!this.visible(diskPath, directory)) throw missing();
    return { root, entry, diskPath };
  }

  readNote(requested: string): Promise<FileSnapshot> {
    return observe(async () => {
      const { root, entry } = await this.target(requested, false);
      const initial = await checkedStat(root, entry);
      if (!initial.isFile()) throw missing();
      const handle = await open(entry, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
      try {
        const opened = await handle.stat({ bigint: true });
        if (!sameVersion(initial, opened)) throw changed();
        const bytes = await handle.readFile();
        const [after, current] = await Promise.all([
          handle.stat({ bigint: true }), checkedStat(root, entry),
        ]);
        if (!sameVersion(opened, after) || !sameVersion(after, current)) throw changed();
        const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
        return {
          content,
          ctime: Math.round(Number(after.ctimeNs) / 1e6),
          mtime: Math.round(Number(after.mtimeNs) / 1e6),
          size: Number(after.size),
        };
      } finally {
        await handle.close();
      }
    });
  }

  listDirectory(requested: string): Promise<string[]> {
    return observe(async () => {
      const { root, entry, diskPath } = await this.target(requested, true);
      const before = await checkedStat(root, entry);
      if (!before.isDirectory()) throw missing();
      const children = await readdir(entry, { withFileTypes: true });
      if (!sameVersion(before, await checkedStat(root, entry))) throw changed();
      const collisions = findSiblingPathCollisions(children.map(child => child.name));
      return children.flatMap(child => {
        if (collisions.has(child.name) || invalidSegment(child.name)) return [];
        const directory = child.isDirectory();
        if (!directory && !(child.isFile() && /\.md$/iu.test(child.name))) return [];
        const relative = diskPath ? `${diskPath}/${child.name}` : child.name;
        if (!this.visible(relative, directory)) return [];
        return [normalizeVaultPathIdentity(child.name) + (directory ? "/" : "")];
      });
    });
  }
}

export function configuredHeadlessVaultReader(): HeadlessVaultReader | undefined {
  const vault = config.obsidianVaultPath;
  if (config.obsidianRuntimeMode !== "headless-readonly" || !config.obsidianHeadlessDirectReads || !vault) {
    return undefined;
  }
  return new HeadlessVaultReader(vault);
}
