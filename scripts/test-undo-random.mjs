// Moves, undos, redos, calls again and old references drawn at random, with Obsidian or the server stopped at any moment.
// node scripts/test-undo-random.mjs [--seed <n>] [--seconds <n>] [--one]   A failure prints its seed and everything it did.
import { UndoVault } from "./test-support/undo-vault.mjs";
import { isolatedStateDirectory } from "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

const option = (name, other) => { const at = process.argv.indexOf(`--${name}`); return at < 0 ? other : Number(process.argv[at + 1]); };
// Without an option, the same thirty seeds each time: a failure in a delivered suite can always be played again.
const long = process.argv.includes("--seed") || process.argv.includes("--seconds"), first = option("seed", long ? Date.now() % 1e6 : 1), until = Date.now() + option("seconds", 40) * 1000, one = process.argv.includes("--one");
const draw = (seed) => () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
const MOVE = "/native-note-move/apply", CAS = "/notes/cas", vault = await new UndoVault().listen();
const journal = `${isolatedStateDirectory}/undo-random.sqlite`, undoFile = journal.replace(".sqlite", "-undo.sqlite");
Object.assign(process.env, { OBSIDIAN_API_KEY: "fixture-key", OBSIDIAN_BASE_URL: vault.url, OBSIDIAN_VERIFY_SSL: "false", OBSIDIAN_ENABLE_CACHE: "false", OBSIDIAN_RUNTIME_MODE: "live",
  MCP_WRITE_MODE: "full", MCP_TOOL_PROFILE: "full", MCP_LOG_LEVEL: "error", MCP_OBSIDIAN_NOTE_REPLACE_JOURNAL_PATH: journal });
const { ObsidianRestApiService } = await import("../dist/services/obsidianRestAPI/service.js");
const { createGovernedNoteReplaceRuntime } = await import("../dist/mcp-server/tools/governedNoteReplaceTools/runtime.js");
const { NoteMoveBatch } = await import("../dist/services/operations/noteMoveBatch.js");
process.setMaxListeners(0);
// Nothing here survives the process: no write waits for the disk.
const exec = DatabaseSync.prototype.exec;
DatabaseSync.prototype.exec = function (sql) { if (/^\s*BEGIN/iu.test(sql)) exec.call(this, "PRAGMA synchronous = OFF"); return exec.call(this, sql); };
/**
 * What is behind the tools, in this process: starting a real server takes seconds, and thousands of stops are wanted here.
 * Stopped, it loses its files at once: it can neither record nor send anything any more.
 */
function start() {
  const runtime = createGovernedNoteReplaceRuntime(new ObsidianRestApiService()), { undo, nativeMove: one, moveBatch: batch } = runtime;
  const tools = {
    obsidian_undo_plan: (args) => undo.plan(args.changeRef, args.idempotencyKey), obsidian_undo_apply: (args) => undo.apply(args.planRef, args.idempotencyKey),
    obsidian_note_move_plan: ({ moves, ...args }) => moves ? batch.plan(moves, args.idempotencyKey) : one.plan(args),
    obsidian_note_move_apply: (args) => (NoteMoveBatch.owns(args.planRef) ? batch : one).apply(args.planRef, args.idempotencyKey),
    obsidian_note_move_status: (args) => NoteMoveBatch.owns(args.planRef) ? batch.status(args.planRef) : one.status(args.planRef),
  };
  return { stop: () => runtime.close(), async call(tool, args) {
    try { return { ...await tools[tool](args) }; } catch (error) {
      if (!error.details && !error.reasonCode) throw error;
      return { isError: true, error: { message: error.message, details: { reasonCode: error.reasonCode, ...error.details } } };
    } } };
}
let dead = () => {}, killed = false, server = start();

async function sequence(seed) {
  const random = draw(seed), chance = (p) => random() < p, pick = (list) => list[Math.floor(random() * list.length)], log = [], ops = [];
  const typed = [], emptied = new Map(), gone = new Set();
  /** When the person last touched each note, and when each operation was planned. */
  const hands = new Map(); let clock = 0;
  /** The note to move, that the person renamed between a stop and the next call: where it was. */
  let away;
  const bring = (place = away.place) => { vault.notes.set(place, vault.notes.get(away.now)); vault.notes.delete(away.now); say("person puts the note back at", place); away = undefined; };
  vault.notes.clear(); vault.effects = []; vault.before = vault.after = undefined; vault.closed = false; vault.folders = new Set(["", "D", "E"]);
  vault.linkFormat = pick(["shortest", "shortest", "shortest", "absolute", "relative"]);
  const homonym = vault.linkFormat === "relative" ? null : pick([null, null, "E/Nom.md", "Nom.md"]), model = chance(0.5) ? "## Notes\n\n- à faire\n" : "", links = ["[[Hub]]", "[[Hub|lui]]", "[[Base]]", "[[Hub#Titre]] et [[Base]]", "[[Absent]]", "[[Autre]]", ...(homonym ? [`[[${homonym.slice(0, -3)}]]`, "[[Nom]]", "[[Nom]] et [[Hub]]", "[[Hub]] puis [[Nom|autre]]"] : [])];
  vault.set("Hub.md", `id:Hub\n${model}${chance(0.5) ? "[[Hub]] [[Base]]\n" : ""}`); vault.set("Base.md", `id:Base\n${model}[[Hub]]\n`);
  if (homonym) vault.set(homonym, `id:Nom\n${model}`);
  for (let i = 0; i < 6; i++) vault.set(`${pick(["", "", "D/", "E/"])}N${i}.md`, `${chance(0.3) ? `---\n# gardé\nlié:   "${pick(["[[Hub]]", "[[Base]]"])}"\n---\n` : ""}id:N${i}\r\n${model}${[1, 2].map(() => pick(links)).join(" ")}\n`);
  const at = (id) => [...vault.notes].find(([, text]) => new RegExp(`id:${id}\\b`, "u").test(text))?.[0];
  const ids = [...vault.notes.values()].map((text) => /id:(\w+)/u.exec(text)[1]), home = new Map();
  const idOf = (note) => note === null ? null : /id:(\w+)/u.exec(vault.notes.get(note) ?? "")?.[1] ?? home.get(note) ?? null;
  const spot = () => { for (const note of vault.notes.keys()) { const id = /id:(\w+)/u.exec(vault.notes.get(note))?.[1]; if (id) home.set(note, id); } };
  spot();
  const meant = new Map(ids.map((id) => [id, vault.links(at(id)).map((link) => idOf(link.to))]));
  const waits = new Map(ids.map((id) => [id, vault.links(at(id)).map((link) => link.target)]));
  const say = (...words) => log.push(words.map((word) => typeof word === "string" ? word : JSON.stringify(word)).join(" "));
  const wrong = () => { const found = []; for (const id of ids) { const note = at(id); if (!note) continue;
    vault.links(note).forEach((link, i) => { if (meant.get(id)[i] && idOf(link.to) !== meant.get(id)[i]) found.push(`${id}#${i} ${note}: [[${link.target}]] meant ${meant.get(id)[i]}, leads to ${link.to}`); }); } return found; };

  /** Obsidian or the server stops at the nth write of the next call. */
  const arm = () => {
    if (!chance(0.45)) return;
    const who = pick(["obsidian", "obsidian", "server", "both"]), when = pick(["before", "during", "during", "after"]), nth = pick([1, 1, 1, 2, 3, 5]); let seen = 0, prior;
    say("   stop of", who, when, "write", String(nth));
    const stop = async () => { vault.before = vault.after = undefined; if (who !== "server") { vault.restart(); vault.closed = true; } if (who !== "obsidian") { server.stop(); dead(); } return "drop"; };
    vault.before = async (route) => { if (![MOVE, CAS].includes(route) || ++seen !== nth) return; prior = new Map(vault.notes); if (when === "before") return stop(); };
    vault.after = async (route, body) => { if (![MOVE, CAS].includes(route) || seen !== nth) return;
      // The server alone stops: Obsidian goes to the end of what it does.
      if (when === "during" && who !== "server") {
        if (route === CAS) { if (chance(0.5)) vault.notes.set(body.path, ""); else if (chance(0.5)) vault.notes.set(body.path, prior.get(body.path)); }
        else for (const [note, text] of vault.notes) { const old = prior.get(note === body.destinationPath ? body.sourcePath : note); if (old === text) continue; if (chance(0.5)) vault.notes.set(note, old); else if (chance(0.15)) vault.notes.set(note, ""); }
        say("   left", Object.fromEntries([...vault.notes].filter(([note, text]) => text !== prior.get(note))));
      }
      return stop(); };
  };
  const call = async (tool, args, cut = false) => {
    if (cut) arm();
    const began = Date.now();
    let view; try { view = await Promise.race([server.call(tool, args), new Promise((_, fail) => { dead = () => { killed = true; fail(new Error("server stopped")); }; })]); } catch (error) { view = { isError: true, lost: String(error).slice(0, 80) }; }
    vault.before = vault.after = undefined; vault.closed = false;
    const took = Date.now() - began;
    if (killed) { killed = false; // What the dead server held is free after thirty seconds: no need to wait for them here.
      for (const [file, sql] of [[undoFile, "UPDATE runs SET lease_until = 0"], [journal, "UPDATE obsidian_note_replace_runtime_leases SET expires_at = '2000-01-01T00:00:00.000Z'"]]) { const db = new DatabaseSync(file); try { db.exec(sql); } finally { db.close(); } }
      server = start(); }
    if (process.env.TEMPS) console.log(tool, took, Date.now() - began, view.lost ?? view.state ?? view.outcome ?? view.phase ?? view.error?.details?.reasonCode);
    say(tool.replace("obsidian_", ""), args.changeRef?.slice(-6) ?? args.planRef?.slice(-6) ?? args, "→", view.lost ?? view.error?.details?.reasonCode ?? view.state ?? view.outcome ?? view.phase, view.error?.details?.planRef?.slice(-6) ?? "",
      view.steps?.filter((step) => step.reasonCode).map((step) => `${step.path} ${step.state} ${step.reasonCode}`) ?? "", ...["linksRepairedOnly", "emptyNotesFilled", "notesLeftEmpty", "linksNotRepaired", "changedSince"].flatMap((list) => view[list]?.length ? [list, view[list]] : []));
    return view;
  };
  /** What a `done` promises. */
  const check = (op, view) => {
    const named = new Set([...view.linksRepairedOnly ?? [], ...view.linksNotRepaired ?? [], ...view.headersReformatted ?? [], ...view.emptyNotesFilled ?? [], ...view.notesLeftEmpty ?? [], ...view.changedSince ?? []]), leftEmpty = (note) => vault.notes.get(note) === "" && !!view.notesLeftEmpty?.includes(note);
    for (const note of view.notesLeftEmpty ?? []) assert.equal(vault.notes.get(note), "", `${note} is named as empty`);
    for (const note of view.emptyNotesFilled ?? []) emptied.delete(idOf(note));
    spot();
    // An empty note no longer says who it is: it is followed from path to path.
    for (const [from, to] of [[op.from, op.to], ...(view.steps ?? []).filter((step) => step.newPath).map((step) => [step.path, step.newPath])]) if (from && vault.notes.get(to) === "" && home.has(from)) home.set(to, home.get(from));
    // What was already wrong before this move, or before the change that is undone, stays or comes back as it was.
    const dead = new Set((op.of ?? op).wrong?.map((line) => line.split(" ")[0]));
    const broken = wrong().filter((line) => !view.linksNotRepaired?.some((path) => [path, path.replace(/N(\d)/u, "X$1")].includes(/ (.*?): /u.exec(line)[1])) && !dead.has(line.split(" ")[0]));
    assert.deepEqual(broken, [], "a link no longer leads where it led");
    for (const [note, text] of vault.notes) if (text === "") assert.ok(leftEmpty(note) || emptied.has(home.get(note)) || op.of?.before[note] === "", `${note} is empty and nobody emptied it`);
    for (const { id, words } of typed) if (id !== "emptied") assert.ok([...vault.notes.values()].some((text) => text.includes(words)), `lost: ${words}`);
    if (op.kind !== "undo") return;
    // Every note nobody touched since says again, to the byte, what it said before the change that is undone. Being named excuses nothing.
    const wanted = op.of.before, touched = (id) => (hands.get(id) ?? 0) > op.of.clock, whose = (note) => idOf(note) ?? home.get(note);
    for (const { action, path } of view.steps) if (action === "restore_text" && !vault.notes.has(path) && !op.given?.has(path)) assert.ok(view.changedSince?.includes(path), `${path} is not there and is not named`);
    const kept = (notes) => [...notes].filter((note) => !gone.has(idOf(note)) && !gone.has(home.get(note))).sort();
    assert.deepEqual(kept(vault.notes.keys()), kept(Object.keys(wanted)), "every note is back at its path");
    const differ = Object.keys(wanted).filter((note) => vault.notes.get(note) !== wanted[note]);
    // Left empty by a stop, then filled: it is not emptied again, and it is said.
    assert.deepEqual(differ.filter((note) => !touched(whose(note)) && !(wanted[note] === "" && named.has(note)) && !leftEmpty(note)), [], "to the byte");
    // Empty while its kept text is not: said as such, whoever emptied it. Emptied after its text was back: nothing to say.
    for (const { action, path } of view.steps) if (action === "restore_text" && vault.notes.get(path) === "" && wanted[path] && !op.early?.has(path)) assert.ok(leftEmpty(path), `${path} is empty and is not named as empty`);
    assert.deepEqual(differ.filter((note) => !named.has(note) && !touched(whose(note))), [], "a note differs and is not named");
  };
  const tool = (op) => op.kind === "undo" ? "obsidian_undo_apply" : "obsidian_note_move_apply";
  const run = async (op, key = op.key, cut = true) => {
    const view = await call(tool(op), { planRef: op.ref, idempotencyKey: key }, cut);
    op.early = new Set(op.given);
    op.begun = true; op.state = view.state === "done" || view.outcome === "committed" ? "done" : op.kind === "move" && ["conflict", "rejected"].includes(view.outcome) ? "refused" : "open";
    // Renamed or deleted once its text was back: nothing to say.
    for (const step of view.steps ?? []) if (step.action === "restore_text" && step.state === "done" && vault.notes.has(step.path)) (op.given ??= new Set()).add(step.path);
    if (op.state === "done") { if (away) bring(); check(op, view); }
    return view;
  };
  const plan = async (kind, args, of) => {
    const key = randomUUID(), view = await call(kind === "undo" ? "obsidian_undo_plan" : "obsidian_note_move_plan", { ...args, idempotencyKey: key });
    if (view.isError) return view;
    const op = { clock: ++clock, from: args.sourcePath, to: args.destinationPath, kind, ref: view.planRef, key, of, before: vault.bytes(), wrong: wrong() };
    ops.push(op);
    return op;
  };
  const person = (turn, stopped = false) => {
    // The note that has to move, renamed while Obsidian or the server was stopped.
    if (stopped && !away && at("Hub") && chance(0.15)) { const place = at("Hub"); away = { place, now: `Ailleurs ${turn}.md` }; vault.notes.set(away.now, vault.notes.get(place)); vault.notes.delete(place); say("person renames", place, "to", away.now); return; }
    const id = pick(chance(0.2) ? ids : ids.filter((id) => /^N\d/u.test(id))), note = at(id);
    if (!note) return;
    spot(); hands.set(id, ++clock);
    const forget = () => { for (const item of typed) if (item.id === id) item.id = "emptied"; };
    if (/^N\d/u.test(id) && !emptied.has(id) && !gone.has(id) && chance(0.3)) {
      const text = vault.notes.get(note), what = pick(["rewrites", "renames", "deletes"]);
      vault.notes.delete(note);
      if (what === "renames") vault.notes.set(note.replace(/N(\d)/u, "X$1"), text);
      if (what === "rewrites") { const words = `réécrit ${turn}-${typed.length}`; forget(); vault.notes.set(note, `id:${id}\n${words}\n`); typed.push({ id, words }); } else gone.add(id);
      if (what === "deletes") forget();
      say("person", what, note); return;
    }
    if (chance(0.3)) { vault.notes.set(note, ""); emptied.set(id, note); forget(); say("person empties", note); }
    else { const words = `écrit ${turn}-${typed.length}`; vault.notes.set(note, `${vault.notes.get(note)}${words}\n`); typed.push({ id, words }); say("person writes in", note); }
  };
  /** An old reference, called again: whatever it answers, nothing moves. */
  const callOld = async (among) => {
    const old = pick(among), before = vault.bytes(), view = await call(tool(old), { planRef: old.ref, idempotencyKey: chance(0.5) ? old.key : randomUUID() });
    assert.deepEqual(vault.bytes(), before, `an old reference moved something: ${view.state}`);
  };
  /** An operation that was stopped always has a way out, and the answers say which. */
  const settle = async (op) => {
    for (let turn = 0; turn < 12 && op.state !== "done"; turn++) {
      if (chance(0.25)) person(`arrêt ${turn}`, true);
      // Also while the last one is not finished: what it takes back must not go on.
      if (op.begun && ops.at(-1) === op && ops.length > 1 && chance(0.2)) await callOld(op.kind === "undo" ? ops.slice(0, -1) : ops.slice(0, -1).filter((old) => old.state === "done"));
      if (op.kind === "move" && op.begun) {
        const view = await call("obsidian_note_move_status", { planRef: op.ref });
        if (view.outcome === "committed" && !away) { op.state = "done"; spot(); return; }
        if (away) bring(view.outcome === "committed" ? op.to : undefined); // Nobody else knows where it went.
        const back = await plan("undo", { changeRef: op.ref }, op);
        // Nothing moved: nothing to take back, the same move can be asked again.
        if (back.error && (back.error.details.reasonCode === "undo_not_applied" || (op.from && vault.notes.has(op.from) && !vault.notes.has(op.to)))) { op.state = "refused"; ops.splice(ops.indexOf(op), 1); return; }
        assert.equal(back.error, undefined, "a move that was cut can be taken back");
        op.state = "done"; op = back; continue;
      }
      const view = await run(op, op.kind === "undo" && chance(0.5) ? randomUUID() : op.key, turn < 2);
      const lost = view.steps?.find((step) => step.action === "move" && ["undo_note_missing", "move_note_missing"].includes(step.reasonCode));
      if (lost && away) { if (op.kind === "undo") assert.equal(view.nextAction, "ask_person"); bring(lost.state === "uncertain" && chance(0.5) ? away.place : lost.path); continue; }
      // The person changed the note that has to move: what was done is taken back instead.
      if (op.state !== "done" && (turn > 7 || view.steps?.some((step) => step.state === "refused" && ["undo_note_changed", "move_note_changed"].includes(step.reasonCode)))) {
        if (away) bring();
        const back = await plan("undo", { changeRef: op.ref }, { before: op.before, clock: op.clock, wrong: op.wrong });
        if (back.error?.details.reasonCode === "undo_not_applied") { op.state = "refused"; ops.splice(ops.indexOf(op), 1); return; }
        assert.equal(back.error, undefined, "what was done can be taken back");
        op.state = "done"; op = back;
      }
    }
    assert.equal(op.state, "done", "no way out");
  };
  const live = () => ops.filter((op) => op.state === "done").at(-1);
  try {
    for (let turn = 0; turn < 9; turn++) {
      const last = ops.at(-1), what = random();
      if (last && last.state !== "done") {
        if (last.kind === "undo" && last.begun && chance(0.25)) { const back = await plan("undo", { changeRef: last.ref }, last); if (!back.error) { back.of = { before: last.before, clock: last.clock, wrong: last.wrong }; await run(back); if (back.state !== "done") await settle(back); continue; } }
        await settle(last); continue;
      }
            if (what < 0.17) person(turn);
      else if (what < 0.32 && ops.length > 2) {
        await callOld(ops.slice(0, -1));
      } else if (what < 0.7 && live() && !live().gone) {
        const of = live(), op = await plan("undo", { changeRef: of.ref }, of);
        if (op.error) { assert.ok(typed.length + emptied.size > 0 || op.error.details.reasonCode === "undo_already_undone", `refused: ${JSON.stringify(op.error)}`); of.gone = true; continue; }
        await run(op); if (op.state !== "done") await settle(op);
      } else if (at("Hub") && at("Base")) {
        const free = ["Hub.md", "D/Autre.md", "D/Hub.md", "E/Loin.md", "Nom.md"].filter((to) => !vault.notes.has(to)), to = pick(free), base = pick(["D/Base.md", "Base 2.md", "Base.md"].filter((path) => !vault.notes.has(path)));
        const moves = [{ sourcePath: at("Hub"), destinationPath: to }, { sourcePath: at("Base"), destinationPath: base }], batch = chance(0.45);
        const op = await plan(batch ? "moves" : "move", batch ? { moves } : moves[0]);
        if (op.error) { assert.match(op.error.details.reasonCode, /case_collision|batch_refused/u); continue; }
        await run(op); if (op.state !== "done") await settle(op);
      }
    }
  } catch (error) { console.error(`\nFAIL seed ${seed}\n${log.join("\n")}\n`, vault.bytes(), String(error.stack).slice(0, 1800)); throw error; }
  return ops.length;
}

let count = 0, failed = 0;
// Found by chance, then fixed: two stops, and a person who wrote or moved a note between them.
if (!one) for (const seed of [766439, 600005, 1000169, 2000185]) { try { await sequence(seed); } catch { failed++; } count++; }
for (let seed = first; seed === first || (!one && (long ? Date.now() < until : seed < first + 30)); seed++) { try { await sequence(seed); } catch { failed++; if (!process.argv.includes("--go-on")) break; } count++; }
server.stop(); await vault.close();
console.log(`${failed ? "FAIL" : "PASS"} undo random: ${count} sequences from seed ${first}, ${failed} failed`);
process.exit(failed ? 1 : 0);
