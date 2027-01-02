// Evaluates Base formulas with Obsidian's own Bases engine.
//
// Obsidian exposes no public API that evaluates a Base. Its core CLI handler
// `base:query` (registered by the Bases core plugin in `app.cli.handlers`)
// parses a Base from text, applies its global filters and evaluates the columns
// of one view. This module feeds that handler a candidate text built from the
// stored Base (or from caller-supplied YAML) by intercepting exactly one
// `app.vault.cachedRead()` call for the target path. Nothing is written.

/** Earliest Obsidian version on which this path was proven live. */
export const ENGINE_MIN_OBSIDIAN_VERSION = "1.15.0";

const ENGINE_HANDLER_ID = "base:query";
const PROBE_PREFIX = "__oobb_";
const PROBE_VIEW_NAME = "__oobb_engine_probe";
const MAX_SAMPLES = 3;
/**
 * The engine runs on Obsidian's main thread and computes a formula only for
 * the rows a view keeps, so every call bounds its rows. A formula check reads
 * the first rows selected by the global filters: a syntax error or an unknown
 * function fails on any row. Measured on 8,000 linked notes with
 * `file.backlinks` formulas: all rows 15.9 s (Obsidian blocked throughout),
 * 200 rows 0.4 s.
 */
export const ENGINE_SAMPLE_ROWS = 100;
/**
 * Rows whose formula values are computed per engine call by a query. The
 * call restricts the probe view to these paths, a check the engine runs on
 * every row of the Base: smaller chunks keep each call short.
 */
export const ENGINE_VALUE_CHUNK_ROWS = 100;
/** The same when a formula of the Base reads backlinks: each one reads the links of the whole vault, for each row. */
const BACKLINK_CHUNK_ROWS = 20;
/** Most rows a request filter or sort on `formula.*` computes; past it, it is not evaluated. */
export const ENGINE_MAX_FORMULA_FILTER_ROWS = 1000;
/**
 * Obsidian compares each new group with all those already made. On 9,000 notes, 9,000 groups took 2.5 s, during
 * which it does not answer; 2,000 take about 0.15 s. Past it, the rows come without their groups.
 */
export const ENGINE_MAX_GROUPS = 2000;
/** Past this number of files, no group or hidden sort on `file.backlinks`, even read in advance (see `readBacklinks`). */
export const ENGINE_MAX_BACKLINK_ROWS = 1000;
/** The same for a formula that reads the backlinks of another file: each one reads the links of the whole vault. */
export const ENGINE_MAX_OTHER_BACKLINK_ROWS = 100;
/** Items given of a list, in a cell or in the title of a group: a note can be linked from hundreds of others. */
export const MAX_LIST_ITEMS = 20;
/** Characters given of the title of a group, which each of its rows repeats. */
const MAX_TITLE_LENGTH = 200;
const PARSED_MARKER = "PARSED";
const CANARY_OK_PREFIX = "oobb-canary:";
// A known-good formula (string concatenation over a row field) and a formula
// that always parses but fails at evaluation (unknown global function).
const CANARY_OK_FORMULA = `"${CANARY_OK_PREFIX}" + file.name`;
const CANARY_BAD_FORMULA = "oobbCanaryMissingFunction()";

export class EngineRequestError extends Error {}

class EngineUnavailable extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

export function unavailableEvaluation(reason) {
  return { available: false, reason, formulas: {} };
}

/** Compares dotted numeric versions; non-numeric parts count as 0. */
export function compareVersions(a, b) {
  const pa = String(a ?? "").split(".");
  const pb = String(b ?? "").split(".");
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = Number.parseInt(pa[i] ?? "0", 10) || 0;
    const y = Number.parseInt(pb[i] ?? "0", 10) || 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/** Validates the HTTP body; throws EngineRequestError when malformed. */
export function parseEvaluateRequest(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new EngineRequestError("A JSON object body is required.");
  }
  const rawPath = body.path;
  if (typeof rawPath !== "string" || rawPath.trim() === "") {
    throw new EngineRequestError("path must be a non-empty string.");
  }
  if (body.yaml !== undefined && typeof body.yaml !== "string") {
    throw new EngineRequestError("yaml must be a string when provided.");
  }
  if (
    body.formulas !== undefined &&
    (!Array.isArray(body.formulas) ||
      body.formulas.some((name) => typeof name !== "string" || name === ""))
  ) {
    throw new EngineRequestError(
      "formulas must be an array of non-empty strings when provided.",
    );
  }
  return {
    path: rawPath.replace(/\\/g, "/"),
    yaml: body.yaml,
    formulas: body.formulas ? Array.from(new Set(body.formulas)) : undefined,
  };
}

// Engine calls share one vault method; serialize them so an interception is
// never installed while another one is active.
let engineQueue = Promise.resolve();

function runExclusive(task) {
  const run = engineQueue.then(task, task);
  engineQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/**
 * Calls `handler(args)` while `vault.cachedRead(file)` returns `text` exactly
 * once, for `path` only. The original method is restored in `finally`, even
 * when the handler throws.
 */
export async function withOneShotCachedRead(vault, path, text, call) {
  const hadOwn = Object.prototype.hasOwnProperty.call(vault, "cachedRead");
  const original = vault.cachedRead;
  let pending = true;
  const interceptor = function (file, ...rest) {
    if (pending && file && file.path === path) {
      pending = false;
      return Promise.resolve(text);
    }
    return original.call(this, file, ...rest);
  };
  vault.cachedRead = interceptor;
  try {
    return await call();
  } finally {
    pending = false;
    if (vault.cachedRead === interceptor) {
      if (hadOwn) vault.cachedRead = original;
      else delete vault.cachedRead;
    }
  }
}

/**
 * The handler looks at `getMarkdownFiles()` only, when a view on screen looks at every file. Gives it every file
 * during its call, so that the sort, the limit and the groups are those of the screen; the caller then keeps the
 * notes. The handler waits once, for the intercepted read: nothing else of Obsidian runs meanwhile but promises
 * already settled.
 */
async function withAllFiles(vault, call) {
  const original = vault.getMarkdownFiles;
  if (typeof original !== "function" || typeof vault.getFiles !== "function") return call();
  const hadOwn = Object.hasOwn(vault, "getMarkdownFiles");
  const everyFile = () => vault.getFiles();
  vault.getMarkdownFiles = everyFile;
  try {
    return await call();
  } finally {
    if (vault.getMarkdownFiles === everyFile) {
      if (hadOwn) vault.getMarkdownFiles = original;
      else delete vault.getMarkdownFiles;
    }
  }
}

function clonePlain(value) {
  return JSON.parse(JSON.stringify(value));
}

function freshName(taken, base) {
  let name = base;
  while (taken.has(name)) name = `${name}_`;
  taken.add(name);
  return name;
}

/**
 * Builds the candidate Base: the original document plus probe formulas and one
 * probe table view. Without `baseView` the probe view has no view filters and
 * no limit, so the engine evaluates the formulas on every row selected by the
 * global filters. With `baseView`, the probe view keeps that view's filters,
 * sort and limit, so the engine selects exactly the rows of that view. Each
 * probe column gets a unique display name because the handler keys rows by
 * display name.
 */
export function buildProbeCandidate(
  doc,
  formulaNames,
  { parseProbes = true, baseView = null, limit = undefined, onlyPaths = undefined, errorCanary = true } = {},
) {
  const candidate = clonePlain(doc);
  if (candidate.formulas === undefined || candidate.formulas === null) {
    candidate.formulas = {};
  }
  if (typeof candidate.formulas !== "object" || Array.isArray(candidate.formulas)) {
    throw new EngineUnavailable("invalid_yaml");
  }
  if (candidate.properties === undefined || candidate.properties === null) {
    candidate.properties = {};
  }
  if (typeof candidate.properties !== "object" || Array.isArray(candidate.properties)) {
    throw new EngineUnavailable("invalid_yaml");
  }
  if (candidate.views === undefined || candidate.views === null) {
    candidate.views = [];
  }
  if (!Array.isArray(candidate.views)) {
    throw new EngineUnavailable("invalid_yaml");
  }

  const taken = new Set(Object.keys(candidate.formulas));
  const columns = [];
  const order = [];
  const addColumn = (formulaName, kind, target) => {
    const propertyId = `formula.${formulaName}`;
    const display = freshName(
      new Set(columns.map((column) => column.display)),
      `${PROBE_PREFIX}${kind}_${columns.length}`,
    );
    const existing = candidate.properties[propertyId];
    candidate.properties[propertyId] = {
      ...(existing && typeof existing === "object" && !Array.isArray(existing)
        ? existing
        : {}),
      displayName: display,
    };
    order.push(propertyId);
    columns.push({ kind, target, display });
  };

  formulaNames.forEach((name, index) => {
    const expression = candidate.formulas[name];
    addColumn(name, "value", name);
    if (!parseProbes) return;
    const probe = freshName(taken, `${PROBE_PREFIX}parse_${index}`);
    // Obsidian parses an empty formula as a valid empty node (value null), but
    // `if(false, , ...)` does not parse: probe it with the bare marker instead.
    candidate.formulas[probe] =
      expression.trim() === ""
        ? `"${PARSED_MARKER}"`
        : `if(false, ${expression}, "${PARSED_MARKER}")`;
    addColumn(probe, "parse", name);
  });
  const ok = freshName(taken, `${PROBE_PREFIX}canary_ok`);
  candidate.formulas[ok] = CANARY_OK_FORMULA;
  addColumn(ok, "canary_ok", null);
  if (errorCanary) {
    const bad = freshName(taken, `${PROBE_PREFIX}canary_bad`);
    candidate.formulas[bad] = CANARY_BAD_FORMULA;
    addColumn(bad, "canary_bad", null);
  }

  const viewNames = new Set(
    candidate.views.map((view) => (view && typeof view === "object" ? view.name : undefined)),
  );
  const viewName = freshName(viewNames, PROBE_VIEW_NAME);
  const inherited = {};
  if (baseView && typeof baseView === "object" && !Array.isArray(baseView)) {
    for (const [key, value] of Object.entries(clonePlain(baseView))) {
      if (key !== "name" && key !== "order" && key !== "type") inherited[key] = value;
    }
  }
  if (baseView && Array.isArray(baseView.sort)) {
    // The handler applies a stored sort only when its property is in the view's
    // order; `followScreenSort` covers the others. Keep exactly those columns alongside the canaries. Give them
    // private JSON labels so a column label cannot replace "path" or a canary.
    const normalizeColumn = (property) => property === "file" ? "file.file" :
      /^(?:file|note|formula)\./u.test(property) ? property : "note." + property;
    const visible = new Set((Array.isArray(baseView.order) ? baseView.order : ["file.name"])
      .filter(property => typeof property === "string")
      .map(normalizeColumn));
    for (const [index, item] of baseView.sort.entries()) {
      if (!item || (item.direction !== "ASC" && item.direction !== "DESC")) continue;
      const property = item.column || item.property;
      if (typeof property !== "string" || !property) continue;
      const normalized = normalizeColumn(property);
      if (!visible.has(normalized) || order.includes(normalized)) continue;
      const propertyConfig = candidate.properties[normalized];
      if (propertyConfig != null && typeof propertyConfig !== "object") {
        throw new EngineUnavailable("invalid_yaml");
      }
      order.push(normalized);
      candidate.properties[normalized] = {
        ...propertyConfig,
        displayName: PROBE_PREFIX + "sort_" + index,
      };
    }
  }
  const view = { ...inherited, type: "table", name: viewName, order };
  if (Array.isArray(onlyPaths)) {
    // Restrict the probe to rows already selected, so formulas are computed
    // for those rows only.
    view.filters = { and: [`[${onlyPaths.map((p) => JSON.stringify(p)).join(", ")}].contains(file.path)`] };
  }
  if (Number.isInteger(limit) && limit > 0) {
    const inheritedLimit = Number.isInteger(view.limit) && view.limit > 0 ? view.limit : Infinity;
    view.limit = Math.min(inheritedLimit, limit);
  }
  candidate.views.push(view);
  return { candidate, columns, viewName };
}

function isErrorValue(value) {
  return typeof value === "string" && value.startsWith("Error:");
}

function isNullValue(value) {
  return value === null || value === undefined || value === "";
}

/** Status precedence: syntax_error > runtime_error > all_null > ok. */
export function classifyFormula(rows, valueKey, parseKey) {
  const total = rows.length;
  if (total === 0) {
    return { status: "not_evaluated", rows: 0, errorRows: 0, nullRows: 0, samples: [] };
  }
  let errorRows = 0;
  let nullRows = 0;
  let parsed = true;
  const samples = [];
  for (const row of rows) {
    const value = row[valueKey];
    if (row[parseKey] !== PARSED_MARKER) parsed = false;
    if (isErrorValue(value)) {
      errorRows++;
      if (samples.length < MAX_SAMPLES) {
        samples.push({ path: String(row.path ?? ""), message: value });
      }
    } else if (isNullValue(value)) {
      nullRows++;
    }
  }
  let status = "ok";
  if (!parsed) status = "syntax_error";
  else if (errorRows > 0) status = "runtime_error";
  else if (nullRows === total) status = "all_null";
  return { status, rows: total, errorRows, nullRows, samples };
}

/** True when every row proves a working engine: good canary ok, bad canary error when the probe has it. */
export function canaryHolds(rows, okKey, badKey) {
  if (rows.length === 0) return false;
  return rows.every(
    (row) =>
      typeof row[okKey] === "string" &&
      row[okKey].startsWith(CANARY_OK_PREFIX) &&
      (badKey === undefined || isErrorValue(row[badKey])),
  );
}

function classifyHandlerFailure(error) {
  const message =
    typeof error === "string"
      ? error
      : typeof error?.message === "string"
        ? error.message
        : "";
  if (message.startsWith("Base file not found") || message.startsWith("Not a base file")) {
    return "base_not_found";
  }
  if (message.startsWith("Failed to parse base file")) return "invalid_yaml";
  return "engine_unavailable";
}

async function runProbeQuery(engine, path, candidateText, viewName) {
  let output;
  try {
    const call = () => withOneShotCachedRead(engine.vault, path, candidateText, () =>
      engine.handler({ path, view: viewName, format: "json" }),
    );
    output = await (engine.allFiles ? withAllFiles(engine.vault, call) : call());
  } catch (error) {
    throw new EngineUnavailable(classifyHandlerFailure(error));
  }
  let rows;
  try {
    rows = JSON.parse(String(output));
  } catch {
    throw new EngineUnavailable("engine_unavailable");
  }
  if (!Array.isArray(rows) || rows.some((row) => !row || typeof row !== "object")) {
    throw new EngineUnavailable("engine_unavailable");
  }
  return rows;
}

function columnKey(columns, kind, target) {
  return columns.find((column) => column.kind === kind && column.target === target)?.display;
}

/** Locates the native engine pieces; throws EngineUnavailable when absent. */
export function resolveEngine(app, obsidianVersion) {
  if (
    typeof obsidianVersion !== "string" ||
    compareVersions(obsidianVersion, ENGINE_MIN_OBSIDIAN_VERSION) < 0
  ) {
    throw new EngineUnavailable("unsupported_obsidian");
  }
  let handler;
  try {
    handler = app?.cli?.handlers?.get?.(ENGINE_HANDLER_ID)?.handler;
  } catch {
    handler = undefined;
  }
  const vault = app?.vault;
  if (
    typeof handler !== "function" ||
    !vault ||
    typeof vault.cachedRead !== "function"
  ) {
    throw new EngineUnavailable("engine_unavailable");
  }
  return { handler, vault };
}

/**
 * Evaluates formulas of a Base with Obsidian's engine.
 *
 * deps: { app, parseYaml, stringifyYaml, obsidianVersion }
 * request: result of parseEvaluateRequest().
 */
export function evaluateBaseFormulas(deps, request) {
  return runExclusive(() => evaluateUnlocked(deps, request));
}

async function evaluateUnlocked(deps, request) {
  try {
    return await evaluateOrThrow(deps, request);
  } catch (error) {
    if (error instanceof EngineUnavailable) return unavailableEvaluation(error.reason);
    return unavailableEvaluation("engine_unavailable");
  }
}

function resolveBaseFile(engine, path) {
  const file = engine.vault.getFileByPath?.(path) ?? engine.vault.getAbstractFileByPath?.(path);
  // The native handler resolves the Base through the vault index, so the file
  // must exist even when a candidate YAML is supplied.
  if (!file || file.extension !== "base") throw new EngineUnavailable("base_not_found");
  return file;
}

function parseBaseDocument(parseYaml, sourceText) {
  let doc;
  try {
    doc = sourceText.trim() === "" ? {} : parseYaml(sourceText);
  } catch {
    throw new EngineUnavailable("invalid_yaml");
  }
  if (doc === null || doc === undefined) doc = {};
  if (typeof doc !== "object" || Array.isArray(doc)) {
    throw new EngineUnavailable("invalid_yaml");
  }
  return doc;
}

function declaredFormulas(doc) {
  return doc.formulas && typeof doc.formulas === "object" && !Array.isArray(doc.formulas)
    ? doc.formulas
    : {};
}

/** Engines already seen to report a formula that fails, for the probes that do not ask it of each row. */
const provenEngines = new WeakSet();

/**
 * Runs one probe candidate through the engine and proves the engine with the
 * canaries. A failing formula takes Obsidian longer than all the rest: a probe
 * without it (`errorCanary: false`) has it run once per engine, on one row. When the probe selects no row, the canary runs on a canary-only
 * Base (no filters, one row) so an empty answer is never unverified.
 */
async function runVerifiedProbe(engine, path, stringifyYaml, probe) {
  let rows;
  try {
    rows = await runProbeQuery(engine, path, stringifyYaml(probe.candidate), probe.viewName);
  } catch (error) {
    // The native parser throws plain Errors on Base schema errors (bad view,
    // filters, summaries...). If a canary-only Base still runs, the engine is
    // fine and the candidate is what Obsidian rejected.
    if (
      error instanceof EngineUnavailable &&
      error.reason === "engine_unavailable" &&
      (await canaryOnlyHolds(engine, path, stringifyYaml))
    ) {
      throw new EngineUnavailable("invalid_yaml");
    }
    throw error;
  }
  if (rows.length > 0) {
    const okKey = columnKey(probe.columns, "canary_ok", null);
    const badKey = columnKey(probe.columns, "canary_bad", null);
    if (!canaryHolds(rows, okKey, badKey)) throw new EngineUnavailable("canary_failed");
    if (badKey === undefined && !provenEngines.has(engine.handler)) {
      if (!(await canaryOnlyHolds(engine, path, stringifyYaml))) throw new EngineUnavailable("canary_failed");
      provenEngines.add(engine.handler);
    }
    return rows;
  }
  if (!(await canaryOnlyHolds(engine, path, stringifyYaml))) {
    throw new EngineUnavailable("canary_failed");
  }
  return rows;
}

/** Runs a canary-only Base (one row, no filters); true when the engine holds. */
async function canaryOnlyHolds(engine, path, stringifyYaml) {
  const canaryOnly = buildProbeCandidate({}, []);
  canaryOnly.candidate.views[0].limit = 1;
  let rows;
  try {
    rows = await runProbeQuery(
      engine,
      path,
      stringifyYaml(canaryOnly.candidate),
      canaryOnly.viewName,
    );
  } catch {
    return false;
  }
  return canaryHolds(
    rows,
    columnKey(canaryOnly.columns, "canary_ok", null),
    columnKey(canaryOnly.columns, "canary_bad", null),
  );
}

/**
 * Runs `call` and returns with its answer the object Obsidian built for the view `viewName`. The handler answers in
 * text, but makes its rows with the public class `BasesQueryResult`, the one Obsidian's own views show: their groups
 * are on that object. Every other view goes through untouched, and the class is restored even when `call` throws.
 * Without the class, or the step where it sorts its rows, the answer comes alone.
 */
async function withViewResult(Result, viewName, beforeSort, call) {
  const prototype = Result?.prototype;
  const applySort = prototype?.applySort;
  if (typeof applySort !== "function") return { rows: await call() };
  let result;
  const observer = function (...args) {
    if (this.config?.name === viewName && !result) {
      result = this;
      beforeSort(this, args[0]);
    }
    return applySort.apply(this, args);
  };
  prototype.applySort = observer;
  let rows;
  try {
    rows = await call();
  } finally {
    if (prototype.applySort === observer) prototype.applySort = applySort;
  }
  // The object is the one behind the answer only when it holds the same rows, in the same order.
  const same = Array.isArray(result?.data) && result.data.length === rows.length &&
    rows.every((row, index) => row.path === result.data[index]?.file?.path);
  return { rows, result: same ? result : undefined };
}

const OWN_BACKLINKS = /(?<![\w.)\]])file\.backlinks\b/giu;

/** Whether reading this property makes Obsidian look for backlinks: of the row itself, or of another file. */
function backlinksRead(property, formulas) {
  if (/^file\.backlinks$/iu.test(property)) return "own";
  if (!property.startsWith("formula.")) return undefined;
  // This formula and, from one to the next, those whose name it contains.
  const names = [property.slice("formula.".length)];
  for (const name of names) {
    names.push(...Object.keys(formulas).filter((other) => !names.includes(other) && String(formulas[name]).includes(other)));
  }
  const texts = names.map((name) => String(formulas[name])).filter((text) => /backlinks/iu.test(text));
  if (texts.length === 0) return undefined;
  return texts.every((text) => !/backlinks/iu.test(text.replace(OWN_BACKLINKS, ""))) ? "own" : "other";
}

function tooManyBacklinks(property, rows, formulas) {
  const read = backlinksRead(property, formulas);
  return read !== undefined && rows > (read === "own" ? ENGINE_MAX_BACKLINK_ROWS : ENGINE_MAX_OTHER_BACKLINK_ROWS);
}

/**
 * For the backlinks of one row, Obsidian reads the links of every note: 1.5 ms on 9,000 notes, during which it does
 * not answer. This reads the links once, then has Obsidian make the list of each row from the notes that link to it
 * only, in its own order. The list stays on the entry. All in one go: nothing else sees the reduced links.
 */
function readBacklinks(app, entries) {
  const cache = app.metadataCache;
  const links = cache?.resolvedLinks;
  if (!links || typeof links !== "object") return;
  const sources = new Map(entries.map((entry) => [entry.file.path, {}]));
  for (const source of Object.keys(links)) {
    for (const target of Object.keys(links[source])) {
      const own = sources.get(target);
      if (own) own[source] = links[source];
    }
  }
  try {
    for (const entry of entries) {
      cache.resolvedLinks = sources.get(entry.file.path);
      entry.getValue("file.backlinks");
    }
  } finally {
    cache.resolvedLinks = links;
  }
}

/**
 * The handler sorts by the columns of a view, and by them only. Its screen sorts by the properties it knows, shown or
 * not: the file ones, the formulas, and those a note of the view has, under the name Obsidian keeps for them. It skips
 * any other, even a shown column. This gives the sort of the view the properties its screen knows.
 * Returns true when the view has such a sort and it is now followed, false when Obsidian does not allow it.
 */
function followScreenSort(app, result, entries, formulas) {
  const sorted = result.config.getSort().map(({ property }) => property);
  const hidden = sorted.filter((property) => !result.allProperties.includes(property));
  if (hidden.some((property) => tooManyBacklinks(property, entries.length, formulas))) return false;
  if (sorted.some((property) => backlinksRead(property, formulas))) readBacklinks(app, entries);
  const followed = hidden.length > 0 ? true : undefined;
  const fileProperties = entries[0]?.constructor.FILE_PROPERTIES ?? [];
  if (entries.length > 0 && fileProperties.length === 0) return followed && false;
  const known = (property) => {
    const dot = property.indexOf("."), name = property.slice(dot + 1);
    if (property.startsWith("file.")) return fileProperties.includes(property);
    if (property.startsWith("formula.")) return Object.hasOwn(formulas, name);
    return app.metadataTypeManager.getPropertyInfo(name).name === name &&
      entries.some((entry) => entry.getPropertyKeys().some((key) => key.toLowerCase() === name.toLowerCase()));
  };
  const shown = result.allProperties.filter((property) => !sorted.includes(property));
  result.allProperties = [...shown, ...[...new Set(sorted)].filter(known)];
  return followed;
}

/** The first items of a list of Obsidian, in its text, and how many it has; undefined for any other value. */
function listItems(value) {
  if (typeof value?.length !== "function" || typeof value.get !== "function") return undefined;
  const total = value.length();
  return { total, items: Array.from({ length: Math.min(total, MAX_LIST_ITEMS) }, (_, index) => String(value.get(index))) };
}

/** The title of a group, in Obsidian's text. A longer one is cut; `cuts` counts the same ones, numbered from the second. */
function groupTitle(key, cuts) {
  const list = listItems(key);
  const text = list && list.total > list.items.length ? list.items.join(", ") : key.toString();
  if (text.length <= MAX_TITLE_LENGTH && !(list?.total > list?.items.length)) return text;
  const title = `${text.slice(0, MAX_TITLE_LENGTH).replace(/[\uD800-\uDBFF]$/u, "")}… (${list ? `${list.total} items` : `${text.length} characters`} in all)`;
  const same = (cuts.get(title) ?? 0) + 1;
  cuts.set(title, same);
  return same === 1 ? title : `${title} [${same}]`;
}

/**
 * What a `file.*` column of this entry shows, in Obsidian's text: a list as an array of texts, null when empty.
 * undefined when Obsidian cannot give it. A longer list is cut, and its length put in `truncated`.
 */
function cellText(entry, column, truncated) {
  try {
    const value = entry.getValue(column);
    if (value === null || value === undefined) return null;
    const list = listItems(value);
    if (list) {
      if (list.total > list.items.length) truncated[column] = list.total;
      return list.items;
    }
    const text = String(value);
    // Obsidian writes an absent value "null"; the text "null" is a value like another.
    return text === "null" && !value.isTruthy() ? null : text;
  } catch {
    return undefined;
  }
}

/** The groups of a view as its screen shows them, each with its rows in order; undefined when Obsidian does not give them. */
function screenGroups(app, result, type, formulas) {
  const { groupBy, groupOrder } = result?.config ?? {};
  if (!groupBy || tooManyBacklinks(groupBy.property, result.data.length, formulas)) return undefined;
  try {
    if (backlinksRead(groupBy.property, formulas)) readBacklinks(app, result.data);
    if (new Set(result.data.map((entry) => String(entry.getValue(groupBy.property)))).size > ENGINE_MAX_GROUPS) return undefined;
    const cuts = new Map();
    const groups = result.groupedData.map((group) => ({
      key: group.hasKey() ? groupTitle(group.key, cuts) : null,
      paths: group.entries.map((entry) => entry.file.path),
    }));
    if (groups.reduce((sum, group) => sum + group.paths.length, 0) !== result.data.length) return undefined;
    // A board puts the notes without a value first, unless its columns were arranged by hand.
    if (type === "kanban" && !groupOrder) groups.sort((a, b) => Number(b.key === null) - Number(a.key === null));
    return { order: groupOrder ? "manual" : String(groupBy.direction), list: groups };
  } catch {
    return undefined;
  }
}

/** The `file.*` columns of these entries: `values`, and the full length of the lists cut in `truncated`. */
function readCells(app, entries, columns) {
  const known = entries.filter(Boolean);
  try {
    if (columns.includes("file.backlinks")) readBacklinks(app, known);
  } catch {
    // Each cell is then read on its own, or left out.
  }
  return entries.map((entry) => {
    const truncated = {};
    return { values: entry ? Object.fromEntries(columns.map((column) => [column, cellText(entry, column, truncated)])) : {}, truncated };
  });
}

function engineFailure(error) {
  return {
    available: false,
    reason: error instanceof EngineUnavailable ? error.reason : "engine_unavailable",
  };
}

function prepareQuery(deps, path, text) {
  const engine = resolveEngine(deps.app, deps.obsidianVersion);
  resolveBaseFile(engine, path);
  const doc = parseBaseDocument(deps.parseYaml, text);
  const declared = declaredFormulas(doc);
  const names = Object.keys(declared);
  if (names.some((name) => typeof declared[name] !== "string")) {
    throw new EngineUnavailable("invalid_yaml");
  }
  return { engine, doc, names };
}

/**
 * Selects the rows of one view of a stored Base with Obsidian's engine,
 * without computing any formula column: the paths in the engine's order.
 *
 * The engine applies the Base's global filters and the view's filters, sort
 * and limit; a formula the view filters or sorts on is computed by the engine
 * as when Obsidian shows the view. `text` must be the exact stored bytes the
 * caller read, so any proof derived from them describes what the engine
 * selected. `viewIndex` is the index of the view in `views`; a negative or
 * missing index means no view (global filters only, no limit).
 *
 * Returns { available: true, formulas: string[], paths: string[], otherFiles, cells, groups?, hiddenSort? } or
 * { available: false, reason }. `groups` is there when the view has groups and
 * Obsidian gives them: { order, list: [{ key: string | null, paths }] }.
 * `paths` holds the notes of the view, in the order and within the limit of the
 * screen; `otherFiles` is the number of other files the screen shows with them.
 * `hiddenSort: true` says that the view sorts by a property it does not show,
 * and that the rows follow it.
 * `cells(indexes, columns)` reads `file.*` columns of these rows, and only then
 * makes Obsidian compute them.
 */
export function selectBaseViewRowsWithEngine(deps, { path, text, viewIndex }) {
  return runExclusive(async () => {
    try {
      const { engine, doc, names } = prepareQuery(deps, path, text);
      const formulas = declaredFormulas(doc);
      const views = Array.isArray(doc.views) ? doc.views : [];
      const baseView =
        Number.isInteger(viewIndex) && viewIndex >= 0 ? (views[viewIndex] ?? null) : null;
      const probe = buildProbeCandidate(doc, [], { parseProbes: false, baseView, errorCanary: false });
      let hiddenSort;
      const beforeSort = (view, entries) => {
        try {
          hiddenSort = followScreenSort(deps.app, view, entries, formulas);
        } catch {
          hiddenSort = false;
        }
      };
      const { rows, result } = await withViewResult(deps.BasesQueryResult, probe.viewName, beforeSort, () =>
        runVerifiedProbe({ ...engine, allFiles: true }, path, deps.stringifyYaml, probe));
      const shown = rows.map((row) => String(row.path ?? ""));
      const notes = shown.flatMap((file, index) => (/\.md$/iu.test(file) ? [index] : []));
      return {
        available: true,
        formulas: names,
        paths: notes.map((index) => shown[index]),
        otherFiles: shown.length - notes.length,
        cells: (indexes, columns) => readCells(deps.app, indexes.map((index) => result?.data[notes[index]]), columns),
        groups: screenGroups(deps.app, result, baseView?.type, formulas),
        hiddenSort: result ? hiddenSort : undefined,
      };
    } catch (error) {
      return engineFailure(error);
    }
  });
}

/**
 * Computes every formula of a stored Base for the given rows only, in chunks
 * of ENGINE_VALUE_CHUNK_ROWS rows, or BACKLINK_CHUNK_ROWS when one reads
 * backlinks. Each chunk is one engine call, and Obsidian handles its own work between chunks, so it is never blocked for more than
 * one chunk.
 *
 * Returns { available: true, values: Map<path, { [formula]: string | null }> }
 * or { available: false, reason }. Values are the engine's text rendering of
 * each cell, null when empty. A path the engine does not return is absent.
 */
export async function evaluateRowsWithEngine(deps, { path, text, paths }) {
  const values = new Map();
  const unique = Array.from(new Set(paths));
  let size = ENGINE_VALUE_CHUNK_ROWS;
  try {
    const formulas = Object.values(declaredFormulas(parseBaseDocument(deps.parseYaml, text)));
    if (formulas.some((formula) => /backlinks/iu.test(formula))) size = BACKLINK_CHUNK_ROWS;
  } catch {
    // The first call below reports a Base that cannot be read.
  }
  for (let start = 0; start < unique.length; start += size) {
    if (start > 0) await new Promise((resolve) => setTimeout(resolve, 0));
    const chunk = unique.slice(start, start + size);
    const result = await runExclusive(async () => {
      try {
        const { engine, doc, names } = prepareQuery(deps, path, text);
        if (names.length === 0) return { available: true, rows: [], names };
        const probe = buildProbeCandidate(doc, names, { parseProbes: false, onlyPaths: chunk });
        const rows = await runVerifiedProbe(engine, path, deps.stringifyYaml, probe);
        return { available: true, rows, names, columns: probe.columns };
      } catch (error) {
        return engineFailure(error);
      }
    });
    if (!result.available) return result;
    if (result.names.length === 0) {
      for (const p of chunk) values.set(p, {});
      continue;
    }
    for (const row of result.rows) {
      const rowValues = {};
      for (const name of result.names) {
        const value = row[columnKey(result.columns, "value", name)];
        rowValues[name] = isNullValue(value) ? null : value;
      }
      values.set(String(row.path ?? ""), rowValues);
    }
  }
  return { available: true, values };
}

async function evaluateOrThrow({ app, parseYaml, stringifyYaml, obsidianVersion }, request) {
  const engine = resolveEngine(app, obsidianVersion);
  const { path } = request;
  const file = resolveBaseFile(engine, path);
  const doc = parseBaseDocument(parseYaml, request.yaml ?? (await engine.vault.read(file)));
  const declared = declaredFormulas(doc);
  // Obsidian rejects the whole Base when any formula is not a string, even an
  // unrequested one.
  if (Object.values(declared).some((expression) => typeof expression !== "string")) {
    throw new EngineUnavailable("invalid_yaml");
  }
  const requested = request.formulas ?? Object.keys(declared);
  const warnings = [];
  const evaluable = [];
  const formulas = {};
  for (const name of requested) {
    if (!Object.prototype.hasOwnProperty.call(declared, name)) {
      warnings.push(`formula_not_found:${name}`);
      formulas[name] = { status: "not_evaluated", rows: 0, errorRows: 0, nullRows: 0, samples: [] };
      continue;
    }
    evaluable.push(name);
  }

  // Only the canaries need computing without formulas: one row is enough.
  const rowLimit = evaluable.length === 0 ? 1 : ENGINE_SAMPLE_ROWS;
  const probe = buildProbeCandidate(doc, evaluable, { limit: rowLimit });
  const rows = await runVerifiedProbe(engine, path, stringifyYaml, probe);

  for (const name of evaluable) {
    formulas[name] = classifyFormula(
      rows,
      columnKey(probe.columns, "value", name),
      columnKey(probe.columns, "parse", name),
    );
  }
  return {
    available: true,
    engine: "obsidian",
    obsidianVersion,
    canary: { ok: true },
    // Formulas were evaluated on at most this many rows (the first rows the
    // global filters select); `rows` of each formula says how many.
    rowLimit,
    formulas,
    warnings,
  };
}
