import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { access, copyFile, cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { isOracleEntryPoint, requireOracleLab } from "./opt-in.mjs";
import { setTimeout as delay } from "node:timers/promises";
import { pinnedDigest, pinnedVersion } from "./corpus.mjs";
import { defaultCorpus, materialize } from "./fuzz/corpus.mjs";
import { pathSpacesProbe } from "./path-spaces-probe.mjs";

const script = fileURLToPath(import.meta.url);
const repo = resolve(dirname(script), "../..");
const relative = (path) => path.replace(/^\//u, "");
const sorted = (items) => [...items].sort();
const markdown = (path) => path.toLowerCase().endsWith(".md");
// The capture is validated independently of the headless build being tested.
const observedPathSpelling = (path) => path.replace(/[\u00a0\u202f]/gu, " ").normalize("NFC");
const pathSpellings = (path) => [path, path.normalize("NFC"), observedPathSpelling(path)];
class SelectorReplayError extends Error {
  constructor(message, diagnostic) {
    super(message);
    this.diagnostic = { code: "SELECTOR_REPLAY_FAILED", ...diagnostic, message };
  }
}

export function projectSelectorRows(paths, diskNotes, scope = {}) {
  const candidates = new Set(diskNotes.map(observedPathSpelling));
  if (!Array.isArray(paths)) throw new SelectorReplayError("Selector paths must be an array", scope);
  const invalid = paths.findIndex(item => typeof item !== "string" || !candidates.has(observedPathSpelling(item)));
  if (invalid !== -1) {
    const item = paths[invalid];
    // Only name a row spelling traceable to the synthetic corpus. An adapter
    // may otherwise return an arbitrary local path.
    const loose = name => name.replace(/\p{Zs}/gu, " ").normalize("NFC");
    const path = typeof item === "string" && item.length <= 512 &&
      diskNotes.some(note => loose(note) === loose(item)) ? item : undefined;
    throw new SelectorReplayError("Selector returned a path outside its synthetic Markdown candidates",
      { ...scope, row: invalid + 1, path });
  }
  return sorted(new Set(paths.map(observedPathSpelling)));
}
const context = { requestId: "native-oracle", operation: "nativeOracleReplay", timestamp: "2000-01-01T00:00:00Z" };
const canonical = (value) => JSON.stringify(value, (_key, item) => item && typeof item === "object" && !Array.isArray(item)
  ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]])) : item);
const observations = (values) => values.map(canonical).sort().map(JSON.parse);
const identity = ({ kind, link, original }) => ({ kind, link, original });
const semantic = (link) => ({ ...identity(link), displayText: link.displayText });
const propertyLink = ({ key, link, original, displayText }) => ({ key, link, original, displayText });
const sha256 = (content) => createHash("sha256").update(content, "utf8").digest("hex");

function groupPositions(links) {
  const grouped = new Map();
  for (const link of links) {
    const key = canonical(identity(link));
    const positions = grouped.get(key) ?? [];
    positions.push(link.position ?? null);
    grouped.set(key, positions);
  }
  return grouped;
}

function comparePositions(nativeLinks, headlessLinks) {
  const native = groupPositions(nativeLinks);
  const headless = groupPositions(headlessLinks);
  const expected = [], actual = [];
  for (const [key, positions] of native) {
    const current = headless.get(key);
    // Membership differences are reported separately. Pair repeated links only
    // when both sides have the same number of occurrences of that reference.
    if (current?.length !== positions.length) continue;
    const reference = JSON.parse(key);
    expected.push({ reference, positions: observations(positions) });
    actual.push({ reference, positions: observations(current) });
  }
  return [expected, actual];
}

async function moduleExists(path) {
  return access(path).then(() => true, (error) => {
    if (error.code === "ENOENT") return false;
    throw error;
  });
}

async function noteLinks(cache, path) {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      return await cache.readFilesystemNoteLinks(path, 1000, context);
    } catch (error) {
      if (error.details?.retryable !== true) throw error;
      await delay(50);
    }
  }
  throw new Error("Synthetic link index did not become available");
}

export function projectReferences(references) {
  const body = [], properties = [];
  for (const link of references) {
    // Headless omits the default label for unaliased wikilinks. A missing
    // label for an explicit alias still differs from Desktop.
    const aliased = /^!?\[\[/u.test(link.original) && link.original.includes("|");
    const observation = {
      original: link.original,
      link: link.linkText,
      displayText: link.displayText ?? (aliased ? undefined : link.linkText),
    };
    if (link.kind === "frontmatter") {
      properties.push({ ...observation, key: link.frontmatterKey });
    } else {
      body.push({ ...observation, kind: link.kind, position: link.position });
    }
  }
  return { body, properties };
}

function projectLinks(result) {
  const resolved = {};
  for (const link of result.outgoing) {
    if (link.resolution.status === "resolved") {
      const target = link.resolution.targetPath;
      resolved[target] = (resolved[target] ?? 0) + 1;
    }
  }
  return {
    ...projectReferences(result.outgoing), resolved,
    unresolved: Object.fromEntries(result.unresolved.map((item) => [item.linkText, item.count])),
    backlinks: Object.fromEntries(result.backlinks.map((item) => [item.sourcePath, item.count])),
    ...(result.indexCoverage && { indexCoverage: result.indexCoverage }),
  };
}

export async function loadReplaySelector(dist, adapterFile, selectorDist) {
  // An adapter receives only synthetic YAML and candidate paths, never oracle rows.
  const selectorPath = join(selectorDist || dist, "services/headlessBaseRowFilter.js");
  let select;
  if (adapterFile) {
    ({ select } = await import(pathToFileURL(adapterFile).href));
    if (typeof select !== "function") throw new Error("A selector adapter must export select");
  } else if (selectorDist || await moduleExists(selectorPath)) {
    const { compileHeadlessBaseSelection, selectHeadlessBaseRows } = await import(pathToFileURL(selectorPath).href);
    select = ({ yaml, view, markdownPaths }) => {
      try {
        return { status: "selected", paths: selectHeadlessBaseRows
          ? selectHeadlessBaseRows(yaml, view, markdownPaths)
          : markdownPaths.filter(compileHeadlessBaseSelection(yaml, view)) };
      } catch (error) {
        if (!["base_row_selection_requires_desktop", "path_normalization_collision"].includes(error.details?.reasonCode)) throw error;
        return { status: "refused", reason: error.details.reasonCode, feature: error.details.feature };
      }
    };
  }
  return select;
}

async function collect(dist, work, adapterFile, selectorDist, { bases, files }) {
  const diskNotes = Object.keys(files).filter(markdown);
  const entry = (path) => pathToFileURL(join(dist, path)).href;
  const { VaultCacheService } = await import(entry("services/obsidianRestAPI/vaultCache/service.js"));
  const { LocalBasesService } = await import(entry("services/localBasesService.js"));
  const { processObsidianReadNote } = await import(entry("mcp-server/tools/obsidianReadNoteTool/logic.js"));

  const select = await loadReplaySelector(dist, adapterFile, selectorDist);

  const cache = new VaultCacheService();
  try {
    const registration = join(dist, "mcp-server/tools/obsidianGetFrontmatterTool/registration.js");
    let getFrontmatter;
    if (typeof cache.readFilesystemNoteContent === "function" && await moduleExists(registration)) {
      const { registerObsidianGetFrontmatterTool } = await import(pathToFileURL(registration).href);
      registerObsidianGetFrontmatterTool({
        registerTool(name, _config, handler) {
          assert.equal(name, "obsidian_get_frontmatter");
          getFrontmatter = handler;
        },
      }, undefined, cache);
    }
    const boundedPath = join(dist, "services/obsidianRestAPI/vaultCache/boundedLinkReferences.js");
    const bounded = await moduleExists(boundedPath) && await import(pathToFileURL(boundedPath).href);
    await cache.buildVaultCache();
    if (!cache.isReady()) throw new Error("Synthetic cache was not ready");
    const inventory = sorted(cache.getEntriesByPrefix().map((item) => relative(item.path)).filter(markdown));
    const hasLinks = typeof cache.readFilesystemNoteLinks === "function";
    const notes = {};
    for (const path of inventory) {
      let note;
      try {
        note = await processObsidianReadNote({ filePath: path, format: "json", includeStat: false }, context, undefined, cache);
      } catch (error) {
        if (error.details?.reasonCode !== "path_normalization_collision") throw error;
        notes[path] = { status: "refused", reason: error.details.reasonCode };
        continue;
      }
      const { content } = note;
      // The link index and single-key reader address raw SQLite paths.
      const diskPath = note.diskPath ?? path;
      notes[path] = {
        contentSha256: sha256(content.content),
        frontmatter: content.frontmatter,
        tags: sorted(new Set(content.tags ?? [])),
      };
      if (getFrontmatter) {
        const pairs = [];
        for (const key of Object.keys(content.frontmatter)) {
          const response = await getFrontmatter({ filePath: diskPath, key });
          const { success, value } = JSON.parse(response.content[0].text);
          assert.ok(success);
          pairs.push([key, value]);
        }
        notes[path].frontmatterKeys = Object.fromEntries(pairs);
      }
      if (hasLinks) notes[path].links = projectLinks(await noteLinks(cache, diskPath));
      if (bounded) {
        const { complete, references } = bounded.extractBoundedLinkSource(content.content, {
          ...bounded.defaultLinkExtraction, sectionBytes: 128,
        });
        notes[path].bounded = { ...projectReferences(references), complete };
      }
    }

    const baseService = new LocalBasesService(cache);
    // Older builds answered bases_query from the shared cache with each row's
    // raw frontmatter. The disk selector projects only the view's properties.
    const cachedRows = typeof baseService.queryBase === "function";
    let queryBase = (path, request) => baseService.queryBase(path, request, context);
    if (!cachedRows) {
      const { HeadlessBaseSelectionService } = await import(entry("services/headlessBaseSelectionService.js"));
      const disk = new HeadlessBaseSelectionService(process.env.OBSIDIAN_VAULT, false, true);
      queryBase = (path, request) => disk.queryBase(path, request);
    }
    const queries = [];
    const baseProperties = {};
    for (const { path, view } of bases) {
      let query;
      try {
        const result = await queryBase(path, { view, limit: 500 });
        query = { status: "selected", paths: sorted(result.rows.map((row) => relative(row.file.path))) };
        for (const row of cachedRows ? result.rows : []) {
          baseProperties[relative(row.file.path)] = Object.fromEntries(
            Object.entries(row.props).filter(([key]) => !key.startsWith("file.")),
          );
        }
      } catch (error) {
        if (typeof error.code !== "string") throw error;
        query = { status: "refused", reason: error.details?.reasonCode ?? error.code };
      }
      let selection;
      if (select) {
        try {
          selection = await select({ basePath: path, view, yaml: files[path], markdownPaths: [...diskNotes] });
        } catch {
          throw new SelectorReplayError("The selector threw while evaluating the view", { basePath: path, view });
        }
        if (selection?.status === "selected") {
          selection = { status: "selected", paths: projectSelectorRows(selection.paths, diskNotes, { basePath: path, view }) };
        } else if (selection?.status === "refused" && typeof selection.reason === "string") {
          selection = { status: "refused", reason: selection.reason, feature: selection.feature };
        } else {
          throw new SelectorReplayError("Invalid selector response", { basePath: path, view });
        }
      }
      queries.push({ query, selection });
    }
    const basePropertiesUnavailable = queries.length > 0 && (!cachedRows ? "base-rows-project-view-properties" :
      queries.every(({ query }) => query.reason === "base_query_requires_obsidian") && "base_query_requires_obsidian");
    await writeFile(join(work, "headless.json"), JSON.stringify({
      inventory, notes, queries,
      ...(basePropertiesUnavailable ? { basePropertiesUnavailable } : queries.length ? { baseProperties } : {}),
      hasLinks, hasSelector: !!select,
      hasBounded: !!bounded, hasFrontmatterTool: !!getFrontmatter,
    }));
  } finally {
    await cache.close();
  }
}

export function validateCapture(capture, { corpusId, corpusDigest, bases, files } = defaultCorpus) {
  assert.equal(capture.status, "captured");
  assert.equal(capture.schemaVersion, 2);
  assert.equal(capture.corpus, corpusId);
  assert.equal(capture.corpusDigest, corpusDigest);
  assert.equal(capture.obsidianVersion, pinnedVersion);
  assert.equal(capture.artifact?.sha256, pinnedDigest);
  assert.match(capture.filesystem, /^[a-z0-9]+$/u);
  // This corpus includes an NFD spelling and a path with a non-breaking space.
  // Accept their observed display spellings while retaining the raw disk names.
  const knownPaths = new Set(Object.keys(files).flatMap(pathSpellings));
  assert.ok(capture.files.every((path) => knownPaths.has(path)), "Capture has a path outside the synthetic corpus");
  assert.deepEqual(sorted(Object.keys(capture.notes)), sorted(capture.files.filter(markdown)));
  for (const note of Object.values(capture.notes)) {
    assert.match(note.contentSha256, /^[0-9a-f]{64}$/u);
    for (const counts of [note.resolved, note.unresolved]) {
      assert.ok(counts && typeof counts === "object" && !Array.isArray(counts), "Capture is missing link resolution data");
    }
  }
  assert.equal(capture.notes["Probe.md"].resolved["Ready.md"], 1, "Capture did not resolve its readiness probe");
  assert.deepEqual(capture.bases.map(({ path, view }) => ({ path, view })), bases);
  for (const base of capture.bases) {
    if (base.status === "observed") {
      assert.ok(base.paths.every((path) => capture.files.includes(path)), "Bases returned a path outside the native inventory");
    } else {
      assert.equal(base.status, "unavailable");
      assert.equal(typeof base.reason, "string");
    }
  }
}

export function compare(native, headless) {
  const mismatches = [], refusals = [], unavailable = [];
  const report = { corpus: native.corpus, nativeVersion: native.obsidianVersion, mismatches, refusals, unavailable };
  const inspect = (surface, scope, severity, expected, actual) => {
    if (canonical(expected) === canonical(actual)) return;
    mismatches.push({ severity, surface, scope, native: expected, headless: actual });
  };
  if (!headless.hasLinks) unavailable.push({ surface: "link-index", reason: "headless-link-index-absent" });
  if (headless.hasBounded === false) unavailable.push({ surface: "bounded-links", reason: "bounded-extractor-absent" });
  if (headless.hasFrontmatterTool === false) unavailable.push({ surface: "frontmatter-key", reason: "headless-key-reader-absent" });
  if (!headless.hasSelector) unavailable.push({ surface: "base-row-selector", reason: "row-selector-absent" });

  if (headless.basePropertiesUnavailable) {
    const reason = typeof headless.basePropertiesUnavailable === "string"
      ? headless.basePropertiesUnavailable : "base_query_requires_obsidian";
    unavailable.push({ surface: "base-frontmatter", reason });
  }
  inspect("markdown-inventory", "vault", "high", sorted(native.files.filter(markdown)), headless.inventory);
  for (const [path, note] of Object.entries(native.notes)) {
    const current = headless.notes[path];
    if (!current) continue; // Already reported in the inventory.
    if (current.status === "refused") {
      refusals.push({ surface: "note-content", scope: path, reason: current.reason });
      continue;
    }
    inspect("note-content", path, "high", note.contentSha256, current.contentSha256);
    inspect("frontmatter", path, "medium", note.frontmatter, current.frontmatter);
    if (headless.hasFrontmatterTool) inspect("frontmatter-key", path, "medium", note.frontmatter, current.frontmatterKeys);
    if (headless.baseProperties) inspect("base-frontmatter", path, "medium", note.frontmatter, headless.baseProperties[path]);
    inspect("tags", path, "medium", note.tags, current.tags);
    const links = [
      ...note.links.map((link) => ({ ...link, kind: "link" })),
      ...note.embeds.map((link) => ({ ...link, kind: "embed" })),
    ];
    const expectedProperties = observations(note.frontmatterLinks.map(propertyLink));
    if (headless.hasBounded && !current.bounded.complete) {
      unavailable.push({ surface: "bounded-links", scope: path, reason: "headless-coverage-limited" });
    } else if (headless.hasBounded) {
      inspect("bounded-body-links", path, "medium",
        observations(links.map((link) => ({ ...semantic(link), position: link.position }))), observations(current.bounded.body));
      inspect("bounded-property-links", path, "medium", expectedProperties, observations(current.bounded.properties));
    }
    if (!current.links) continue;
    inspect("body-links", path, "medium", observations(links.map(semantic)), observations(current.links.body.map(semantic)));
    inspect("link-position", path, "medium", ...comparePositions(links, current.links.body));
    inspect("property-links", path, "medium", expectedProperties, observations(current.links.properties));
    inspect("resolved-targets", path, "medium", note.resolved, current.links.resolved);
    inspect("unresolved-targets", path, "medium", note.unresolved, current.links.unresolved);
    const backlinks = Object.fromEntries(Object.entries(native.notes)
      .filter(([, source]) => source.resolved[path] !== undefined)
      .map(([source, data]) => [source, data.resolved[path]]));
    inspect("backlinks", path, "medium", backlinks, current.links.backlinks);
    if (current.links.indexCoverage) unavailable.push({ surface: "link-coverage", scope: path, reason: "headless-coverage-limited" });
  }

  for (const [index, view] of native.bases.entries()) {
    const scope = `${view.path}#${view.view}`;
    if (view.status !== "observed") {
      unavailable.push({ surface: "native-bases", scope, reason: view.reason });
      continue;
    }
    const nativeRows = sorted(view.paths.filter(markdown));
    for (const [key, surface, severity] of [
      ["query", "local-bases-query", "medium"],
      ["selection", "base-row-selector", "high"],
    ]) {
      const actual = headless.queries[index][key];
      if (!actual) continue;
      if (actual.status === "refused") {
        refusals.push({ surface, scope, reason: actual.reason, ...(actual.feature && { feature: actual.feature }) });
      } else {
        inspect(surface, scope, severity, nativeRows, actual.paths);
      }
    }
  }
  return report;
}

export function verifyExceptions(report, exceptions) {
  const key = (kind, surface, scope, reason) => JSON.stringify([kind, surface, scope, reason]);
  const observed = [
    ...report.mismatches.map(({ surface, scope, headless }) => ({ id: key("mismatch", surface, scope, null), headless })),
    ...report.refusals.map(({ surface, scope, reason }) => ({ id: key("refusal", surface, scope, reason) })),
    ...report.unavailable.map(({ surface, scope, reason }) => ({ id: key("unavailable", surface, scope ?? null, reason) })),
  ];
  const allowed = exceptions.flatMap((entry) => {
    const { kind, surface, scopes, reason, rationale } = entry;
    assert.ok(rationale, "Every oracle exception needs a rationale");
    assert.ok(kind !== "mismatch" || Object.hasOwn(entry, "headless"), "An allowed mismatch needs the known headless result");
    return scopes.map((scope) => ({ ...entry, id: key(kind, surface, scope, reason ?? null) }));
  });
  const matches = (actual, expected) => actual.id === expected.id &&
    (!Object.hasOwn(expected, "headless") || canonical(actual.headless) === canonical(expected.headless));
  const unexpected = observed.filter((actual) => !allowed.some((expected) => matches(actual, expected)));
  const stale = allowed.filter((expected) => !observed.some((actual) => matches(actual, expected)));
  if (unexpected.length || stale.length) {
    throw new Error([
      ...unexpected.map(({ id }) => "Unexpected oracle result: " + id),
      ...stale.map(({ id }) => "Oracle exception no longer matches: " + id),
    ].join("\n"));
  }
}

export async function verifyReplayProfile(report, profile) {
  if (profile !== "main" && profile !== "exp") throw new Error("Choose oracle profile main or exp");
  const filename = profile === "main" ? "allowed-exceptions.json" : "allowed-exceptions-identity.json";
  const file = join(repo, "scripts", "native-oracle", "fixtures", filename);
  verifyExceptions(report, JSON.parse(await readFile(file, "utf8")));
}

async function replay() {
  const { values } = parseArgs({ options: {
    capture: { type: "string", default: join(repo, "scripts", "native-oracle", "fixtures", "obsidian-1.15.1.json") },
    dist: { type: "string", default: join(repo, "dist") },
    input: { type: "string" },
    "path-spaces-probe": { type: "boolean" },
    selector: { type: "string" },
    "selector-dist": { type: "string" },
    scratch: { type: "string", default: tmpdir() },
    out: { type: "string" },
    expect: { type: "string" },
    profile: { type: "string" },
    "allow-exceptions": { type: "string" },
  } });
  if (values.profile && values["allow-exceptions"]) throw new Error("Choose --profile or --allow-exceptions");
  const { report, digest } = await runReplay(values);
  const text = JSON.stringify(report, null, 2) + "\n";
  if (values.out) await writeFile(resolve(values.out), text, { flag: "wx" });
  else process.stdout.write(text);
  console.error(`${report.mismatches.length} mismatches, ${report.refusals.length} refusals, ${report.unavailable.length} unavailable surfaces (${digest}).`);
  if (values.profile) await verifyReplayProfile(report, values.profile);
  if (values["allow-exceptions"]) {
    verifyExceptions(report, JSON.parse(await readFile(values["allow-exceptions"], "utf8")));
  }
  if (values.expect) {
    const expected = (await readFile(values.expect, "utf8")).trim();
    assert.equal(digest, expected, "Headless replay changed. Review the structured report against the native fixture.");
  }
}

function replayCorpus(request) {
  switch (request.kind) {
    case "default": return defaultCorpus;
    case "path-spaces": return pathSpacesProbe;
    case "generated": return materialize(request.spec);
    default: throw new Error("Unrecognized synthetic replay corpus");
  }
}

async function verifySyntheticVault(work, files) {
  const vault = join(work, "vault");
  if (work !== await realpath(process.cwd()) ||
      process.env.OBSIDIAN_VAULT !== vault || await realpath(vault) !== vault) {
    throw new Error("Replay requires the synthetic vault in its own workspace");
  }
  const key = (path) => process.platform === "win32" ? path.toLowerCase() : path;
  const expected = new Map(Object.entries(files).map(([path, text]) => [key(path), text]));
  const directories = new Set();
  for (const path of expected.keys()) {
    for (let slash = path.indexOf("/"); slash !== -1; slash = path.indexOf("/", slash + 1)) {
      directories.add(path.slice(0, slash));
    }
  }
  async function walk(directory, prefix = "") {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = prefix + entry.name;
      const target = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!directories.has(key(path))) throw new Error("Replay vault does not match the synthetic corpus");
        await walk(target, path + "/");
      } else {
        const name = key(path);
        if (!entry.isFile() || !expected.has(name) ||
            !(await readFile(target)).equals(Buffer.from(expected.get(name), "utf8"))) {
          throw new Error("Replay vault does not match the synthetic corpus");
        }
        expected.delete(name);
      }
    }
  }
  await walk(vault);
  if (expected.size) throw new Error("Replay vault does not match the synthetic corpus");
}

export function refuseDeclaredVault() {
  if (Object.keys(process.env).some((key) => key.toUpperCase() === "OBSIDIAN_VAULT")) {
    throw new Error("Unset OBSIDIAN_VAULT before running the native oracle replay");
  }
}

function collectorState(work) {
  return {
    HOME: work, USERPROFILE: work, LOCALAPPDATA: work, APPDATA: work, XDG_STATE_HOME: work, XDG_CONFIG_HOME: work,
    TEMP: work, TMP: work, TMPDIR: work, LOGS_DIR: join(work, "logs"),
    OBSIDIAN_SHARED_CACHE_DB_PATH: join(work, "cache.sqlite"),
  };
}

function verifyCollectorState(work) {
  for (const [key, path] of Object.entries(collectorState(work))) {
    if (process.env[key] !== path) throw new Error(`Replay collector requires isolated state for ${key}`);
  }
  for (const name of Object.keys(process.env)) {
    const key = name.toUpperCase();
    if (key === "OBSIDIAN_VAULT_EXCLUDE_PATTERNS" || /^(?:MCP_|OBSIDIAN_).*_JOURNAL_PATH$/u.test(key)) {
      throw new Error(`Replay collector requires ${key} to be unset`);
    }
  }
}

export async function runReplay(values) {
  const optIn = requireOracleLab();
  refuseDeclaredVault();
  if (values.selector && values["selector-dist"]) throw new Error("Choose --selector or --selector-dist");
  if (values["path-spaces-probe"] && values.input) throw new Error("Choose one corpus");
  const request = values["path-spaces-probe"] ? { kind: "path-spaces" } : values.input
    ? { kind: "generated", spec: JSON.parse(await readFile(values.input, "utf8")) } : { kind: "default" };
  const corpus = replayCorpus(request);
  const native = JSON.parse(await readFile(values.capture, "utf8"));
  validateCapture(native, corpus);
  await mkdir(resolve(values.scratch), { recursive: true });
  const work = await mkdtemp(join(await realpath(values.scratch), "native-oracle-replay-"));
  try {
    const vault = join(work, "vault");
    for (const [path, content] of Object.entries(corpus.files)) {
      const target = join(vault, path);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, content, { flag: "wx" });
    }
    // Runtime config only permits log directories inside its package root.
    // Stage the build in the temporary package and read dependencies through a link.
    const dist = resolve(values.dist);
    const stage = join(work, "dist");
    await cp(dist, stage, { recursive: true });
    await copyFile(join(dirname(dist), "package.json"), join(work, "package.json"));
    await symlink(join(dirname(dist), "node_modules"), join(work, "node_modules"), "junction");
    await writeFile(join(work, "corpus.json"), JSON.stringify(request), { flag: "wx" });
    const args = [script, "--collect", stage, work, values.selector ? resolve(values.selector) : ""];
    if (values["selector-dist"]) args.push(resolve(values["selector-dist"]));
    const child = spawnSync(process.execPath, args, {
      cwd: work, timeout: 60_000, windowsHide: true, stdio: "ignore",
      env: {
        ...optIn,
        ...collectorState(work), MCP_LOG_LEVEL: "error",
        OBSIDIAN_RUNTIME_MODE: "headless-readonly", OBSIDIAN_CACHE_SOURCE: "filesystem", OBSIDIAN_ENABLE_CACHE: "true",
        OBSIDIAN_VAULT: vault,
        OBSIDIAN_BASE_URL: "http://127.0.0.1:1", DOTENV_CONFIG_QUIET: "true", TZ: "America/Los_Angeles",
      },
    });
    if (child.status !== 0) {
      const diagnostic = await readFile(join(work, "error.json"), "utf8").catch(() => child.error?.code ?? `exit status ${child.status ?? child.signal}`);
      throw new Error(`Headless synthetic replay failed: ${diagnostic}`);
    }
    const headless = JSON.parse(await readFile(join(work, "headless.json"), "utf8"));
    const report = compare(native, headless);
    return { report, digest: sha256(canonical(report)) };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

async function collectInChild() {
  const [, , , dist, work, adapter, selectorDist] = process.argv;
  const corpus = replayCorpus(JSON.parse(await readFile(join(work, "corpus.json"), "utf8")));
  await verifySyntheticVault(work, corpus.files);
  verifyCollectorState(work);
  try {
    await collect(dist, work, adapter, selectorDist, corpus);
  } catch (error) {
    const code = typeof error.code === "string" && /^[A-Z_]+$/u.test(error.code) ? error.code : "REPLAY_ERROR";
    await writeFile(join(work, "error.json"), JSON.stringify(error instanceof SelectorReplayError ? error.diagnostic : code));
    process.exitCode = 1;
  }
}

if (isOracleEntryPoint(import.meta.url)) {
  try {
    requireOracleLab();
    if (process.argv[2] === "--collect") await collectInChild();
    else await replay();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
