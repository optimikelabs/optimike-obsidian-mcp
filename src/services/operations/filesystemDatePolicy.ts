import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import path, { posix } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { JSON_SCHEMA, load } from "js-yaml";
import { z } from "zod/v3";
import { BaseErrorCode, McpError } from "../../types-global/errors.js";
import { canonicalTimeZone, vaultTimeZone } from "../vaultTimeZone.js";
import { compileFrontmatterPatch, nativeFrontmatterPatchKeys, type FrontmatterPatchOperation } from "../frontmatterPatchCompiler.js";
import { frontmatterEnvelope } from "../obsidianFrontmatterFormat.js";
import { normalizeVaultPathIdentity, resolveUniqueVaultDiskPath } from "../vaultPathIdentity.js";
import { operationDigest } from "./contract.js";
import type { ObsidianNoteReplacePlan } from "./obsidianNoteReplaceJournal.js";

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

function unavailable(): never {
  throw new McpError(BaseErrorCode.SERVICE_UNAVAILABLE,
    "Headless governed writes need readable, unambiguous Frontmatter Date Manager settings.",
    { reasonCode: "headless_date_policy_unavailable" });
}

export const normalizeDateKey = (key: string) => key.normalize("NFC").trim().toLowerCase();

export async function readFilesystemDatePolicy(readConfig: (path: string, optional?: boolean) => Promise<string | undefined>) {
  const json = async (file: string, optional = false): Promise<unknown> => {
    const raw = await readConfig(file, optional);
    return raw === undefined ? undefined : JSON.parse(raw.replace(/^\uFEFF/u, ""));
  };
  try {
    const plugins = z.array(z.string()).parse(await json(".obsidian/community-plugins.json"));
    if (!plugins.includes("frontmatter-date-manager") ||
        plugins.some(id => id === "update-time" || id === "update-time-on-edit")) unavailable();
    const raw = await json(".obsidian/plugins/frontmatter-date-manager/data.json");
    const fdm = settings.parse(raw);
    const processTimezone = canonicalTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone);
    const vaultTimezone = vaultTimeZone();
    if (!vaultTimezone || vaultTimezone !== processTimezone ||
        (fdm.timezone && canonicalTimeZone(fdm.timezone) !== processTimezone)) unavailable();
    const keys = [fdm.headerCreated, fdm.headerUpdated, ...(fdm.enableLastViewed ? [fdm.headerLastViewed ?? "viewed"] : [])];
    if (new Set(keys.map(normalizeDateKey)).size !== keys.length) unavailable();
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
        const matches = /[*?[{]/u.test(pattern) ? (path: string) => posix.matchesGlob(path, pattern) :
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
  } catch (error) {
    if (error instanceof McpError && error.details?.reasonCode === "vault_timezone_conflict") throw error;
    return unavailable();
  }
}

export type FilesystemDatePolicy = Awaited<ReturnType<typeof readFilesystemDatePolicy>>;

function properties(content: string): Record<string, unknown> {
  return (load(frontmatterEnvelope(content)?.yaml ?? "", { schema: JSON_SCHEMA }) ?? {}) as Record<string, unknown>;
}

function managedNote(policy: FilesystemDatePolicy, path: string, content: string): boolean {
  return policy.managed(path) && Boolean(content.replace(/^\uFEFF/u, "").trim()) &&
    (policy.fdm.trackExcalidraw || !isDrawing(content));
}

function isDrawing(content: string) {
  const marker = properties(content)["excalidraw-plugin"];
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
  source?: { content: string }): string {
  // Preserve the note's envelope and use its existing EOL convention for a
  // whole replacement. A mixed note's untouched ranges stay byte-for-byte.
  const original = source?.content ?? content;
  const bom = original.startsWith("\uFEFF") ? "\uFEFF" : "";
  const crlf = original.includes("\r\n") && !/(?<!\r)\n/u.test(original);
  const lf = /(?<!\r)\n/u.test(original) && !original.includes("\r\n");
  let next = content.replace(/^\uFEFF/u, "");
  if (crlf || lf) next = next.replace(/\r?\n/gu, crlf ? "\r\n" : "\n");
  return stampDates(policy, path, bom, next, crlf ? "\r\n" : "\n", now, properties(original), source).content;
}

/** Set the managed date values on `next` (BOM removed) at `now`: the creation field of a note this write creates, the
 * modification field when the change counts for the policy and the save interval elapsed. An existing note (`source`)
 * without a creation date stays without one: nothing here knows it, and the file's birth time on a Sync copy is the
 * time Sync downloaded it, which would then reach every device. */
function stampDates(policy: FilesystemDatePolicy, path: string, bom: string, next: string, eol: string, now: number,
  fields: Record<string, unknown>, source?: { content: string }): Stamped {
  if (!managedNote(policy, path, bom + next)) return { content: bom + next, set: [], values: {} };
  const { fdm } = policy;
  const setCreated = !source && fdm.enableCreateTime && !hasCreationDate(policy, fields);
  const setUpdated = changesModification(policy, source?.content, bom + next) && saveIntervalElapsed(policy, source?.content, now);
  if (!setCreated && !setUpdated) return { content: bom + next, set: [], values: {} };
  const fm = frontmatterEnvelope(bom + next);
  if (!fm) next = `---${eol}---${eol}${next}`;
  else if (fm.yaml.trim() === "{}") next = (bom + next).slice(bom.length, fm.start) + (bom + next).slice(fm.end);
  const seconds = fdm.dateFormat.endsWith(":ss");
  const values: FrontmatterPatchOperation[] = [];
  if (setUpdated) values.push({ op: "set", key: fdm.headerUpdated, value: timestamp(now, seconds) });
  if (setCreated) {
    values.push({ op: "set", key: fdm.headerCreated, value: timestamp(now, seconds) });
  }
  return { content: bom + renderFilesystemDates(next, values), set: values.map(value => normalizeDateKey(value.key)),
    values: Object.fromEntries(values.map(value => [normalizeDateKey(value.key), String((value as { value: unknown }).value)])) };
}

function hasCreationDate(policy: FilesystemDatePolicy, fields: Record<string, unknown>) {
  const created = Object.entries(fields).find(([key]) => normalizeDateKey(key) === normalizeDateKey(policy.fdm.headerCreated))?.[1];
  return created != null && created !== "";
}

/** True when a sealed change gives a creation date to a note that has none: only a seal made by 4.1.0 or earlier does,
 * from the file's birth time. */
export function addsCreationDate(policy: FilesystemDatePolicy, current: string, sealed: string): boolean {
  return !hasCreationDate(policy, properties(current)) && hasCreationDate(policy, properties(sealed));
}

/** Stamped content, the normalized keys given a value, and those values. */
type Stamped = { content: string; set: string[]; values: Record<string, string> };

/** The managed date entries of a content, by normalized key (key as spelled, value). */
function dateEntries(managed: Set<string>, content: string) {
  const entries = new Map<string, Array<[string, unknown]>>();
  for (const [key, value] of Object.entries(properties(content))) {
    const normalized = normalizeDateKey(key);
    if (managed.has(normalized)) entries.set(normalized, [...(entries.get(normalized) ?? []), [key, value]]);
  }
  return entries;
}

/** At application: true only when every managed date field of `published` holds what the application may give it. A
 * field the policy set now holds exactly that value (`values`: the application's time). Any other field holds exactly
 * the entry of `reference` (the replaced note, read at application and bound by the seal's base; nothing for a
 * creation), present or absent alike: a date value the application does not set is never taken from the plan's preview. */
export function datesMatchApplication(policy: Pick<FilesystemDatePolicy, "keys">, published: string, reference: string,
  values: Record<string, string>): boolean {
  const managed = new Set(policy.keys.map(normalizeDateKey));
  const after = dateEntries(managed, published);
  const before = dateEntries(managed, reference);
  for (const key of managed) {
    const entries = after.get(key) ?? [];
    if (key in values) {
      if (entries.length !== 1 || entries[0]![1] !== values[key]) return false;
    } else if (!isDeepStrictEqual(entries, before.get(key) ?? [])) return false;
  }
  return true;
}

/** At application: the sealed content with the date values the policy sets taken now, by the same rules as the
 * seal. `source` is the note a replacement replaces, read at application; a creation has none, so its creation and
 * modification fields both take `now`. `set` lists the normalized keys given a value. Every other byte of `sealed`
 * is kept; the caller refuses any other difference (`describeDateRewrite(...).unchangedOtherwise`), and any date
 * value the policy does not set now that is not the replaced note's (`datesMatchApplication`). */
export function applyFilesystemDates(policy: FilesystemDatePolicy, path: string, sealed: string, now: number,
  source?: { content: string }): Stamped {
  const bom = sealed.startsWith("\uFEFF") ? "\uFEFF" : "";
  const eol = sealed.includes("\r\n") && !/(?<!\r)\n/u.test(sealed) ? "\r\n" : "\n";
  return stampDates(policy, path, bom, sealed.slice(bom.length), eol, now, source ? properties(source.content) : {}, source);
}

/** What the date policy changed in a sealed whole-note write, for the receipt.
 * `rewrittenFields` lists, as spelled in the result, every managed date field
 * whose value differs between the submitted content and the sealed content.
 * `unchangedOtherwise` is true only when both contents are byte-identical once
 * the lines of the managed date fields are left out of the frontmatter; any
 * other difference (another property, the body, a line ending, a BOM) makes it
 * false. */
export type DateRewrite = {
  requestedSha256: string;
  resultSha256: string;
  rewrittenFields: string[];
  unchangedOtherwise: boolean;
};

export function describeDateRewrite(policy: Pick<FilesystemDatePolicy, "keys">, requested: string, result: string): DateRewrite {
  const managed = new Set(policy.keys.map(normalizeDateKey));
  return {
    requestedSha256: sha256(requested),
    resultSha256: sha256(result),
    rewrittenFields: rewrittenDateFields(managed, requested, result),
    unchangedOtherwise: withoutManagedFields(requested, managed) === withoutManagedFields(result, managed),
  };
}

/** The managed date fields whose value differs between two contents, as spelled in `result`. */
function rewrittenDateFields(managed: Set<string>, requested: string, result: string): string[] {
  const fields = (content: string) => new Map(Object.entries(properties(content))
    .filter(([key]) => managed.has(normalizeDateKey(key)))
    .map(([key, value]) => [normalizeDateKey(key), { key, value }]));
  const before = fields(requested);
  const after = fields(result);
  return [...new Set([...after.keys(), ...before.keys()])]
    .filter(key => !isDeepStrictEqual(before.get(key), after.get(key)))
    .map(key => (after.get(key) ?? before.get(key))!.key);
}

const sha256 = (content: string) => createHash("sha256").update(content, "utf8").digest("hex");

/** SHA-256 of the content without the lines of the managed date fields: what a seal binds when the date values are
 * set at application. */
export function undatedSha256(policy: Pick<FilesystemDatePolicy, "keys">, content: string): string {
  return sha256(withoutManagedFields(content, new Set(policy.keys.map(normalizeDateKey))));
}

/** The receipt of an applied plan: from the requested content to the published bytes. `requestedDates` is a content
 * whose managed date fields are the requested ones (the replaced note, whose date lines the seal requires the caller
 * to keep; nothing for a creation, whose date fields the seal refuses). */
export function describeAppliedDates(policy: Pick<FilesystemDatePolicy, "keys">, sealedRewrite: DateRewrite,
  sealed: string, published: string, requestedDates: string): DateRewrite {
  const managed = new Set(policy.keys.map(normalizeDateKey));
  return {
    requestedSha256: sealedRewrite.requestedSha256,
    resultSha256: sha256(published),
    rewrittenFields: rewrittenDateFields(managed, requestedDates, published),
    unchangedOtherwise: sealedRewrite.unchangedOtherwise
      && withoutManagedFields(sealed, managed) === withoutManagedFields(published, managed),
  };
}

/** The content with the frontmatter lines of the managed fields removed
 * (a field's own line and its indented or list continuation lines). */
export function withoutManagedFields(content: string, managed: Set<string>): string {
  const envelope = frontmatterEnvelope(content);
  if (!envelope) return content;
  let omit = false;
  const yaml = envelope.yaml.split(/(?<=\n)/u).filter(line => {
    const key = /^([^\s:#-][^:]*?)\s*:/u.exec(line)?.[1];
    if (key !== undefined) omit = managed.has(normalizeDateKey(key));
    else if (/^[^\s-]/u.test(line)) omit = false;
    return !omit;
  }).join("");
  return content.slice(0, envelope.start) + yaml + content.slice(envelope.end);
}

/** The receipt's `dateRewrite`: from the requested content to the bytes recorded for publication once the application
 * set the date values (`appliedAt`), the sealed preview before it. `datesSetAt: "apply"` says the seal leaves the date
 * values to the application. Undefined for plans without a date rewrite in their seal. */
export function receiptDateRewrite(plan: Pick<ObsidianNoteReplacePlan, "headlessMarkdown" | "headlessDates">):
  (DateRewrite & { datesSetAt?: "apply"; appliedAt?: string }) | undefined {
  const seal = plan.headlessMarkdown;
  if (!seal?.dateRewrite) return undefined;
  if (seal.undatedSha256 === undefined) return seal.dateRewrite;
  return { ...(plan.headlessDates?.dateRewrite ?? seal.dateRewrite), datesSetAt: "apply",
    ...(plan.headlessDates ? { appliedAt: plan.headlessDates.stampedAt } : {}) };
}

/** What the worker needs to date a sealed plan under the vault lock: the date policy the seal bound, the SHA-256 of the
 * sealed bytes without their date lines, and the seal's own rewrite (absent in seals made before it existed). */
export type SealedDates = { policyDigest: string; undatedSha256: string; rewrite?: DateRewrite; maxBytes: number };
/** The dates of the attempt that publishes, taken by its worker under the vault lock, after every refusal. */
export type StampedDates = { content: string; sha256: string; stampedAt: string; dateRewrite: DateRewrite };

/** Date the sealed bytes now: the modification by the same rules as the seal, the creation as the replaced
 * note has it, set only for a new note. Refused unless the result differs from the sealed bytes on the date lines
 * only, every field the seal dated is dated again, and no date value comes from the sealed preview. `source`: the note replaced, as read under
 * the lock (absent for a creation). A note whose date lines cannot be edited (a property outside the editable subset,
 * when no date was due at the seal but one is now) is refused like any other: nothing is written before this returns. */
export function stampSealedDates(...input: Parameters<typeof stampDatesNow>): ReturnType<typeof stampDatesNow> {
  try { return stampDatesNow(...input); } catch { return { refusal: "dates" }; }
}

function stampDatesNow(policy: FilesystemDatePolicy, sealed: SealedDates, path: string, content: string,
  source: { content: string } | undefined, now: number):
  { refusal: "policy" | "seal" | "dates" | "size" } | StampedDates {
  if (policy.digest !== sealed.policyDigest) return { refusal: "policy" };
  if (undatedSha256(policy, content) !== sealed.undatedSha256) return { refusal: "seal" };
  const { content: dated, set, values } = applyFilesystemDates(policy, path, content, now, source);
  if (!describeDateRewrite(policy, content, dated).unchangedOtherwise
      || !datesMatchApplication(policy, dated, source?.content ?? "", values)) return { refusal: "seal" };
  // A field the seal dated and the policy no longer dates now (a clock set back): the plan is stale.
  if ((sealed.rewrite?.rewrittenFields ?? []).map(normalizeDateKey).some(key => !set.includes(key))) return { refusal: "dates" };
  if (Buffer.byteLength(dated, "utf8") > sealed.maxBytes) return { refusal: "size" };
  return { content: dated, sha256: createHash("sha256").update(dated).digest("hex"), stampedAt: new Date(now).toISOString(),
    dateRewrite: sealed.rewrite ? describeAppliedDates(policy, sealed.rewrite, content, dated, source?.content ?? "")
      : describeDateRewrite(policy, content, dated) };
}

/** The date policy of the vault, read by a worker under the vault lock. */
export async function readVaultDatePolicy(root: string) {
  return readFilesystemDatePolicy(async (relative, optional) => {
    try {
      const filename = await resolveUniqueVaultDiskPath(root, relative);
      if (path.relative(root, filename).split(path.sep).join("/") !== relative) throw new Error("Date configuration spelling.");
      const entry = await lstat(filename);
      if (!entry.isFile() || entry.size > 1024 * 1024) throw new Error("Date configuration entry.");
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await readFile(filename));
    } catch (error) {
      if (optional && error instanceof McpError && error.code === BaseErrorCode.NOT_FOUND) return undefined;
      throw error;
    }
  });
}

