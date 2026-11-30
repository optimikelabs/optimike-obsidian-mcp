import { lstat, open } from "node:fs/promises";
import { join, posix } from "node:path";
import { format } from "date-fns/format";
import { z } from "zod/v3";

const property = z.string().max(128)
  .regex(/^[\p{L}_](?:[\p{L}\p{M}\p{N}_. -]*[\p{L}\p{M}\p{N}_.-])?$/u)
  .refine(key => !/^(?:null|true|false|yes|no|on|off)$/iu.test(key));
const settings = z.object({
  enableCreateTime: z.boolean(),
  headerCreated: property,
  headerUpdated: z.unknown(),
  headerLastViewed: z.unknown(),
  enableLastViewed: z.unknown(),
  timezone: z.string().max(128).optional(),
  trackExcalidraw: z.boolean().default(true),
  filterRules: z.string().max(32768),
});

const normalizeDateKey = (key: string) => key.normalize("NFC").trim().toLowerCase();
const normalizePath = (path: string) => path.replace(/\\/gu, "/").replace(/^\/+|\/+$/gu, "").normalize("NFC");
const READ_DATE_POLICY_TTL_MS = 2_000;
const MAX_CREATION_CLOCK_SKEW_MS = 5 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const MAX_SETTINGS_BYTES = 1024 * 1024;

async function readJson(root: string, relative: string, optional = false): Promise<unknown> {
  try {
    let target = root;
    for (const part of relative.split("/")) {
      target = join(target, part);
      if ((await lstat(target)).isSymbolicLink()) throw new Error("Linked date settings.");
    }
    if (!(await lstat(target)).isFile()) throw new Error("Invalid date settings file.");
    const handle = await open(target, "r");
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > MAX_SETTINGS_BYTES) throw new Error("Invalid date settings file.");
      const buffer = Buffer.alloc(stat.size + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (offset !== stat.size) throw new Error("Date settings changed during read.");
      return JSON.parse(buffer.subarray(0, offset).toString("utf8").replace(/^\uFEFF/u, ""));
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (optional && (error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function loadPolicy(root: string) {
  const plugins = z.array(z.string()).parse(await readJson(root, ".obsidian/community-plugins.json"));
  if (!plugins.includes("frontmatter-date-manager")) return undefined;
  const fdm = settings.parse(await readJson(root, ".obsidian/plugins/frontmatter-date-manager/data.json"));
  const timezone = process.env.OPTIMIKE_VAULT_TIMEZONE?.trim();
  const canonical = (zone: string) => Intl.DateTimeFormat("en", { timeZone: zone }).resolvedOptions().timeZone;
  const processTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (!timezone || canonical(timezone) !== processTimezone ||
      (fdm.timezone && canonical(fdm.timezone) !== processTimezone)) return undefined;
  const otherKeys = [fdm.headerUpdated, ...(fdm.enableLastViewed === true ? [fdm.headerLastViewed ?? "viewed"] : [])];
  if (otherKeys.some(key => typeof key === "string" &&
      normalizeDateKey(key) === normalizeDateKey(fdm.headerCreated))) return undefined;

  const templates = await readJson(root, ".obsidian/templates.json", true);
  const templater = await readJson(root, ".obsidian/plugins/templater-obsidian/data.json", !plugins.includes("templater-obsidian"));
  const folders = [
    z.object({ folder: z.string().optional() }).optional().parse(templates)?.folder,
    z.object({ templates_folder: z.string() }).optional().parse(templater)?.templates_folder,
  ].map(folder => normalizePath(folder?.trim() ?? "")).filter(Boolean);
  if (folders.some(folder => posix.normalize(folder) !== folder || folder.split("/").includes(".."))) return undefined;

  const rules = fdm.filterRules.split(/\r?\n/u).map(line => line.trim())
    .filter(line => line && !line.startsWith("#")).map(line => ({
      negated: line.startsWith("!"),
      pattern: normalizePath(line.replace(/^!/u, "").trim()),
    })).filter(rule => rule.pattern);
  return {
    fdm,
    managed(relativePath: string) {
      const path = normalizePath(relativePath);
      if (posix.basename(path).toLowerCase() === "canvas.md" ||
          folders.some(folder => path.startsWith(folder + "/"))) return false;
      let excluded = false;
      for (const { negated, pattern } of rules) {
        const match = /[*?[{]/u.test(pattern) ? posix.matchesGlob(path, pattern)
          : path === pattern || path.startsWith(pattern + "/");
        if (match) excluded = !negated;
      }
      return !excluded;
    },
  };
}

let cached: { root: string; expiresAt: number; policy: ReturnType<typeof loadPolicy> } | undefined;
function readCachedFilesystemDatePolicy(root: string) {
  if (cached?.root === root && performance.now() < cached.expiresAt) return cached.policy;
  const entry = { root, expiresAt: Infinity, policy: loadPolicy(root).catch(() => undefined) };
  cached = entry;
  void entry.policy.then(() => { entry.expiresAt = performance.now() + READ_DATE_POLICY_TTL_MS; });
  return entry.policy;
}

export type ManagedCreationDate =
  | { status: "recorded"; property: string; epochMs: number; precision: "minute" | "second" }
  | { status: "policy_unavailable" | "creation_tracking_disabled" | "note_not_managed" |
      "property_missing_or_invalid" | "implausible_creation_date" | "ambiguous_local_time" };

/** Use a stored creation date only when the settings identify the managed field. */
export async function readManagedFilesystemCreationDate(
  root: string | undefined,
  path: string,
  content: string,
  frontmatter: Record<string, unknown>,
): Promise<ManagedCreationDate> {
  const policy = root ? await readCachedFilesystemDatePolicy(root) : undefined;
  if (!policy) return { status: "policy_unavailable" };
  if (!policy.fdm.enableCreateTime) return { status: "creation_tracking_disabled" };
  const marker = frontmatter["excalidraw-plugin"];
  const drawing = marker !== undefined && marker !== null && marker !== false &&
    marker !== "" && marker !== "false" && marker !== "null";
  if (!policy.managed(path) || !content.replace(/^\uFEFF/u, "").trim() ||
      (!policy.fdm.trackExcalidraw && drawing)) {
    return { status: "note_not_managed" };
  }

  const invalid = { status: "property_missing_or_invalid" } as const;
  const key = normalizeDateKey(policy.fdm.headerCreated);
  const entries = Object.entries(frontmatter).filter(([name]) => normalizeDateKey(name) === key);
  if (entries.length !== 1) return invalid;
  const [property, value] = entries[0];
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d)?$/u.test(value)) return invalid;
  const date = new Date(value);
  const precision = value.length === 16 ? "minute" : "second";
  const pattern = precision === "minute" ? "yyyy-MM-dd'T'HH:mm" : "yyyy-MM-dd'T'HH:mm:ss";
  const epochMs = date.getTime();
  // Round trip to catch invalid dates and wall times skipped by DST.
  if (!Number.isFinite(epochMs) || format(date, pattern) !== value) return invalid;
  if (epochMs < 0 || epochMs > Date.now() + MAX_CREATION_CLOCK_SKEW_MS) {
    return { status: "implausible_creation_date" };
  }

  // Try the adjacent offsets to detect a repeated wall time, including
  // transitions that shift by a fraction of an hour.
  const offset = date.getTimezoneOffset();
  const ambiguous = [-DAY_MS, DAY_MS].some(delta => {
    const alternateOffset = new Date(epochMs + delta).getTimezoneOffset();
    return alternateOffset !== offset &&
      format(epochMs + (alternateOffset - offset) * 60_000, pattern) === value;
  });
  if (ambiguous) return { status: "ambiguous_local_time" };
  return { status: "recorded", property, epochMs, precision };
}
