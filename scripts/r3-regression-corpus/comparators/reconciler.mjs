// Comparator "reconciler": detectOverwrites of the Sync reconciler (src/services/syncReconciler/detect.ts).
// The witness's uploads become the note's Sync history and its server writes the reconciler's ledger.
// The reconciler watches only notes the server wrote: a witness without a server write is out of its scope.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { transpileClosure } from "./load-ts.mjs";
import { T0 } from "./journal.mjs";

const sha = text => createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");

export async function loadReconciler(checkout, cacheRoot) {
  const entry = path.join(checkout, "src", "services", "syncReconciler", "detect.ts");
  if (!existsSync(entry)) return null;
  return import(transpileClosure(checkout, entry, cacheRoot));
}

export function reconcilerApplies(witness) {
  return witness.events.some(e => e.serverWrite) && witness.events.some(e => "upload" in e);
}

export function runReconciler(mod, witness) {
  const text = id => (id === null ? null : witness.versions[id]);
  const defaultNote = witness.note ?? "Note.md";
  const notes = new Map();
  const of = p => {
    if (!notes.has(p)) notes.set(p, { versions: [], ledger: [], serverDisk: null });
    return notes.get(p);
  };
  let end = 0, uid = 0, seq = 0;
  for (const e of witness.events) {
    end = Math.max(end, e.at);
    if ("upload" in e) {
      const value = text(e.upload);
      of(e.path ?? defaultNote).versions.push({ uid: ++uid, device: e.device, ts: T0 + e.at, deleted: value === null,
        sha256: value === null ? null : sha(value), text: value });
    } else if (e.serverWrite) {
      const p = e.serverWrite.path ?? defaultNote;
      const before = text(e.serverWrite.before), after = text(e.serverWrite.after);
      of(p).ledger.push({ operationId: e.serverWrite.operation ?? `op-${seq + 1}`, path: p,
        beforeSha256: before === null ? "" : sha(before), afterSha256: after === null ? "" : sha(after),
        beforeText: before, afterText: after, committedAtMs: T0 + e.at, sequence: ++seq,
        ...(e.serverWrite.unconfirmed ? { unconfirmed: true } : {}) });
      of(p).serverDisk = after;
    } else if ("write" in e && e.device === "server") of(e.path ?? defaultNote).serverDisk = text(e.write);
  }
  const graceMs = witness.reconciler?.unpublishedGraceMs ?? 60_000;
  const checkAt = T0 + end + (witness.reconciler?.checkAfterMs ?? 30 * 60_000);
  const findings = [];
  for (const [p, n] of notes) {
    if (!n.ledger.length) continue;
    const detection = mod.detectOverwrites({
      path: p, versions: n.versions, ledger: n.ledger, serverDevices: new Set(["server"]),
      deltaMs: witness.reconciler?.deltaMs ?? 12_000, unpublishedBeforeMs: checkAt - graceMs,
      managedKeys: witness.managedKeys ?? [], localText: n.serverDisk,
    });
    for (const f of detection.findings) findings.push({ path: p, kind: f.kind, severity: f.severity ?? "alert", certainty: f.certainty,
      reason: f.reason, lostUid: f.lostUid, missing: f.missingLines, revived: f.revivedLines });
  }
  return { findings };
}

export function judgeReconciler(witness, result) {
  const e = witness.expect;
  // One detection can only say whether something alerts. A witness that expects nothing about it (only grouping,
  // timing or recovery) is not covered here: an empty verdict would read as a pass.
  if (!("alert" in e)) return { status: "non couvert", problems: [], notes: ["expect ne dit pas s'il faut alerter"], untested: [] };
  const problems = [];
  const notes = [];
  const alerts = result.findings.filter(f => f.severity !== "digest");
  const digests = result.findings.filter(f => f.severity === "digest");
  if (e.alert === true) {
    if (!alerts.length) problems.push(digests.length ? "seulement dans le récapitulatif quotidien, pas d'alerte" : "aucune alerte (perte muette)");
    for (const line of e.lines ?? []) {
      const cited = alerts.some(f => (f.missing ?? []).includes(line));
      if (!cited && alerts.length && !alerts.some(f => f.kind === "check_unverified")) problems.push(`ligne perdue non citée : ${JSON.stringify(line)}`);
    }
    if (alerts.length && alerts.every(f => f.kind === "check_unverified")) notes.push("signalée seulement comme vérification impossible");
  } else if (e.alert === false && alerts.length) {
    problems.push(`fausse alerte : ${JSON.stringify(alerts.map(f => ({ kind: f.kind, missing: f.missing })))}`);
  }
  const untested = [];
  if (e.recoverable) untested.push("récupération octet pour octet (les versions vivent dans l'historique Sync)");
  if (e.timing) untested.push("délai d'alerte");
  if (e.grouping) untested.push("regroupement");
  if ("closed" in e) untested.push("fermeture à la réapparition");
  return { status: problems.length ? "échec" : "réussite", problems, notes, untested };
}
