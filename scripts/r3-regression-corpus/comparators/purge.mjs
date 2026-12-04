// Comparator "purge": drives the save journal's version store (plugins/optimike-save-journal/store.cjs + reader.cjs)
// on ageing, retention, faulty detectors, unconfirmed deletions and storage saturation (Node only, no Obsidian).
// Also recognizes the headless journal sweep (src/services/operations/headlessJournalSweep.ts, PR #255), which is
// reported "non couvert" for store-level purge witnesses since it has no version store of its own.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { T0 } from "./journal.mjs";

const sha = text => createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");

export async function loadPurge(checkout) {
  const dir = path.join(checkout, "plugins", "optimike-save-journal");
  const storePath = path.join(dir, "store.cjs");
  const readerPath = path.join(dir, "reader.cjs");
  if (existsSync(storePath) && existsSync(readerPath)) {
    return { kind: "save-journal", dir, storePath, readerPath };
  }
  const sweepEntry = path.join(checkout, "src", "services", "operations", "headlessJournalSweep.ts");
  if (existsSync(sweepEntry)) return { kind: "headless-sweep", entry: sweepEntry };
  return null;
}

export function purgeApplies(witness) {
  return Array.isArray(witness.events) && witness.events.some(e => "write" in e);
}

function loadStore(mod, faultyJudge) {
  const req = createRequire(mod.storePath);
  if (!faultyJudge) return req("./store.cjs");
  const storeFile = req.resolve("./store.cjs");
  const dispFile = req.resolve("./disappearance.cjs");
  const realDisp = req("./disappearance.cjs");
  const prevDisp = req.cache[dispFile];
  const prevStore = req.cache[storeFile];
  const faultySteps = faultyJudge === "throw"
    ? function* () { throw new Error("faulty judge crash (corpus test)"); }
    : function* () { return; };
  try {
    req.cache[dispFile] = {
      id: dispFile, filename: dispFile, loaded: true,
      exports: { ...realDisp, disappearanceSteps: faultySteps },
    };
    delete req.cache[storeFile];
    return req("./store.cjs");
  } finally {
    if (prevDisp) req.cache[dispFile] = prevDisp; else delete req.cache[dispFile];
    if (prevStore) req.cache[storeFile] = prevStore; else delete req.cache[storeFile];
  }
}

function originFor(event, device) {
  if (event.by === device) return { origin: "editor-save" };
  if (event.by.startsWith("obsidian:")) return { origin: "local", intentionalLocal: true };
  if (event.by.startsWith("extension:")) return { origin: "local" };
  return { origin: "external" };
}

function versionText(witness, id) {
  if (!(id in witness.versions)) throw new Error(`unknown version ${id}`);
  const base = witness.versions[id];
  const target = witness.purge?.padToBytes?.[id];
  if (!target) return base;
  const current = Buffer.byteLength(base, "utf8");
  if (current >= target) return base;
  const fill = target - current;
  return base + (fill >= 2 ? "p".repeat(fill - 1) + "\n" : "p".repeat(fill));
}

export async function runPurge(mod, witness, workRoot) {
  if (mod.kind !== "save-journal") {
    return {
      result: { unsupported: "le magasin de versions du journal est absent de cette tête (seul headlessJournalSweep.ts est présent)" },
      finish: () => {},
    };
  }
  const device = witness.journalDevice ?? "A";
  const req = createRequire(mod.readerPath);
  const storeMod = loadStore(mod, witness.purge?.faultyJudge ?? null);
  const readerMod = req("./reader.cjs");
  const root = mkdtempSync(path.join(workRoot, "purge-"));
  const vault = path.join(root, "vault");
  const local = path.join(root, "local");
  mkdirSync(vault);
  let clock = T0;
  let elapsed = 0;
  const settings = {
    retentionDays: witness.purge?.retentionDays ?? 30,
    maxBytes: witness.purge?.maxBytes ?? 64 * 1024 * 1024,
    ...(witness.managedKeys ? { managedDateFields: witness.managedKeys } : {}),
  };
  const open = () => storeMod.openJournal({ root: local, vault, syncRoots: [], settings, now: () => clock, monotonicNow: () => elapsed });
  let journal = open();
  const disk = new Map();
  const humanDiskExpected = new Map();
  const saves = new Map();
  const capacityRefusals = [];
  const log = [];
  const text = id => versionText(witness, id);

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
  function move(deletion, candidate) {
    if (!candidate) return;
    const bytes = readDisk(candidate.destination);
    if (!bytes || createHash("sha256").update(bytes).digest("hex") !== (candidate.sha256 ?? deletion.sha256)) return;
    journal.append({ origin: "external", event: "rename", path: candidate.destination, fromPath: deletion.path, bytes,
      observedMs: clock, matchedRelocation: true, matchedDeletion: deletion, lateArrival: candidate.lateArrival });
  }
  function settle(entry) {
    const late = entry && journal.lateRelocation?.(entry);
    if (late) move(late.deletion, late);
    for (const deletion of journal.pendingDeletions?.(clock) ?? []) {
      move(deletion, journal.pendingRelocation(deletion));
      journal.releaseDeletion(deletion.seq);
    }
  }
  let checksPaused = false;
  const check = () => { if (!checksPaused) journal.checkDisappearances(); };

  try {
    for (const event of witness.events) {
      const advance = T0 + event.at - clock;
      if (advance > 0) { clock += advance; elapsed += advance; settle(null); check(); }
      if (event.device !== undefined && event.device !== device) continue;
      if (event.skipCheck) checksPaused = true;
      if (event.resumeCheck) checksPaused = false;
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
        if (event.by === device && value !== null) humanDiskExpected.set(name, value);
        else humanDiskExpected.delete(name);
        input.bytes = value === null ? null : Buffer.from(value, "utf8");
        let entry = null;
        try {
          const candidate = input.event === "delete" ? journal.liveRelocation?.(input) : null;
          const bytes = candidate && readDisk(candidate.destination);
          if (bytes && createHash("sha256").update(bytes).digest("hex") === candidate.sha256) {
            entry = journal.append({ ...input, path: candidate.destination, fromPath: name, event: "rename", matchedRelocation: true, bytes });
          } else entry = journal.append({ ...input, waitForRelocation: true });
        } catch (err) {
          if (err?.code === "JOURNAL_CAPACITY" && event.expectCapacityRefusal) {
            capacityRefusals.push({ path: name, event: input.event, message: err.message });
            log.push(`${event.at} capacity-refused ${name}`);
            continue;
          }
          throw err;
        }
        if (entry && event.write !== null) {
          if (!saves.has(event.write)) saves.set(event.write, []);
          saves.get(event.write).push(entry.seq);
        }
        log.push(`${event.at} ${input.origin} ${input.event} ${name} -> seq ${entry?.seq}`);
        settle(entry);
        check();
      } else if (event.purge) {
        journal.prune(event.unverified ?? []);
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
      } else if (event.unreadable) {
        journal.rememberUnreadable?.(event.unreadable);
        log.push(`${event.at} unreadable ${event.unreadable}`);
      }
    }
    if (!checksPaused) {
      clock += 3 * 60_000; elapsed += 3 * 60_000;
      settle(null);
      check();
    }
    const open_ = journal.openDisappearances();
    const closed = journal.closedDisappearances();
    const reader = readerMod.openReader(journal.directory);
    const keptSeqs = new Set([...reader.entries()].map(e => e.seq));
    const restore = id => {
      const bytes = reader.restore(sha(text(id)));
      return bytes ? Buffer.from(bytes).equals(Buffer.from(text(id), "utf8")) : false;
    };
    const entryKept = id => (saves.get(id) ?? []).some(seq => keptSeqs.has(seq));
    const humanDiskOk = [...humanDiskExpected.entries()].every(([name, expected]) => {
      const actual = readDisk(name);
      return actual !== null && actual.equals(Buffer.from(expected, "utf8"));
    });
    const result = {
      open: open_.map(a => ({ seq: a.seq, triggerSeq: a.triggerSeq, kind: a.kind ?? "disappearance", reason: a.reasonCode, missing: a.details?.missing })),
      closed: closed.map(a => ({ seq: a.seq, triggerSeq: a.triggerSeq, resolution: a.resolution })),
      saves: Object.fromEntries(saves),
      capacityRefusals,
      restore,
      entryKept,
      humanDiskOk,
      log,
    };
    const finish = () => { reader.close(); journal.close(); rmSync(root, { recursive: true, force: true }); };
    return { result, finish };
  } catch (err) {
    try { journal.close(); } catch {}
    try { rmSync(root, { recursive: true, force: true }); } catch {}
    throw err;
  }
}

export function judgePurge(witness, result) {
  if (result?.unsupported) return { status: "non couvert", problems: [], notes: [result.unsupported], untested: [] };
  const e = witness.expect;
  if (!("alert" in e) && !e.recoverable && !e.purgeable && !("closed" in e) && !("humanSaveIntact" in e)) {
    return { status: "non couvert", problems: [], notes: ["rien dans expect que ce comparateur sache juger"], untested: [] };
  }
  const problems = [];
  const notes = [];
  const alerts = result.open;
  const lostSeqs = (e.lost ?? []).flatMap(id => result.saves[id] ?? []);
  if (e.alert === true) {
    if (!alerts.length && !(e.closed === true && result.closed.length)) problems.push("aucune alerte (perte ou refus muet)");
    else if (lostSeqs.length && !alerts.concat(result.closed).some(a => lostSeqs.includes(a.seq))) {
      problems.push(`alerte(s) ${JSON.stringify(alerts.map(a => a.seq))} sans la sauvegarde attendue ${JSON.stringify(lostSeqs)}`);
    }
    const raised = alerts.concat(result.closed);
    for (const line of e.lines ?? []) {
      const cited = raised.some(a => (a.missing ?? []).some(m => m.startsWith(line.slice(0, 150))));
      if (!cited && raised.length && !alerts.some(a => a.kind === "verification-impossible")) problems.push(`ligne perdue non citée : ${JSON.stringify(line)}`);
    }
  } else if (e.alert === false) {
    if (alerts.length) problems.push(`fausse alerte : ${JSON.stringify(alerts.map(a => ({ seq: a.seq, reason: a.reason })))}`);
  }
  if (e.closed === false && result.closed.length) problems.push("alerte fermée seule");
  if (e.closed === true && !result.closed.length) notes.push("alerte non fermée (permis)");
  for (const id of e.recoverable ?? []) {
    if (!result.restore(id)) problems.push(`version ${id} non récupérable octet pour octet`);
  }
  for (const id of e.purgeable ?? []) {
    if (result.entryKept(id)) problems.push(`version ${id} non purgée alors que son remplacement vérifié a dépassé 30 jours`);
  }
  if (e.alertsTotal !== undefined) {
    const distinct = new Set(alerts.concat(result.closed).map(a => `${a.seq}:${a.triggerSeq}`)).size;
    if (distinct !== e.alertsTotal) problems.push(`${distinct} alerte(s) distincte(s) au lieu de ${e.alertsTotal}`);
  }
  if (e.humanSaveIntact === true && !result.humanDiskOk) {
    problems.push("la sauvegarde humaine sur le disque a été perturbée");
  }
  return { status: problems.length ? "échec" : "réussite", problems, notes, untested: [] };
}
