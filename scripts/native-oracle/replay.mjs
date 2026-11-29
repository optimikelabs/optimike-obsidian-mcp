import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { access, copyFile, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { bases, corpusDigest, corpusId, files, pinnedDigest, pinnedVersion } from "./corpus.mjs";

const script = fileURLToPath(import.meta.url);
const repo = resolve(dirname(script), "../..");
const relative = (path) => path.replace(/^\//u, "");
const sorted = (items) => [...items].sort();
const markdown = (path) => path.endsWith(".md");
const diskNotes = Object.keys(files).filter(markdown);
const context = { requestId: "native-oracle", operation: "nativeOracleReplay", timestamp: "2000-01-01T00:00:00Z" };
const canonical = (value) => JSON.stringify(value, (_key, item) => item && typeof item === "object" && !Array.isArray(item)
  ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]])) : item);
const observations = (values) => values.map(canonical).sort().map(JSON.parse);
const semantic = ({ kind, link, original }) => ({ kind, link, original });
const sha256 = (content) => createHash("sha256").update(content, "utf8").digest("hex");

function groupPositions(links) {
  const grouped = new Map();
  for (const link of links) {
    const key = canonical(semantic(link));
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

function projectLinks(result) {
  const resolved = {};
  const body = [], properties = [];
  for (const link of result.outgoing) {
    if (link.resolution.status === "resolved") {
      const target = link.resolution.targetPath;
      resolved[target] = (resolved[target] ?? 0) + 1;
    }
    const observation = { original: link.original, link: link.linkText };
    if (link.kind === "frontmatter") {
      properties.push({ ...observation, key: link.frontmatterKey });
    } else {
      body.push({ ...observation, kind: link.kind, position: link.position });
    }
  }
  return {
    body, properties, resolved,
    unresolved: Object.fromEntries(result.unresolved.map((item) => [item.linkText, item.count])),
    backlinks: Object.fromEntries(result.backlinks.map((item) => [item.sourcePath, item.count])),
    ...(result.indexCoverage && { indexCoverage: result.indexCoverage }),
  };
}

async function collect(dist, work, adapterFile) {
  const entry = (path) => pathToFileURL(join(dist, path)).href;
  const { VaultCacheService } = await import(entry("services/obsidianRestAPI/vaultCache/service.js"));
  const { LocalBasesService } = await import(entry("services/localBasesService.js"));
  const { processObsidianReadNote } = await import(entry("mcp-server/tools/obsidianReadNoteTool/logic.js"));

  // An adapter receives only synthetic YAML and candidate paths, never oracle rows.
  const selectorPath = join(dist, "services/headlessBaseRowFilter.js");
  let select;
  if (adapterFile) {
    ({ select } = await import(pathToFileURL(adapterFile).href));
    if (typeof select !== "function") throw new Error("A selector adapter must export select");
  } else if (await moduleExists(selectorPath)) {
    const { compileHeadlessBaseSelection } = await import(pathToFileURL(selectorPath).href);
    select = ({ yaml, view, markdownPaths }) => {
      try {
        return { status: "selected", paths: markdownPaths.filter(compileHeadlessBaseSelection(yaml, view)) };
      } catch (error) {
        if (error.details?.reasonCode !== "base_row_selection_requires_desktop") throw error;
        return { status: "refused", reason: error.details.reasonCode, feature: error.details.feature };
      }
    };
  }

  const cache = new VaultCacheService();
  try {
    await cache.buildVaultCache();
    if (!cache.isReady()) throw new Error("Synthetic cache was not ready");
    const inventory = sorted(cache.getEntriesByPrefix().map((item) => relative(item.path)).filter(markdown));
    const hasLinks = typeof cache.readFilesystemNoteLinks === "function";
    const notes = {};
    for (const path of diskNotes) {
      if (!inventory.includes(path)) continue;
      const { content } = await processObsidianReadNote({ filePath: path, format: "json", includeStat: false }, context, undefined, cache);
      notes[path] = {
        contentSha256: sha256(content.content),
        frontmatter: content.frontmatter,
        tags: sorted(new Set(content.tags ?? [])),
      };
      if (hasLinks) notes[path].links = projectLinks(await noteLinks(cache, path));
    }

    const baseService = new LocalBasesService(cache);
    const queries = [];
    for (const { path, view } of bases) {
      let query;
      try {
        const result = await baseService.queryBase(path, { view, limit: 500 }, context);
        query = { status: "selected", paths: sorted(result.rows.map((row) => relative(row.file.path))) };
      } catch (error) {
        if (typeof error.code !== "string") throw error;
        query = { status: "refused", reason: error.details?.reasonCode ?? error.code };
      }
      let selection;
      if (select) {
        selection = await select({ basePath: path, view, yaml: files[path], markdownPaths: [...diskNotes] });
        if (selection?.status === "selected") {
          if (!Array.isArray(selection.paths) || selection.paths.some((item) => !diskNotes.includes(item))) {
            throw new Error("Selector returned a path outside its synthetic Markdown candidates");
          }
          selection = { status: "selected", paths: sorted(new Set(selection.paths)) };
        } else if (selection?.status === "refused" && typeof selection.reason === "string") {
          selection = { status: "refused", reason: selection.reason, feature: selection.feature };
        } else {
          throw new Error("Invalid selector response");
        }
      }
      queries.push({ query, selection });
    }
    await writeFile(join(work, "headless.json"), JSON.stringify({ inventory, notes, queries, hasLinks, hasSelector: !!select }));
  } finally {
    await cache.close();
  }
}

export function validateCapture(capture) {
  assert.equal(capture.status, "captured");
  assert.equal(capture.schemaVersion, 2);
  assert.equal(capture.corpus, corpusId);
  assert.equal(capture.corpusDigest, corpusDigest);
  assert.equal(capture.obsidianVersion, pinnedVersion);
  assert.equal(capture.artifact?.sha256, pinnedDigest);
  assert.match(capture.filesystem, /^[a-z0-9]+$/u);
  const knownPaths = new Set(Object.keys(files).flatMap((path) => [path, path.normalize("NFC")]));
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
  if (!headless.hasSelector) unavailable.push({ surface: "base-row-selector", reason: "row-selector-absent" });

  inspect("markdown-inventory", "vault", "high", sorted(native.files.filter(markdown)), headless.inventory);
  for (const [path, note] of Object.entries(native.notes)) {
    const current = headless.notes[path];
    if (!current) continue; // Already reported in the inventory.
    inspect("note-content", path, "high", note.contentSha256, current.contentSha256);
    inspect("frontmatter", path, "medium", note.frontmatter, current.frontmatter);
    inspect("tags", path, "medium", note.tags, current.tags);
    if (!current.links) continue;
    const links = [
      ...note.links.map((link) => ({ ...link, kind: "link" })),
      ...note.embeds.map((link) => ({ ...link, kind: "embed" })),
    ];
    inspect("body-links", path, "medium", observations(links.map(semantic)), observations(current.links.body.map(semantic)));
    inspect("link-position", path, "medium", ...comparePositions(links, current.links.body));
    inspect("property-links", path, "medium",
      observations(note.frontmatterLinks.map(({ key, link, original }) => ({ key, link, original }))),
      observations(current.links.properties));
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

async function replay() {
  const { values } = parseArgs({ options: {
    capture: { type: "string", default: join(repo, "scripts", "native-oracle", "fixtures", "obsidian-1.15.1.json") },
    dist: { type: "string", default: join(repo, "dist") },
    selector: { type: "string" },
    scratch: { type: "string", default: tmpdir() },
    out: { type: "string" },
    expect: { type: "string" },
    "allow-exceptions": { type: "string" },
  } });
  const native = JSON.parse(await readFile(values.capture, "utf8"));
  validateCapture(native);
  await mkdir(resolve(values.scratch), { recursive: true });
  const work = await mkdtemp(join(resolve(values.scratch), "native-oracle-replay-"));
  try {
    const vault = join(work, "vault");
    for (const [path, content] of Object.entries(files)) {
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
    const args = [script, "--collect", stage, work, ...(values.selector ? [resolve(values.selector)] : [])];
    const child = spawnSync(process.execPath, args, {
      cwd: work, timeout: 60_000, windowsHide: true, stdio: "ignore",
      env: {
        HOME: work, USERPROFILE: work, LOCALAPPDATA: work, APPDATA: work, XDG_STATE_HOME: work, XDG_CONFIG_HOME: work,
        TEMP: work, TMP: work, TMPDIR: work, LOGS_DIR: join(work, "logs"), MCP_LOG_LEVEL: "error",
        OBSIDIAN_RUNTIME_MODE: "headless-readonly", OBSIDIAN_CACHE_SOURCE: "filesystem", OBSIDIAN_ENABLE_CACHE: "true",
        OBSIDIAN_VAULT: vault, OBSIDIAN_SHARED_CACHE_DB_PATH: join(work, "cache.sqlite"),
        OBSIDIAN_BASE_URL: "http://127.0.0.1:1", DOTENV_CONFIG_QUIET: "true", TZ: "UTC",
      },
    });
    if (child.status !== 0) {
      const diagnostic = await readFile(join(work, "error.json"), "utf8").catch(() => child.error?.code ?? `exit status ${child.status ?? child.signal}`);
      throw new Error(`Headless synthetic replay failed: ${diagnostic}`);
    }
    const headless = JSON.parse(await readFile(join(work, "headless.json"), "utf8"));
    const report = compare(native, headless);
    const text = JSON.stringify(report, null, 2) + "\n";
    if (values.out) await writeFile(resolve(values.out), text, { flag: "wx" });
    else process.stdout.write(text);
    const digest = createHash("sha256").update(canonical(report)).digest("hex");
    console.error(`${report.mismatches.length} mismatches, ${report.refusals.length} refusals, ${report.unavailable.length} unavailable surfaces (${digest}).`);
    if (values["allow-exceptions"]) {
      verifyExceptions(report, JSON.parse(await readFile(values["allow-exceptions"], "utf8")));
    }
    if (values.expect) {
      const expected = (await readFile(values.expect, "utf8")).trim();
      assert.equal(digest, expected, "Headless replay changed. Review the structured report against the native fixture.");
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

if (process.argv[2] === "--collect") {
  const [, , , dist, work, adapter] = process.argv;
  try {
    await collect(dist, work, adapter);
  } catch (error) {
    const code = typeof error.code === "string" && /^[A-Z_]+$/u.test(error.code) ? error.code : "REPLAY_ERROR";
    await writeFile(join(work, "error.json"), JSON.stringify(code));
    process.exitCode = 1;
  }
} else if (process.argv[1] && resolve(process.argv[1]) === script) {
  try {
    await replay();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
