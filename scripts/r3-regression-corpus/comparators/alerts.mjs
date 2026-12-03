// Comparator "alerts": the whole Sync reconciler (SyncReconciler + its SQLite ledger) with alert notes, alert
// identity and Sync delay incidents (src/services/syncReconciler/alerts.ts, present from #331 on). The witness's
// server writes go through recordWrite, its uploads form the Sync history, its "server" device writes the disk,
// and time advances by ticks. A fake alert-note writer records when each note would be written.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { transpileClosure } from "./load-ts.mjs";
import { T0 } from "./journal.mjs";

const sha = text => createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
const TICK_MS = 15_000;

export async function loadAlerts(checkout, cacheRoot) {
  const dir = path.join(checkout, "src", "services", "syncReconciler");
  if (!existsSync(path.join(dir, "alerts.ts"))) return null;
  // Production modules validate the runtime environment at import time (as scripts/sync-reconciler-generator does).
  const state = mkdtempSync(path.join(cacheRoot, "alerts-env-"));
  mkdirSync(path.join(state, "vault"), { recursive: true });
  process.env.OBSIDIAN_RUNTIME_MODE ??= "headless-filesystem";
  process.env.OBSIDIAN_VAULT ??= path.join(state, "vault");
  process.env.OPTIMIKE_VAULT_TIMEZONE ??= "UTC";
  process.env.LOCALAPPDATA = state;
  process.env.XDG_STATE_HOME = state;
  const ledger = await import(transpileClosure(checkout, path.join(dir, "ledger.ts"), cacheRoot));
  const reconciler = await import(transpileClosure(checkout, path.join(dir, "reconciler.ts"), cacheRoot));
  return { SyncReconcilerLedger: ledger.SyncReconcilerLedger, SyncReconciler: reconciler.SyncReconciler };
}

export function alertsApplies(witness) {
  return witness.events.some(e => e.serverWrite) && witness.events.some(e => "upload" in e);
}

export async function runAlerts(mod, witness, workRoot) {
  const root = mkdtempSync(path.join(workRoot, "alerts-"));
  const vaultRoot = path.join(root, "vault");
  mkdirSync(vaultRoot);
  const defaultNote = witness.note ?? "Note.md";
  const text = id => (id === null ? null : witness.versions[id]);
  let real = T0, offset = 0, processStart = T0;
  const wall = () => real + offset;
  const mono = () => real - processStart + 1_000;
  const versions = [];
  let offline = false;
  const notesWritten = new Map();
  const writer = {
    folder: "Sync alerts",
    async create(notePath, content, key, alertId) {
      if (!notesWritten.has(alertId)) notesWritten.set(alertId, real - T0);
      return { operationId: "note-" + key, outcome: "committed" };
    },
    async setState(notePath, state, closedAt, key) { return { operationId: "state-" + key, outcome: "committed" }; },
  };
  let ledger, service;
  const open = () => {
    processStart = real;
    ledger = new mod.SyncReconcilerLedger(path.join(root, "ledger.sqlite"));
    service = new mod.SyncReconciler({
      vaultRoot, ledger, now: wall, monotonicNow: mono, serverDevices: ["server"], alertWriter: writer,
      deltaMs: witness.reconciler?.deltaMs, history: {
        async list(p, since) {
          if (offline) throw new Error("offline fixture");
          return { complete: true, versions: versions.filter(v => v.path === p && v.ts >= since && v.ts <= real) };
        },
        state: () => ({ state: "stopped" }), close() {},
      },
    });
  };
  const close = () => { service?.stop(); ledger?.close(); service = ledger = undefined; };
  const putDisk = (note, value) => {
    const file = path.join(vaultRoot, note);
    mkdirSync(path.dirname(file), { recursive: true });
    if (value === null) rmSync(file, { force: true });
    else writeFileSync(file, value, "utf8");
  };
  const firstSeen = new Map();
  const observe = () => {
    for (const row of service.alerts("all")) if (!firstSeen.has(row.alertId)) firstSeen.set(row.alertId, real - T0);
  };
  const advanceTo = async target => {
    while (real + TICK_MS <= target) { real += TICK_MS; await service.tick(); observe(); }
    real = Math.max(real, target);
  };
  try {
    open();
    let opIndex = 0;
    for (const e of witness.events) {
      await advanceTo(T0 + e.at);
      if ("upload" in e) {
        const value = text(e.upload);
        versions.push({ uid: versions.length + 1, path: e.path ?? defaultNote, device: e.device, ts: T0 + e.at, deleted: value === null, sha256: value === null ? null : sha(value), text: value });
      } else if (e.serverWrite) {
        const before = text(e.serverWrite.before), after = text(e.serverWrite.after);
        const note = e.serverWrite.path ?? defaultNote;
        putDisk(note, after);
        service.recordWrite({ operationId: e.serverWrite.operation ?? `op-${++opIndex}`, path: note,
          beforeSha256: before === null ? "" : sha(before), afterSha256: after === null ? "" : sha(after),
          beforeText: before, afterText: after, committedAtMs: wall() });
      } else if ("write" in e && e.device === "server") {
        putDisk(e.path ?? defaultNote, text(e.write));
      } else if (e.restart) {
        close(); open();
      } else if (e.historyOutage !== undefined) {
        offline = Boolean(e.historyOutage);
      } else if (e.clockJumpMs) {
        offset += e.clockJumpMs;
      }
      await service.tick(); observe();
    }
    const end = witness.events.at(-1).at;
    await advanceTo(T0 + end + (witness.alerts?.horizonMs ?? 45 * 60_000));
    const rows = service.alerts("all").map(row => ({
      alertId: row.alertId, path: row.path, kind: row.kind, grouping: row.grouping, state: row.state,
      provenLoss: row.provenLoss, localLoss: row.localLoss, syncLoss: row.syncLoss,
      lines: [...new Set([...(row.finding.missingLines ?? []), ...(row.finding.affected ?? []), ...(row.finding.revivedLines ?? [])])],
      missing: row.finding.missingLines ?? [],
      finding: process.env.R3_CORPUS_DUMP_FINDINGS ? row.finding : undefined,
      seenAt: firstSeen.get(row.alertId), noteAt: notesWritten.get(row.alertId) ?? null,
    }));
    const reachable = rows.every(r => service.alert(r.alertId)?.alertId === r.alertId);
    return { rows, reachable, lastEventAt: end };
  } finally {
    close();
    rmSync(root, { recursive: true, force: true });
  }
}

const INCIDENTS = new Set([2, 4, 6]);
const MEMBERS = new Set([1, 3]);

export function judgeAlerts(witness, result) {
  const e = witness.expect;
  const problems = [];
  const notes = [];
  const incidents = result.rows.filter(r => INCIDENTS.has(r.grouping));
  const members = result.rows.filter(r => MEMBERS.has(r.grouping));
  const individual = result.rows.filter(r => !INCIDENTS.has(r.grouping) && !MEMBERS.has(r.grouping));
  const signals = individual.concat(members);
  const cites = (r, lines) => !lines.length || lines.some(l => r.lines.includes(l));
  const relevant = signals.filter(r => cites(r, e.lines ?? []));
  if (e.alert === true) {
    if (!signals.length) problems.push("aucune alerte (perte muette)");
    else if (!relevant.length) problems.push(`alertes sans les lignes attendues : ${JSON.stringify(signals.map(r => r.lines))}`);
    for (const line of e.lines ?? []) if (signals.length && !signals.some(r => r.lines.includes(line))) problems.push(`ligne non citée : ${JSON.stringify(line)}`);
  } else if (e.alert === false && result.rows.length) {
    problems.push(`fausse alerte : ${JSON.stringify(result.rows.map(r => ({ kind: r.kind, grouping: r.grouping, lines: r.lines })))}`);
  }
  if (e.timing === "on-detection") {
    const own = relevant.filter(r => !MEMBERS.has(r.grouping));
    const first = own.sort((a, b) => (a.seenAt ?? Infinity) - (b.seenAt ?? Infinity))[0];
    const delay = first && first.noteAt !== null ? first.noteAt - first.seenAt : null;
    if (!first) problems.push("vraie perte seulement groupée dans un incident, pas d'alerte propre");
    else if (delay === null || delay > 60_000) problems.push(`vraie perte non signalée à la détection (note ${delay === null ? "jamais écrite" : "écrite " + Math.round(delay / 60_000) + " min après"})`);
  }
  if (e.timing === "after-confirmation") {
    const early = individual.filter(r => r.noteAt !== null && r.noteAt - r.seenAt < 60_000 && cites(r, e.lines ?? []));
    if (early.length) problems.push(`retard signalé comme perte immédiate : ${JSON.stringify(early.map(r => r.lines))}`);
  }
  const g = e.grouping;
  if (g) {
    if (g.incidents !== undefined && incidents.length !== g.incidents) problems.push(`${incidents.length} incident(s) au lieu de ${g.incidents} : ${JSON.stringify(incidents.map(r => r.kind + "/" + r.grouping))}`);
    if (g.individual !== undefined && individual.length !== g.individual) problems.push(`${individual.length} alerte(s) individuelle(s) au lieu de ${g.individual} : ${JSON.stringify(individual.map(r => ({ kind: r.kind, lines: r.lines })))}`);
    if (!result.reachable) problems.push("une alerte n'est pas accessible une par une");
  }
  const counted = individual.filter(r => cites(r, e.lines ?? []));
  if (e.alertsTotal !== undefined && counted.length !== e.alertsTotal) problems.push(`${counted.length} alerte(s) individuelle(s) pour ces lignes au lieu de ${e.alertsTotal}`);
  for (const line of e.lines ?? []) {
    if (relevant.some(r => r.lines.includes(line)) && !relevant.some(r => r.missing.includes(line))) notes.push(`ligne citée comme revivée, pas comme perdue : ${JSON.stringify(line)}`);
  }
  if (e.closed === false && relevant.length && relevant.every(r => r.state === "closed")) problems.push("alerte fermée seule alors que le contenu ou la place ne sont pas établis");
  if (e.closed === true && relevant.some(r => r.state !== "closed")) notes.push("alerte restée ouverte (permis : la décision n'exige pas la fermeture)");
  const signatures = new Map();
  for (const r of individual) {
    const signature = r.path + "\0" + [...r.lines].sort().join("\n");
    if (signatures.has(signature) && signatures.get(signature) !== r.alertId && r.lines.length) problems.push(`doublon d'alerte pour les mêmes lignes : ${JSON.stringify(r.lines)}`);
    signatures.set(signature, r.alertId);
  }
  const untested = [];
  if (e.recoverable) untested.push("récupération octet pour octet");
  return { status: problems.length ? "échec" : "réussite", problems, notes, untested };
}
