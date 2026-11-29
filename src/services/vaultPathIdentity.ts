import { lstat, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { BaseErrorCode, McpError } from "../types-global/errors.js";
import { assertNewNotePath } from "./noteNameMcp.js";

export const PATH_NORMALIZATION_COLLISION = "path_normalization_collision";
export const FILESYSTEM_COLLIDING_PATHS_KEY = "filesystem_colliding_paths";

export function refuseVaultPathCollision(): never {
  throw new McpError(BaseErrorCode.CONFLICT, "Multiple disk entries share this normalized vault path.",
    { reasonCode: PATH_NORMALIZATION_COLLISION });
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

/** Identity for decoded paths. Case stays distinct and no-break spaces display as ordinary spaces. */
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
export function uniqueVaultDiskName(names: Iterable<string>, requested: string): string | undefined {
  const identity = normalizeVaultPathIdentity(requested);
  let match: string | undefined;
  for (const name of names) {
    if (normalizeVaultPathIdentity(name) !== identity) continue;
    if (match !== undefined && match !== name) refuseVaultPathCollision();
    match = name;
  }
  return match;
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

/**
 * Guard a write against current disk siblings, including directories absent
 * from a Markdown index. The caller still owns its containment and CAS checks.
 */
export async function resolveUniqueVaultDiskPath(root: string, relative: string): Promise<string> {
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
    const entries = await readdir(current, { withFileTypes: true });
    const names = entries.map(entry => entry.name);
    let match = uniqueVaultDiskName(names, name);

    if (match === undefined) {
      // A case-insensitive filesystem can still open this component. Resolve
      // its actual spelling before checking collisions or walking descendants.
      const candidate = path.join(current, name);
      try {
        if ((await lstat(candidate)).isSymbolicLink()) {
          throw new McpError(BaseErrorCode.FORBIDDEN, "Vault path identity cannot be verified through a symbolic link.");
        }
        match = uniqueVaultDiskName(names, path.basename(await realpath(candidate)));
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

    const entry = entries.find(candidate => candidate.name === match)!;
    if (entry.isSymbolicLink()) {
      throw new McpError(BaseErrorCode.FORBIDDEN, "Vault path identity cannot be verified through a symbolic link.");
    }
    current = path.join(current, entry.name);
  }
  return current;
}
