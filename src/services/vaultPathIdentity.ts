import fs from "node:fs/promises";
import type { BigIntStats, Dirent } from "node:fs";
import path from "node:path";
import { BaseErrorCode, McpError } from "../types-global/errors.js";
import { assertNewNotePath } from "./noteNameMcp.js";

export const PATH_NORMALIZATION_COLLISION = "path_normalization_collision";
export const FILESYSTEM_COLLIDING_PATHS_KEY = "filesystem_colliding_paths";

export function refuseVaultPathCollision(collision?: VaultPathCollision): never {
  throw new McpError(BaseErrorCode.CONFLICT, "Multiple disk entries share this normalized vault path.",
    { reasonCode: PATH_NORMALIZATION_COLLISION, ...(collision && { normalizationCollision: collision }) });
}

export function isVaultPathCollision(error: unknown): boolean {
  return error instanceof McpError && error.details?.reasonCode === PATH_NORMALIZATION_COLLISION;
}

export function parseFilesystemCollidingPaths(value: unknown): string[] | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const paths: unknown = JSON.parse(value);
    if (Array.isArray(paths) && paths.every(item => typeof item === "string")) return paths;
  } catch {
    // The caller must rebuild the inventory or refuse to read it.
  }
  return undefined;
}

/** Desktop 1.15.1 projects U+00A0 and U+202F to spaces, preserving case, U+2007 and U+3000. */
export function normalizeVaultPathIdentity(value: string): string {
  return value.replace(/[\u00a0\u202f]/gu, " ").normalize("NFC");
}

export type VaultPathCollision = {
  code: typeof PATH_NORMALIZATION_COLLISION;
  path: string;
  diskPaths: string[];
};

function prefixes(value: string): string[] {
  const parts = value.split("/");
  return parts.flatMap((part, index) => part ? [parts.slice(0, index + 1).join("/")] : []);
}

/** Find the unique disk spelling in one directory. Shared by async and sync writers. */
export function uniqueVaultDiskName(names: Iterable<string>, requested: string, parent?: string): string | undefined {
  const identity = normalizeVaultPathIdentity(requested);
  const matches = [...new Set([...names].filter(name => normalizeVaultPathIdentity(name) === identity))];
  if (matches.length > 1) {
    refuseVaultPathCollision(parent === undefined ? undefined : {
      code: PATH_NORMALIZATION_COLLISION,
      path: normalizeVaultPathIdentity(parent + "/" + requested),
      diskPaths: matches.map(name => parent + "/" + name).sort(),
    });
  }
  return matches[0];
}

/** Collect the physical spellings that share a name within one directory. */
export function findSiblingPathCollisions(paths: string[]): string[] {
  const aliases = new Map<string, string[]>();
  for (const diskPath of paths) {
    const identity = normalizeVaultPathIdentity(diskPath);
    let siblings = aliases.get(identity);
    if (!siblings) aliases.set(identity, siblings = []);
    siblings.push(diskPath);
  }
  return [...aliases.values()].filter(siblings => siblings.length > 1).flat();
}

/** Project an inventory to Desktop identities while retaining physical spellings. */
export function indexVaultPathIdentities(diskPaths: Iterable<string>, otherDiskPaths: Iterable<string> = []) {
  const paths = new Map<string, string | null>();
  const spellings = new Map<string, string>();
  const collisions = new Map<string, VaultPathCollision>();
  const addSpellings = (diskPath: string) => {
    for (const diskPrefix of prefixes(diskPath)) {
      const prefix = normalizeVaultPathIdentity(diskPrefix);
      const previousPrefix = spellings.get(prefix);
      if (previousPrefix === undefined) spellings.set(prefix, diskPrefix);
      else if (previousPrefix !== diskPrefix) {
        let collision = collisions.get(prefix);
        if (!collision) {
          collision = { code: PATH_NORMALIZATION_COLLISION, path: prefix, diskPaths: [previousPrefix] };
          collisions.set(prefix, collision);
        }
        if (!collision.diskPaths.includes(diskPrefix)) collision.diskPaths.push(diskPrefix);
      }
    }
  }
  for (const diskPath of diskPaths) {
    const identity = normalizeVaultPathIdentity(diskPath);
    const previous = paths.get(identity);
    if (previous === undefined) paths.set(identity, diskPath);
    else if (previous !== diskPath) paths.set(identity, null);
    addSpellings(diskPath);
  }
  for (const diskPath of otherDiskPaths) addSpellings(diskPath);
  for (const collision of collisions.values()) collision.diskPaths.sort();
  return {
    paths,
    collisions,
    collisionFor(value: string) {
      if (collisions.size === 0) return undefined;
      for (const prefix of prefixes(normalizeVaultPathIdentity(value)).reverse()) {
        const collision = collisions.get(prefix);
        if (collision) return collision;
      }
      return undefined;
    },
  };
}

type DirectoryNames = Map<string, Dirent[]>;
function sameDirectoryVersion(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

/** Small in-process index for read lookups. Writers resolve against a fresh listing. */
export class VaultDirectoryReadCache {
  private readonly snapshots = new Map<string, { stat: BigIntStats; names: DirectoryNames }>();

  async names(directory: string, root: boolean): Promise<DirectoryNames> {
    const stat = (root ? fs.stat : fs.lstat);
    const before = await stat(directory, { bigint: true });
    if (before.isSymbolicLink()) {
      throw new McpError(BaseErrorCode.FORBIDDEN, "Vault path identity cannot be verified through a symbolic link.");
    }
    if (!before.isDirectory()) {
      throw Object.assign(new Error("Vault path component is not a directory."), { code: "ENOTDIR" });
    }
    const previous = this.snapshots.get(directory);
    this.snapshots.delete(directory);
    if (previous && sameDirectoryVersion(before, previous.stat)) {
      this.snapshots.set(directory, previous);
      return previous.names;
    }
    const entries = await fs.readdir(directory, { withFileTypes: true });
    const after = await stat(directory, { bigint: true });
    if (!sameDirectoryVersion(before, after)) throw new Error("directory_changed");
    const names: DirectoryNames = new Map();
    for (const entry of entries) {
      const identity = normalizeVaultPathIdentity(entry.name);
      const matches = names.get(identity);
      if (matches) matches.push(entry);
      else names.set(identity, [entry]);
    }
    if (entries.length <= 20_000) {
      if (this.snapshots.size >= 32) this.snapshots.delete(this.snapshots.keys().next().value!);
      this.snapshots.set(directory, { stat: after, names });
    }
    return names;
  }
}

/**
 * Guard a write against current disk siblings, including directories absent
 * from a Markdown index. The caller still owns its containment and CAS checks.
 */
export async function resolveUniqueVaultDiskPath(root: string, relative: string, readCache?: VaultDirectoryReadCache): Promise<string> {
  const parts = relative.split("/");
  if (parts.some(part => !part || part === "." || part === ".." || /[\\\u0000]/u.test(part))) {
    throw new McpError(BaseErrorCode.VALIDATION_ERROR, "Expected a decoded vault-relative path.");
  }
  // Do not open Windows alternate data streams as vault files. Preserve the
  // public name-violation details for callers attempting to create such names.
  if (process.platform === "win32" && /[:\u0001-\u001f]/u.test(relative)) {
    assertNewNotePath(relative, { extensions: null });
  }
  let current = path.resolve(root);
  for (let index = 0; index < parts.length; index++) {
    const name = parts[index];
    const names = readCache ? await readCache.names(current, index === 0) : undefined;
    const entries = names ? undefined : await fs.readdir(current, { withFileTypes: true });
    const parent = path.relative(root, current).split(path.sep).join("/");
    const relativeParent = parent ? "/" + parent : "";
    const find = (requested: string): Dirent | undefined => {
      const identity = normalizeVaultPathIdentity(requested);
      const matches = names ? names.get(identity) ?? [] : entries!.filter(entry => normalizeVaultPathIdentity(entry.name) === identity);
      const match = uniqueVaultDiskName(matches.map(entry => entry.name), requested, relativeParent);
      return matches.find(entry => entry.name === match);
    };
    let match = find(name);

    if (match === undefined) {
      // A case-insensitive filesystem can still open this component. Resolve
      // its actual spelling before checking collisions or walking descendants.
      const candidate = path.join(current, name);
      try {
        if ((await fs.lstat(candidate)).isSymbolicLink()) {
          throw new McpError(BaseErrorCode.FORBIDDEN, "Vault path identity cannot be verified through a symbolic link.");
        }
        match = find(path.basename(await fs.realpath(candidate)));
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
          return path.join(current, ...parts.slice(index));
        }
        throw error;
      }
      if (match === undefined) {
        throw new McpError(BaseErrorCode.CONFLICT, "The vault path spelling changed during lookup.");
      }
    }

    if (match.isSymbolicLink()) {
      throw new McpError(BaseErrorCode.FORBIDDEN, "Vault path identity cannot be verified through a symbolic link.");
    }
    current = path.join(current, match.name);
  }
  return current;
}
