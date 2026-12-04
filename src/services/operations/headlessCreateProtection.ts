import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { BaseErrorCode, McpError } from "../../types-global/errors.js";

/**
 * How a creation without Obsidian keeps a note inside its allowed directory.
 * `unprotected-lab` accepts the residual window in which another process moves
 * the note or a directory: it is detected and reported, never prevented.
 * `linux-mount` requires each allowed directory to be a mount point at the
 * first level of the vault. `windows-handle` is the extension point for a held
 * directory handle and is refused by this version.
 */
export const CREATE_PROTECTIONS = ["unprotected-lab", "linux-mount", "windows-handle"] as const;
export type CreateProtection = typeof CREATE_PROTECTIONS[number];

export const PROTECTION_UNSET = "headless_create_protection_unset";
export const PROTECTION_UNAVAILABLE = "headless_create_protection_unavailable";
export const PROTECTION_MISSING = "headless_create_protection_missing";
export const STAGING_OTHER_VOLUME = "headless_create_staging_other_volume";
export const SOURCE_MOUNTED_TWICE = "headless_create_source_mounted_twice";

function refusal(reasonCode: string, message: string, code = BaseErrorCode.CONFIGURATION_ERROR) {
  return new McpError(code, message, { reasonCode, mutationMayHaveApplied: false, retryable: false });
}

type Mount = { id: number; parentId: number; device: string; root: string; point: string };

/** /proc/self/mountinfo escapes space, tab, newline and backslash in octal. */
const unescape = (value: string) => value.replace(/\\([0-7]{3})/gu, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));

/** The mounts this process sees, in kernel order, each with the mount it was
 * made on: a mount made on a mount point is a child of the mount it covers. */
export function readMounts(text = readFileSync("/proc/self/mountinfo", "utf8")): Mount[] {
  return text.split("\n").filter(Boolean).map(line => {
    const fields = line.split(" ");
    return { id: Number(fields[0]), parentId: Number(fields[1]), device: fields[2]!, root: unescape(fields[3]!), point: unescape(fields[4]!) };
  });
}

const inside = (child: string, parent: string) =>
  child === parent || parent === "/" || child.startsWith(parent + "/");

/**
 * The mount through which this process reaches an absolute, resolved path,
 * walked down the mount tree as the kernel does: from the mounts whose parent
 * this process does not see, at each level the child whose point comes first
 * along the path, and on one point the last listed. A mount stacked on a
 * point thus hides the mount it covers and every mount below that one, even
 * though the hidden mounts stay listed with longer points.
 */
function mountOf(mounts: Mount[], resolved: string): Mount | undefined {
  const ids = new Set(mounts.map(mount => mount.id));
  const children = new Map<number | null, Mount[]>();
  for (const mount of mounts) {
    const parent = ids.has(mount.parentId) && mount.parentId !== mount.id ? mount.parentId : null;
    children.set(parent, [...children.get(parent) ?? [], mount]);
  }
  const first = (candidates: Mount[] = []) => {
    let found: Mount | undefined;
    for (const mount of candidates) {
      if (inside(resolved, mount.point) && (!found || mount.point.length <= found.point.length)) found = mount;
    }
    return found;
  };
  let current = first(children.get(null));
  // Each step goes one mount deeper; a malformed table with a cycle names no mount.
  for (let steps = 0; current; steps++) {
    if (steps > mounts.length) return undefined;
    const next = first(children.get(current.id));
    if (!next) return current;
    current = next;
  }
  return undefined;
}

const identity = (filename: string) => {
  const entry = lstatSync(filename, { bigint: true, throwIfNoEntry: false });
  return entry?.isDirectory() ? `${entry.dev}:${entry.ino}` : undefined;
};

/**
 * Whether `candidate` is `directory` or lies below it. Compared by device and
 * inode along the real path of the candidate's nearest existing ancestor, so
 * a symbolic link, junction or bind mount of `directory` counts as it.
 */
export function within(candidate: string, directory: string): boolean {
  const wanted = identity(directory);
  if (!wanted) return false;
  let current = path.resolve(candidate);
  while (!existsSync(current)) {
    const up = path.dirname(current);
    if (up === current) return false;
    current = up;
  }
  current = realpathSync.native(current);
  for (;;) {
    if (identity(current) === wanted) return true;
    const up = path.dirname(current);
    if (up === current) return false;
    current = up;
  }
}

export function assertProtectionAvailable(protection: CreateProtection | undefined,
  platform: NodeJS.Platform = process.platform): asserts protection is CreateProtection {
  if (!protection) {
    throw refusal(PROTECTION_UNSET, "Set OBSIDIAN_HEADLESS_CREATE_PROTECTION before creating notes without Obsidian.");
  }
  if (protection === "windows-handle" || (protection === "linux-mount" && platform !== "linux")) {
    throw refusal(PROTECTION_UNAVAILABLE, "This protection is not available on this platform in this version. Only linux-mount protects agent directories; Windows and macOS can run only the unprotected laboratory mode.");
  }
}

export type PublicationSite = {
  /** The allowed directory as the vault names it. */
  vaultBase: string;
  /** The same directory through the mount that holds the staging directory:
   * `link` cannot cross mounts. Equal to `vaultBase` without protection. */
  writeBase: string;
};

/**
 * Verify the protection and the staging volume for one resolved allowed
 * directory, and name the path through which `link` reaches it. Called at
 * startup and again under the vault lock before every creation.
 */
export function publicationSite(protection: CreateProtection | undefined, root: string, grant: string, relativeGrant: string,
  staging: string, platform: NodeJS.Platform = process.platform, mounts?: () => Mount[]): PublicationSite {
  assertProtectionAvailable(protection, platform);
  if (protection === "unprotected-lab") {
    if (platform === "linux") {
      const table = (mounts ?? readMounts)();
      if (mountOf(table, staging)?.id !== mountOf(table, grant)?.id) {
        throw refusal(STAGING_OTHER_VOLUME, "The staging directory must be on the same mount as every allowed directory.");
      }
    } else if (lstatSync(staging, { bigint: true }).dev !== lstatSync(grant, { bigint: true }).dev) {
      throw refusal(STAGING_OTHER_VOLUME, "The staging directory must be on the same volume as every allowed directory.");
    }
    return { vaultBase: grant, writeBase: grant };
  }
  // linux-mount: a first-level directory of the vault, itself a mount point.
  if (relativeGrant.includes("/") || path.dirname(grant) !== root) {
    throw refusal(PROTECTION_MISSING, "With linux-mount, each allowed directory must be at the first level of the vault.");
  }
  const table = (mounts ?? readMounts)();
  // The mount this server reaches at the allowed directory, not hidden by a later one.
  const own = mountOf(table, grant);
  if (!own || own.point !== grant) {
    throw refusal(PROTECTION_MISSING, "With linux-mount, each allowed directory must be a mount point that this server sees.");
  }
  // No second view of the source, or of a part of it, elsewhere in the vault:
  // a note would be visible there too, outside the allowed directory.
  for (const mount of table) {
    if (mount === own || mount.device !== own.device) continue;
    const view = inside(own.root, mount.root) ? path.posix.join(mount.point, own.root.slice(mount.root === "/" ? 0 : mount.root.length))
      : inside(mount.root, own.root) ? mount.point : undefined;
    if (view !== undefined && inside(view, root) && !inside(view, grant) && mountOf(table, view) === mount) {
      throw refusal(SOURCE_MOUNTED_TWICE, "With linux-mount, an allowed directory's source must not be visible a second time inside the vault.");
    }
  }
  // The staging directory and the mount source must share one mount, so that
  // `link` can create the note through that source.
  const holder = mountOf(table, staging);
  if (!holder || holder.device !== own.device || !inside(own.root, holder.root)) {
    throw refusal(STAGING_OTHER_VOLUME, "With linux-mount, the staging directory must be on the mount that holds the allowed directory's source.");
  }
  const suffix = own.root.slice(holder.root === "/" ? 0 : holder.root.length);
  const writeBase = path.posix.join(holder.point, suffix);
  if (mountOf(table, writeBase) !== holder || identity(writeBase) === undefined || identity(writeBase) !== identity(grant)) {
    throw refusal(PROTECTION_MISSING, "The allowed directory's mount source could not be reached from the staging mount.");
  }
  return { vaultBase: grant, writeBase };
}
