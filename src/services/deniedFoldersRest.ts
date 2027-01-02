import type { AxiosRequestConfig } from "axios";
import { parse as parseYaml } from "yaml";
import { deniedFolderRefusal, deniedFolders } from "./deniedFolders.js";
import { isHiddenVaultPath } from "./hiddenVaultPath.js";
import { isShortSeal, type NativeMovePreflightAnswer, type WaitingLink } from "./nativeNoteMoveContract.js";
import { linkPath, linkTargets } from "./operations/linkForms.js";
import { BaseErrorCode, McpError } from "../types-global/errors.js";
import type {
  BaseConfigResponse, BaseSchemaResponse, BasesListResponse,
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
  "notes/read", "notes/cas", "notes/prepare-date", "tasks/toggle-preview", "canvas/read", "canvas/cas",
  "note-create/preflight", "note-create/apply", "note-create/inspect",
  "canvas-create/preflight", "canvas-create/apply", "canvas-create/inspect",
  "base-create/preflight", "base-create/apply", "base-create/inspect",
].map(route => `${ATOMIC}/${route}`).concat(`${BASES}/atomic/bases/read`, `${BASES}/atomic/bases/cas`));
/** The bridge caps a links answer at this many entries per list. */
const LINKS_LIMIT = 1_000;

const refuse = (): never => { throw deniedFolderRefusal(); };

/** The bridges decode an identifier once more than the HTTP layer does. Each spelling is checked on the disk: a repeated one is not. */
function spellingsOf(value: string): Set<string> {
  const found = [value];
  for (let index = 0; index < 2; index += 1) {
    try { found.push(decodeURIComponent(found.at(-1)!)); } catch { break; }
  }
  return new Set(found);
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

const TOO_MANY = new Set(["move_neighborhood_limit", "move_reference_limit", "move_snapshot_byte_limit", "delete_backlink_limit"]);
/** An index with more links than one answer holds: its text says them all, and Obsidian where each leads. */
async function mayCiteClosed(path: unknown, send: Send): Promise<boolean> {
  try {
    const { content } = await send<{ content: string }>({ method: "POST", url: `${ATOMIC}/notes/read`, data: { contractVersion: 1, path } });
    const links = [...new Set(linkTargets(content).map(linkPath))].filter(Boolean);
    for (let at = 0; at < links.length; at += 200) {
      const asked = links.slice(at, at + 200);
      const { targets } = await send<{ targets: unknown[] }>({ method: "POST", url: `${ATOMIC}/notes/links/resolve`, data: { contractVersion: 1, path, links: asked } });
      if (targets.length !== asked.length || targets.some((target) => target !== null && !(typeof target === "string" && visible(target)))) return true;
    }
    return false;
  } catch { return true; }
}
/** More links than one answer holds, or no answer: nothing proves that none is closed. */
async function refuseIfLinkedWithClosed(path: unknown, send: Send): Promise<void> {
  const links = await send<NoteLinksResponse>({ method: "POST", url: `${ATOMIC}/notes/links`, data: { contractVersion: 1, path, limit: LINKS_LIMIT } }).catch(() => undefined);
  if (!links || links.coverage.backlinks.truncated || (links.coverage.outgoing.truncated && await mayCiteClosed(path, send)) || links.backlinks.some(({ sourcePath }) => !visible(sourcePath)) ||
    links.outgoing.some(({ resolution }) => resolution.status === "resolved" && !visible(resolution.targetPath))) refuse();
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
    const { notes, linked } = answer as Partial<NativeMovePreflightAnswer>;
    // A seal without its links says beside it where they lead: the same rule whatever the number of notes. Not said, not allowed.
    if (Array.isArray(notes) && isShortSeal(notes) && !(Array.isArray(linked) && linked.every(path => typeof path === "string" && visible(path)))) refuse();
    return answer;
  } catch (error) {
    // The file in the way of a move is named by the bridge in its refusal.
    if (error instanceof McpError && typeof error.details?.blockingPath === "string" && !visible(error.details.blockingPath)) refuse();
    // Too many files: a closed one may be among those counted, and the number would tell it. The same refusal then, whatever the total.
    if (error instanceof McpError && TOO_MANY.has(String(error.details?.reasonCode)))
      for (const path of new Set([body.sourcePath ?? body.path, error.details?.blockingPath ?? body.sourcePath ?? body.path])) await refuseIfLinkedWithClosed(path, send);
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
  if (pathname === `${ATOMIC}/notes/links/resolve`) {
    // Asked by undo about the links of an open note. One that leads to a closed note reads like one that leads nowhere.
    assertAllowed(data?.path);
    const answer = await send<{ targets?: unknown }>(request);
    return (Array.isArray(answer?.targets)
      ? { ...answer, targets: answer.targets.map(target => typeof target === "string" && !visible(target) ? null : target) } : answer) as T;
  }
  if (pathname === `${ATOMIC}/notes/links`) {
    assertAllowed(data?.path);
    return await noteLinks(request, send) as T;
  }
  if (/\/(?:native-note-move|note-delete)\/(?:preflight|apply|status)$/u.test(pathname) && pathname.startsWith(ATOMIC))
    return neighbourhood<T>(request, send);
  if (pathname === `${ATOMIC}/native-note-move/waiting`) {
    // A closed file with a link to this name only counts: a batch that would have it rewritten is refused.
    assertAllowed(data?.destinationPath);
    const answer = await send<{ links: WaitingLink[] }>(request);
    return { ...answer, links: answer.links.map(link => link.path !== null && visible(link.path) ? link : { ...link, path: null }) } as T;
  }
  const base = /^(?:\/extensions\/obsidian-bases-bridge)?\/bases\/(.+)\/(schema|config|upsert)$/u.exec(pathname);
  if (base) {
    const id = decodeURIComponent(base[1]!);
    assertAllowed(id);
    if (base[2] === "schema") return await readBaseSchema(request, id, send) as T;
    if (base[2] === "upsert") {
      if (!Array.isArray(data?.operations)) refuse();
      for (const operation of data!.operations as Array<{ file?: unknown }>) assertAllowed(operation?.file);
    }
    return send<T>(request);
  }
  // `/active/` may be a closed note; `notes/inspect`, `/search/`, `/commands/` and `/open/` compute on the
  // whole vault or act on whatever Obsidian shows. So do `/bases/…/query` and `engine/evaluate`: the filters,
  // formulas and sorts of a Base run on the closed notes before any row could be removed, and a Base can
  // write what it read there in an open row, a warning or a count. Reading its text cannot prevent that.
  throw new McpError(BaseErrorCode.FORBIDDEN, deniedFolderRefusal().message, { reasonCode: "denied_folder" });
}
