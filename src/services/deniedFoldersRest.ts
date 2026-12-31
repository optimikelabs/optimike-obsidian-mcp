import { promises as fs } from "node:fs";
import path from "node:path";
import type { AxiosRequestConfig } from "axios";
import { parse as parseYaml } from "yaml";
import { config } from "../config/index.js";
import { deniedFolderRefusal, deniedFolders } from "./deniedFolders.js";
import { isHiddenVaultPath } from "./hiddenVaultPath.js";
import { BaseErrorCode, McpError } from "../types-global/errors.js";
import type {
  BaseConfigResponse, BaseQueryRequest, BaseQueryResponse, BaseSchemaResponse, BasesListResponse,
  FileListResponse, NoteLinksRequest, NoteLinksResponse, SimpleSearchResult,
} from "./obsidianRestAPI/types.js";

/**
 * Obsidian and its bridges answer for the whole vault. Every REST call of the
 * server passes here, so a new service method is covered without a check of its
 * own: a route this guard does not know is refused, never forwarded.
 */
type Send = <T>(request: AxiosRequestConfig) => Promise<T>;

const ATOMIC = "/extensions/obsidian-atomic-write-bridge";
const BASES = "/extensions/obsidian-bases-bridge";
/** These answer about the server or the app, never about a note. */
const NEUTRAL_ROUTES = new Set([
  "/", `${ATOMIC}/status`, `${ATOMIC}/frontmatter/format`, `${ATOMIC}/effect-fence/resolve`,
  `${BASES}/atomic/status`, `${BASES}/engine/functions`,
]);
/** One JSON body naming its note, Canvas or Base; the answer is about that file only. */
const BODY_PATH_ROUTES = new Set([
  "notes/read", "notes/cas", "notes/prepare-date", "canvas/read", "canvas/cas",
  "note-create/preflight", "note-create/apply", "note-create/inspect",
  "canvas-create/preflight", "canvas-create/apply", "canvas-create/inspect",
  "base-create/preflight", "base-create/apply", "base-create/inspect",
].map(route => `${ATOMIC}/${route}`).concat(`${BASES}/atomic/bases/read`, `${BASES}/atomic/bases/cas`));
/** The bridge caps a links answer at this many entries per list. */
const LINKS_LIMIT = 1_000;
const LINKED_ALIASES_TTL_MS = 60_000;

const refuse = (): never => { throw deniedFolderRefusal(); };

/** The bridges decode an identifier once more than the HTTP layer does. */
function spellingsOf(value: string): string[] {
  const found = [value];
  for (let index = 0; index < 2; index += 1) {
    try { found.push(decodeURIComponent(found.at(-1)!)); } catch { break; }
  }
  return found;
}

/** Obsidian and its plugins keep closed titles, and deleted closed notes, in `.obsidian`, `.trash` or `.smart-env`. */
function assertAllowed(value: unknown): void {
  if (typeof value !== "string") return refuse();
  for (const spelling of spellingsOf(value)) {
    if (isHiddenVaultPath(spelling)) refuse();
    deniedFolders().assertAllowed(spelling);
  }
}

const visible = (value: string) => !deniedFolders().denies(value);

/** Every path the bridge named, at any depth, must be one the AI may know. */
function namesDeniedPath(value: unknown, keys: ReadonlySet<string>): boolean {
  if (Array.isArray(value)) return value.some(item => namesDeniedPath(item, keys));
  if (!value || typeof value !== "object") return false;
  return Object.entries(value).some(([key, item]) =>
    typeof item === "string" ? keys.has(key) && !visible(item) : namesDeniedPath(item, keys));
}
/** Local REST adds the paths this note links to and those that link to it: `obsidian_note_links` gives them without the closed ones. */
const NOTE_JSON_FIELDS = new Set(["content", "frontmatter", "path", "stat", "tags"]);

const NEIGHBOUR_KEYS = new Set(["path", "sourcePath", "targetPath", "destinationPath"]);

let aliases: { at: number; paths: string[] } | undefined;
/** Links elsewhere in the vault that lead into a denied folder: Obsidian indexes their notes under that other path. */
async function linkedAliases(): Promise<string[]> {
  if (aliases && Date.now() - aliases.at < LINKED_ALIASES_TTL_MS) return aliases.paths;
  const paths: string[] = [];
  const pending = [""];
  while (pending.length > 0) {
    await Promise.all(pending.splice(0, 32).map(async relative => {
      const entries = await fs.readdir(path.join(config.obsidianVaultPath!, relative), { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        const child = relative ? `${relative}/${entry.name}` : entry.name;
        if (entry.isSymbolicLink()) {
          if (!visible(child)) paths.push(child);
        } else if (entry.isDirectory() && !entry.name.startsWith(".") && visible(child)) pending.push(child);
      }
    }));
  }
  aliases = { at: Date.now(), paths };
  return paths;
}

/** The rows of a denied folder must be gone before Obsidian counts, sorts and pages. */
async function withoutDeniedRows(filter: unknown): Promise<unknown> {
  const prefixes = new Set([...deniedFolders().spellings, ...await linkedAliases()]
    .flatMap(name => [name, name.normalize("NFC"), name.normalize("NFD")]));
  if ([...prefixes].some(name => /["\\]/u.test(name))) refuse();
  const exclusions = [...prefixes].map(name => `not file.path.startsWith("${name}/")`);
  const own = filter !== undefined && !(filter && typeof filter === "object" && Object.keys(filter).length === 0);
  return { and: [...(own ? [filter] : []), ...exclusions] };
}

/** Formula and filter syntax that reads a note other than its own row. */
const READS_OTHER_NOTES = /\basFile\b|\bfile\s*[([]|\bbacklinks\b|\b(?:links|embeds)\b/iu;

/**
 * What a Base computes cannot be read in its text: `(file)["backl" + "inks"]`.
 * So `file` is only accepted when followed by a written property, an index
 * only when it is written out, and never `this`, an escape or a comment
 * that could separate the two. Refused without asking whether Obsidian would
 * evaluate it. A word right after a space is a sentence, not an expression.
 */
const COMPUTED_ACCESS = [
  /(?<!\b(?:note|formula)\s*\.\s*)\bfile\b(?!\s*\.\s*[\p{L}_]|\s+\p{L})/iu,
  /(?<!\b(?:note|formula)\s*\.\s*)\bthis\b(?!\s+\p{L})/iu,
  /(?:[\p{L}\p{N}_$)\]}`]\s*|\?\.\s*)\[(?!\s*(?:\d+|"[^"\\]*"|'[^'\\]*')\s*\])/u,
  /\\[ux\d]|\/\*|\/\/[^\n]*\n/u,
];
/** Every text of a Base may hold an expression, except the names shown to the reader. */
function mayReadOtherNotes(value: unknown): boolean {
  if (typeof value === "string") return READS_OTHER_NOTES.test(value) || COMPUTED_ACCESS.some(pattern => pattern.test(value));
  if (Array.isArray(value)) return value.some(mayReadOtherNotes);
  return !!value && typeof value === "object" && Object.entries(value).some(([name, item]) =>
    READS_OTHER_NOTES.test(name) || (name !== "name" && name !== "displayName" && mayReadOtherNotes(item)));
}

/** Names and values, each as it is: in JSON, a line break before a word would become a letter. */
function textsOf(value: unknown): string[] {
  if (typeof value === "string") return [value];
  return value && typeof value === "object" ? Object.entries(value).flatMap(([name, item]) => [name, ...textsOf(item)]) : [];
}

async function queryBase(request: AxiosRequestConfig, id: string, send: Send): Promise<BaseQueryResponse> {
  const body = (request.data ?? {}) as BaseQueryRequest;
  const base = await send<BaseConfigResponse>({ method: "GET", url: `/bases/${encodeURIComponent(id)}/config` });
  const spec = (typeof base.yaml === "string" ? parseYaml(base.yaml) : base.json) as Record<string, unknown> | null;
  const views = Array.isArray(spec?.views) ? spec.views as Array<Record<string, unknown>> : [];
  const view = body.view === undefined ? views[0] : views.find(item => String(item?.name ?? "") === body.view);
  // Obsidian applies the limit of a view first: what is left would tell how many rows were closed.
  if (view?.limit !== undefined) refuse();
  const requested = textsOf([body.filter, body.sort]);
  if (mayReadOtherNotes(spec) || requested.some(text => READS_OTHER_NOTES.test(text))) refuse();
  // For these the bridge first counts every row of the Base against a cap, the closed ones included, and answers
  // differently past it: a Base that selects just enough open notes would spell out closed titles and properties.
  if (requested.some(text => /\bformula\./u.test(text))) refuse();
  const answer = await send<BaseQueryResponse>({ ...request, data: { ...body, filter: await withoutDeniedRows(body.filter) } });
  if (!Array.isArray(answer?.rows) || answer.rows.some(row => !visible(String(row?.file?.path ?? "")))) refuse();
  return {
    ...answer,
    ...(answer.warnings && {
      // This warning counts the rows before any request filter.
      warnings: answer.warnings.map(text => text.replace(/^(formula_filter_not_evaluated:too_many_rows):\d+:/u, "$1:")),
    }),
  };
}

async function readBaseSchema(request: AxiosRequestConfig, id: string, send: Send): Promise<BaseSchemaResponse> {
  const [schema, base] = [await send<BaseSchemaResponse>(request),
    await send<BaseConfigResponse>({ method: "GET", url: `/bases/${encodeURIComponent(id)}/config` })];
  // Only what the Base itself writes: never a column discovered in the notes.
  const written = JSON.stringify(typeof base.yaml === "string" ? parseYaml(base.yaml) : base.json);
  return {
    ...schema,
    properties: schema.properties.filter(({ key }) =>
      written.includes(JSON.stringify(key).slice(1, -1).replace(/^(?:note|formula)\./u, ""))),
  };
}

async function noteLinks(request: AxiosRequestConfig, send: Send): Promise<NoteLinksResponse> {
  const body = request.data as NoteLinksRequest;
  const limit = body.limit;
  const answer = await send<NoteLinksResponse>({ ...request, data: { ...body, limit: LINKS_LIMIT } });
  // A link into a denied folder reads exactly like a link to a note that does not exist.
  const closed = new Map<string, number>();
  const outgoing = answer.outgoing.map(link => {
    if (link.resolution.status !== "resolved" || visible(link.resolution.targetPath)) return link;
    closed.set(link.linkPath, (closed.get(link.linkPath) ?? 0) + 1);
    return {
      ...link, resolution: { status: "unresolved" as const },
      subpathValidation: link.subpath ? { status: "unknown" as const, reason: "target_file_unavailable" as const } : link.subpathValidation,
    };
  });
  const unresolved = [...answer.unresolved, ...[...closed].map(([linkText, count]) => ({ linkText, count }))]
    .sort((left, right) => left.linkText < right.linkText ? -1 : left.linkText > right.linkText ? 1 : 0);
  const backlinks = answer.backlinks.filter(({ sourcePath }) => visible(sourcePath));
  const page = <T>(items: T[], more: boolean) => ({
    items: items.slice(0, limit),
    coverage: { total: items.length, returned: Math.min(items.length, limit), truncated: more || items.length > limit },
  });
  const pages = {
    unresolved: page(unresolved, answer.coverage.unresolved.truncated),
    backlinks: page(backlinks, answer.coverage.backlinks.truncated),
  };
  const known = answer.coverage.outgoing.available;
  return {
    ...answer,
    outgoing: outgoing.slice(0, limit), unresolved: pages.unresolved.items, backlinks: pages.backlinks.items,
    coverage: {
      outgoing: known ? {
        ...answer.coverage.outgoing, returned: Math.min(outgoing.length, limit),
        truncated: (answer.coverage.outgoing.total ?? 0) > limit,
      } : answer.coverage.outgoing,
      unresolved: known ? { available: true, ...pages.unresolved.coverage } : answer.coverage.unresolved,
      backlinks: { available: true, ...pages.backlinks.coverage },
    },
  };
}

/**
 * Obsidian would rewrite a closed note, or say that one links here. Refuse the
 * move or the deletion instead of describing it.
 */
async function neighbourhood<T>(request: AxiosRequestConfig, send: Send): Promise<T> {
  const body = request.data as Record<string, unknown>;
  const paths = [body.path, body.sourcePath, body.destinationPath].filter(value => value !== undefined);
  // A receipt is asked for by operation identifier: the journal has checked its paths, and the answer names none.
  if (paths.length === 0 && !String(request.url).endsWith("/status")) refuse();
  paths.forEach(assertAllowed);
  try {
    const answer = await send<T>(request);
    if (namesDeniedPath(answer, NEIGHBOUR_KEYS)) refuse();
    return answer;
  } catch (error) {
    if (!(error instanceof McpError) || error.details?.reasonCode !== "note_has_backlinks") throw error;
    const links = await noteLinks({
      method: "POST", url: `${ATOMIC}/notes/links`, data: { contractVersion: 1, path: body.path, limit: LINKS_LIMIT },
    }, send);
    if (links.backlinks.length === 0) refuse();
    throw error;
  }
}

/** Sends one REST request, or refuses it, and removes the denied folders from its answer. */
export async function guardObsidianRequest<T>(request: AxiosRequestConfig, send: Send): Promise<T> {
  const denied = deniedFolders();
  if (!denied.active) return send<T>(request);
  const { pathname } = new URL(String(request.url ?? ""), "http://127.0.0.1");
  const method = String(request.method ?? "GET").toUpperCase();
  if (NEUTRAL_ROUTES.has(pathname)) return send<T>(request);
  denied.assertLocated();

  if (pathname.startsWith("/vault/")) {
    const target = pathname.slice("/vault/".length);
    if (target) assertAllowed(target.replace(/\/$/u, ""));
    const answer = await send<T>(request);
    if (method !== "GET") return answer;
    if (target && !target.endsWith("/")) {
      if (!/note\+json/u.test(String(request.headers?.Accept)) || !answer || typeof answer !== "object") return answer;
      return Object.fromEntries(Object.entries(answer).filter(([key]) => NOTE_JSON_FIELDS.has(key))) as T;
    }
    const listing = answer as unknown as FileListResponse;
    const parent = decodeURIComponent(target);
    return { ...listing, files: listing.files.filter(name => visible(parent + name.replace(/\/$/u, ""))) } as T;
  }
  if (pathname === "/search/simple/")
    return (await send<SimpleSearchResult[]>(request)).filter(({ filename }) => visible(filename)) as T;
  if (pathname === "/bases" && method === "GET") {
    const answer = await send<BasesListResponse>(request);
    return { ...answer, bases: answer.bases.filter(base => visible(base.path) && visible(base.id)) } as T;
  }
  const data = request.data as Record<string, unknown> | undefined;
  if ((pathname === "/bases" && method === "POST") || BODY_PATH_ROUTES.has(pathname)) {
    assertAllowed(data?.path);
    return send<T>(request);
  }
  if (pathname === `${ATOMIC}/notes/links`) {
    assertAllowed(data?.path);
    return await noteLinks(request, send) as T;
  }
  if (/\/(?:native-note-move|note-delete)\/(?:preflight|apply|status)$/u.test(pathname) && pathname.startsWith(ATOMIC))
    return neighbourhood<T>(request, send);
  const base = /^(?:\/extensions\/obsidian-bases-bridge)?\/bases\/(.+)\/(schema|query|config|upsert)$/u.exec(pathname);
  if (base) {
    const id = decodeURIComponent(base[1]!);
    assertAllowed(id);
    if (base[2] === "query") return await queryBase(request, id, send) as T;
    if (base[2] === "schema") return await readBaseSchema(request, id, send) as T;
    if (base[2] === "upsert") {
      if (!Array.isArray(data?.operations)) refuse();
      for (const operation of data!.operations as Array<{ file?: unknown }>) assertAllowed(operation?.file);
    }
    return send<T>(request);
  }
  // `/active/` may be a closed note; `notes/inspect`, `engine/evaluate`, `/search/`, `/commands/`
  // and `/open/` compute on the whole vault or act on whatever Obsidian shows.
  throw new McpError(BaseErrorCode.FORBIDDEN, deniedFolderRefusal().message, { reasonCode: "denied_folder" });
}
