// Historical witness of the release judgement (corpus v3.3, PR #376 at 4137477a), kept verbatim and never counted.
// judgePurgeV33 is the purge judge as it was; releaseWaitV33 is the string filter that reclassified some of its failures
// as "en attente". Both now only describe what the retired judge would have said: run.mjs reports it under the release
// contract (future release, not qualified), and no verdict of the conservation contract reads it.
import { PENDING_RELEASE } from "./schema.mjs";
export function judgePurgeV33(witness, result) {
  if (result?.unsupported) return { status: "non couvert", problems: [], notes: [result.unsupported], untested: [] };
  const e = witness.expect;
  if (!("alert" in e) && !e.recoverable && !e.purgeable && !("closed" in e)
    && !("capacityRefusal" in e) && !("recovered" in e) && !e.alertKind && !e.alertReason) {
    return { status: "non couvert", problems: [], notes: ["rien dans expect que ce comparateur sache juger"], untested: [] };
  }
  const problems = [];
  const notes = [];
  const alerts = result.open;
  const raised = alerts.concat(result.closed);
  const lostSeqs = (e.lost ?? []).flatMap(id => result.saves[id] ?? []);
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
    if (alerts.length) problems.push(`fausse alerte : ${JSON.stringify(alerts.map(a => ({ seq: a.seq, reason: a.reason })))}`);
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
    if (!result.restore(id)) problems.push(`version ${id} non récupérable octet pour octet`);
    else if (!result.entryKept(id)) problems.push(`version ${id} : son entrée propre est purgée (octets seulement survivants via une autre version)`);
  }
  for (const id of e.purgeable ?? []) {
    if (result.entryKept(id)) problems.push(`version ${id} non purgée alors que sa rétention vérifiée a expiré`);
  }
  if (e.alertsTotal !== undefined) {
    const distinct = new Set(raised.map(a => `${a.seq}:${a.triggerSeq}`)).size;
    if (distinct !== e.alertsTotal) problems.push(`${distinct} alerte(s) distincte(s) au lieu de ${e.alertsTotal}`);
  }
  const untested = [];
  if ("humanSaveIntact" in e) untested.push("intégrité de la sauvegarde humaine sur disque (non testable par le magasin seul)");
  if (e.order) untested.push("catégorie d'ordre");
  if (e.timing) untested.push("délai d'alerte");
  if (e.grouping) untested.push("regroupement");
  return { status: problems.length ? "échec" : "réussite", problems, notes, untested };
}

// Voie B: a witness marked pendingRelease waits only for what needs a release. Every version it expects purgeable
// still being there is the awaited outcome: all of them, so a partial release is a failure, and a release that
// happens anyway (the expected purge observed while releases are disabled) is a failure too. A capture refused at
// an event marked awaitsRelease may leave its own version unrecoverable and a journal-capacity alert open; any
// other problem (a version that must stay recoverable, another alert) stays a failure.
export function releaseWaitV33(witness, verdict, result) {
  if (verdict.status === "réussite") {
    return { ...verdict, status: "échec", problems: ["libération observée alors que la règle de libération n'est pas qualifiée"] };
  }
  if (verdict.status !== "échec") return verdict;
  const required = (witness.expect.purgeable ?? []).map(id => `version ${id} non purgée alors que sa rétention vérifiée a expiré`);
  const refused = result?.releaseRefusals ?? [];
  const allowed = [...required, ...refused.map(r => `version ${r.write} non récupérable octet pour octet`)];
  const open = result?.open ?? [];
  if (witness.expect.alert === false && refused.length && open.length && open.every(a => a.reason === "journal-capacity")) {
    allowed.push(`fausse alerte : ${JSON.stringify(open.map(a => ({ seq: a.seq, reason: a.reason })))}`);
  }
  if (verdict.problems.some(p => !allowed.includes(p))) return verdict;
  const missing = required.filter(p => !verdict.problems.includes(p));
  if (missing.length) {
    return { ...verdict, status: "échec", problems: [`libération partielle observée alors que la règle de libération n'est pas qualifiée : ${missing.join(" ; ")}`, ...verdict.problems] };
  }
  const refusalNotes = refused.map(r => `capture refusée faute de libération (${r.at}, ${r.write}) : ${r.message}`);
  return { ...verdict, status: PENDING_RELEASE, problems: [], notes: [...(verdict.notes ?? []), ...verdict.problems, ...refusalNotes] };
}
