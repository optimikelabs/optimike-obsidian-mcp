import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import { BaseErrorCode, McpError } from "../types-global/errors.js";

export const PATH_NORMALIZATION_COLLISION = "path_normalization_collision";

/** Desktop path identity preserves case and folds only NBSP and narrow NBSP. */
export function normalizeVaultPathIdentity(value: string): string {
  return value.replace(/[\u00a0\u202f]/gu, " ").normalize("NFC");
}

/**
 * The path identity, lower-cased. Desktop may index two names that share it
 * differently from the disk, as on NTFS with U+1E9E and U+00DF.
 */
function foldedVaultPathIdentity(value: string): string {
  return normalizeVaultPathIdentity(value).toLowerCase();
}

function groupDiskNames(names: Iterable<string>, key: (name: string) => string): Map<string, Set<string>> {
  const identities = new Map<string, Set<string>>();
  for (const name of names) {
    const identity = key(name);
    let matches = identities.get(identity);
    if (!matches) {
      matches = new Set();
      identities.set(identity, matches);
    }
    matches.add(name);
  }
  return identities;
}

/**
 * Find all physical spellings that collide in one directory. With `foldCase`,
 * names that differ only by letter case collide too.
 */
export function findSiblingPathCollisions(names: Iterable<string>, foldCase = false): Set<string> {
  const collisions = new Set<string>();
  const key = foldCase ? foldedVaultPathIdentity : normalizeVaultPathIdentity;
  for (const matches of groupDiskNames(names, key).values()) {
    if (matches.size < 2) continue;
    for (const match of matches) collisions.add(match);
  }
  return collisions;
}

export function uniqueVaultDiskName(names: Iterable<string>, requested: string): string | undefined {
  const identity = normalizeVaultPathIdentity(requested);
  let match: string | undefined;
  for (const name of names) {
    if (normalizeVaultPathIdentity(name) !== identity || name === match) continue;
    if (match !== undefined) {
      throw new McpError(BaseErrorCode.CONFLICT, "Multiple disk entries share this vault path identity.", {
        reasonCode: PATH_NORMALIZATION_COLLISION,
      });
    }
    match = name;
  }
  return match;
}

/**
 * Look up the spelling of an existing path. Callers must still prove containment.
 * With `foldCase`, a segment that has a sibling differing only by letter case
 * is a collision too.
 */
export async function resolveUniqueVaultDiskPath(
  root: string, relative: string, onRead?: (entries: number) => void, foldCase = false,
): Promise<string> {
  const parts = relative.split("/");
  if (parts.some(part => !part || part === "." || part === ".." || /[:\\\x00-\x1f]/u.test(part))) {
    throw new McpError(BaseErrorCode.VALIDATION_ERROR, "Expected a decoded vault-relative path.");
  }

  let current = path.resolve(root);
  for (const part of parts) {
    const entries = await readdir(current);
    onRead?.(entries.length);
    const name = uniqueVaultDiskName(entries, part);
    if (name === undefined) {
      throw new McpError(BaseErrorCode.NOT_FOUND, "Vault path could not be found.");
    }
    if (foldCase && findSiblingPathCollisions(entries, true).has(name)) {
      throw new McpError(BaseErrorCode.CONFLICT, "Multiple disk entries differ only by letter case.", {
        reasonCode: PATH_NORMALIZATION_COLLISION,
      });
    }
    current = path.join(current, name);
    if ((await lstat(current)).isSymbolicLink()) {
      throw new McpError(BaseErrorCode.FORBIDDEN, "Vault path identity cannot be verified through a symbolic link.");
    }
  }
  return current;
}
