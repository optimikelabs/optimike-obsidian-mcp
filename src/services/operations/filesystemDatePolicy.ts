import { lstat, readFile } from "node:fs/promises";
import { posix } from "node:path";
import { format } from "date-fns/format";
import { JSON_SCHEMA, load } from "js-yaml";
import picomatch from "picomatch/posix.js";
import { z } from "zod/v3";
import { BaseErrorCode, McpError } from "../../types-global/errors.js";
import { compileFrontmatterPatch, nativeFrontmatterPatchKeys, type FrontmatterPatchOperation } from "../frontmatterPatchCompiler.js";
import { frontmatterEnvelope } from "../obsidianFrontmatterFormat.js";
import { normalizeVaultPathIdentity, resolveUniqueVaultDiskPath } from "../vaultPathIdentity.js";
import { operationDigest } from "./contract.js";

const property = z.string().max(128)
  .regex(/^[\p{L}_](?:[\p{L}\p{M}\p{N}_. -]*[\p{L}\p{M}\p{N}_.-])?$/u)
  .refine(key => !/^(?:null|true|false|yes|no|on|off)$/iu.test(key));
const settings = z.object({
  enableAutoUpdate: z.literal(true),
  enableCreateTime: z.boolean(),
  enableModifiedTime: z.literal(true).optional(),
  headerCreated: property,
  headerUpdated: property,
  headerLastViewed: property.optional(),
  enableLastViewed: z.boolean().optional(),
  dateFormat: z.enum(["yyyy-MM-dd'T'HH:mm", "yyyy-MM-dd'T'HH:mm:ss"]),
  timezone: z.string().max(128).optional(),
  enableContentHashCheck: z.boolean().default(true),
  hashTrackingMode: z.enum(["body", "frontmatter", "both"]).default("body"),
  frontmatterHashExcludeKeys: z.array(z.string().max(128).refine(key => !key.includes(">"))).max(64).optional(),
  headerUpdateCount: z.string().max(128).refine(key => !key.includes(">")).optional(),
  trackExcalidraw: z.boolean().default(true),
  minSecondsBetweenSaves: z.number().int().min(5).max(300).default(30),
  enableNumberProperties: z.literal(false).optional(),
  countUpdatesEnabled: z.literal(false).optional(),
  postUpdateCommand: z.literal("").optional(),
  inversionFixStrategy: z.literal("disabled").optional(),
  filterRules: z.string().max(32768),
});

const creationReadSettings = settings.pick({
  enableCreateTime: true,
  headerCreated: true,
  timezone: true,
  trackExcalidraw: true,
  filterRules: true,
}).extend({
  headerUpdated: z.unknown(),
  headerLastViewed: z.unknown(),
  enableLastViewed: z.unknown(),
});

function unavailable(): never {
  throw new McpError(BaseErrorCode.SERVICE_UNAVAILABLE,
    "Headless governed writes need readable, unambiguous Frontmatter Date Manager settings.",
    { reasonCode: "headless_date_policy_unavailable" });
}

export const normalizeDateKey = (key: string) => key.normalize("NFC").trim().toLowerCase();

type ReadDateConfig = (path: string, optional?: boolean) => Promise<string | undefined>;

export function readFilesystemDatePolicy(readConfig: ReadDateConfig) {
  return loadFilesystemDatePolicy(readConfig, settings, true).catch(() => unavailable());
}

async function loadFilesystemDatePolicy<Fdm extends z.output<typeof creationReadSettings>>(
  readConfig: ReadDateConfig,
  schema: { parse(value: unknown): Fdm },
  forWrite: boolean,
) {
  const json = async (file: string, optional = false): Promise<unknown> => {
    const raw = await readConfig(file, optional);
    return raw === undefined ? undefined : JSON.parse(raw.replace(/^\uFEFF/u, ""));
  };
  const plugins = z.array(z.string()).parse(await json(".obsidian/community-plugins.json"));
  if (!plugins.includes("frontmatter-date-manager") ||
      (forWrite && plugins.some(id => id === "update-time" || id === "update-time-on-edit"))) unavailable();
  const raw = await json(".obsidian/plugins/frontmatter-date-manager/data.json");
  const fdm = schema.parse(raw);
  const processTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const vaultTimezone = process.env.OPTIMIKE_VAULT_TIMEZONE?.trim();
  const canonical = (timeZone: string) => Intl.DateTimeFormat("en", { timeZone }).resolvedOptions().timeZone;
  if (!vaultTimezone || canonical(vaultTimezone) !== processTimezone ||
      (fdm.timezone && canonical(fdm.timezone) !== processTimezone)) unavailable();
  const otherKeys = [fdm.headerUpdated, ...(fdm.enableLastViewed === true ? [fdm.headerLastViewed ?? "viewed"] : [])]
    .filter((key): key is string => typeof key === "string");
  const keys = [fdm.headerCreated, ...otherKeys];
  const createdKey = normalizeDateKey(fdm.headerCreated);
  if (otherKeys.some(key => normalizeDateKey(key) === createdKey) ||
      (forWrite && new Set(keys.map(normalizeDateKey)).size !== keys.length)) unavailable();
  const templateFolders: string[] = [];
  const templates = await json(".obsidian/templates.json", true);
  const templater = await json(".obsidian/plugins/templater-obsidian/data.json", !plugins.includes("templater-obsidian"));
  for (const folder of [
    z.object({ folder: z.string().optional() }).optional().parse(templates)?.folder,
    z.object({ templates_folder: z.string() }).optional().parse(templater)?.templates_folder,
  ]) {
    const directory = folder?.trim().replace(/\\/gu, "/").replace(/^\/+|\/+$/gu, "");
    if (directory && (posix.normalize(directory) !== directory || directory.split("/").includes(".."))) unavailable();
    if (directory) templateFolders.push(normalizeVaultPathIdentity(directory));
  }
  const rules = fdm.filterRules.split(/\r?\n/u).map(line => line.trim())
    .filter(line => line && !line.startsWith("#")).map(line => {
      const negated = line.startsWith("!");
      const pattern = normalizeVaultPathIdentity((negated ? line.slice(1) : line).trim());
      if (!pattern) return undefined;
      const matches = /[*?[{]/u.test(pattern) ? picomatch(pattern) :
        (path: string) => path === pattern || path.startsWith(pattern.endsWith("/") ? pattern : pattern + "/");
      return { negated, matches };
    });
  return {
    digest: operationDigest({ fdm, templateFolders, timezone: processTimezone }),
    keys, fdm,
    managed(relativePath: string) {
      const path = normalizeVaultPathIdentity(relativePath);
      if (posix.basename(path).toLowerCase() === "canvas.md") return false;
      if (templateFolders.some(folder => path.startsWith(folder + "/"))) return false;
      let excluded = false;
      for (const rule of rules) if (rule?.matches(path)) excluded = !rule.negated;
      return !excluded;
    },
  };
}

export type FilesystemDatePolicy = Awaited<ReturnType<typeof readFilesystemDatePolicy>>;

type CreationReadPolicy = Pick<FilesystemDatePolicy, "managed"> & {
  fdm: Pick<z.output<typeof creationReadSettings>, "enableCreateTime" | "headerCreated" | "trackExcalidraw">;
};

const READ_DATE_POLICY_TTL_MS = 2_000;
const MAX_CREATION_CLOCK_SKEW_MS = 5 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
let cachedReadDatePolicy: {
  root: string;
  expiresAt: number;
  policy: Promise<CreationReadPolicy | undefined>;
} | undefined;

function readCachedFilesystemDatePolicy(root: string) {
  if (cachedReadDatePolicy?.root === root && performance.now() < cachedReadDatePolicy.expiresAt) {
    return cachedReadDatePolicy.policy;
  }
  const cached = {
    root,
    expiresAt: Infinity,
    policy: loadFilesystemDatePolicy(async (relative, optional) => {
      try {
        const target = await resolveUniqueVaultDiskPath(root, relative);
        const stat = await lstat(target);
        if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error("Invalid date configuration file.");
        return await readFile(target, "utf8");
      } catch (error) {
        if (optional && (error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
    }, creationReadSettings, false).catch(() => undefined),
  };
  cachedReadDatePolicy = cached;
  void cached.policy.then(() => { cached.expiresAt = performance.now() + READ_DATE_POLICY_TTL_MS; });
  return cached.policy;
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
  if (!managedNote(policy, path, content, frontmatter)) {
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

function properties(content: string): Record<string, unknown> {
  return (load(frontmatterEnvelope(content)?.yaml ?? "", { schema: JSON_SCHEMA }) ?? {}) as Record<string, unknown>;
}

function managedNote(policy: CreationReadPolicy, path: string, content: string, frontmatter?: Record<string, unknown>): boolean {
  return policy.managed(path) && Boolean(content.replace(/^\uFEFF/u, "").trim()) &&
    (policy.fdm.trackExcalidraw || !isDrawing(frontmatter ?? properties(content)));
}

function isDrawing(frontmatter: Record<string, unknown>) {
  const marker = frontmatter["excalidraw-plugin"];
  return marker !== undefined && marker !== null && marker !== false && marker !== "" && marker !== "false" && marker !== "null";
}

function changesModification(policy: FilesystemDatePolicy, before: string | undefined, after: string) {
  if (before === undefined || !policy.fdm.enableContentHashCheck) return true;
  const body = (content: string) => {
    const envelope = frontmatterEnvelope(content);
    return (envelope ? content.slice(envelope.end).replace(/^---\r?\n?/u, "") : content.replace(/^\uFEFF/u, "")).trimEnd();
  };
  const mode = policy.fdm.hashTrackingMode;
  if (mode !== "frontmatter" && body(before) !== body(after)) return true;
  if (mode === "body") return false;
  const excluded = new Set([policy.fdm.headerCreated, policy.fdm.headerUpdated,
    policy.fdm.headerLastViewed ?? "viewed", policy.fdm.headerUpdateCount ?? "",
    ...(policy.fdm.frontmatterHashExcludeKeys ?? []),
  ].map(key => key.trim()));
  const tracked = (content: string) => {
    const lines = (frontmatterEnvelope(content)?.yaml ?? "").replace(/\r?\n$/u, "").split(/\r?\n/u);
    let omit = false;
    return lines.filter(line => {
      const key = /^([^\s:][^:]*?)\s*:/u.exec(line)?.[1];
      if (key !== undefined) omit = excluded.has(key);
      else if (/^\S/u.test(line) && line.trim()) omit = false;
      return !omit;
    }).join("\n");
  };
  return tracked(before) !== tracked(after);
}

export function renderFilesystemDates(content: string, updates: FrontmatterPatchOperation[]) {
  if (!updates.length) return content;
  const eol = /^\uFEFF?---(\r?\n)/u.exec(content)?.[1] ?? "\n";
  const entries = Object.fromEntries(nativeFrontmatterPatchKeys(content, updates)
    .map(({ normalized, key, value }) => [normalized, `${key}: ${value}${eol}`]));
  return compileFrontmatterPatch(content, updates, entries).nextContent;
}

function saveIntervalElapsed(policy: FilesystemDatePolicy, before: string | undefined, now: number) {
  if (before === undefined) return true;
  const previous = Object.entries(properties(before)).find(([key]) => normalizeDateKey(key) === normalizeDateKey(policy.fdm.headerUpdated))?.[1];
  if (typeof previous !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d)?$/u.test(previous)) return true;
  const epoch = new Date(previous).getTime();
  return !Number.isFinite(epoch) || now > epoch + policy.fdm.minSecondsBetweenSaves * 1000;
}

function timestamp(epochMs: number, seconds: boolean): string {
  const date = new Date(epochMs);
  if (!Number.isFinite(date.getTime()) || epochMs <= 0) unavailable();
  return new Date(epochMs - date.getTimezoneOffset() * 60_000).toISOString().slice(0, seconds ? 19 : 16);
}

export function sealFilesystemDates(policy: FilesystemDatePolicy, path: string, content: string, now: number,
  source?: { content: string; birthtimeMs: number }): string {
  // Preserve the note's envelope and use its existing EOL convention for a
  // whole replacement. A mixed note's untouched ranges stay byte-for-byte.
  const original = source?.content ?? content;
  const bom = original.startsWith("\uFEFF") ? "\uFEFF" : "";
  const crlf = original.includes("\r\n") && !/(?<!\r)\n/u.test(original);
  const lf = /(?<!\r)\n/u.test(original) && !original.includes("\r\n");
  const eol = crlf ? "\r\n" : "\n";
  let next = content.replace(/^\uFEFF/u, "");
  if (crlf || lf) next = next.replace(/\r?\n/gu, eol);
  if (!managedNote(policy, path, bom + next)) return bom + next;
  const { fdm } = policy;
  const fields = properties(original);
  const created = Object.entries(fields).find(([key]) => normalizeDateKey(key) === normalizeDateKey(fdm.headerCreated))?.[1];
  const setCreated = fdm.enableCreateTime && (created == null || created === "");
  const setUpdated = changesModification(policy, source?.content, bom + next) && saveIntervalElapsed(policy, source?.content, now);
  if (!setCreated && !setUpdated) return bom + next;
  const fm = frontmatterEnvelope(bom + next);
  if (!fm) next = `---${eol}---${eol}${next}`;
  else if (fm.yaml.trim() === "{}") next = (bom + next).slice(bom.length, fm.start) + (bom + next).slice(fm.end);
  const seconds = fdm.dateFormat.endsWith(":ss");
  const values: FrontmatterPatchOperation[] = [];
  if (setUpdated) values.push({ op: "set", key: fdm.headerUpdated, value: timestamp(now, seconds) });
  if (setCreated) {
    values.push({ op: "set", key: fdm.headerCreated, value: timestamp(source?.birthtimeMs ?? now, seconds) });
  }
  return bom + renderFilesystemDates(next, values);
}

/** The plan seals the field policy and allowed change; the filesystem effect
 * records the exact timestamped bytes just before publication. */
export function materializeFilesystemDates(policy: FilesystemDatePolicy, path: string, content: string, now: number, before?: string) {
  if (!managedNote(policy, path, content) || !changesModification(policy, before, content) || !saveIntervalElapsed(policy, before, now)) return content;
  const value = timestamp(now, policy.fdm.dateFormat.endsWith(":ss"));
  const updates: FrontmatterPatchOperation[] = [{ op: "set", key: policy.fdm.headerUpdated, value }];
  if (before === undefined && policy.fdm.enableCreateTime) updates.push({ op: "set", key: policy.fdm.headerCreated, value });
  return renderFilesystemDates(content, updates);
}
