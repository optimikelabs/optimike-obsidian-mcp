// Comparator "journal": the Desktop save journal (plugins/optimike-save-journal) of one device.
// Drives its store (store.cjs) with the witness events seen on that device's disk, mirrors the worker's
// relocation calls (worker.cjs: liveRelocation at an external deletion, lateRelocation / pendingRelocation
// afterwards, bytes read back from a synthetic vault), then reads its alerts and its retained bytes.
// Nothing here decides a verdict: the witness's `expect` does.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const sha = text => createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
export const T0 = Date.UTC(2026, 11, 1);

export function loadJournal(checkout) {
  const dir = path.join(checkout, "plugins", "optimike-save-journal");
  if (!existsSync(path.join(dir, "store.cjs"))) return null;
  const require = createRequire(path.join(dir, "store.cjs"));
  return { store: require("./store.cjs"), reader: require("./reader.cjs"), dir };
}

/** Which witnesses this comparator can judge: a human save on the journal's device. */
export function journalApplies(witness) {
  const device = witness.journalDevice ?? "A";
  return witness.events.some(e => e.device === device && e.by === device && "write" in e);
}

function originFor(event, device) {
  if (event.by === device) return { origin: "editor-save" };
  if (event.by.startsWith("obsidian:")) return { origin: "local", intentionalLocal: true };
  if (event.by.startsWith("extension:")) return { origin: "local" };
  return { origin: "external" };
}

export function runJournal(mod, witness, workRoot) {
  const device = witness.journalDevice ?? "A";
  const root = mkdtempSync(path.join(workRoot, "journal-"));
  const vault = path.join(root, "vault");
  const local = path.join(root, "local");
  mkdirSync(vault);
  let clock = T0;
  let elapsed = 0;
  const settings = { retentionDays: 30, maxBytes: 64 * 1024 * 1024, ...(witness.managedKeys ? { managedDateFields: witness.managedKeys } : {}) };
  const open = () => mod.store.openJournal({ root: local, vault, syncRoots: [], settings, now: () => clock, monotonicNow: () => elapsed });
  let journal = open();
  const disk = new Map(); // path -> text currently on this device's disk
  const saves = new Map(); // version id -> journal seqs of the human saves of it
  const log = [];
  const text = id => {
    if (!(id in witness.versions)) throw new Error(`unknown version ${id}`);
    return witness.versions[id];
  };
  function putDisk(name, value) {
    const file = path.join(vault, name);
    mkdirSync(path.dirname(file), { recursive: true });
    if (value === null) rmSync(file, { force: true });
    else writeFileSync(file, value, "utf8");
    if (value === null) disk.delete(name); else disk.set(name, value);
  }
  function readDisk(name) {
    const file = path.join(vault, name);
    return existsSync(file) ? readFileSync(file) : null;
  }
  function settle(entry) {
    // worker.cjs settleMove: the candidate's bytes are read back from disk and must match.
    const late = entry && journal.lateRelocation?.(entry);
    if (late) move(late.deletion, late);
    // worker.cjs settleDeletions: a held deletion is settled once ready (Sync quiet, two minutes at most), then released.
    for (const deletion of journal.pendingDeletions?.(clock) ?? []) {
      move(deletion, journal.pendingRelocation(deletion));
      journal.releaseDeletion(deletion.seq);
    }
  }
  function move(deletion, candidate) {
    if (!candidate) return;
    const bytes = readDisk(candidate.destination);
    if (!bytes || createHash("sha256").update(bytes).digest("hex") !== (candidate.sha256 ?? deletion.sha256)) return;
    journal.append({ origin: "external", event: "rename", path: candidate.destination, fromPath: deletion.path, bytes,
      observedMs: clock, matchedRelocation: true, matchedDeletion: deletion, lateArrival: candidate.lateArrival });
  }
  const findings = [];
  const check = () => { for (const f of journal.checkDisappearances()) findings.push(f); };
  for (const event of witness.events) {
    const advance = T0 + event.at - clock;
    if (advance > 0) { clock += advance; elapsed += advance; settle(null); check(); }
    if (event.device !== undefined && event.device !== device) continue;
    if ("write" in event) {
      const name = event.path ?? witness.note ?? "Note.md";
      const value = event.write === null ? null : text(event.write);
      const previous = disk.get(name) ?? null;
      const input = { path: name, observedMs: clock, ...originFor(event, device) };
      if (event.from) {
        input.event = "rename"; input.fromPath = event.from;
        putDisk(event.from, null);
      } else if (value === null) input.event = "delete";
      else input.event = previous === null ? "create" : "modify";
      if (input.origin === "editor-save" && input.event === "modify") {
        if (event.programmatic) input.unattestedEditor = true;
        else input.editorBaseSha256 = sha(event.editorBase ? text(event.editorBase) : previous);
      }
      putDisk(name, value);
      input.bytes = value === null ? null : Buffer.from(value, "utf8");
      let entry;
      const candidate = input.event === "delete" ? journal.liveRelocation?.(input) : null;
      const bytes = candidate && readDisk(candidate.destination);
      if (bytes && createHash("sha256").update(bytes).digest("hex") === candidate.sha256) {
        entry = journal.append({ ...input, path: candidate.destination, fromPath: name, event: "rename", matchedRelocation: true, bytes });
      } else entry = journal.append({ ...input, waitForRelocation: true });
      if (input.origin === "editor-save" && value !== null) {
        if (!saves.has(event.write)) saves.set(event.write, []);
        saves.get(event.write).push(entry.seq);
      }
      log.push(`${event.at} ${input.origin}${input.intentionalLocal ? "(intentional)" : ""} ${input.event} ${name} -> seq ${entry?.seq}`);
      settle(entry);
      check();
    } else if (event.purge) {
      journal.prune();
      log.push(`${event.at} prune`);
    } else if (event.restart) {
      journal.close();
      if (event.closedMs) clock += event.closedMs;
      elapsed = 0;
      journal = open();
      log.push(`${event.at} restart`);
    } else if (event.resolve) {
      for (const f of journal.openDisappearances()) journal.resolveDisappearance(f.seq, f.triggerSeq, event.resolve);
      log.push(`${event.at} resolve ${event.resolve}`);
    }
  }
  // Let the worker's two-minute relocation limit pass, then a last check.
  clock += 3 * 60_000; elapsed += 3 * 60_000;
  settle(null);
  check();
  const open_ = journal.openDisappearances();
  const closed = journal.closedDisappearances();
  const reader = mod.reader.openReader(journal.directory);
  const restore = id => {
    const bytes = reader.restore(sha(text(id)));
    return bytes ? Buffer.from(bytes).equals(Buffer.from(text(id), "utf8")) : false;
  };
  const mapAlert = a => ({
    seq: a.seq,
    triggerSeq: a.triggerSeq,
    kind: a.kind ?? "disappearance",
    reason: a.reasonCode,
    missing: a.details?.missing,
    revived: a.details?.revived,
    orderAmbiguous: a.details?.orderAmbiguous ?? null,
    reordered: a.details?.reordered ?? null,
    recoveredAt: a.recoveredAt ?? null,
    ...(a.resolution !== undefined ? { resolution: a.resolution } : {}),
  });
  const result = {
    open: open_.map(mapAlert),
    closed: closed.map(mapAlert),
    saves: Object.fromEntries(saves),
    restore,
    log,
  };
  const finish = () => { reader.close(); journal.close(); rmSync(root, { recursive: true, force: true }); };
  return { result, finish };
}

const hasEntries = v => (Array.isArray(v) ? v.length > 0 : Boolean(v));

/** Judge one witness from the journal's view. Returns { status, details }. */
export function judgeJournal(witness, result) {
  const e = witness.expect;
  if (!("alert" in e) && !e.recoverable && !("closed" in e) && !e.order && !("recovered" in e) && !e.alertKind && !e.alertReason) {
    return { status: "non couvert", problems: [], notes: ["rien dans expect que ce comparateur sache juger"], untested: [] };
  }
  const problems = [];
  const notes = [];
  const alerts = result.open;
  const raised = alerts.concat(result.closed);
  const lostSeqs = (e.lost ?? []).flatMap(id => result.saves[id] ?? []);
  if (e.alert === true) {
    if (!alerts.length && !(e.closed === true && result.closed.length)) problems.push("aucune alerte (perte muette)");
    else if (lostSeqs.length && !raised.some(a => lostSeqs.includes(a.seq))) {
      problems.push(`alerte(s) ${JSON.stringify(alerts.map(a => a.seq))} sans la sauvegarde perdue ${JSON.stringify(lostSeqs)}`);
    }
    // A line the witness names must be cited by an alert, as in the reconciler: an alert about something else (another
    // line, an ambiguous order) does not prove that this loss is reported. Only "verification impossible" is exempt.
    for (const line of e.lines ?? []) {
      const cited = raised.some(a => (a.missing ?? []).some(m => m.startsWith(line.slice(0, 150))));
      if (!cited && raised.length && !alerts.some(a => a.kind === "verification-impossible")) problems.push(`ligne perdue non citée : ${JSON.stringify(line)}`);
    }
    if (alerts.some(a => a.kind === "verification-impossible")) notes.push("signalée comme vérification impossible");
  } else if (e.alert === false) {
    if (alerts.length) problems.push(`fausse alerte : ${JSON.stringify(alerts.map(a => ({ seq: a.seq, missing: a.missing, reason: a.reason })))}`);
  }
  if (e.order === "ambiguite") {
    if (!raised.some(a => hasEntries(a.orderAmbiguous))) {
      if (raised.some(a => hasEntries(a.reordered))) problems.push("ordre signalé comme perte (reordered) au lieu d'ambiguïté (orderAmbiguous)");
      else if (raised.length || e.alert !== true) problems.push("ambiguïté d'ordre attendue (details.orderAmbiguous) non signalée");
    }
  } else if (e.order === "perte") {
    if (!raised.some(a => hasEntries(a.reordered))) {
      if (raised.some(a => hasEntries(a.orderAmbiguous))) problems.push("ordre signalé comme ambiguïté (orderAmbiguous) au lieu de perte (reordered)");
      else if (raised.length || e.alert !== true) problems.push("perte d'ordre attendue (details.reordered) non signalée");
    }
  }
  if (e.alertKind && !raised.some(a => a.kind === e.alertKind)) {
    problems.push(`aucune alerte de type ${JSON.stringify(e.alertKind)} (observé : ${JSON.stringify(raised.map(a => a.kind))})`);
  }
  if (e.alertReason && !raised.some(a => a.reason === e.alertReason)) {
    problems.push(`aucune alerte avec la cause ${JSON.stringify(e.alertReason)} (observé : ${JSON.stringify(raised.map(a => a.reason))})`);
  }
  if (e.recovered === true && !raised.some(a => Boolean(a.recoveredAt))) {
    problems.push("état « récupérée » attendu (recoveredAt absent)");
  } else if (e.recovered === false && raised.some(a => Boolean(a.recoveredAt))) {
    problems.push("alerte marquée « récupérée » (recoveredAt) alors qu'elle ne devait pas l'être");
  }
  if (e.closed === false && result.closed.length) problems.push("alerte fermée seule alors que l'identité n'est pas établie");
  if (e.closed === true && !result.closed.length) notes.push("alerte non fermée (la décision autorise la fermeture sans l'exiger)");
  for (const id of e.recoverable ?? []) if (!result.restore(id)) problems.push(`version ${id} non récupérable octet pour octet`);
  // Distinct alerts over the whole run, open or closed (one per lost save and trigger): a second loss after a handled
  // first one must raise its own alert.
  if (e.alertsTotal !== undefined) {
    const distinct = new Set(raised.map(a => `${a.seq}:${a.triggerSeq}`)).size;
    if (distinct !== e.alertsTotal) problems.push(`${distinct} alerte(s) distincte(s) au lieu de ${e.alertsTotal}`);
  }
  const untested = [];
  if (e.timing) untested.push("délai d'alerte");
  if (e.grouping) untested.push("regroupement");
  return { status: problems.length ? "échec" : "réussite", problems, notes, untested };
}
