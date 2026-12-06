import assert from "node:assert/strict";
import { desktop } from "./desktop-harness.mjs";
import readerModule from "../reader.cjs";

const [exe, appAsar] = process.argv.slice(2);
if (!exe || process.platform !== "win32") throw new Error("Pass an isolated Obsidian Desktop binary on Windows");
const id = "optimike-save-journal";
const path = "Formatting.md";
const saved = "---\ncréation: 2026-12-01\nmodification: 2026-12-02\nstatus: 'active'\n---\n\nCafé important\n[[Destination|link]]\n";

await desktop(exe, async ({ evaluate }) => {
  const result = await evaluate(async ({ id, path, saved }) => {
    const journal = app.plugins.plugins[id];
    await journal.initialDiskCheck;
    if (!journal.directory) throw new Error(journal.lastGap ?? "Journal not ready");
    const file = await app.vault.create(path, "");
    const leaf = app.workspace.getLeaf(false);
    await leaf.openFile(file, { active: true });
    const view = leaf.view;
    view.requestSave = () => { view.dirty = true; };
    const ready = journalFixture.event(journal.receipts, "durable", ({ entry }) =>
      entry.path === path && entry.origin === "editor-save");
    view.editor.setValue(saved);
    await view.save();
    const { entry } = await ready;

    // Simulate each extension through the Obsidian API it uses. Source URLs
    // and plugin registrations exercise the production attribution hooks.
    const writes = [
      ["templater-obsidian", "return app.vault.modify(file, (await app.vault.read(file)).replace('Café', 'Cafe\\u0301').replace('\\n[[', '\\n\\n  [['));"],
      ["obsidian-linter", "return app.vault.process(file, raw => raw.replaceAll('\\n', '\\r\\n').replace(\"status: 'active'\", 'status: \"active\"').replace('important', 'important  '));"],
      ["frontmatter-date-manager", "return app.fileManager.processFrontMatter(file, fm => { fm.modification = '2026-12-03'; fm.création = '2026-12-03'; });"],
    ];
    const receipts = [];
    for (const [pluginId, body] of writes) {
      app.plugins.plugins[pluginId] = {};
      try {
        const run = new Function("app", "file",
          "return (async () => { " + body + " })();\n//# sourceURL=plugin:" + pluginId);
        const done = journalFixture.event(journal.receipts, "durable", ({ entry: row }) => row.path === path);
        await run(app, file);
        const captured = (await done).entry;
        if (!captured.localWrite) throw new Error('Missing local attribution for ' + pluginId);
        receipts.push(captured.seq);
      } finally {
        delete app.plugins.plugins[pluginId];
      }
    }

    // A positive control after all three writes also fences their checks.
    const notified = journalFixture.event(journal.receipts, "disappearance-notified",
      detail => detail.sequences.includes(entry.seq));
    await app.vault.modify(file, (await app.vault.read(file)).replace("important", ""));
    await notified;
    return { directory: journal.directory, receipts, savedSeq: entry.seq };
  }, { id, path, saved });
  const reader = readerModule.openReader(result.directory);
  try {
    assert.equal(result.receipts.length, 3);
    const alerts = [...reader.disappearances({ path })];
    assert.equal(alerts.length, 1, "only the content removal may alert");
    assert.equal(alerts[0].seq, result.savedSeq);
    assert.ok(alerts[0].triggerSeq > Math.max(...result.receipts));
    assert.deepEqual(alerts[0].details.missing, ["Café important"]);
    assert.deepEqual(reader.restore(alerts[0].sha256), Buffer.from(saved));
    console.log("Three simulated plugins: zero formatting/date alerts; one recoverable content-loss alert");
  } finally { reader.close(); }
}, { expectedVersion: "1.15.1", appAsar, withoutNode: true, offscreen: true });
