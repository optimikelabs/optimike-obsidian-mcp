import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { BasesQueryResult, fakeBaseQueryHandler } from "./bases-engine-fixture.mjs";

// Runs the real query route of the Bridge plugin against a synthetic vault and
// a synthetic `base:query` handler (the Obsidian Desktop boundary).
const bridgeModules = {};

/** `exported`: what this Obsidian gives a plugin beside the usual classes. */
function loadBridge(exported = { BasesQueryResult }) {
  return bridgeModules[Object.keys(exported).join()] ??= (async () => {
    const bundle = await build({
      entryPoints: [fileURLToPath(new URL("./main.ts", import.meta.url))],
      bundle: true,
      format: "cjs",
      platform: "node",
      target: "node22",
      external: ["obsidian"],
      write: false,
      logLevel: "silent",
    });
    const loaded = { exports: {} };
    const nativeRequire = createRequire(import.meta.url);
    class TFile {}
    const obsidian = {
      Plugin: class {
        register() {}
      },
      PluginSettingTab: class {},
      Setting: class {},
      TFile,
      apiVersion: "1.15.1",
      ...exported,
      parseYaml: JSON.parse,
      stringifyYaml: (value) => JSON.stringify(value),
    };
    new Function("module", "exports", "require", bundle.outputFiles[0].text)(
      loaded,
      loaded.exports,
      (id) => (id === "obsidian" ? obsidian : nativeRequire(id)),
    );
    return { Bridge: loaded.exports.default, TFile };
  })();
}

const BASE_PATH = "Bases/Work.base";
const BASE = {
  formulas: { label: "link(file, file.name)", shout: 'file.name + "!"' },
  views: [{ type: "table", name: "Top", limit: 2, filters: 'file.inFolder("Notes")' }],
};
const NOTES = ["Notes/a.md", "Notes/b.md", "Notes/c.md", "Other/z.md"];
const TABLE = {
  "link(file, file.name)": (row) => `[[${row.name}]]`,
  'file.name + "!"': (row) => `${row.name}!`,
};

async function queryRoute({
  baseText = JSON.stringify(BASE),
  engine = true,
  notes = NOTES,
  table = TABLE,
  removedAfterSelection,
  values = {},
  resolvedLinks = {},
  frontmatter,
  exported,
} = {}) {
  const { Bridge, TFile } = await loadBridge(exported);
  const files = new Map();
  const add = (path) => {
    const file = new TFile();
    file.path = path;
    file.extension = path.split(".").pop();
    file.basename = path.split("/").pop().replace(/\.[^.]+$/u, "");
    file.stat = { size: 1, ctime: 1, mtime: 1 };
    files.set(path, file);
  };
  [BASE_PATH, ...notes].forEach(add);
  const vault = Object.create({
    cachedRead: async (file) => (file.path === BASE_PATH ? baseText : ""),
  });
  Object.assign(vault, {
    read: async (file) => (file.path === BASE_PATH ? baseText : ""),
    getFiles: () => [...files.values()],
    getMarkdownFiles: () => [...files.values()].filter((file) => file.extension === "md"),
    getFileByPath: (path) => files.get(path) ?? null,
    getAbstractFileByPath: (path) => files.get(path) ?? null,
    on: () => ({}),
  });
  const calls = [];
  const plugin = new Bridge();
  const rows = notes.map((path) => ({ path, name: path.split("/").pop(), values: typeof values === "function" ? values(path, plugin) : values[path] }));
  const nativeQuery = fakeBaseQueryHandler(vault, { rows, table, calls });
  const handler = async (params) => {
    const result = await nativeQuery(params);
    if (removedAfterSelection) files.delete(removedAfterSelection);
    return result;
  };
  const routes = new Map();
  const api = {
    addRoute(path) {
      const route = routes.get(path) ?? {
        get(h) {
          route.get = h;
          return route;
        },
        post(h) {
          route.post = h;
          return route;
        },
        put() {
          return route;
        },
      };
      routes.set(path, route);
      return route;
    },
  };
  plugin.app = {
    workspace: { onLayoutReady: (callback) => callback() },
    plugins: { plugins: { "obsidian-local-rest-api": { getPublicApi: () => api } } },
    metadataCache: {
      resolvedLinks,
      getFileCache: (file) => ({
        frontmatter: frontmatter?.[file.path] ?? {
          status: file.basename === "b" ? "closed" : "open",
          priority: file.basename === "c" ? 1 : 2,
        },
      }),
    },
    // Obsidian knows a property under one name, whatever the case a note uses.
    metadataTypeManager: { getPropertyInfo: (name) => ({ name: name.toLowerCase() }) },
    cli: { handlers: new Map(engine ? [["base:query", { handler }]] : []) },
    vault,
  };
  plugin.manifest = { id: "obsidian-bases-bridge", version: "test" };
  plugin.settings = {
    engineEnabled: false,
    instanceId: "instance",
    allowAtomicBaseWrites: false,
    allowLegacyConfigWrites: false,
  };
  plugin.bindingFingerprint = "a".repeat(64);
  await plugin.registerRestExtension();
  return async (body, { qualified = false } = {}) => {
    const prefix = qualified ? "/extensions/obsidian-bases-bridge" : "";
    const post = routes.get(`${prefix}/bases/:id(*)/query`).post;
    let status = 200;
    let payload;
    const res = {
      status(code) {
        status = code;
        return this;
      },
      json: (value) => (payload = value),
    };
    await post({ params: { id: BASE_PATH }, body }, res);
    return { status, payload, calls, sha256: createHash("sha256").update(baseText, "utf8").digest("hex") };
  };
}

test("the columns of the requested view are in props, under the names of the Base", async () => {
  const views = [
    { type: "table", name: "Main", order: ["file.name", "status", "note.priority", "note.status", "formula.shout", "file"] },
    { type: "cards", name: "Other", order: ["Priority"] },
    { type: "table", name: "Sorted", sort: [{ property: "status", direction: "ASC" }] },
  ];
  const propsOf = async (base, body) => {
    const { payload } = await (await queryRoute({ baseText: JSON.stringify(base), notes: ["Notes/a.md"] }))(body);
    return JSON.parse(JSON.stringify(payload.rows[0].props));
  };
  const plain = { formulas: { shout: 'file.name + "!"' }, views };
  assert.deepEqual(await propsOf(plain, {}), { "file.name": "a", status: "open", "note.priority": 2 }, "the first view when none is asked");
  assert.deepEqual(await propsOf(plain, { view: "Other" }), { Priority: 2 }, "Obsidian shows a property whatever its case");
  assert.deepEqual(await propsOf(plain, { view: "Sorted" }), {}, "a sort is not a column");
  assert.deepEqual(await propsOf(plain, { evaluate: true }), { "file.name": "a", status: "open", "note.priority": 2, shout: "a.md!" }, "a formula keeps its own name and rules");
  assert.deepEqual(await propsOf({ ...plain, properties: { "note.status": { displayName: "State" }, priority: {} } }, {}),
    { "file.name": "a", "note.status": "open", priority: 2 }, "what was returned stays, and nothing is repeated under another name");
});

/** Six notes out of order: two groups of two, one of one, and a note without the property. */
const STATE = { "Notes/a.md": "open", "Notes/b.md": "closed", "Notes/c.md": "open", "Notes/d.md": "closed", "Notes/e.md": undefined, "Notes/f.md": "paused" };
const STATES = { notes: Object.keys(STATE), values: Object.fromEntries(Object.entries(STATE).map(([name, state], index) => [name, { ...(state && { "note.state": state }), "note.rank": index }])) };
const grouped = (view) => queryRoute({ ...STATES, baseText: JSON.stringify({ views: [{ type: "table", name: "Grouped", order: ["file.name"], groupBy: { property: "state", direction: "DESC" }, ...view }] }) });
const shape = ({ rows }) => rows.map(({ file, group }) => `${file.name}:${group}`).join(" ");
const plain = (value) => JSON.parse(JSON.stringify(value));

test("a grouped view comes back in the order of its groups, each row with its group", async () => {
  const { payload } = await (await grouped())({});
  assert.equal(shape(payload), "f:paused a:open c:open b:closed d:closed e:null");
  assert.deepEqual(plain(payload.groups), { property: "state", order: "DESC", total: 4,
    list: [{ key: "paused", rows: 1 }, { key: "open", rows: 2 }, { key: "closed", rows: 2 }, { key: null, rows: 1 }] });
  assert.deepEqual(payload.warnings, []);
  assert.equal(shape((await (await grouped({ groupBy: { property: "note.state", direction: "ASC" } }))({})).payload), "b:closed d:closed a:open c:open f:paused e:null");
  // A board shows the notes without a value first.
  assert.equal(shape((await (await grouped({ type: "kanban" }))({})).payload), "e:null f:paused a:open c:open b:closed d:closed");
});

test("the limit of the view and the page each cut a group, and the answer says where", async () => {
  // As on screen, the limit keeps the first rows of the sort, then the groups are made.
  const limited = (await (await grouped({ limit: 3 }))({})).payload;
  assert.equal(shape(limited), "a:open c:open b:closed");
  assert.deepEqual(plain(limited.groups.list), [{ key: "open", rows: 2 }, { key: "closed", rows: 1 }]);
  const query = await grouped();
  const page = async (number) => (await query({ limit: 2, page: number })).payload;
  assert.equal(shape(await page(2)), "c:open b:closed");
  assert.deepEqual(plain((await page(2)).groups.list), [{ key: "paused", rows: 1, before: 1 }, { key: "open", rows: 2, before: 1 }, { key: "closed", rows: 2 }, { key: null, rows: 1 }]);
  assert.deepEqual(plain((await page(3)).groups.list[2]), { key: "closed", rows: 2, before: 1 });
});

test("a request filter narrows the groups; a request sort replaces their arrangement and says so", async () => {
  const query = await grouped();
  const { payload } = await query({ filter: { "file.name": { in: ["a", "b", "d"] } } });
  assert.equal(shape(payload), "a:open b:closed d:closed");
  assert.deepEqual(plain(payload.groups.list), [{ key: "open", rows: 1 }, { key: "closed", rows: 2 }]);
  const sorted = (await query({ sort: [{ prop: "file.name", dir: "asc" }] })).payload;
  assert.equal(shape(sorted), "a:open b:closed c:open d:closed e:null f:paused");
  assert.deepEqual(sorted.warnings, ["These rows follow the requested sort, not the groups of the view."]);
  assert.equal(sorted.groups.total, 4);
});

test("past 50 groups, the answer describes those of the page and gives their position", async () => {
  const notes = Array.from({ length: 60 }, (_, index) => `Notes/n${String(index).padStart(2, "0")}.md`);
  const values = Object.fromEntries(notes.map((name) => [name, { "note.state": name.slice(-5, -3) }]));
  const query = await queryRoute({ notes, values, baseText: JSON.stringify({ views: [{ type: "table", name: "V", order: [], groupBy: { property: "state", direction: "ASC" } }] }) });
  const { groups } = (await query({ limit: 2, page: 2 })).payload;
  assert.deepEqual(plain(groups), { property: "state", order: "ASC", total: 60, list: [{ key: "02", rows: 1, position: 3 }, { key: "03", rows: 1, position: 4 }] });
});

test("the file columns a view shows carry Obsidian's values, computed for the rows of the page only", async () => {
  const view = { type: "table", name: "Files", order: ["file.name", "file.links", "file.tags", "file.fullname", "file.unknown", "file.size"] };
  const seen = [], links = { get "file.links"() { seen.push("b"); return ["[[a|A]]", "[[c|C]]"]; }, "file.tags": [], "file.fullname": "b.md" };
  const options = { notes: ["Notes/a.md", "Notes/b.md"], values: { "Notes/a.md": { get "file.links"() { seen.push("a"); return []; } }, "Notes/b.md": links }, baseText: JSON.stringify({ views: [view] }) };
  const { payload } = await (await queryRoute(options))({ limit: 1, page: 2 });
  assert.deepEqual(plain(payload.rows[0].props), { "file.name": "b", "file.links": ["[[a|A]]", "[[c|C]]"], "file.tags": [], "file.fullname": "b.md", "file.unknown": null, "file.size": 1 });
  assert.deepEqual(seen, ["b"]);
  const configured = JSON.stringify({ properties: { "file.tags": { displayName: "Tags" }, "file.links": {} }, views: [{ ...view, order: ["file.tags"] }] });
  assert.deepEqual(plain((await (await queryRoute({ ...options, baseText: configured }))({ page: 1 })).payload.rows[1].props), { "file.tags": [] }, "a configured column too, when the view shows it");
  const without = (await (await queryRoute({ ...options, exported: {} }))({})).payload;
  assert.deepEqual(plain(without.rows[1].props), { "file.name": "b", "file.size": 1 }, "left out, so that the server says it");
});

test("a view sorted by a property it does not show keeps the order and the rows of the screen", async () => {
  const ask = async (view, { exported, ...request } = {}) => (await (await queryRoute({ ...STATES, exported,
    table: { "rank * -1": (row) => -row.values["note.rank"] },
    baseText: JSON.stringify({ formulas: { back: "rank * -1" }, views: [{ type: "table", name: "V", order: ["file.name"], ...view }] }) }))(request)).payload;
  const names = ({ rows }) => rows.map(({ file }) => file.name).join("");
  const by = (property, direction) => ({ sort: [{ property, direction }] });
  const sorted = await ask(by("note.rank", "DESC"));
  assert.deepEqual([names(sorted), sorted.viewSort], ["fedcba", "applied"]);
  assert.ok(!("rank" in sorted.rows[0].props) && !("note.rank" in sorted.rows[0].props), "it stays a column the view does not show");
  assert.equal(names(await ask({ ...by("rank", "DESC"), limit: 2 })), "fe", "the limit keeps the rows of the screen");
  assert.equal(names(await ask(by("formula.back", "ASC"))), "fedcba");
  assert.equal(names(await ask({ sort: [{ property: "state", direction: "ASC" }, { property: "rank", direction: "DESC" }] })), "dbcafe");
  const both = await ask({ ...by("rank", "DESC"), groupBy: { property: "state", direction: "ASC" }, limit: 4 });
  assert.equal(shape(both), "d:closed c:open f:paused e:null");
  // A name the screen does not know is skipped there too: nothing is missing.
  for (const property of ["never", "Rank", "file.properties", "formula.gone"]) {
    const skipped = await ask(by(property, "DESC"));
    assert.deepEqual([names(skipped), skipped.viewSort], ["abcdef", "applied"], property);
  }
  assert.ok(!("viewSort" in await ask(by("file.name", "DESC"))), "a sort on a shown column was already applied");
  assert.deepEqual([names(await ask(by("note.rank", "DESC"), { exported: {} })), (await ask(by("note.rank", "DESC"), { exported: {} })).viewSort], ["abcdef", undefined]);
  assert.equal(BasesQueryResult.prototype.applySort.name, "applySort", "the class of Obsidian is given back");
});

test("a sort on a shown column the screen does not know is skipped, as on screen", async () => {
  // By name: Abel, Basile, Milo. By path: Milo, Abel, Basile.
  const values = { "A/Milo.md": { "note.rank": 1, "note.empty": null }, "B/Abel.md": { "note.rank": 2 }, "Basile.md": { "note.rank": 3 } };
  const ask = async (property, more = {}, direction = "DESC") => {
    const view = { type: "table", name: "V", order: ["file.name", property], sort: [{ property, direction }], ...more };
    const { rows, viewSort, warnings } = (await (await queryRoute({ notes: Object.keys(values), values, baseText: JSON.stringify({ formulas: { same: "rank" }, views: [view] }) }))({ evaluate: false })).payload;
    return [rows.map(({ file }) => file.name).join(" "), viewSort, warnings.length];
  };
  for (const property of ["never", "note.never", "Rank", "note.Rank", "file.properties", "formula.gone"]) {
    assert.deepEqual(await ask(property), ["Abel Basile Milo", undefined, 0], property);
  }
  assert.deepEqual(await ask("note.Rank", { limit: 2 }), ["Abel Basile", undefined, 0], "the limit keeps the notes of the screen");
  assert.equal((await ask("rank"))[0], "Basile Abel Milo");
  assert.equal((await ask("empty"))[0], "Milo Abel Basile", "a key without a value is known: every note ties");
  assert.equal((await ask("never", { order: ["never"], sort: [{ property: "never", direction: "ASC" }, { property: "rank", direction: "DESC" }] }))[0], "Basile Abel Milo", "the next sort then decides");
});

test("sort and filter of a request read a property as its column shows it, whatever the case of its name", async () => {
  const frontmatter = { "a.md": { prio: 3 }, "b.md": { prio: 1 }, "c.md": { prio: 5 }, "d.md": { Prio: 2 }, "e.md": { prio: 4, Prio: 0 } };
  for (const properties of [undefined, { "note.Prio": {} }, { prio: {} }]) {
    const column = properties?.prio ? "prio" : "note.Prio";
    const query = await queryRoute({ notes: Object.keys(frontmatter), frontmatter, baseText: JSON.stringify({ properties, views: [{ type: "table", name: "V", order: ["file.name", "note.Prio"] }] }) });
    const ask = async (request) => { const { rows, warnings } = (await query({ evaluate: false, ...request })).payload;
      assert.deepEqual(plain(warnings), []);
      return rows.map(({ file, props }) => `${file.name}${props[column]}`).join(" "); };
    const shown = properties?.prio ? ["b1 d2 a3 e4 c5", "a3 c5 e4"] : ["e0 b1 d2 a3 c5", "a3 c5"];
    assert.equal(await ask({ sort: [{ prop: column, dir: "asc" }] }), shown[0]);
    assert.equal(await ask({ filter: { [column]: { gte: 3 } } }), shown[1]);
    assert.equal(await ask({ filter: { and: [`${column} == 2`] } }), "d2");
  }
});

test("a requested sort that changes nothing is announced, and a grouped view keeps its groups", async () => {
  const ask = async (view, ...props) => plain((await (await queryRoute({ ...STATES, baseText: JSON.stringify({ views: [{ type: "table", name: "V", order: ["file.name"], ...view }] }) }))({ sort: props.map((prop) => ({ prop, dir: "desc" })), evaluate: false })).payload);
  const files = " File columns it sorts by: file.name, file.path, file.folder, file.ext, file.size, file.ctime, file.mtime.";
  const nothing = (names) => `\`sort\` changes nothing for ${names}: none of these rows has a value it can sort by.`;
  for (const prop of ["file.backlinks", "file.tags", "file.links", "file.basename"]) assert.deepEqual((await ask({}, prop)).warnings, [nothing(prop) + files], prop);
  for (const prop of ["never", "formula.gone"]) assert.deepEqual((await ask({}, prop)).warnings, [nothing(prop)], prop);
  assert.deepEqual((await ask({}, "never", "file.tags", "file.name")).warnings, [nothing("never, file.tags") + files]);
  assert.deepEqual((await ask({}, "status", "file.size")).warnings, []);
  const grouped = { groupBy: { property: "state", direction: "ASC" } };
  assert.deepEqual([shape(await ask(grouped, "never")), (await ask(grouped, "never")).warnings], [shape(await ask(grouped)), [nothing("never")]]);
});

test("the links of the vault are read once for the backlinks of a page, a group or a sort", async () => {
  const notes = Array.from({ length: 40 }, (_, index) => `Notes/n${String(index).padStart(2, "0")}.md`);
  // Each note links to the first one and to the next.
  const resolvedLinks = Object.fromEntries(notes.map((name, index) => [name, { [notes[0]]: 1, ...(notes[index + 1] && { [notes[index + 1]]: 1 }) }]));
  let read = 0, app;
  // Like Obsidian: every note that links is looked at, once per row, and the answer is kept.
  const values = (name, plugin) => { let kept; return { get "file.backlinks"() {
    app = plugin.app;
    return kept ??= Object.keys(app.metadataCache.resolvedLinks).filter((source) => (read++, Object.hasOwn(app.metadataCache.resolvedLinks[source], name)));
  } }; };
  const ask = async (view) => { read = 0; return (await (await queryRoute({ notes, values, resolvedLinks, table: { "file.backlinks.length": (row) => String(row.values["file.backlinks"].length) },
    baseText: JSON.stringify({ formulas: { count: "file.backlinks.length" }, views: [{ type: "table", name: "V", order: ["file.name"], ...view }] }) }))({ limit: 500, evaluate: false })).payload; };
  const column = await ask({ order: ["file.name", "file.backlinks"] });
  assert.deepEqual(plain(column.rows[2].props["file.backlinks"]), [notes[1]]);
  assert.equal(column.rows[0].truncated["file.backlinks"], 40);
  assert.equal(read, 79, "the 79 links, not 40 notes times 40");
  for (const view of [{ groupBy: { property: "file.backlinks", direction: "ASC" } }, { sort: [{ property: "formula.count", direction: "DESC" }] }, { order: ["file.backlinks"], sort: [{ property: "file.backlinks", direction: "DESC" }] }]) {
    await ask(view);
    assert.equal(read, 79, JSON.stringify(view));
  }
  assert.equal(app.metadataCache.resolvedLinks, resolvedLinks, "given back to Obsidian");
});

test("the check of the engine costs one row, not every row of the view", async () => {
  let errors = 0;
  const table = { get unknownFunctionValue() { errors += 1; return "Error: Unknown function oobbCanaryMissingFunction."; } };
  const query = await queryRoute({ notes: Array.from({ length: 40 }, (_, index) => `Notes/n${index}.md`), table, baseText: JSON.stringify({ views: [{ type: "table", name: "V", order: ["file.name"] }] }) });
  for (const expected of [1, 1]) {
    assert.equal((await query({ evaluate: false })).payload.total, 40);
    assert.equal(errors, expected, "once for this engine");
  }
});

test("a view that would block Obsidian for seconds keeps its plain list", async () => {
  const many = (count, property) => { const notes = Array.from({ length: count }, (_, index) => `Notes/m${index}.md`);
    return { notes, values: Object.fromEntries(notes.map((name, index) => [name, { [property]: property === "note.state" ? `s${index}` : "x" }])) }; };
  const ask = async (data, view, formulas = {}) => (await (await queryRoute({ ...data, table: { "file.backlinks.length": () => "1", 'file("Notes/m1.md").backlinks.length': () => "1" },
    baseText: JSON.stringify({ formulas, views: [{ type: "table", name: "V", order: ["file.name"], ...view }] }) }))({ evaluate: false })).payload;
  const groupBy = (property) => ({ groupBy: { property, direction: "ASC" } }), sort = (property) => ({ sort: [{ property, direction: "ASC" }] });
  assert.equal((await ask(many(2000, "note.state"), groupBy("state"))).groups.total, 2000);
  assert.ok(!("groups" in await ask(many(2001, "note.state"), groupBy("state"))), "each new group is compared with all the others");
  const count = { count: "file.backlinks.length" };
  for (const [size, given] of [[1000, true], [1001, false]]) {
    for (const property of ["file.backlinks", "formula.count"]) {
      assert.equal("groups" in await ask(many(size, "note.other"), groupBy(property), count), given, `${property} ${size}`);
      assert.equal("viewSort" in await ask(many(size, "note.other"), sort(property), count), given, `${property} ${size}`);
    }
  }
  // The backlinks of another file cannot be read in advance.
  const other = { count: 'file("Notes/m1.md").backlinks.length' };
  for (const [size, given] of [[100, true], [101, false]]) assert.equal("viewSort" in await ask(many(size, "note.other"), sort("formula.count"), other), given, `other ${size}`);
  // Only the formula that is read counts, with those it uses.
  const own = { mine: "file.backlinks.length", count: "formula.mine", aside: other.count };
  assert.equal("viewSort" in await ask(many(1000, "note.other"), sort("formula.mine"), own), true);
  assert.equal("viewSort" in await ask(many(1000, "note.other"), sort("formula.count"), { ...own, mine: other.count }), false, "through another formula");
});

test("files that are not notes, which the screen shows, are announced and take their places", async () => {
  const notes = ["Notes/a.canvas", "Notes/b.md", "Notes/c.png", "Notes/d.md", "Notes/e.md"];
  const values = { "Notes/b.md": { "note.state": "open" }, "Notes/d.md": { "note.state": "closed" } };
  const ask = async (view, request = {}) => (await (await queryRoute({ notes, values, baseText: JSON.stringify({ views: [{ type: "table", name: "V", order: ["file.name"], ...view }] }) }))(request)).payload;
  const names = ({ rows }) => rows.map(({ file }) => file.name).join("");
  const said = "Obsidian also shows 2 file(s) that are not notes in this view (Canvas, images, Bases or others). They are not returned or counted here.";
  const all = await ask({});
  assert.deepEqual([names(all), all.total, all.warnings], ["bde", 3, [said]]);
  // On screen the limit keeps a, b and c: one note.
  const limited = await ask({ limit: 3 });
  assert.deepEqual([names(limited), limited.total, limited.warnings], ["b", 1, [`${said} They take places in the view limit of 3.`]]);
  const groups = await ask({ groupBy: { property: "state", direction: "ASC" } });
  assert.deepEqual([shape(groups), groups.warnings], ["d:closed b:open e:null", [said]]);
  assert.deepEqual(plain(groups.groups.list), [{ key: "closed", rows: 1 }, { key: "open", rows: 1 }, { key: null, rows: 1 }]);
  const empty = await ask({ limit: 1 });
  assert.deepEqual([empty.total, empty.warnings.length], [0, 1], "a view that shows none of its notes is not simply empty");
  const filtered = await ask({ filters: 'file.path.endsWith(".md")' });
  assert.deepEqual([names(filtered), filtered.warnings], ["bde", []]);
});

test("a long list is cut at 20 items, and its full length is given", async () => {
  const links = (count) => Array.from({ length: count }, (_, index) => `[[n${index}]]`);
  const values = { "Notes/a.md": { "file.backlinks": links(500), "file.tags": ["#x"] }, "Notes/b.md": { "file.backlinks": links(20) } };
  const view = { type: "table", name: "V", order: ["file.name", "file.backlinks", "file.tags"] };
  const ask = async (more, request = {}) => plain((await (await queryRoute({ notes: Object.keys(values), values, baseText: JSON.stringify({ views: [{ ...view, ...more }] }) }))(request)).payload);
  const { rows: [long, short], warnings } = await ask({});
  assert.deepEqual([long.props["file.backlinks"], long.truncated], [links(20), { "file.backlinks": 500 }]);
  assert.deepEqual([short.props["file.backlinks"], "truncated" in short], [links(20), false]);
  assert.deepEqual(warnings, ["Long lists are cut at 20 items: the full length of each is in `truncated`, on its row."]);
  assert.deepEqual((await ask({}, { page: 2, limit: 1 })).warnings, [], "nothing is cut on this page");
  const grouped = await ask({ order: ["file.name"], groupBy: { property: "file.backlinks", direction: "ASC" } });
  const title = `${links(20).join(", ")}… (500 items in all)`;
  assert.deepEqual(grouped.groups.list.map(({ key }) => key), [links(20).join(", "), title]);
  assert.equal(grouped.rows[1].group, title);
});

test("a long title of a group is cut, and two groups that start alike stay apart", async () => {
  const long = "é".repeat(199) + "😀" + "x".repeat(4800);
  const texts = { a: long + "1", b: long + "2", c: long + "1", d: "y".repeat(200) };
  const values = Object.fromEntries(Object.entries(texts).map(([name, text]) => [`Notes/${name}.md`, { "note.text": text }]));
  const { rows, groups } = plain((await (await queryRoute({ notes: Object.keys(values), values,
    baseText: JSON.stringify({ views: [{ type: "table", name: "V", order: ["file.name"], groupBy: { property: "text", direction: "ASC" } }] }) }))({ evaluate: false })).payload);
  const title = `${"é".repeat(199)}… (5002 characters in all)`;
  assert.deepEqual(groups.list, [{ key: title, rows: 2 }, { key: `${title} [2]`, rows: 1 }, { key: texts.d, rows: 1 }]);
  assert.deepEqual(rows.map(({ file, group }) => [file.name, group]), [["a", title], ["c", title], ["b", `${title} [2]`], ["d", texts.d]]);
});

test("nothing changes for a view without groups, nor when Obsidian does not give its groups", async () => {
  const views = [{ type: "table", name: "Flat", order: ["file.name"], sort: [{ property: "file.name", direction: "DESC" }] }];
  const answers = [];
  for (const exported of [undefined, {}]) answers.push(JSON.stringify((await (await queryRoute({ ...STATES, exported, baseText: JSON.stringify({ views }) }))({})).payload));
  assert.equal(answers[0], answers[1]);
  assert.doesNotMatch(answers[0], /group/u);
  const { payload } = await (await queryRoute({ ...STATES, exported: {}, baseText: JSON.stringify({ views: [{ ...views[0], groupBy: { property: "state", direction: "DESC" } }] }) }))({});
  assert.equal(shape(payload), "a:undefined b:undefined c:undefined d:undefined e:undefined f:undefined");
  assert.ok(!("groups" in payload) && !("group" in payload.rows[0]));
});

test("a request property table narrows the rows selected by either source", async () => {
  const query = await queryRoute({
    baseText: JSON.stringify({ views: [{ type: "table", name: "All" }] }),
  });
  for (const request of [
    { evaluate: false },
    { evaluate: true },
    { evaluate: false, selection: "supported-filter-snapshot" },
  ]) {
    const { payload, status } = await query({
      ...request,
      filter: { and: [{ status: "open", priority: { gte: 2 } }, 'file.inFolder("Notes")'] },
    }, { qualified: Boolean(request.selection) });
    assert.equal(status, 200);
    assert.equal(payload.source, request.selection ? "fallback" : "engine");
    assert.deepEqual(payload.rows.map((row) => row.file.path), ["Notes/a.md"]);
    assert.equal(payload.total, 1);
    assert.equal(payload.filterVersion, 1);
    assert.deepEqual(payload.warnings, []);
  }
});

test("invalid request filters are refused before row selection, including nested leaves", async () => {
  const query = await queryRoute({ notes: [] });
  for (const [filter, node] of [
    ['status == "open"', "filter"],
    [{ and: ["status", { priority: { gtt: 1 } }] }, "filter.and[1].property[0]"],
    [{ or: ["status", "unsupported()"] }, "filter.or[1]"],
    [{ or: [], status: "open" }, "filter"],
    [{ status: [] }, "filter.property[0]"],
    [{ status: { in: [] } }, "filter.property[0]"],
    [{ and: [] }, "filter.and"],
    [{ or: [] }, "filter.or"],
  ]) {
    const { payload, status, calls } = await query({ evaluate: true, filter });
    assert.equal(status, 400, JSON.stringify(payload));
    assert.equal(payload.error.code, "INVALID_PARAMS");
    assert.equal(payload.error.node, node);
    assert.equal(calls.length, 0);
    assert.equal(payload.rows, undefined);
  }
});

test("evaluate returns the engine's rows, view limit and formula values", async () => {
  const query = await queryRoute();
  const { payload, calls, sha256 } = await query({ view: "Top", evaluate: true, limit: 50 });

  assert.equal(payload.source, "engine");
  assert.equal(payload.total, 2);
  assert.deepEqual(
    payload.rows.map((row) => [row.file.path, row.computed]),
    [
      ["Notes/a.md", { label: "[[a.md]]", shout: "a.md!" }],
      ["Notes/b.md", { label: "[[b.md]]", shout: "b.md!" }],
    ],
  );
  assert.equal(payload.rows[0].props.label, "[[a.md]]");
  assert.deepEqual(payload.warnings, []);
  // The engine evaluated the exact bytes the snapshot proves.
  assert.equal(payload.baseSnapshot.sha256, sha256);
  assert.equal(calls.length, 3, "the rows, the check of the engine, the formulas");
});

test("public queries refuse when the engine cannot select rows", async () => {
  const query = await queryRoute({ engine: false });
  for (const evaluate of [false, true]) {
    const { status, payload } = await query({ view: "Top", evaluate, limit: 50 });
    assert.equal(status, 503);
    assert.equal(payload.error.reasonCode, "base_query_selection_unavailable");
    assert.equal(payload.rows, undefined);
  }
});

test("a selected file that disappears makes the query retryable", async () => {
  const removedPath = "Notes/b.md";
  const query = await queryRoute({ removedAfterSelection: removedPath });
  const { status, payload } = await query({ view: "Top", evaluate: false });
  assert.equal(status, 503);
  assert.equal(payload.retryable, true);
  assert.equal(payload.error.reasonCode, "base_query_row_disappeared");
  assert.equal(payload.rows, undefined);
  assert.ok(!JSON.stringify(payload).includes(removedPath));
});

test("a missing view refuses without echoing the caller value", async () => {
  const query = await queryRoute();
  const { status, payload } = await query({ view: "PRIVATE-VIEW-NAME", evaluate: false });
  assert.equal(status, 404);
  assert.equal(payload.error.reasonCode, "base_view_not_found");
  assert.doesNotMatch(JSON.stringify(payload), /PRIVATE-VIEW-NAME/u);
});

test("evaluate:false preserves engine selection and skips formula column computation", async () => {
  const config = {
    ...BASE,
    filters: 'file.path.endsWith("-open.md")',
    properties: { "formula.label": { displayName: "Label" } },
    views: [{ ...BASE.views[0], limit: 1 }],
  };
  const { counts, table } = countingTable();
  const query = await queryRoute({
    baseText: JSON.stringify(config),
    notes: ["Notes/a-closed.md", "Other/b-open.md", "Notes/c-open.md", "Notes/d-open.md"],
    table,
  });
  const request = { view: "Top", limit: 50 };
  const { payload: evaluated } = await query({ ...request, evaluate: true });
  assert.deepEqual(evaluated.rows.map((row) => row.file.path), ["Notes/c-open.md"]);
  const computed = { ...counts };

  const { payload: raw, sha256 } = await query({ ...request, evaluate: false }, { qualified: true });
  assert.deepEqual(raw.rows.map((row) => row.file.path), evaluated.rows.map((row) => row.file.path));
  assert.equal(raw.total, evaluated.total);
  assert.equal(raw.source, "engine");
  assert.equal(raw.evaluate, false);
  assert.equal(raw.baseSnapshot.sha256, sha256);
  assert.deepEqual(raw.warnings, []);
  assert.equal(raw.rows[0].computed, undefined);
  assert.ok(!("label" in raw.rows[0].props) && !("formula.label" in raw.rows[0].props));
  assert.deepEqual(counts, computed, "evaluate:false computes no result columns");
});

test("the governed selection uses the Bridge snapshot without calling the engine", async () => {
  const unlimited = { ...BASE, views: [{ type: "table", name: "All", filters: 'file.inFolder("Notes")' }] };
  const query = await queryRoute({ baseText: JSON.stringify(unlimited) });
  const { payload, calls, sha256 } = await query({
    view: "All",
    evaluate: false,
    limit: 500,
    page: 1,
    selection: "supported-filter-snapshot",
  }, { qualified: true });

  assert.equal(payload.source, "fallback");
  assert.equal(payload.evaluate, false);
  assert.deepEqual(payload.warnings, []);
  assert.equal(payload.total, payload.rows.length);
  assert.deepEqual(
    payload.rows.map((row) => row.file.path),
    ["Notes/a.md", "Notes/b.md", "Notes/c.md"],
  );
  assert.equal(payload.baseSnapshot.sha256, sha256);
  assert.equal(calls.length, 0);
});

test("request filters and formula column settings use the engine's formula values", async () => {
  const withSettings = {
    ...BASE,
    properties: { "formula.label": { displayName: "Label" } },
  };
  const query = await queryRoute({ baseText: JSON.stringify(withSettings) });
  const request = {
    view: "Top",
    filter: { and: ['formula.shout == "a.md!"'] },
  };
  const { payload } = await query({ ...request, evaluate: true });

  assert.equal(payload.source, "engine");
  assert.deepEqual(
    payload.rows.map((row) => row.file.path),
    ["Notes/a.md"],
  );
  assert.equal(payload.rows[0].props["formula.label"], "[[a.md]]");
  assert.ok(!payload.warnings.some((warning) => warning.startsWith("Filtre sur formule")));

  const { payload: raw } = await query({ ...request, evaluate: false });
  assert.equal(raw.total, 1);
  assert.deepEqual(raw.rows.map((row) => row.file.path), ["Notes/a.md"]);
  assert.equal(raw.rows[0].computed, undefined);
  assert.ok(!("formula.label" in raw.rows[0].props));
});

test("property tables compare formula text to numeric and boolean operands", async () => {
  const query = await queryRoute({
    baseText: JSON.stringify({
      formulas: { done: 'file.name != "b.md"', count: 'if(file.name == "c.md", 7, 5)' },
      views: [{ type: "table", name: "All" }],
    }),
    notes: NOTES.slice(0, 3),
    table: {
      'file.name != "b.md"': (row) => row.name === "b.md" ? "false" : "true",
      'if(file.name == "c.md", 7, 5)': (row) => row.name === "c.md" ? "7" : "5",
    },
  });
  for (const [filter, path, rendered] of [
    [{ "formula.done": true, "formula.count": 5 }, "Notes/a.md", "true"],
    [{ "formula.done": { eq: false }, "formula.count": { in: [5] } }, "Notes/b.md", "false"],
  ]) {
    const { payload } = await query({ evaluate: true, filter });
    assert.equal(payload.source, "engine");
    assert.deepEqual(payload.rows.map((row) => row.file.path), [path]);
    assert.deepEqual(payload.rows[0].computed, { done: rendered, count: "5" });
  }
});

// 250 notes and a counting formula table: the engine computes a formula only
// for the rows its view keeps, like Obsidian.
function countingTable() {
  const counts = { label: 0, shout: 0 };
  return {
    counts,
    table: {
      "link(file, file.name)": (row) => (counts.label++, `[[${row.name}]]`),
      'file.name + "!"': (row) => (counts.shout++, `${row.name}!`),
    },
  };
}
const MANY = Array.from({ length: 250 }, (_, i) => `Notes/n${String(i).padStart(3, "0")}.md`);
const UNLIMITED = { ...BASE, views: [{ type: "table", name: "All", filters: 'file.inFolder("Notes")' }] };

test("formulas are computed for the requested page only", async () => {
  const { counts, table } = countingTable();
  const query = await queryRoute({ baseText: JSON.stringify(UNLIMITED), notes: MANY, table });
  const { payload, calls } = await query({ view: "All", evaluate: true, limit: 20, page: 2 });

  assert.equal(payload.source, "engine");
  assert.equal(payload.total, 250);
  assert.deepEqual(payload.rows.map((row) => row.file.path), MANY.slice(20, 40));
  assert.deepEqual(payload.rows[0].computed, { label: "[[n020.md]]", shout: "n020.md!" });
  assert.deepEqual(counts, { label: 20, shout: 20 }, "only the 20 rows of the page are computed");
  assert.equal(calls.length, 3, "the rows, the check of the engine, the formulas");
});

test("a request filter on a formula computes every row in chunks of 100", async () => {
  const { counts, table } = countingTable();
  const query = await queryRoute({ baseText: JSON.stringify(UNLIMITED), notes: MANY, table });
  const { payload, calls } = await query({
    view: "All",
    evaluate: true,
    filter: { and: ['formula.shout == "n123.md!"'] },
  });

  assert.equal(payload.source, "engine");
  assert.deepEqual(payload.rows.map((row) => row.file.path), ["Notes/n123.md"]);
  assert.deepEqual(counts, { label: 250, shout: 250 });
  // One selection call, the check of the engine, then three value chunks (100 + 100 + 50 rows).
  assert.equal(calls.length, 5);
});

test("formulas that read backlinks are computed for 20 rows at a time", async () => {
  const notes = MANY.slice(0, 50), text = (formula, order = []) => JSON.stringify({ formulas: { f: formula }, views: [{ type: "table", name: "All", order: ["file.name", ...order] }] });
  const calls = async (...base) => (await (await queryRoute({ baseText: text(...base), notes }))({ view: "All", evaluate: true, limit: 50 })).calls.length;
  assert.equal(await calls("file.backlinks.length"), 5, "the rows, the check of the engine, 20 + 20 + 10 rows");
  assert.equal(await calls("rank * 2", ["file.backlinks"]), 3, "a backlinks column is not a formula");
});

test("past 1,000 rows a formula filter is not evaluated, and says so", async () => {
  const { counts, table } = countingTable();
  const notes = Array.from({ length: 1001 }, (_, i) => `Notes/m${String(i).padStart(4, "0")}.md`);
  const query = await queryRoute({ baseText: JSON.stringify(UNLIMITED), notes, table });
  const { payload } = await query({
    view: "All",
    evaluate: true,
    limit: 10,
    sort: [{ prop: "formula.shout", dir: "desc" }],
  });

  assert.equal(payload.source, "engine");
  assert.ok(payload.warnings.includes("formula_filter_not_evaluated:too_many_rows:1001:1000"));
  assert.equal(payload.rows.length, 10);
  assert.deepEqual(counts, { label: 10, shout: 10 }, "only the page is computed");
});

test("past the cap, formula predicates are skipped, not run on missing values", async () => {
  const notes = Array.from({ length: 1001 }, (_, i) => `Notes/m${String(i).padStart(4, "0")}.md`);
  const query = await queryRoute({ baseText: JSON.stringify(UNLIMITED), notes, table: countingTable().table });
  for (const predicate of ['formula.shout == "m0000.md!"', "formula.shout == null"]) {
    const { payload } = await query({ view: "All", evaluate: true, limit: 5, filter: { and: [predicate] } });
    assert.equal(payload.total, 1001, `${predicate} keeps every row`);
    assert.ok(payload.warnings.includes("formula_filter_not_evaluated:too_many_rows:1001:1000"));
  }
  // A non-formula predicate still applies next to a skipped formula one.
  const { payload } = await query({
    view: "All",
    evaluate: true,
    limit: 5,
    filter: { "file.name": "m0007", "formula.shout": null },
  });
  assert.equal(payload.total, 1);
  assert.equal(payload.rows[0].file.path, "Notes/m0007.md");
});
