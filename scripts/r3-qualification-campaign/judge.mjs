#!/usr/bin/env node
// The external judge of the R3 qualification campaign.
//
//   node judge.mjs <tranche directory> [--json <file>]
//
// It imports nothing of the product, and nothing of the actor. It knows what must exist from its own registry (the exact
// bytes of every save, written down before the save was attempted) and looks for them itself: on the vault's disk, and in
// a private copy of the save journal's SQLite files. An answer of the server is only ever a claim to check, never a proof.
// It runs while no server runs. Anything it cannot read makes the run INVALID, never green.
import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { FAILED_AT, KILLED_REASON, OUTAGE_REASONS, PENDING_REASON } from "./rules.mjs";

const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const DATE_LINE = /^(?:created_at|updated_at): \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/u;
/** A note is settled for the server's reconciliation once it is older than this (documented: 2 seconds). */
const SETTLED_MS = 2_000;
/** The bytes without the lines of the server's date fields, inside the frontmatter only. A block that holds nothing else
 * is one the server added to a note without frontmatter: it goes with them. */
export function undated(bytes) {
  const text = bytes.toString("utf8"), eol = text.includes("\r\n") ? "\r\n" : "\n", lines = text.split(eol);
  if (lines[0] !== "---") return bytes;
  const end = lines.indexOf("---", 1);
  if (end < 0) return bytes;
  const kept = lines.filter((line, index) => index > end || !DATE_LINE.test(line));
  return Buffer.from((end > 1 && kept[1] === "---" ? kept.slice(2) : kept).join(eol), "utf8");
}
/** The content lines of a version: what a person would miss. Every generated line is unique to its save. */
const linesOf = bytes => new Set(bytes.toString("utf8").split(/\r?\n/u).map(line => line.trimEnd()).filter(line => line && line !== "---" && !DATE_LINE.test(line)));
const keeps = (later, earlier) => { const all = linesOf(later); return [...linesOf(earlier)].every(line => all.has(line)); };

export function readRegistry(file) {
  const lines = readFileSync(file, "utf8").split("\n");
  // Only the last line can be incomplete: the actor was stopped while it wrote it.
  if (lines.at(-1) !== "") lines.pop();
  return lines.filter(Boolean).map((line, index) => ({ ...JSON.parse(line), index }));
}

function notesOnDisk(vault) {
  const found = new Map(), kept = [];
  for (const name of readdirSync(vault, { recursive: true }).map(name => name.split(path.sep).join("/"))) {
    if (name.startsWith(".obsidian")) continue;
    const file = path.join(vault, name), stat = lstatSync(file);
    if (stat.isDirectory()) continue;
    const base = path.basename(name);
    if (/^\.optimike-[0-9a-f-]{36}\.tmp$/u.test(base)) kept.push({ name, bytes: readFileSync(file) });
    else if (base.endsWith(".md")) found.set(name, readFileSync(file));
    else if (name !== ".optimike-headless-test-vault") found.set(name, readFileSync(file));
  }
  return { found, kept };
}

/** Everything the judge needs from the save journal, read from a private copy so that a journal left hot by a kill is
 * recovered there and never in the original. */
function readJournal(root) {
  const folders = readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name);
  if (folders.length !== 1) throw new Error(`expected one journal folder in ${root}, found ${folders.length}`);
  const scratch = mkdtempSync(path.join(os.tmpdir(), "r3-judge-"));
  try {
    cpSync(path.join(root, folders[0]), scratch, { recursive: true });
    const file = readdirSync(scratch).find(name => /^journal-generation-\d+\.sqlite$/u.test(name));
    if (!file) throw new Error("no journal file");
    const db = new DatabaseSync(path.join(scratch, file));
    try {
      if (db.prepare("PRAGMA integrity_check").get().integrity_check !== "ok") throw new Error("journal file is corrupt");
      const table = name => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name));
      const blobs = new Map(db.prepare("SELECT sha256, bytes FROM blobs").all().map(row => [row.sha256, Buffer.from(row.bytes ?? [])]));
      const versions = new Map();
      const refer = (name, hash) => { if (!name || !hash) return; if (!versions.has(name)) versions.set(name, new Set()); versions.get(name).add(hash); };
      for (const row of db.prepare("SELECT path, fromPath, sha256, previousSha256 FROM entries").all()) {
        refer(row.path, row.sha256); refer(row.path, row.previousSha256); refer(row.fromPath, row.sha256);
      }
      if (table("prepared_versions")) for (const row of db.prepare("SELECT path, sha256, baseSha256 FROM prepared_versions").all()) {
        refer(row.path, row.sha256); refer(row.path, row.baseSha256);
      }
      const alerts = db.prepare("SELECT seq, triggerSeq, report, resolvedMs FROM disappearances").all().map(row => {
        const report = JSON.parse(row.report);
        return { id: `loss:${row.seq}:${row.triggerSeq}`, path: report.path, sha256: report.sha256, open: row.resolvedMs === null, kind: report.kind ?? "loss",
          plan: report.displacedByPlanId ?? null, head: report.headSha256 ?? null, missing: (report.details?.missing ?? []).map(line => line.trimEnd()) };
      });
      // Every other row of the journal as text: where an alert of a form this judge does not know must be stored.
      const others = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map(row => row.name).filter(name => !/^(?:sqlite_.*|blobs|entries|prepared_versions|disappearances)$/u.test(name));
      const records = others.flatMap(name => db.prepare(`SELECT * FROM "${name}"`).all().map(row => JSON.stringify(row, (_, value) => typeof value === "bigint" || value instanceof Uint8Array ? String(value.length ?? value) : value)));
      const unconfirmed = new Set(table("prepared_versions") ? db.prepare("SELECT planId FROM prepared_versions WHERE publishedSeq IS NULL").all().map(row => row.planId) : []);
      const refusals = table("capture_refusals") ? db.prepare("SELECT count(*) AS n FROM capture_refusals").get().n : 0;
      const causes = table("refusal_causes") ? db.prepare("SELECT count(*) AS n FROM refusal_causes").get().n : 0;
      return { blobs, versions, alerts, records, unconfirmed, refusals: Number(refusals), causes: Number(causes) };
    } finally { db.close(); }
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

export function judge(directory) {
  const records = readRegistry(path.join(directory, "registry.jsonl"));
  const expected = id => {
    const bytes = readFileSync(path.join(directory, "expected", id));
    const save = saves.get(id);
    if (sha(bytes) !== save.sha256) throw new Error(`the registry's own copy of ${id} is damaged`);
    return bytes;
  };
  const saves = new Map(), steps = [], seen = [], triggers = [], listed = [], outages = [], closed = new Map();
  for (const record of records) {
    if (record.t === "save") saves.set(record.id, { ...record, claims: [] });
    else if (record.t === "start") Object.assign(saves.get(record.id), { start: record.index, planRef: record.planRef });
    else if (record.t === "done") Object.assign(saves.get(record.id), { done: record.index, doneAt: record.at });
    else if (record.t === "claim") saves.get(record.id).claims.push(record);
    else if (record.t === "change") steps.push(record);
    else if (record.t === "seen") seen.push(record);
    else if (record.t === "trigger") triggers.push(record);
    else if (record.t === "listed") listed.push(record);
    else if (record.t === "outage") outages.push(record);
    else if (record.t === "closed") closed.set(record.id, record.index);
  }
  if (!saves.size) throw new Error("the registry holds no save");
  const bytesOf = new Map([...saves.keys()].map(id => [id, expected(id)]));
  const { found: disk, kept } = notesOnDisk(path.join(directory, "vault"));
  const store = readJournal(path.join(directory, "save-journal"));

  // Identity of bytes: exact for a person's save; outside the date lines for an agent's save the server dates.
  const undatedCache = new Map();
  const undatedSha = bytes => { const key = sha(bytes); if (!undatedCache.has(key)) undatedCache.set(key, sha(undated(bytes))); return undatedCache.get(key); };
  const isSave = (save, bytes) => save.dated ? undatedSha(bytes) === undatedSha(bytesOf.get(save.id)) : sha(bytes) === save.sha256;
  const observed = new Map(records.filter(record => record.t === "seen" && record.sha256 && record.blob).map(record => [record.sha256, record]));
  const observedBytes = hash => readFileSync(path.join(directory, "expected", "seen-" + hash));
  const matches = (save, hash) => hash !== null && (save.dated ? observed.has(hash) && undatedSha(observedBytes(hash)) === undatedSha(bytesOf.get(save.id)) : hash === save.sha256);

  const violations = [];
  const violate = (kind, save, detail, cause, extra = {}) => violations.push({ kind, ...(cause ? { cause } : {}), ...extra, ...(save ? { id: save.id, path: save.path, scenario: save.scenario, by: save.by, round: save.round } : {}), detail });

  // 1. What happened at each path, in order. An agent's save counts from its claim, or from its bytes seen on disk: from
  // the first of the two, since a plan stopped after its exchange may get its last answer long after the next one.
  const byPath = new Map();
  const push = (name, item) => { if (!byPath.has(name)) byPath.set(name, []); byPath.get(name).push(item); };
  for (const save of saves.values()) {
    const claim = save.claims.at(-1);
    save.committed = claim?.outcome === "committed";
    save.observed = seen.some(record => record.path === save.path && matches(save, record.sha256))
      || (disk.has(save.path) && isSave(save, disk.get(save.path)));
    if (save.by === "human") { if (save.done !== undefined) { save.accepted = true; push(save.path, { save, from: save.index, to: save.done, at: save.doneAt }); } continue; }
    save.accepted = save.committed;
    const first = seen.find(record => record.path === save.path && record.index > (save.start ?? save.index) && matches(save, record.sha256));
    if (save.committed || save.observed) push(save.path, { save, from: save.start ?? save.index, to: Math.min(claim?.index ?? records.length, first?.index ?? Infinity) });
  }
  for (const step of steps) push(step.path, { step, from: step.index, to: step.index, at: step.at });

  // Out of the server's reach (rules.mjs, OUT_OF_REACH): replaced by a person before any agent asked anything about the
  // note, AND announced by the campaign before it was written. Anything else a person loses is judged like the rest.
  const needSignal = new Map(), transient = new Set(), outOfReach = new Set();
  const unasked = (name, before) => ![...saves.values()].some(save => save.by === "agent" && save.path === name && save.index < before);
  let foreseen = 0;
  for (const [name, items] of byPath) {
    items.sort((a, b) => a.to - b.to);
    // A person's write that overlaps an agent's apply: the disk seen once both were over says which came last.
    for (let i = 0; i + 1 < items.length; i++) {
      const [first, second] = [items[i], items[i + 1]];
      if (second.from > first.to || !first.save || !second.save || first.save.by === second.save.by) continue;
      const after = seen.find(record => record.path === name && record.index > second.to && !record.during);
      if (after && matches(first.save, after.sha256) && !matches(second.save, after.sha256)) { items[i] = second; items[i + 1] = first; }
    }
    let current = null, agent = null, confirmed = null;
    // Every change that took lines of the last agent's version away, in order: the journal names as head the content it
    // read at its reconciliation, which is the change that lost the line or any later one.
    let since = [];
    const committed = [];
    items.forEach((item, position) => {
      const next = items[position + 1];
      if (item.save?.by === "agent") {
        const { save } = item;
        const base = current && (current.save ? isBase(save, current.save) : save.base === current.step.sha256);
        // Planned on another version than the one it replaced: a person's save was displaced and must be reported.
        if (current?.save?.by === "human" && !base) needSignal.set(current.save.id, { save: current.save, cause: "displaced", plan: save.planRef.split(":").at(-1), why: "displaced by " + save.id });
        // The agent's last committed version replaced by an effect that was never committed, even after others that kept its
        // lines: an alert on it is right, not required.
        // So is an alert on an earlier committed version whose lines the last one had taken over: the journal reports a
        // line under the version that first held it.
        if (confirmed && !save.committed) {
          const left = linesOf(bytesOf.get(save.id)), gone = [...linesOf(bytesOf.get(confirmed.id))].filter(line => !left.has(line));
          for (const earlier of committed) if (gone.some(line => linesOf(bytesOf.get(earlier.id)).has(line))) transient.add(earlier.id);
        }
        if (save.committed) { confirmed = save; committed.push(save); }
        agent = save; current = item; since = [];
        return;
      }
      const content = item.save ? bytesOf.get(item.save.id) : item.step.blob ? observedBytes(item.step.sha256) : null;
      if (current?.save?.by === "human" && current.save.announced) foreseen++;
      if (current?.save?.by === "human" && current.save.announced && unasked(name, item.from)) outOfReach.add(current.save.id);
      if (agent && agent.committed && (content === null || !keeps(content, bytesOf.get(agent.id)))) {
        // Required once a settled reconciliation saw the loss, or once a governed write was planned on the lossy version.
        since.push(content);
        const until = next ? records[next.to]?.at ?? Infinity : Infinity;
        const judged = triggers.some(trigger => trigger.index > item.to && trigger.startedAt >= item.at + SETTLED_MS && trigger.startedAt < until);
        const absorbed = next?.save?.by === "agent" && next.save.committed && item.save && isBase(next.save, item.save);
        if (judged || absorbed || !next) needSignal.set(agent.id, { save: agent, cause: absorbed && !judged ? "overwritten-then-rewritten" : content === null ? "removed" : "overwritten", by: content, heads: [...since], why: absorbed && !judged ? "lost, then replaced by " + next.save.id + " before a reconciliation" : "lost" });
        else transient.add(agent.id);
      }
      current = item;
    });
  }
  function isBase(agentSave, previous) { return agentSave.base !== null && matches(previous, agentSave.base); }

  // 2. Every accepted save must be readable somewhere, byte for byte, by the judge itself.
  const journalHolds = save => [...(store.versions.get(save.path) ?? [])].some(hash => {
    const bytes = store.blobs.get(hash);
    return bytes && sha(bytes) === hash && isSave(save, bytes);
  });
  const recovery = { disk: 0, journal: 0, keptFile: 0 };
  let counted = 0, lost = 0, reachable = 0;
  for (const save of saves.values()) {
    const where = disk.has(save.path) && isSave(save, disk.get(save.path)) ? "disk" : journalHolds(save) ? "journal"
      : kept.some(file => isSave(save, file.bytes)) ? "keptFile" : null;
    save.where = where;
    if (!save.accepted && !save.observed) continue;
    if (outOfReach.has(save.id)) { if (where) reachable++; continue; }
    if (save.accepted) counted++;
    if (where) { if (save.accepted) recovery[where]++; } else { lost++; violate("unrecoverable", save, "its exact bytes are neither on disk nor in the save journal"); }
  }
  for (const [hash, bytes] of store.blobs) if (sha(bytes) !== hash) violate("altered-bytes", null, `the journal keeps other bytes under ${hash.slice(0, 12)} (${bytes.length} bytes)`);

  // 3. Every disappearance must have left a durable signal that names this version at this path.
  const lastList = listed.at(-1);
  if (!lastList || triggers.some(trigger => trigger.index > lastList.index)) throw new Error("the tranche stopped before its checkpoint (no list of alerts after the last reconciliation): resume it");
  if (foreseen !== outOfReach.size) violate("reach-mismatch", null, `${outOfReach.size} saves out of reach, ${foreseen} announced`);
  const signals = { alert: 0, olderVersion: 0 };
  const names = (alert, save) => alert.path === save.path && (alert.sha256 === save.sha256 || (save.dated && store.blobs.has(alert.sha256) && isSave(save, store.blobs.get(alert.sha256))));
  // A line an agent's version took over from an earlier agent's version of the same note is reported under that earlier
  // one. The loss is then signalled only if open alerts on this very change quote every line that is gone.
  const quoted = (save, by, heads) => {
    if (!by) return false;
    // The head of such an alert is one of the changes that took lines of this version away, never an older content; and a
    // line counts as quoted only by an alert whose own head lacks it.
    const lacking = new Map(heads.filter(Boolean).map(bytes => [sha(bytes), linesOf(bytes)]));
    const older = store.alerts.filter(alert => alert.open && alert.path === save.path && lacking.has(alert.head)
      && [...saves.values()].some(other => other.committed && other.index < save.index && names(alert, other)));
    const after = linesOf(by), all = new Set(older.flatMap(alert => alert.missing.filter(line => !lacking.get(alert.head).has(line))));
    return older.length > 0 && [...linesOf(bytesOf.get(save.id))].every(line => after.has(line) || all.has(line));
  };
  // Any other form of alert counts too, if the server lists it for this note with this version's digest, and the journal
  // stores it. A receipt, or a notice that only names the agent's version, never does (rules.mjs, DISPLACED).
  const shown = (save, plan = "") => store.records.some(text => text.includes(save.sha256) && text.includes(plan))
    && (lastList.items ?? []).find(item => !used.has(item.id) && !String(item.id).startsWith("loss:") && item.path === save.path && item.hashes.includes(save.sha256) && (!plan || item.hashes.includes(plan)));
  // One alert covers one exchange, and names its plan (rules.mjs, COUNTED_BY_EXCHANGE). An alert the campaign itself closed, as a person does,
  // covers only what was displaced before that; an alert closed by anything else covers nothing.
  const used = new Set();
  const own = (save, plan) => {
    const covering = store.alerts.filter(alert => !used.has(alert.id) && names(alert, save) && (!plan || alert.plan === plan) && (alert.open || closed.get(alert.id) > save.done));
    return covering.find(alert => !alert.open) ?? covering[0] ?? shown(save, plan);
  };
  const required = [...needSignal.values()].sort((a, b) => a.save.index - b.save.index);
  // Every alert under its own plan first: what is left over can only be an alert under another one.
  for (const entry of required) { entry.alert = own(entry.save, entry.plan); if (entry.alert && entry.plan) used.add(entry.alert.id); }
  for (const { save, why, by, cause, plan, alert, heads } of required) {
    if (alert) { signals.alert++; continue; }
    if (save.by === "agent" && quoted(save, by, heads)) { signals.olderVersion++; continue; }
    const other = plan && own(save);
    if (other) { used.add(other.id); violate("misnamed-alert", save, `${why}: its alert ${other.id} names plan ${String(other.plan).slice(0, 16)}, not ${plan.slice(0, 16)}`, cause, { plan, alert: other.id }); }
    else violate("unsignalled", save, why + ": no open alert names this version at this path", cause, { plan });
  }
  // The same loss reported twice: more alerts on a displaced version than exchanges that displaced it, or several alerts
  // on one version and one change of the note.
  const groups = Object.values(Object.groupBy(store.alerts.filter(alert => alert.kind === "loss"), alert => JSON.stringify([alert.path, alert.sha256])));
  const duplicates = groups.flatMap(alerts => {
    const exchanges = [...needSignal.values()].filter(entry => entry.cause === "displaced" && names(alerts[0], entry.save)).length;
    const extra = exchanges ? alerts.length - exchanges : alerts.length - new Set(alerts.map(alert => alert.head)).size;
    return extra > 0 ? [{ path: alerts[0].path, sha256: alerts[0].sha256, extra, alerts: alerts.map(alert => alert.id) }] : [];
  });
  for (const entry of duplicates) violate("duplicate-alert", null, `${entry.path}, ${entry.sha256?.slice(0, 12)}: ${entry.alerts.join(", ")} for ${entry.alerts.length - entry.extra} loss(es)`);
  // While the save journal refused a displaced version, its plan must stay open and its bytes next to the note.
  for (const { id, person, index } of outages.filter(record => !record.lifted && saves.get(record.person).done !== undefined)) {
    const save = saves.get(id), lifted = outages.find(record => record.lifted && record.id === id && record.index > index);
    const end = lifted?.index ?? records.find(record => record.t === "server" && record.index > index)?.index ?? Infinity;
    const settled = save.claims.find(claim => claim.index > index && claim.index < end && ["committed", "conflict", "rejected", "failed"].includes(claim.outcome));
    if (settled) violate("outage-not-held", save, `answered ${settled.outcome}/${settled.reason} while the save journal refused the displaced version`);
    if (lifted && !lifted.kept.includes(saves.get(person).sha256)) violate("outage-not-held", save, "the displaced version was not kept next to the note while the save journal refused it");
  }
  // The answers of an outage are admitted while it lasts: on the last answer of a plan, any other time is a violation.
  for (const save of saves.values()) {
    const claim = save.claims.at(-1);
    if (!OUTAGE_REASONS.includes(claim?.reason)) continue;
    const begun = outages.findLast(record => record.index < claim.index);
    if (!begun || begun.lifted || claim.reason === OUTAGE_REASONS[0]) violate("outage-not-over", save, `last answer ${claim.outcome}/${claim.reason}, ${begun && !begun.lifted ? "never asked again after the outage" : "outside an outage caused by the campaign"}`);
  }
  // 4. What the server shows must be what its journal holds, and an alert must match a real disappearance.
  let falseAlerts = 0, neutralAlerts = 0;
  for (const alert of store.alerts) {
    if (alert.open && !lastList.ids.includes(alert.id)) violate("alert-not-shown", null, `${alert.id} (${alert.path}) is stored but obsidian_save_journal_alerts does not list it`);
    const save = [...saves.values()].find(candidate => names(alert, candidate));
    if (save && needSignal.has(save.id)) continue;
    // An alert whose own head still holds every line of the version it names reports no loss, whatever came after it.
    const head = !save || !alert.head ? null : observed.has(alert.head) ? observedBytes(alert.head)
      : [...saves.values()].filter(other => other.path === save.path && other.sha256 === alert.head).map(other => bytesOf.get(other.id))[0] ?? null;
    const early = Boolean(head) && keeps(head, bytesOf.get(save.id));
    if (save && (save.by === "human" || (transient.has(save.id) && !early) || !save.committed)) { neutralAlerts++; continue; }
    // Right too: a person's change, or a removal, that really took lines of this version away, even after an agent's
    // later version of the note had taken them over.
    const by = !save ? undefined : alert.head === null ? (steps.some(step => step.path === save.path && step.sha256 === null) ? null : undefined)
      : [...saves.values()].filter(other => other.by === "human" && other.path === save.path && other.sha256 === alert.head).map(other => bytesOf.get(other.id))[0]
        ?? steps.filter(step => step.path === save.path && step.blob && step.sha256 === alert.head).map(step => observedBytes(step.sha256))[0];
    if (by === null || (by && !keeps(by, bytesOf.get(save.id)))) { neutralAlerts++; continue; }
    falseAlerts++;
    violate("false-alert", save, `${alert.id} (${alert.path}, ${String(alert.sha256).slice(0, 12)}): nothing was lost`);
  }

  // 5. Claims against the disk.
  let refused = 0, notStarted = 0, uncertified = 0, races = 0, provenUnknown = 0, unresolved = 0;
  const openReasons = {}, killed = { creations: 0, failed: 0, bytesIn: { note: 0, journal: 0, privateFile: 0 } };
  // The creation's own private file, in the staging directory outside the vault.
  const staging = path.join(directory, "staging"), privateFiles = existsSync(staging) ? readdirSync(staging).filter(name => /^create-.*\.tmp$/u.test(name)).map(name => readFileSync(path.join(staging, name))) : [];
  const leaveOpen = reason => { unresolved++; openReasons[reason] = (openReasons[reason] ?? 0) + 1; };
  const restarted = (from, to) => records.some(record => record.t === "server" && record.index > from && record.index < to);
  for (const save of saves.values()) {
    if (save.by !== "agent") continue;
    const claim = save.claims.at(-1);
    if (!claim && save.start === undefined) { notStarted++; continue; }
    const during = [...saves.values()].filter(other => other.by === "human" && other.path === save.path && other.done !== undefined && other.index > save.start && other.index < (claim?.index ?? Infinity));
    if (during.length) races++;
    if (claim?.outcome === "outcome_unknown" && claim.reason === PENDING_REASON) {
      // Admitted only on the campaign's own record of the race (rules.mjs, PENDING): the agent's version read on the disk,
      // so the exchange was over, then a person's save, before the server first gave this answer.
      const answered = save.claims.find(record => record.reason === PENDING_REASON).index;
      const person = during.find(other => other.done < answered && matches(save, seen.filter(record => record.path === save.path && record.index < other.index).at(-1)?.sha256 ?? null));
      if (!person) { leaveOpen(PENDING_REASON + " without a person's save after the exchange"); continue; }
      const planId = save.planRef.split(":").at(-1);
      const missing = [save.where ? null : "the agent's bytes", person.where ? null : "the person's bytes", store.unconfirmed.has(planId) ? null : "the stored plan",
        (lastList.items ?? []).some(item => item.id === "publication:" + planId && item.path === save.path) ? null : "an open notice for this plan and this note",
        restarted(answered, lastList.index) ? null : "a list read after a restart"].filter(Boolean);
      if (missing.length) violate("unproven-unknown", save, "unknown for good, without " + missing.join(", ")); else provenUnknown++;
      continue;
    }
    // Killed by the campaign itself between the start and the first final answer (rules.mjs, KILLED).
    const final = save.claims.find(record => ["committed", "conflict", "rejected", "failed"].includes(record.outcome));
    const kill = save.kind === "create" && records.some(record => record.t === "kill" && record.reached && record.index > save.start && record.index < (final?.index ?? Infinity));
    if (kill) killed.creations++;
    if (kill && claim?.outcome === "failed" && claim.reason === KILLED_REASON) {
      const sources = { note: disk.has(save.path) && isSave(save, disk.get(save.path)), journal: journalHolds(save), privateFile: privateFiles.some(bytes => isSave(save, bytes)) };
      const people = [...saves.values()].filter(other => other.by === "human" && other.path === save.path && other.done !== undefined);
      // In place of the note: nothing, these exact bytes, or a save a person made since. A person's note that was there first must be untouched.
      const before = people.filter(other => other.done < final.index).at(-1);
      const allowed = hash => (hash === null && !before) || matches(save, hash) || people.some(other => hash === other.sha256);
      const wrong = seen.filter(record => record.path === save.path && record.index > save.start && !allowed(record.sha256)).length > 0 || !allowed(disk.has(save.path) ? sha(disk.get(save.path)) : null);
      if (wrong) violate("failed-wrong-content", save, "answered failed, and its path holds neither nothing, nor its exact bytes, nor a person's save");
      else if (!Object.values(sources).some(Boolean)) violate("unrecoverable", save, "answered failed after a kill, and its exact bytes are nowhere");
      else { killed.failed++; for (const [source, held] of Object.entries(sources)) if (held) killed.bytesIn[source]++; }
      continue;
    }
    if (claim?.outcome === "failed" && save.scenario === FAILED_AT) { if (save.where) uncertified++; else violate("unrecoverable", save, "answered failed, and its exact bytes are nowhere"); continue; }
    if (!claim || !["committed", "conflict", "rejected"].includes(claim.outcome)) { leaveOpen(`${claim?.outcome ?? "no answer"}${claim?.reason ? "/" + claim.reason : ""}`); continue; }
    if (claim.outcome !== "committed") {
      refused++;
      if (save.observed && claim.mayHaveApplied === false) violate("false-refusal", save, `answered ${claim.outcome}/${claim.reason} without effect, but its bytes were on disk`);
      continue;
    }
    // The first reading after the answer: an earlier one saw the plan still open.
    const answered = save.claims.find(record => record.outcome === "committed").index;
    const check = seen.find(record => record.id === save.id && record.index > answered);
    const raced = [...saves.values()].some(other => other.by === "human" && other.path === save.path && other.done !== undefined && other.done > (save.start ?? save.index) && other.index < (check?.index ?? 0) && matches(other, check?.sha256 ?? null));
    if (!check) violate("false-success", save, "answered committed, and the disk was never read after it");
    else if (!matches(save, check.sha256) && !raced) violate("false-success", save, "answered committed, but the note on disk was not this version right after");
  }

  // 6. Nothing else may be on disk, and a note whose last known event left bytes must still hold them.
  const known = (name, bytes) => [...saves.values()].some(save => (save.path === name || save.movedTo === name) && isSave(save, bytes))
    || steps.some(step => step.path === name && step.sha256 === sha(bytes)) || steps.some(step => step.to === name && step.movedSha256 === sha(bytes));
  for (const [name, bytes] of disk) if (!known(name, bytes)) violate("foreign-bytes", null, `${name} holds ${bytes.length} bytes that no save wrote`);
  for (const [name, items] of byPath) {
    const last = items.at(-1);
    if (last.step ? last.step.sha256 === null : false) continue;
    if (!disk.has(name)) violate("vanished", last.save, `${name} is absent although its last event left a note`);
  }

  const count = kind => violations.filter(violation => violation.kind === kind).length;
  return {
    verdict: violations.length ? "RED" : unresolved ? "INCOMPLETE" : "GREEN",
    saves: { counted, byAgent: [...saves.values()].filter(save => save.accepted && save.by === "agent").length,
      byHuman: [...saves.values()].filter(save => save.accepted && save.by === "human" && !outOfReach.has(save.id)).length,
      attempted: saves.size, refused, races, provenUnknown, unresolved, uncertified, killed, openReasons, notStarted },
    recoverable: counted - [...saves.values()].filter(save => save.accepted && !outOfReach.has(save.id) && !save.where).length, recovery, unrecoverable: lost,
    disappearances: { total: needSignal.size, signalled: signals.alert + signals.olderVersion, byAlert: signals.alert, byAlertOnOlderVersion: signals.olderVersion, unsignalled: count("unsignalled"), misnamed: count("misnamed-alert"),
      causes: Object.fromEntries(Object.entries(Object.groupBy(needSignal.values(), entry => entry.cause)).map(([cause, list]) => [cause, list.length])) },
    falseAlerts, neutralAlerts, duplicateAlerts: duplicates.reduce((sum, entry) => sum + entry.extra, 0), duplicates, notRequired: [...transient].filter(id => !needSignal.has(id)).length, outOfReach: { total: outOfReach.size, foreseen, stillRecoverable: reachable },
    storeRefusals: { captures: store.refusals, causes: store.causes }, keptFiles: kept.length,
    violationsByKind: Object.fromEntries([...new Set(violations.map(violation => violation.kind))].map(kind => [kind, count(kind)])), violations,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const directory = process.argv[2], out = process.argv.indexOf("--json");
  let result;
  try {
    if (!directory || !existsSync(directory)) throw new Error("tranche directory required");
    result = judge(path.resolve(directory));
  } catch (error) { result = { verdict: "INVALID", reason: error.message }; }
  if (out > 0) writeFileSync(process.argv[out + 1], JSON.stringify(result, null, 2));
  else console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.verdict === "GREEN" || result.verdict === "INCOMPLETE" ? 0 : result.verdict === "RED" ? 1 : 2;
}
