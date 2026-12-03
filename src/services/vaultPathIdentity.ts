import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import { BaseErrorCode, McpError } from "../types-global/errors.js";

export const PATH_NORMALIZATION_COLLISION = "path_normalization_collision";

/** Desktop path identity preserves case and folds only NBSP and narrow NBSP. */
export function normalizeVaultPathIdentity(value: string): string {
  return value.replace(/[\u00a0\u202f]/gu, " ").normalize("NFC");
}

function groupDiskNames(names: Iterable<string>): Map<string, Set<string>> {
  const identities = new Map<string, Set<string>>();
  for (const name of names) {
    const identity = normalizeVaultPathIdentity(name);
    let matches = identities.get(identity);
    if (!matches) {
      matches = new Set();
      identities.set(identity, matches);
    }
    matches.add(name);
  }
  return identities;
}

/** Find all physical spellings that collide in one directory. */
export function findSiblingPathCollisions(names: Iterable<string>): Set<string> {
  const collisions = new Set<string>();
  for (const matches of groupDiskNames(names).values()) {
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
  const folded = normalizeVaultPathIdentity(segment).toLowerCase();
  const candidates = names.filter(name => normalizeVaultPathIdentity(name).toLowerCase() === folded);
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

/** Look up the spelling of an existing path. Callers must still prove containment. */
export async function resolveUniqueVaultDiskPath(
  root: string, relative: string, directoryAliases = false, directoryVisible?: (relative: string) => boolean,
): Promise<string> {
  const parts = relative.split("/");
  if (parts.some(part => !part || part === "." || part === ".." || /[:\\\x00-\x1f]/u.test(part))) {
    throw new McpError(BaseErrorCode.VALIDATION_ERROR, "Expected a decoded vault-relative path.");
  }

  let current = path.resolve(root);
  for (const part of parts) {
    const entries = await readdir(current);
    const name = directoryAliases ? await vaultDirectoryName(current, entries, part) : uniqueVaultDiskName(entries, part);
    if (name === undefined) {
      throw new McpError(BaseErrorCode.NOT_FOUND, "Vault path could not be found.");
    }
    current = path.join(current, name);
    if (directoryVisible && !directoryVisible(path.relative(root, current).split(path.sep).join("/"))) {
      throw new McpError(BaseErrorCode.NOT_FOUND, "Vault path could not be found.");
    }
    if ((await lstat(current)).isSymbolicLink()) {
      throw new McpError(BaseErrorCode.FORBIDDEN, "Vault path identity cannot be verified through a symbolic link.");
    }
  }
  return current;
}
