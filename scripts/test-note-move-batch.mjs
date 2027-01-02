// Several notes moved behind one plan, on a disposable vault: `node scripts/test-note-move-batch.mjs [section...]`.
// Sections: together-shortest, together-absolute, together-relative, stopped, cut-server-before-1 to -4, cut-server-after-1 to -4, cut-obsidian, order, refused, dates, links, changed, added, same-name, header-moved, long-path, unfinished, taken-back, disk-full, damaged, edited-after-cut, said-twice. Each starts its own server.
import { damage } from "./test-support/damaged-database.mjs";
import { isolatedStateDirectory } from "./test-support/isolated-state.mjs";
import { startServer, UndoVault } from "./test-support/undo-vault.mjs";
import { EffectFence } from "../plugins/obsidian-atomic-write-bridge/src/effectFence.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";

const wanted = process.argv.slice(2);
const sections = {};
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const TEN = [...Array(10).keys()].map((i) => i + 1), FOUR = TEN.slice(0, 4);
const from = (i) => `Vrac/Note ${i}.md`, to = (i) => `Projets/Rangé/2026 Note ${i}.md`;
const moves = (numbers = TEN) => numbers.map((i) => ({ sourcePath: from(i), destinationPath: to(i) }));
/** Ten notes that link to each other in every way, and a page that cites them all. */
const linked = () => ({
  ...Object.fromEntries(TEN.map((i) => [from(i),
    `\uFEFF---\r\nn: ${i}\r\n---\r\ntexte ${i} [[Note ${i % 10 + 1}]] [[Vrac/Note ${(i + 4) % 10 + 1}|x]] [[Note ${(i + 2) % 10 + 1}#Partie|y]] [[Note ${i}]]\r\nfin ${i}`])),
  "Hub.md": TEN.map((i) => `- [[Note ${i}]]`).join("\n") + "\nfin\n", "Autre.md": "rien\n",
});
const withoutLinks = (text) => text.replace(/\[\[[^\]]*\]\]/gu, "[[]]");

async function setup(name, env) {
  const vault = await new UndoVault().listen();
  const t = { vault, name: `batch-${name}-${process.pid}` };
  t.start = async (more) => (t.server = await startServer(vault, { name: t.name, env: { ...env, ...more } }));
  await t.start();
  t.reset = (notes, folders = []) => {
    Object.assign(vault, { trash: [], effects: [], before: undefined, after: undefined, dates: undefined, linkFormat: "shortest", createsFolders: true,
      folders: new Set(["", ...folders]), allow: { edit: true, create: true, move: true, delete: true } });
    vault.notes.clear();
    for (const [note, text] of Object.entries(notes)) vault.set(note, text);
  };
  t.plan = async (lines, key = randomUUID()) => {
    const effects = vault.effects.length, plan = await t.server.call("obsidian_note_move_plan", { moves: lines, idempotencyKey: key });
    assert.equal(vault.effects.length, effects, "a plan writes nothing");
    return Object.assign(plan, { key });
  };
  t.planned = async (lines, key) => {
    const plan = await t.plan(lines, key);
    assert.equal(plan.isError, false, JSON.stringify(plan));
    return plan;
  };
  t.apply = (plan) => t.server.call("obsidian_note_move_apply", { planRef: plan.planRef, idempotencyKey: plan.key });
  t.status = (plan) => t.server.call("obsidian_note_move_status", { planRef: plan.planRef });
  t.undoPlan = async (changeRef, key = randomUUID()) => Object.assign(await t.server.call("obsidian_undo_plan", { changeRef, idempotencyKey: key }), { key });
  t.undo = async (changeRef) => {
    const plan = await t.undoPlan(changeRef);
    assert.equal(plan.isError, false, JSON.stringify(plan));
    const view = await t.server.call("obsidian_undo_apply", { planRef: plan.planRef, idempotencyKey: plan.key });
    assert.equal(view.state, "done", JSON.stringify(view));
    return Object.assign(view, { warnings: plan.warnings });
  };
  /** The same call, again until everything is done. */
  t.finish = async (plan, label) => {
    let view = await t.apply(plan);
    for (let turn = 0; view.state !== "done" && turn < 40; turn++) { await wait(200); view = await t.apply(plan); }
    assert.equal(view.state, "done", `${label}: ${JSON.stringify(view)}`);
    return view;
  };
  /** Every note is where it should be with its text, and every link leads to the note it led to. */
  t.tidy = (before, lines, label = "") => {
    const now = new Map(lines.map((line) => [line.sourcePath, line.destinationPath])), at = (note) => now.get(note) ?? note;
    assert.deepEqual([...vault.notes.keys()].sort(), Object.keys(before).map(at).sort(), label);
    for (const [note, text] of Object.entries(before)) assert.equal(withoutLinks(vault.notes.get(at(note))), withoutLinks(text), `${label} ${note}`);
    const targets = t.targets(before);
    for (const note of Object.keys(before)) assert.deepEqual(vault.links(at(note)).map((link) => link.to), targets[note].map((target) => target && at(target)), `${label} links of ${note}`);
  };
  t.targets = (notes) => {
    const other = new UndoVault();
    for (const [note, text] of Object.entries(notes)) other.set(note, text);
    return Object.fromEntries(Object.keys(notes).map((note) => [note, other.links(note).map((link) => link.to)]));
  };
  t.moved = () => vault.effects.filter((effect) => effect.route === "/native-note-move/apply").map((effect) => effect.body.sourcePath);
  t.end = async () => { await t.server.close(); await vault.close(); };
  return t;
}
const states = (view) => view.steps?.map((step) => step.state);
const repeat = (state, count) => Array(count).fill(state);

// --- 12. Ten linked notes into a missing folder: one plan, no broken link, back to the byte -------------------------------
for (const format of ["shortest", "absolute", "relative"]) sections[`together-${format}`] = async () => {
  const t = await setup(`together-${format}`);
  t.reset(linked());
  t.vault.linkFormat = format;
  const before = t.vault.bytes(), plan = await t.planned(moves());
  assert.deepEqual([plan.state, plan.foldersToCreate, plan.nextAction], ["planned", ["Projets", "Projets/Rangé"], "apply"]);
  assert.deepEqual([...plan.affectedPaths].sort(), [...TEN.map(from), ...TEN.map(to), "Hub.md"].sort());
  assert.deepEqual(plan.steps.map((step) => [step.path, step.newPath]), TEN.map((i) => [from(i), to(i)]));
  assert.deepEqual(t.vault.bytes(), before);
  const view = await t.apply(plan);
  assert.deepEqual([view.state, view.nextAction, states(view)], ["done", "none", repeat("done", 10)], JSON.stringify(view));
  t.tidy(before, moves(), format);
  // Said again, the same request writes nothing and tells the same.
  const effects = t.vault.effects.length, after = t.vault.bytes();
  assert.deepEqual((await t.apply(plan)).steps, view.steps);
  assert.deepEqual((await t.plan(moves(), plan.key)).state, "done");
  assert.deepEqual((await t.status(plan)).steps, view.steps);
  assert.equal(t.vault.effects.length, effects);

  const back = await t.undo(plan.planRef);
  assert.deepEqual(t.vault.bytes(), before, `${format}: every note, to the byte`);
  assert.deepEqual([back.exactNotes, back.linksRepairedOnly, back.warnings], [11, [], [{ code: "created_folders_stay", paths: ["Projets", "Projets/Rangé"] }]]);
  // Taken back, the batch cannot be finished by mistake; the undo itself can be undone.
  assert.equal((await t.apply(plan)).error.details.reasonCode, "undo_already_undone");
  assert.equal((await t.undoPlan(view.steps[2].planRef)).error.details.reasonCode, "undo_already_undone");
  await t.undo(back.planRef);
  assert.deepEqual(t.vault.bytes(), after, `${format}: and forth again`);
  const listed = await t.server.call("obsidian_undo_status", {});
  assert.ok(listed.changes.some((change) => change.kind === "moves" && change.tool === "obsidian_note_move" && change.noteCount === 10), JSON.stringify(listed.changes));
  await t.end();
};

// "Undo that", said twice after a batch: like any undo, the undo of a batch is not proposed. It stays one explicit call away.
sections["said-twice"] = async () => {
  const t = await setup("said-twice"), next = async () => (await t.server.call("obsidian_undo_status", {})).nextAction;
  t.reset(linked());
  const before = t.vault.bytes(), plan = await t.planned(moves());
  assert.equal((await t.apply(plan)).state, "done");
  const after = t.vault.bytes();
  assert.equal(await next(), "obsidian_undo_plan");
  const back = await t.undo(plan.planRef);
  assert.deepEqual(t.vault.bytes(), before);
  assert.equal(await next(), "ask_person");
  await t.undo(back.planRef);
  assert.deepEqual(t.vault.bytes(), after);
  await t.end();
};

// --- 13. The sixth is blocked: what is done is said exactly; then finish, or take back -------------------------------------
sections.stopped = async () => {
  const t = await setup("stopped");
  const block = async () => {
    t.reset(linked());
    const before = t.vault.bytes(), plan = await t.planned(moves());
    t.vault.before = (route, body) => { if (body.sourcePath === from(5)) t.vault.set(to(6), "écrite par quelqu'un\n"); };
    const view = await t.apply(plan);
    assert.deepEqual([view.state, view.nextAction, states(view)], ["stopped", "apply", [...repeat("done", 5), "refused", ...repeat("pending", 4)]], JSON.stringify(view));
    assert.equal(view.steps[5].reasonCode, "move_destination_not_free");
    assert.equal(t.vault.notes.get(to(6)), "écrite par quelqu'un\n", "nothing is overwritten");
    assert.deepEqual((await t.status(plan)).steps, view.steps);
    t.vault.before = undefined;
    t.tidy({ ...before, [to(6)]: "écrite par quelqu'un\n" }, moves([1, 2, 3, 4, 5]));
    return { before, plan };
  };
  // Still blocked: calling again changes nothing. Freed: the same call finishes, without redoing the first five.
  const first = await block(), stuck = t.vault.bytes();
  assert.equal((await t.apply(first.plan)).state, "stopped");
  assert.deepEqual(t.vault.bytes(), stuck);
  t.vault.notes.delete(to(6));
  assert.equal((await t.apply(first.plan)).state, "done");
  t.tidy(first.before, moves());
  assert.deepEqual(t.moved(), TEN.map(from));

  // Another batch, taken back halfway: the five come back to the byte and the note in the way stays.
  const second = await block();
  assert.equal((await t.undo(second.plan.planRef)).exactNotes, 11);
  assert.deepEqual(t.vault.bytes(), Object.fromEntries(Object.entries({ ...second.before, [to(6)]: "écrite par quelqu'un\n" }).sort()));
  assert.equal((await t.apply(second.plan)).error.details.reasonCode, "undo_already_undone");
  await t.end();
};

// --- 14. A cut around every step: the same call finishes, and no note moves twice -----------------------------------------
for (const when of ["before", "after"]) for (const [index] of FOUR.entries()) sections[`cut-server-${when}-${index + 1}`] = async () => {
  const t = await setup(`cut-${when}-${index}`);
  t.reset(linked());
  const label = `server killed ${when} step ${index}`, before = t.vault.bytes(), plan = await t.planned(moves(FOUR));
  let seen = 0;
  const reached = new Promise((resolve) => {
    t.vault[when] = async (route) => {
      if (route !== "/native-note-move/apply" || seen++ !== index) return undefined;
      await t.server.kill();
      resolve();
      return "drop";
    };
  });
  t.apply(plan).catch(() => {});
  await reached;
  await t.start();
  // The dead server holds the run until its lease ends: nobody else executes it meanwhile, nor takes it back.
  const file = new DatabaseSync(t.server.undoFile);
  file.prepare("UPDATE runs SET lease_until = ? WHERE lease_until > 0").run(Date.now() + 3_600_000);
  assert.equal((await t.apply(plan)).state, "in_progress", label);
  assert.equal((await t.undoPlan(plan.planRef)).error.details.reasonCode, "undo_origin_uncertain", label);
  file.exec("UPDATE runs SET lease_until = 0"); file.close();
  // So does the move it had started, under the lease of its own family.
  const journal = new DatabaseSync(t.server.journal);
  journal.exec("UPDATE obsidian_note_replace_runtime_leases SET expires_at = '2020-01-01T00:00:00.000Z' WHERE heartbeat_at = (SELECT min(heartbeat_at) FROM obsidian_note_replace_runtime_leases)");
  journal.close();
  const known = await t.status(plan);
  assert.deepEqual(states(known).slice(0, index), repeat("done", index), label);
  assert.deepEqual(states(known).slice(index + 1), repeat("pending", 3 - index), label);
  await t.finish(plan, label);
  t.tidy(before, moves(FOUR), label);
  assert.deepEqual(t.moved(), FOUR.map(from), `${label}: each note moved once`);
  if (index === 2) { await t.undo(plan.planRef); assert.deepEqual(t.vault.bytes(), before, `${label}: back to the byte`); }
  await t.end();
};
sections["cut-obsidian"] = async () => {
  const t = await setup("cut-obsidian");
  for (const when of ["before", "after"]) for (const [index] of FOUR.entries()) {
    t.reset(linked());
    const label = `Obsidian closed ${when} step ${index}`, before = t.vault.bytes(), plan = await t.planned(moves(FOUR));
    const route = t.vault.route;
    let seen = 0, closed = false;
    t.vault.route = function (...args) { return closed ? "drop" : route.apply(this, args); };
    t.vault[when] = (path) => {
      if (path !== "/native-note-move/apply" || seen++ !== index) return undefined;
      closed = true;
      return "drop";
    };
    const cut = await t.apply(plan);
    assert.ok(["uncertain", "stopped"].includes(cut.state), `${label}: ${JSON.stringify(cut)}`);
    assert.deepEqual(states(cut).slice(0, index), repeat("done", index), label);
    assert.notEqual(states(cut)[index], "done", `${label}: an unproven move is not announced`);
    // Opened again: it has forgotten its receipts, only the notes can answer.
    closed = false; t.vault.route = route; t.vault.receipts.clear(); t.vault.fence = new EffectFence({ requireFence: () => false });
    await t.finish(plan, label);
    t.tidy(before, moves(FOUR), label);
    assert.deepEqual(t.moved(), FOUR.map(from), `${label}: each note moved once`);
    // Done is done: the note that answered for its lost receipt goes back with the others, or alone.
    const last = when === "after" && index === 3 ? (await t.status(plan)).steps[3] : undefined;
    if (last) { await t.undo(last.planRef); assert.ok(t.vault.notes.has(from(4)) && !t.vault.notes.has(to(4)), label); }
    await t.undo(plan.planRef);
    assert.deepEqual(t.vault.bytes(), before, `${label}: back to the byte`);
  }
  await t.end();
};

// --- 15. Chains, a neighbour common to all, one taken back alone, then the rest -------------------------------------------
sections.order = async () => {
  const t = await setup("order");
  const chain = [{ sourcePath: "A.md", destinationPath: "B.md" }, { sourcePath: "B.md", destinationPath: "C.md" }, { sourcePath: "C.md", destinationPath: "D/C.md" }];
  const notes = { "A.md": "a [[B]] [[C]]\n", "B.md": "b [[C]] [[A]]\n", "C.md": "c [[A]] [[B#x]]\n", "Hub.md": "[[A]] [[B]] [[C]]\n" };
  t.reset(notes);
  const before = t.vault.bytes(), plan = await t.planned(chain);
  assert.deepEqual(plan.steps.map((step) => step.path), ["C.md", "B.md", "A.md"], "each destination is freed first");
  assert.equal((await t.apply(plan)).state, "done");
  assert.deepEqual(Object.fromEntries([...t.vault.notes].map(([note, text]) => [note, text[0]])), { "D/C.md": "c", "C.md": "b", "B.md": "a", "Hub.md": "[" });
  assert.deepEqual(t.vault.links("Hub.md").map((link) => link.to), ["B.md", "C.md", "D/C.md"]);
  await t.undo(plan.planRef);
  assert.deepEqual(t.vault.bytes(), before, "the chain comes back to the byte");

  // The third alone, then the whole: what is already back is left alone.
  t.reset(linked());
  const ten = t.vault.bytes(), batch = await t.planned(moves()), done = await t.apply(batch);
  await t.undo(done.steps[2].planRef);
  t.tidy(ten, moves(TEN.filter((i) => i !== 3)), "third alone");
  const rest = await t.undo(batch.planRef);
  assert.equal(rest.steps.filter((step) => step.action === "move").length, 9);
  assert.deepEqual([...t.vault.notes.keys()].sort(), Object.keys(ten).sort());
  t.tidy(ten, [], "then the rest");
  for (const [note, text] of Object.entries(ten)) assert.ok(t.vault.notes.get(note) === text || rest.linksRepairedOnly.includes(note), `${note} is exact, or announced`);

  // The folder it left was deleted since: the way back creates it again.
  t.reset({ "Ancien/A.md": "a\n", "Hub.md": "[[Ancien/A]]\n" });
  const alone = t.vault.bytes(), one = await t.server.write("obsidian_note_move", { sourcePath: "Ancien/A.md", destinationPath: "Neuf/A.md" });
  assert.deepEqual(one.foldersToCreate, ["Neuf"]);
  t.vault.folders.delete("Ancien");
  await t.undo(one.planRef);
  assert.deepEqual(t.vault.bytes(), alone);

  // A note of the batch takes the name another one leaves. A third note of that name is cited by a short link, in the properties too:
  // Obsidian writes the citing note again, so it is announced, and undo gives back its comments and its `007`.
  t.reset({ "Loin/Fiche.md": "loin\n", "Tas/Fiche.md": "tas\n", "Autre.md": "autre\n",
    "Loin/Porte.md": '---\n# gardé\nprojet:   "[[Loin/Fiche]]" # aussi\nlien: "[[Fiche]]"\nnuméro: 007\n---\n[[Fiche]]\n' });
  const shared = t.vault.bytes(), swap = await t.planned([{ sourcePath: "Autre.md", destinationPath: "Tas/Fiche.md" }, { sourcePath: "Tas/Fiche.md", destinationPath: "Tas/Vieux.md" }]);
  assert.ok(swap.affectedPaths.includes("Loin/Porte.md"), JSON.stringify(swap.affectedPaths));
  assert.deepEqual(swap.foldersToCreate, [], "the folder used to ask the question is not announced");
  assert.equal((await t.apply(swap)).state, "done");
  await t.undo(swap.planRef);
  assert.deepEqual(t.vault.bytes(), shared);
  // Nine notes cite the one that arrives, nine others the name it takes: too many, and said before the first note has moved.
  const nine = (name, link) => Object.fromEntries([...Array(9).keys()].map((i) => [`Loin/${name} ${i}.md`, `[[${link}]]\n`]));
  t.reset({ "Loin/Fiche.md": "loin\n", "Tas/Fiche.md": "tas\n", "Autre.md": "autre\n", ...nine("Nom", "Fiche"), ...nine("Cite", "Autre") });
  t.vault.maxNeighbors = undefined; // The limit of an older Bridge.
  const crowded = await t.plan([{ sourcePath: "Autre.md", destinationPath: "Tas/Fiche.md" }, { sourcePath: "Tas/Fiche.md", destinationPath: "Tas/Vieux.md" }]);
  t.vault.maxNeighbors = 200;
  assert.deepEqual(crowded.error?.details?.items?.map((item) => [item.index, item.reasonCode]), [[0, "move_neighborhood_limit"]], JSON.stringify(crowded));

  // A note written since keeps its new text.
  t.reset(linked());
  const written = await t.planned(moves());
  await t.apply(written);
  t.vault.notes.set("Hub.md", t.vault.notes.get("Hub.md") + "une phrase de la personne\n");
  t.vault.notes.set(to(4), t.vault.notes.get(to(4)) + " suite");
  const view = await t.undo(written.planRef);
  assert.deepEqual([...view.linksRepairedOnly].sort(), ["Hub.md", from(4)]);
  assert.match(t.vault.notes.get("Hub.md"), /une phrase de la personne\n$/u);
  assert.match(t.vault.notes.get(from(4)), / suite$/u);
  await t.end();
};

// --- A plan names every line at fault, and nothing moves ------------------------------------------------------------------
sections.refused = async () => {
  const t = await setup("refused");
  t.reset({ ...linked(), "A.md": "a\n", "B.md": "b\n", "Prise.md": "x\n" });
  const line = (sourcePath, destinationPath) => ({ sourcePath, destinationPath });
  const refused = async (lines, items) => {
    const bytes = t.vault.bytes(), plan = await t.plan(lines);
    assert.equal(plan.isError, true, JSON.stringify(plan));
    assert.deepEqual([plan.error.details.reasonCode, plan.error.details.mutationMayHaveApplied], ["move_batch_refused", false]);
    assert.deepEqual(plan.error.details.items.map((item) => [item.index, item.reasonCode]), items, JSON.stringify(plan));
    assert.ok(plan.error.details.items.every((item) => typeof item.hint === "string"), JSON.stringify(plan));
    assert.deepEqual(t.vault.bytes(), bytes);
  };
  await refused([line("A.md", "B.md"), line("B.md", "A.md"), line(from(1), to(1))], [[0, "move_batch_cycle"], [1, "move_batch_cycle"]]);
  await refused([line("A.md", "N/1.md"), line("A.md", "N/2.md"), line(from(1), "N/x.md"), line(from(2), "n/X.md")],
    [0, 1, 2, 3].map((index) => [index, "move_batch_duplicate"]));
  await refused([line("A.md", "Prise.md"), line(from(1), to(1)), line("Absente.md", "Ailleurs.md"), line("B.md", "b.md"), line(from(2), "N/a|b.md")],
    [[0, "move_destination_not_free"], [2, "move_metadata_unavailable"], [3, "move_same_or_case_only_path"], [4, "note_name_forbidden_character"]]);
  await refused([line("A.md", "Neuf/Sous/A.md"), line(from(1), to(1)), line("B.md", "neuf/B.md")], [[2, "move_destination_not_free"]]);

  const shape = async (args, reasonCode) => {
    const result = await t.server.call("obsidian_note_move_plan", { ...args, idempotencyKey: randomUUID() });
    assert.equal(result.isError, true, JSON.stringify(result));
    if (reasonCode) assert.equal(result.error.details.reasonCode, reasonCode, JSON.stringify(result));
  };
  await shape({ moves: moves(), sourcePath: "A.md", destinationPath: "Z.md" }, "move_input_ambiguous");
  await shape({ sourcePath: "A.md" }, "move_input_ambiguous");
  await shape({}, "move_input_ambiguous");
  await shape({ moves: moves([1]) });
  await shape({ moves: [...Array(26).keys()].map((i) => line(`S${i}.md`, `T${i}.md`)) });

  // One key, one batch.
  const plan = await t.planned(moves());
  assert.equal((await t.plan(moves([1, 2]), plan.key)).error.details.reasonCode, "undo_key_mismatch");
  assert.equal((await t.apply({ ...plan, key: randomUUID() })).error.details.reasonCode, "undo_key_mismatch");
  // The right to move is taken back: nothing moves, and the step says why.
  t.vault.allow.move = false;
  const stopped = await t.apply(plan);
  assert.deepEqual([stopped.state, stopped.steps[0].reasonCode, t.moved()], ["stopped", "move_bridge_grant_disabled", []]);
  const setting = (hint) => assert.match(hint ?? "", /not moved\. .*Settings → Community plugins → Optimike Atomic Write Bridge .*Paramètres → Modules complémentaires → .*“Allow note moves and renames” .*“Autoriser les déplacements natifs gouvernés”.* the same call again\./u);
  setting(stopped.steps[0].hint);
  assert.deepEqual(stopped.steps.slice(1).map((step) => step.hint), repeat(undefined, 9));
  // Refused at the plan: the same words as a single move, not a request to correct.
  const single = (await t.server.call("obsidian_note_move_plan", { sourcePath: from(1), destinationPath: "Seule.md", idempotencyKey: randomUUID() })).error, whole = (await t.plan(moves())).error;
  assert.equal(whole.details.reasonCode, "move_bridge_grant_disabled", JSON.stringify(whole));
  assert.deepEqual([whole.code, whole.message, whole.details.hint, whole.details.nextAction, whole.details.mutationMayHaveApplied], [single.code, single.message, single.details.hint, "ask_person", false]);
  // Turned off halfway: what is done stays done, the step in the way says what to turn on, and the same call finishes.
  t.vault.allow.move = true;
  t.vault.after = () => { if (t.moved().length === 2) t.vault.allow.move = false; };
  const halfway = await t.apply(plan);
  assert.deepEqual([halfway.state, states(halfway), halfway.nextAction], ["stopped", ["done", "done", "refused", ...repeat("pending", 7)], "apply"], JSON.stringify(halfway));
  setting(halfway.steps[2].hint);
  setting((await t.status(plan)).steps[2].hint);
  t.vault.allow.move = true; t.vault.after = undefined;
  assert.equal((await t.apply(plan)).state, "done");
  assert.deepEqual(t.moved(), TEN.map(from));
  // The same when the mode of the server is what is missing.
  const back = [1, 2].map((i) => ({ sourcePath: to(i), destinationPath: from(i) })), later = await t.plan(back);
  assert.equal(later.isError, false, JSON.stringify(later));
  await t.server.close();
  await t.start({ MCP_WRITE_MODE: "guarded" });
  for (const answer of [await t.plan(back), await t.apply(later)]) {
    assert.equal(answer.error.details.reasonCode, "write_requires_full_mode", JSON.stringify(answer));
    assert.match(answer.error.message, /MCP_WRITE_MODE to be full\. Nothing was changed\. .*only they decide/u);
  }
  await t.end();

  // Undo switched off: a batch still works, and is not undoable.
  const off = await setup("undo-off", { MCP_OBSIDIAN_UNDO_RETENTION_DAYS: "0" });
  assert.ok(!(await off.server.client.listTools()).tools.some((tool) => tool.name.startsWith("obsidian_undo")), "undo is off");
  off.reset(linked());
  const before = off.vault.bytes(), alone = await off.planned(moves());
  assert.equal((await off.apply(alone)).state, "done");
  off.tidy(before, moves(), "undo off");
  assert.equal((await off.status(alone)).state, "done");
  await off.end();
};

// --- 16. A date plugin writes in every moved or repaired note while the batch goes on -------------------------------------
sections.dates = async () => {
  const t = await setup("dates");
  t.reset(Object.fromEntries(Object.entries(linked()).map(([note, text]) => [note, text.startsWith("\uFEFF---") ? text.replace("---\r\n", "---\r\nmodifié: 1\r\n") : `---\nmodifié: 1\n---\n${text}`])));
  t.vault.dates = { modified: "modifié" };
  const before = t.vault.bytes(), undated = (notes) => Object.fromEntries(Object.entries(notes).map(([note, text]) => [note, text.replace(/^modifié:[^\r\n]*/mu, "")]));
  // It stamps the page that cites them all between the plan of a step and its execution, three times.
  let late = 3;
  t.vault.before = (route) => { if (route === "/native-note-move/apply" && late-- > 0) t.vault.stamp("Hub.md"); };
  t.vault.after = (route, body) => { if (route === "/native-note-move/apply") { t.vault.stamp(body.destinationPath); t.vault.stamp("Hub.md"); } };
  const plan = await t.planned(moves()), view = await t.apply(plan);
  assert.equal(view.state, "done", JSON.stringify(view));
  assert.ok(late <= 0);
  const now = undated(t.vault.bytes());
  assert.deepEqual(Object.keys(now).sort(), [...TEN.map(to), "Hub.md", "Autre.md"].sort());
  assert.deepEqual(t.vault.links("Hub.md").map((link) => link.to), TEN.map(to));
  t.vault.before = t.vault.after = undefined;
  const back = await t.undo(plan.planRef);
  await wait(50);
  assert.deepEqual(undated(t.vault.bytes()), undated(before), "every note, its dates apart");
  assert.deepEqual(back.linksRepairedOnly, []);
  await t.end();
};

// --- What an answer must not hide ----------------------------------------------------------------------------------------
sections.links = async () => {
  const t = await setup("links");
  for (const verdict of ["failed", "indeterminate", "verified"]) {
    t.reset(linked());
    const route = t.vault.route;
    t.vault.route = async function (...args) {
      const answer = await route.apply(this, args);
      return answer?.graphPostflight === "verified" ? { ...answer, graphPostflight: verdict } : answer;
    };
    const view = await t.apply(await t.planned(moves([1, 2])));
    t.vault.route = route;
    assert.deepEqual([view.state, view.steps.map((step) => step.reasonCode)], ["done", Array(2).fill(verdict === "verified" ? undefined : "move_links_unverified")], verdict);
  }
  await t.end();
};
sections.changed = async () => {
  const t = await setup("changed");
  t.reset(linked());
  // The person writes in the third note after the plan: this plan can never move it, the lines left need another one.
  const plan = await t.planned(moves(FOUR));
  t.vault.notes.set(from(3), t.vault.notes.get(from(3)) + " une phrase");
  const before = t.vault.bytes(), view = await t.apply(plan);
  assert.deepEqual([view.state, states(view), view.steps[2].reasonCode], ["stopped", ["done", "done", "refused", "pending"], "move_note_changed"]);
  assert.equal(view.nextAction, "plan");
  assert.equal((await t.status(plan)).nextAction, "plan");
  const rest = await t.planned(moves([3, 4]));
  assert.equal((await t.apply(rest)).state, "done");
  t.tidy(before, moves(FOUR), "in two plans");
  await t.undo(rest.planRef);
  await t.undo(plan.planRef);
  assert.deepEqual(t.vault.bytes(), before);
  await t.end();
};
sections.added = async () => {
  const t = await setup("added");
  t.reset(linked());
  // Written after the plan, it cites the third note: Obsidian would rewrite a file nobody was told about.
  const before = t.vault.bytes(), plan = await t.planned(moves(FOUR));
  t.vault.set("Nouvelle.md", "voir [[Note 3]]\n");
  const stop = async (file) => {
    const view = await t.apply(plan);
    assert.deepEqual([view.state, states(view), view.nextAction], ["stopped", ["done", "done", "refused", "pending"], "plan"], JSON.stringify(view));
    assert.deepEqual([view.steps[2].reasonCode, view.steps[2].blockingPath], ["move_unannounced_file", file]);
    assert.deepEqual(t.moved(), [1, 2].map(from), "stopped before the effect");
  };
  await stop("Nouvelle.md");
  assert.equal(t.vault.notes.get("Nouvelle.md"), "voir [[Note 3]]\n");
  assert.equal((await t.status(plan)).nextAction, "plan");
  // A newcomer at a path the batch has just left is not the announced note.
  t.vault.notes.delete("Nouvelle.md");
  t.vault.set(from(1), "une autre note, voir [[Note 3]]\n");
  await stop(from(1));
  // The list may shorten: this page no longer cites anything.
  t.vault.notes.delete(from(1));
  t.vault.notes.set("Hub.md", "vide\n");
  assert.equal((await t.apply(plan)).state, "done");
  t.tidy({ ...before, "Hub.md": "vide\n" }, moves(FOUR), "shorter list");

  // Planned again, the newcomer is announced, and the lines left are moved.
  t.reset(linked());
  const old = await t.planned(moves(FOUR));
  t.vault.set("Nouvelle.md", "voir [[Note 3]]\n");
  const all = t.vault.bytes();
  await t.apply(old);
  const rest = await t.planned(moves([3, 4]));
  assert.ok(rest.affectedPaths.includes("Nouvelle.md"));
  assert.equal((await t.apply(rest)).state, "done");
  t.tidy(all, moves(FOUR), "in two plans");

  // Obsidian closes while the batch checks a note that was taken back alone: the notes already moved are still told.
  t.reset(linked());
  const cut = await t.planned(moves(FOUR)), route = t.vault.route;
  t.vault.set(to(4), "quelqu'un\n");
  await t.undo((await t.apply(cut)).steps[0].planRef);
  t.vault.notes.delete(to(4));
  let checking = false;
  t.vault.route = function (method, url, body) {
    if (url.pathname.endsWith("/native-note-move/preflight")) checking = true;
    return checking && url.pathname.endsWith("/notes/read") && body.path === from(1) ? "drop" : route.call(this, method, url, body);
  };
  const told = await t.apply(cut);
  assert.deepEqual([told.isError, states(told), told.steps?.[3].reasonCode, told.nextAction], [false, ["done", "done", "done", "pending"], "move_requires_obsidian", "apply"], JSON.stringify(told));
  t.vault.route = route;
  assert.equal((await t.apply(cut)).state, "done");
  assert.deepEqual([t.moved().filter((note) => note === from(4)).length, t.vault.notes.has(from(1))], [1, true]);
  await t.end();
};
sections["same-name"] = async () => {
  const t = await setup("same-name");
  // Two notes take one name a third note has been waiting for: the first leaves its link alone, the second makes Obsidian write it again.
  const notes = { "a.md": "a\n", "b.md": "b\n", "C.md": '---\n# gardé\nk:   "[[N]]"\n---\n[[N]]\n', "Entier.md": "[[X/N]] [[Y/N]]\n" }, twice = [["a.md", "X/N.md"], ["b.md", "Y/N.md"]];
  const lines = (pairs) => pairs.map(([sourcePath, destinationPath]) => ({ sourcePath, destinationPath }));
  t.reset(notes);
  const before = t.vault.bytes(), plan = await t.planned(lines(twice));
  assert.deepEqual([plan.affectedPaths.includes("C.md"), plan.affectedPaths.includes("Entier.md")], [true, false], "a link that spells the whole path is never written again");
  assert.equal((await t.apply(plan)).state, "done");
  const back = await t.undo(plan.planRef);
  assert.deepEqual([back.linksRepairedOnly, t.vault.bytes()], [[], before]);
  await t.undo(back.planRef);
  assert.deepEqual([t.vault.notes.has("X/N.md"), t.vault.notes.has("Y/N.md")], [true, true], "the undo of the batch, undone");

  // The link was written after the batch freed the name: its undo gives it to two notes again, and says so first.
  t.reset({ "X/N.md": "a\n", "Y/N.md": "b\n" });
  const freed = await t.planned(lines(twice.map(([from, to]) => [to, from])));
  assert.equal((await t.apply(freed)).state, "done");
  t.vault.set("C.md", "[[N]]\n");
  const told = await t.server.call("obsidian_undo_plan", { changeRef: freed.planRef, idempotencyKey: randomUUID() });
  assert.ok(told.affectedPaths.includes("C.md"), JSON.stringify(told.affectedPaths));
  await t.undo(freed.planRef);

  // Too many wait: refused before anything moves, where the second move alone would be.
  t.reset({ ...notes, ...Object.fromEntries([...Array(16).keys()].map((i) => [`W${i}.md`, "[[N]]\n"])) });
  t.vault.maxNeighbors = undefined; // The limit of an older Bridge.
  const refused = await t.plan(lines(twice));
  t.vault.maxNeighbors = 200;
  assert.deepEqual(refused.error?.details?.items?.map((item) => [item.index, item.reasonCode]), [[1, "move_neighborhood_limit"]], JSON.stringify(refused));
  // So is it when Obsidian does not update links: a single move to that name passes, the second one would not.
  t.reset(notes);
  t.vault.updateLinks = false;
  const off = await t.plan(lines(twice));
  assert.deepEqual(off.error?.details?.items?.map((item) => [item.index, item.reasonCode]), [[1, "move_update_links_disabled"]], JSON.stringify(off));
  assert.match(off.error.details.items[0].hint, /Automatically update internal links/u);
  const alone = await t.server.write("obsidian_note_move", { sourcePath: "a.md", destinationPath: "X/N.md" });
  assert.equal(alone.outcome, "committed");
  t.vault.updateLinks = true;

  // The file that waits is one the Bridge cannot follow: it refuses the second move, so the batch is refused before the first.
  const text = (value) => ({ type: "text", text: value }), card = { type: "file", file: "a.md" };
  const canvas = (...nodes) => JSON.stringify({ nodes: [text("[[N]]"), ...nodes], edges: [] });
  const CANVAS = "move_citing_file_unsupported", NOTE = "move_reference_limit";
  for (const [label, file, content, reasonCode] of [
    ["a small Canvas", "W.canvas", canvas(card), undefined], ["199 cards and one link", "W.canvas", canvas(...Array(199).fill(card)), undefined],
    ["200 cards and one link", "W.canvas", canvas(...Array(200).fill(card)), CANVAS], ["200 more links in a card", "W.canvas", canvas(text("[[a]] [a](a.md) ".repeat(100))), CANVAS],
    ["a web address is no link", "W.canvas", canvas(text("[a](https://a.example/b) ".repeat(300))), undefined],
    ["a damaged Canvas", "W.canvas", canvas(card).slice(0, -4), CANVAS], ["a Canvas over 5 MB", "W.canvas", canvas(text("x".repeat(5 * 1024 * 1024))), CANVAS],
    ["a note of 2000 links", "W.md", "[[N]]" + "[[c]]".repeat(1999), undefined], ["a note of 2001 links", "W.md", "[[N]]" + "[[c]]".repeat(2000), NOTE],
    ["200 links, older Bridge", "W.md", "[[N]]" + "[[c]]".repeat(199), undefined], ["201 links, older Bridge", "W.md", "[[N]]" + "[[c]]".repeat(200), NOTE]]) {
    t.vault.maxNeighbors = label.endsWith("older Bridge") ? undefined : 200;
    t.reset({ "a.md": "a\n", "b.md": "b\n", "c.md": "c\n", ...(file.endsWith(".md") ? { [file]: content } : {}) });
    t.vault.canvases = new Map(file.endsWith(".md") ? [] : [[file, { content, waits: "N" }]]);
    const answer = await t.plan(lines(twice));
    if (!reasonCode) { assert.equal(answer.isError, false, `${label}: ${JSON.stringify(answer)}`); continue; }
    assert.deepEqual(answer.error?.details?.items?.map((item) => [item.index, item.reasonCode, item.blockingPath]), [[1, reasonCode, file]], `${label}: ${JSON.stringify(answer)}`);
    assert.ok(answer.error.details.items[0].hint, label);
  }
  t.vault.maxNeighbors = 200;
  // The undo of a batch takes two names back the same way: refused whole, with the file to look at.
  t.vault.canvases = new Map();
  t.reset({ "X/N.md": "a\n", "Y/N.md": "b\n", "c.md": "c\n" });
  const left = await t.planned(lines(twice.map(([from, to]) => [to, from])));
  assert.equal((await t.apply(left)).state, "done");
  t.vault.set("W.md", "[[N]]" + "[[c]]".repeat(2000));
  const tooLong = await t.server.call("obsidian_undo_plan", { changeRef: left.planRef, idempotencyKey: randomUUID() });
  assert.deepEqual([tooLong.error?.details?.reasonCode, tooLong.error?.details?.blockingPath], [NOTE, "W.md"], JSON.stringify(tooLong));
  await t.end();
};
sections["header-moved"] = async () => {
  const t = await setup("header-moved");
  // A note of the batch cites another one in properties that Obsidian writes again to repair the link: not a change by someone.
  const citing = (link) => `---\n# gardé\nk:   "[[${link}]]"\nn: 007\n---\n[[${link}]]\n`;
  const lines = (pairs) => pairs.map(([sourcePath, destinationPath]) => ({ sourcePath, destinationPath }));
  const a = ["a.md", "K.md"], d = ["D.md", "L/D.md"], taken = ["a.md", "N.md"];
  for (const [label, link, pairs] of [["the cited note first", "a", [a, d]], ["the citing note first", "a", [d, a]],
    ["a name no note has yet, taken last", "N", [d, taken]], ["and taken first", "N", [taken, d]]]) {
    t.reset({ "a.md": "a\n", "D.md": citing(link) });
    const before = t.vault.bytes(), plan = await t.planned(lines(pairs)), view = await t.apply(plan);
    assert.deepEqual([view.state, t.vault.notes.has("D.md")], ["done", false], `${label}: ${JSON.stringify(view.steps)}`);
    const back = await t.undo(plan.planRef);
    assert.deepEqual([back.linksRepairedOnly, t.vault.bytes()], [[], before], label);
  }
  // Someone writes in that note between the two moves, in its text or in its properties: the batch and its undo stop there.
  for (const [was, is] of [["\n---\n[[", "\n---\nune phrase [["], ["n: 7", "n: 8"], ["n: 7", "n: 7\nm: 1"]]) {
    const write = (note) => { const text = t.vault.notes.get(note), next = text.replace(was, is); assert.notEqual(next, text); t.vault.notes.set(note, next); };
    const between = (note) => { let done = false; t.vault.after = (route) => { if (route === "/native-note-move/apply" && !done) { done = true; write(note); } }; };
    t.reset({ "a.md": "a\n", "D.md": citing("a") });
    const plan = await t.planned(lines([a, d]));
    between("D.md");
    const view = await t.apply(plan);
    assert.deepEqual([view.state, states(view), view.steps[1].reasonCode], ["stopped", ["done", "refused"], "move_note_changed"], is);
    assert.ok(t.vault.notes.get("D.md").includes(is));
    // The undo moves `N.md` back first, then the note that waited for that name.
    t.reset({ "a.md": "a\n", "D.md": citing("N") });
    const other = await t.planned(lines([d, taken]));
    assert.equal((await t.apply(other)).state, "done");
    const key = randomUUID(), { planRef } = await t.server.call("obsidian_undo_plan", { changeRef: other.planRef, idempotencyKey: key });
    between("L/D.md");
    const undone = await t.server.call("obsidian_undo_apply", { planRef, idempotencyKey: key });
    assert.deepEqual([undone.state, undone.steps.slice(0, 2).map((step) => step.state), undone.steps[1].reasonCode], ["stopped", ["done", "refused"], "undo_note_changed"], is);
    assert.ok(t.vault.notes.get("L/D.md").includes(is));
  }
  await t.end();
};
sections["long-path"] = async () => {
  const t = await setup("long-path");
  // A name that another note of the batch leaves, as long as a path may be. With and without a Bridge that creates folders.
  const folder = `${"D".repeat(90)}/${"E".repeat(90)}`;
  for (const length of [203, 204, 231, 232, 240]) for (const creates of [true, false]) {
    const held = `${folder}/${"F".repeat(length - folder.length - 4)}.md`;
    t.reset({ "Autre.md": "o\n", [held]: "h\n" });
    t.vault.createsFolders = creates;
    const plan = await t.planned([{ sourcePath: "Autre.md", destinationPath: held }, { sourcePath: held, destinationPath: `${folder}/V.md` }]);
    assert.deepEqual([held.length, (await t.apply(plan)).state, t.vault.notes.get(held)], [length, "done", "o\n"]);
  }
  const root = `${"R".repeat(232)}.md`;
  t.reset({ "Autre.md": "o\n", [root]: "h\n" });
  await t.planned([{ sourcePath: "Autre.md", destinationPath: root }, { sourcePath: root, destinationPath: "V.md" }]);
  await t.end();
};
sections["taken-back"] = async () => {
  const t = await setup("taken-back");
  t.reset(linked());
  const plan = await t.planned(moves(FOUR));
  t.vault.set(to(3), "quelqu'un\n");
  assert.equal((await t.apply(plan)).state, "stopped");
  const back = await t.undo(plan.planRef), view = await t.status(plan);
  assert.deepEqual([view.nextAction, view.steps.map((step) => step.reasonCode)], ["none", ["undo_already_undone", "undo_already_undone", "move_destination_not_free", undefined]]);
  const listed = async () => (await t.server.call("obsidian_undo_status", {})).changes.find((change) => change.changeRef === plan.planRef);
  assert.equal((await listed()).unfinished, undefined, "nothing is left to do in a batch taken back");
  await t.undo(back.planRef);
  assert.deepEqual([(await listed()).unfinished, (await t.status(plan)).nextAction], [true, "apply"], "brought back, it can be finished");
  await t.end();
};
sections.unfinished = async () => {
  const t = await setup("unfinished");
  const listed = async (plan) => (await t.server.call("obsidian_undo_status", {})).changes.find((change) => change.changeRef === plan.planRef);
  t.reset(linked());
  const plan = await t.planned(moves(FOUR));
  // While the batch runs, none of its steps can be taken back.
  let during;
  t.vault.before = async (route, body) => { if (body.sourcePath === from(2)) during ??= await t.undoPlan((await t.status(plan)).steps[0].planRef); };
  t.vault.set(to(3), "quelqu'un\n");
  const stopped = await t.apply(plan);
  t.vault.before = undefined;
  assert.equal(stopped.state, "stopped");
  assert.equal(during.error?.details.reasonCode, "undo_origin_uncertain", JSON.stringify(during));
  assert.equal((await listed(plan)).unfinished, true, "another conversation sees that notes are left");
  // One step taken back alone, then the batch goes on: the answer does not say that this note is moved.
  await t.undo(stopped.steps[0].planRef);
  t.vault.notes.delete(to(3));
  const view = await t.apply(plan);
  assert.ok(t.vault.notes.has(from(1)));
  assert.deepEqual([view.state, view.steps.map((step) => step.reasonCode)], ["done", ["undo_already_undone", undefined, undefined, undefined]]);
  assert.equal((await listed(plan)).unfinished, undefined);
  await t.end();
};

// --- What the server keeps for itself fails halfway: which notes moved, which did not, and what to do --------------------
sections["disk-full"] = async () => {
  const flag = path.join(isolatedStateDirectory, `full-batch-${process.pid}`), full = (part) => writeFileSync(flag, part);
  full("");
  const t = await setup("disk-full", { FULL_DISK_FLAG: flag, NODE_OPTIONS: `--import=${pathToFileURL(path.resolve("scripts/test-support/full-disk.mjs")).href}` });
  const route = t.vault.route;
  /** Fills the disk when two notes of four have moved. */
  const cut = async (label, arm, second = "done") => {
    t.reset(linked());
    const before = t.vault.bytes(), plan = await t.planned(moves(FOUR));
    arm();
    const view = await t.apply(plan);
    assert.deepEqual([view.isError, view.state, states(view), view.steps[2].reasonCode, view.nextAction], [false, "stopped", ["done", "done", "pending", "pending"], "disk_full", "apply"], `${label}: ${JSON.stringify(view)}`);
    const moved = t.moved(), bytes = t.vault.bytes();
    assert.equal(moved.length, 2);
    // Called again too early: the notes already moved are still told, and nothing moves.
    const again = await t.apply(plan);
    assert.deepEqual([again.isError, again.state, states(again), again.steps[second === "done" ? 2 : 1].reasonCode, again.nextAction],
      [false, second === "done" ? "stopped" : second, ["done", second, "pending", "pending"], "disk_full", "apply"], `${label}: ${JSON.stringify(again)}`);
    assert.deepEqual([t.moved(), t.vault.bytes()], [moved, bytes], label);
    full(""); t.vault.after = undefined; t.vault.route = route;
    await t.finish(plan, label);
    t.tidy(before, moves(FOUR), label);
    assert.deepEqual(t.moved(), FOUR.map(from), `${label}: each note moved once`);
    await t.undo(plan.planRef);
    assert.deepEqual(t.vault.bytes(), before, `${label}: back to the byte`);
  };
  const onceMoved = (part) => () => { t.vault.after = (_, body) => { if (body.sourcePath === from(2)) full(part); }; };
  await cut("every file, once the second note moved", onceMoved(".sqlite"), "uncertain");
  await cut("only the file of the batch", onceMoved("-undo.sqlite"));
  // The third note is read, then its step cannot be recorded: it was never sent, so it is not uncertain.
  await cut("before the third is sent", () => {
    t.vault.route = function (method, url, body) { if (t.moved().length === 2 && body?.path === from(3)) full("-undo.sqlite"); return route.call(this, method, url, body); };
  });

  // The last note moved, and only the end of the batch could not be recorded: called again, it is done, disk still full.
  t.reset(linked());
  const last = await t.planned(moves(FOUR));
  t.vault.after = (_, body) => { if (body.sourcePath === from(4)) full("-undo.sqlite"); };
  for (const turn of [1, 2]) {
    const view = await t.apply(last);
    assert.deepEqual([view.isError, view.state, view.nextAction, t.moved()], [false, "done", "none", FOUR.map(from)], `${turn}: ${JSON.stringify(view)}`);
  }
  full(""); t.vault.after = undefined;
  assert.equal((await t.apply(last)).state, "done");

  // Nothing moved yet: an ordinary refusal, and the same call works once there is room.
  t.reset(linked());
  const plan = await t.planned(moves(FOUR));
  full("-undo.sqlite");
  const refused = await t.apply(plan);
  assert.deepEqual([refused.isError, refused.error?.details?.reasonCode, refused.error?.details?.mutationMayHaveApplied, t.moved()], [true, "disk_full", false, []]);
  full("");
  assert.equal((await t.apply(plan)).state, "done");
  await t.end();
};
sections.damaged = async () => {
  const t = await setup("damaged");
  t.reset(linked());
  const before = t.vault.bytes(), plan = await t.planned(moves(FOUR));
  t.vault.after = (_, body) => { if (body.sourcePath === from(2)) damage(t.server.undoFile); };
  const view = await t.apply(plan);
  t.vault.after = undefined;
  assert.deepEqual([view.isError, view.state, states(view), view.nextAction], [false, "uncertain", ["done", "done", "pending", "pending"], "plan"], JSON.stringify(view));
  assert.match(view.undoNotice, /damaged/u);
  // The batch is forgotten: its reference says what may have happened, and a new plan tells the lines already moved.
  for (const answer of [await t.apply(plan), await t.status(plan)]) {
    assert.equal(answer.error?.details?.reasonCode, "undo_plan_unavailable", JSON.stringify(answer));
    assert.match(answer.error.message, /some of its notes may have moved.*new idempotencyKey/u);
  }
  const whole = await t.plan(moves(FOUR));
  assert.deepEqual([whole.error?.details?.reasonCode, whole.error?.details?.items?.map((item) => item.index)], ["move_batch_refused", [0, 1]], JSON.stringify(whole));
  const between = t.vault.bytes(), rest = await t.planned(moves([3, 4]));
  assert.equal((await t.apply(rest)).state, "done");
  t.tidy(before, moves(FOUR), "in two plans");
  assert.deepEqual(t.moved(), FOUR.map(from));
  // What came before the damage cannot be taken back, and says so; what came after can.
  assert.equal((await t.undoPlan(plan.planRef)).error?.details?.reasonCode, "undo_not_recorded");
  await t.undo(rest.planRef);
  assert.deepEqual(t.vault.bytes(), between);
  await t.end();
};
sections["edited-after-cut"] = async () => {
  const t = await setup("edited-after-cut");
  // Obsidian closes just after the second move, forgets it, and the person touches that note before the batch goes on.
  for (const [label, touch] of [["edited", (notes) => notes.set(to(2), notes.get(to(2)) + " une phrase")],
    ["renamed", (notes) => { notes.set("Ailleurs.md", notes.get(to(2))); notes.delete(to(2)); }]]) {
    t.reset(linked());
    const plan = await t.planned(moves(FOUR)), route = t.vault.route;
    let closed = false;
    t.vault.route = function (...args) { return closed ? "drop" : route.apply(this, args); };
    t.vault.after = (_, body) => { if (body.sourcePath !== from(2)) return undefined; closed = true; return "drop"; };
    await t.apply(plan);
    closed = false; t.vault.route = route; t.vault.after = undefined; t.vault.restart();
    touch(t.vault.notes);
    const text = t.vault.bytes();
    // Written in at its new path: it is the same note, and the batch goes on.
    if (label === "edited") {
      assert.equal((await t.apply(plan)).state, "done", label);
      assert.deepEqual([t.moved(), t.vault.notes.get(to(2)).endsWith(" une phrase")], [FOUR.map(from), true], `${label}: each note moved once`);
      await t.undo(plan.planRef);
      assert.ok(t.vault.notes.get(from(2)).endsWith(" une phrase") && FOUR.every((i) => t.vault.notes.has(from(i))), label);
      continue;
    }
    for (const turn of [1, 2]) {
      const view = await t.apply(plan);
      assert.deepEqual([view.state, states(view), view.steps[1].reasonCode, view.nextAction], ["uncertain", ["done", "uncertain", "pending", "pending"], "move_note_missing", "plan"], `${label} ${turn}: ${JSON.stringify(view)}`);
      assert.deepEqual(t.vault.bytes(), text, label);
    }
    assert.equal((await t.status(plan)).nextAction, "plan", label);
    assert.deepEqual((await t.plan(moves([2, 3, 4]))).error?.details?.items?.map((item) => item.index), [0], `${label}: the new plan names the line to leave out`);
    assert.equal((await t.apply(await t.planned(moves([3, 4])))).state, "done", label);
    assert.deepEqual(t.moved(), FOUR.map(from), `${label}: each note moved once`);

    // The batch cannot be taken back as a whole: the refusal names the note at fault and the way out for the others.
    const { error } = await t.undoPlan(plan.planRef);
    assert.deepEqual([error?.details?.reasonCode, error?.details?.path, error?.details?.planRef], ["undo_origin_uncertain", from(2), plan.planRef], `${label}: ${JSON.stringify(error)}`);
    assert.match(error.message, /one by one/u);
    const touched = [...t.vault.notes].filter(([note]) => [to(2), "Ailleurs.md"].includes(note)).map(([note, text]) => [note, withoutLinks(text)]);
    await t.undo((await t.status(plan)).steps[0].planRef);
    assert.ok(t.vault.notes.has(from(1)) && !t.vault.notes.has(to(1)), label);
    assert.deepEqual([...t.vault.notes].filter(([note]) => [to(2), "Ailleurs.md"].includes(note)).map(([note, text]) => [note, withoutLinks(text)]), touched, `${label}: the uncertain note is left alone`);
  }
  await t.end();
};

for (const name of wanted.length ? wanted : Object.keys(sections)) {
  const started = Date.now();
  await sections[name]();
  console.log(`PASS note move batch ${name} (${((Date.now() - started) / 1000).toFixed(1)} s)`);
}
// The client of a killed server keeps the timer of its last request.
process.exit(0);
