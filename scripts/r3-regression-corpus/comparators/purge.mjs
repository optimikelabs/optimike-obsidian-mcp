// Comparator "purge": drives the save journal's version store (plugins/optimike-save-journal/store.cjs + reader.cjs)
// on ageing, retention, faulty detectors, unconfirmed deletions and storage saturation (Node only, no Obsidian).
// Also recognizes the headless journal sweep (src/services/operations/headlessJournalSweep.ts, PR #255), which is
// reported "non couvert" for store-level purge witnesses since it has no version store of its own.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { T0 } from "./journal.mjs";
import { judgePurgeV33, releaseWaitV33 } from "./purge-v33.mjs";

// Contract (b) is reported, never judged: a future release is not qualified.
export const RELEASE_NOT_QUALIFIED = "non qualifiée";

const sha = text => createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");

export async function loadPurge(checkout) {
  const dir = path.join(checkout, "plugins", "optimike-save-journal");
  const storePath = path.join(dir, "store.cjs");
  const readerPath = path.join(dir, "reader.cjs");
  if (existsSync(storePath) && existsSync(readerPath)) {
    // The store's own monotonic oracle (a separate read-only SQLite reading after every call), when the head has one.
    const oraclePath = path.join(dir, "test", "monotonic-oracle.cjs");
    return { kind: "save-journal", dir, storePath, readerPath, oraclePath: existsSync(oraclePath) ? oraclePath : null };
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
  if (!faultyJudge) return { storeMod: req("./store.cjs"), getFaultyCalls: () => 0 };
  const storeFile = req.resolve("./store.cjs");
  const dispFile = req.resolve("./disappearance.cjs");
  const realDisp = req("./disappearance.cjs");
  const prevDisp = req.cache[dispFile];
  const prevStore = req.cache[storeFile];
  let calls = 0;
  const faultySteps = faultyJudge === "throw"
    ? function* () { calls++; throw new Error("faulty judge crash (corpus test)"); }
    : faultyJudge === "blind"
      ? function* () { calls++; return { complete: true }; }
      : function* () { calls++; return; };
  try {
    req.cache[dispFile] = {
      id: dispFile, filename: dispFile, loaded: true,
      exports: { ...realDisp, disappearanceSteps: faultySteps },
    };
    delete req.cache[storeFile];
    return { storeMod: req("./store.cjs"), getFaultyCalls: () => calls };
  } finally {
    if (prevDisp) req.cache[dispFile] = prevDisp; else delete req.cache[dispFile];
    if (prevStore) req.cache[storeFile] = prevStore; else delete req.cache[storeFile];
  }
}

// Loaded once per process, before the store: it watches every later load of the checkout's store.cjs.
let oracle;
function loadOracle(mod) {
  if (!mod.oraclePath) return null;
  if (oracle === undefined) {
    process.env.SAVE_JOURNAL_ORACLE_STORE = mod.storePath;
    oracle = createRequire(mod.oraclePath)(mod.oraclePath);
  }
  return oracle;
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

// Two contracts, checked apart.
// (a) Conservation, today, with no purge: every save the store accepted keeps its own entry and its exact bytes, a
//     refusal is honest (nothing recorded, and signalled by a journal-capacity alert), alerts are the expected ones
//     (open and closed), and all of it still holds after each success, each refusal and each restart. A witness
//     that also describes a future release is held to this contract like any other.
// (b) Future release (expect.purgeable, and the recovery of a capture refused while it waits for room): not
//     qualified. It is reported apart as "non qualifiée", with what the retired v3.3 judge would have said as a
//     historical witness; it is never counted as passed and never changes the verdict of (a).
//
// The pilot writes each intention down before the call (logical identity, vault, path, contractual origin, bytes,
// digest), then the raw outcome. The verifier reads the store through its reader (read-only) and binds every accepted
// event to its intention: own entry, same digest, same path, bytes restored exactly. Two distinct saves of the same
// bytes stay two events; a replay of the same identity and intention stays one.
export async function runPurge(mod, witness, workRoot) {
  if (mod.kind !== "save-journal") {
    return {
      result: { unsupported: "le magasin de versions du journal est absent de cette tête (seul headlessJournalSweep.ts est présent)" },
      finish: () => {},
    };
  }
  const device = witness.journalDevice ?? "A";
  const req = createRequire(mod.readerPath);
  const watching = loadOracle(mod);
  const lossesBefore = watching ? watching.oracleState().violations.length : 0;
  const { storeMod, getFaultyCalls } = loadStore(mod, witness.purge?.faultyJudge ?? null);
  const readerMod = req("./reader.cjs");
  const root = mkdtempSync(path.join(workRoot, "purge-"));
  const vault = path.join(root, "vault");
  const local = path.join(root, "local");
  mkdirSync(vault);
  let clock = T0;
  let clockOffset = 0;
  let elapsed = 0;
  const wallNow = () => clock + clockOffset;
  const settings = {
    retentionDays: witness.purge?.retentionDays ?? 30,
    maxBytes: witness.purge?.maxBytes ?? 64 * 1024 * 1024,
    ...(witness.managedKeys ? { managedDateFields: witness.managedKeys } : {}),
  };
  const open = () => storeMod.openJournal({ root: local, vault, syncRoots: [], settings, now: wallNow, monotonicNow: () => elapsed });
  let journal = open();
  const disk = new Map();
  const saves = new Map();
  const capacityRefusals = [];
  // Refusals at the event a pendingRelease witness marks awaitsRelease (the capture that needs a release). The run
  // goes on: the refusal is judged by contract (a) (signalled, nothing lost) and the capture's recovery is left to (b).
  const releaseRefusals = [];
  const log = [];
  const text = id => versionText(witness, id);

  // Registre des intentions, written before each call; raw outcome after it.
  const intentions = [];
  const intentBytes = new Map();
  const eventProblems = [];
  const flagged = new Set();
  const coverage = [];
  const short = h => String(h ?? "∅").slice(0, 12);
  const describe = it => `${it.write ?? it.event} ${it.path}${it.at !== undefined ? ` à ${it.at}` : ""}`;
  function flag(key, message) {
    if (flagged.has(key)) return;
    flagged.add(key);
    eventProblems.push(message);
  }
  function call(input, meta) {
    const bytes = input.bytes ?? null;
    const it = {
      n: intentions.length + 1,
      logicalId: meta.logicalId,
      captureId: meta.logicalId,
      replayOf: meta.replayOf ?? null,
      at: meta.at,
      vault,
      path: input.path,
      fromPath: input.fromPath ?? null,
      origin: input.origin,
      by: meta.by ?? null,
      event: input.event,
      write: meta.write ?? null,
      size: bytes ? bytes.length : null,
      sha256: bytes ? createHash("sha256").update(bytes).digest("hex") : null,
      raw: null,
    };
    intentions.push(it);
    if (bytes) intentBytes.set(it.n, Buffer.from(bytes));
    try {
      const entry = journal.append({ ...input, captureId: it.captureId });
      it.raw = { ok: true, seq: entry?.seq ?? null, sha256: entry?.sha256 ?? null, path: entry?.path ?? null };
      // A capture with bytes, or the deletion of a note the pilot had on disk, is due a receipt, and a receipt its seq.
      if (!entry && (bytes || meta.existed)) flag(`${it.n}:null`, `capture n°${it.n} (${describe(it)}) ni enregistrée ni refusée : le magasin n'a rendu aucun reçu`);
      else if (entry && (entry.seq === null || entry.seq === undefined)) flag(`${it.n}:seq`, `capture n°${it.n} (${describe(it)}) : reçu sans seq, événement accepté invérifiable`);
      return entry;
    } catch (err) {
      it.raw = { ok: false, code: err?.code ?? null, message: String(err?.message ?? err).split("\n")[0] };
      throw err;
    }
  }
  function entrySeqs() {
    const reader = readerMod.openReader(journal.directory);
    try { return typeof reader.entries === "function" ? new Set([...reader.entries()].map(e => e.seq)) : null; } finally { reader.close?.(); }
  }
  // Every accepted event, after each success, refusal and restart, and at the end.
  function verify(label) {
    let reader;
    try { reader = readerMod.openReader(journal.directory); } catch (err) {
      flag(`reader:${label}`, `${label} : lecture du magasin impossible (${String(err?.message ?? err).split("\n")[0]})`);
      return;
    }
    try {
      if (typeof reader.entries !== "function") {
        if (!coverage.length) coverage.push("le lecteur du magasin ne liste pas les entrées : événements acceptés non vérifiables");
        return;
      }
      const rows = new Map([...reader.entries()].map(e => [e.seq, e]));
      const owner = new Map();
      for (const it of intentions) {
        if (!it.raw?.ok || it.raw.seq === null || it.raw.seq === undefined) continue;
        if (it.replayOf) {
          const first = intentions[it.replayOf - 1];
          if (first.raw?.seq !== it.raw.seq) {
            flag(`${it.n}:replay`, `rejeu n°${it.n} de l'intention n°${it.replayOf} : événement seq ${it.raw.seq} au lieu de ${first.raw?.seq} (même identité, même intention : un seul événement)`);
          }
          continue;
        }
        const other = owner.get(it.raw.seq);
        if (other) flag(`${it.n}:distinct`, `intentions distinctes n°${other.n} (${describe(other)}) et n°${it.n} (${describe(it)}) confondues dans l'événement seq ${it.raw.seq}`);
        else owner.set(it.raw.seq, it);
        const row = rows.get(it.raw.seq);
        if (!row) {
          flag(`${it.n}:entry`, `${label} : événement accepté n°${it.n} (${describe(it)}, seq ${it.raw.seq}) absent du magasin`);
          continue;
        }
        if (it.sha256 && row.sha256 !== it.sha256) {
          flag(`${it.n}:sha`, `${label} : événement n°${it.n} (${describe(it)}) lié à d'autres octets (${short(row.sha256)} au lieu de ${short(it.sha256)})`);
        }
        if (row.path !== undefined && row.path !== it.path) {
          flag(`${it.n}:path`, `${label} : événement n°${it.n} (${describe(it)}) enregistré au chemin ${JSON.stringify(row.path)}`);
        }
        // A local write is stored as external with localWrite; a rename onto its own path is a modify.
        const origin = it.origin === "local" ? "external" : it.origin;
        if (row.origin !== undefined && (row.origin !== origin || Boolean(row.localWrite) !== (it.origin === "local"))) {
          flag(`${it.n}:origin`, `${label} : événement n°${it.n} (${describe(it)}, origine ${it.origin}) enregistré avec l'origine ${row.origin}${row.localWrite ? " (localWrite)" : ""}`);
        }
        const kind = it.event === "rename" && it.fromPath === it.path ? "modify" : it.event;
        if (row.event !== undefined && row.event !== kind) {
          flag(`${it.n}:event`, `${label} : événement n°${it.n} (${describe(it)}) enregistré comme ${row.event} au lieu de ${kind}`);
        }
        if (it.sha256) {
          let bytes = null;
          let why = "aucun octet rendu";
          try { bytes = reader.restore(it.sha256); } catch (err) { why = String(err?.message ?? err).split("\n")[0]; }
          if (!bytes || !Buffer.from(bytes).equals(intentBytes.get(it.n))) {
            flag(`${it.n}:bytes`, `${label} : événement n°${it.n} (${describe(it)}) non restaurable octet pour octet (${bytes ? "octets différents" : why})`);
          }
        }
      }
    } finally {
      reader.close?.();
    }
  }
  function refused(label, at, name) {
    verify(`après refus (${at}, ${name})`);
    // Each refusal is signalled when it happens: an alert an earlier episode left closed does not cover a new refusal.
    if (!journal.openDisappearances().some(a => a.reasonCode === "journal-capacity")) {
      flag(`refusal:${at}:${name}`, `refus JOURNAL_CAPACITY (${at}, ${name}) non signalé : aucune alerte journal-capacity ouverte après ce refus (${label})`);
    }
  }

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
  let relocations = 0;
  function move(deletion, candidate) {
    if (!candidate) return;
    const bytes = readDisk(candidate.destination);
    if (!bytes || createHash("sha256").update(bytes).digest("hex") !== (candidate.sha256 ?? deletion.sha256)) return;
    call({ origin: "external", event: "rename", path: candidate.destination, fromPath: deletion.path, bytes,
      observedMs: wallNow(), matchedRelocation: true, matchedDeletion: deletion, lateArrival: candidate.lateArrival },
    { logicalId: `${witness.id}#relocation-${++relocations}`, at: clock - T0, by: "relocation" });
  }
  function settle(entry) {
    const late = entry && journal.lateRelocation?.(entry);
    if (late) move(late.deletion, late);
    for (const deletion of journal.pendingDeletions?.(wallNow()) ?? []) {
      move(deletion, journal.pendingRelocation(deletion));
      journal.releaseDeletion(deletion.seq);
    }
  }
  let checksPaused = false;
  const check = () => { if (!checksPaused) journal.checkDisappearances(); };
  const oracleLosses = [];
  const stopOnLoss = err => {
    if (err?.code !== "SAVE_JOURNAL_ORACLE_LOSS") return false;
    oracleLosses.push(...(err.found ?? []).map(v => `${v.kind} ${v.id} (après ${v.after})`));
    log.push("oracle de monotonie : perte, pilotage arrêté");
    return true;
  };

  try {
    let lastWrite = null;
    for (const [index, event] of witness.events.entries()) {
      try {
        const advance = T0 + event.at - clock;
        if (advance > 0) { clock += advance; elapsed += advance; settle(null); check(); verify(`après contrôle (${event.at})`); }
        if (event.device !== undefined && event.device !== device) continue;
        if (event.clockJump) { clockOffset += event.clockJump; log.push(`${event.at} clock-jump ${event.clockJump}`); }
        if (event.skipCheck) checksPaused = true;
        if (event.resumeCheck) checksPaused = false;
        if ("write" in event) {
          const name = event.path ?? witness.note ?? "Note.md";
          const value = event.write === null ? null : text(event.write);
          const previous = disk.get(name) ?? null;
          const input = { path: name, observedMs: wallNow(), ...originFor(event, device) };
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
          const meta = { logicalId: `${witness.id}#${index}`, at: event.at, by: event.by, write: event.write, existed: previous !== null };
          let entry = null;
          let sent = null;
          try {
            const candidate = input.event === "delete" ? journal.liveRelocation?.(input) : null;
            const bytes = candidate && readDisk(candidate.destination);
            if (bytes && createHash("sha256").update(bytes).digest("hex") === candidate.sha256) {
              sent = { ...input, path: candidate.destination, fromPath: name, event: "rename", matchedRelocation: true, bytes };
            } else sent = { ...input, waitForRelocation: true };
            entry = call(sent, meta);
          } catch (err) {
            if (err?.code === "JOURNAL_CAPACITY" && event.expectCapacityRefusal) {
              capacityRefusals.push({ path: name, event: input.event, message: err.message });
              log.push(`${event.at} capacity-refused ${name}`);
              refused("refus attendu", event.at, name);
              continue;
            }
            if (err?.code === "JOURNAL_CAPACITY" && event.awaitsRelease && witness.pendingRelease) {
              releaseRefusals.push({ at: event.at, path: name, write: event.write, message: String(err.message).split("\n")[0] });
              log.push(`${event.at} capacity-refused-awaiting-release ${name}`);
              refused("refus en attente de place", event.at, name);
              continue;
            }
            throw err;
          }
          lastWrite = { sent, meta, n: intentions.length };
          if (entry && event.write !== null) {
            if (!saves.has(event.write)) saves.set(event.write, []);
            saves.get(event.write).push(entry.seq);
          }
          log.push(`${event.at} ${input.origin} ${input.event} ${name} -> seq ${entry?.seq}`);
          verify(`après succès (${event.at}, ${name})`);
          settle(entry);
          check();
        } else if (event.replay) {
          // The same capture again: same identity, same vault, path, bytes and origin.
          if (!lastWrite) throw new Error("replay without an earlier accepted write");
          const before = entrySeqs();
          const entry = call(lastWrite.sent, { ...lastWrite.meta, at: event.at, replayOf: lastWrite.n });
          const after = entrySeqs();
          if (before && after && after.size !== before.size) {
            flag(`${intentions.length}:replay-count`, `rejeu n°${intentions.length} de l'intention n°${lastWrite.n} : ${after.size - before.size} entrée(s) de plus dans le magasin`);
          }
          log.push(`${event.at} replay of #${lastWrite.n} -> seq ${entry?.seq}`);
          verify(`après rejeu (${event.at})`);
        } else if (event.purge) {
          journal.prune(event.unverified ?? []);
          log.push(`${event.at} prune`);
          verify(`après purge (${event.at})`);
        } else if (event.restart) {
          journal.close();
          if (event.closedMs) clock += event.closedMs;
          elapsed = 0;
          journal = open();
          log.push(`${event.at} restart`);
          verify(`après reprise (${event.at})`);
        } else if (event.resolve) {
          for (const f of journal.openDisappearances()) journal.resolveDisappearance(f.seq, f.triggerSeq, event.resolve);
          log.push(`${event.at} resolve ${event.resolve}`);
          verify(`après résolution (${event.at})`);
        } else if (event.confirmDeletion) {
          for (const d of journal.unconfirmedDeletions?.() ?? []) journal.confirmDeletion(d.seq);
          log.push(`${event.at} confirm-deletion`);
          verify(`après confirmation de suppression (${event.at})`);
        } else if (event.unreadable) {
          journal.rememberUnreadable?.(event.unreadable);
          log.push(`${event.at} unreadable ${event.unreadable}`);
          verify(`après illisible (${event.at})`);
        }
      } catch (err) {
        if (stopOnLoss(err)) break;
        throw err;
      }
    }
    if (!checksPaused && !oracleLosses.length) {
      try {
        clock += 3 * 60_000; elapsed += 3 * 60_000;
        settle(null);
        check();
      } catch (err) {
        if (!stopOnLoss(err)) throw err;
      }
    }
    verify("fin");
    const writes = witness.events.filter(e => "write" in e && (e.device === undefined || e.device === device)).length;
    if (writes && !intentions.length && !oracleLosses.length) coverage.push("aucune intention consignée alors que le témoin écrit : rien n'est vérifié");
    const open_ = journal.openDisappearances();
    const closed = journal.closedDisappearances();
    const reader = readerMod.openReader(journal.directory);
    const keptSeqs = new Set([...(reader.entries?.() ?? [])].map(e => e.seq));
    const restore = id => {
      const bytes = reader.restore(sha(text(id)));
      return bytes ? Buffer.from(bytes).equals(Buffer.from(text(id), "utf8")) : false;
    };
    const entryKept = id => (saves.get(id) ?? []).some(seq => keptSeqs.has(seq));
    const mapAlert = a => ({
      seq: a.seq,
      triggerSeq: a.triggerSeq,
      kind: a.kind ?? "disappearance",
      reason: a.reasonCode,
      missing: a.details?.missing,
      recoveredAt: a.recoveredAt ?? null,
      ...(a.resolution !== undefined ? { resolution: a.resolution } : {}),
    });
    const result = {
      open: open_.map(mapAlert),
      closed: closed.map(mapAlert),
      saves: Object.fromEntries(saves),
      capacityRefusals,
      releaseRefusals,
      faultyJudgeCalls: getFaultyCalls(),
      intentions,
      eventProblems,
      coverage,
      oracle: { present: Boolean(watching), losses: [...oracleLosses,
        ...(watching ? watching.oracleState().violations.slice(lossesBefore).map(v => `${v.kind} ${v.id} (après ${v.after})`) : [])]
        .filter((v, i, all) => all.indexOf(v) === i) },
      restore,
      entryKept,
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

// Contract (a): conservation without purge. Returns its verdict, with contract (b) attached under `release`.
export function judgePurge(witness, result) {
  if (result?.unsupported) return { status: "non couvert", problems: [], notes: [result.unsupported], untested: [] };
  const e = witness.expect;
  const release = releaseReport(witness, result);
  const raised = result.open.concat(result.closed);
  const refusals = (result.capacityRefusals ?? []).length + (result.releaseRefusals ?? []).length;
  // Conservation, whatever the witness expects or awaits (pendingDecision included): every accepted event kept with its
  // bytes, every refusal signalled. The launcher counts these against the verdict for every witness.
  const conservation = [...(result.eventProblems ?? []), ...(result.oracle?.losses ?? []).map(loss => `oracle de monotonie : perte ${loss}`)];
  if (refusals && !raised.some(a => a.reason === "journal-capacity")) {
    conservation.push(`refus de capacité non signalé : ${refusals} refus JOURNAL_CAPACITY, aucune alerte journal-capacity ouverte ou close`);
  }
  if (!("alert" in e) && !e.recoverable && !e.purgeable && !("closed" in e)
    && !("capacityRefusal" in e) && !("recovered" in e) && !e.alertKind && !e.alertReason) {
    return { status: conservation.length ? "échec" : "non couvert", problems: conservation, conservation,
      notes: ["rien dans expect que ce comparateur sache juger"], untested: [], ...(release ? { release } : {}) };
  }
  const problems = [];
  const notes = [];
  const untested = [];
  const alerts = result.open;
  const lostSeqs = (e.lost ?? []).flatMap(id => result.saves[id] ?? []);
  // A capture refused while it waits for room was never accepted: its recovery belongs to the release contract.
  const awaiting = new Set((result.releaseRefusals ?? []).map(r => r.write));
  if (witness.purge?.faultyJudge && !(result.faultyJudgeCalls >= 1)) {
    problems.push(`le juge de substitution (${witness.purge.faultyJudge}) n'a jamais été appelé (0 appel)`);
  }
  if (e.alert === true) {
    if (!alerts.length && !(e.closed === true && result.closed.length)) problems.push("aucune alerte (perte ou refus muet)");
    else if (lostSeqs.length && !raised.some(a => lostSeqs.includes(a.seq))) {
      problems.push(`alerte(s) ${JSON.stringify(alerts.map(a => a.seq))} sans la sauvegarde attendue ${JSON.stringify(lostSeqs)}`);
    }
    for (const line of e.lines ?? []) {
      const cited = raised.some(a => (a.missing ?? []).some(m => m.startsWith(line.slice(0, 150))));
      if (!cited && raised.length && !alerts.some(a => a.kind === "verification-impossible")) problems.push(`ligne perdue non citée : ${JSON.stringify(line)}`);
    }
  } else if (e.alert === false) {
    // Open and closed alike: an alert closed before the end is still an alert. Only the signal of a refusal is due.
    const unexpected = a => !(refusals && a.reason === "journal-capacity");
    const strayOpen = alerts.filter(unexpected);
    const strayClosed = result.closed.filter(unexpected);
    if (strayOpen.length) problems.push(`fausse alerte ouverte : ${JSON.stringify(strayOpen.map(a => ({ seq: a.seq, reason: a.reason })))}`);
    if (strayClosed.length) problems.push(`fausse alerte close : ${JSON.stringify(strayClosed.map(a => ({ seq: a.seq, reason: a.reason, resolution: a.resolution })))}`);
  }
  if (e.alertKind && !raised.some(a => a.kind === e.alertKind)) {
    problems.push(`aucune alerte de type ${JSON.stringify(e.alertKind)} (observé : ${JSON.stringify(raised.map(a => a.kind))})`);
  }
  if (e.alertReason && !raised.some(a => a.reason === e.alertReason)) {
    problems.push(`aucune alerte avec la cause ${JSON.stringify(e.alertReason)} (observé : ${JSON.stringify(raised.map(a => a.reason))})`);
  }
  if (e.capacityRefusal === true && !(result.capacityRefusals?.length >= 1)) {
    problems.push("aucun refus JOURNAL_CAPACITY observé");
  } else if (e.capacityRefusal === false && result.capacityRefusals?.length) {
    problems.push(`refus JOURNAL_CAPACITY inattendu (${result.capacityRefusals.length})`);
  }
  if (e.recovered === true && !raised.some(a => Boolean(a.recoveredAt))) {
    problems.push("état « récupérée » attendu (recoveredAt absent)");
  } else if (e.recovered === false && raised.some(a => Boolean(a.recoveredAt))) {
    problems.push("alerte marquée « récupérée » (recoveredAt) alors qu'elle ne devait pas l'être");
  }
  if (e.closed === false && result.closed.length) problems.push("alerte fermée seule");
  if (e.closed === true && !result.closed.length) notes.push("alerte non fermée (permis)");
  for (const id of e.recoverable ?? []) {
    if (awaiting.has(id)) continue;
    if (!result.restore(id)) problems.push(`version ${id} non récupérable octet pour octet`);
    else if (!result.entryKept(id)) problems.push(`version ${id} : son entrée propre est purgée (octets seulement survivants via une autre version)`);
  }
  if (e.alertsTotal !== undefined) {
    const distinct = new Set(raised.map(a => `${a.seq}:${a.triggerSeq}`)).size;
    if (distinct !== e.alertsTotal) problems.push(`${distinct} alerte(s) distincte(s) au lieu de ${e.alertsTotal}`);
  }
  // Every accepted event, bound to its intention (purgeable versions included: nothing is released today).
  problems.push(...conservation);
  const writes = (witness.events ?? []).some(ev => "write" in ev);
  if (writes && !Array.isArray(result.intentions)) untested.push("registre des intentions absent : événements acceptés non vérifiés");
  if (writes && result.oracle && !result.oracle.present) untested.push("oracle de monotonie absent de cette tête");
  const uncovered = [...(result.coverage ?? []), ...(writes && !Array.isArray(result.intentions) ? ["registre des intentions absent"] : [])];
  if ("humanSaveIntact" in e) untested.push("intégrité de la sauvegarde humaine sur disque (non testable par le magasin seul)");
  if (e.order) untested.push("catégorie d'ordre");
  if (e.timing) untested.push("délai d'alerte");
  if (e.grouping) untested.push("regroupement");
  // No data is not a pass: a run whose accepted events could not be read is "non couvert" at best.
  const status = problems.length ? "échec" : uncovered.length ? "non couvert" : "réussite";
  if (uncovered.length) notes.push(...uncovered.map(u => `couverture absente : ${u}`));
  // The registry as written by the pilot (the vault is named, not located: it is a scratch directory).
  const registry = Array.isArray(result.intentions) ? result.intentions.map(it => ({ ...it, vault: "vault" })) : undefined;
  return { status, problems, conservation, notes, untested, ...(release ? { release } : {}), ...(registry ? { registry } : {}) };
}

// Contract (b): what the witness expects from a future release, never qualified here.
function releaseReport(witness, result) {
  const e = witness.expect;
  const refusedAwaiting = (result.releaseRefusals ?? []).map(r => r.write);
  if (!(e.purgeable ?? []).length && !witness.pendingRelease) return null;
  const historical = judgePurgeV33(witness, result);
  return {
    status: RELEASE_NOT_QUALIFIED,
    expected: { purgeable: e.purgeable ?? [], recoverableAfterRelease: (e.recoverable ?? []).filter(id => refusedAwaiting.includes(id)) },
    observed: { purgeableStillKept: (e.purgeable ?? []).filter(id => result.entryKept?.(id)), refusals: result.releaseRefusals ?? [] },
    historical: { judge: "v3.3 (4137477a)", ...(witness.pendingRelease ? releaseWaitV33(witness, historical, result) : historical) },
  };
}
