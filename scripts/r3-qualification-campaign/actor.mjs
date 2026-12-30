#!/usr/bin/env node
// Plays one tranche of the campaign against the built server, and writes the judge's registry as it goes: the exact bytes
// of a save are stored and its intention is recorded, both flushed to disk, BEFORE the save is attempted. It judges nothing.
//
//   node actor.mjs --repo <checkout> --dir <tranche directory> --seed <n> --tranche <i> --target <saves> [--profile full|calibration] [--fault <name>]
//
// A tranche is a sequence of rounds. Each round uses its own random stream (seed, tranche, round), so a stopped tranche
// resumes at the next round; the saves of the interrupted round stay in the registry and are still judged.
import { spawnSync } from "node:child_process";
import { closeSync, cpSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { EXCHANGES, MINIMUMS, PENDING_REASON, RECORDED, STOPS, leastOf } from "./rules.mjs";
import { DATED, RAW, freshReceipt, layout, prepareVault, reasonOf, sha, startServer } from "./system.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const option = (name, fallback) => { const at = process.argv.indexOf("--" + name); return at < 0 ? fallback : process.argv[at + 1]; };
const repo = path.resolve(option("repo", path.join(here, "../.."))), seed = Number(option("seed", 1)), tranche = Number(option("tranche", 0));
const target = Number(option("target", 100)), profile = option("profile", "full"), fault = option("fault"), tranches = Number(option("tranches", 1)), minimums = process.argv.includes("--minimums");
const dirs = layout(path.resolve(option("dir")), repo), kept = { vault: dirs.vault, journal: dirs.journal };
// Disk-full profile: the three places the server writes are small filesystems of their own (disk-full.sh); what they hold
// at the end is copied next to the registry, where the judge reads it.
const disks = profile === "disk" ? { vault: path.join(dirs.root, "live/vault"), journal: path.join(dirs.root, "live/journal"), state: path.join(dirs.root, "live/state") } : undefined;
if (disks) Object.assign(dirs, { vault: path.join(disks.vault, "vault"), incoming: path.join(disks.vault, "incoming"), staging: path.join(disks.vault, "staging"), journal: path.join(disks.journal, "save-journal"), state: path.join(disks.state, "state") });
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const log = text => process.stderr.write(`[tranche ${tranche}] ${text}\n`);

function stream(...parts) {
  let state = Number.parseInt(sha(Buffer.from(parts.join(":"))).slice(0, 8), 16);
  const next = () => { state = (state + 0x6d2b79f5) | 0; let t = Math.imul(state ^ (state >>> 15), 1 | state); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return { next, int: n => Math.floor(next() * n), pick: list => list[Math.floor(next() * list.length)], chance: p => next() < p };
}

// ---- the registry ----
let registry;
function durable(file, bytes) { const fd = openSync(file, "w"); try { writeSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); } }
function record(entry) { writeSync(registry, JSON.stringify({ ...entry, at: Date.now() }) + "\n"); fsyncSync(registry); }
const file = name => path.join(dirs.vault, name);
const read = name => { try { return readFileSync(file(name)); } catch (error) { if (error.code === "ENOENT") return null; throw error; } };
/** What the disk holds at a path now, read by the campaign itself. */
function look(name, extra = {}) {
  const bytes = read(name);
  if (bytes) { const copy = path.join(dirs.blobs, "seen-" + sha(bytes)); if (!existsSync(copy)) durable(copy, bytes); }
  record({ t: "seen", path: name, sha256: bytes ? sha(bytes) : null, blob: Boolean(bytes), ...extra });
  return bytes;
}

let round = 0, serial = 0, scenario = "";
function intend(by, name, bytes, extra = {}) {
  const id = `t${tranche}r${round}s${++serial}`;
  durable(path.join(dirs.blobs, id), bytes);
  record({ t: "save", id, by, path: name, sha256: sha(bytes), size: bytes.length, round, scenario, ...extra });
  return id;
}

// ---- contents: every line carries the identity of its save, so nothing is lost by accident of equal text ----
const WORDS = ["été", "forêt", "à relire", "🌿", "décision", "l’idée", "« citée »", "plan", "note", "œuvre", "naïf", "2026"];
let nonce = 0;
const line = random => `Ligne t${tranche}r${round}n${++nonce} ${Array.from({ length: 3 + random.int(8) }, () => random.pick(WORDS)).join(" ")}.`;
function fresh(random, { dated, eol, large }) {
  const paragraphs = Array.from({ length: large ? 400 + random.int(400) : 3 + random.int(8) }, () => line(random));
  const head = dated ? ["---", `title: "Titre t${tranche}r${round}n${++nonce}"`, "---", ""] : [];
  return [...head, `# Note t${tranche}r${round}n${++nonce}`, "", ...paragraphs.flatMap(text => [text, ""])].join(eol);
}
const eolOf = text => text.includes("\r\n") ? "\r\n" : "\n";
const append = (random, text) => text + line(random) + eolOf(text);
/** Removes one line of `victim` still present in `text` (the content that then disappears), and adds one. */
function drop(random, text, victim) {
  const eol = eolOf(text), all = text.split(eol), owned = new Set(victim.split(/\r?\n/u).filter(entry => entry.startsWith("Ligne ")));
  const choices = all.map((entry, index) => owned.has(entry) ? index : -1).filter(index => index >= 0);
  if (!choices.length) return null;
  all.splice(random.pick(choices), 1);
  return append(random, all.join(eol));
}
/** An agent's rewrite: the current frontmatter (its dates are the server's), and a new body. */
function rewrite(random, text) {
  const eol = eolOf(text), all = text.split(eol), end = all[0] === "---" ? all.indexOf("---", 1) : -1;
  const body = random.chance(0.5) ? fresh(random, { eol }) : append(random, all.slice(end + 1).join(eol));
  return [...all.slice(0, end + 1), ...(end >= 0 ? [body.replace(/^\s+/u, "")] : [body])].join(eol);
}

// ---- notes known to this tranche: path -> { agent: text of the last committed agent save, watched } ----
const notes = new Map();
const FOLDERS = ["", "Projet d’été/", "Réunions/"];
let created = 0;
const freshName = (random, dated) => `${dated ? DATED : RAW}/${random.pick(FOLDERS)}Note ${tranche}-${round}-${++created}${random.chance(0.3) ? " é à œ" : ""}.md`;

function humanWrite(random, name, text, { inPlace = random.chance(0.4), ...extra } = {}) {
  const bytes = Buffer.from(text, "utf8");
  // What the save replaces, read just before it: the only proof of an exchange already over.
  if (existsSync(file(name))) look(name, { during: true });
  const id = intend("human", name, bytes, { inPlace, ...extra });
  if (inPlace) writeFileSync(file(name), bytes);
  else { const incoming = path.join(dirs.incoming, id); writeFileSync(incoming, bytes); renameSync(incoming, file(name)); }
  record({ t: "done", id });
  return id;
}
function change(kind, name, act, extra = {}) {
  record({ t: "changing", kind, path: name, before: sha(read(name)), ...extra });
  act();
  noteChange(kind, name, extra);
}
function noteChange(kind, name, extra) {
  passages.set(kind, (passages.get(kind) ?? 0) + 1);
  const bytes = read(name);
  if (bytes) { const copy = path.join(dirs.blobs, "seen-" + sha(bytes)); if (!existsSync(copy)) durable(copy, bytes); }
  record({ t: "change", kind, path: name, sha256: bytes ? sha(bytes) : null, blob: Boolean(bytes), ...extra });
}

// ---- the server and its answers (claims only) ----
let server;
const unsettled = [];
const shim = fault ? [path.join(here, "faults.mjs"), fault, repo, dirs.root] : undefined;
async function up(extra = {}) {
  freshReceipt(dirs);
  const startedAt = Date.now();
  server = await startServer(repo, dirs, { command: shim, extra, ...(fault === "slow-answer" && extra.OPTIMIKE_TEST_R3_CRASH ? { answerMs: 30_000 } : {}) });
  record({ t: "server", pid: server.pid, extra });
  record({ t: "trigger", by: "startup", startedAt });
}
async function down() { if (server) await server.stop(); server = undefined; }

const FAMILY = { create: "obsidian_note_create", replace: "obsidian_note_replace" };
function claim(plan, answer) {
  const body = answer.body ?? {};
  const outcome = answer.lost ? "lost" : body.outcome ?? (answer.ok === false ? "rejected" : null);
  record({ t: "claim", id: plan.id, outcome, reason: reasonOf(answer) ?? (answer.lost ? "answer_lost" : undefined),
    mayHaveApplied: body.refusal?.mutationMayHaveApplied ?? body.error?.details?.mutationMayHaveApplied, keptFile: body.refusal?.keptFile,
    ...(plan.planRef ? { phase: body.phase } : { detail: JSON.stringify(body).slice(0, 400) }) });
  return outcome;
}
const terminal = outcome => outcome === "committed" || outcome === "conflict" || outcome === "rejected" || outcome === "failed";

/** Seals one agent save. `base` is the version the agent read; the intention is recorded before the server hears of it. */
async function seal(kind, name, text, base) {
  freshReceipt(dirs);
  const bytes = Buffer.from(text, "utf8");
  const id = intend("agent", name, bytes, { kind, base: base ? sha(base) : null, dated: name.startsWith(DATED) });
  const startedAt = Date.now();
  const answer = await server.call(FAMILY[kind] + "_plan", kind === "create" ? { path: name, content: text, idempotencyKey: id }
    : { path: name, nextContent: text, expectedBeforeSha256: sha(base), idempotencyKey: id });
  if (!answer.lost) record({ t: "trigger", by: "plan", startedAt });
  const plan = { id, kind, name, text, planRef: answer.body?.planRef };
  if (!plan.planRef) claim(plan, answer);
  return plan;
}
async function apply(plan, { during } = {}) {
  if (!plan.planRef) return "rejected";
  freshReceipt(dirs);
  record({ t: "start", id: plan.id, planRef: plan.planRef, kind: plan.kind });
  const answer = await server.call(FAMILY[plan.kind] + "_apply", { planRef: plan.planRef, idempotencyKey: plan.id });
  const outcome = claim(plan, answer);
  if (!during) look(plan.name, { id: plan.id });
  if (outcome === "committed") notes.set(plan.name, { agent: plan.text });
  if (!terminal(outcome)) { plan.since ??= Date.now(); unsettled.push(plan); }
  return outcome;
}
/** The campaign ended an outage it caused: only now can a recovery settle these plans, so their minute starts here. */
const relieve = () => { for (const plan of unsettled) { plan.held = false; plan.since = undefined; } };
/** After an interruption: what a client does. Read the status, recover, and apply again only what is given back. */
async function settle() {
  for (const plan of unsettled.splice(0)) {
    let outcome, reason;
    for (let attempt = 0; attempt < 2 && !terminal(outcome); attempt++) {
      const key = { planRef: plan.planRef, idempotencyKey: plan.id };
      let answer = await server.call(FAMILY[plan.kind] + "_status", { planRef: plan.planRef });
      if (!terminal(answer.body?.outcome) && plan.kind === "replace") answer = await server.call(FAMILY.replace + "_recover", key);
      if (!terminal(answer.body?.outcome) && (answer.body?.phase === "planned" || plan.kind === "create")) {
        freshReceipt(dirs);
        answer = await server.call(FAMILY[plan.kind] + "_apply", key);
      }
      outcome = claim(plan, answer);
      reason = reasonOf(answer);
    }
    look(plan.name, { id: plan.id });
    if (outcome === "committed") notes.set(plan.name, { agent: plan.text });
    // Still open: the stopped server's lease runs for 30 seconds, so it is asked again at the next settlement. Past a
    // minute (five seconds for the outcome the product gives for good), the server's answer is that it cannot tell.
    plan.since ??= Date.now();
    if (terminal(outcome)) continue;
    const forGood = reason === PENDING_REASON;
    if (plan.held || Date.now() - plan.since < (forGood ? 5_000 : 60_000)) unsettled.push(plan);
    else { record({ t: "left-open", id: plan.id }); proveAfterRestart ||= forGood; }
  }
}

/** Lets every write settle for the server (2 seconds, documented), then gives it a reason to look. */
async function reconcile(random) {
  await delay(2_200);
  const name = freshName(random, false);
  return apply(await seal("create", name, fresh(random, { eol: "\n" }), null));
}
async function readAlerts() {
  const ids = [], items = [];
  let cursor;
  do {
    const answer = await server.call("obsidian_save_journal_alerts", { state: "open", limit: 50, ...(cursor ? { cursor } : {}) });
    if (!answer.ok) { log("alerts tool refused: " + JSON.stringify(answer.body ?? answer.lost).slice(0, 300)); break; }
    ids.push(...answer.body.losses.map(loss => loss.alertId));
    items.push(...[...answer.body.losses, ...(answer.body.publicationsToVerify ?? [])].map(item => ({ id: item.alertId, path: item.path, hashes: [...new Set(JSON.stringify(item).match(/\b[0-9a-f]{64}\b/gu) ?? [])] })));
    cursor = answer.body.nextCursor;
  } while (cursor);
  record({ t: "listed", ids, items });
  return items;
}

// A notice must still be there after a restart (rules.mjs, PENDING).
let proveAfterRestart = false;
async function lists() {
  await readAlerts();
  if (!proveAfterRestart) return;
  proveAfterRestart = false;
  await down(); await up(); await readAlerts();
}

// ---- scenarios ----
const pickNote = (random, used, accept = () => true) => {
  const names = [...notes.keys()].filter(name => !used.has(name) && accept(name) && read(name)).sort();
  if (!names.length) return null;
  const name = random.pick(names);
  used.add(name);
  return name;
};
const agentText = name => notes.get(name).agent;

const scenarios = {
  /** Agents create notes, one after the other or at once. */
  async create(random, count) {
    const plans = [];
    for (let i = 0; i < count; i++) {
      const dated = random.chance(0.3);
      plans.push(await seal("create", freshName(random, dated), fresh(random, { dated, eol: random.chance(0.1) ? "\r\n" : "\n", large: random.chance(0.05) }), null));
    }
    if (random.chance(0.5)) await Promise.all(plans.map(plan => apply(plan))); else for (const plan of plans) await apply(plan);
  },
  /** A person's own note, that the server never saw, then rewritten by an agent: the main promise of R3. */
  async "human note, then agent"(random, _used, twice) {
    const dated = random.chance(0.3), name = freshName(random, dated);
    humanWrite(random, name, fresh(random, { dated, eol: random.chance(0.1) ? "\r\n" : "\n", large: random.chance(0.05) }), { inPlace: false, ...(twice ? { announced: true } : {}) });
    if (twice) humanWrite(random, name, append(random, String(read(name))));
    const base = look(name);
    await apply(await seal("replace", name, rewrite(random, String(base)), base));
  },
  async "agent rewrites"(random, used) {
    const name = pickNote(random, used);
    if (!name) return;
    const base = look(name);
    await apply(await seal("replace", name, rewrite(random, String(base)), base));
  },
  /** Another device's version reaches the disk: it adds, or removes a line of the agent's version. */
  async "person adds"(random, used) {
    const name = pickNote(random, used);
    if (name) { humanWrite(random, name, append(random, String(read(name)))); look(name); }
  },
  async "person drops agent text"(random, used) {
    const name = pickNote(random, used), text = name && drop(random, String(read(name)), agentText(name));
    if (text) { humanWrite(random, name, text); look(name); }
  },
  async "sync brings an old version back"(random, used) {
    const name = pickNote(random, used, candidate => !candidate.startsWith(DATED)), now = name && String(read(name));
    const old = now && drop(random, now, agentText(name));
    if (old) change("sync-revert", name, () => writeFileSync(file(name), old));
  },
  async "person deletes"(random, used) {
    const name = pickNote(random, used);
    if (name) { change("delete", name, () => rmSync(file(name))); notes.delete(name); }
  },
  async "person renames"(random, used) {
    const name = pickNote(random, used);
    if (!name) return;
    const to = name.replace(/\.md$/u, " (déplacée).md"), moved = sha(read(name));
    change("rename", name, () => renameSync(file(name), file(to)), { to, movedSha256: moved });
    notes.delete(name);
  },
  /** A person saves between the agent's read and its apply: the apply must refuse and leave that version alone. */
  async "stale plan"(random, used) {
    const name = pickNote(random, used);
    if (!name) return;
    const base = look(name);
    const plan = await seal("replace", name, rewrite(random, String(base)), base);
    humanWrite(random, name, append(random, String(base)));
    await apply(plan);
  },
  /** Another device overwrites the agent's version, and an agent rewrites that version at once, before 2 seconds. */
  async "overwritten, then rewritten at once"(random, used) {
    const name = pickNote(random, used), text = name && drop(random, String(read(name)), agentText(name));
    if (!text) return;
    humanWrite(random, name, text);
    const base = look(name);
    await apply(await seal("replace", name, rewrite(random, String(base)), base));
  },
  /** Two agents read the same version and apply at once: one at most may win. */
  async "two agents, one base"(random, used) {
    const name = pickNote(random, used);
    if (!name) return;
    const base = look(name);
    const plans = [await seal("replace", name, rewrite(random, String(base)), base), await seal("replace", name, rewrite(random, String(base)), base)];
    await Promise.all(plans.map(plan => apply(plan, { during: true })));
    for (const plan of plans) look(name, { id: plan.id });
  },
  /** A person saves while the agent's apply runs, at a random moment. */
  async race(random, used) {
    const name = pickNote(random, used);
    if (!name) return;
    const base = look(name);
    const plan = await seal("replace", name, rewrite(random, String(base)), base);
    const running = apply(plan, { during: true });
    await delay(random.int(1_400));
    humanWrite(random, name, append(random, String(base)));
    await running;
    look(name, { id: plan.id });
  },
  async "several notes at once"(random, used) {
    const plans = [];
    for (let i = 0; i < 3; i++) {
      const name = pickNote(random, used);
      if (!name) break;
      const base = look(name);
      plans.push(await seal("replace", name, rewrite(random, String(base)), base));
    }
    await Promise.all(plans.map(plan => apply(plan)));
  },
};

/** SIGKILL to the server, its write worker or both, at a random moment of an apply; then a restart and a settlement. */
async function interrupted(random, used) {
  scenario = "killed during an apply";
  const name = random.chance(0.7) ? pickNote(random, used) : null;
  let plan;
  if (name) { const base = look(name); plan = await seal("replace", name, rewrite(random, String(base)), base); }
  else plan = await seal("create", freshName(random, random.chance(0.3)), fresh(random, { eol: "\n" }), null);
  const targetProcess = random.pick(["group", "server", "worker"]);
  const running = apply(plan, { during: true });
  await delay(random.int(1_300));
  record({ t: "kill", target: targetProcess, reached: server.kill(targetProcess) });
  await running;
  if (targetProcess === "server") await server.exited;
  if (random.chance(0.3) && name && read(name)) { scenario = "killed, then a person saves"; humanWrite(random, name, append(random, String(read(name)))); }
  await down();
  await up();
  await settle();
  look(plan.name, { id: plan.id });
}

/** One stop point of the product (rules.mjs), reached for certain or not counted. */
async function stopped(random, used, stop) {
  scenario = "stop: " + stop.name;
  const { reached, ...proof } = await stopAt(random, stop, () => stop.kind === "replace" ? pickNote(random, used) : freshName(random, random.chance(0.3)));
  if (proof.name) passage(stop.name, reached, proof);
}
function passage(name, reached, proof) {
  record({ t: "passage", ...proof, name, reached });
  if (reached) passages.set(name, (passages.get(name) ?? 0) + 1);
}
/** Starts the server with that stop point, plays one write into it, then restarts and settles. With `exchanges`, as many
 * plans on that note, one after the other, without any status, recovery or restart in between: the point fires once
 * (witness.mjs). With `outage`, another note: the save
 * journal refuses the displaced version until a recovery has failed, and that note is rewritten during and after it. */
async function stopAt(random, { kind, env, intruder }, choose, { text, person: personText, exchanges = 1, outage } = {}) {
  const seams = path.join(dirs.root, "seams");
  await down();
  rmSync(seams, { recursive: true, force: true });
  mkdirSync(seams);
  await up({ NODE_ENV: "test", OPTIMIKE_TEST_HEADLESS_FAULT_DIR: seams, ...env, R3_CAMPAIGN_WITNESS: seams,
    NODE_OPTIONS: "--no-warnings --import=" + pathToFileURL(path.join(here, "witness.mjs")).href });
  const name = choose();
  if (!name) { await down(); await up(); return { reached: false }; }
  let plan, outcome, placed = 0;
  for (let turn = 0; turn < exchanges; turn++) {
    const base = kind === "replace" ? look(name) : null;
    plan = await seal(kind, name, base ? text?.(String(base)) ?? rewrite(random, String(base)) : fresh(random, { eol: "\n" }), base);
    let person;
    if (intruder) {
      const bytes = Buffer.from(personText ?? append(random, String(base)), "utf8");
      person = intend("human", name, bytes, { inPlace: true });
      durable(path.join(seams, "before-exchange"), bytes);
    }
    if (outage) { plan.held = true; durable(path.join(seams, "fail-capture"), Buffer.alloc(0)); record({ t: "outage", id: plan.id, person }); }
    outcome = await apply(plan, { during: true });
    if (person && !existsSync(path.join(seams, "before-exchange"))) { placed++; record({ t: "done", id: person }); }
    if (outage) {
      const another = async () => { const now = look(outage); return apply(await seal("replace", outage, append(random, String(now)), now)); };
      await settle();
      await another();
      const folder = path.dirname(file(name)), kept = readdirSync(folder).filter(entry => /^\.optimike-.*\.tmp$/u.test(entry)).map(entry => sha(readFileSync(path.join(folder, entry))));
      record({ t: "outage", id: plan.id, lifted: true, kept });
      rmSync(path.join(seams, "fail-capture"));
      relieve();
      await settle();
      await another();
    }
  }
  // Reached, never deduced from an answer: the product's own seam consumed the person's save (it removes the file), and
  // the process the point kills wrote down, from inside the product, that this very point was killing it.
  const point = Object.values(env)[0], witnesses = readdirSync(seams).filter(entry => /^stopped-\d+\.json$/u.test(entry)).map(entry => JSON.parse(readFileSync(path.join(seams, entry), "utf8")));
  const witness = witnesses.find(entry => entry.point === point && entry.stack.some(frame => frame.includes("/dist/services/operations/")));
  const reached = (!intruder || placed === exchanges) && (!point || Boolean(witness));
  await down();
  await up();
  await settle();
  look(name, { id: plan.id });
  return { reached, name, answered: outcome, ...(witness ? { witness } : {}) };
}
// ---- displaced versions whose alert is easily lost, doubled or misnamed (rules.mjs, EXCHANGES) ----
const AFTER_EXCHANGE = STOPS.find(entry => entry.intruder && entry.env.OPTIMIKE_TEST_R3_CRASH === "after_exchange"), INTRUDER = STOPS.find(entry => entry.intruder && !entry.env.OPTIMIKE_TEST_R3_CRASH);
/** Notes made from one text, in which a person saves the same bytes; `displace` has an agent's exchange take them out. */
async function displacing(random, count, stop, personOf, options) {
  const model = fresh(random, { eol: "\n" }), person = personOf(model), names = Array.from({ length: count }, () => freshName(random, false));
  for (const name of names) await apply(await seal("create", name, model, null));
  return { names, person, displace: name => stopAt(random, stop, () => name, { person, text: base => append(random, base), ...options, outage: options?.outage && names[1] }) };
}
async function pairOf(random, label, personOf) {
  const { names, person, displace } = await displacing(random, 2, AFTER_EXCHANGE, personOf);
  const pair = [await displace(names[0]), await displace(names[1])];
  passage(label, pair.every(entry => entry.reached), { notes: names, sha256: sha(Buffer.from(person)) });
  return { names, person, displace };
}
async function single(random, title, label, stop, options) {
  scenario = title;
  const { names, displace } = await displacing(random, options?.outage ? 2 : 1, stop, model => append(random, model), options);
  const { reached, ...proof } = await displace(names[0]);
  passage(label, reached, proof);
}
/** One text on two notes. Then a person closes the first alert, and the same bytes are displaced again in the first note. */
async function identical(random) {
  scenario = "same text, two notes";
  const { names, person, displace } = await pairOf(random, EXCHANGES.pair, model => append(random, model));
  const first = (await readAlerts()).find(item => String(item.id).startsWith("loss:") && item.path === names[0] && item.hashes.includes(sha(Buffer.from(person))));
  if (!first) return;   // the judge says so
  // The product's operator command only takes an answer typed by a person in a terminal, and the campaign does not get
  // around that: it closes the alert of its synthetic journal through the store, as the Obsidian extension does.
  await down();
  const [, seq, triggerSeq] = first.id.split(":").map(Number);
  const journal = createRequire(import.meta.url)(path.join(repo, "plugins/optimike-save-journal/store.cjs")).openJournal({ root: dirs.journal, vault: dirs.vault, syncRoots: [] });
  try { journal.resolveDisappearance(seq, triggerSeq, "ignored"); } finally { journal.close(); }
  record({ t: "closed", id: first.id, path: first.path });
  passage(EXCHANGES.again, (await displace(names[0])).reached, { notes: names.slice(0, 1), closed: first.id });
}
/** A new case is one name in EXCHANGES (rules.mjs) and one entry here: its minimum, its place in a pilot, its line in the
 * verdict and --case follow. */
const CASES = {
  identical: { names: [EXCHANGES.pair, EXCHANGES.again], play: identical },
  empty: { names: [EXCHANGES.empty], play: random => { scenario = "empty version, two notes"; return pairOf(random, EXCHANGES.empty, () => ""); } },
  next: { names: [EXCHANGES.next], play: random => single(random, "next plan after a stop", EXCHANGES.next, AFTER_EXCHANGE, { exchanges: 2 }) },
  recorded: { names: [EXCHANGES.recorded], play: random => single(random, "stop after the alert", EXCHANGES.recorded, RECORDED) },
  outage: { names: [EXCHANGES.outage], play: random => single(random, "capture refused", EXCHANGES.outage, INTRUDER, { outage: true }) },
};

// ---- the minimums of rules.mjs, shared out between the tranches ----
const passages = new Map();
const share = total => Math.floor(total / tranches) + (tranche < total % tranches ? 1 : 0);
/** What this tranche still owes: for each stop point, and for deletions and renames, its share of the campaign's minimum. */
function owed() {
  if (!minimums) return [];
  const all = STOPS.flatMap(stop => Array.from({ length: MINIMUMS.stop }, () => stop.name)), mine = new Map();
  all.forEach((name, index) => { if (index % tranches === tranche) mine.set(name, (mine.get(name) ?? 0) + 1); });
  mine.set("delete", share(MINIMUMS.delete)); mine.set("rename", share(MINIMUMS.rename));
  for (const name of Object.values(EXCHANGES)) mine.set(name, share(leastOf(name)));
  return [...mine].filter(([name, wanted]) => (passages.get(name) ?? 0) < wanted).map(([name]) => name);
}

// ---- rounds ----
async function play(name, random, used, ...rest) {
  scenario = name;
  await scenarios[name](random, used, ...rest);
}
async function fullRound(random) {
  const used = new Set();
  await up();
  scenario = "create";
  await scenarios.create(random, 5);
  await play("human note, then agent", random, used, false);
  await play("human note, then agent", random, used, true);
  for (const name of ["person adds", "person drops agent text", "person adds", "person adds", "person drops agent text", "person adds"]) await play(name, random, used);
  await play(["person deletes", "person renames", "sync brings an old version back"][(tranche + round) % 3], random, used);
  scenario = "reconciliation"; await reconcile(random);
  used.clear();
  await play("agent rewrites", random, used);
  await play(random.pick(["two agents, one base", "several notes at once"]), random, used);
  await play("stale plan", random, used);
  await play("overwritten, then rewritten at once", random, used);
  await play("race", random, used);
  await play("race", random, used);
  await interrupted(random, used);
  // One stop point per round: first those this tranche still owes, then each in turn.
  const due = owed();
  // One displaced case per round while this tranche owes some; a pilot shares each of them out once, in its first round.
  const cases = Object.values(CASES);
  for (const { play: displaced } of minimums ? cases.filter(({ names }) => names.some(name => due.includes(name))).slice(0, 1) : cases.filter((_, index) => round === 1 && index % tranches === tranche)) await displaced(random);
  await stopped(random, used, STOPS.find(stop => due.includes(stop.name)) ?? STOPS[(tranche * 5 + round - 1) % STOPS.length]);
}
/** One stop point alone, for calibration. */
async function stopRound(random) {
  await up();
  scenario = "create"; await scenarios.create(random, 1);
  await stopped(random, new Set(), STOPS.find(stop => stop.name === option("stop")));
}
/** One displaced case alone (--case, the identical versions by default), for calibration and for a check of a version. */
async function displacedRound(random) { await up(); await CASES[option("case", "identical")].play(random); }
/** For calibration: the server stops between an exchange and its confirmation, and a person saves before it is back. */
async function pendingRound(random) {
  const race = fault !== "unknown-without-race";
  await up(race ? { NODE_ENV: "test", OPTIMIKE_TEST_R3_CRASH: "after_publication" } : {});
  // A creation stops at the same point: the note is the person's own.
  const name = freshName(random, false);
  scenario = "saved between the exchange and its confirmation";
  humanWrite(random, name, fresh(random, { eol: "\n" }), { inPlace: false });
  const base = look(name), plan = await seal("replace", name, append(random, String(base)), base);
  await apply(plan, { during: true });
  if (race) { humanWrite(random, name, append(random, String(read(name)))); await down(); await up(); }
  for (let tries = 0; tries < 20 && unsettled.length; tries++) { await delay(3_000); await settle(); }
}
/** For calibration: a creation whose worker stops before its private file is identified, then the campaign's own SIGKILL
 * to the server before any final answer (rules.mjs, KILLED). */
async function killedRound(random) {
  const kill = fault !== "failed-without-kill";
  await up(kill ? { NODE_ENV: "test", OPTIMIKE_TEST_HEADLESS_CREATE_CRASH: "after_intent" } : {});
  scenario = "killed during an apply";
  const plan = await seal("create", freshName(random, false), fresh(random, { eol: "\n" }), null);
  await apply(plan, { during: true });
  if (kill) { record({ t: "kill", target: "group", reached: server.kill("group") }); await down(); await up(); }
  for (let tries = 0; tries < 20 && unsettled.length; tries++) { await settle(); if (unsettled.length) await delay(3_000); }
}
/** A short fixed round that reaches every obligation of the judge, for calibration. */
async function calibrationRound(random) {
  const used = new Set();
  await up({ NODE_ENV: "test", OPTIMIKE_TEST_HEADLESS_FAULT_DIR: path.join(dirs.root, "seams") });
  scenario = "create"; await scenarios.create(random, 4);
  await play("human note, then agent", random, used, true);
  await play("agent rewrites", random, used);
  await play("person drops agent text", random, used);
  await play("person adds", random, used);
  scenario = "a person's save right before the exchange";
  // On a note of its own, without server dates: the control must depend on the displaced version alone.
  const name = freshName(random, false);
  await apply(await seal("create", name, fresh(random, { eol: "\n" }), null));
  await displacedOnce(random, name, base => rewrite(random, base));
}
/** An agent's replacement during which a person saves, right before the exchange: that agent's write is never confirmed. */
async function displacedOnce(random, name, textOf) {
  const base = look(name), bytes = Buffer.from(append(random, String(base)), "utf8");
  const plan = await seal("replace", name, textOf(String(base)), base);
  const person = intend("human", name, bytes, { inPlace: true });
  durable(path.join(dirs.root, "seams", "before-exchange"), bytes);
  await apply(plan, { during: true });
  if (existsSync(path.join(dirs.root, "seams", "before-exchange"))) rmSync(path.join(dirs.root, "seams", "before-exchange"));
  else record({ t: "done", id: person });
  look(name, { id: plan.id });
}

/** For calibration (rules.mjs, NOT_REQUIRED): a confirmed agent version, a rewrite that keeps its lines, then an unconfirmed
 * one that drops one of them. The rewrite in the middle is not confirmed either, or, in the neighbour case, it is. */
async function supersededRound(random, neighbour) {
  await up({ NODE_ENV: "test", OPTIMIKE_TEST_HEADLESS_FAULT_DIR: path.join(dirs.root, "seams") });
  scenario = neighbour ? "two confirmed versions, then lines dropped" : "one confirmed version, kept, then lines dropped";
  const name = freshName(random, false), first = fresh(random, { eol: "\n" });
  await apply(await seal("create", name, first, null));
  if (neighbour) { const base = look(name); await apply(await seal("replace", name, append(random, String(base)), base)); }
  else await displacedOnce(random, name, base => append(random, base));
  await displacedOnce(random, name, base => drop(random, base, first));
}

/** For calibration: a person drops a line that two confirmed agent versions held, the server sees it, then the person saves
 * again without losing anything. The alert names the change that took the line away, not the last one. */
async function twiceRound(random) {
  await up();
  scenario = "a person drops a line, then saves again";
  const name = freshName(random, false), first = fresh(random, { eol: "\n" });
  await apply(await seal("create", name, first, null));
  const base = look(name);
  await apply(await seal("replace", name, append(random, String(base)), base));
  humanWrite(random, name, drop(random, String(read(name)), first), { inPlace: false });
  look(name);
  await reconcile(random);
  humanWrite(random, name, append(random, String(read(name))), { inPlace: false });
  look(name);
}
/** For calibration: on two notes whose dates the server sets, an agent's exchange displaces a person's version, without then
 * with a stop right after it. The agent's first version only lost its modification date, which the server moved forward. */
async function datedRound(random) {
  await up({ NODE_ENV: "test", OPTIMIKE_TEST_HEADLESS_FAULT_DIR: path.join(dirs.root, "seams") });
  scenario = "dated note, displaced version";
  const names = [freshName(random, true), freshName(random, true)];
  for (const name of names) await apply(await seal("create", name, fresh(random, { dated: true, eol: "\n" }), null));
  await delay(31_000);   // the date manager's default interval between two updates of that field
  await displacedOnce(random, names[0], base => append(random, base));
  passage("dated note, then a stop", (await stopAt(random, AFTER_EXCHANGE, () => names[1], { text: base => append(random, base) })).reached, { notes: names });
}

/** Fills a small filesystem to its last byte, and gives the function that empties it again. */
function fill(place) {
  const ballast = path.join(disks[place], "ballast"), fd = openSync(ballast, "w");
  try { for (let size = 1 << 20; size >= 1; size >>= 1) for (;;) { try { if (writeSync(fd, Buffer.alloc(size, 1)) < size) break; } catch (error) { if (error.code !== "ENOSPC") throw error; break; } } } finally { closeSync(fd); }
  return () => rmSync(ballast);
}
/** One real full disk: at the save journal, at the vault (with its staging directory) or at the server's state, between an
 * agent's plan and its apply; or at the save journal while a person overwrites an agent's note. */
async function diskRound(random) {
  const name = option("case"), [place, act] = name.split("/");
  await up();
  scenario = "create"; await scenarios.create(random, 2);
  await play("human note, then agent", random);
  await delay(2_200);
  scenario = "disk full: " + name;
  const note = pickNote(random, new Set());
  let plan, reached;
  if (act !== "person") {
    const base = act === "replace" ? look(note) : null, text = fresh(random, { eol: "\n", large: true });
    const own = base && String(base).startsWith("---") ? rewrite(random, String(base)) : text;
    plan = await seal(act, base ? note : freshName(random, false), base ? own : text, base);
  }
  const empty = fill(place);
  if (act === "person") {
    humanWrite(random, note, drop(random, String(read(note)), agentText(note)));
    look(note);
    await delay(2_200);
    freshReceipt(dirs);
    // The reconciliation of this plan runs into the full disk.
    const probe = await seal("create", freshName(random, false), fresh(random, { eol: "\n" }), null);
    reached = await apply(probe) !== "committed";
  } else reached = await apply(plan) !== "committed";
  empty();
  relieve();
  record({ t: "passage", name: "disk " + name, reached });
  await down(); await up();
  for (let tries = 0; tries < 9; tries++) { await settle(); if (!unsettled.length) break; await delay(5_000); }
  if (plan) look(plan.name, { id: plan.id });
}

async function main() {
  const resumed = existsSync(dirs.registry);
  if (!resumed) {
    await prepareVault(repo, dirs);
    for (const folder of FOLDERS) for (const top of [RAW, DATED]) if (folder) { mkdirSync(path.join(dirs.vault, top, folder), { recursive: true }); }
    mkdirSync(path.join(dirs.root, "seams"), { recursive: true });
  } else {
    // A registry cut in the middle of a line by a stop: the incomplete line recorded nothing that was then attempted.
    const text = readFileSync(dirs.registry, "utf8"), whole = text.slice(0, text.lastIndexOf("\n") + 1);
    if (whole !== text) durable(dirs.registry, whole);
    const texts = new Map(), plans = new Map(), open = new Map(), undone = new Map();
    let changing;
    for (const entry of whole.split("\n").filter(Boolean).map(line => JSON.parse(line))) {
      if (entry.t === "save" && entry.by === "human") undone.set(entry.id, entry);
      if (entry.t === "done") undone.delete(entry.id);
      if (entry.t === "start") open.set(entry.id, entry);
      if ((entry.t === "claim" && terminal(entry.outcome)) || entry.t === "left-open") open.delete(entry.id);
      if (entry.t === "passage" && entry.reached) passages.set(entry.name, (passages.get(entry.name) ?? 0) + 1);
      if (entry.t === "change") passages.set(entry.kind, (passages.get(entry.kind) ?? 0) + 1);
      if (entry.t === "changing") changing = entry; else if (entry.t === "change") changing = undefined;
      if (entry.t === "save") { texts.set(entry.id, entry); round = Math.max(round, entry.round); }
      if (entry.t === "claim" && entry.outcome === "committed") plans.set(texts.get(entry.id).path, entry.id);
      if (entry.t === "change" && entry.sha256 === null) plans.delete(entry.path);
    }
    for (const [name, id] of plans) notes.set(name, { agent: readFileSync(path.join(dirs.blobs, id), "utf8") });
    registry = openSync(dirs.registry, "a");
    // What the stopped actor did and had no time to write down is read from the disk.
    for (const entry of undone.values()) { const bytes = read(entry.path); if (bytes && sha(bytes) === entry.sha256) record({ t: "done", id: entry.id, late: true }); }
    if (changing) { const bytes = read(changing.path); if ((bytes ? sha(bytes) : null) !== changing.before) noteChange(changing.kind, changing.path, { to: changing.to, movedSha256: changing.movedSha256, late: true }); }
    for (const entry of open.values()) unsettled.push({ id: entry.id, kind: entry.kind, planRef: entry.planRef, name: texts.get(entry.id).path, text: readFileSync(path.join(dirs.blobs, entry.id), "utf8") });
    log(`resumed after round ${round}, ${unsettled.length} plan(s) to settle`);
  }
  registry ??= openSync(dirs.registry, "a");
  for (;;) {
    round++;
    serial = nonce = created = 0;
    const random = stream(seed, tranche, round), startedAt = Date.now();
    record({ t: "round", round, resumed });
    await ({ calibration: calibrationRound, disk: diskRound, stop: stopRound, pending: pendingRound, displaced: displacedRound, killed: killedRound, superseded: supersededRound, twice: twiceRound, dated: datedRound, neighbour: random => supersededRound(random, true), full: fullRound })[profile](random);
    scenario = "checkpoint"; await settle(); await reconcile(random);
    await lists();
    await down();
    // The last reconciliation of the round is a restart's: nothing is asked of the server but to start.
    if (profile === "calibration") { await up(); await readAlerts(); await down(); }
    const verdict = path.join(dirs.judged, `round-${round}.json`);
    const judge = () => {
      // The judge reads the small filesystems from a plain copy: they vanish with this process.
      if (disks) for (const place of ["vault", "journal"]) { rmSync(kept[place], { recursive: true, force: true }); cpSync(dirs[place], kept[place], { recursive: true }); }
      spawnSync(process.execPath, ["--no-warnings", path.join(here, "judge.mjs"), dirs.root, "--json", verdict], { stdio: "inherit" });
      return JSON.parse(readFileSync(verdict, "utf8"));
    };
    let result = judge();
    // Enough saves, but a plan interrupted late in the round is still open: wait for the end of the stopped server's lease,
    // not for a whole round. A plan that stays open after that is left to one more round, never forgotten.
    if (profile === "full" && result.verdict !== "INVALID" && (result.saves?.counted ?? 0) >= target && unsettled.length && !owed().length) {
      await up();
      for (let tries = 0; tries < 8 && unsettled.length; tries++) { await delay(5_000); await settle(); }
      await reconcile(random); await lists(); await down();
      result = judge();
    }
    writeFileSync(path.join(dirs.rounds, `${round}.json`), JSON.stringify({ round, seconds: (Date.now() - startedAt) / 1000, counted: result.saves?.counted ?? 0, verdict: result.verdict }));
    log(`round ${round}: ${result.verdict} ${result.saves?.counted ?? 0}/${target} saves, ${Math.round((Date.now() - startedAt) / 1000)} s ${JSON.stringify(result.violationsByKind ?? result.reason)}`);
    if (result.verdict === "RED" || result.verdict === "INVALID") process.exitCode = result.verdict === "RED" ? 3 : 4;
    if (result.verdict === "INVALID" || (result.verdict === "RED" && minimums) || profile !== "full" || ((result.saves?.counted ?? 0) >= target && !unsettled.length && !owed().length)) break;
  }
  closeSync(registry);
  // The vault lock lives in the account's state directory by design: remove this tranche's, named by its own marker.
  const binding = readFileSync(path.join(dirs.vault, ".optimike-headless-test-vault"), "utf8").trim();
  if (/^[0-9a-f]{64}$/u.test(binding)) rmSync(path.join(process.env.HOME, ".local/state/optimike-mcp/headless/locks", binding), { recursive: true, force: true });
  rmSync(dirs.logs, { recursive: true, force: true });
}
process.on("exit", () => server?.kill("group"));
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => process.exit(130));
await main();
