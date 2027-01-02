// Undo through the public tools, on a disposable vault: `node scripts/test-undo.mjs [section...]`.
// Without a name, every section runs. Each one starts its own server, so they can run apart.
import { isolatedStateDirectory } from "./test-support/isolated-state.mjs";
import { damage } from "./test-support/damaged-database.mjs";
import { sha256, startServer, UndoVault } from "./test-support/undo-vault.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

const wanted = process.argv.slice(2);
const sections = {};
const patch = (search, replacement) => ({ operations: [{ op: "replace_literal", search, replacement }] });
const WHERE = "Settings → Community plugins → Optimike Atomic Write Bridge (in French: Paramètres → Modules complémentaires → Optimike Atomic Write Bridge)";
const ASK = "Ask the person whether they want to allow it: only they decide, do not change the setting for them. If they do, they";
const TRASH = "Undoing this creation puts the note in the trash. This setting also allows other deletions of notes, not only this one. ";
const turnedOff = (what, english, french, state, next, why = "") => `${what} is turned off in Obsidian. This is the default setting. ${state} ${why}${ASK} open ${WHERE} and turn on “${english}” (in French: “${french}”). Then ${next}.`;
const missing = (what, english, french, why) => turnedOff(what, english, french, "Nothing was changed.", "plan the undo again", why);
const stoppedFor = (what, english, french, why) => turnedOff(what, english, french, "This step changed nothing.", "call obsidian_undo_apply again with the same arguments", why);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A vault, its server, and the calls every section needs. */
async function setup(name, env) {
  const vault = await new UndoVault().listen();
  const context = { vault, name: `undo-${name}-${process.pid}`, server: undefined };
  context.start = async (more) => (context.server = await startServer(vault, { name: context.name, env: { ...env, ...more } }));
  await context.start();
  context.reset = (notes, folders = []) => {
    vault.notes.clear(); vault.trash = []; vault.effects = []; vault.before = vault.after = undefined; vault.dates = undefined;
    vault.allow = { edit: true, create: true, move: true, delete: true }; vault.trashOption = "local"; vault.linkFormat = "shortest"; vault.oldBridge = false;
    vault.folders = new Set(["", ...folders]);
    for (const [note, text] of Object.entries(notes)) vault.set(note, text);
  };
  context.plan = (changeRef, key = randomUUID()) => context.server.call("obsidian_undo_plan", { changeRef, idempotencyKey: key }).then((plan) => Object.assign(plan, { key }));
  context.apply = async (plan) => {
    for (;;) {
      const view = await context.server.call("obsidian_undo_apply", { planRef: plan.planRef, idempotencyKey: plan.key });
      // A long undo on a busy machine gives the hand back after twenty seconds: the same call goes on.
      if (view.state !== "in_progress" || view.nextAction !== "apply") return view;
    }
  };
  context.undo = async (changeRef) => {
    const before = vault.effects.length, plan = await context.plan(changeRef);
    assert.equal(plan.isError, false, JSON.stringify(plan));
    assert.equal(plan.state, "planned");
    assert.equal(vault.effects.length, before, "a preview writes nothing");
    const view = await context.apply(plan);
    assert.equal(view.state, "done", JSON.stringify(view));
    return Object.assign(view, { warnings: plan.warnings, key: plan.key });
  };
  /** The preview refuses with this reason, and nothing is written. */
  context.refused = async (changeRef, reasonCode, message) => {
    const bytes = vault.bytes(), effects = vault.effects.length, plan = await context.plan(changeRef);
    assert.equal(plan.isError, true, JSON.stringify(plan));
    assert.equal(plan.error.details.reasonCode, reasonCode, JSON.stringify(plan));
    assert.equal(plan.error.details.mutationMayHaveApplied, false);
    if (message) assert.match(plan.error.message, message);
    assert.equal(vault.effects.length, effects);
    assert.deepEqual(vault.bytes(), bytes, "not one byte written");
    return plan.error;
  };
  context.end = async () => { await context.server.close(); await vault.close(); };
  return context;
}

// --- The names given to the person are those the Bridge shows; the mode of the server is told the same way ---------------------
sections.permission = async () => {
  // Each switch a refusal names: the name in both languages, and the grant it turns on, as the settings screen of its plugin shows them.
  const { WRITE_SWITCHES } = await import("../dist/services/writeSwitchRefusals.js");
  const plugins = path.join(import.meta.dirname, "../plugins"), shown = new Map(), names = new Set();
  for (const plugin of ["obsidian-atomic-write-bridge", "obsidian-bases-bridge"]) {
    const { name } = JSON.parse(readFileSync(path.join(plugins, plugin, "manifest.json"), "utf8")), source = readFileSync(path.join(plugins, plugin, "src/main.ts"), "utf8");
    names.add(name);
    for (const block of source.split("new Setting(").slice(1)) {
      const label = /\.setName\(\s*t\(\s*"([^"]+)",\s*"([^"]+)",?\s*\),?\s*\)/u.exec(block), field = /\.setValue\(this\.\w+\.(?:settings\.)?(\w+)\)/u.exec(block);
      if (label && field) shown.set(`${name}: ${field[1]}`, [label[1], label[2]]);
    }
  }
  const fields = { note_writes_disabled: ["allowWrites"], note_create_disabled: ["allowNoteCreates"], move_bridge_grant_disabled: ["allowNativeMoves"], delete_bridge_grant_disabled: ["allowNoteDeletes"],
    canvas_writes_disabled: ["allowCanvasWrites"], file_create_disabled: ["allowBaseCreates", "allowCanvasCreates"], base_writes_disabled: ["allowAtomicBaseWrites"] };
  assert.deepEqual(Object.keys(WRITE_SWITCHES).sort(), Object.keys(fields).sort());
  for (const [code, { plugin, settings }] of Object.entries(WRITE_SWITCHES)) {
    assert.ok(names.has(plugin), plugin);
    assert.deepEqual(settings.map(([english, french]) => [english, french]), fields[code].map((field) => shown.get(`${plugin}: ${field}`)), `${code}: ${[...shown.keys()].join(", ")}`);
  }

  const t = await setup("permission");
  t.reset({ "Note.md": "ancien\n", "Partie.md": "x\n" }, ["Archives"]);
  const edit = await t.server.write("obsidian_text_patch", { path: "Note.md", ...patch("ancien", "nouveau") });
  const moved = await t.server.write("obsidian_note_move", { sourcePath: "Partie.md", destinationPath: "Archives/Partie.md" });
  assert.equal(moved.outcome, "committed", JSON.stringify(moved));
  const server = {
    guarded: `This operation needs the server setting MCP_WRITE_MODE to be full. Nothing was changed. ${ASK} set MCP_WRITE_MODE to full in the configuration of this server, then restart it. Then plan the undo again.`,
    readonly: `This server is read-only: its setting MCP_WRITE_MODE is readonly. Nothing was changed. ${ASK} set MCP_WRITE_MODE to guarded (or to full, which moves and deletions need) in the configuration of this server, then restart it. Then plan the undo again.`,
  };
  for (const [mode, refused, allowed] of [["guarded", [moved], [edit]], ["readonly", [moved, edit], []]]) {
    await t.server.close();
    await t.start({ MCP_WRITE_MODE: mode });
    for (const change of refused) {
      const refusal = await t.refused(change.planRef, "undo_permission_missing");
      assert.deepEqual([refusal.message, refusal.details.setting, refusal.details.nextAction], [server[mode], "MCP_WRITE_MODE=full", "ask_person"], mode);
    }
    for (const change of allowed) assert.equal((await t.plan(change.planRef)).state, "planned", mode);
  }
  await t.end();
};

// --- 1 and 2. An edit goes back to the byte; a note changed since is left alone ---------------------------------------
sections.edit = async () => {
  const t = await setup("edit");
  const texts = {
    crlf: "\uFEFF---\r\nstatut: actif\r\n---\r\nancien 🌿\r\nfin sans saut",
    bare: "ancien", odd: "---\nstatut: actif\n---\n\n\nancien  \n\n",
  };
  for (const [kind, text] of Object.entries(texts)) {
    t.reset({ "Dossier/Note.md": text });
    const before = t.vault.bytes();
    const writes = [["obsidian_note_replace", { nextContent: "tout neuf\n" }]];
    if (kind === "crlf" || kind === "bare" || kind === "odd") writes.push(["obsidian_text_patch", patch("ancien", "nouveau")]);
    if (kind === "crlf" || kind === "odd") writes.push(["obsidian_frontmatter_patch", { operations: [{ op: "set", key: "statut", value: "clos" }] }]);
    for (const [family, args] of writes) {
      const receipt = await t.server.write(family, { path: "Dossier/Note.md", ...args });
      assert.notDeepEqual(t.vault.bytes(), before, `${kind} ${family}: ${JSON.stringify(receipt)}`);
      const view = await t.undo(receipt.planRef);
      assert.deepEqual(t.vault.bytes(), before, `${kind} ${family}: exact bytes`);
      assert.equal(view.exactNotes, 1);
      assert.deepEqual(view.steps.map((step) => [step.action, step.path, step.state]), [["restore_text", "Dossier/Note.md", "done"]]);
    }
  }

  // Someone wrote after us: nothing is written, and our own later change is named.
  t.reset({ "Note.md": "un\nancien\n" });
  const first = await t.server.write("obsidian_text_patch", { path: "Note.md", ...patch("ancien", "nouveau") });
  const second = await t.server.write("obsidian_text_patch", { path: "Note.md", ...patch("un", "deux") });
  const refusal = await t.refused(first.planRef, "undo_note_changed", /would lose text/u);
  assert.deepEqual(refusal.details.laterChanges, [second.planRef]);
  await t.undo(second.planRef);
  await t.undo(first.planRef);
  assert.equal(t.vault.notes.get("Note.md"), "un\nancien\n");
  const third = await t.server.write("obsidian_text_patch", { path: "Note.md", ...patch("ancien", "nouveau") });
  t.vault.notes.set("Note.md", t.vault.notes.get("Note.md") + "ajout de la personne\n");
  assert.equal((await t.refused(third.planRef, "undo_note_changed")).details.laterChanges, undefined);

  // Changed between the preview and the execution.
  t.reset({ "Note.md": "ancien\n" });
  const late = await t.server.write("obsidian_text_patch", { path: "Note.md", ...patch("ancien", "nouveau") });
  const plan = await t.plan(late.planRef);
  t.vault.notes.set("Note.md", "nouveau\nretouche\n");
  const stopped = await t.apply(plan);
  assert.equal(stopped.state, "stopped");
  assert.equal(stopped.steps[0].reasonCode, "undo_note_changed");
  assert.equal(t.vault.notes.get("Note.md"), "nouveau\nretouche\n");
  // Put back as it was, the same call finishes.
  t.vault.notes.set("Note.md", "nouveau\n");
  assert.equal((await t.apply(plan)).state, "done");
  assert.equal(t.vault.notes.get("Note.md"), "ancien\n");

  // Gone, or the person took the right to edit back.
  const gone = await t.server.write("obsidian_text_patch", { path: "Note.md", ...patch("ancien", "nouveau") });
  t.vault.allow.edit = false;
  const permission = await t.refused(gone.planRef, "undo_permission_missing");
  assert.deepEqual([permission.message, permission.details.setting, permission.details.nextAction],
    [missing("Editing notes", "Allow note edits", "Autoriser les écritures atomiques"), "Allow note edits", "ask_person"]);
  t.vault.allow.edit = true;
  // Taken back between the preview and the execution: the answer still says which setting, and the same plan finishes later.
  const tardy = await t.server.write("obsidian_note_create", { path: "Tard.md", content: "a\n" });
  assert.equal(tardy.outcome, "committed");
  const changed = await t.server.write("obsidian_text_patch", { path: "Tard.md", ...patch("a", "b") }), latePlan = await t.plan(changed.planRef);
  t.vault.allow.edit = false;
  const blocked = await t.apply(latePlan);
  assert.deepEqual([blocked.state, blocked.steps[0].reasonCode, blocked.steps[0].setting, blocked.guidance],
    ["stopped", "undo_permission_missing", "Allow note edits", stoppedFor("Editing notes", "Allow note edits", "Autoriser les écritures atomiques")]);
  assert.equal(t.vault.notes.get("Tard.md"), "b\n");
  t.vault.allow.edit = true;
  const finished = await t.apply(latePlan);
  assert.deepEqual([finished.state, finished.guidance, finished.steps[0].setting], ["done", undefined, undefined]);
  assert.equal(t.vault.notes.get("Tard.md"), "a\n");
  t.vault.notes.delete("Note.md");
  await t.refused(gone.planRef, "undo_note_missing");

  // Another vault answers at the same address.
  t.vault.set("Note.md", "nouveau\n");
  const binding = t.vault.binding;
  t.vault.binding = "ab".repeat(32);
  await t.refused(gone.planRef, "undo_not_recorded", /another vault/u);
  t.vault.binding = binding;
  await t.refused("obsidian-note-replace:v1:" + randomUUID(), "undo_not_recorded");

  // Same key: same plan. Same key for another change: refused.
  const again = await t.plan(gone.planRef), same = await t.plan(gone.planRef, again.key);
  assert.equal(same.planRef, again.planRef);
  const other = await t.server.write("obsidian_note_create", { path: "Autre.md", content: "x\n" });
  assert.equal((await t.plan(other.planRef, again.key)).error.details.reasonCode, "undo_key_mismatch");
  assert.equal((await t.server.call("obsidian_undo_apply", { planRef: again.planRef, idempotencyKey: "autre" })).error.details.reasonCode, "undo_key_mismatch");
  await t.end();
};

// --- In the default profile, the settings of a Base are the only write undo does not cover: "undo that" says so there -------------
sections.standard = async () => {
  const t = await setup("standard", { MCP_TOOL_PROFILE: "standard" });
  const { tools } = await t.server.client.listTools();
  Object.assign(process.env, { OBSIDIAN_API_KEY: "fixture-key", OBSIDIAN_BASE_URL: t.vault.url });
  const { vaultInstructionsToolRole } = await import("../dist/mcp-server/vaultInstructionsGate.js");
  const writes = tools.map(({ name }) => [name, vaultInstructionsToolRole(name)]).filter(([name, role]) => role && !name.startsWith("obsidian_undo_"));
  assert.deepEqual(writes.filter(([, role]) => role.kind === "direct"), []);
  assert.deepEqual(writes.filter(([name, role]) => role.kind === "apply" && name.endsWith("_apply")).map(([name]) => name).sort(),
    ["bases_config_patch_apply", ...["frontmatter_patch", "note_create", "note_move", "note_replace", "text_patch"].map((family) => `obsidian_${family}_apply`)]);
  // The change of a Base comes first in the list, and is never passed over for an older one.
  t.reset({ "Note.md": "ancien\n" });
  t.vault.allow.base = true;
  t.vault.bases.set("Livres.base", "views:\n  - type: table\n    name: Tous\n");
  await t.server.write("obsidian_text_patch", { path: "Note.md", ...patch("ancien", "nouveau") });
  const base = await t.server.write("bases_config_patch", { path: "Livres.base", operations: [{ op: "set_view_key", view: "Tous", key: "limit", value: 5 }] });
  assert.equal(base.outcome, "committed", JSON.stringify(base));
  const mixed = await t.server.call("obsidian_undo_status", {});
  assert.deepEqual([mixed.changes[0].tool, mixed.changes[0].paths, mixed.changes[0].noteCount], ["bases_config_patch", ["Livres.base"], 1], "the file is named");
  assert.equal((await t.server.call("obsidian_undo_status", { path: "Livres.base" })).changes.length, 1, "and found by its name");
  assert.deepEqual([mixed.changes[0].tool, mixed.changes[0].undo], ["bases_config_patch", { state: "unavailable", reasonCode: "undo_not_recorded" }], JSON.stringify(mixed));
  assert.notEqual(mixed.nextAction, "obsidian_undo_plan", JSON.stringify(mixed));
  // A tag added to a note, then "undo that" without any reference.
  for (const text of ["---\ntags:\n  - projet   # à garder\nstatut: actif\n---\ncorps\n", "---\r\nstatut: actif\r\n---\r\nsans étiquette"]) {
    t.reset({ "Note.md": text });
    await t.server.client.close();
    await t.start();
    await t.server.write("obsidian_frontmatter_patch", { path: "Note.md", operations: [{ op: "set", key: "tags", value: ["projet", "urgent"] }] });
    assert.match(t.vault.notes.get("Note.md"), /urgent/u);
    const list = await t.server.call("obsidian_undo_status", {});
    assert.equal(list.nextAction, "obsidian_undo_plan", JSON.stringify(list));
    await t.undo(list.changes[0].changeRef);
    assert.equal(t.vault.notes.get("Note.md"), text);
  }
  await t.end();
};

// --- 2. The date line belongs to the plugin: it does not block, and its current value stays ------------------------------
sections.dates = async () => {
  const t = await setup("dates");
  const dated = "---\ncréé: 2026-01-01T00:00:00\nmodifié: 2026-01-02T00:00:00\nstatut: actif\n---\nancien\n";
  t.reset({ "Note.md": dated });
  t.vault.dates = { modified: "modifié", created: "créé" };
  const receipt = await t.server.write("obsidian_text_patch", { path: "Note.md", ...patch("ancien", "nouveau") });
  await wait(100);
  const stamped = t.vault.notes.get("Note.md");
  assert.match(stamped, /modifié: 2026-12-31T.*nouveau/su);
  const view = await t.undo(receipt.planRef);
  await wait(100);
  const back = t.vault.notes.get("Note.md");
  assert.match(back, /modifié: 2026-12-31T/u);
  assert.equal(back.replace(/modifié: .*/u, "modifié: 2026-01-02T00:00:00"), dated);
  assert.equal(view.exactNotes, 1);
  // A person changed something else than the date.
  const again = await t.server.write("obsidian_text_patch", { path: "Note.md", ...patch("ancien", "nouveau") });
  await wait(100);
  t.vault.notes.set("Note.md", t.vault.notes.get("Note.md").replace("statut: actif", "statut: clos"));
  await t.refused(again.planRef, "undo_note_changed");
  await t.end();

  // What is written back carries the dates of now: a plugin that does not write again must not find an old one.
  const { withCurrentDates } = await import("../dist/services/operations/undoText.js");
  const now = dated.replace("2026-01-02", "2026-12-31").replace("ancien", "nouveau").replace("actif", "clos");
  assert.equal(withCurrentDates(dated, now, ["créé", "modifié"]), dated.replace("2026-01-02", "2026-12-31"));
  assert.equal(withCurrentDates(dated, now, []), dated);
};

// --- A date plugin that writes the whole header again: comments go, and that is not a person's change ---------------------
sections.rewrites = async () => {
  const t = await setup("rewrites");
  const loose = "---\nmodifié: 2026-01-02T00:00:00\nstatut:   actif # à revoir\n---\nancien\n", tidy = (text) => text.replace("  actif # à revoir", "actif").replace(/modifié: .*/u, "modifié: X");
  const now = () => t.vault.notes.get("Note.md").replace(/modifié: .*/u, "modifié: X");
  t.reset({ "Note.md": loose });
  t.vault.dates = { modified: "modifié", rewrites: true };
  const receipt = await t.server.write("obsidian_text_patch", { path: "Note.md", ...patch("ancien", "nouveau") });
  await wait(100);
  assert.equal(now(), tidy(loose).replace("ancien", "nouveau"), "the plugin removed the comment");
  // Undo works, and does not claim the exact bytes: the plugin writes the header again after it too.
  const view = await t.undo(receipt.planRef);
  assert.deepEqual(view.warnings, [{ code: "header_reformatted_by_date_plugin", paths: ["Note.md"] }]);
  assert.deepEqual([view.exactNotes, view.headersReformatted, view.linksRepairedOnly], [0, ["Note.md"], []]);
  await wait(100);
  assert.equal(now(), tidy(loose));
  // Redo, then a person's change of the header is still seen.
  await t.undo(view.planRef);
  await wait(100);
  assert.equal(now(), tidy(loose).replace("ancien", "nouveau"));
  t.vault.notes.set("Note.md", t.vault.notes.get("Note.md").replace("statut: actif", "statut: clos"));
  await t.refused(receipt.planRef, "undo_note_changed");
  // The reply of the restoring write is lost, and the plugin has already been there: the note itself still answers.
  t.reset({ "Note.md": loose });
  t.vault.dates = { modified: "modifié", rewrites: true };
  const lost = await t.server.write("obsidian_text_patch", { path: "Note.md", ...patch("ancien", "nouveau") });
  await wait(100);
  const plan = await t.plan(lost.planRef);
  t.vault.after = async (route) => { if (route !== "/notes/cas") return undefined; t.vault.after = undefined; await wait(60); return "drop"; };
  const answered = await t.apply(plan);
  assert.equal(answered.state, "done", JSON.stringify(answered));
  // A deleted note given back.
  t.reset({ "Note.md": loose });
  t.vault.dates = { modified: "modifié", rewrites: true };
  const deleted = await t.server.write("obsidian_note_delete", { path: "Note.md", acknowledgeBacklinks: true });
  const given = await t.undo(deleted.planRef);
  await wait(100);
  assert.deepEqual([now(), given.exactNotes, given.headersReformatted], [tidy(loose), 0, ["Note.md"]]);
  // Given back, the reply is lost, and the plugin has already been there.
  t.reset({ "Note.md": loose });
  t.vault.dates = { modified: "modifié", rewrites: true };
  const unheard = await t.plan((await t.server.write("obsidian_note_delete", { path: "Note.md", acknowledgeBacklinks: true })).planRef);
  t.vault.after = async (route) => { if (route !== "/note-create/apply") return undefined; t.vault.after = undefined; await wait(60); t.vault.restart(); return "drop"; };
  let back = await t.apply(unheard);
  for (let turn = 0; back.state !== "done" && back.nextAction === "apply" && turn < 20; turn++) { await wait(200); back = await t.apply(unheard); }
  assert.equal(back.state, "done", JSON.stringify(back));
  assert.equal(now(), tidy(loose));
  // The journal knows it too: the creation is not left with an unknown outcome.
  const journal = new DatabaseSync(t.server.journal), settledAs = journal.prepare("SELECT status FROM obsidian_note_replace_plans WHERE operation_id = ?").get(back.steps[0].planRef.split(":").at(-1));
  journal.close();
  assert.equal(settledAs.status, "committed");
  await t.end();
};

// --- A change nobody can vouch for: no undo until its own family has settled it ------------------------------------------
sections.origin = async () => {
  const t = await setup("origin");
  for (const [kind, when, family, args] of [
    ["edit", "before", "obsidian_text_patch", { path: "Note.md", ...patch("ancien", "nouveau") }],
    ["delete", "before", "obsidian_note_delete", { path: "Note.md" }],
    ["delete", "after", "obsidian_note_delete", { path: "Note.md" }],
    ["edit", "after", "obsidian_text_patch", { path: "Note.md", ...patch("ancien", "nouveau") }],
  ]) {
    const label = `${kind} cut ${when}`, key = randomUUID();
    t.reset({ "Note.md": "ancien\n" });
    const before = t.vault.bytes(), planned = await t.server.call(`${family}_plan`, { ...args, idempotencyKey: key });
    const reached = new Promise((resolve) => { t.vault[when] = async () => { t.vault[when] = undefined; await t.server.kill(); resolve(); return "drop"; }; });
    t.server.call(`${family}_apply`, { planRef: planned.planRef, idempotencyKey: key }).catch(() => {});
    await reached;
    if (kind === "delete") t.vault.restart(); // Obsidian too: nobody holds the receipt any more.
    await t.start();
    if (kind === "edit" && when === "after") { // The note itself says that it was written.
      await t.undo(planned.planRef);
      assert.deepEqual(t.vault.bytes(), before, label);
      continue;
    }
    const refusal = await t.refused(planned.planRef, "undo_origin_uncertain");
    assert.deepEqual([refusal.details.statusTool, refusal.details.planRef], [`${family}_status`, planned.planRef], label);
  }
  await t.end();
};

// --- 3. A creation goes to the trash, unless someone wrote in it ---------------------------------------------------------
sections.create = async () => {
  const t = await setup("create");
  t.reset({ "Lien.md": "rien\n" }, ["Dossier"]);
  const before = t.vault.bytes();
  const made = await t.server.write("obsidian_note_create", { path: "Dossier/Neuve.md", content: "neuve\n" });
  t.vault.notes.set("Lien.md", "voir [[Neuve]]\n");
  const view = await t.undo(made.planRef);
  assert.deepEqual(view.steps.map((step) => step.action), ["trash"]);
  assert.deepEqual(view.warnings, [{ code: "incoming_links_will_break", paths: ["Lien.md"] }, { code: "copy_stays_in_trash", paths: ["Dossier/Neuve.md"] }]);
  assert.deepEqual(t.vault.trash, [{ path: "Dossier/Neuve.md", content: "neuve\n" }]);
  assert.deepEqual(Object.keys(t.vault.bytes()), Object.keys(before));
  await t.refused(made.planRef, "undo_already_undone");

  const kept = await t.server.write("obsidian_note_create", { path: "Dossier/Gardée.md", content: "a\n" });
  t.vault.notes.set("Dossier/Gardée.md", "a\nune phrase de la personne\n");
  await t.refused(kept.planRef, "undo_note_changed");
  t.vault.notes.set("Dossier/Gardée.md", "a\n");
  t.vault.allow.delete = false;
  const permission = await t.refused(kept.planRef, "undo_permission_missing");
  assert.equal(permission.message, missing("Deleting notes", "Allow note deletion", "Autoriser les suppressions gouvernées de notes", TRASH));
  assert.equal(permission.details.setting, "Allow note deletion");
  assert.equal(permission.details.nextAction, "ask_person");
  t.vault.allow.delete = true;
  // Someone writes in it between the preview and the execution.
  const plan = await t.plan(kept.planRef);
  t.vault.notes.set("Dossier/Gardée.md", "a\nune phrase de la personne\n");
  const written = await t.apply(plan);
  assert.deepEqual([written.state, written.steps[0].reasonCode], ["stopped", "undo_note_changed"]);
  assert.equal(t.vault.notes.get("Dossier/Gardée.md"), "a\nune phrase de la personne\n");
  t.vault.notes.set("Dossier/Gardée.md", "a\n");
  // The right is taken back between the preview and the execution: same refusal, and the same plan finishes later.
  t.vault.allow.delete = false;
  const stopped = await t.apply(plan);
  assert.deepEqual([stopped.state, stopped.steps[0].reasonCode, stopped.guidance],
    ["stopped", "undo_permission_missing", stoppedFor("Deleting notes", "Allow note deletion", "Autoriser les suppressions gouvernées de notes", TRASH)]);
  assert.equal(t.vault.notes.get("Dossier/Gardée.md"), "a\n");
  t.vault.allow.delete = true;
  assert.equal((await t.apply(plan)).state, "done");
  assert.equal(t.vault.notes.has("Dossier/Gardée.md"), false);

  // With a date plugin the note is no longer byte for byte what we wrote, and is still ours.
  t.reset({});
  t.vault.dates = { modified: "modifié" };
  const dated = await t.server.write("obsidian_note_create", { path: "Datée.md", content: "---\nstatut: actif\n---\ncorps\n" });
  await wait(100);
  assert.match(t.vault.notes.get("Datée.md"), /modifié/u);
  await t.undo(dated.planRef);
  assert.equal(t.vault.notes.size, 0);
  await t.end();
};

// --- 4. A deletion is given back to the byte, under its name, unless the name is taken -------------------------------------
sections.delete = async () => {
  const t = await setup("delete");
  const texts = {
    crlf: "\uFEFF---\r\nstatut: actif\r\n---\r\nancien 🌿\r\nfin sans saut", bare: "sans propriétés", empty: "", spaces: "\n\n  \n",
    unclosed: "---\nstatut: actif\nbloc jamais fermé\n", twice: "---\nstatut: actif\nstatut: autre\n---\ncorps\n", mixed: "un\r\ndeux\ntrois\rquatre",
  };
  for (const trash of ["local", "system"]) for (const [kind, text] of Object.entries(texts)) {
    t.reset({ [`Dossier/${kind}.md`]: text, "Lien.md": `voir [[${kind}]]\n` });
    t.vault.trashOption = trash;
    if (kind === "bare" || kind === "crlf") t.vault.dates = { modified: "modifié", created: "créé" };
    const before = t.vault.bytes();
    const gone = await t.server.write("obsidian_note_delete", { path: `Dossier/${kind}.md`, acknowledgeBacklinks: true });
    assert.equal(t.vault.notes.has(`Dossier/${kind}.md`), false, JSON.stringify(gone));
    const restamped = t.vault.dates;
    t.vault.dates = undefined; // First without the plugin writing in it.
    const view = await t.undo(gone.planRef);
    assert.deepEqual(t.vault.bytes(), before, `${trash} ${kind}`);
    assert.deepEqual(view.warnings.map((warning) => warning.code), ["file_dates_not_restored", "copy_stays_in_trash"]);
    assert.equal(view.exactNotes, 1);
    t.vault.dates = restamped;
  }

  // The date plugin writes in the note as soon as it is back: undo still says done, and only that line differs.
  t.reset({ "Note.md": "---\nmodifié: 2026-01-01T00:00:00\nstatut: actif\n---\ncorps\n" });
  t.vault.dates = { modified: "modifié" };
  const dated = await t.server.write("obsidian_note_delete", { path: "Note.md" });
  await t.undo(dated.planRef);
  await wait(100);
  assert.match(t.vault.notes.get("Note.md"), /^---\nmodifié: 2026-12-31T[^\n]*\nstatut: actif\n---\ncorps\n$/u);

  t.reset({ "Dossier/Note.md": "corps\n" });
  const gone = await t.server.write("obsidian_note_delete", { path: "Dossier/Note.md" });
  t.vault.set("Dossier/Note.md", "une autre note\n");
  assert.equal((await t.refused(gone.planRef, "undo_path_taken")).details.path, "Dossier/Note.md");
  t.vault.notes.delete("Dossier/Note.md");
  t.vault.set("Dossier/note.md", "même nom sous Windows et macOS\n");
  await t.refused(gone.planRef, "undo_path_taken");
  t.vault.notes.delete("Dossier/note.md");
  t.vault.folders.delete("Dossier");
  assert.equal((await t.refused(gone.planRef, "undo_folder_missing")).details.folder, "Dossier");
  t.vault.folders.add("Dossier");
  t.vault.oldBridge = true;
  await t.refused(gone.planRef, "undo_bridge_update_required", /newer Atomic Write Bridge/u);
  t.vault.oldBridge = false;
  // Taken between the preview and the execution.
  const plan = await t.plan(gone.planRef);
  t.vault.set("Dossier/Note.md", "une autre note\n");
  const stopped = await t.apply(plan);
  assert.deepEqual([stopped.state, stopped.steps[0].reasonCode], ["stopped", "undo_path_taken"]);
  assert.equal(t.vault.notes.get("Dossier/Note.md"), "une autre note\n");
  await t.end();
};

// --- 5. A rename: the note goes back, and so does the exact text of its neighbours ------------------------------------------
sections.move = async () => {
  const t = await setup("move");
  const notes = {
    "A/Idée.md": "---\nstatut: actif\n---\nvoir [[Voisine#Titre|v]] et [[Idée]]\n",
    "A/Voisine.md": "# Titre\nretour [[Idée|alias]] puis [[A/Idée#Titre]] et [[idée]]\r\nfin sans saut", "B/Loin.md": "\uFEFF[[Idée]] [[Idée#^bloc|x]]\n", "C/Autre.md": "aucun lien\n",
  };
  const move = (from, to) => t.server.write("obsidian_note_move", { sourcePath: from, destinationPath: to });
  for (const format of ["shortest", "relative", "absolute"]) {
    t.reset(notes, ["Archives"]);
    t.vault.linkFormat = format;
    const before = t.vault.bytes(), moved = await move("A/Idée.md", "Archives/Idée neuve.md");
    assert.notEqual(t.vault.notes.get("B/Loin.md"), before["B/Loin.md"]);
    const view = await t.undo(moved.planRef);
    assert.deepEqual(t.vault.bytes(), before, `${format}: every note, to the byte`);
    assert.deepEqual([view.exactNotes, view.linksRepairedOnly, view.warnings], [3, [], []], format);
    assert.deepEqual(view.steps.map((step) => [step.action, step.path]),
      [["move", "Archives/Idée neuve.md"], ["restore_text", "A/Idée.md"], ["restore_text", "A/Voisine.md"], ["restore_text", "B/Loin.md"]]);
  }

  // The note takes, then gives back, a name that another note carries: the note citing that other one is announced and comes back too.
  t.reset({ "Loin/Fiche.md": "loin\n", "Autre.md": "x\n", "Porte.md": '---\n# gardé\nprojet:   "[[Fiche]]" # aussi\nnuméro: 007\n---\n[[fiche#Titre|f]]\n' });
  const shared = t.vault.bytes(), taken = await move("Autre.md", "Fiche.md");
  assert.ok(taken.affectedPaths.includes("Porte.md"), JSON.stringify(taken.affectedPaths));
  assert.match(t.vault.notes.get("Porte.md"), /\[\[Loin\/Fiche\]\]"\nnuméro: 7\n/u, "Obsidian wrote the properties again");
  assert.deepEqual((await t.undo(taken.planRef)).linksRepairedOnly, []);
  assert.deepEqual(t.vault.bytes(), shared);

  // A link in the properties of the note that moves: Obsidian writes them again to repair it. That is not a change by someone.
  const properties = '---\n# gardé\nparent:   "[[../B/Loin]]" # aussi\nnuméro: 007\n---\ncorps\n';
  for (const [by, change, warned] of [
    ["Obsidian alone", (text) => text],
    ["a value too", (text) => text.replace("numéro: 7", "numéro: 8"), "content_changed_since_move"],
    ["the body too", (text) => `${text}suite\n`, "content_changed_since_move"],
  ]) {
    t.reset({ "A/Idée.md": properties, "B/Loin.md": "loin\n" }, ["Archives", "Archives/2026"]);
    t.vault.linkFormat = "relative";
    const moved = await move("A/Idée.md", "Archives/2026/Idée.md");
    const repaired = t.vault.notes.get("Archives/2026/Idée.md");
    assert.match(repaired, /^---\nparent: "?\[\[\.\.\/\.\.\/B\/Loin\]\]"?\nnuméro: 7\n---\ncorps\n$/u, "Obsidian wrote the properties again");
    t.vault.notes.set("Archives/2026/Idée.md", change(repaired));
    const view = await t.undo(moved.planRef);
    assert.deepEqual([view.warnings, view.linksRepairedOnly], warned ? [[{ code: warned, paths: ["Archives/2026/Idée.md"] }], ["A/Idée.md"]] : [[], []], by);
    if (!warned) assert.equal(t.vault.notes.get("A/Idée.md"), properties);
  }
  // The link names a note that takes its name back, moved by the same batch or the note itself: the whole text comes back, and nothing is to be said.
  const citing = (link) => `---\n# gardé\nparent:   "[[${link}]]" # aussi\nnuméro: 007\n---\ncorps\n`;
  for (const link of ["Projet", "A/Projet", "Idée"]) for (const touched of [false, true]) {
    t.reset({ "A/Idée.md": citing(link), "A/Projet.md": "projet\n" }, ["Archives"]);
    const before = t.vault.bytes();
    const batch = await t.server.write("obsidian_note_move", { moves: [
      { sourcePath: "A/Idée.md", destinationPath: "Archives/Idée neuve.md" }, { sourcePath: "A/Projet.md", destinationPath: "Archives/Chantier.md" }] });
    assert.match(t.vault.notes.get("Archives/Idée neuve.md"), /^---\nparent: /u, "Obsidian wrote the properties again");
    if (touched) t.vault.notes.set("Archives/Idée neuve.md", t.vault.notes.get("Archives/Idée neuve.md").replace("numéro: 7", "numéro: 8"));
    const view = await t.undo(batch.planRef);
    assert.deepEqual(view.warnings, touched ? [{ code: "content_changed_since_move", paths: ["Archives/Idée neuve.md"] }] : [], link);
    if (!touched) assert.deepEqual([t.vault.bytes(), view.linksRepairedOnly], [before, []], link);
  }
  // A whole path that became a name alone, whatever Obsidian writes when both notes are back.
  for (const [by, format, from, project, homonym] of [
    ["the name stays", "shortest", "A/Idée.md", "A/Projet.md", false],
    ["the name is shared again", "shortest", "A/Idée.md", "A/Projet.md", true],
    ["the path is the relative one", "relative", "Idée.md", "A/Projet.md", false],
  ]) {
    t.reset({ [from]: citing("A/Projet"), [project]: "projet\n", ...(homonym ? { "B/Projet.md": "autre\n" } : {}) }, ["Rangé", "Rangé/A"]);
    t.vault.linkFormat = format;
    const before = t.vault.bytes();
    const batch = await t.server.write("obsidian_note_move", { moves: [
      ...(homonym ? [{ sourcePath: "B/Projet.md", destinationPath: "Rangé/A/Autre.md" }] : []),
      { sourcePath: from, destinationPath: "Rangé/A/Idée.md" }, { sourcePath: project, destinationPath: "Rangé/A/Projet.md" }] });
    assert.match(t.vault.notes.get("Rangé/A/Idée.md"), /^---\nparent: "?\[\[Projet\]\]/u, by);
    const view = await t.undo(batch.planRef);
    assert.deepEqual([view.warnings, view.linksRepairedOnly], [[], []], by);
    assert.deepEqual(t.vault.bytes(), before, by);
  }
  // Written again with no link repaired there: someone did it, and the undo will not give the old form back.
  t.reset({ "A/Idée.md": '---\n# gardé\nnuméro: 007\n---\ncorps\n' }, ["Archives"]);
  const plain = await move("A/Idée.md", "Archives/Idée.md");
  t.vault.notes.set("Archives/Idée.md", "---\nnuméro: 7\n---\ncorps\n");
  assert.deepEqual((await t.undo(plain.planRef)).warnings.map(({ code }) => code), ["content_changed_since_move"]);

  // Edited since: the edited neighbour and the edited note keep their new text, with links that work.
  t.reset(notes, ["Archives"]);
  const edited = await move("A/Idée.md", "Archives/Neuve.md");
  t.vault.notes.set("A/Voisine.md", t.vault.notes.get("A/Voisine.md") + "\nune phrase de la personne");
  t.vault.notes.set("Archives/Neuve.md", t.vault.notes.get("Archives/Neuve.md") + "suite écrite depuis\n");
  t.vault.set("D/Récente.md", "lien ajouté depuis [[Neuve]]\n");
  const view = await t.undo(edited.planRef);
  assert.deepEqual(view.linksRepairedOnly, ["A/Idée.md", "A/Voisine.md"]);
  assert.deepEqual(view.warnings, [{ code: "content_changed_since_move", paths: ["Archives/Neuve.md"] }]);
  assert.equal(t.vault.notes.get("B/Loin.md"), notes["B/Loin.md"]);
  assert.match(t.vault.notes.get("A/Voisine.md"), /une phrase de la personne$/u);
  assert.match(t.vault.notes.get("A/Idée.md"), /suite écrite depuis\n$/u);
  assert.equal(t.vault.notes.get("D/Récente.md"), "lien ajouté depuis [[Idée]]\n");
  assert.deepEqual(t.vault.links("A/Voisine.md").map((link) => link.to), ["A/Idée.md", "A/Idée.md", "A/Idée.md"]);

  // A person pointed the link at another note, without touching anything else: their choice stays.
  t.reset({ ...notes, "C/Tiers.md": "x\n" }, ["Archives"]);
  const repointed = await move("A/Idée.md", "Archives/Neuve.md");
  t.vault.notes.set("B/Loin.md", "\uFEFF[[Tiers]] [[Neuve#^bloc|x]]\n");
  assert.deepEqual((await t.undo(repointed.planRef)).linksRepairedOnly, ["B/Loin.md"]);
  assert.equal(t.vault.notes.get("B/Loin.md"), "\uFEFF[[Tiers]] [[Idée#^bloc|x]]\n");

  // Same name in another folder. The short link of the neighbour now leads there: giving its old text back would move the link.
  t.reset({ "A/Idée.md": "corps\n", "B/Loin.md": "[[Idée]]\n" }, ["Archives"]);
  const twin = await move("A/Idée.md", "Archives/Neuve.md");
  t.vault.set("B/Idée.md", "une autre note du même nom\n");
  t.vault.resolveNear = true; // As Obsidian does: the note of the same folder wins over a homonym elsewhere.
  const homonym = await t.undo(twin.planRef);
  assert.deepEqual(t.vault.links("B/Loin.md").map((link) => link.to), ["A/Idée.md"], JSON.stringify(t.vault.bytes()));
  assert.deepEqual(homonym.linksRepairedOnly, ["B/Loin.md"]);
  t.vault.resolveNear = false;

  // An older Bridge cannot say where a short link leads: only a spelled-out path is trusted, the rest keeps Obsidian's repair.
  t.reset({ "A/Idée.md": "corps\n", "B/Court.md": "[[Idée]]\n", "B/Long.md": "[[A/Idée]]\n" }, ["Archives"]);
  t.vault.linkFormat = "absolute"; t.vault.oldBridge = true;
  const old = await move("A/Idée.md", "Archives/Neuve.md");
  assert.deepEqual((await t.undo(old.planRef)).linksRepairedOnly, ["B/Court.md"]);
  assert.deepEqual([t.vault.notes.get("B/Court.md"), t.vault.notes.get("B/Long.md")], ["[[A/Idée]]\n", "[[A/Idée]]\n"]);

  // Refusals: the old name is taken, the old folder is gone, the note is no longer there, the right was taken back.
  t.reset(notes, ["Archives"]);
  const blocked = await move("A/Idée.md", "Archives/Neuve.md");
  t.vault.set("A/Idée.md", "prise\n");
  assert.equal((await t.refused(blocked.planRef, "undo_path_taken")).details.path, "A/Idée.md");
  t.vault.notes.delete("A/Idée.md");
  t.vault.set("A/idée.md", "même nom sous Windows et macOS\n");
  assert.equal((await t.refused(blocked.planRef, "undo_path_taken")).details.path, "A/Idée.md");
  t.vault.notes.delete("A/idée.md");
  t.vault.folders.delete("A");
  assert.equal((await t.refused(blocked.planRef, "undo_folder_missing")).details.folder, "A");
  t.vault.folders.add("A");
  t.vault.allow.move = false;
  assert.equal((await t.refused(blocked.planRef, "undo_permission_missing")).details.setting, "Allow note moves and renames");
  t.vault.allow.move = true;
  const second = await move("Archives/Neuve.md", "Archives/Encore.md");
  assert.deepEqual((await t.refused(blocked.planRef, "undo_note_missing")).details.laterChanges, [second.planRef]);
  // In reverse order, everything comes back.
  await t.undo(second.planRef);
  await t.undo(blocked.planRef);
  assert.deepEqual(t.vault.bytes(), Object.fromEntries(Object.entries(notes).sort()));

  // Edited between the preview and the execution: the note itself is judged, not its links.
  const late = await move("A/Idée.md", "Archives/Neuve.md"), plan = await t.plan(late.planRef);
  t.vault.notes.set("Archives/Neuve.md", "tout autre\n");
  assert.deepEqual([(await t.apply(plan)).steps[0].reasonCode, t.vault.notes.get("Archives/Neuve.md")], ["undo_note_changed", "tout autre\n"]);

  // Date lines: each note keeps the current ones.
  t.reset({ "A/Idée.md": "---\nmodifié: 1\n---\ncorps\n", "B/Loin.md": "---\nmodifié: 1\n---\n[[A/Idée]]\n" }, ["Archives"]);
  t.vault.dates = { modified: "modifié" };
  const dated = await move("A/Idée.md", "Archives/Neuve.md");
  t.vault.stamp("Archives/Neuve.md"); t.vault.stamp("B/Loin.md");
  assert.equal((await t.undo(dated.planRef)).exactNotes, 2);
  assert.match(t.vault.notes.get("B/Loin.md"), /^---\nmodifié: 2026-12-31T[^\n]*\n---\n\[\[A\/Idée\]\]\n$/u);
  await t.end();
};

// --- A link in the properties: Obsidian repairs it by writing the whole header again, and its comments go ---------------------
sections["move-header"] = async () => {
  const t = await setup("move-header");
  const loose = (link) => `---\r\nprojet:   "[[${link}]]" # gardé\r\ntags: [a,  b]\r\n---\r\nvoir [[${link}]]\r\nfin sans saut`;
  const go = (to) => t.server.write("obsidian_note_move", { sourcePath: "A/Idée.md", destinationPath: to });
  const start = (citing, format = "shortest") => { t.reset({ "A/Idée.md": "corps\n", "B/Loin.md": citing }, ["Archives"]); t.vault.linkFormat = format; };
  // The link comes back spelled otherwise, or as it was: the comment, the spacing and the CRLF come back too.
  for (const [format, link] of [["shortest", "A/Idée"], ["absolute", "A/Idée"], ["relative", "../A/Idée"]]) {
    start(loose(link), format);
    const moved = await go("Archives/Neuve.md");
    assert.doesNotMatch(t.vault.notes.get("B/Loin.md"), /gardé/u);
    const view = await t.undo(moved.planRef);
    assert.deepEqual([t.vault.notes.get("B/Loin.md"), view.exactNotes, view.linksRepairedOnly], [loose(link), 2, []], format);
  }
  // With a date plugin: the current date, in the kept header.
  start(loose("A/Idée").replace("tags:", "modifié: 1\r\ntags:"));
  t.vault.dates = { modified: "modifié" };
  const dated = await go("Archives/Neuve.md");
  t.vault.stamp("B/Loin.md");
  await t.undo(dated.planRef);
  assert.match(t.vault.notes.get("B/Loin.md"), /" # gardé\r\nmodifié: 2026-[^\r\n]*\r\ntags: \[a,  b\]\r\n---\r\nvoir \[\[A\/Idée\]\]\r\nfin sans saut$/u);
  t.vault.dates = undefined;
  // A property the person changed since: their header stays.
  start(loose("A/Idée"));
  const edited = await go("Archives/Neuve.md");
  t.vault.notes.set("B/Loin.md", t.vault.notes.get("B/Loin.md").replace("- b", "- c"));
  assert.deepEqual((await t.undo(edited.planRef)).linksRepairedOnly, ["B/Loin.md"]);
  assert.match(t.vault.notes.get("B/Loin.md"), /- c\n/u);
  // A header Obsidian had no link to repair in: the person removed the comment, and it does not come back.
  const bare = (comment) => `---\nprojet: "[[Idée]]"${comment}\n---\nvoir [[A/Idée]]\n`;
  start(bare(" # gardé"));
  const removed = await go("Archives/Idée.md");
  assert.match(t.vault.notes.get("B/Loin.md"), /# gardé/u);
  t.vault.notes.set("B/Loin.md", t.vault.notes.get("B/Loin.md").replace(" # gardé", ""));
  assert.deepEqual((await t.undo(removed.planRef)).linksRepairedOnly, ["B/Loin.md"]);
  assert.doesNotMatch(t.vault.notes.get("B/Loin.md"), /gardé/u);
  // The name alone: a note renamed had it rewritten, so the comment comes back. In the same folder, or from another one.
  for (const [to, link] of [["A/Neuve.md", "Idée"], ["Archives/Neuve.md", "idée"]]) {
    start(loose(link));
    const before = t.vault.bytes(), renamed = await go(to);
    assert.match(t.vault.notes.get("B/Loin.md"), /\[\[Neuve\]\]/u);
    assert.doesNotMatch(t.vault.notes.get("B/Loin.md"), /gardé/u);
    if (link === "Idée") {
      const back = await t.undo(renamed.planRef);
      assert.deepEqual([t.vault.bytes(), back.exactNotes, back.linksRepairedOnly], [before, 2, []], to);
    } else {
      // What the person changed since stays, and the answer names the note.
      t.vault.notes.set("B/Loin.md", t.vault.notes.get("B/Loin.md").replace("- b", "- c"));
      assert.deepEqual((await t.undo(renamed.planRef)).linksRepairedOnly, ["B/Loin.md"]);
      assert.match(t.vault.notes.get("B/Loin.md"), /\[\[Idée\]\]"\ntags:\n *- a\n *- c\n/u);
    }
  }
  // Only the folder changed, and the name never did: a comment the person removed does not come back.
  const named = (comment) => `---\nprojet: "[[Idée]]"${comment}\n---\nvoir [[Idée]]\n`;
  start(named(" # gardé"));
  const folder = await go("Archives/Idée.md");
  assert.equal(t.vault.notes.get("B/Loin.md"), named(" # gardé"), "Obsidian had nothing to write");
  t.vault.notes.set("B/Loin.md", named(""));
  assert.deepEqual((await t.undo(folder.planRef)).linksRepairedOnly, ["B/Loin.md"]);
  assert.equal(t.vault.notes.get("B/Loin.md"), named(""));
  // A Bridge that cannot say where a name leads: the link is the kept one again, so the text comes back.
  start(loose("Idée"));
  t.vault.oldBridge = true;
  assert.deepEqual([(await t.undo((await go("A/Neuve.md")).planRef)).linksRepairedOnly, t.vault.notes.get("B/Loin.md")], [[], loose("Idée")]);
  await t.end();
};

// --- Obsidian rewrites every file that links to a note it moves: the preview names them all, and no other one is rewritten ------
const neighbours = async (name) => {
  const t = await setup(name);
  const notes = { "A/Un.md": "un\n", "A/Deux.md": "deux, voir [[Cible]]\n", "Hub.md": "[[Un]] et [[Deux]]\n", "Cible.md": "x\n" };
  const batch = async (...moves) => {
    const args = { moves: moves.map(([sourcePath, destinationPath]) => ({ sourcePath, destinationPath })) }, idempotencyKey = randomUUID();
    const { planRef } = await t.server.call("obsidian_note_move_plan", { ...args, idempotencyKey });
    const view = await t.server.call("obsidian_note_move_apply", { planRef, idempotencyKey });
    assert.equal(view.state, "done", JSON.stringify(view));
    return view;
  };
  const one = () => t.server.write("obsidian_note_move", { sourcePath: "A/Un.md", destinationPath: "B/Un neuf.md" });
  const two = () => batch(["A/Un.md", "B/Un neuf.md"], ["A/Deux.md", "B/Deux neuf.md"]);
  const stops = async (plan, file, states, guidance) => {
    for (const view of [await t.apply(plan), await t.server.call("obsidian_undo_status", { planRef: plan.planRef }), await t.apply(plan)]) {
      assert.deepEqual([view.state, view.steps.map((step) => step.state), view.nextAction], ["stopped", states, "plan"], JSON.stringify(view));
      const step = view.steps.find((item) => item.state === "refused");
      assert.deepEqual([step.reasonCode, step.blockingPath], ["move_unannounced_file", file]);
      assert.match(view.guidance, guidance);
    }
  };
  return Object.assign(t, { notes, batch, one, two, stops });
};
const sorted = (notes) => Object.fromEntries(Object.entries(notes).sort());

sections["neighbours-one"] = async () => {
  const t = await neighbours("neighbours-one"), { notes, one, stops } = t;
  // A link written since the move is in the list, with what the move itself had rewritten.
  t.reset(notes, ["A", "B"]);
  const single = await one();
  t.vault.set("Récente.md", "[[Un neuf]]\n");
  const told = await t.plan(single.planRef);
  assert.deepEqual([...told.affectedPaths].sort(), ["A/Un.md", "B/Un neuf.md", "Hub.md", "Récente.md"]);
  assert.deepEqual((await t.plan(single.planRef, told.key)).affectedPaths, told.affectedPaths, "asked again, the same list");
  // Written between the preview and the execution: nothing is written, and a new preview names it.
  t.vault.set("Tardive.md", "[[Un neuf]]\n");
  const bytes = t.vault.bytes(), effects = t.vault.effects.length;
  await stops(told, "Tardive.md", ["refused", "pending", "pending"], /Nothing was changed.*new idempotencyKey/u);
  assert.deepEqual([t.vault.bytes(), t.vault.effects.length], [bytes, effects]);
  const again = await t.plan(single.planRef);
  assert.ok(again.affectedPaths.includes("Tardive.md"));
  assert.equal((await t.apply(again)).state, "done");
  assert.deepEqual([t.vault.notes.get("Tardive.md"), t.vault.notes.get("Hub.md")], ["[[Un]]\n", notes["Hub.md"]]);
  await t.end();
};
sections["neighbours-batch"] = async () => {
  const t = await neighbours("neighbours-batch"), { notes, batch, two } = t;
  // The files of every move, not only of the first one.
  t.reset(notes, ["A", "B"]);
  const several = await two();
  t.vault.set("Vers un.md", "[[Un neuf]]\n");
  t.vault.set("Vers deux.md", "[[Deux neuf]]\n");
  const all = await t.plan(several.planRef);
  for (const file of ["Hub.md", "Vers un.md", "Vers deux.md", "Cible.md"]) assert.ok(all.affectedPaths.includes(file), `${file}: ${all.affectedPaths}`);
  assert.equal((await t.apply(all)).state, "done");
  assert.deepEqual([t.vault.notes.get("Vers un.md"), t.vault.notes.get("Vers deux.md")], ["[[Un]]\n", "[[Deux]]\n"]);

  // A note that goes back to a path another note of the batch still holds.
  t.reset({ "A/Un.md": "un\n", "A/Deux.md": "deux\n" }, ["A"]);
  const chain = await batch(["A/Deux.md", "A/Trois.md"], ["A/Un.md", "A/Deux.md"]);
  t.vault.set("Vers trois.md", "[[Trois]]\n");
  const chained = await t.plan(chain.planRef);
  assert.ok(chained.affectedPaths.includes("Vers trois.md"), JSON.stringify(chained));
  assert.equal((await t.apply(chained)).state, "done");
  assert.deepEqual(t.vault.bytes(), { "A/Deux.md": "deux\n", "A/Un.md": "un\n", "Vers trois.md": "[[Deux]]\n" });
  // The folder of the last note to go back is gone: refused before the first one moves.
  t.reset({ ...notes, "C/Trois.md": "trois\n" }, ["A", "B"]);
  const gone = await batch(["C/Trois.md", "B/Trois.md"], ["A/Un.md", "B/Un neuf.md"]);
  t.vault.folders.delete("C");
  assert.equal((await t.refused(gone.planRef, "undo_folder_missing")).details.folder, "C");
  await t.end();
};
sections["neighbours-halfway"] = async () => {
  const t = await neighbours("neighbours-halfway"), { notes, two, stops } = t;
  // Stopped after the first note. Once the link is gone, the same call finishes.
  t.reset(notes, ["A", "B"]);
  const halfway = await t.plan((await two()).planRef);
  t.vault.set("Tardive.md", "[[Un neuf]]\n");
  await stops(halfway, "Tardive.md", ["done", "refused", "pending", "pending", "pending", "pending"], /steps marked done stay done/u);
  assert.deepEqual([t.vault.notes.has("A/Deux.md"), t.vault.notes.has("B/Un neuf.md"), t.vault.notes.get("Tardive.md")], [true, true, "[[Un neuf]]\n"]);
  t.vault.notes.delete("Tardive.md");
  assert.equal((await t.apply(halfway)).state, "done");
  assert.deepEqual(t.vault.bytes(), sorted(notes));
  // Or, as the answer says: undo this undo, then preview the first one again, which now names the file.
  const held = await two(), stopped = await t.plan(held.planRef);
  t.vault.set("Tardive.md", "[[Un neuf]]\n");
  assert.equal((await t.apply(stopped)).state, "stopped");
  assert.equal((await t.refused(held.planRef, "undo_already_undone")).details.redoRef, stopped.planRef);
  await t.undo(stopped.planRef);
  const fresh = await t.plan(held.planRef);
  assert.ok(fresh.affectedPaths.includes("Tardive.md"));
  assert.equal((await t.apply(fresh)).state, "done");
  assert.deepEqual(t.vault.bytes(), sorted({ ...notes, "Tardive.md": "[[Un]]\n" }));
  await t.end();
};
sections["neighbours-redo"] = async () => {
  const t = await neighbours("neighbours-redo"), { notes, one, stops } = t;
  // Undoing an undo moves the note too.
  t.reset(notes, ["A", "B"]);
  const back = await t.undo((await one()).planRef);
  t.vault.set("Récente.md", "[[Un]]\n");
  const redo = await t.plan(back.planRef);
  assert.ok(redo.affectedPaths.includes("Récente.md"), JSON.stringify(redo));
  t.vault.set("Tardive.md", "[[Un]]\n");
  await stops(redo, "Tardive.md", redo.steps.map((_, index) => index ? "pending" : "refused"), /Nothing was changed/u);
  assert.ok(t.vault.notes.has("A/Un.md"));

  // A created note goes to the trash: Obsidian rewrites none of the notes that link to it.
  t.reset({ "Hub.md": "[[Neuve]]\n" });
  const made = await t.plan((await t.server.write("obsidian_note_create", { path: "Neuve.md", content: "neuve\n" })).planRef);
  t.vault.set("Tardive.md", "[[Neuve]]\n");
  assert.deepEqual([made.affectedPaths, (await t.apply(made)).state], [["Neuve.md"], "done"]);
  assert.deepEqual(t.vault.bytes(), { "Hub.md": "[[Neuve]]\n", "Tardive.md": "[[Neuve]]\n" });
  await t.end();
};

// A link that leads nowhere until the moved note takes its name: the move leaves it, the way back makes Obsidian write it again.
sections.waiting = async () => {
  const t = await setup("waiting");
  // The limit of an older Bridge: fewer notes, the same words. `crowded` has the one of today.
  t.vault.maxNeighbors = undefined;
  const citing = (link) => `---\n# gardé\nprojet:   "${link}" # aussi\nnuméro: 007\n---\n${link}\r\nfin`;
  const move = (to) => t.server.write("obsidian_note_move", { sourcePath: "a.md", destinationPath: to });
  const start = (link, more = {}) => { t.reset({ "a.md": "a\n", "C.md": citing(link), "D/x.md": "x\n", ...more }); return t.vault.bytes(); };
  for (const [to, link] of [["N.md", "[[N]]"], ["N.md", "[[n#Titre|t]]"], ["D/N.md", "[[N]]"], ["D/N.md", "[[D/N]]"], ["D/N.md", "[[./D/N#^bloc]]"]]) {
    const before = start(link), moved = await move(to), after = t.vault.bytes();
    assert.deepEqual([moved.affectedPaths, t.vault.notes.get("C.md")], [["a.md"], citing(link)], `${link}: the move does not touch it`);
    const plan = await t.plan(moved.planRef);
    assert.ok(plan.affectedPaths.includes("C.md"), JSON.stringify(plan.affectedPaths));
    const back = await t.apply(plan);
    assert.deepEqual([back.state, back.exactNotes, back.linksRepairedOnly], ["done", 2, []], JSON.stringify(back));
    assert.deepEqual(t.vault.bytes(), before, `${link}: to the byte`);
    const again = await t.undo(back.planRef);
    assert.deepEqual(t.vault.bytes(), after, `${link}: the undo undone`);
    await t.undo(again.planRef);
    assert.deepEqual(t.vault.bytes(), before, `${link}: and once more`);
  }
  // Someone wrote in it since: their text stays, and the answer says so.
  start("[[N]]");
  const typed = await move("N.md");
  t.vault.set("C.md", `${citing("[[N]]")} écrite`);
  assert.deepEqual((await t.undo(typed.planRef)).linksRepairedOnly, ["C.md"]);
  assert.match(t.vault.notes.get("C.md"), /\[\[a\]\]\r\nfin écrite$/u);

  // Two notes take the name one note waits for: Obsidian writes its link in full. The link led nowhere before: its exact text comes back.
  for (const [link, full] of [["[[NB]]", "[[D/NB]]"], ["[[nb#Titre|t]]", "[[D/NB#Titre|t]]"]]) {
    const before = start(link, { "b.md": "b\n", "E/x.md": "x\n" });
    const both = await t.server.write("obsidian_note_move", { moves: [{ sourcePath: "a.md", destinationPath: "D/NB.md" }, { sourcePath: "b.md", destinationPath: "E/NB.md" }] });
    // What the real Obsidian writes during the second move.
    t.vault.set("C.md", citing(full));
    const after = t.vault.bytes();
    let ref = both.planRef;
    for (const wanted of [before, after, before]) {
      const view = await t.undo(ref);
      assert.deepEqual([view.state, view.linksRepairedOnly, t.vault.bytes()], ["done", [], wanted], `${link}: ${JSON.stringify(view)}`);
      ref = view.planRef;
    }
  }

  // A full path Obsidian would not have written there was chosen by someone: it follows the note they chose, and the answer names the note that holds it.
  for (const [moves, written, chosen, back] of [
    [[["a.md", "D/NB.md"], ["b.md", "E/NB.md"]], "[[D/NB]]", "[[E/NB]]", "[[b]]"],
    [[["a.md", "D/NB.md"]], "[[NB]]", "[[D/NB]]", "[[a]]"],
  ]) {
    start("[[NB]]", { "b.md": "b\n", "E/x.md": "x\n" });
    const steps = moves.map(([sourcePath, destinationPath]) => ({ sourcePath, destinationPath }));
    const made = await t.server.write("obsidian_note_move", steps.length > 1 ? { moves: steps } : steps[0]);
    t.vault.set("C.md", citing(written));
    t.vault.set("C.md", citing(chosen));
    const view = await t.undo(made.planRef);
    assert.deepEqual([view.state, view.linksRepairedOnly, t.vault.notes.get("C.md").match(/\[\[[^\]]*\]\]/gu)], ["done", ["C.md"], [back, back]], `${chosen}: ${JSON.stringify(view)}`);
  }

  // A header that is never closed is ordinary text: nothing refuses the undo, and it never stops halfway. With a date plugin the note is not written, and named.
  for (const dates of [undefined, { modified: "modifié", created: "créé" }]) for (const [link, moves] of [["[[a]]", [["a.md", "D/NB.md"]]], ["[[NB]]", [["a.md", "D/NB.md"]]], ["[[NB]]", [["a.md", "D/NB.md"], ["b.md", "E/NB.md"]]]]) {
    start(link, { "b.md": "b\n", "E/x.md": "x\n", "C.md": `---\nprojet:   "${link}" # ici\njamais fermé\n${link}\n` });
    const before = t.vault.notes.get("C.md"), steps = moves.map(([sourcePath, destinationPath]) => ({ sourcePath, destinationPath }));
    const made = await t.server.write("obsidian_note_move", steps.length > 1 ? { moves: steps } : steps[0]);
    t.vault.dates = dates;
    const view = await t.undo(made.planRef), exact = t.vault.notes.get("C.md") === before, label = `${link}, ${moves.length}, ${dates ? "dates" : "no date plugin"}: ${JSON.stringify(view)}`;
    assert.equal(exact, !dates || link === "[[a]]", label);
    assert.deepEqual(view.linksRepairedOnly, exact ? [] : ["C.md"], label);
    t.vault.dates = undefined;
  }

  // None of these refuses the move: too many of them, one that cannot be read, no answer about them, a Bridge that cannot tell.
  const many = Object.fromEntries([...Array(17).keys()].map((i) => [`W${i}.md`, "[[N]]\n"]));
  start("[[N]]", many);
  await t.refused((await move("N.md")).planRef, "move_neighborhood_limit");
  // The plan of a move says so beforehand: when the undo will be refused, for the same reason, and only then.
  const waiting = (count, text = "[[N]]\n") => Object.fromEntries([...Array(count).keys()].map((i) => [`W${i}.md`, text]));
  for (const [by, notes, moves, told] of [
    ["16 wait", waiting(16), [["a.md", "N.md"]], []],
    ["17 wait", waiting(17), [["a.md", "N.md"]], ["a.md"]],
    ["1 cites, 16 wait", { ...waiting(16), "Cite.md": "[[a]]\n" }, [["a.md", "N.md"]], ["a.md"]],
    ["16 do both", waiting(16, "[[a]] [[N]]\n"), [["a.md", "N.md"]], []],
    ["17 wait for another name", waiting(17, "[[M]]\n"), [["a.md", "N.md"]], []],
    ["a batch, 17 wait for one", waiting(17), [["b.md", "D/b.md"], ["a.md", "N.md"]], ["a.md"]],
    ["a batch, 16 wait for one", waiting(16), [["b.md", "D/b.md"], ["a.md", "N.md"]], []],
    ["a batch, two take the name 16 wait for", waiting(16), [["a.md", "D/N.md"], ["b.md", "E/N.md"]], []],
  ]) {
    t.reset({ "a.md": "a\n", "b.md": "b\n", ...notes }, ["D", "E"]);
    const lines = moves.map(([sourcePath, destinationPath]) => ({ sourcePath, destinationPath })), idempotencyKey = randomUUID();
    const input = { ...(lines.length > 1 ? { moves: lines } : lines[0]), idempotencyKey };
    const plan = await t.server.call("obsidian_note_move_plan", input);
    assert.deepEqual((plan.warnings ?? []).map(({ code, reasonCode, paths }) => [code, reasonCode, paths]), told.length ? [["undo_will_be_refused", "move_neighborhood_limit", told]] : [], `${by}: ${JSON.stringify(plan)}`);
    if (told.length) assert.deepEqual((await t.server.call("obsidian_note_move_plan", input)).warnings, plan.warnings, `${by}: said again`);
    const done = await t.server.call("obsidian_note_move_apply", { planRef: plan.planRef, idempotencyKey });
    assert.ok(done.outcome === "committed" || done.state === "done", `${by}: ${JSON.stringify(done)}`);
    if (told.length) await t.refused(plan.planRef, "move_neighborhood_limit");
    else assert.equal((await t.undo(plan.planRef)).state, "done", by);
  }

  const route = t.vault.route;
  for (const cut of ["/notes/read", "/native-note-move/waiting"]) {
    start("[[N]]");
    t.vault.route = function (method, url, body) { return url.pathname.endsWith(cut) && (cut !== "/notes/read" || body.path === "C.md") ? "drop" : route.call(this, method, url, body); };
    const moved = await move("N.md");
    t.vault.route = route;
    assert.equal(moved.outcome, "committed", cut);
    assert.ok((await t.plan(moved.planRef)).affectedPaths.includes("C.md"), cut);
  }
  start("[[N]]");
  t.vault.oldBridge = true;
  const old = await move("N.md");
  assert.ok((await t.plan(old.planRef)).affectedPaths.includes("C.md"));
  await t.undo(old.planRef);
  assert.ok(t.vault.notes.has("a.md"));
  await t.end();
};

// --- A note that many others cite: moved and taken back to the byte, with answers that stay short ------------------------
sections.crowded = async () => {
  const t = await setup("crowded");
  const crowd = (count, link = "[[Hub]]") => Object.fromEntries([...Array(count).keys()].map((i) => [`N${String(i).padStart(3, "0")}.md`,
    i % 9 ? `${i} ${link} et ${link}\r\nfin` : `---\n# gardé\nlié:   "${link}" # aussi\nnuméro: 007\n---\n${i}\n`]));
  const size = (answer) => Buffer.byteLength(JSON.stringify(answer));
  const plan = (to) => { const idempotencyKey = randomUUID(); return t.server.call("obsidian_note_move_plan", { sourcePath: "Hub.md", destinationPath: to, idempotencyKey }).then((view) => Object.assign(view, { idempotencyKey })); };
  for (const [count, to] of [[16, "D/Hub.md"], [17, "Autre.md"], [200, "D/Nouveau.md"]]) {
    t.reset({ "Hub.md": "hub\n", ...crowd(count) }, ["D"]);
    const before = t.vault.bytes(), planned = await plan(to);
    assert.equal(planned.isError, false, JSON.stringify(planned));
    assert.deepEqual([planned.affectedPaths.length, planned.affectedPathsTotal], count > 16 ? [10, count + 1] : [count + 1, undefined], `${count}`);
    assert.equal(planned.warnings, undefined);
    const moved = await t.server.call("obsidian_note_move_apply", { planRef: planned.planRef, idempotencyKey: planned.idempotencyKey });
    assert.equal(moved.outcome, "committed", JSON.stringify(moved));
    const after = t.vault.bytes(), status = await t.server.call("obsidian_note_move_status", { planRef: planned.planRef });
    assert.equal(status.graph_postflight, "verified");
    for (const answer of [planned, moved, status]) assert.ok(size(answer) < 2500, `${count}: ${size(answer)}`);
    const preview = await t.plan(planned.planRef), back = await t.apply(preview);
    assert.deepEqual([back.state, back.exactNotes, back.linksRepairedOnly, back.nextAction], ["done", count + 1, [], "none"], JSON.stringify(back).slice(0, 600));
    assert.deepEqual(t.vault.bytes(), before, `${count}: to the byte`);
    if (count === 200) {
      assert.deepEqual([preview.affectedPaths.length, preview.affectedPathsTotal, preview.steps.map((step) => [step.index, step.action]), preview.stepsTotal, preview.stepsDone], [10, 202, [[0, "move"]], 202, 0]);
      assert.deepEqual([back.steps.map((step) => step.state), back.stepsTotal, back.stepsDone], [["done"], 202, 202]);
      const seen = await t.server.call("obsidian_undo_status", { planRef: preview.planRef });
      for (const answer of [preview, back, seen]) assert.ok(size(answer) < 2500, String(size(answer)));
    } else assert.equal(back.steps.length, count + 2);
    if (count !== 17) continue;
    await t.undo(back.planRef);
    assert.deepEqual(t.vault.bytes(), after, `${count}: the undo undone`);
  }

  // A text that someone wrote since stays, and is told although sixty others are not listed.
  t.reset({ "Hub.md": "hub\n", ...crowd(60) }, ["D"]);
  const moved = await t.server.write("obsidian_note_move", { sourcePath: "Hub.md", destinationPath: "D/Nouveau.md" });
  t.vault.set("N020.md", `${t.vault.notes.get("N020.md")} écrite`);
  const kept = await t.undo(moved.planRef);
  assert.deepEqual([kept.linksRepairedOnly, kept.exactNotes], [["N020.md"], 60]);
  assert.match(t.vault.notes.get("N020.md"), /\[\[Hub\]\] et \[\[Hub\]\]\r\nfin écrite$/u);

  // One more than the limit: refused before anything, in a sentence that gives the number.
  const refused = async (notes, limit) => {
    t.reset({ "Hub.md": "hub\n", ...notes }, ["D"]);
    const before = t.vault.bytes(), view = await plan("D/Hub.md");
    assert.deepEqual([view.isError, view.error?.details?.reasonCode], [true, "move_neighborhood_limit"], JSON.stringify(view));
    assert.match(view.error.details.hint, limit);
    assert.deepEqual([t.vault.bytes(), t.vault.effects], [before, []]);
  };
  await refused(crowd(201), /^More than 200 notes link to the source/u);
  // Links that wait for the new name count on the way back.
  t.reset({ "Hub.md": "hub\n", ...crowd(201, "[[Nouveau]]") }, ["D"]);
  const warned = await plan("D/Nouveau.md");
  assert.match(warned.warnings?.[0]?.message ?? "", /more than 200 notes will link/u);
  const sent = await t.server.call("obsidian_note_move_apply", { planRef: warned.planRef, idempotencyKey: warned.idempotencyKey });
  assert.equal(sent.outcome, "committed");
  await t.refused(sent.planRef, "move_neighborhood_limit");
  // An older Bridge keeps its own limit, and is never sent what it does not know.
  t.vault.maxNeighbors = undefined;
  await refused(crowd(17), /more than 16 when the Atomic Write Bridge is older/u);
  t.reset({ "Hub.md": "hub\n", ...crowd(16) }, ["D"]);
  const before = t.vault.bytes(), small = await t.server.write("obsidian_note_move", { sourcePath: "Hub.md", destinationPath: "D/Nouveau.md" });
  assert.equal(small.outcome, "committed");
  await t.undo(small.planRef);
  assert.deepEqual(t.vault.bytes(), before);
  await t.end();
};

// The lists that say what is not as the person expects are never cut.
sections["whole-lists"] = async () => {
  const t = await setup("whole-lists"), many = (count, name, text) => Object.fromEntries([...Array(count).keys()].map((i) => [`${name}${i}.md`, text]));
  t.reset({ "Hub.md": "hub\n", ...many(200, "N", "[[Hub]]\n") }, ["D"]);
  const moved = await t.server.write("obsidian_note_move", { sourcePath: "Hub.md", destinationPath: "D/Autre.md" }), changed = [...Array(60).keys()].map((i) => `N${i + 100}.md`);
  for (const note of changed) t.vault.set(note, `${t.vault.notes.get(note)}écrit\n`);
  const back = await t.undo(moved.planRef), seen = await t.server.call("obsidian_undo_status", { planRef: back.planRef });
  for (const view of [back, seen]) assert.deepEqual([[...view.linksRepairedOnly].sort(), view.linksRepairedOnlyTotal, view.exactNotes], [changed, undefined, 141]);
  // Notes that cite another note of the name taken: written again although they do not cite the moved one.
  for (const [cites, others] of [[10, 5], [15, 5], [20, 30]]) for (const group of [false, true]) {
    t.reset({ "A.md": "a\n", "B.md": "b\n", "E/Nom.md": "autre\n", ...many(cites + (group ? 40 : 0), "C", "[[A]]\n"), ...many(others, "Z", "[[Nom]]\n") }, ["D", "E"]);
    const before = t.vault.bytes(), idempotencyKey = randomUUID(), one = { sourcePath: "A.md", destinationPath: "D/Nom.md" };
    const input = { ...(group ? { moves: [one, { sourcePath: "B.md", destinationPath: "D/B2.md" }] } : one), idempotencyKey };
    const plan = await t.server.call("obsidian_note_move_plan", input);
    assert.equal(plan.isError, false, JSON.stringify(plan));
    assert.deepEqual((await t.server.call("obsidian_note_move_plan", input)).sameNamePaths, plan.sameNamePaths, "the same plan again");
    const named = () => [...plan.affectedPaths, ...plan.sameNamePaths ?? []], expected = Object.keys(many(others, "Z")).sort();
    assert.deepEqual([...plan.sameNamePaths ?? []].sort(), plan.affectedPathsTotal ? expected : [], `${cites} ${others} ${group}`);
    await t.server.call("obsidian_note_move_apply", { planRef: plan.planRef, idempotencyKey });
    assert.deepEqual([...t.vault.notes].filter(([note, text]) => note.startsWith("Z") && text !== before[note] && !named().includes(note)), []);
    const preview = await t.plan(plan.planRef);
    if (preview.affectedPathsTotal) assert.deepEqual([...preview.sameNamePaths].sort(), expected);
    assert.equal((await t.apply(preview)).state, "done");
    assert.deepEqual(t.vault.bytes(), before);
  }
  await t.end();
};

// An undo cut halfway, then a new conversation that only knows the move: told that it is not finished, and how to finish it.
sections["undo-unfinished"] = async () => {
  const t = await setup("undo-unfinished");
  t.reset({ "Hub.md": "hub\n", ...Object.fromEntries([...Array(30).keys()].map((i) => [`N${i}.md`, `---\n# gardé\nlié:   "[[Hub]]" # aussi\n---\n${i}\n`])) }, ["D"]);
  const before = t.vault.bytes(), moved = await t.server.write("obsidian_note_move", { sourcePath: "Hub.md", destinationPath: "D/Autre.md" }), preview = await t.plan(moved.planRef);
  let writes = 0;
  t.vault.before = (route) => { if (route === "/notes/cas" && ++writes === 9) t.vault.allow.edit = false; };
  assert.equal((await t.apply(preview)).state, "stopped");
  t.vault.before = undefined; t.vault.allow.edit = true;
  const listed = (await t.server.call("obsidian_undo_status", {})).changes.find((change) => change.kind === "undo");
  assert.deepEqual([listed.changeRef, listed.unfinished], [preview.planRef, true]);
  const refused = await t.refused(moved.planRef, "undo_already_undone");
  assert.match(refused.message, /not finished.*obsidian_undo_apply.*planRef/u);
  assert.equal(refused.details.planRef, preview.planRef);
  assert.equal((await t.server.call("obsidian_undo_apply", { planRef: refused.details.planRef, idempotencyKey: "nouvelle conversation" })).state, "done");
  assert.deepEqual(t.vault.bytes(), before);
  assert.match((await t.refused(moved.planRef, "undo_already_undone")).message, /already undone/u);
  // A plan nobody has started still belongs to its key.
  t.reset({ "Hub.md": "hub\n" }, ["D"]);
  const other = await t.server.write("obsidian_note_move", { sourcePath: "Hub.md", destinationPath: "D/Autre.md" }), fresh = await t.plan(other.planRef);
  assert.equal((await t.server.call("obsidian_undo_apply", { planRef: fresh.planRef, idempotencyKey: "autre" })).error.details.reasonCode, "undo_key_mismatch");
  await t.end();
};

// A move cut halfway, taken back, then made again: each note says again what it said after the move, to the byte. One the cut left empty is not emptied again.
sections["move-halfway-redo"] = async () => {
  const t = await setup("move-halfway-redo"), texts = { "Hub.md": "hub [[Hub]]\n", "Attend.md": "[[Autre]]\n", ...Object.fromEntries([...Array(8).keys()].map((i) => [`N${i}.md`, i % 2 ? `${i} [[Hub]]\n` : `---\n# gardé\nlié:   "[[Hub]]"\n---\n${i} [[Hub|x]]\n`])) };
  for (const group of [false, true]) {
    t.reset({ ...texts, "B.md": "b\n" }, ["D"]);
    const before = t.vault.bytes(), idempotencyKey = randomUUID(), one = { sourcePath: "Hub.md", destinationPath: "D/Autre.md" };
    const plan = await t.server.call("obsidian_note_move_plan", { ...(group ? { moves: [one, { sourcePath: "B.md", destinationPath: "D/B2.md" }] } : one), idempotencyKey });
    t.vault.after = (route) => { if (!route.endsWith("/native-note-move/apply")) return undefined; t.vault.after = undefined; for (let i = 3; i < 8; i++) t.vault.notes.set(`N${i}.md`, i === 5 ? "" : texts[`N${i}.md`]); t.vault.restart(); return "drop"; };
    await t.server.call("obsidian_note_move_apply", { planRef: plan.planRef, idempotencyKey });
    if (group) assert.equal((await t.server.call("obsidian_note_move_apply", { planRef: plan.planRef, idempotencyKey })).state, "done");
    const after = t.vault.bytes(), back = await t.undo(plan.planRef);
    assert.deepEqual([t.vault.bytes(), back.linksRepairedOnly], [before, []], `group ${group}`);
    const again = await t.undo(back.planRef);
    assert.deepEqual([again.state, again.linksRepairedOnly, again.changedSince, again.emptyNotesFilled], ["done", [], undefined, group ? undefined : ["N5.md"]], `group ${group}: ${JSON.stringify(again).slice(0, 500)}`);
    assert.deepEqual(t.vault.bytes(), group ? after : { ...after, "N5.md": "5 [[Autre]]\n" });
    await t.undo(again.planRef);
    assert.deepEqual(t.vault.bytes(), before, `group ${group}: taken back once more`);
  }
  // Emptied by the person after a move that went to its end: theirs.
  t.reset(texts, ["D"]);
  const moved = await t.server.write("obsidian_note_move", { sourcePath: "Hub.md", destinationPath: "D/Autre.md" });
  t.vault.set("N5.md", "");
  const view = await t.undo(moved.planRef);
  assert.deepEqual([view.notesLeftEmpty, view.linksRepairedOnly, t.vault.notes.get("N5.md")], [["N5.md"], [], ""]);
  await t.end();
};

// An index of thousands of links among the few notes that cite the moved one, or moved itself.
sections["large-index"] = async () => {
  const t = await setup("large-index"), index = (links) => `# Index\r\n[[Hub]]\n${"- [[c]] fin\n".repeat(links - 1)}`;
  const vault = (links) => ({ "Hub.md": "hub\n", "c.md": "c\n", "Index.md": index(links), ...Object.fromEntries([...Array(4).keys()].map((i) => [`N${i}.md`, `${i} [[Hub]] et [[Index]]\n`])) });
  const plan = (sourcePath) => t.server.call("obsidian_note_move_plan", { sourcePath, destinationPath: "D/Nouveau.md", idempotencyKey: randomUUID() });
  for (const links of [200, 201, 2000]) for (const sourcePath of ["Hub.md", "Index.md"]) {
    t.reset(vault(links), ["D"]);
    const before = t.vault.bytes(), moved = await t.server.write("obsidian_note_move", { sourcePath, destinationPath: "D/Nouveau.md" });
    assert.equal(moved.outcome, "committed", `${links} ${sourcePath}: ${JSON.stringify(moved)}`);
    assert.ok(Buffer.byteLength(JSON.stringify(moved)) < 2500);
    await t.undo(moved.planRef);
    assert.deepEqual(t.vault.bytes(), before, `${links} ${sourcePath}: to the byte`);
  }
  // One more: refused before anything, and the note to look at is named. An older Bridge keeps its own limit, and names none.
  for (const [links, maxNeighbors, named] of [[2001, 200, "Index.md"], [201, undefined, undefined]]) for (const sourcePath of ["Hub.md", "Index.md"]) {
    t.vault.maxNeighbors = maxNeighbors;
    t.reset(vault(links), ["D"]);
    const before = t.vault.bytes(), view = await plan(sourcePath);
    assert.deepEqual([view.error?.details?.reasonCode, view.error?.details?.blockingPath], ["move_reference_limit", named], JSON.stringify(view));
    assert.match(view.error.details.hint, /more than 2000 links.*refuses more than 200: update it.*still move the note in Obsidian/u);
    assert.deepEqual([t.vault.bytes(), t.vault.effects], [before, []]);
  }
  await t.end();
};

// Obsidian closed while it was repairing the links of a move: some notes follow, others not, and nobody answers for it any more.
sections["move-halfway"] = async () => {
  const t = await setup("move-halfway");
  const notes = { "Hub.md": "hub [[Hub]]\n", ...Object.fromEntries([...Array(8).keys()].map((i) => [`N${i}.md`, `${i} [[Hub]] et [[Hub|lui]]\r\n`])) };
  for (const [label, touch, undone] of [["left as it was", () => {}, true], ["written since", () => t.vault.set("D/Autre.md", `${t.vault.notes.get("D/Autre.md")}une phrase\n`), "D/Autre.md"],
    ["another note came back at the old path", () => t.vault.set("Hub.md", "nouvelle\n"), false]]) {
    t.reset(notes, ["D"]);
    const before = t.vault.bytes();
    t.vault.after = () => { t.vault.after = undefined; for (const i of [3, 4, 5, 6, 7]) t.vault.notes.set(`N${i}.md`, notes[`N${i}.md`]); return "drop"; };
    const moved = await t.server.write("obsidian_note_move", { sourcePath: "Hub.md", destinationPath: "D/Autre.md" });
    t.vault.restart();
    assert.equal((await t.server.call("obsidian_note_move_status", { planRef: moved.planRef })).outcome, "outcome_unknown", label);
    touch();
    if (!undone) { await t.refused(moved.planRef, "undo_origin_uncertain"); continue; }
    assert.deepEqual([t.vault.notes.has("Hub.md"), t.vault.notes.get("N0.md"), t.vault.notes.get("N7.md")], [false, "0 [[Autre]] et [[Autre|lui]]\r\n", notes["N7.md"]]);
    const back = await t.undo(moved.planRef);
    // What someone wrote in the moved note stays, and the note is named. All the rest is as before, repaired or not.
    const wrote = undone !== true;
    assert.deepEqual([back.exactNotes, back.linksRepairedOnly], wrote ? [8, ["Hub.md"]] : [9, []], label);
    assert.deepEqual(t.vault.bytes(), wrote ? { ...before, "Hub.md": `${before["Hub.md"]}une phrase\n` } : before, label);
  }
  await t.end();
};

// --- 6. Undo, redo, undo again: the same bytes each time ---------------------------------------------------------------
sections.redo = async () => {
  const t = await setup("redo");
  const notes = { "A/Idée.md": "---\nstatut: actif\n---\nancien [[Idée]]\n", "A/Voisine.md": "[[Idée|alias]] et [[A/Idée]]\r\n", "B/Loin.md": "[[Idée#^x]]" };
  const writes = {
    edit: ["obsidian_text_patch", { path: "A/Idée.md", ...patch("ancien", "nouveau") }],
    create: ["obsidian_note_create", { path: "A/Neuve.md", content: "neuve\n" }],
    delete: ["obsidian_note_delete", { path: "A/Idée.md", acknowledgeBacklinks: true }],
    move: ["obsidian_note_move", { sourcePath: "A/Idée.md", destinationPath: "Archives/Neuve.md" }],
    // The moved note itself needs its text back too, under the name it has after the move.
    "move, long links": ["obsidian_note_move", { sourcePath: "A/Idée.md", destinationPath: "Archives/Neuve.md" }],
  };
  for (const [kind, [family, args]] of Object.entries(writes)) {
    t.reset(notes, ["Archives"]);
    if (kind === "move, long links") t.vault.linkFormat = "absolute";
    const before = t.vault.bytes(), receipt = await t.server.write(family, args), after = t.vault.bytes();
    assert.notDeepEqual(after, before);
    let reference = receipt.planRef;
    for (const [turn, expected] of [before, after, before, after, before].entries()) {
      const previous = reference;
      reference = (await t.undo(reference)).planRef;
      assert.deepEqual(t.vault.bytes(), expected, `${kind}, turn ${turn}`);
      // The refusal names what to undo to get the change back.
      if (turn === 0) assert.equal((await t.refused(previous, "undo_already_undone")).details.redoRef, reference);
    }
  }
  await t.end();
};

// --- 7 again. Obsidian closed during the rename of an undo, of a redo or of a batch: everything follows, and what was empty is said ---
/** The next rename stops halfway: some notes keep their old link, others are left empty. */
const cutRename = (vault, old, blank, after = () => {}) => {
  let prior;
  vault.before = (route) => { if (route === "/native-note-move/apply") prior = new Map(vault.notes); };
  vault.after = (route) => {
    if (route !== "/native-note-move/apply") return;
    vault.before = vault.after = undefined;
    for (const note of old) vault.notes.set(note, prior.get(note));
    for (const note of blank) vault.notes.set(note, "");
    vault.restart(); after();
    return "drop";
  };
};
const MOVED = { sourcePath: "Hub.md", destinationPath: "D/Autre.md" };
const citing = (count) => Object.fromEntries([...Array(count).keys()].map((i) => [`N${i}.md`, `${i} [[Hub]]\r\n`]));
sections["cut-rename"] = async () => {
  const t = await setup("cut-rename"), finish = async (plan) => { await t.apply(plan); return t.apply(plan); };
  for (const count of [8, 40]) for (const [old, blank] of [[["N3.md", "N4.md"], []], [[], ["N5.md"]], [["N3.md", "N4.md"], ["N5.md"]]]) {
    const label = `${count} ${old} ${blank}`;
    t.reset({ "Hub.md": "hub\n", ...citing(count) }, ["D"]);
    const before = t.vault.bytes(), { planRef } = await t.server.write("obsidian_note_move", MOVED), moved = t.vault.bytes();
    const undo = await t.plan(planRef);
    cutRename(t.vault, old, blank);
    const undone = await finish(undo);
    assert.deepEqual([undone.state, t.vault.bytes(), undone.linksRepairedOnly, undone.linksNotRepaired, undone.emptyNotesFilled], ["done", before, [], undefined, blank.length ? blank : undefined], label);
    if (blank.length) assert.match(undone.guidance, /were empty, and their text was put back/u);
    const redo = await t.plan(undo.planRef);
    cutRename(t.vault, old, blank);
    const redone = await finish(redo);
    assert.deepEqual([redone.state, t.vault.bytes(), redone.linksRepairedOnly], ["done", moved, []], `redo, ${label}`);
    await t.undo(redo.planRef);
    assert.deepEqual(t.vault.bytes(), before, `undone again, ${label}`);
  }
  // With a date plugin, a header that is never closed is not written again. After a stop, nothing says that the link was repaired: the note is one to check, or one left empty.
  for (const [old, blank, named, other] of [[["C.md"], [], "linksNotRepaired", "notesLeftEmpty"], [[], ["C.md"], "notesLeftEmpty", "linksNotRepaired"]]) {
    t.reset({ "Hub.md": "hub\n", "C.md": '---\nprojet: "[[Hub]]" # ici\njamais fermé\n[[Hub]]\n' }, ["D"]);
    const plan = await t.plan((await t.server.write("obsidian_note_move", MOVED)).planRef);
    t.vault.dates = { modified: "modifié", created: "créé" };
    cutRename(t.vault, old, blank);
    const end = await finish(plan);
    assert.deepEqual([end.state, end[named], end[other], end.emptyNotesFilled, end.linksRepairedOnly], ["done", ["C.md"], undefined, undefined, []], JSON.stringify(end));
  }
  // Someone wrote, before the same call, in the note that moved and in one left with its old link: both texts stay, both notes are named.
  t.reset({ "Hub.md": "hub\n", ...citing(8) }, ["D"]);
  const before = t.vault.bytes(), undo = await t.plan((await t.server.write("obsidian_note_move", MOVED)).planRef);
  cutRename(t.vault, ["N3.md"], [], () => { for (const note of ["Hub.md", "N3.md"]) t.vault.notes.set(note, `${t.vault.notes.get(note)}phrase\n`); });
  const view = await finish(undo);
  assert.deepEqual([view.state, view.linksRepairedOnly.sort()], ["done", ["Hub.md", "N3.md"]], JSON.stringify(view));
  assert.deepEqual(t.vault.bytes(), { ...before, "Hub.md": "hub\nphrase\n", "N3.md": "3 [[Hub]]\r\nphrase\n" });
  // The move itself was cut, then someone wrote in the note: it can still be taken back.
  t.reset({ "Hub.md": "hub\n", ...citing(8) }, ["D"]);
  cutRename(t.vault, ["N3.md"], [], () => t.vault.notes.set("D/Autre.md", "hub\nphrase\n"));
  const cut = await t.server.write("obsidian_note_move", MOVED);
  assert.equal(cut.outcome, "outcome_unknown");
  assert.equal((await t.undo(cut.planRef)).state, "done");
  assert.deepEqual(t.vault.bytes(), { ...before, "Hub.md": "hub\nphrase\n" });
  // A batch goes on by the same call.
  t.reset({ "Hub.md": "hub\n", "B.md": "b [[Hub]]\n", ...citing(8) }, ["D"]);
  const key = randomUUID(), moves = [MOVED, { sourcePath: "B.md", destinationPath: "D/B2.md" }], start = t.vault.bytes();
  const plan = await t.server.call("obsidian_note_move_plan", { moves, idempotencyKey: key }), go = () => t.server.call("obsidian_note_move_apply", { planRef: plan.planRef, idempotencyKey: key });
  cutRename(t.vault, ["N3.md"], ["N5.md"]);
  await go();
  const done = await go();
  assert.deepEqual([done.state, done.emptyNotesFilled, [...t.vault.notes.keys()].filter((note) => t.vault.links(note).some((link) => !link.to))], ["done", ["N5.md"], []], JSON.stringify(done));
  await t.undo(plan.planRef);
  assert.deepEqual(t.vault.bytes(), start);
  await t.end();
};
// A name shared with another note. Whatever a stop leaves: an undo and a redo give the exact text back, and a batch never guesses a link.
sections["shared-name"] = async () => {
  const t = await setup("shared-name"), model = "## Notes\n\n- à faire\n", to = { sourcePath: "Hub.md", destinationPath: "D/Nom.md" };
  const other = { "Hub.md": `hub\n${model}`, "B.md": `b\n${model}`, "E/Nom.md": `autre\n${model}` }, both = { ...other, "N1.md": "1 [[Nom]] et [[Hub]]\n", "N2.md": "2 [[Nom]]\n", "N3.md": '---\n# gardé\nlié:   "[[Hub]]"\n---\n3 [[Hub]]\n' };
  const finish = async (plan) => { let view, turns = 4; do view = await t.apply(plan); while (view.state !== "done" && --turns); return view; };
  const exact = async (ref, wanted, left, label) => { const plan = await t.plan(ref); if (left) cutRename(t.vault, left, []); const view = await finish(plan); assert.deepEqual([view.state, t.vault.bytes()], ["done", wanted], `${label}: ${JSON.stringify(view)}`); return plan.planRef; };
  for (const left of [undefined, [], ["N1.md"], ["N1.md", "N2.md", "N3.md"]]) {
    t.reset(both, ["D", "E"]);
    const before = t.vault.bytes(), { planRef } = await t.server.write("obsidian_note_move", to), moved = t.vault.bytes();
    const undone = await exact(planRef, before, left, `undo ${left}`), redone = await exact(undone, moved, left, `redo ${left}`);
    await exact(redone, before, undefined, `undo again ${left}`);
  }
  for (const group of [false, true]) {
    t.reset(both, ["D", "E"]);
    const before = t.vault.bytes(), key = randomUUID(), plan = await t.server.call("obsidian_note_move_plan", { ...(group ? { moves: [to, { sourcePath: "B.md", destinationPath: "D/B2.md" }] } : to), idempotencyKey: key });
    cutRename(t.vault, ["N1.md", "N2.md", "N3.md"], []);
    const go = () => t.server.call("obsidian_note_move_apply", { planRef: plan.planRef, idempotencyKey: key });
    await go();
    if (group) {
      const view = await go();
      assert.deepEqual([view.state, view.linksNotRepaired], ["done", ["N1.md", "N2.md"]], JSON.stringify(view));
      assert.match(view.guidance, /gives every note its exact text back/u);
      assert.deepEqual([t.vault.notes.get("N1.md"), t.vault.notes.get("N2.md")], ["1 [[Nom]] et [[D/Nom]]\n", "2 [[Nom]]\n"]);
    }
    await exact(plan.planRef, before, undefined, `cut, then undone ${group}`);
  }
  // Left with a wrong link by the stop, then written in: the text stays, and its link is to check, never called repaired.
  t.reset(both, ["D", "E"]);
  const key = randomUUID(), { planRef: batch } = await t.server.call("obsidian_note_move_plan", { moves: [to, { sourcePath: "B.md", destinationPath: "D/B2.md" }], idempotencyKey: key });
  cutRename(t.vault, ["N1.md", "N2.md"], [], () => { t.vault.closed = true; });
  await t.server.call("obsidian_note_move_apply", { planRef: batch, idempotencyKey: key }); t.vault.closed = false;
  assert.equal((await t.server.call("obsidian_note_move_apply", { planRef: batch, idempotencyKey: key })).state, "done");
  t.vault.notes.set("N1.md", `${t.vault.notes.get("N1.md")}phrase\n`);
  const checked = await t.undo(batch);
  assert.deepEqual([checked.linksNotRepaired, checked.linksRepairedOnly, t.vault.notes.get("N1.md"), t.vault.notes.get("N2.md")], [["N1.md"], [], "1 [[Hub]] et [[Hub]]\nphrase\n", both["N2.md"]], JSON.stringify(checked));
  // The move stopped before it repaired N1, N3, N4 and N5, then someone wrote in them. The undo makes Obsidian write their links in full, for the other note of that name: they come
  // back as that person left them. A link typed since keeps leading where it led, and a link to that other note, chosen since, is never taken back.
  for (const group of [false, true]) {
    const twin = { "Hub.md": "hub\n", "B.md": "b\n", "Z/Loin/Hub.md": "autre\n", "N1.md": "1 [[Hub]] et [[Hub|lui]]\n", "N2.md": "2 [[Hub]]\n", "N3.md": '---\n# gardé\nlié:   "[[Hub]]"\n---\n3 [[Hub]]\n', "N4.md": "4 [[Hub]] et [[Hub|lui]]\n", "N5.md": "5 [[Hub]]\n" };
    t.reset(twin, ["D"]);
    const before = t.vault.bytes(), move = { ...(group ? { moves: [to, { sourcePath: "B.md", destinationPath: "D/B2.md" }] } : to), idempotencyKey: randomUUID() }, { planRef } = await t.server.call("obsidian_note_move_plan", move);
    cutRename(t.vault, ["N1.md", "N3.md", "N4.md", "N5.md"], [], () => { t.vault.closed = true; });
    await t.server.call("obsidian_note_move_apply", { planRef, idempotencyKey: move.idempotencyKey }); t.vault.closed = false;
    for (const [note, text] of [["N1.md", "phrase\n"], ["N3.md", "phrase [[Hub]]\n"]]) t.vault.set(note, `${t.vault.notes.get(note)}${text}`);
    t.vault.set("N4.md", "4 [[Z/Loin/Hub]] et [[Hub|lui]]\n"); t.vault.set("N5.md", "5 [[Z/Loin/Hub]]\n");
    const view = await finish(await t.plan(planRef));
    assert.deepEqual([view.state, view.linksRepairedOnly, view.linksNotRepaired, t.vault.bytes()], ["done", ["N1.md", "N3.md"], ["N4.md", "N5.md"], { ...before, "N1.md": `${before["N1.md"]}phrase\n`, "N3.md": `${before["N3.md"]}phrase [[Z/Loin/Hub]]\n`, "N4.md": "4 [[Z/Loin/Hub]] et [[Z/Loin/Hub|lui]]\n", "N5.md": "5 [[Z/Loin/Hub]]\n" }], `same name elsewhere ${group}: ${JSON.stringify(view)}`);
  }
  // Which links of two versions go together: the quick search finds what the plain one finds, on drawn texts, and a very long list does not hold the server.
  const { lineLinkPairs, stillSays } = await import("../dist/services/operations/linkForms.js");
  const plain = (kept, now) => {
    const lines = (text) => text.split(/\r?\n/u).map((line) => { const parts = line.split(/(\[\[)([^\]|]*)/u); return { rest: parts.filter((_, at) => at % 3 !== 2), targets: parts.filter((_, at) => at % 3 === 2) }; }), there = lines(now);
    let from = 0;
    return lines(kept).flatMap(({ rest, targets }) => {
      const begins = (line) => rest.every((part, at) => at === rest.length - 1 ? line.rest[at]?.startsWith(part) : line.rest[at] === part), next = (test) => there.findIndex((line, at) => at >= from && test(line));
      const same = targets.length ? next((line) => begins(line) && line.rest.join("\n") === rest.join("\n")) : -1, at = same < 0 && targets.length ? next(begins) : same;
      if (at < 0) return [];
      from = at + 1;
      const first = there.slice(0, at).flatMap((line) => line.targets).length;
      return targets.map((target, index) => ({ index: first + index, kept: target, now: there[at].targets[index] }));
    });
  };
  let seed = 7;
  const draw = (count) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 65536) % count; }, one = () => ["", "- ", "a", "b"][draw(4)] + ["", "[[A]]", "[[B|b]]", "[[A]] et [[C]]"][draw(4)] + ["", " a", " b"][draw(3)];
  let found = 0;
  for (let turn = 0; turn < 3000; turn++) {
    const before = Array.from({ length: 1 + draw(10) }, one), after = before.flatMap((line) => [[], [line, line], [`${line} [[D]]`], [`${line} suite`], [line.replace("[[A", "[[D/A")], [one(), line], [`x${line}`], [line]][draw(8)]);
    const [kept, now] = [before.join(draw(2) ? "\n" : "\r\n"), after.join(draw(2) ? "\n" : "\r\n")], pairs = lineLinkPairs(kept, now);
    found += pairs.length;
    assert.deepEqual(pairs, plain(kept, now), JSON.stringify([kept, now]));
  }
  assert.ok(found > 5_000, `${found} links compared`);
  const list = (word) => Array.from({ length: 20_000 }, (_, at) => `- [[Note]] ${word} ${at}`).join("\n"), since = performance.now();
  assert.deepEqual([lineLinkPairs(list("avant"), list("après")).length, lineLinkPairs(list("avant"), list("avant")).length], [0, 20_000]);
  assert.deepEqual([stillSays(list("avant"), list("après")), stillSays(list("avant"), `${list("avant")} et la suite`)], [false, true]);
  assert.ok(performance.now() - since < 10_000, "about 0.2 s, and more than a minute when each line looks at all the others");
  // Someone pointed one of two links to the other note of the same name after the move, and changed nothing else: their choice stays, and the note is named.
  for (const group of [false, true]) {
    const mine = { "C1.md": "voir [[Hub]] et [[Hub|lui]]\n", "C2.md": "voir [[Hub]] et [[Hub|lui]]\n" };
    t.reset({ "Hub.md": "hub\n", "B.md": "b\n", "Nom.md": "autre\n", ...mine }, ["D"]);
    const { planRef } = await t.server.write("obsidian_note_move", group ? { moves: [to, { sourcePath: "B.md", destinationPath: "D/B2.md" }] } : to);
    assert.equal(t.vault.notes.get("C1.md"), "voir [[D/Nom]] et [[D/Nom|lui]]\n");
    t.vault.set("C1.md", "voir [[Nom]] et [[D/Nom|lui]]\n");
    const view = await finish(await t.plan(planRef));
    assert.deepEqual([view.state, view.linksRepairedOnly, t.vault.notes.get("C1.md"), t.vault.notes.get("C2.md")], ["done", ["C1.md"], "voir [[Nom]] et [[Hub|lui]]\n", mine["C2.md"]], `chosen ${group}: ${JSON.stringify(view)}`);
  }
  // Another note made from the same model, where the moved one was going: never taken for it.
  t.reset({ ...other, "N.md": "[[Hub]]\n" }, ["D", "E", "F"]);
  const undo = await t.plan((await t.server.write("obsidian_note_move", to)).planRef);
  t.vault.before = (route) => { if (route === "/native-note-move/apply") { t.vault.before = undefined; t.vault.restart(); t.vault.closed = true; return "drop"; } };
  await t.apply(undo);
  t.vault.closed = false;
  t.vault.rename("D/Nom.md", "F/Rangée.md"); t.vault.set("Hub.md", `une autre\n${model}`);
  const bytes = t.vault.bytes(), view = await t.apply(undo);
  assert.deepEqual([view.steps[0].reasonCode, view.nextAction, t.vault.bytes()], ["undo_note_missing", "ask_person", bytes], JSON.stringify(view));
  assert.match(view.guidance, /may be another one/u);
  await t.end();
};
// The answer of a write is lost, and someone touches the note before the next call: what they did stays, it is said, and the undo goes on.
sections["touched-after-cut"] = async () => {
  const t = await setup("touched-after-cut"), touches = {
    "written in": (note) => t.vault.notes.set(note, `${t.vault.notes.get(note)}phrase\n`), rewritten: (note) => t.vault.notes.set(note, "tout autre chose\n"),
    renamed: (note) => { t.vault.notes.set("Ailleurs.md", t.vault.notes.get(note)); t.vault.notes.delete(note); }, deleted: (note) => t.vault.notes.delete(note) };
  /** The nth write of this route reaches Obsidian, its answer does not come back. `closes`: Obsidian was restarted too. */
  const lose = (route, nth, closes, act) => { let seen = 0; t.vault.after = (at) => { if (at !== route || ++seen !== nth) return undefined; t.vault.after = undefined; if (closes) t.vault.restart(); act(); return "drop"; }; };
  const finish = async (plan) => { const first = await t.apply(plan); return first.state === "done" ? first : t.apply(plan); };
  const header = (i) => `---\n# gardé\nlié:   "[[Hub]]"\n---\n${i}\n`;
  for (const closes of [false, true]) for (const [label, touch] of Object.entries(touches)) {
    // One note among those whose text comes back after a move.
    t.reset({ "Hub.md": "hub\n", ...Object.fromEntries([...Array(6).keys()].map((i) => [`N${i}.md`, header(i)])) }, ["D"]);
    const before = t.vault.bytes(), plan = await t.plan((await t.server.write("obsidian_note_move", MOVED)).planRef);
    lose("/notes/cas", 3, closes, () => touch("N2.md"));
    const left = () => Object.fromEntries(["N2.md", "Ailleurs.md"].map((note) => [note, t.vault.notes.get(note)]));
    const view = await finish(plan), now = left();
    assert.deepEqual([view.state, view.changedSince, view.linksRepairedOnly], ["done", ["N2.md"], []], `${label} ${closes}: ${JSON.stringify(view)}`);
    assert.match(view.guidance, /changed, renamed or deleted by someone/u);
    assert.deepEqual(now, label === "written in" ? { "N2.md": `${header(2)}phrase\n`, "Ailleurs.md": undefined } : label === "rewritten" ? { "N2.md": "tout autre chose\n", "Ailleurs.md": undefined }
      : label === "renamed" ? { "N2.md": undefined, "Ailleurs.md": header(2) } : { "N2.md": undefined, "Ailleurs.md": undefined });
    for (const note of Object.keys(before)) if (note !== "N2.md") assert.equal(t.vault.notes.get(note), before[note], `${label}: ${note}`);
    // The only step of the undo of an edit.
    t.reset({ "A.md": "ancien\n" });
    const edit = await t.plan((await t.server.write("obsidian_text_patch", { path: "A.md", ...patch("ancien", "nouveau") })).planRef);
    lose("/notes/cas", 1, closes, () => touch("A.md"));
    const one = await finish(edit);
    assert.deepEqual([one.state, one.changedSince, one.exactNotes], ["done", ["A.md"], 0], `${label} ${closes}: ${JSON.stringify(one)}`);
  }
  // The note that moves is not where the undo left it: a plain refusal, and the way on. Put back, it goes on.
  for (const closes of [false, true]) {
    t.reset({ "Hub.md": "hub\n", ...citing(4) }, ["D"]);
    const before = t.vault.bytes(), plan = await t.plan((await t.server.write("obsidian_note_move", MOVED)).planRef);
    cutRename(t.vault, ["N3.md"], ["N1.md"], () => touches.renamed("Hub.md"));
    await t.apply(plan);
    const view = await t.apply(plan);
    assert.deepEqual([view.steps[0].reasonCode, view.nextAction], ["undo_note_missing", "ask_person"], JSON.stringify(view));
    assert.match(view.guidance, /is not where this undo expects it/u);
    t.vault.notes.set(closes ? "Hub.md" : "D/Autre.md", t.vault.notes.get("Ailleurs.md")); t.vault.notes.delete("Ailleurs.md");
    assert.equal((await finish(plan)).state, "done");
    assert.deepEqual(t.vault.bytes(), before);
  }
  // Every step is done after a stop, then Obsidian closes, or the server dies, before the notes are read again: not finished, and said so everywhere.
  for (const dies of [false, true]) {
    t.reset({ "Hub.md": "hub\n", ...Object.fromEntries([0, 1, 2, 3].map((i) => [`N${i}.md`, header(i)])) }, ["D"]);
    const before = t.vault.bytes(), { planRef: origin } = await t.server.write("obsidian_note_move", MOVED), plan = await t.plan(origin), route = t.vault.route;
    lose("/notes/cas", 1, true, () => { t.vault.closed = true; });
    assert.equal((await t.apply(plan)).state, "uncertain"); t.vault.closed = false;
    let last = false, gone;
    t.vault.after = (at, { path: note }) => { last ||= at === "/notes/cas" && note === "N3.md"; };
    t.vault.route = function (method, url, body) {
      // The first note is only read again by that last check.
      if (!last || (body?.path ?? decodeURIComponent(url.pathname)).split("/").at(-1) !== "N0.md") return route.call(this, method, url, body);
      t.vault.route = route; t.vault.after = undefined;
      if (dies) gone = t.server.kill(); else t.vault.closed = true;
      return "drop";
    };
    const call = t.server.call("obsidian_undo_apply", { planRef: plan.planRef, idempotencyKey: plan.key }).catch(() => undefined), left = dies ? undefined : await call;
    if (dies) { while (!gone) await wait(20); await gone; await t.start(); }
    const seen = await t.server.call("obsidian_undo_status", { planRef: plan.planRef });
    for (const view of left ? [left, seen] : [seen]) {
      assert.deepEqual([view.state, view.nextAction, view.steps.every(({ state }) => state === "done")], ["in_progress", "apply", true], `${dies}: ${JSON.stringify(view)}`);
      assert.match(view.guidance, /not finished, and its lists are not checked\. Call obsidian_undo_apply again with the same arguments/u);
    }
    t.vault.closed = false;
    if (dies) { const file = new DatabaseSync(t.server.undoFile); file.exec("UPDATE runs SET lease_until = 0"); file.close(); }
    assert.equal((await t.refused(origin, "undo_already_undone", /not finished/u)).details.planRef, plan.planRef);
    assert.deepEqual([(await t.apply(plan)).state, (await t.server.call("obsidian_undo_status", { planRef: plan.planRef })).state, t.vault.bytes()], ["done", "done", before]);
  }
  // Written in after the stop, then a second stop just after our own write: the receipt says that it was written, and the note is named all the same.
  t.reset({ "Hub.md": "hub\n", ...citing(4) }, ["D"]);
  const twice = await t.plan((await t.server.write("obsidian_note_move", MOVED)).planRef), closed = () => { t.vault.closed = true; };
  cutRename(t.vault, ["N2.md"], [], () => { t.vault.notes.set("N2.md", "2 [[D/Autre]]\r\nphrase\n"); closed(); });
  await t.apply(twice); t.vault.closed = false;
  lose("/notes/cas", 1, true, closed);
  await t.apply(twice); t.vault.closed = false;
  const named = await finish(twice);
  assert.deepEqual([named.state, t.vault.notes.get("N2.md"), [...named.linksRepairedOnly, ...named.changedSince ?? []]], ["done", "2 [[Hub]]\r\nphrase\n", ["N2.md"]], JSON.stringify(named));
  // The note that moves was written again from top to bottom after the stop: the answer gives the way out, and its new text stays.
  t.reset({ "Hub.md": "hub\n", ...citing(4) }, ["D"]);
  const start = t.vault.bytes(), { planRef: origin } = await t.server.write("obsidian_note_move", MOVED), blocked = await t.plan(origin);
  cutRename(t.vault, ["N3.md"], [], () => { touches.rewritten("Hub.md"); t.vault.closed = true; });
  await t.apply(blocked); t.vault.closed = false;
  const stuck = await t.apply(blocked);
  assert.deepEqual([stuck.steps[0].reasonCode, stuck.nextAction], ["undo_note_missing", "ask_person"]);
  assert.match(stuck.guidance, /that one, rewritten, move it back to that path first \(obsidian_note_move_plan\)/u);
  await t.server.write("obsidian_note_move", { sourcePath: "Hub.md", destinationPath: "D/Autre.md" });
  assert.match((await t.apply(blocked)).guidance, /Call obsidian_undo_plan again with the same changeRef/u);
  assert.equal((await t.undo(origin)).state, "done");
  assert.deepEqual(t.vault.bytes(), { ...start, "Hub.md": "tout autre chose\n" });
  // The same for a move: it cannot be undone as it is, and the refusal says how. One that was empty had nothing to recognise: it goes back.
  for (const text of ["hub\n", ""]) {
    t.reset({ "Hub.md": text, ...citing(4) }, ["D"]);
    const before = t.vault.bytes();
    cutRename(t.vault, ["N3.md"], [], () => touches.rewritten("D/Autre.md"));
    const { planRef } = await t.server.write("obsidian_note_move", MOVED);
    if (text) {
      const refusal = await t.refused(planRef, "undo_origin_uncertain");
      assert.deepEqual([refusal.details.path, refusal.details.newPath], ["Hub.md", "D/Autre.md"]);
      assert.match(refusal.message, /If it is that note, move it back to path \(obsidian_note_move_plan\)/u);
      await t.server.write("obsidian_note_move", { sourcePath: "D/Autre.md", destinationPath: "Hub.md" });
    } else assert.deepEqual((await t.undo(planRef)).warnings.map(({ code }) => code), ["content_changed_since_move"]);
    assert.deepEqual(t.vault.bytes(), { ...before, "Hub.md": "tout autre chose\n" }, text);
  }
  // The first try of a batch had begun to repair links when the note was taken away, then put back: the undo knows the texts from before that try.
  for (const closes of [false, true]) {
    t.reset({ "Hub.md": "hub\n", "Base.md": "[[Hub]]\n", ...citing(6) }, ["D"]);
    const before = t.vault.bytes(), key = randomUUID(), { planRef } = await t.server.call("obsidian_note_move_plan", { moves: [MOVED, { sourcePath: "Base.md", destinationPath: "D/Base.md" }], idempotencyKey: key });
    const again = () => t.server.call("obsidian_note_move_apply", { planRef, idempotencyKey: key });
    cutRename(t.vault, ["N3.md"], [], () => touches.renamed("D/Autre.md"));
    await again();
    assert.equal((await again()).steps[0].reasonCode, "move_note_missing");
    if (closes) t.vault.restart();
    t.vault.notes.set("Hub.md", t.vault.notes.get("Ailleurs.md")); t.vault.notes.delete("Ailleurs.md");
    assert.equal((await again()).state, "done");
    const view = await t.undo(planRef);
    assert.equal(view.state, "done", JSON.stringify(view));
    assert.deepEqual(t.vault.bytes(), before);
  }
  // A note given back, then written in; then the same, renamed.
  for (const closes of [false, true]) for (const label of ["written in", "renamed"]) {
    t.reset({ "A.md": "texte\n" });
    const plan = await t.plan((await t.server.write("obsidian_note_delete", { path: "A.md", acknowledgeBacklinks: true })).planRef);
    lose("/note-create/apply", 1, closes, () => touches[label]("A.md"));
    await t.apply(plan);
    const view = await t.apply(plan);
    if (label === "written in") { assert.deepEqual([view.state, view.changedSince, t.vault.notes.get("A.md")], ["done", ["A.md"], "texte\nphrase\n"], `${closes}: ${JSON.stringify(view)}`); continue; }
    assert.equal(t.vault.notes.get("Ailleurs.md"), "texte\n");
    if (view.state !== "done") { assert.deepEqual([view.steps[0].reasonCode, view.nextAction], ["undo_note_missing", "ask_person"], JSON.stringify(view)); assert.equal((await t.apply(plan)).state, "done"); }
  }
  await t.end();
};
// An empty note gets its text back, and it is said before and after. One the AI emptied itself stays empty.
sections["empty-note"] = async () => {
  const t = await setup("empty-note");
  for (const ai of [false, true]) {
    t.reset({ "Hub.md": "hub\n", ...citing(8) }, ["D"]);
    const before = t.vault.bytes();
    cutRename(t.vault, ["N3.md"], []);
    const { planRef } = await t.server.write("obsidian_note_move", MOVED);
    if (ai) await t.server.write("obsidian_note_replace", { path: "N5.md", nextContent: "", expectedBeforeSha256: sha256(t.vault.notes.get("N5.md")) });
    else t.vault.notes.set("N5.md", "");
    const view = await t.undo(planRef);
    assert.deepEqual([view.warnings.find(({ code }) => code === "empty_notes_get_text_back")?.paths, view.emptyNotesFilled, view.linksRepairedOnly], ai ? [undefined, undefined, ["N5.md"]] : [["N5.md"], ["N5.md"], []], JSON.stringify(view));
    assert.deepEqual(t.vault.bytes(), ai ? { ...before, "N5.md": "" } : before);
  }
  await t.end();
};
// An undo cut while it gave a text back, then taken back itself: the note it left empty is named as empty, never as a repaired link.
sections["left-empty"] = async () => {
  const t = await setup("left-empty"), texts = { "Hub.md": "hub\n", "B.md": "b\n", ...Object.fromEntries([...Array(6).keys()].map((i) => [`N${i}.md`, `---\n# gardé\nlié:   "[[Hub]]"\n---\n${i}\n`])) };
  for (const [cut, ai] of [[true, false], [false, false], [false, true]]) {
    t.reset(texts, ["D"]);
    const before = t.vault.bytes();
    if (cut) cutRename(t.vault, ["N4.md"], []);
    const { planRef } = await t.server.write("obsidian_note_move", MOVED), undo = await t.plan(planRef);
    let seen = 0;
    t.vault.after = (route, body) => { if (route !== "/notes/cas" || ++seen !== 3) return undefined; t.vault.after = undefined; t.vault.notes.set(body.path, ""); t.vault.restart(); t.vault.closed = true; return "drop"; };
    await t.apply(undo); t.vault.closed = false;
    assert.equal(t.vault.notes.get("N2.md"), "");
    if (ai) { t.vault.notes.set("N2.md", "x\n"); await t.server.write("obsidian_note_replace", { path: "N2.md", nextContent: "", expectedBeforeSha256: sha256("x\n") }); }
    const back = await t.undo(undo.planRef);
    assert.deepEqual([back.state, t.vault.notes.get("N2.md"), back.notesLeftEmpty, back.linksRepairedOnly, back.emptyNotesFilled], ["done", "", ai ? undefined : ["N2.md"], ai ? ["N2.md"] : [], undefined], JSON.stringify(back));
    assert.equal(/notesLeftEmpty are empty now.*still keeps their earlier text/u.test(back.guidance ?? ""), !ai);
    // The way the answer gives, when the move itself had been cut: the text it had just before, as Obsidian had written its header.
    if (!cut) continue;
    const again = await t.undo(planRef);
    assert.deepEqual([again.warnings.find(({ code }) => code === "empty_notes_get_text_back")?.paths, again.emptyNotesFilled, t.vault.bytes()], [["N2.md"], ["N2.md"], { ...before, "N2.md": "---\nlié: \"[[Hub]]\"\n---\n2\n" }]);
  }
  // A batch that may not write in the note a stop left empty: named as empty too, and undoing the batch gives the text back.
  t.reset(texts, ["D"]);
  const before = t.vault.bytes(), idempotencyKey = randomUUID(), { planRef } = await t.server.call("obsidian_note_move_plan", { moves: [MOVED, { sourcePath: "B.md", destinationPath: "D/B2.md" }], idempotencyKey });
  cutRename(t.vault, [], ["N5.md"], () => { t.vault.closed = true; });
  await t.server.call("obsidian_note_move_apply", { planRef, idempotencyKey });
  t.vault.closed = false;
  t.vault.allow.edit = false;
  const done = await t.server.call("obsidian_note_move_apply", { planRef, idempotencyKey });
  t.vault.allow.edit = true;
  assert.deepEqual([done.state, done.notesLeftEmpty, done.linksNotRepaired, done.emptyNotesFilled], ["done", ["N5.md"], undefined, undefined], JSON.stringify(done));
  assert.deepEqual([(await t.undo(planRef)).emptyNotesFilled, t.vault.bytes()], [["N5.md"], before]);
  await t.end();
};
// An undo or a redo left halfway, taken back since, then called again: it says so, and moves nothing.
sections.overtaken = async () => {
  const t = await setup("overtaken"), half = async (plan) => {
    let moves = 0;
    t.vault.before = (route) => { if (route === "/native-note-move/apply" && ++moves === 2) t.vault.allow.move = false; };
    const view = await t.apply(plan);
    t.vault.before = undefined; t.vault.allow.move = true;
    assert.equal(view.state, "stopped", JSON.stringify(view));
  };
  const old = async (plan, redoRef) => { for (const key of [plan.key, "another conversation"]) {
    const bytes = t.vault.bytes(), effects = t.vault.effects.length, view = await t.server.call("obsidian_undo_apply", { planRef: plan.planRef, idempotencyKey: key });
    assert.deepEqual([view.error?.details?.reasonCode, view.error?.details?.redoRef, t.vault.effects.length, t.vault.bytes()], ["undo_already_undone", redoRef, effects, bytes], JSON.stringify(view));
  } };
  const start = async () => {
    t.reset({ "A.md": "a\n", "B.md": "b\n", "CA.md": "[[A]]\n", "CB.md": "[[B]]\n" }, ["D"]);
    const before = t.vault.bytes(), key = randomUUID(), moves = [{ sourcePath: "A.md", destinationPath: "D/A2.md" }, { sourcePath: "B.md", destinationPath: "D/B2.md" }];
    const { planRef } = await t.server.call("obsidian_note_move_plan", { moves, idempotencyKey: key });
    assert.equal((await t.server.call("obsidian_note_move_apply", { planRef, idempotencyKey: key })).state, "done");
    return { before, moved: t.vault.bytes(), undo: await t.plan(planRef) };
  };
  const first = await start();
  await half(first.undo);
  const redo = await t.undo(first.undo.planRef);
  assert.deepEqual(t.vault.bytes(), first.moved);
  await old(first.undo, redo.planRef);
  // The other way round: a redo left halfway, and undone.
  const second = await start();
  await t.apply(second.undo);
  const again = await t.plan(second.undo.planRef);
  await half(again);
  const back = await t.undo(again.planRef);
  assert.deepEqual(t.vault.bytes(), second.before);
  await old(again, back.planRef);
  await t.end();
};
// The AI empties a note, this is undone, and the first change ages out: bringing it back is really done, never a "done" that did nothing.
sections["aged-redo"] = async () => {
  const t = await setup("aged-redo");
  t.reset({ "A.md": "texte\n" });
  const first = await t.server.write("obsidian_note_replace", { path: "A.md", nextContent: "", expectedBeforeSha256: sha256("texte\n") }), undone = await t.undo(first.planRef);
  await t.server.close();
  const file = new DatabaseSync(t.server.undoFile), id = first.planRef.slice(first.planRef.lastIndexOf(":") + 1);
  for (const table of ["images", "changes"]) file.prepare(`DELETE FROM ${table} WHERE operation_id = ?`).run(id);
  file.close();
  await t.start();
  const redone = await t.undo(undone.planRef);
  assert.deepEqual([redone.steps.length, t.vault.bytes()], [1, { "A.md": "" }]);
  await t.end();
};

// --- 7. The server dies around each write of an undo: the same call finishes it, and nothing is written twice ------------
/** `before`: the request never reaches the vault. `after`: it does, its answer is lost. `late`: it reaches it once another server took over. */
const cuts = async (when, only) => {
  const t = await setup(`cuts-${when}`);
  const notes = { "A/Idée.md": "ancien [[Idée]]\n", "B/Loin.md": "[[Idée#^x]]\n" };
  const undone = {
    edit: [["obsidian_text_patch", { path: "A/Idée.md", ...patch("ancien", "nouveau") }], ["/notes/cas"]],
    create: [["obsidian_note_create", { path: "A/Neuve.md", content: "neuve\n" }], ["/note-delete/apply"]],
    delete: [["obsidian_note_delete", { path: "A/Idée.md", acknowledgeBacklinks: true }], ["/note-create/apply"]],
    move: [["obsidian_note_move", { sourcePath: "A/Idée.md", destinationPath: "Archives/Neuve.md" }], ["/native-note-move/apply", "/notes/cas", "/notes/cas"]],
  };
  for (const [kind, [[family, args], effects]] of Object.entries(undone)) if (only.includes(kind)) for (const [index, route] of effects.entries()) {
    t.reset(notes, ["Archives"]);
    t.vault.linkFormat = "absolute"; // So the moved note itself needs its text back too.
    const before = t.vault.bytes(), receipt = await t.server.write(family, args), label = `${kind}, step ${index}, cut ${when}`;
    const plan = await t.plan(receipt.planRef);
    t.vault.effects = [];
    let seen = 0, release;
    const held = new Promise((resolve) => { release = resolve; });
    const reached = new Promise((resolve) => {
      t.vault[when === "after" ? "after" : "before"] = async (actual) => {
        if (seen++ !== index) return;
        assert.equal(actual, route, label);
        await t.server.kill();
        resolve();
        if (when === "late") await held;
        return when === "late" ? undefined : "drop";
      };
    });
    t.apply(plan).catch(() => {});
    await reached;
    await t.start();
    // The dead server still holds the run for a while: nobody else executes it meanwhile. (Its lease is set, not timed: a slow machine can take longer to start.)
    const file = new DatabaseSync(t.server.undoFile);
    assert.equal(file.prepare("UPDATE runs SET lease_until = ? WHERE owner IS NOT NULL").run(Date.now() + 60_000).changes, 1, label);
    const waiting = await t.apply(plan);
    assert.deepEqual([waiting.state, waiting.nextAction], ["in_progress", "status"], label);
    // Its leases end (30 s, for the run and for the operation it had started).
    const journal = new DatabaseSync(t.server.journal);
    file.exec("UPDATE runs SET lease_until = 0"); file.close();
    journal.exec("UPDATE obsidian_note_replace_runtime_leases SET expires_at = '2020-01-01T00:00:00.000Z' WHERE heartbeat_at = (SELECT min(heartbeat_at) FROM obsidian_note_replace_runtime_leases)");
    journal.close();
    let view = await t.apply(plan);
    for (let turn = 0; view.state !== "done" && turn < 40; turn++) {
      assert.equal(view.nextAction, "apply", label);
      await wait(200);
      view = await t.apply(plan);
    }
    assert.equal(view.state, "done", `${label}: ${JSON.stringify(view)}`);
    release();
    await wait(when === "late" ? 100 : 0);
    assert.deepEqual(t.vault.bytes(), before, label);
    assert.deepEqual(t.vault.effects.map((effect) => effect.route), effects, `${label}: each write happened once`);
  }
  await t.end();
};
for (const when of ["before", "after", "late"]) {
  sections[`cuts-${when}`] = () => cuts(when, ["edit", "create", "delete"]);
  sections[`cuts-${when}-move`] = () => cuts(when, ["move"]);
}

// --- A long undo keeps its lease, and keeps answering, while another server holds the file of previous texts ----------------
sections.renewal = async () => {
  const t = await setup("renewal");
  t.reset({ "Note.md": "ancien\n" });
  const receipt = await t.server.write("obsidian_text_patch", { path: "Note.md", ...patch("ancien", "nouveau") }), plan = await t.plan(receipt.planRef);
  const file = new DatabaseSync(t.server.undoFile), lease = () => file.prepare("SELECT max(lease_until) AS until FROM runs").get().until;
  let slowest = 0, renewed = 0;
  t.vault.before = async () => {
    t.vault.before = undefined;
    const first = lease(), held = Date.now();
    file.exec("BEGIN IMMEDIATE");
    while (Date.now() - held < 10_000) { // The renewal is due after 7.5 s.
      const asked = performance.now();
      await t.server.client.ping();
      slowest = Math.max(slowest, performance.now() - asked);
      await wait(20);
    }
    file.exec("ROLLBACK");
    for (let turn = 0; lease() === first && turn < 40; turn++) await wait(50);
    renewed = lease() - first;
  };
  const view = await t.apply(plan);
  file.close();
  assert.equal(view.state, "done", JSON.stringify(view));
  assert.ok(renewed > 7_000, `the lease moved by ${renewed} ms`);
  assert.ok(slowest < 1_200, `an answer took ${slowest} ms`); // The file answers "busy" after 2 s.
  await t.end();
};

// --- 7 again. Lost answers, two executions at once, Obsidian closed or restarted in the middle ------------------------------
sections.faults = async () => {
  const t = await setup("faults");
  const notes = { "A/Idée.md": "ancien [[Idée]]\n", "B/Loin.md": "[[Idée#^x]]\n" };
  const effects = ["/native-note-move/apply", "/notes/cas", "/notes/cas"];
  const prepare = async () => {
    t.reset(notes, ["Archives"]);
    t.vault.linkFormat = "absolute";
    const before = t.vault.bytes(), receipt = await t.server.write("obsidian_note_move", { sourcePath: "A/Idée.md", destinationPath: "Archives/Neuve.md" });
    const plan = await t.plan(receipt.planRef);
    t.vault.effects = [];
    return { before, plan, receipt };
  };
  const finish = async (plan) => {
    let view = await t.apply(plan);
    for (let turn = 0; view.state !== "done" && turn < 5; turn++) { await wait(300); view = await t.apply(plan); }
    assert.equal(view.state, "done", JSON.stringify(view));
  };
  const at = (index, action) => { let seen = 0; return () => seen++ === index ? action() : undefined; };

  for (const when of ["before", "after"]) for (const index of [0, 1, 2]) {
    const { before, plan } = await prepare();
    t.vault[when] = at(index, () => "drop");
    await finish(plan);
    assert.deepEqual(t.vault.bytes(), before, `answer ${index} lost ${when}`);
    assert.deepEqual(t.vault.effects.map((effect) => effect.route), effects, `answer ${index} lost ${when}: each write happened once`);
  }

  // Twice at the same moment: in one server, then in two servers sharing the files.
  const twin = await startServer(t.vault, { name: t.name });
  for (const other of [t.server, twin]) {
    const { before, plan } = await prepare();
    t.vault.before = () => wait(100);
    const both = await Promise.all([t.apply(plan), other.call("obsidian_undo_apply", { planRef: plan.planRef, idempotencyKey: plan.key })]);
    assert.deepEqual(both.map((view) => view.state).sort(), ["done", "in_progress"]);
    assert.deepEqual(t.vault.bytes(), before);
    assert.deepEqual(t.vault.effects.map((effect) => effect.route), effects);
    // Two previews of the same change, one executed: the other one finds nothing left to do, and writes nothing.
    assert.equal((await other.call("obsidian_undo_apply", { planRef: plan.planRef, idempotencyKey: plan.key })).state, "done");
    assert.equal(t.vault.effects.length, effects.length);
  }
  const { receipt, plan: first } = await prepare(), late = await t.plan(receipt.planRef);
  await finish(first);
  const count = t.vault.effects.length, useless = await t.apply(late);
  assert.deepEqual([useless.state, useless.steps[0].reasonCode, t.vault.effects.length], ["stopped", "undo_note_missing", count]);
  await twin.close();

  // Obsidian is closed in the middle of the undo, then opened again: another instance, which knows nothing of the request.
  for (const [when, index] of [["before", 1], ["after", 1], ["before", 0]]) {
    t.reset(notes);
    const other = await t.server.write("obsidian_text_patch", { path: "B/Loin.md", ...patch("x", "y") });
    const { before, plan } = await prepare();
    t.vault[when] = at(index, () => { t.vault.closed = true; return "drop"; });
    const stopped = await t.apply(plan);
    assert.notEqual(stopped.state, "done");
    assert.equal(stopped.nextAction, "apply", JSON.stringify(stopped));
    assert.equal((await t.plan(other.planRef)).error.details.reasonCode, "undo_requires_obsidian");
    assert.equal((await t.server.call("obsidian_undo_status", {})).isError, false, "the list answers without Obsidian");
    t.vault.closed = false; t.vault.restart();
    await finish(plan);
    assert.deepEqual(t.vault.bytes(), before, `closed ${when} write ${index}`);
    assert.deepEqual(t.vault.effects.map((effect) => effect.route), effects, `closed ${when} write ${index}: once`);
  }
  await t.end();
};

// --- 9 and 10. The list: whose change it is, what undo does not cover, and nothing about a denied folder -------------------
sections.list = async () => {
  const t = await setup("list");
  t.reset({ "A/Note.md": "ancien\n", "A/Lien.md": "[[Note]]\n", "Privé/Journal.md": "phrase intime [[Note]]\n" });
  const other = await startServer(t.vault, { name: t.name });
  const list = (args = {}, server = t.server) => server.call("obsidian_undo_status", args);
  assert.deepEqual([(await list()).changes, (await list()).nextAction], [[], "none"]);

  const mine = await t.server.write("obsidian_text_patch", { path: "A/Note.md", ...patch("ancien", "nouveau") });
  const theirs = await other.write("obsidian_note_create", { path: "A/Neuve.md", content: "neuve\n" });
  const direct = await t.server.call("obsidian_update_note", { targetType: "filePath", targetIdentifier: "A/Directe.md", content: "x\n", modificationType: "wholeFile", wholeFileMode: "overwrite", createIfNeeded: true });
  assert.equal(direct.isError, false, JSON.stringify(direct));
  const seen = await list(), seenByOther = await list({}, other);
  assert.deepEqual(seen.changes.map((change) => [change.kind, change.tool, change.paths, change.changeRef, change.thisConnection, change.undo]), [
    ["other", "obsidian_update_note", ["A/Directe.md"], null, true, { state: "unavailable", reasonCode: "undo_not_recorded" }],
    ["create", "obsidian_note_create", ["A/Neuve.md"], theirs.planRef, false, { state: "kept" }],
    ["edit", "obsidian_text_patch", ["A/Note.md"], mine.planRef, true, { state: "kept" }],
  ]);
  assert.deepEqual(seenByOther.changes.map((change) => change.thisConnection), [false, true, false]);
  // Two candidates of this connection: the agent asks. Only one: it can preview.
  assert.equal(seen.nextAction, "ask_person");
  assert.equal(seenByOther.nextAction, "obsidian_undo_plan");
  assert.ok(seen.changes.every((change) => Math.abs(Date.now() - Date.parse(change.at)) < 60_000));

  const view = await t.undo(mine.planRef);
  const after = await list();
  assert.deepEqual([after.changes[0].kind, after.changes[0].changeRef, after.changes[0].undoOf, after.changes[0].noteCount], ["undo", view.planRef, mine.planRef, 1]);
  assert.equal(after.changes.find((change) => change.changeRef === mine.planRef).undoneBy, view.planRef);
  const redone = await t.undo(view.planRef);
  const last = (await list()).changes;
  assert.equal(last.find((change) => change.changeRef === mine.planRef).undoneBy, null, "redone: it stands again");
  assert.equal(last[0].changeRef, redone.planRef);
  assert.deepEqual((await list({ path: "A/Neuve.md" })).changes.map((change) => change.changeRef), [theirs.planRef]);
  const short = await list({ limit: 1 });
  assert.deepEqual([short.changes.length, short.truncated], [1, true]);
  const done = await list({ planRef: redone.planRef });
  assert.deepEqual([done.state, done.steps.length], ["done", 1]);
  assert.equal((await list({ planRef: "obsidian-undo:v1:" + randomUUID() })).error.details.reasonCode, "undo_plan_unavailable");
  await other.close();
  await t.end();
  // A caller that cannot be told apart from another one never gets a change marked as its own.
  Object.assign(process.env, { OBSIDIAN_API_KEY: "fixture-key", OBSIDIAN_BASE_URL: "http://127.0.0.1:1" });
  const { connectionOf, installChangeTraceGate } = await import("../dist/mcp-server/changeTraceGate.js");
  assert.equal(connectionOf("identity:unverified"), undefined);
  assert.notEqual(connectionOf("identity:a"), connectionOf("identity:b"));

  // Tasks: a write is listed as impossible to undo; a preview (dryRun, true when it is omitted) and a refusal are not.
  const { McpServer, InMemoryTransport } = await import("@modelcontextprotocol/server"), { Client } = await import("@modelcontextprotocol/client");
  const { mcpSchema } = await import("../dist/mcp-server/mcpSchema.js"), { OperonUpdateTaskSchema } = await import("../dist/services/operon/contract.js");
  const { isolatedStateDirectory } = await import("./test-support/isolated-state.mjs");
  const { UndoRecorder } = await import("../dist/services/operations/undoRecorder.js"), { UndoService } = await import("../dist/services/operations/undoService.js");
  const recorder = new UndoRecorder(`${isolatedStateDirectory}/operon-${process.pid}.sqlite`, { retentionDays: 30, maxBytes: 1e9 });
  const tasks = new McpServer({ name: "tasks", version: "1" }), client = new Client({ name: "c", version: "1" }), [a, b] = InMemoryTransport.createLinkedPair();
  installChangeTraceGate(tasks, recorder, undefined);
  let answer;
  tasks.registerTool("operon_update_task", { inputSchema: mcpSchema(OperonUpdateTaskSchema.shape) }, async () => answer);
  await Promise.all([tasks.connect(a), client.connect(b)]);
  const reply = (value, isError = false) => ({ content: [{ type: "text", text: JSON.stringify(value) }], isError });
  const update = async (args, value) => { answer = value; const result = await client.callTool({ name: "operon_update_task",
    arguments: { operonId: "tache-1", expectedRevision: "r1", idempotencyKey: "k".repeat(16), patch: { description: "x" }, ...args } }); assert.equal(result.isError ?? false, value.isError, result.content[0].text); };
  const written = { ok: true, status: "applied", after: { path: "Projets/Tâches.md" } }, undo = new UndoService(recorder, {});
  const tools = () => undo.list({}, connectionOf("process")).changes.map((change) => [change.tool, change.paths, change.changeRef, change.undo.reasonCode, change.thisConnection]);
  await update({}, reply({ ok: true, status: "planned" }));
  await update({ dryRun: false }, reply({ error: { code: "CONFLICT" } }, true));
  await update({ dryRun: false }, reply({ ok: false, status: "conflict", mutationMayHaveApplied: false, error: { code: "revision_conflict" } }));
  assert.deepEqual(tools(), []);
  await update({ dryRun: false }, reply(written));
  assert.deepEqual(tools(), [["operon_update_task", ["Projets/Tâches.md"], null, "undo_not_recorded", true]]);
  await update({ dryRun: false }, reply({ ok: false, status: "outcome-unknown", error: { code: "x" } }));
  assert.equal(tools().length, 2, "it may have been written");
  await client.close();
  recorder.close();
};

// --- 9 again. One HTTP server with two clients, and a stdio server, on the same files ---------------------------------------
sections.http = async () => {
  const { spawn } = await import("node:child_process"), { createServer } = await import("node:net");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js"), { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
  const { isolatedStateEnv } = await import("./test-support/isolated-state.mjs");
  const t = await setup("http");
  t.reset({ "Note.md": "ancien\n", "Autre.md": "ancien\n" });
  const before = t.vault.bytes();
  const port = await new Promise((resolve) => { const probe = createServer().listen(0, "127.0.0.1", () => { const { port: free } = probe.address(); probe.close(() => resolve(free)); }); });
  const backend = spawn(process.execPath, ["dist/index.js"], { stdio: "ignore", env: { ...isolatedStateEnv(), PATH: process.env.PATH, SystemRoot: process.env.SystemRoot ?? "",
    OBSIDIAN_API_KEY: "fixture-key", OBSIDIAN_BASE_URL: t.vault.url, OBSIDIAN_VERIFY_SSL: "false", OBSIDIAN_ENABLE_CACHE: "false", OBSIDIAN_RUNTIME_MODE: "live",
    MCP_TRANSPORT_TYPE: "http", MCP_HTTP_HOST: "127.0.0.1", MCP_HTTP_PORT: String(port), MCP_HTTP_PORT_RETRIES: "0", MCP_WRITE_MODE: "full", MCP_LOG_LEVEL: "error",
    MCP_TOOL_PROFILE: "full", SEMANTIC_SEARCH_PREWARM: "false", MCP_OBSIDIAN_NOTE_REPLACE_JOURNAL_PATH: t.server.journal } });
  const clients = [];
  try {
    for (let turn = 0; ; turn++) {
      if (await fetch(`http://127.0.0.1:${port}/healthz`).then((answer) => answer.ok, () => false)) break;
      assert.ok(turn < 300 && backend.exitCode === null, "the HTTP server starts");
      await wait(100);
    }
    const connect = async (name) => {
      const client = new Client({ name, version: "1" });
      await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
      clients.push(client);
      return async (tool, args) => { const result = await client.callTool({ name: tool, arguments: args }); return Object.assign(JSON.parse(result.content[0].text), { isError: result.isError === true }); };
    };
    const one = await connect("un"), two = await connect("deux"), write = async (call, path) => {
      const key = randomUUID(), planned = await call("obsidian_text_patch_plan", { path, ...patch("ancien", "nouveau"), idempotencyKey: key });
      assert.equal((await call("obsidian_text_patch_apply", { planRef: planned.planRef, idempotencyKey: key })).outcome, "committed", JSON.stringify(planned));
      return planned.planRef;
    };
    const mine = await write(one, "Note.md"), theirs = await write(two, "Autre.md");
    const marks = async (call) => Object.fromEntries((await call("obsidian_undo_status", {})).changes.map((change) => [change.changeRef, change.thisConnection]));
    assert.deepEqual(await marks(one), { [mine]: true, [theirs]: false });
    assert.deepEqual(await marks(two), { [mine]: false, [theirs]: true });
    assert.deepEqual(await marks(t.server.call), { [mine]: false, [theirs]: false });
    // Made through HTTP, undone through stdio, seen as undone by HTTP; and the other way round.
    const view = await t.undo(mine);
    assert.equal((await one("obsidian_undo_plan", { changeRef: mine, idempotencyKey: "k" })).error.details.redoRef, view.planRef);
    const plan = await one("obsidian_undo_plan", { changeRef: theirs, idempotencyKey: "autre" });
    assert.equal((await one("obsidian_undo_apply", { planRef: plan.planRef, idempotencyKey: "autre" })).state, "done");
    assert.deepEqual(t.vault.bytes(), before);
  } finally {
    for (const client of clients) await client.close().catch(() => {});
    const gone = new Promise((resolve) => backend.once("exit", resolve));
    backend.kill();
    await gone;
  }
  await t.end();
};

// --- 1 again. A property changed through a Base row is an edit of its note ---------------------------------------------------
sections.rows = async () => {
  const vault = await new UndoVault().listen();
  Object.assign(process.env, { OBSIDIAN_API_KEY: "fixture-key", OBSIDIAN_BASE_URL: vault.url });
  const { config } = await import("../dist/config/index.js"); // Already read when another section ran before.
  Object.assign(config, { obsidianApiKey: "fixture-key", obsidianBaseUrl: vault.url, obsidianRuntimeMode: "live", mcpWriteMode: "full" });
  const { ObsidianRestApiService } = await import("../dist/services/obsidianRestAPI/service.js");
  const { createGovernedNoteReplaceRuntime } = await import("../dist/mcp-server/tools/governedNoteReplaceTools/runtime.js");
  const { BaseRowSelectionReader } = await import("../dist/services/baseRowSelection.js");
  const { BaseRowsPatchRuntime } = await import("../dist/services/baseRowsPatchRuntime.js");
  const yaml = "views:\n  - name: Ouverts\n    type: table\n", target = { baseId: "Travail.base", view: "Ouverts", path: "Note.md" };
  const base = { contractVersion: 1, path: target.baseId, sha256: sha256(yaml), bindingFingerprint: "a".repeat(64) };
  const selection = new BaseRowSelectionReader({ read: async () => ({ ok: true, ...base, yaml, size: Buffer.byteLength(yaml) }),
    query: async () => ({ baseSnapshot: base, total: 1, page: 1, source: "fallback", evaluate: false, warnings: [], rows: [{ file: { path: target.path, name: "Note" }, props: {} }] }) });
  const notes = createGovernedNoteReplaceRuntime(new ObsidianRestApiService()), rows = new BaseRowsPatchRuntime(notes, selection);
  vault.set("Note.md", "---\r\nstatut:   actif # à revoir\r\nautre: 1\r\n---\r\ncorps");
  const before = vault.bytes(), key = randomUUID();
  const planned = await rows.plan({ ...target, operations: [{ op: "set", key: "statut", value: "clos" }, { op: "delete", key: "autre" }], idempotencyKey: key });
  const receipt = await rows.apply(planned.planRef, key);
  assert.equal(receipt.outcome, "committed", JSON.stringify(receipt));
  assert.notDeepEqual(vault.bytes(), before);
  const [listed] = notes.undo.list({}, undefined).changes;
  assert.deepEqual([listed.tool, listed.changeRef, listed.undo.state], ["bases_rows_patch", planned.planRef, "kept"]);
  const plan = await notes.undo.plan(planned.planRef, "k"), view = await notes.undo.apply(plan.planRef, "k");
  assert.equal(view.state, "done", JSON.stringify(view));
  assert.deepEqual(vault.bytes(), before, "exact bytes");
  notes.close();
  await vault.close();
};

// --- 10. A folder denied to agents: no text and no path of it, in any answer or on disk ------------------------------------
sections.denied = async () => {
  Object.assign(process.env, { OBSIDIAN_API_KEY: "fixture-key", OBSIDIAN_BASE_URL: "http://127.0.0.1:1" });
  const { UndoRecorder } = await import("../dist/services/operations/undoRecorder.js");
  const { UndoService } = await import("../dist/services/operations/undoService.js");
  const { isolatedStateDirectory } = await import("./test-support/isolated-state.mjs");
  const file = `${isolatedStateDirectory}/denied-${process.pid}.sqlite`, options = { retentionDays: 30, maxBytes: 1e9 };
  const change = (operationId, path, extra = {}) => ({ operationId, changeRef: `obsidian-note-replace:v1:${operationId}`, kind: "edit", tool: "obsidian_note_replace",
    path, bindingFingerprint: "a", dateKeys: [], afterText: "x", ...extra });
  const secret = "phrase intime", refs = [randomUUID(), randomUUID(), randomUUID()];
  const open = new UndoRecorder(file, options);
  open.prepare(change(refs[0], "Privé/Journal.md"), [{ path: "Privé/Journal.md", text: secret, role: "self" }]);
  open.prepare(change(refs[1], "A/Note.md", { kind: "move", newPath: "A/B.md", tool: "obsidian_note_move" }), [{ path: "A/Note.md", text: "x", role: "self" },
    { path: "Privé/Lien.md", text: secret + " [[Note]]", role: "neighbour" }]);
  for (const id of refs) open.settled(id, "committed");
  open.close();
  // The folder is denied afterwards: what was kept is erased at the next start.
  const recorder = new UndoRecorder(file, options, (path) => path.startsWith("Privé/"));
  recorder.other("obsidian_update_note", ["Privé/Autre.md"], "committed");
  recorder.prepare(change(refs[2], "A/C.md", { kind: "move", newPath: "A/D.md" }), [{ path: "A/C.md", text: "x", role: "self" }, { path: "Privé/Lien.md", text: secret, role: "neighbour" }]);
  assert.deepEqual(recorder.store.imagePaths(refs[2]).map((image) => image.path), ["A/C.md"], "a denied neighbour is never kept");
  const service = new UndoService(recorder, { status: async () => { throw new Error("never asked"); } });
  assert.doesNotMatch(JSON.stringify(service.list({ limit: 50 }, undefined)), /Privé|intime/u);
  await assert.rejects(service.plan(change(refs[0], "").changeRef, "k"), (error) => error.reasonCode === "undo_not_recorded" && !/Privé/u.test(JSON.stringify(error) + error.message));
  // Another server, started without that setting, keeps writing in the shared file: this one stays silent about it.
  const elsewhere = new UndoRecorder(file, options), late = randomUUID();
  elsewhere.prepare(change(late, "Privé/Tardive.md"), []);
  elsewhere.settled(late, "committed");
  elsewhere.close();
  assert.doesNotMatch(JSON.stringify(service.list({ limit: 50 }, undefined)), /Privé/u);
  await assert.rejects(service.plan(change(late, "").changeRef, "k2"), (error) => error.reasonCode === "undo_not_recorded" && !/Privé/u.test(JSON.stringify(error) + error.message));
  recorder.close();
  new UndoRecorder(file, options, (path) => path.startsWith("Privé/")).close(); // Erased at its next start, as above.
  const { inflateRawSync, brotliDecompressSync, inflateSync, gunzipSync, zstdDecompressSync } = await import("node:zlib");
  const database = new DatabaseSync(file, { readOnly: true });
  for (const { name } of database.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()) for (const row of database.prepare(`SELECT * FROM "${name}"`).all()) for (const value of Object.values(row)) {
    const forms = [value instanceof Uint8Array ? Buffer.from(value) : Buffer.from(String(value))];
    for (const expand of [inflateRawSync, brotliDecompressSync, inflateSync, gunzipSync, zstdDecompressSync]) try { forms.push(expand(forms[0])); } catch { /* Another format. */ }
    for (const form of forms) assert.doesNotMatch(form.toString("utf8"), /Privé|intime/u, name);
  }
  database.close();
  for (const suffix of ["", "-wal"]) { let raw = Buffer.alloc(0); try { raw = readFileSync(file + suffix); } catch { /* No journal left. */ } assert.equal(raw.includes(Buffer.from("Privé/")), false, `bytes of ${suffix || "the file"}`); }
};

// --- Found in review: a person who writes, a Bridge that is away, a lease that is lost, texts that must leave ---------------
sections.review = async () => {
  const t = await setup("review"), route = t.vault.route.bind(t.vault), prefix = "/extensions/obsidian-atomic-write-bridge";
  let hook;
  t.vault.route = async (method, url, body) => { await hook?.(url.pathname); return route(method, url, body); };
  const created = async () => { hook = undefined; t.reset({}); return t.plan((await t.server.write("obsidian_note_create", { path: "Neuve.md", content: "neuve\n" })).planRef); };

  // Someone writes between the check of the undo and the seal of the deletion.
  let plan = await created();
  hook = (path) => { if (path === `${prefix}/note-delete/preflight`) { hook = undefined; t.vault.set("Neuve.md", "neuve\nà la main\n"); } };
  let view = await t.apply(plan);
  assert.deepEqual([view.state, view.steps[0].reasonCode, t.vault.notes.get("Neuve.md"), t.vault.trash.length], ["stopped", "undo_note_changed", "neuve\nà la main\n", 0]);
  // Someone writes at the very moment the previous text comes back: the write refuses, and the undo says it in its own words.
  hook = undefined; t.reset({ "Idée.md": "ancien\n" });
  plan = await t.plan((await t.server.write("obsidian_text_patch", { path: "Idée.md", ...patch("ancien", "nouveau") })).planRef);
  hook = (path) => { if (path === `${prefix}/notes/cas`) { hook = undefined; t.vault.set("Idée.md", "nouveau\nà la main\n"); } };
  view = await t.apply(plan);
  assert.deepEqual([view.state, view.steps[0].reasonCode, t.vault.notes.get("Idée.md")], ["stopped", "undo_note_changed", "nouveau\nà la main\n"]);

  // The request is lost, then the Bridge has no routes yet: the note is still there, so the undo is not done.
  plan = await created();
  let away = false;
  t.vault.before = () => { t.vault.before = undefined; away = true; return "drop"; };
  hook = (path) => { if (away && path.startsWith(prefix)) throw Object.assign(new Error("Not Found"), { status: 404, code: 40400 }); };
  for (let turn = 0; turn < 2; turn++) assert.notEqual((await t.apply(plan)).state, "done", "the note is still there");
  assert.ok(t.vault.notes.has("Neuve.md"));
  hook = undefined;
  for (let turn = 0; turn < 10 && (view = await t.apply(plan)).state !== "done"; turn++) await wait(200);
  assert.deepEqual([view.state, t.vault.notes.has("Neuve.md"), t.vault.trash.length], ["done", false, 1]);

  // Obsidian closes on the request, starts again, and the person renames the note: nothing went to the trash.
  plan = await created();
  t.vault.before = () => { t.vault.before = undefined; t.vault.closed = true; return "drop"; };
  assert.equal((await t.apply(plan)).state, "uncertain");
  t.vault.restart();
  t.vault.closed = false;
  t.vault.set("Gardée.md", t.vault.notes.get("Neuve.md"));
  t.vault.notes.delete("Neuve.md");
  for (let turn = 0; turn < 3; turn++) {
    view = await t.apply(plan);
    assert.deepEqual([view.state, view.steps[0].state, view.steps[0].reasonCode, view.nextAction], ["stopped", "refused", "undo_note_missing", "ask_person"], JSON.stringify(view));
    assert.match(view.guidance, /look in the trash and ask the person/u);
  }
  assert.deepEqual([t.vault.bytes(), t.vault.trash.length], [{ "Gardée.md": "neuve\n" }, 0]);

  // Another server takes the undo over while this one writes.
  t.reset({ "Note.md": "ancien\n" });
  plan = await t.plan((await t.server.write("obsidian_text_patch", { path: "Note.md", ...patch("ancien", "nouveau") })).planRef);
  // Obsidian is starting: the Bridge has no routes yet. The note is not "missing", the undo waits.
  hook = (path) => { if (path.startsWith(prefix)) throw Object.assign(new Error("Not Found"), { status: 404, code: 40400 }); };
  view = await t.apply(plan);
  assert.deepEqual([view.steps[0].state, view.steps[0].reasonCode], ["pending", "undo_requires_obsidian"], JSON.stringify(view));
  hook = undefined;
  const steal = (owner) => { const db = new DatabaseSync(t.server.undoFile); db.prepare("UPDATE runs SET owner = ?, lease_until = ? WHERE state <> 'done'").run(owner, owner ? Date.now() + 60_000 : 0); db.close(); };
  t.vault.after = () => { t.vault.after = undefined; steal("other"); };
  view = await t.apply(plan);
  assert.deepEqual([t.vault.notes.get("Note.md"), view.isError, view.state, view.nextAction], ["ancien\n", false, "in_progress", "status"], JSON.stringify(view));
  steal(null);
  assert.equal((await t.apply(plan)).state, "done");

  // "Undo that", said twice: the only candidate left is the undo itself, and undoing it brings the mistake back.
  const alone = await startServer(t.vault, { name: `${t.name}-alone` });
  t.reset({ "Note.md": "ancien\n" });
  const mistake = await alone.write("obsidian_text_patch", { path: "Note.md", ...patch("ancien", "nouveau") });
  assert.equal((await alone.call("obsidian_undo_status", {})).nextAction, "obsidian_undo_plan");
  const taken = await alone.call("obsidian_undo_plan", { changeRef: mistake.planRef, idempotencyKey: "seul" });
  assert.equal((await alone.call("obsidian_undo_apply", { planRef: taken.planRef, idempotencyKey: "seul" })).state, "done");
  const repeated = await alone.call("obsidian_undo_status", {});
  assert.equal(repeated.nextAction, "ask_person");
  // "Put it back": asked by the person, the same list gives the undo to undo, and so does the answer of the undo itself.
  const [top, original] = repeated.changes;
  assert.deepEqual([top.kind, top.undoOf, top.undo.state, original.undoneBy], ["undo", mistake.planRef, "kept", top.changeRef], JSON.stringify(repeated));
  assert.equal(top.changeRef, taken.planRef);
  // The original reference, taken by mistake, leads to the undo that can still be undone.
  assert.equal((await alone.call("obsidian_undo_plan", { changeRef: mistake.planRef, idempotencyKey: "origine" })).error.details.redoRef, top.changeRef);
  const back = await alone.call("obsidian_undo_plan", { changeRef: top.changeRef, idempotencyKey: "remets" });
  assert.equal((await alone.call("obsidian_undo_apply", { planRef: back.planRef, idempotencyKey: "remets" })).state, "done");
  assert.equal(t.vault.notes.get("Note.md"), "nouveau\n");
  const { tools } = await alone.client.listTools(), told = (name) => tools.find((tool) => tool.name === name).description;
  assert.match(told("obsidian_undo_status"), /never just take the first.*kind undo/su);
  assert.match(told("obsidian_undo_plan"), /redo.*that undo's planRef/su);
  await alone.close();

  // The list: one candidate on the page, others beyond it; then a single change, which cannot be undone.
  assert.equal((await t.server.call("obsidian_undo_status", { limit: 1 })).nextAction, "ask_person");
  const fresh = await startServer(t.vault, { name: t.name });
  await fresh.call("obsidian_update_note", { targetType: "filePath", targetIdentifier: "Directe.md", content: "x\n", modificationType: "wholeFile", wholeFileMode: "overwrite", createIfNeeded: true });
  assert.equal((await fresh.call("obsidian_undo_status", {})).nextAction, "ask_person");
  await fresh.close();
  await t.end();

  // 31 days without a write: nothing stays.
  Object.assign(process.env, { OBSIDIAN_API_KEY: "fixture-key", OBSIDIAN_BASE_URL: "http://127.0.0.1:1" });
  const { mock } = await import("node:test");
  const { UndoRecorder } = await import("../dist/services/operations/undoRecorder.js"), file = `${isolatedStateDirectory}/idle-${process.pid}.sqlite`;
  let now = Date.now();
  mock.timers.enable({ apis: ["setTimeout"] });
  const recorder = new UndoRecorder(file, { retentionDays: 30, maxBytes: 1e9, now: () => now });
  recorder.prepare({ operationId: "a", changeRef: "a", kind: "edit", tool: "t", path: "N.md", bindingFingerprint: "b", dateKeys: [] }, [{ path: "N.md", text: "ancien", role: "self" }]);
  assert.equal(recorder.store.imageText("a", "N.md"), "ancien");
  now += 31 * 86_400_000;
  mock.timers.tick(60 * 60 * 1000);
  assert.equal(recorder.store.imageText("a", "N.md"), undefined);
  recorder.close();
  mock.timers.reset();
};

// --- The file of previous texts is damaged: the writes go on, and the answers say what is lost ----------------------
sections.damaged = async () => {
  const t = await setup("damaged"), other = await startServer(t.vault, { name: t.name });
  t.reset({ "Note.md": "un\n", "Autre.md": "a\n", "Lien.md": "voir [[Note]]\n" }, ["Dossier"]);
  const file = t.server.undoFile, edit = (server, path, from, to) => server.write("obsidian_text_patch", { path, ...patch(from, to) });
  const lost = await edit(t.server, "Note.md", "un", "deux");
  assert.equal(lost.undoNotice, undefined);
  damage(file);
  const kept = readFileSync(file);

  // Each server meets the damage in turn; the second one joins the new file instead of putting it aside.
  const first = await edit(t.server, "Note.md", "deux", "trois");
  assert.equal(t.vault.notes.get("Note.md"), "trois\n", JSON.stringify(first));
  assert.match(first.undoNotice, /damaged.*can no longer be undone/u);
  const second = await edit(other, "Autre.md", "a", "b");
  assert.equal(t.vault.notes.get("Autre.md"), "b\n");
  assert.match(second.undoNotice, /damaged/u);
  assert.equal((await edit(other, "Autre.md", "b", "c")).undoNotice, undefined, "said once");
  assert.deepEqual([existsSync(`${file}.r2`), existsSync(`${file}.r3`)], [true, false]);
  assert.ok(readFileSync(file).equals(kept), "the damaged file keeps its bytes");
  const list = await t.server.call("obsidian_undo_status", {});
  assert.deepEqual([list.changes.length, /damaged/u.test(list.undoNotice)], [3, true], JSON.stringify(list));
  assert.deepEqual((await t.plan(lost.planRef)).error?.details?.reasonCode, "undo_not_recorded");
  await t.undo(first.planRef);
  assert.equal(t.vault.notes.get("Note.md"), "deux\n");

  // After a restart, still the new file. The list keeps saying it, the writes do not repeat it.
  await other.close(); await t.server.close(); await t.start();
  assert.equal((await edit(t.server, "Note.md", "deux", "quatre")).undoNotice, undefined);
  assert.match((await t.server.call("obsidian_undo_status", {})).undoNotice, /damaged/u);

  // The damage comes while an undo is running: it says how far it went, never that nothing was written.
  const moved = await t.server.write("obsidian_note_move", { sourcePath: "Note.md", destinationPath: "Dossier/Note 2.md" });
  const plan = await t.plan(moved.planRef);
  assert.ok(plan.steps.length > 1);
  t.vault.after = () => { t.vault.after = undefined; damage(`${file}.r2`); };
  const view = await t.apply(plan);
  assert.ok(t.vault.notes.has("Note.md"));
  assert.deepEqual([view.isError, view.state, view.steps[0].state, view.nextAction], [false, "uncertain", "done", "none"], JSON.stringify(view));
  assert.match(view.undoNotice, /damaged/u);

  // A server that starts on a damaged file starts, and its first write says it.
  await t.server.close();
  damage(`${file}.r3`);
  await t.start();
  assert.match((await edit(t.server, "Autre.md", "c", "d")).undoNotice, /damaged/u);
  await t.end();
};

// --- The disk is full: a refusal that names it, and says whether something was written --------------------------------
sections.disk = async () => {
  const flag = path.join(isolatedStateDirectory, `full-${process.pid}`), full = (part) => writeFileSync(flag, part);
  full("");
  const t = await setup("disk", { FULL_DISK_FLAG: flag, NODE_OPTIONS: `--import=${pathToFileURL(path.resolve("scripts/test-support/full-disk.mjs")).href}` });
  const notes = { "Note.md": "un\n", "Seule.md": "seule\n" };
  const writes = [["obsidian_text_patch", { path: "Note.md", ...patch("un", "deux") }], ["obsidian_note_create", { path: "Neuve.md", content: "neuve\n" }],
    ["obsidian_note_move", { sourcePath: "Note.md", destinationPath: "Autre.md" }], ["obsidian_note_delete", { path: "Seule.md" }]];
  const refused = (answer, reasonCode, may) => {
    const { error } = answer;
    assert.deepEqual([answer.isError, error?.details?.reasonCode, error?.details?.mutationMayHaveApplied, error?.details?.nextAction], [true, reasonCode, may, "ask_person"], JSON.stringify(answer));
    assert.match(error.message, /disk .*is full/u);
  };
  for (const [family, args] of writes) {
    t.reset(notes);
    const key = randomUUID(), before = t.vault.bytes();
    full(".sqlite");
    refused(await t.server.call(`${family}_plan`, { ...args, idempotencyKey: key }), "disk_full", false);
    full("");
    const planned = await t.server.call(`${family}_plan`, { ...args, idempotencyKey: key });
    const apply = () => t.server.call(`${family}_apply`, { planRef: planned.planRef, idempotencyKey: key });
    full(".sqlite");
    refused(await apply(), "disk_full", false);
    assert.deepEqual([t.vault.bytes(), t.vault.effects], [before, []], family);
    // Only the disk of the previous texts is full: the receipt of the write says it.
    full("-undo.sqlite");
    const receipt = await apply();
    assert.deepEqual([receipt.outcome, receipt.refusal?.reasonCode, receipt.refusal?.mutationMayHaveApplied], ["rejected", "disk_full", false], JSON.stringify(receipt));
    assert.match(receipt.refusal.message, /disk .*is full/u);
    assert.deepEqual([t.vault.bytes(), t.vault.effects], [before, []], family);
    full("");

    // The disk fills up once the write is done: it is never denied, and the status finds it when there is room again.
    const late = await t.server.call(`${family}_plan`, { ...args, idempotencyKey: `${key}-2` });
    t.vault.after = () => { t.vault.after = undefined; full(".sqlite"); };
    const answer = await t.server.call(`${family}_apply`, { planRef: late.planRef, idempotencyKey: `${key}-2` });
    // A creation is read back at once, so it can answer with its unfinished receipt.
    if (family === "obsidian_note_create") assert.deepEqual([answer.phase, answer.outcome, answer.nextAction], ["applying", null, "status"], JSON.stringify(answer));
    else refused(answer, "disk_full_after_write", true);
    assert.notDeepEqual(t.vault.bytes(), before, family);
    full("");
    assert.equal((await t.server.call(`${family}_status`, { planRef: late.planRef })).outcome, "committed", family);
  }

  t.reset(notes);
  const { planRef } = await t.server.write(...writes[0]);
  full("-undo.sqlite");
  refused(await t.server.call("obsidian_undo_plan", { changeRef: planRef, idempotencyKey: "plein" }), "disk_full", false);
  full("");
  const plan = await t.plan(planRef);
  full("-undo.sqlite");
  refused(await t.apply(plan), "disk_full", false);
  full("");
  t.vault.after = () => { t.vault.after = undefined; full("-undo.sqlite"); };
  const view = await t.apply(plan);
  assert.deepEqual([view.isError, view.state, t.vault.notes.get("Note.md")], [false, "done", "un\n"], JSON.stringify(view));
  // Called again on the same full disk: an earlier call wrote, so nothing says that nothing was written.
  refused(await t.apply(plan), "disk_full_after_write", true);
  full("");
  assert.equal((await t.apply(plan)).state, "done");
  assert.equal(t.vault.effects.length, 2, "the finished step is not repeated");

  // The disk fills up while the previous text is read: the refusal cannot be recorded either. It is, once there is room.
  const route = t.vault.route.bind(t.vault);
  let filling = false;
  t.vault.route = (method, url, body) => {
    if (filling && url.pathname.endsWith("/notes/read")) { filling = false; full(".sqlite"); }
    return route(method, url, body);
  };
  for (const [family, args] of writes.slice(2)) {
    t.reset(notes);
    const key = randomUUID(), before = t.vault.bytes(), planned = await t.server.call(`${family}_plan`, { ...args, idempotencyKey: key });
    filling = true;
    refused(await t.server.call(`${family}_apply`, { planRef: planned.planRef, idempotencyKey: key }), "disk_full", false);
    full("");
    const known = await t.server.call(`${family}_status`, { planRef: planned.planRef });
    assert.deepEqual([known.outcome, known.refusal?.reasonCode, t.vault.bytes()], ["rejected", "disk_full", before], `${family} ${JSON.stringify(known)}`);
  }
  t.reset(notes);
  const moved = await t.plan((await t.server.write(...writes[2])).planRef);
  // The undo reads the note twice before its move is sent, then the move keeps its text.
  t.vault.route = (method, url, body) => {
    if (filling && url.pathname.endsWith("/native-note-move/preflight")) { filling = false; armed = true; }
    if (armed && url.pathname.endsWith("/notes/read")) { armed = false; full(".sqlite"); }
    return route(method, url, body);
  };
  let armed = false;
  filling = true;
  assert.notEqual((await t.apply(moved)).state, "done");
  assert.ok(t.vault.notes.has("Autre.md"));
  full("");
  assert.equal((await t.apply(moved)).state, "done", "room again: the undo goes on without a restart");
  assert.deepEqual(t.vault.bytes(), Object.fromEntries(Object.entries(notes).sort()));
  await t.end();
};

// --- Folders closed to the AI (OBSIDIAN_DENIED_FOLDERS): undo and batches never give back a text, a title or a path of theirs --
const closedSetup = async (name) => {
  const t = await setup(name), root = path.join(isolatedStateDirectory, `vault-${name}-${process.pid}`);
  for (const folder of ["Privé", "Notes"]) mkdirSync(path.join(root, folder), { recursive: true });
  t.shut = { OBSIDIAN_VAULT: root, OBSIDIAN_DENIED_FOLDERS: "Privé" };
  /** The server starts again, with the folder closed. */
  t.close = async () => { await t.server.close(); await t.start(t.shut); };
  t.silent = (answer, label) => assert.doesNotMatch(JSON.stringify(answer), /Priv|intime|Journal/u, label);
  return t;
};
const batch = (...moves) => ({ moves: moves.map(([sourcePath, destinationPath]) => ({ sourcePath, destinationPath })) });

// The three tools answer, and only about the open notes: whatever was kept or planned before the folder was closed.
sections["closed-tools"] = async () => {
  const t = await closedSetup("closed-tools");
  t.reset({ "Notes/Ouverte.md": "un\n", "Notes/A.md": "a\n", "Notes/B.md": "b\n", "Privé/Journal.md": "phrase intime [[A]]\n" }, ["Notes", "Privé"]);
  const closed = await t.server.write("obsidian_text_patch", { path: "Privé/Journal.md", ...patch("intime", "intime et longue") });
  t.vault.allow.base = true;
  t.vault.bases.set("Privé/Journal.base", "views:\n  - type: table\n    name: Tous\n");
  const base = await t.server.write("bases_config_patch", { path: "Privé/Journal.base", operations: [{ op: "set_view_key", view: "Tous", key: "limit", value: 5 }] });
  assert.equal(base.outcome, "committed", JSON.stringify(base));
  const open = await t.server.write("obsidian_text_patch", { path: "Notes/Ouverte.md", ...patch("un", "deux") });
  const planned = await t.plan(closed.planRef);
  // This batch only cites a note of the folder: its path is in what the plan announces.
  const cited = await t.server.call("obsidian_note_move_plan", { ...batch(["Notes/A.md", "Notes/A2.md"], ["Notes/B.md", "Notes/B2.md"]), idempotencyKey: randomUUID() });
  assert.ok(cited.affectedPaths.includes("Privé/Journal.md"), JSON.stringify(cited));
  await t.close();
  const file = new DatabaseSync(t.server.undoFile, { readOnly: true });
  assert.deepEqual(["runs", "changes", "images"].filter((table) => JSON.stringify(file.prepare(`SELECT * FROM ${table}`).all()).includes("Journal")), [], "forgotten at the start");
  file.close();
  const list = await t.server.call("obsidian_undo_status", {});
  assert.deepEqual([list.isError, list.changes?.map((change) => change.changeRef)], [false, [open.planRef]], JSON.stringify(list));
  for (const [label, answer, reason] of [["batch", await t.server.call("obsidian_note_move_status", { planRef: cited.planRef }), "undo_plan_unavailable"], ["plan", await t.plan(closed.planRef), "undo_not_recorded"],
    ["same key", await t.plan(closed.planRef, planned.key), "undo_not_recorded"],
    ["status", await t.server.call("obsidian_undo_status", { planRef: planned.planRef }), "undo_plan_unavailable"],
    ["path", await t.server.call("obsidian_undo_status", { path: "Privé/Journal.md" }), "denied_folder"], ["apply", await t.apply(planned), "undo_plan_unavailable"]]) {
    assert.equal(answer.error?.details?.reasonCode, reason, `${label}: ${JSON.stringify(answer)}`);
    t.silent(answer, label);
  }
  await t.undo(open.planRef);
  assert.deepEqual([t.vault.notes.get("Notes/Ouverte.md"), t.vault.notes.get("Privé/Journal.md")], ["un\n", "phrase intime et longue [[A]]\n"]);
  await t.end();
};

// Closed while this server runs with another one that still sees everything: what the other one records is not told either.
sections["closed-later"] = async () => {
  const t = await closedSetup("closed-later");
  t.reset({ "Notes/Ouverte.md": "un\n", "Notes/A.md": "a\n", "Notes/B.md": "b\n", "Privé/Journal.md": "phrase intime [[A]]\n" }, ["Notes", "Privé"]);
  await t.close();
  const other = await startServer(t.vault, { name: t.name });
  const edit = await t.server.write("obsidian_text_patch", { path: "Notes/Ouverte.md", ...patch("un", "deux") });
  await other.write("obsidian_note_move", { sourcePath: "Notes/Ouverte.md", destinationPath: "Privé/Ouverte.md" });
  const refusal = await t.refused(edit.planRef, "undo_note_missing");
  assert.equal(refusal.details.laterChanges, undefined, JSON.stringify(refusal));
  t.silent(refusal, "laterChanges");

  // A closed note cites another note by the name this one would take: Obsidian would write in it, so nothing is planned.
  for (const [note, text] of [["Notes/A2.md", "a2\n"], ["Notes/Loin/Fiche.md", "loin\n"], ["Privé/Porte.md", "[[Fiche]]\n"]]) t.vault.set(note, text);
  const attracting = await t.server.call("obsidian_note_move_plan", { sourcePath: "Notes/A2.md", destinationPath: "Notes/Fiche.md", idempotencyKey: randomUUID() });
  assert.equal(attracting.error?.details?.reasonCode, "denied_folder", JSON.stringify(attracting));
  t.silent(attracting, "attracted");
  for (const note of ["Notes/A2.md", "Notes/Loin/Fiche.md", "Privé/Porte.md"]) t.vault.notes.delete(note);

  // A batch planned by the other server with a citing note that is closed here: its path is in what the plan announces.
  const moves = batch(["Notes/A.md", "Notes/A2.md"], ["Notes/B.md", "Notes/B2.md"]), key = randomUUID();
  const planned = await other.call("obsidian_note_move_plan", { ...moves, idempotencyKey: key });
  assert.ok(planned.affectedPaths.includes("Privé/Journal.md"), JSON.stringify(planned));
  t.vault.allow.move = false;
  assert.equal((await other.call("obsidian_note_move_apply", { planRef: planned.planRef, idempotencyKey: key })).state, "stopped");
  t.vault.allow.move = true;
  for (const [label, answer] of [["plan", await t.server.call("obsidian_note_move_plan", { ...moves, idempotencyKey: key })],
    ["status", await t.server.call("obsidian_note_move_status", { planRef: planned.planRef })],
    ["apply", await t.server.call("obsidian_note_move_apply", { planRef: planned.planRef, idempotencyKey: key })]]) {
    assert.equal(answer.error?.details?.reasonCode, "undo_plan_unavailable", `${label}: ${JSON.stringify(answer)}`);
    t.silent(answer, label);
  }
  assert.ok(t.vault.notes.has("Notes/A.md"));
  await other.close();
  await t.end();
};

// A closed note that links to any note of the undo would be rewritten: nothing moves, and it is not named.
sections["closed-neighbour"] = async () => {
  const t = await closedSetup("closed-neighbour");
  t.reset({ "Notes/A.md": "a\n", "Notes/B.md": "b\n" }, ["Notes", "Privé"]);
  await t.close();
  const key = randomUUID(), { planRef } = await t.server.call("obsidian_note_move_plan", { ...batch(["Notes/A.md", "Notes/A2.md"], ["Notes/B.md", "Notes/B2.md"]), idempotencyKey: key });
  assert.equal((await t.server.call("obsidian_note_move_apply", { planRef, idempotencyKey: key })).state, "done");
  const planned = await t.plan(planRef);
  // The undo moves B2 first, then A2: the closed note links to the second one only.
  t.vault.set("Privé/Journal.md", "[[A2]]\n");
  const refusal = await t.refused(planRef, "denied_folder");
  t.silent(refusal, "preview");
  // The same when it was written after the preview: the run stops there without naming it.
  const stopped = await t.apply(planned);
  assert.deepEqual([stopped.state, stopped.steps.map((step) => step.state), stopped.steps[1].reasonCode, stopped.steps[1].blockingPath], ["stopped", ["done", "refused", "pending", "pending"], "denied_folder", undefined], JSON.stringify(stopped));
  t.silent(stopped, "execution");
  assert.deepEqual([t.vault.notes.get("Privé/Journal.md"), t.vault.notes.has("Notes/A2.md")], ["[[A2]]\n", true]);
  await t.end();
};

// A closed note among two hundred that cite: refused as among two, without a name or a number.
sections["closed-crowded"] = async () => {
  const t = await closedSetup("closed-crowded");
  t.reset({ "Notes/A.md": "a\n", "Privé/Journal.md": "intime [[A]]\n", ...Object.fromEntries([...Array(150).keys()].map((i) => [`Notes/N${i}.md`, "[[A]]\n"])) }, ["Notes", "Privé"]);
  await t.close();
  const before = t.vault.bytes(), view = await t.server.call("obsidian_note_move_plan", { sourcePath: "Notes/A.md", destinationPath: "Notes/B.md", idempotencyKey: randomUUID() });
  assert.deepEqual([view.isError, view.error?.details?.reasonCode], [true, "denied_folder"], JSON.stringify(view));
  t.silent(view, "one move");
  // Identifiers and dates are drawn: they may hold these digits by chance.
  assert.doesNotMatch(JSON.stringify(view).replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|\b[0-9a-f]{12,}\b|\d{4}-\d\d-\d\dT[\d:.]+Z/giu, "*"), /15[01]/u);
  assert.deepEqual(t.vault.bytes(), before);
  await t.end();
};

// A closed index too large to follow reads like any closed note that cites. An open one with a link to a closed note is refused too, as a short note is.
sections["closed-large-index"] = async () => {
  const t = await closedSetup("closed-large-index"), long = (links, other) => `[[A]]\n${`[[${other}]]\n`.repeat(links - 1)}`;
  for (const [links, closed] of [[2001, true], [3, true], [2000, false]]) {
    t.reset({ "Notes/A.md": "a\n", "Notes/c.md": "c\n", "Privé/Journal.md": closed ? long(links, "c") : "intime\n", ...(closed ? {} : { "Notes/Index.md": long(links, "Journal") }) }, ["Notes", "Privé"]);
    await t.close();
    const before = t.vault.bytes(), plan = await t.server.call("obsidian_note_move_plan", { sourcePath: "Notes/A.md", destinationPath: "Notes/B.md", idempotencyKey: randomUUID() });
    t.silent(plan, `${links}`);
    assert.deepEqual([plan.error?.details?.reasonCode, plan.error?.details?.blockingPath, t.vault.bytes()], ["denied_folder", undefined, before], JSON.stringify(plan));
  }
  // Nothing closed is concerned: the true reason, and the index that stops the move.
  for (const other of ["c", "Journal"]) {
    t.reset({ "Notes/A.md": "a\n", "Notes/c.md": "c\n", "Privé/Journal.md": "intime\n", "Notes/Index.md": long(2001, "c") + `[[${other}]]\n` }, ["Notes", "Privé"]);
    const plan = await t.server.call("obsidian_note_move_plan", { sourcePath: "Notes/A.md", destinationPath: "Notes/B.md", idempotencyKey: randomUUID() });
    t.silent(plan, other);
    assert.deepEqual([plan.error?.details?.reasonCode, plan.error?.details?.blockingPath], other === "c" ? ["move_reference_limit", "Notes/Index.md"] : ["denied_folder", undefined], JSON.stringify(plan));
  }
  await t.end();
};

// The rule of closed notes is the same whatever the number of notes: what the plan does not keep is checked before it is given.
sections["closed-short"] = async () => {
  const t = await closedSetup("closed-short"), plan = (to) => t.server.call("obsidian_note_move_plan", { sourcePath: "Notes/A.md", destinationPath: to, idempotencyKey: randomUUID() });
  const notes = (count) => ({ "Notes/A.md": "a\n", ...Object.fromEntries([...Array(count).keys()].map((i) => [`Notes/N${i}.md`, "[[A]]\n"])) });
  await t.close();
  for (const count of [15, 16, 17, 40]) {
    // The name of a closed note, which an open note cites by its name alone: Obsidian would write its whole path there.
    t.reset({ ...notes(count), "Notes/Curieux.md": "[[Journal]]\n", "Privé/RH/Journal.md": "intime\n" }, ["Notes", "Privé"]);
    const before = t.vault.bytes(), taken = await plan("Notes/Journal.md");
    assert.deepEqual([taken.error?.details?.reasonCode, t.vault.bytes()], ["denied_folder", before], `${count}: ${JSON.stringify(taken)}`);
    assert.doesNotMatch(JSON.stringify(taken), /Priv|intime|RH/u);
    // A closed note that cites one of them, once or twice, or that one of them cites: never a digest that tells it.
    const seen = [];
    for (const [cited, closed] of [["[[A]]\n", "intime\n"], ["[[A]]\n", undefined], ["[[A]]\n", "[[N3]]\n"], ["[[A]]\n", "[[N3]] [[N3]]\n"], ["[[A]] [[Journal]]\n", "intime\n"]]) {
      t.reset({ ...notes(count), "Notes/N3.md": cited, ...(closed ? { "Privé/Journal.md": closed } : {}) }, ["Notes", "Privé"]);
      const view = await plan("Notes/B.md");
      t.silent(view, `${count}`);
      seen.push(view.error?.details?.reasonCode ?? [view.expectedGraphDigest, view.planDigest, view.beforeProof, view.affectedPaths, view.affectedPathsTotal]);
    }
    assert.ok(Array.isArray(seen[0]));
    assert.deepEqual(seen.slice(1), [seen[0], "denied_folder", "denied_folder", "denied_folder"], `${count}`);
    // A Bridge that does not give these paths: nothing can be checked, so nothing is planned.
    t.vault.hidesLinked = true;
    t.reset(notes(count), ["Notes", "Privé"]);
    assert.equal((await plan("Notes/B.md")).error?.details?.reasonCode, count > 16 ? "denied_folder" : undefined);
    t.vault.hidesLinked = false;
  }
  await t.end();
};

// Too many files cite the note: with a closed one among them, the answer is the same as for one closed note, whatever the total.
sections["closed-count"] = async () => {
  const t = await closedSetup("closed-count"), plan = (family, args) => t.server.call(`${family}_plan`, { ...args, idempotencyKey: randomUUID() });
  await t.close();
  for (const [open, closed, expected] of [[150, 40, "denied_folder"], [150, 60, "denied_folder"], [200, 1, "denied_folder"], [201, 0, "move_neighborhood_limit"], [1001, 0, "denied_folder"]]) {
    t.reset({ "Notes/A.md": "a\n", ...Object.fromEntries([...Array(open).keys()].map((i) => [`Notes/N${i}.md`, "[[A]]\n"])),
      ...Object.fromEntries([...Array(closed).keys()].map((i) => [`Privé/P${i}.md`, "[[A]]\n"])) }, ["Notes", "Privé"]);
    const view = await plan("obsidian_note_move", { sourcePath: "Notes/A.md", destinationPath: "Notes/B.md" });
    assert.equal(view.error?.details?.reasonCode, expected, `${open} and ${closed}: ${JSON.stringify(view)}`);
    t.silent(view, `${open} and ${closed}`);
  }
  await t.end();
};

// A closed note waits for a name: one move leaves it alone, a batch that gives the name twice would have it rewritten.
sections["closed-waiting"] = async () => {
  const t = await closedSetup("closed-waiting"), notes = { "Notes/A.md": "a\n", "Notes/B.md": "b\n", "Privé/Journal.md": "intime [[N]]\n" };
  t.vault.maxNeighbors = undefined; // Sixteen is enough to see where the limit falls.
  t.reset(notes, ["Notes", "Notes/X", "Notes/Y", "Privé"]);
  await t.close();
  const twice = await t.server.call("obsidian_note_move_plan", { ...batch(["Notes/A.md", "Notes/X/N.md"], ["Notes/B.md", "Notes/Y/N.md"]), idempotencyKey: randomUUID() });
  assert.deepEqual([twice.error?.details?.reasonCode, twice.error?.details?.items?.map((item) => [item.index, item.reasonCode])], ["move_batch_refused", [[1, "denied_folder"]]], JSON.stringify(twice));
  t.silent(twice, "batch");
  // A plan moves nothing, so it must not tell that a closed note has a link to the name it is asked about: the same answer, whole, with and without that note.
  for (const seen of [0, 16, 17]) for (const input of [{ sourcePath: "Notes/A.md", destinationPath: "Notes/N.md" }, batch(["Notes/B.md", "Notes/X/B.md"], ["Notes/A.md", "Notes/N.md"])]) {
    const open = { "Notes/A.md": "a\n", "Notes/B.md": "b\n", ...Object.fromEntries([...Array(seen).keys()].map((i) => [`Notes/W${i}.md`, "[[N]]\n"])) }, answers = [];
    for (const text of ["intime [[N]]\n", "intime\n", undefined]) {
      t.reset({ ...open, ...(text ? { "Privé/Journal.md": text } : {}) }, ["Notes", "Notes/X", "Notes/Y", "Privé"]);
      const view = await t.server.call("obsidian_note_move_plan", { ...input, idempotencyKey: randomUUID() });
      assert.deepEqual([view.isError, view.warnings?.map((item) => item.reasonCode)], [false, seen > 16 ? ["move_neighborhood_limit"] : undefined], JSON.stringify(view));
      answers.push(JSON.stringify(view).replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|\d{4}-\d\d-\d\dT[\d:.]+Z/gu, "*").replace(/("(?:admittedAt|updatedAt|createdAt|expiresAt)":)\d+/gu, "$1*"));
    }
    assert.deepEqual(answers.slice(1), [answers[0], answers[0]], `${seen} open notes`);
  }
  t.reset(notes, ["Notes", "Notes/X", "Notes/Y", "Privé"]);
  const single = await t.server.write("obsidian_note_move", { sourcePath: "Notes/A.md", destinationPath: "Notes/N.md" });
  assert.equal(single.outcome, "committed");
  t.silent(single, "one move");
  assert.deepEqual(t.vault.bytes(), { "Notes/B.md": "b\n", "Notes/N.md": "a\n", "Privé/Journal.md": "intime [[N]]\n" });
  t.silent(await t.refused(single.planRef, "denied_folder"), "undo");
  // Written once both notes had left that name: the undo would give it to the two of them again.
  t.reset({ "Notes/X/N.md": "a\n", "Notes/Y/N.md": "b\n" }, ["Privé"]);
  const key = randomUUID(), { planRef } = await t.server.call("obsidian_note_move_plan", { ...batch(["Notes/X/N.md", "Notes/A.md"], ["Notes/Y/N.md", "Notes/B.md"]), idempotencyKey: key });
  assert.equal((await t.server.call("obsidian_note_move_apply", { planRef, idempotencyKey: key })).state, "done");
  t.vault.set("Privé/Journal.md", "intime [[N]]\n");
  t.silent(await t.refused(planRef, "denied_folder"), "undo of a batch");
  await t.end();
};

// The Bridge names the file that stands in the way of a move: not when it is closed, neither for one note nor for a batch.
sections["closed-blocking"] = async () => {
  const t = await closedSetup("closed-blocking"), route = t.vault.route.bind(t.vault);
  let blocking;
  t.vault.route = (method, url, body) => {
    if (blocking && url.pathname.endsWith("/native-note-move/preflight") && body.sourcePath === "Notes/A.md")
      throw Object.assign(new Error("x"), { status: 409, code: "native_move_rejected", reasonCode: "note_being_edited", blockingPath: blocking });
    return route(method, url, body);
  };
  t.reset({ "Notes/A.md": "a\n", "Notes/B.md": "b\n", "Notes/C.md": "c\n" }, ["Notes", "Privé"]);
  await t.close();
  const one = { sourcePath: "Notes/A.md", destinationPath: "Notes/A2.md" }, two = batch(["Notes/A.md", "Notes/A2.md"], ["Notes/B.md", "Notes/B2.md"]);
  const ask = (args) => t.server.call("obsidian_note_move_plan", { ...args, idempotencyKey: randomUUID() });
  blocking = "Notes/C.md";
  assert.equal((await ask(two)).error.details.items[0].blockingPath, "Notes/C.md", "an open file is still named");
  blocking = "Privé/Journal.md";
  const single = await ask(one), several = await ask(two);
  assert.equal(single.error.details.reasonCode, "denied_folder", JSON.stringify(single));
  assert.deepEqual([several.error.details.reasonCode, several.error.details.items], ["move_batch_refused", [{ index: 0, reasonCode: "denied_folder" }]], JSON.stringify(several));
  for (const answer of [single, several]) t.silent(answer, "blockingPath");
  // The same during the execution, after a plan that nothing stopped.
  blocking = undefined;
  const key = randomUUID(), plan = await t.server.call("obsidian_note_move_plan", { ...two, idempotencyKey: key });
  blocking = "Privé/Journal.md";
  const stopped = await t.server.call("obsidian_note_move_apply", { planRef: plan.planRef, idempotencyKey: key });
  assert.deepEqual([stopped.state, stopped.steps?.[0].reasonCode, stopped.steps?.[0].blockingPath], ["stopped", "denied_folder", undefined], JSON.stringify(stopped));
  t.silent(stopped, "stopped batch");
  // Stopped by another server, which sees everything and wrote the path down.
  blocking = undefined;
  const other = await startServer(t.vault, { name: t.name }), otherKey = randomUUID();
  const shared = await other.call("obsidian_note_move_plan", { ...two, idempotencyKey: otherKey });
  blocking = "Privé/Journal.md";
  const told = await other.call("obsidian_note_move_apply", { planRef: shared.planRef, idempotencyKey: otherKey });
  assert.equal(told.steps[0].blockingPath, "Privé/Journal.md", JSON.stringify(told));
  const seen = await t.server.call("obsidian_note_move_status", { planRef: shared.planRef });
  assert.deepEqual([seen.state, seen.steps?.[0].reasonCode, seen.steps?.[0].blockingPath], ["stopped", "move_note_being_edited", undefined], JSON.stringify(seen));
  t.silent(seen, "batch of another server");
  await other.close();
  await t.end();
};

// Giving a deleted note back creates it: Templater could run what it holds, with access to the closed notes.
sections["closed-template"] = async () => {
  const t = await closedSetup("closed-template"), code = "avant <% tp.file.include('[[Journal]]') %>\n";
  t.reset({ "Notes/Modèle.md": code, "Notes/Autre.md": code, "Notes/Simple.md": "texte\n" }, ["Notes", "Privé"]);
  const gone = {};
  for (const name of ["Modèle", "Autre", "Simple"]) gone[name] = await t.server.write("obsidian_note_delete", { path: `Notes/${name}.md`, acknowledgeBacklinks: false });
  // Planned while nothing was closed, executed after.
  const before = await t.plan(gone.Autre.planRef);
  assert.equal(before.state, "planned", JSON.stringify(before));
  await t.close();
  const refusal = await t.refused(gone.Modèle.planRef, "denied_folders_template_code");
  assert.match(refusal.message, /Templater/u);
  const stopped = await t.apply(before);
  assert.deepEqual([stopped.state, stopped.steps?.[0].reasonCode, t.vault.notes.has("Notes/Autre.md")], ["stopped", "denied_folders_template_code", false], JSON.stringify(stopped));
  await t.undo(gone.Simple.planRef);
  assert.equal(t.vault.notes.get("Notes/Simple.md"), "texte\n");
  // Nothing closed: given back as it was.
  await t.server.close();
  await t.start();
  await t.undo(gone.Modèle.planRef);
  assert.equal(t.vault.notes.get("Notes/Modèle.md"), code);
  await t.end();
};

// The links of an open note are still resolved by Obsidian: a citing note comes back to the byte.
sections["closed-links"] = async () => {
  const t = await closedSetup("closed-links");
  t.reset({ "Notes/A.md": "a\n", "Notes/Lien.md": "voir [[A]] et [[Journal]]\n", "Privé/Journal.md": "phrase intime\n" }, ["Notes", "Privé"]);
  await t.close();
  const before = t.vault.bytes(), moved = await t.server.call("obsidian_note_move_plan", { sourcePath: "Notes/A.md", destinationPath: "Notes/Autre nom.md", idempotencyKey: randomUUID() });
  assert.equal(moved.error?.details?.reasonCode, "denied_folder", "the citing note names a closed one: this move is refused");
  t.silent(moved, "citing note");
  t.vault.set("Notes/Lien.md", "voir [[A]]\n");
  before["Notes/Lien.md"] = "voir [[A]]\n";
  const again = await t.server.write("obsidian_note_move", { sourcePath: "Notes/A.md", destinationPath: "Notes/Autre nom.md" });
  t.vault.linkFormat = "absolute"; // Obsidian will repair the link in another spelling.
  const view = await t.undo(again.planRef);
  assert.deepEqual([view.exactNotes, view.linksRepairedOnly], [2, []], JSON.stringify(view));
  assert.deepEqual(t.vault.bytes(), before);
  await t.end();

  // What the guard hands over: a target in the folder reads like no target at all, and a closed note is not asked about.
  const ask = `import { configureDeniedFolders } from "./dist/services/deniedFolders.js";
    import { guardObsidianRequest as guard } from "./dist/services/deniedFoldersRest.js";
    configureDeniedFolders(process.env.OBSIDIAN_DENIED_FOLDERS, process.env.OBSIDIAN_VAULT);
    const url = "/extensions/obsidian-atomic-write-bridge/notes/links/resolve";
    const send = async () => ({ contractVersion: 1, targets: ["Notes/A.md", "Privé/Journal.md", null] });
    const one = await guard({ method: "POST", url, data: { path: "Notes/Lien.md", links: [] } }, send);
    const other = await guard({ method: "POST", url, data: { path: "Privé/Journal.md", links: [] } }, send).catch((error) => error.details.reasonCode);
    console.log(JSON.stringify([one.targets, other]));`;
  const said = execFileSync(process.execPath, ["--input-type=module", "-e", ask], { encoding: "utf8", windowsHide: true,
    env: { ...process.env, ...t.shut, OBSIDIAN_API_KEY: "fixture-key", OBSIDIAN_BASE_URL: "http://127.0.0.1:1" } });
  assert.deepEqual(JSON.parse(said.trim().split("\n").at(-1)), [["Notes/A.md", null, null], "denied_folder"]);
};

// A damaged file may hold texts that cannot be found again: with a folder closed it leaves at the start, and the loss is still told.
sections["closed-damaged"] = async () => {
  Object.assign(process.env, { OBSIDIAN_API_KEY: "fixture-key", OBSIDIAN_BASE_URL: "http://127.0.0.1:1" });
  const { UndoRecorder } = await import("../dist/services/operations/undoRecorder.js");
  let now = Date.now();
  const options = { retentionDays: 30, maxBytes: 1e9, now: () => now }, denied = (note) => note.startsWith("Privé/");
  const make = (name) => {
    const file = `${isolatedStateDirectory}/closed-${name}-${process.pid}.sqlite`, recorder = new UndoRecorder(file, options);
    for (let i = 0; i < 40; i++) recorder.prepare({ operationId: randomUUID(), changeRef: `r${i}`, kind: "edit", tool: "t", path: "Privé/Journal.md", bindingFingerprint: "b", dateKeys: [] },
      [{ path: "Privé/Journal.md", text: `phrase intime ${randomBytes(200).toString("hex")}`, role: "self" }]);
    recorder.close();
    damage(file);
    for (const suffix of ["-wal", "-shm"]) writeFileSync(file + suffix, "");
    return file;
  };
  const left = (file) => ["", "-wal", "-shm"].filter((suffix) => existsSync(file + suffix));

  const usual = make("open"), open = new UndoRecorder(usual, options);
  assert.ok(left(usual).includes(""), "without a closed folder, the damaged file stays for its time");
  open.close();
  const file = make("shut"), shut = new UndoRecorder(file, options, denied, true);
  assert.deepEqual([left(file), existsSync(`${file}.r2`)], [[], true]);
  assert.equal(shut.store.earlierLost, true, "the loss is told although the file is gone");
  shut.close();
  const next = new UndoRecorder(file, options, denied, true);
  assert.deepEqual([next.store.earlierLost, existsSync(`${file}.r2`)], [true, true], "and after a restart");
  now += 31 * 86_400_000;
  next.store.purgeIfDue();
  assert.equal(next.store.earlierLost, false, "until every change of that time is too old anyway");
  next.close();

  // Another server holds the file. Today again: one past its time would leave at once, where an open file can be erased.
  now = Date.now();
  // Windows refuses to erase it: the hourly purge does it later.
  const held = make("held"), holder = new DatabaseSync(held, { readOnly: true });
  const waiting = new UndoRecorder(held, options, denied, true);
  if (process.platform === "win32") assert.ok(left(held).includes(""), "held");
  assert.equal(waiting.store.earlierLost, true);
  holder.close();
  now += 61 * 60 * 1000;
  waiting.store.purgeIfDue();
  assert.deepEqual(left(held), []);
  assert.equal(waiting.store.earlierLost, true);
  waiting.close();
};

for (const name of wanted.length ? wanted : Object.keys(sections)) {
  const started = Date.now();
  await sections[name]();
  console.log(`PASS undo ${name} (${((Date.now() - started) / 1000).toFixed(1)} s)`);
}
// A call cut by a kill keeps its 60 s timer: do not wait for it.
process.exit(process.exitCode ?? 0);
