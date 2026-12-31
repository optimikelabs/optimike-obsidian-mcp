import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import { BaseErrorCode, McpError } from "../types-global/errors.js";

export const PATH_NORMALIZATION_COLLISION = "path_normalization_collision";

/** Desktop path identity preserves case and folds only NBSP and narrow NBSP. */
export function normalizeVaultPathIdentity(value: string): string {
  return value.replace(/[\u00a0\u202f]/gu, " ").normalize("NFC");
}

/**
 * One path segment as the owner's name rules compare it: without letter case,
 * Unicode form, invisible characters, nor the endings Windows ignores (a
 * stream name, trailing dots and spaces). Broader than any disk's own rule on
 * purpose: it only ever serves to refuse.
 */
export function foldVaultPathSegment(segment: string): string {
  return normalizeVaultPathIdentity(segment.replace(/[\u00ad\u200b-\u200f\u2060\ufeff]/gu, ""))
    .replace(/:.*$/u, "").replace(/[. ]+$/u, "")
    .toUpperCase().toLowerCase().normalize("NFC");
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

/** Resolve a directory using the vault identity and the containing filesystem's
 * own case rules. Folding strings alone would conflate distinct directories on
 * a case-sensitive volume. Only directories with a provable inode can alias. */
export async function vaultDirectoryName(parent: string, names: string[], segment: string) {
  const match = uniqueVaultDiskName(names, segment);
  if (match !== undefined) return match;
  const folded = foldedVaultPathIdentity(segment);
  const candidates = names.filter(name => foldedVaultPathIdentity(name) === folded);
  if (!candidates.length) return undefined;
  let requested;
  try { requested = await lstat(path.join(parent, segment), { bigint: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (!requested.isDirectory() || !requested.ino) return undefined;
  for (const candidate of candidates) {
    const entry = await lstat(path.join(parent, candidate), { bigint: true });
    if (entry.isDirectory() && requested.dev === entry.dev && requested.ino === entry.ino) {
      return uniqueVaultDiskName(names, candidate);
    }
  }
  return undefined;
}

export interface ResolveVaultDiskPathOptions {
  /** Called with the entry count of each directory read. */
  onRead?: (entries: number) => void;
  /** A segment that has a sibling differing only by letter case is a collision too. */
  foldCase?: boolean;
  /** Resolve a directory segment through `vaultDirectoryName` (same dev+ino). */
  directoryAliases?: boolean;
}

/** Look up the spelling of an existing path. Callers must still prove containment. */
export async function resolveUniqueVaultDiskPath(
  root: string, relative: string, { onRead, foldCase = false, directoryAliases = false }: ResolveVaultDiskPathOptions = {},
): Promise<string> {
  const parts = relative.split("/");
  if (parts.some(part => !part || part === "." || part === ".." || /[:\\\x00-\x1f]/u.test(part))) {
    throw new McpError(BaseErrorCode.VALIDATION_ERROR, "Expected a decoded vault-relative path.");
  }

  let current = path.resolve(root);
  for (const part of parts) {
    const entries = await readdir(current);
    onRead?.(entries.length);
    const name = directoryAliases ? await vaultDirectoryName(current, entries, part) : uniqueVaultDiskName(entries, part);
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
