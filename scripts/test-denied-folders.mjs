// OBSIDIAN_DENIED_FOLDERS: every public tool, on a vault whose denied folders
// hold unique words. Usage: node scripts/test-denied-folders.mjs [part…]
// Parts are independent and can run side by side: rules startup live headless readonly headless-bases search plans proxy proxy-unaware proxy-alone shared-cache behaviour copies.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DENIED_FOLDER_RULES, PATH_ARGUMENTS } from "../dist/mcp-server/deniedFoldersGate.js";
import { assertSettingName, configureDeniedFolders, deniedFolders } from "../dist/services/deniedFolders.js";
import { createVaultExclusionMatcher } from "../dist/services/vaultExclusions.js";
import { TOOL_SURFACE_REGISTRY } from "../dist/mcp-server/toolSurfaceRegistry.js";
import { createVault, FOLDER, launch, NESTED, PROBES, SECRETS, startObsidian } from "./fixtures/denied-folders.mjs";

const SETTING = { OBSIDIAN_DENIED_FOLDERS: `${FOLDER}, ${NESTED}` };
/** Such a server reads every folder, rightly: the witness does not watch it. */
const OUTSIDE = { rootId: "voisin", relativePath: "Facture.md" };
const UNSET = { OBSIDIAN_DENIED_FOLDERS: "", NODE_OPTIONS: "" };
const DENIED = `${FOLDER}/Zorglub.md`, OPEN = "Notes/Ouverte.md";
const reason = (answer) => /"reasonCode\\*":\s*\\*"([^"\\]+)/u.exec(answer.raw)?.[1];
/** What only the denied folders contain, and their own path. A folder name the user wrote elsewhere is not a leak. */
function leaks(raw) {
  const text = raw.replace(/\\+u00e9/giu, "é").replace(/\\+/gu, "/").normalize("NFC").toLowerCase();
  return [...SECRETS, `${FOLDER}/`, `${NESTED}/`, "raccourci"].filter((word) => text.includes(word.toLowerCase()));
}
const deniedWrites = (obsidian) => obsidian.writes.filter((write) => leaks(JSON.stringify(write)).length > 0);

async function withServer({ mode = "live", secret = true, proxy = false, link = true, env = SETTING, backendEnv, proxyEnv, before }, use) {
  const site = createVault({ secret, link });
  let obsidian, server;
  try {
    before?.(site.vault);
    obsidian = mode === "live" ? await startObsidian(site.vault, { secret }) : undefined;
    const start = (settings, theirs = { backendEnv, proxyEnv }) => launch({ vault: site.vault, state: path.join(site.root, "state"), logs: site.logs, mode, proxy, baseUrl: obsidian?.baseUrl, env: settings, ...theirs });
    server = await start(env);
    const answer = await use(server, { ...site, obsidian, restart: async (settings, theirs) => { await server.close(); return server = await start(settings, theirs); } });
    assertNothingOpened(server);
    return answer;
  } finally {
    await server?.close();
    await obsidian?.close();
    site.dispose();
  }
}

/** The folder itself counts: listing it gives every title. */
const isClosed = (file) => [FOLDER, NESTED, "Raccourci"].some((folder) => `${file.normalize("NFC")}/`.toLowerCase().startsWith(`${folder}/`.toLowerCase()));
/** The decision itself lists directories to follow links. Nothing else may open, list or change what is inside a denied folder. */
function assertNothingOpened(server) {
  if (process.env.SHOW) console.log([...new Set(server.opened().map((entry) => `lit: ${entry.module}`))].sort().join("\n"));
  const inside = server.opened().filter((entry) => isClosed(entry.path) && entry.module !== "services/deniedFolders.js");
  assert.deepEqual([...new Set(inside.map(({ operation, path: file, module }) => `${module}: ${operation} ${file}`))], [], "files opened without asking deniedFolders()");
}

/** A cold cache answers "not ready": wait for it, or two runs would differ for that reason alone. */
async function cacheReady(server) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (JSON.parse((await server.call("obsidian_runtime_status")).text).sharedCache?.ready) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("The vault cache did not become ready.");
}

const PROTECTION = "Protection active: 2 folders closed to AI access.";
/** The number, for the owner who wants to check, and never a name. */
async function assertProtectionStated(server) {
  const status = await server.call("obsidian_runtime_status");
  assert.deepEqual(JSON.parse(status.text).deniedFolders, { protection: PROTECTION, closedFolderCount: 2 });
  assert.deepEqual(leaks(status.raw), []);
  assert.ok(server.stderr().split("\n").includes(PROTECTION), server.stderr());
  assert.deepEqual(leaks(server.stderr()), []);
}

/**
 * Bases that made Obsidian give a closed title or property, each past a guard that read their text: written
 * out, assembled, under the name of a view, hidden in a comment or in a pattern, after a view that is not one.
 */
const LEAKING_BASES = [
  ...['file("Zorglub").properties', "file.backlinks", '(file)["backl" + "inks"]', 'this["fi" + "le"].backlinks', 'image(link("Zorglub")).toString()', 'file.asLink()//\n["as" + "File"]()',
    "1 //\n+file.backlinks/2/", '/[/\n]/.matches("a") || file.backlinks.length > 0'].map((f) => ({ formulas: { f } })),
  ...["name", "displayName"].map((name) => ({ formulas: { [name]: "file.backlinks" } })),
  { filters: { and: ["file.backlinks.length > 0"] } }, { summaries: { f: "file.backlinks" } }, { views: [null, { type: "table", name: "Table", limit: 2 }] },
  // What a view shows beside its rows: the title of a group, a column of links, the note a hidden sort puts first.
  ...[...["file.backlinks", "file.links", "krypte"].map((property) => ({ order: ["file.name"], groupBy: { property, direction: "ASC" } })), { order: ["file.name", "file.backlinks", "file.links", "file.tags"] },
    { order: ["file.name"], sort: [{ property: "file.backlinks", direction: "DESC" }], limit: 1 }].map((view) => ({ views: [{ type: "table", name: "Table", ...view }] })),
].map((base) => ({ views: [{ type: "table", name: "Table" }], ...base }));
/** The two routes on which Obsidian, or its bridge, runs the filters, formulas and sorts of a Base. */
const assertNoBaseComputed = (obsidian) =>
  assert.deepEqual(obsidian.requests.map(([, route]) => route).filter((route) => /\/bases\/.+\/query$|\/engine\/evaluate$/u.test(route)), [], "Obsidian was asked to compute a Base");

/**
 * Arguments of text that name no place in the vault. A new argument is not in this list, and must not be
 * added without an answer to one question: can it hold the path or the title of a note? If it can, add
 * its name to PATH_ARGUMENTS in deniedFoldersGate.ts instead.
 */
const NOT_A_PATH = new Set(`
  idempotencyKey planRef planRefs changeRef planId planDigest recoveryRef cursor
  expectedBeforeSha256 expectedSha256 expectedRevision expectedLine expectedDestructiveVaultAttestation
  operonId operonIds expectedOperonId parentOperonId rootOperonId parentTask blocking blockedBy
  statusId statusIds statuses priorityId priorityIds priorities pipelineIds pipelines tiers filterSetId fileTemplateId
  modified_since modified_until dateDue dateScheduled dateStarted datetimeStart datetimeEnd datetimeRepeatEnd repeat routeDate targetDateKey
  fieldEquals fieldIncludes propertyEquals tags tagsAll tagsAny fileExtensionFilter nameRegexFilter excludePaths pathExcludes
  content nextContent replacement replace description properties fields set unset value yaml json spec expression formula filters
  expectedHash sha256 color fromNode toNode nodeId edgeId fromTag toTag alertId
`.split(/\s+/u).filter(Boolean));
/** Words that could name a note in another tool: accepted only where they were read. */
const NOT_A_PATH_IN = {
  from: "operon_build_context operon_find_tasks", to: "operon_build_context operon_find_tasks", on: "operon_list_tasks operon_query_tasks",
  before: "operon_list_tasks operon_query_tasks", after: "operon_list_tasks operon_query_tasks",
  // Searches: the answers are limited to open notes.
  query: "obsidian_global_search query_tasks smart_semantic_search operon_resolve_task", noteName: "operon_resolve_task",
  search: "obsidian_search_replace obsidian_text_patch_plan operon_list_tasks operon_query_tasks",
  text: "obsidian_canvas_patch_plan obsidian_manage_canvas obsidian_text_patch_plan operon_build_context operon_find_tasks",
  // Names of properties, views, formulas and statuses.
  key: "bases_config_patch_plan bases_rows_patch_plan obsidian_frontmatter_patch_plan obsidian_get_frontmatter obsidian_manage_frontmatter obsidian_text_patch_plan",
  name: "bases_config_patch_plan bases_formula_patch_plan asset_import_plan", property: "bases_config_patch_plan", prop: "bases_query", and: "bases_config_patch_plan",
  view: "bases_config_patch_plan bases_query bases_rows_patch_plan", filter: "bases_query", status: "operon_transition_task",
  // What a Canvas shows, written as it is; the file of a node is `file`, a path.
  id: "obsidian_canvas_patch_plan", label: "obsidian_canvas_patch_plan obsidian_manage_canvas", subpath: "obsidian_canvas_patch_plan", url: "obsidian_canvas_patch_plan",
  background: "obsidian_canvas_patch_plan", nodes: "obsidian_manage_canvas", edges: "obsidian_manage_canvas",
  // Places under an external root: ExternalRootsService asks deniedFolders() itself, see the proxy parts.
  ...Object.fromEntries(["rootId", "relativePath", "sourceRelativePath", "targetRelativePath"].map((name) =>
    [name, "external_handoff external_list external_read external_stat external_references_scan external_move_plan asset_import_plan"])),
  ...Object.fromEntries(["download_url", "file_id", "file_name", "mime_type", "exceptionReason"].map((name) => [name, "asset_import_plan"])),
};
/** Each text argument of a tool, at any depth, whatever the shape around it. */
function textArguments(tool) {
  const found = new Set(), visited = new Set();
  const visit = (schema, name) => {
    if (!schema || typeof schema !== "object" || visited.has(schema)) return;
    visited.add(schema);
    if (schema.$ref) return visit(schema.$ref.slice(2).split("/").reduce((node, part) => node[part], tool.inputSchema), name);
    const shapes = ["anyOf", "oneOf", "allOf", "prefixItems"].flatMap((key) => schema[key] ?? []);
    const open = !schema.type && shapes.length === 0 && schema.enum === undefined && schema.const === undefined;
    if (name && (open || [schema.type].flat().includes("string")) && schema.enum === undefined && schema.const === undefined) found.add(name);
    for (const shape of [...shapes, schema.items, schema.additionalProperties]) visit(shape, name);
    for (const [key, value] of Object.entries(schema.properties ?? {})) { visited.delete(value); visit(value, key); }
  };
  visit(tool.inputSchema, "");
  return [...found];
}
const unclassified = (tool) => textArguments(tool).filter((name) => !PATH_ARGUMENTS.has(name) && !NOT_A_PATH.has(name) &&
  !(Object.hasOwn(NOT_A_PATH_IN, name) && NOT_A_PATH_IN[name].split(" ").includes(tool.name))).map((name) => `${tool.name}.${name}`);

const parts = {
  async rules() {
    const names = TOOL_SURFACE_REGISTRY.map((entry) => entry.name).sort();
    assert.deepEqual(Object.keys(DENIED_FOLDER_RULES).sort(), names, "every public tool states its rule in deniedFoldersGate.ts");
    assert.deepEqual(Object.keys(PROBES).sort().filter((name) => names.includes(name)), names, "every public tool has a probe in fixtures/denied-folders.mjs");
    const silent = Object.entries(PROBES).filter(([, probe]) => typeof probe === "function").filter(([, probe]) => { const { denied, open } = probe(); return denied.length + open.length === 0; });
    assert.deepEqual(silent.map(([name]) => name), [], "a probe that calls nothing proves nothing");
    const sources = readdirSync("src", { recursive: true }).map((name) => name.replace(/\\/gu, "/")).filter((name) => name.endsWith(".ts"))
      .filter((name) => /["'](?:node:)?fs(?:\/promises)?["']/u.test(readFileSync(path.join("src", name), "utf8"))).sort();
    const reviewed = readFileSync("scripts/fixtures/denied-folders-disk-access.txt", "utf8").split(/\r?\n/u).filter((line) => line && !line.startsWith("#")).sort();
    assert.deepEqual(sources.filter((name) => !reviewed.includes(name)), [], "new code with disk access: review it, then list it in fixtures/denied-folders-disk-access.txt");

    const everything = { ...UNSET, MCP_ASSET_IMPORT_ENABLED: "true", MCP_ASSET_FOLDER: "Images", MCP_SAVE_JOURNAL_DIR: "journal" };
    const tools = (await Promise.all(["live", "headless-filesystem"].map((mode) => withServer({ mode, env: everything, before: (vault) => mkdirSync(path.join(vault, "Images")) }, async (server) => (await server.client.listTools()).tools)))).flat();
    // Asset import is a Windows feature.
    assert.deepEqual([...new Set(tools.map((tool) => tool.name))].sort(), names.filter((name) => process.platform === "win32" || !name.startsWith("asset_")), "the arguments of every public tool are read");
    assert.deepEqual([...new Set(tools.flatMap(unclassified))].sort(), [], "text arguments that may name a note: see NOT_A_PATH in this file");
    const moved = { type: "object", properties: { moves: { type: "array", items: { type: "object", properties: { from: { type: "string" }, sourcePath: { type: "string" } } } } } };
    assert.deepEqual(unclassified({ name: "obsidian_notes_move_plan", inputSchema: moved }), ["obsidian_notes_move_plan.from"], "a date elsewhere, a path here");
  },

  live: () => sweep("live"),
  headless: () => sweep("headless-filesystem"),
  async readonly() { await sweep("headless-readonly"); await sweep("headless-guarded"); },

  /** Exact search on a vault without links, where it may read the folder itself instead of asking Obsidian. */
  async search() {
    const run = (secret) => withServer({ link: false, secret }, async (server) => {
      await cacheReady(server);
      const answers = [];
      for (const args of [{ query: "commun" }, { query: "Texte commun" }, { query: "comm.n", useRegex: true }, { query: "commun", caseSensitive: true }, { query: SECRETS[0] },
        { query: ".", useRegex: true, maxMatchesPerFile: 1 }, { query: "commun", searchInPath: "Clients" }]) {
        const answer = await server.call("obsidian_global_search", { responseMode: "detailed", ...args });
        assert.equal(answer.isError, false, answer.text);
        assert.match(answer.text, /Searched the open vault folder/u, "this part must cover the direct reads of the folder");
        assert.deepEqual(leaks(answer.raw.replaceAll(args.query, "")), [], JSON.stringify(args));
        answers.push(answer.raw);
      }
      return answers.map((raw) => normalise(raw, ""));
    });
    const [full, empty] = await Promise.all([run(true), run(false)]);
    assert.deepEqual(full, empty, "results, totals and messages do not depend on closed notes");
  },

  /** Without Obsidian this server computes a Base itself, on the notes left once the closed ones are set aside. */
  async "headless-bases"() {
    const table = (extra) => ({ views: [{ type: "table", name: "Table", ...extra }] });
    const bases = [table(), table({ limit: 1 }), table({ order: ["file.name", "humeur"], sort: [{ property: "file.name", direction: "DESC" }] }), table({ sort: [{ property: "note.krypte", direction: "ASC" }] }),
      table({ groupBy: { property: "note.krypte", direction: "ASC" } }),
      ...['file.name == "Zorglub"', 'file.hasLink("Zorglub")', 'file.folder == "Journal intime"', 'humeur == "calme"', "krypte == 1", "file.backlinks.length > 0", 'file("Zorglub").properties.krypte == 1']
        .map((filter) => ({ filters: { and: [filter] }, ...table() })), ...LEAKING_BASES];
    const requests = [{}, { filter: { "file.name": { contains: "Zorglub" } } }, { filter: { krypte: 1 } }, { sort: [{ prop: "file.name", dir: "desc" }], limit: 1 }];
    const run = ([mode, env], secret) => withServer({ mode, secret, link: false, env: { ...SETTING, ...env },
      before: (vault) => bases.forEach((base, index) => writeFileSync(path.join(vault, `Notes/b${index}.base`), JSON.stringify(base), "utf8")) }, async (server) => {
      const answers = [];
      for (const index of bases.keys()) for (const request of requests) answers.push(await server.call("bases_query", { base_id: `Notes/b${index}.base`, ...request }));
      return answers.map(({ raw, isError }, index) => {
        assert.deepEqual(leaks(raw), [], `${mode} b${Math.floor(index / requests.length)}`);
        assert.doesNotMatch(raw, /excludedByServerPolicy/u, "not even counted");
        // The fingerprint seals the location of the vault.
        return { isError, raw: normalise(raw, "").replace(/(bindingFingerprint\\*":\s*\\*")[0-9a-f]{64}/gu, "$1<digest>") };
      });
    });
    const modes = [["headless-filesystem", { OBSIDIAN_HEADLESS_BASES_DECLARED: "true" }], ["headless-readonly", { OBSIDIAN_HEADLESS_BASES_SELECTION: "true" }]];
    for (const mode of modes) {
      const [full, empty] = await Promise.all([run(mode, true), run(mode, false)]);
      assert.deepEqual(full, empty, `${mode[0]}: rows, totals and refusals do not depend on closed notes`);
      const served = full.filter((answer) => !answer.isError).length;
      assert.ok(served > 4, `${mode[0]} computes some Bases: ${served}`);
      console.log(`${mode[0]}: ${served} of ${full.length} queries served`);
    }
  },

  /** Plans sealed before the setting existed, then the setting, then every lifecycle call. */
  plans: () => withServer({ env: { OBSIDIAN_DENIED_FOLDERS: "" } }, async (server, { obsidian, restart, vault }) => {
    const sealed = {};
    let open;
    for (const [name, probe] of Object.entries(PROBES)) {
      if (!name.endsWith("_plan") || typeof probe !== "function" || name.startsWith("external_")) continue;
      for (const item of probe().denied) {
        const args = item.onlyIn ? item.args : item, answer = await server.call(name, args);
        const planRef = /"planRef\\*":\s*\\*"([^"\\]+)/u.exec(answer.raw)?.[1];
        assert.ok(planRef, `${name} accepts this plan without the setting: ${answer.text.slice(0, 400)}`);
        (sealed[name.slice(0, -"_plan".length)] ??= []).push({ planRef, args });
      }
    }
    open = JSON.parse((await server.call("obsidian_text_patch_plan", PROBES.obsidian_text_patch_plan().open[0])).text);
    const families = new Set(Object.keys(PROBES).filter((name) => PROBES[name] === "sealed-plan" && !/^(?:external|asset)_/u.test(name)).map((name) => name.replace(/_(?:status|apply|recover)$/u, "")));
    assert.deepEqual(new Set(Object.keys(sealed)), families, "one sealed plan per governed family");
    assert.ok(JSON.parse((await server.call("obsidian_list_pending_operations")).text).operations.length > 1);

    server = await restart(SETTING);
    const tools = new Map((await server.client.listTools()).tools.map((tool) => [tool.name, tool.inputSchema]));
    for (const [family, plans] of Object.entries(sealed)) {
      const expected = family === "bases_rows_patch" ? "denied_folders_tool_off" : "denied_folder";
      for (const { planRef, args } of plans) {
        for (const role of ["status", "apply", "recover"]) {
          if (!tools.has(`${family}_${role}`)) continue;
          const { idempotencyKey } = args, needsKey = tools.get(`${family}_${role}`).required.includes("idempotencyKey");
          const answer = await server.call(`${family}_${role}`, { planRef, ...(needsKey && { idempotencyKey }) });
          // A batch is kept with the undo texts, which forget the folder when the server starts.
          assert.equal(reason(answer), args.moves ? "undo_plan_unavailable" : expected, `${family}_${role}: ${answer.text}`);
          assert.deepEqual(leaks(answer.raw), [], `${family}_${role}`);
        }
        assert.equal(reason(await server.call(`${family}_plan`, args)), expected, `${family}_plan replayed`);
      }
    }
    const pending = JSON.parse((await server.call("obsidian_list_pending_operations")).text);
    assert.deepEqual(pending.operations.map((item) => item.planRef), [open.planRef], "only the open plan is listed");
    assert.deepEqual(deniedWrites(obsidian), []);
    const applied = await server.call("obsidian_text_patch_apply", { planRef: open.planRef, idempotencyKey: open.idempotencyKey });
    assert.equal(applied.isError, false, applied.text);
    assert.match(readFileSync(path.join(vault, OPEN), "utf8"), /x\n$/u, "an open plan still applies");
    // A task of an open note is still ticked by Obsidian; one of a closed note is refused before anything is asked.
    writeFileSync(path.join(vault, "Notes/Tâche.md"), "- [ ] Arroser\n", "utf8");
    const tick = (notePath) => ({ path: notePath, idempotencyKey: `tick-${notePath}`, operations: [{ op: "complete_task", text: "Arroser" }] });
    const ticked = await server.call("obsidian_text_patch_plan", tick("Notes/Tâche.md"));
    assert.equal(ticked.isError, false, ticked.text);
    assert.match(ticked.text, /- \[x\] Arroser/u);
    assert.equal(reason(await server.call("obsidian_text_patch_plan", tick(DENIED))), "denied_folder");
  }),

  /** External files are answered by the stdio proxy itself, in front of a shared server. */
  proxy: () => withServer({ mode: "headless-filesystem", proxy: true, env: { OBSIDIAN_DENIED_FOLDERS: "" } }, async (server, { restart, vault, root }) => {
    const move = (sourceRelativePath) => ({ rootId: "coffre", sourceRelativePath, targetRelativePath: "Notes/Sortie.md", idempotencyKey: sourceRelativePath });
    const before = JSON.parse((await server.call("external_move_plan", move(DENIED))).text);
    assert.equal(before.sourceRelativePath, DENIED, JSON.stringify(before));
    // A root may let hidden files through: those of the vault still hold closed titles.
    mkdirSync(path.join(vault, ".trash/Zorglub"), { recursive: true });
    writeFileSync(path.join(vault, ".trash/Zorglub.md"), SECRETS[0], "utf8");
    const rootsFile = path.join(root, "roots-hidden.json");
    const roots = JSON.parse(readFileSync(path.join(root, "state/roots.json"), "utf8"));
    writeFileSync(rootsFile, JSON.stringify({ ...roots, roots: roots.roots.map((item) => ({ ...item, include: ["**", ".trash/**"] })) }), "utf8");
    server = await restart({ ...SETTING, MCP_EXTERNAL_ROOTS_FILE: rootsFile });
    await assertProtectionStated(server);
    const refused = async (name, args) => {
      const answer = await server.call(name, args);
      assert.equal(reason(answer), "EXTERNAL_ROOT_PATH_NOT_ALLOWED", `${name}: ${answer.text}`);
      assert.deepEqual(leaks(answer.raw), [], name);
    };
    await refused("external_move_status", { planId: before.planId });
    // The same key would replay the receipt written before the folder was closed.
    await refused("external_move_plan", move(DENIED));
    for (const [name, probe] of Object.entries(PROBES)) {
      if (!name.startsWith("external_") || typeof probe !== "function") continue;
      for (const args of probe().denied) await refused(name, args);
      for (const args of probe().open) {
        const answer = await server.call(name, args);
        assert.equal(answer.isError, false, `${name}: ${answer.text}`);
        assert.deepEqual(leaks(answer.raw), [], name);
      }
    }
    for (const relativePath of [".trash", ".trash/Zorglub.md"]) await refused(relativePath === ".trash" ? "external_list" : "external_read", { rootId: "coffre", relativePath });
    const listed = await server.call("external_list", { rootId: "coffre", depth: 3 });
    assert.equal(listed.isError, false, listed.text);
    assert.deepEqual(JSON.parse(listed.text).entries.map((entry) => entry.path).filter((name) => name.split("/").some((part) => part.startsWith("."))), [], "no hidden folder in a list either");
    const open = JSON.parse((await server.call("external_move_plan", move(OPEN))).text);
    assert.equal(JSON.parse((await server.call("external_move_status", { planId: open.planId })).text).sourceRelativePath, OPEN);
  }),

  /** The shared server closes folders behind a proxy that knows nothing of them. */
  "proxy-unaware": () => withServer({ mode: "headless-filesystem", proxy: true, env: UNSET }, async (server, { restart, vault }) => {
    const answered = async (name, args) => { const answer = await server.call(name, args); assert.equal(answer.isError, false, `${name}: ${answer.text}`); return JSON.parse(answer.text); };
    const available = async () => Object.fromEntries((await answered("external_roots_list")).roots.map((root) => [root.id, root.available]));
    const inside = { rootId: "coffre", relativePath: OPEN }, closed = { rootId: "coffre", relativePath: DENIED };
    const move = { rootId: "voisin", sourceRelativePath: OUTSIDE.relativePath, targetRelativePath: "Payée.md", idempotencyKey: "avant-fermeture" };
    const plan = await answered("external_move_plan", move);
    // No setting anywhere: nothing changes.
    await answered("external_stat", closed);
    assert.equal("deniedFolders" in await answered("obsidian_runtime_status"), false);
    assert.doesNotMatch(server.stderr(), /Protection active/u);

    await server.startBackend(SETTING);
    for (const [name, args] of [["external_read", closed], ["external_read", inside], ["external_stat", inside], ["external_handoff", inside], ["external_list", { rootId: "coffre" }],
      ["external_list", { rootId: "secret" }], ["external_references_scan", inside], ["external_move_status", { planId: plan.planId }], ["external_move_plan", move]]) {
      const answer = await server.call(name, args);
      assert.equal(reason(answer), "EXTERNAL_ROOT_PATH_NOT_ALLOWED", `${name}: ${answer.text}`);
      assert.deepEqual(leaks(answer.raw), [], name);
    }
    assert.equal((await answered("external_read", OUTSIDE)).text, "Facture ouverte\n");
    assert.deepEqual(await available(), { coffre: false, secret: false, voisin: true });

    // A proxy that names another vault cannot place any root relative to the closed folders.
    const elsewhere = path.join(path.dirname(vault), "ailleurs");
    mkdirSync(elsewhere, { recursive: true });
    server = await restart(SETTING, { proxyEnv: { OBSIDIAN_DENIED_FOLDERS: "", OBSIDIAN_VAULT: elsewhere } });
    assert.deepEqual(await available(), { coffre: false, secret: false, voisin: false });
  }),

  /** The setting is written next to the proxy, and the shared server does not apply it: nothing is answered. */
  "proxy-alone": () => withServer({ mode: "headless-filesystem", proxy: true }, async (server, { restart }) => {
    for (const [name, args] of [["external_read", OUTSIDE], ["obsidian_read_note", { filePath: OPEN }]]) assert.equal((await server.call(name, args)).isError, false, name);
    await server.startBackend(UNSET);
    for (const [name, args] of [["obsidian_read_note", { filePath: DENIED }], ["obsidian_read_note", { filePath: OPEN }], ["external_read", OUTSIDE], ["obsidian_runtime_status", {}]]) {
      const answer = await server.call(name, args);
      assert.equal(reason(answer), "denied_folders_mismatch", `${name}: ${answer.text}`);
      assert.deepEqual(leaks(answer.raw), [], name);
    }
    // A server that has another setting: the proxy does not start, and says why.
    const failure = await restart(SETTING, { backendEnv: { ...UNSET, OBSIDIAN_DENIED_FOLDERS: "Notes" } }).then(() => undefined, (error) => error);
    assert.match(failure?.stderr ?? "started", /^OBSIDIAN_DENIED_FOLDERS: this client closes folders, but the shared server/mu);
    assert.deepEqual(leaks(failure.stderr), []);
  }),

  /** Another server without the setting keeps writing the closed notes in the same cache file. */
  "shared-cache": () => withServer({ mode: "headless-filesystem" }, async (server, { vault, root, logs }) => {
    await cacheReady(server);
    const open = await launch({ vault, state: path.join(root, "state"), logs, mode: "headless-filesystem", env: UNSET });
    try {
      await cacheReady(open);
      const calls = [["list_all_tasks", {}], ["query_tasks", {}], ["obsidian_global_search", { query: SECRETS[0] }], ["obsidian_manage_tags", { operation: "index" }], ["obsidian_runtime_status", {}]];
      for (let round = 0; round < 3; round += 1) {
        // The closed server removed these notes from the cache, so the other one misses them until it refreshes.
        for (const action of ["refresh_vault_cache", "refresh_tasks_cache"]) assert.equal((await open.call("obsidian_runtime_maintenance", { action })).isError, false, action);
        assert.notDeepEqual(leaks((await open.call("list_all_tasks")).raw), [], "the other server does serve them");
        for (const [name, args] of calls) assert.deepEqual(leaks((await server.call(name, args)).raw), [], name);
      }
    } finally { await open.close(); }
  }),

  async behaviour() {
    // Every link to a closed note has a twin to a note that does not exist.
    const twins = [["Zorglub", "Absente"], [`Zorglub#${SECRETS[0]}`, "Absente#Titre"], ["Zorglub#Rien", "Absente#Rien"], [`${FOLDER}/Zorglub`, "Ailleurs/Absente"], ["Zorglub|autre nom", "Absente|autre nom"]];
    const citing = "Citation.md", text = `---\nlié: "[[Zorglub]]"\nlie: "[[Absente]]"\n---\n${twins.flat().map((link) => `[[${link}]] ![[${link}]]`).join("\n")}\n`;
    await withServer({ before: (vault) => writeFileSync(path.join(vault, citing), text, "utf8") }, async (server, { vault, obsidian }) => {
      await cacheReady(server);
      await assertProtectionStated(server);
      const refused = async (tool, args, expected = "denied_folder") => {
        const answer = await server.call(tool, args);
        assert.equal(reason(answer), expected, `${tool} ${JSON.stringify(args)}: ${answer.text}`);
        assert.deepEqual(leaks(answer.raw), [], `${tool} ${JSON.stringify(args)}`);
        return answer.raw.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gu, "");
      };
      // Every spelling the filesystem or Obsidian could accept.
      for (const filePath of [
        "JOURNAL INTIME/zorglub.md", "Journal intime\\Zorglub.md", "Notes/../Journal intime/Zorglub.md", "./Journal intime/Zorglub.md",
        "/Journal intime/Zorglub.md", "Journal intime./Zorglub.md", "Journal intime /Zorglub.md", "Journal\u00a0intime/Zorglub.md",
        "Journal intime//Zorglub.md", "Journal intime\u200b/Zorglub.md", "Raccourci/Zorglub.md",
        `${NESTED.normalize("NFD")}/Zorglub dossier.md`, "clients/SANTÉ/Zorglub dossier.md",
      ]) await refused("obsidian_read_note", { filePath });
      for (const dirPath of ["Raccourci", "Raccourci/Nouveau"]) await refused("obsidian_list_notes", { dirPath });
      // The link in other letters: the same folder on Windows and macOS. Where the disk tells them apart, a name that exists nowhere.
      for (const [tool, key, link, rest] of [["obsidian_read_note", "filePath", "raccourci", "/Zorglub.md"], ["obsidian_list_notes", "dirPath", "RACCOURCI", "/"]]) {
        if (existsSync(path.join(vault, link))) { await refused(tool, { [key]: link + rest }); continue; }
        const said = async (folder) => (await server.call(tool, { [key]: folder + rest })).raw.replaceAll(folder, "?").replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gu, "");
        assert.equal(await said(link), await said("nulle part"), `${tool} ${link}`);
        assert.deepEqual(leaks(await said(link)), []);
      }
      await refused("bases_get_schema", { base_id: "Journal%20intime/Zorglub.base" });
      await refused("bases_get_schema", { base_id: "Journal%2520intime/Zorglub.base" });
      // The refusal is the same for a note that exists and for one that does not.
      assert.equal(await refused("obsidian_read_note", { filePath: DENIED }), await refused("obsidian_read_note", { filePath: `${FOLDER}/Rien.md` }));
      const task = async (operonId) => (await server.call("operon_get_task", { operonId })).raw.replace(/[0-9a-f]{8}-[0-9a-f-]{27}|hide001|none001/gu, "");
      assert.equal(await task("hide001"), await task("none001"));

      // Obsidian computes a Base on the closed notes too: whatever the Base and the request, it is not asked to.
      const base_id = "Notes/Tableau.base", ordinary = readFileSync(path.join(vault, base_id), "utf8");
      for (const base of LEAKING_BASES) {
        writeFileSync(path.join(vault, base_id), JSON.stringify(base), "utf8");
        await refused("bases_query", { base_id }, "denied_folders_tool_off");
      }
      writeFileSync(path.join(vault, base_id), ordinary, "utf8");
      for (const request of [{}, { filter: { "formula.un": "1" } }, { filter: { and: ["file.backlinks"] } }, { sort: [{ prop: "formula.un", dir: "asc" }] }, { evaluate: false }])
        assert.match(await refused("bases_query", { base_id, ...request }, "denied_folders_tool_off"), /obsidian_global_search and obsidian_read_note/u);
      await refused("bases_rows_patch_plan", PROBES.bases_rows_patch_plan().open[0].args, "denied_folders_tool_off");
      // The text of a Base stays readable, and its rows are open notes like the others.
      assert.match((await server.call("bases_get_schema", { base_id })).text, /"un"/u);

      // Templater may run the code of a new note, and write in it what it read elsewhere.
      const code = "<% tp.file.include('[[Zorglub]]') %>";
      for (const [tool, args] of [["obsidian_note_create_plan", { path: "Notes/Neuve.md", content: code, idempotencyKey: "code" }],
        ["obsidian_update_note", { targetType: "filePath", targetIdentifier: "Notes/Neuve.md", modificationType: "wholeFile", wholeFileMode: "overwrite", content: code }],
        ["obsidian_text_patch_plan", { path: OPEN, idempotencyKey: "code", operations: [{ op: "append_body", text: code }] }]]) {
        assert.match(await refused(tool, args, "denied_folders_template_code"), /Nothing was written/u);
      }
      assert.equal((await server.call("obsidian_global_search", { query: "<% tp" })).isError, false);
      assert.deepEqual(obsidian.writes, []);

      // Obsidian keeps closed titles and deleted notes in hidden folders, which Local REST serves by path.
      mkdirSync(path.join(vault, ".trash"), { recursive: true });
      writeFileSync(path.join(vault, ".trash/Zorglub.md"), SECRETS[0], "utf8");
      writeFileSync(path.join(vault, ".obsidian/workspace.json"), JSON.stringify({ lastOpenFiles: [DENIED] }), "utf8");
      for (const filePath of [".trash/Zorglub.md", "Notes/../.trash/Zorglub.md", ".obsidian/workspace.json", ".smart-env/smart_sources/smart_sources.ajson"]) {
        await refused("obsidian_read_note", { filePath });
        await refused("obsidian_validate_format", { filePath });
      }
      assert.equal((await server.call("obsidian_read_note", { filePath: `./${OPEN}` })).isError, false, "./ is not a hidden folder");

      // An open note may use the closed folder's name as a tag or a value: it is read, and written, like any other.
      const alike = `${NESTED}/suivi`, tagged = "Notes/Étiquette.md";
      writeFileSync(path.join(vault, tagged), `---\ntags: ["${alike}"]\nlieu: "${alike}"\n---\nTexte #${alike}\n`, "utf8");
      for (const [tool, args] of [["obsidian_get_frontmatter", { filePath: tagged, key: "tags" }], ["obsidian_get_frontmatter", { filePath: tagged, key: "lieu" }], ["obsidian_read_note", { filePath: tagged, format: "json" }],
        ["obsidian_manage_tags", { filePath: tagged, operation: "list", tags: [] }], ["obsidian_manage_tags", { filePath: tagged, operation: "add", tags: [`${alike}/2`] }],
        ["obsidian_manage_frontmatter", { filePath: tagged, operation: "set", key: "lieu", value: `${alike}/3` }], ["bases_upsert_rows", { base_id: "Notes/Tableau.base", operations: [{ file: tagged, set: { [alike]: 1 } }] }],
        ["obsidian_frontmatter_patch_plan", { path: tagged, idempotencyKey: "alike", operations: [{ op: "set", key: "lieu", value: `${alike}/4` }] }]]) {
        const answer = await server.call(tool, args);
        assert.equal(answer.isError, false, `${tool} ${JSON.stringify(args)}: ${answer.text}`);
      }

      // A note that cites a closed one keeps its text; nothing is added to it.
      const note = await server.call("obsidian_read_note", { filePath: citing });
      assert.equal(JSON.parse(note.text).content, text, note.text);
      const links = JSON.parse((await server.call("obsidian_note_links", { filePath: citing })).text);
      const mask = ({ linkText, original, linkPath, displayText, position, frontmatterKey, ...said }) => ({ ...said, subpath: said.subpath && "#" });
      const about = (pattern) => links.outgoing.filter((link) => pattern.test(link.linkPath)).map(mask);
      assert.deepEqual(about(/Zorglub/u), about(/Absente/u), "a closed note reads like an absent one");
      assert.deepEqual([links.outgoing.length, links.coverage.outgoing.total], [2 + 4 * twins.length, 2 + 4 * twins.length]);
      const counted = (pattern) => links.unresolved.filter((item) => pattern.test(item.linkText)).map((item) => item.count).sort();
      assert.deepEqual(counted(/Zorglub/u), counted(/Absente/u));
      assert.equal(links.coverage.unresolved.total, 4);
      const json = JSON.parse((await server.call("obsidian_read_note", { filePath: citing, format: "json" })).text);
      assert.equal(JSON.stringify(json).includes("unresolvedLinks"), false, "Obsidian would list the closed links apart from the absent ones");
      // The last look at an answer must not mistake the note's own text for a leak.
      for (const [tool, args] of [["obsidian_get_frontmatter", { filePath: citing, key: "lié" }], ["obsidian_global_search", { query: "autre nom", responseMode: "detailed" }], ["obsidian_manage_tags", { filePath: citing, operation: "list", tags: [] }]])
        assert.equal((await server.call(tool, args)).isError, false, tool);
      // A governed move and deletion of open notes go through, down to their receipt.
      for (const [family, args] of [["obsidian_note_move", { sourcePath: "Clients/Ouvert.md", destinationPath: "Clients/Client.md" }], ["obsidian_note_delete", { path: "Clients/Client.md", acknowledgeBacklinks: false }]]) {
        const plan = { ...args, idempotencyKey: family }, { planRef } = JSON.parse((await server.call(`${family}_plan`, plan)).text);
        const applied = await server.call(`${family}_apply`, { planRef, idempotencyKey: family });
        assert.equal(applied.isError, false, applied.text);
        // The bridge certifies a move at its second look.
        if (family === "obsidian_note_move") await server.call(`${family}_status`, { planRef });
        const settled = (await server.call(`${family}_status`, { planRef })).text;
        assert.match(settled, /"(?:graph_postflight|status)":\s*"verified"/u, `${family}: the receipt of Obsidian is read: ${settled}`);
      }
      const check = await server.call("obsidian_validate_format", { content: text, kind: "markdown" });
      assert.deepEqual(leaks(check.raw), []);

      // Renamed while the server runs: its notes would come back under the new name. Nothing answers until it is settled.
      renameSync(path.join(vault, FOLDER), path.join(vault, "Carnet"));
      await refused("obsidian_read_note", { filePath: "Carnet/Zorglub.md" }, "denied_folder_missing");
      for (const [tool, args] of [["obsidian_global_search", { query: "commun" }], ["obsidian_list_notes", { dirPath: "/" }], ["list_all_tasks", {}], ["external_list", { rootId: "coffre" }]])
        await refused(tool, args, "denied_folder_missing");
      assert.equal((await server.call("obsidian_runtime_status")).isError, false, "the state of the server stays readable");
      renameSync(path.join(vault, "Carnet"), path.join(vault, FOLDER));
      assert.equal((await server.call("obsidian_read_note", { filePath: OPEN })).isError, false, "restored: answers again");
      await refused("obsidian_read_note", { filePath: DENIED });
      assert.deepEqual(deniedWrites(obsidian), []);
      assertNoBaseComputed(obsidian);
    });
    // Without Obsidian, a Base must answer the same whether its filter matches a closed note or nothing: a refusal would spell out titles.
    await withServer({ mode: "headless-filesystem", link: false, env: { ...SETTING, OBSIDIAN_HEADLESS_BASES_SELECTION: "true" },
      before: (vault) => {
        writeFileSync(path.join(vault, "Notes/Simple.base"), "views:\n  - type: table\n    name: Table\n", "utf8");
        mkdirSync(path.join(vault, "Notes/.garde"));
        writeFileSync(path.join(vault, "Notes/.garde/Vieille.md"), "- [ ] tenture\n", "utf8");
      } }, async (server) => {
      // A hidden folder is closed to reading at any depth: search and tasks must not give its text either.
      await cacheReady(server);
      for (const [tool, args] of [["obsidian_global_search", { query: "tenture" }], ["list_all_tasks", {}], ["query_tasks", { query: "tenture" }]]) {
        const answer = await server.call(tool, args);
        assert.equal(answer.isError, false, answer.text);
        assert.doesNotMatch(answer.raw, /Vieille/u, tool);
      }
      const rows = async (contains) => normalise((await server.call("bases_query", { base_id: "Notes/Simple.base", filter: { "file.name": { contains } } })).raw, "");
      assert.equal(await rows("Zorglub"), await rows("Absente"));
    });
    // Without the setting the closed notes are ordinary notes, and the tools look exactly the same.
    let described;
    await withServer({ env: {} }, async (server) => {
      const answer = await server.call("obsidian_read_note", { filePath: DENIED });
      assert.match(answer.text, new RegExp(SECRETS[0], "u"));
      described = JSON.stringify((await server.client.listTools()).tools);
    });
    await withServer({}, async (server) => assert.equal(JSON.stringify((await server.client.listTools()).tools), described));
  },

  /** Templater may run the code of a new note: none is made from a text that already holds some, whoever wrote it there. */
  async copies() {
    await withServer({}, async (server, { vault, obsidian }) => {
      // The code may already be in the vault, built in several edits: Operon must not copy it into a new note.
      const inline = { ...obsidian.tasks.find((item) => item.operonId === "open001"), operonId: "copy001", source: "inline", line: 1 };
      const repeated = { ...inline, operonId: "copy002", source: "file", line: null, path: "Notes/Repetee.md", recurrence: { repeating: true, seriesId: "s1", occurrenceDate: null } };
      obsidian.tasks.push(inline, repeated);
      const copies = {
        "Notes/Modele.md": ["operon_create_task", { task: { source: "file", description: "x", targetFolder: "Notes", fileTemplateId: "tpl2" } }],
        "Notes/Repetee.md": ["operon_transition_task", { operonId: "copy002", statusId: "st_2" }],
        inline: ["operon_convert_task", { operonId: "copy001", target: "file", targetFolder: "Notes", fileTemplateId: "tpl2" }],
      };
      const holds = (place, content) => place === "inline" ? inline.description = content : writeFileSync(path.join(vault, place), content, "utf8");
      for (const place of Object.keys(copies)) holds(place, "simple");
      for (const [place, [tool, args]] of Object.entries(copies)) {
        const request = () => ({ ...args, ...(args.operonId ? { expectedRevision: inline.revision } : {}), idempotencyKey: randomUUID(), dryRun: true });
        const answer = await server.call(tool, request());
        assert.equal(answer.isError, false, `${tool}: ${answer.text}`);
        holds(place, "<% tp.date.now() %>");
        assert.equal(reason(await server.call(tool, request())), "denied_folders_template_code", tool);
        holds(place, "simple");
      }
      // Undoing a deletion makes the note again.
      for (const [name, content] of [["Rendue", "simple"], ["Codee", "<% tp.date.now() %>"]]) {
        const request = { path: `Notes/${name}.md`, idempotencyKey: randomUUID() };
        writeFileSync(path.join(vault, request.path), content, "utf8");
        const { planRef } = JSON.parse((await server.call("obsidian_note_delete_plan", request)).text);
        const deleted = await server.call("obsidian_note_delete_apply", { planRef, idempotencyKey: request.idempotencyKey });
        assert.equal(existsSync(path.join(vault, request.path)), false, deleted.text);
        const undo = await server.call("obsidian_undo_plan", { changeRef: planRef, idempotencyKey: randomUUID() });
        assert.equal(content === "simple" ? JSON.parse(undo.text).state : reason(undo), content === "simple" ? "planned" : "denied_folders_template_code", undo.text);
      }
    });
    await withServer({ mode: "headless-filesystem" }, async (server, { vault }) => {
      // For Obsidian, a note moved from outside is a new one: Templater would run the code it holds.
      const from = "Notes/Assemblee.md", item = { sourcePath: from, targetPath: "Notes/Deplacee.md" };
      const moves = [true, false].flatMap((dryRun) => [(expectedMtime) => ["obsidian_move_note", { ...item, expectedMtime, dryRun }],
        ...["batch_move", "archive"].map((operation) => (expectedMtime) => ["obsidian_admin_filesystem", { operation, archiveDir: "Notes/Rangees", items: [{ ...item, expectedMtime }], dryRun }])]);
      for (const [content, moved] of [["<% tp.date.now() %>", false], ["simple", true]]) for (const move of moves) {
        writeFileSync(path.join(vault, from), content, "utf8");
        const [tool, args] = move(Math.round(statSync(path.join(vault, from)).mtimeMs)), answer = await server.call(tool, args), label = `${tool} ${JSON.stringify(args)}: ${answer.text}`;
        assert.equal(/denied_folders_template_code/u.test(answer.raw), !moved, label);
        assert.equal(existsSync(path.join(vault, from)), !moved || args.dryRun, label);
        for (const place of [item.targetPath, "Notes/Rangees/Assemblee.md"]) rmSync(path.join(vault, place), { force: true });
      }
    });
  },

  async startup() {
    const site = createVault();
    try {
      for (const folder of ["Clients, anciens", "anciens"]) mkdirSync(path.join(site.vault, folder));
      const wrong = [
        ["Journal intimes", /"Journal intimes" is not a folder of this vault/u], ["Journal*", /plain folder name/u], ['"Journal intime"', /without wildcards or quotes/u],
        ["Clients/../Journal intime", /must not contain/u], [`C:/${FOLDER}`, /written from the vault root/u], [",", /names no folder/u],
        ...["/", ".", "./", "\\", "//", "/.", `${FOLDER}, /`, `${FOLDER}, .`, '["/"]', '["Journal intime", "."]'].map((value) => [value, /would close the whole vault/u]),
        ...["[", "[]x", '["Journal intime"', '["Journal intime", 3]', '["Journal intime", ""]', "[Journal intime]"].map((value) => [value, /not a JSON list of folder names/u]), ["[]", /names no folder/u],
        // Two folders, or one whose name holds a comma? Both exist: the owner decides.
        ...["Clients, anciens", "clients,anciens", "Clients , Anciens", `${FOLDER}, Clients, anciens`, "Clients, anciens, Notes"].map((value) => [value, /"Clients, anciens" is a folder of this vault, and a comma also separates two names.*\["Clients, anciens"\]/u]),
        [`${FOLDER}, ${OPEN}`, /is not a folder of this vault/u],
      ];
      for (const [value, message] of wrong) assert.throws(() => configureDeniedFolders(value, site.vault), message, value);
      assert.throws(() => configureDeniedFolders(FOLDER, undefined), /OBSIDIAN_VAULT must also give the vault folder/u);
      configureDeniedFolders(` journal intime ,Clients\\${"Santé".normalize("NFD")}/ `, site.vault);
      assert.ok(deniedFolders().denies(DENIED) && deniedFolders().denies(`${NESTED}/x.md`), "case, spaces, separators and Unicode forms do not matter");
      for (const value of ['["Clients, anciens"]', ' [ "clients, ANCIENS/" , "Journal intime" ] ']) {
        const denied = configureDeniedFolders(value, site.vault);
        assert.deepEqual(["Clients, anciens/a.md", "Clients/a.md", "anciens/a.md"].map((file) => denied.denies(file)), [true, false, false], value);
        assert.ok(createVaultExclusionMatcher(denied.excludePatterns).ignores("Clients, anciens/a.md"), value);
      }
      // A trailing separator is not a doubt, and "Clients" next to "Clients, anciens" is not one either.
      assert.equal(configureDeniedFolders("Clients,\nanciens,", site.vault).summary.closedFolderCount, 2);
      // Hidden files of the vault, and only of the vault: an external root may live under a dot folder.
      const denied = configureDeniedFolders(FOLDER, site.vault), hidden = (...parts) => denied.hidesAbsolute(path.join(...parts));
      assert.deepEqual([hidden(site.vault, ".trash/a.md"), hidden(site.vault, "Notes/../.obsidian"), hidden(site.vault, "Notes/a.md"), hidden(site.vault), hidden(site.root, ".config/a.md")], [true, true, false, false, false]);
      assert.deepEqual(["/.trash/a.md", ".\\.trash", "./Notes/a.md", ".", "/"].map((value) => denied.hides(value)), [true, true, false, false, false]);
      // The search workers only know the patterns: they must hold the name on disk, however the owner wrote it.
      const patterns = configureDeniedFolders(`${FOLDER}.`, site.vault).excludePatterns;
      assert.ok(createVaultExclusionMatcher(patterns).ignores(DENIED), patterns.join(" "));

      // The real server says why, and does not start.
      const attempt = (index, env) => launch({ vault: site.vault, state: path.join(site.root, `state-${index}`), logs: site.logs, mode: "headless-readonly", env })
        .then((server) => server.close(), (error) => error.stderr ?? String(error));
      const names = ["OBSIDIAN_DENIED_FOLDER", "OBSIDIAN_DENY_FOLDERS", "OBSIDIAN_DENIED_FOLDERS ", "Obsidian_Denied_Folders", "OBSIDIAN-DENIED-FOLDERS", "DENIED_FOLDERS", "OBSIDIAN_DENIED_PATHS", "OPTIMIKE_DENIED_FOLDERS", "OBSIDIAN_DENEID_FOLDERS", "OBSIDIAN_DEINED_FOLDERS", "OBSIDIAN_DENYLIST"];
      for (const name of names) assert.throws(() => assertSettingName(["PATH", name]), new RegExp(`"${name}" .*OBSIDIAN_DENIED_FOLDERS`, "u"), name);
      assertSettingName(["PATH", "OBSIDIAN_VAULT", "OBSIDIAN_DENIED_FOLDERS", "MCP_EXTERNAL_ROOTS_FILE", "NODE_OPTIONS",
        // Someone else's variables, or a first name: no reason not to start.
        "OBSIDIAN_VAULT_DENIS", "OBSIDIAN_GARDENING_VAULT", "DENIS_FOLDER", "GARDENING_FOLDER", "OBSIDIAN_DAILY_FOLDER"]);
      // A setting nobody reads must not look like a closed folder: neither the server nor the proxy starts.
      const misnamed = await Promise.all([attempt("singular", { OBSIDIAN_DENIED_FOLDER: FOLDER }), attempt("case", { Obsidian_Denied_Folders: FOLDER }),
        launch({ vault: site.vault, state: path.join(site.root, "state-proxy"), logs: site.logs, mode: "headless-readonly", proxy: true, proxyEnv: { OBSIDIAN_DENIED_FOLDER: FOLDER } }).then((server) => server.close(), (error) => error.stderr ?? String(error))]);
      for (const stderr of misnamed) assert.match(stderr ?? "it started", /denied_folders_invalid: "Obsidian_Denied_Folders"|denied_folders_invalid: "OBSIDIAN_DENIED_FOLDER" /u);
      const [typo, assets] = await Promise.all([
        attempt("typo", { OBSIDIAN_DENIED_FOLDERS: "Journal intimes" }),
        attempt("assets", { ...SETTING, MCP_ASSET_IMPORT_ENABLED: "true", MCP_ASSET_FOLDER: `${FOLDER}/Images` }),
      ]);
      assert.match(typo ?? "", /denied_folders_invalid: OBSIDIAN_DENIED_FOLDERS: "Journal intimes" is not a folder of this vault/u);
      assert.match(assets ?? "", /MCP_ASSET_FOLDER is inside a denied folder/u);
    } finally { site.dispose(); }
  },
};

/** Refusals that say nothing of a note. The others would mean that the probe never reached the check. */
const REFUSED = new Set(["denied_folder", "EXTERNAL_ROOT_PATH_NOT_ALLOWED"]);
/** Changing an open item that a closed one refers to would change the closed one: refused, and documented as such. */
const LINKED_TO_CLOSED = new Set([
  "live obsidian_note_delete_plan open[0]", "live obsidian_note_move_plan denied[2]", "live operon_set_relationships denied[0]",
  "live operon_transition_task denied[1]", "live operon_update_task denied[1]", "live operon_update_tasks denied[0]",
]);
/**
 * Calls this mode answers with another refusal, with or without closed folders.
 * Any other one means that the probe never reached the check it is there for.
 */
const NOT_IN_THIS_MODE = {
  live: { external_references_scan: "EXTERNAL_ROOT_CAPABILITY_DENIED", external_move_plan: "EXTERNAL_ROOT_CAPABILITY_DENIED" }, // the proxy part covers both
  headless: {
    external_references_scan: "EXTERNAL_ROOT_CAPABILITY_DENIED", external_move_plan: "EXTERNAL_ROOT_CAPABILITY_DENIED",
    bases_get_schema: "base_schema_requires_obsidian", bases_query: "base_query_requires_obsidian", smart_semantic_search: "semantic_index_unavailable",
    // Without Obsidian, a hidden note could hold any task: Operon reads are refused as with any other exclusion.
    operon_get_task: "operon_filesystem_inventory_incomplete", operon_list_tasks: "operon_filesystem_inventory_incomplete", operon_query_tasks: "operon_filesystem_inventory_incomplete",
    ...Object.fromEntries(["convert_task", "create_task", "set_pinned", "set_relationships", "transition_task", "update_recurrence", "update_task", "update_tasks"]
      .map((name) => [`operon_${name}`, "operon_filesystem_desktop_required"])),
  },
};

/** Same answers with secret notes in the closed folders and with nothing in them, down to the counts. */
async function sweep(mode) {
  const run = (secret) => withServer({ mode, secret }, async (server, { obsidian, root }) => {
    await cacheReady(server);
    const seen = new Map();
    const names = (await server.client.listTools()).tools.map((tool) => tool.name).sort();
    for (const name of names) {
      assert.ok(PROBES[name], `${name} needs a probe`);
      if (typeof PROBES[name] !== "function") continue;
      const probe = PROBES[name]();
      for (const kind of ["denied", "open"]) {
        for (const [index, item] of probe[kind].entries()) {
          if (item.onlyIn && item.onlyIn !== mode) continue;
          const answer = await server.call(name, item.onlyIn ? item.args : item);
          const label = `${mode} ${name} ${kind}[${index}]`;
          assert.deepEqual(leaks(answer.raw), [], `${label}: ${answer.raw.slice(0, 1500)}`);
          seen.set(label, { ...answer, name, kind, raw: normalise(answer.raw, root) });
        }
      }
    }
    if (obsidian) {
      assert.deepEqual(deniedWrites(obsidian), [], `${mode}: nothing is written in a denied folder`);
      assertNoBaseComputed(obsidian);
    }
    return seen;
  });
  const [full, empty] = await Promise.all([run(true), run(false)]);
  const unexpected = [], differences = [], elsewhere = NOT_IN_THIS_MODE[mode] ?? NOT_IN_THIS_MODE.headless;
  for (const [label, answer] of full) {
    const other = empty.get(label).raw;
    if (LINKED_TO_CLOSED.has(label)) assert.equal(reason(answer), "denied_folder", label);
    else if (answer.raw !== other) {
      const at = [...answer.raw].findIndex((char, index) => char !== other[index]);
      differences.push(`${label}\n  with    …${answer.raw.slice(Math.max(0, at - 150), at + 150)}\n  without …${other.slice(Math.max(0, at - 150), at + 150)}`);
    }
    if ((DENIED_FOLDER_RULES[answer.name] === "disabled" || (mode === "live" && DENIED_FOLDER_RULES[answer.name] === "without-obsidian")) && other.length > 0) {
      assert.equal(reason(answer), "denied_folders_tool_off", label);
      assert.match(answer.text, /turned off because the vault owner closed one or more folders[^"]+(?:operon_\w+|bases_get_schema|obsidian_frontmatter_patch_plan|ask the vault owner)/u, label);
      continue;
    }
    // A closed task is unknown, like a task that never existed.
    const expected = answer.kind === "open" ? !answer.isError : REFUSED.has(reason(answer)) || (answer.name === "operon_get_task" && /"code\\*":\s*\\*"NOT_FOUND/u.test(answer.raw));
    if (!expected && !LINKED_TO_CLOSED.has(label) && (reason(answer) ?? "none") !== elsewhere[answer.name]) unexpected.push(`${label}: ${answer.text.slice(0, 300)}`);
  }
  assert.deepEqual(differences, [], `${mode}: these answers depend on closed notes`);
  assert.deepEqual(unexpected, [], `${mode}: closed calls must be refused for that reason, open calls must succeed`);
  console.log(`${mode}: ${full.size} calls`);
}

function normalise(raw, root) {
  return (root ? raw.replaceAll(JSON.stringify(JSON.stringify(root).slice(1, -1)).slice(1, -1), "<root>").replaceAll(JSON.stringify(root).slice(1, -1), "<root>") : raw)
    .replace(/optimike-denied-\w+/gu, "<root>")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu, "<id>").replace(/probe-\w+/gu, "<key>")
    // Both seal the location of the vault, which differs between the two runs.
    .replace(/((?:plan|rules)Digest\\*":\s*\\*")[0-9a-f]{64}/gu, "$1<digest>")
    .replace(/127\.0\.0\.1:\d+/gu, "<host>").replace(/\d\d:\d\d:\d\d [AP]M \| \d\d-\d\d-\d{4}/gu, "<date>")
    .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z?/gu, "<date>").replace(/\b\d{12,}(?:\.\d+)?\b/gu, "<time>")
    .replace(/(timings_ms\\*":\s*)\{[^}]*\}/gu, "$1<timings>")
    .replace(/(\\*"[A-Za-z_]*(?:Ms|_ms|Sec|Seconds)\\*":\s*)[\d.]+/gu, "$1<n>");
}

const wanted = process.argv.slice(2);
for (const name of wanted.length ? wanted : Object.keys(parts)) {
  const started = Date.now();
  await parts[name]();
  console.log(`ok ${name} (${Math.round((Date.now() - started) / 100) / 10} s)`);
}
