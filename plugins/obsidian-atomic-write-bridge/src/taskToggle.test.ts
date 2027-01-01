import assert from "node:assert/strict";
import test from "node:test";
import { parseTaskToggleRequest, toggleTaskLine } from "./taskToggle.js";

const CORE = [
  { symbol: " ", nextStatusSymbol: "x", type: "TODO" },
  { symbol: "x", nextStatusSymbol: " ", type: "DONE" },
];

/** A vault whose Tasks plugin answers with `toggle`. The real plugin is compared with a click in a real Obsidian. */
function vault({ settings = null as unknown, toggle }: { settings?: unknown; toggle?: (line: string) => unknown } = {}) {
  const calls: string[] = [];
  const plugin = {
    loadData: async () => settings,
    apiV1: toggle && { executeToggleTaskDoneCommand: (line: string) => { calls.push(line); return toggle(line); } },
  };
  return { calls, app: { plugins: { plugins: { "obsidian-tasks-plugin": plugin }, enabledPlugins: new Set(["obsidian-tasks-plugin"]) } } };
}
const withoutTasks = { plugins: { plugins: {}, enabledPlugins: new Set() } };
const ask = (app: unknown, line: string, done = true) => toggleTaskLine(app, { path: "Note.md", line, done });
const setStatus = (line: string, status: string) => line.replace(/\[.\]/u, `[${status}]`);

test("without the Tasks plugin, only the bracket changes, and a line of that plugin is refused", async () => {
  assert.deepEqual(await ask(withoutTasks, "  3)  [ ]   Call $& Ann  "), { engine: "obsidian", lines: ["  3)  [x]   Call $& Ann  "] });
  assert.deepEqual(await ask(withoutTasks, "- [ ] Water plants 🔁 every day"), { refusal: "tasks_plugin_required" });
  assert.deepEqual(await ask(withoutTasks, "- [ ] Pay [due:: 2027-01-02]"), { engine: "obsidian", lines: ["- [x] Pay [due:: 2027-01-02]"] });
});

test("an enabled plugin that is not loaded, or too old for the API, refuses every line", async () => {
  assert.deepEqual(await ask(vault().app, "- [ ] Plain"), { refusal: "tasks_plugin_unusable" });
  const loading = { plugins: { plugins: {}, enabledPlugins: new Set(["obsidian-tasks-plugin"]) } };
  assert.deepEqual(await ask(loading, "- [ ] Plain"), { refusal: "tasks_plugin_unusable" });
});

test("a line outside the global filter is ticked by Obsidian, not by the plugin", async () => {
  const { app, calls } = vault({ settings: { globalFilter: "#task" }, toggle: () => "never" });
  assert.deepEqual(await ask(app, "-  [ ]  Milk"), { engine: "obsidian", lines: ["-  [x]  Milk"] });
  assert.deepEqual(calls, []);
});

test("a status that needs two clicks gets two; a circle without done is refused", async () => {
  const chain = (next: Record<string, string>, types: Record<string, string>) => vault({
    settings: { statusSettings: { coreStatuses: CORE.map((status) => ({ ...status, nextStatusSymbol: next[status.symbol] ?? status.nextStatusSymbol })),
      customStatuses: Object.keys(types).map((symbol) => ({ symbol, nextStatusSymbol: next[symbol], type: types[symbol] })) } },
    toggle: (line) => setStatus(line, next[/\[(.)\]/u.exec(line)![1]]!),
  });
  const working = chain({ " ": "/", "/": "x", x: " " }, { "/": "IN_PROGRESS" });
  assert.deepEqual(await ask(working.app, "- [ ] Draft"), { engine: "tasks-plugin", lines: ["- [x] Draft"] });
  assert.equal(working.calls.length, 2);
  assert.deepEqual(await ask(chain({ " ": "!", "!": " " }, { "!": "TODO" }).app, "- [ ] Draft"), { refusal: "task_never_done" });
});

test("recurrence and deletion are kept; an unknown answer never replaces the line", async () => {
  const recurring = vault({ toggle: (line) => `${line} next\n${setStatus(line, "x")}` });
  assert.deepEqual(await ask(recurring.app, "- [ ] A 🔁 every day"), { engine: "tasks-plugin", lines: ["- [ ] A 🔁 every day next", "- [x] A 🔁 every day"] });
  assert.deepEqual(await ask(vault({ toggle: () => "" }).app, "- [ ] A 🏁 delete"), { engine: "tasks-plugin", lines: [] });
  for (const answer of ["", undefined, "- [ ] A", "text", "- [x] A\ntext", "- [x] A\n- [ ] A\n- [ ] A"]) {
    assert.deepEqual(await ask(vault({ toggle: () => answer }).app, "- [ ] A"), { refusal: "tasks_plugin_unusable" });
  }
});

test("a task already in the asked state is not clicked", async () => {
  const { app, calls } = vault({ toggle: (line) => setStatus(line, " ") });
  assert.deepEqual(await ask(app, "- [x] A"), { refusal: "task_already_in_state" });
  assert.deepEqual(await ask(app, "- [/] A", false), { refusal: "task_already_in_state" });
  assert.deepEqual(calls, []);
  assert.deepEqual(await ask(app, "- [x] A", false), { engine: "tasks-plugin", lines: ["- [ ] A"] });
});

test("a request that is not one task line is refused", () => {
  const valid = { contractVersion: 1, path: "Note.md", line: "- [ ] A", done: true, bindingFingerprint: "a" };
  assert.equal(parseTaskToggleRequest(valid).line, "- [ ] A");
  for (const change of [{ line: "- [ ] A\n- [ ] B" }, { line: "- A" }, { path: "Note.canvas" }, { done: "yes" }, { extra: 1 }, { contractVersion: 2 }]) {
    assert.throws(() => parseTaskToggleRequest({ ...valid, ...change }));
  }
});
