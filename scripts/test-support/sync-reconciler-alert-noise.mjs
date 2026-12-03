// Alert notes in nominal use (adapted from the I3 review's nominal bench): real governed writes (FilesystemNoteBackend,
// adapter, listener, pending source, as wired in runtime.ts), simulated Sync history and clock, and an in-memory alert
// note writer, idempotent by key, that counts the notes written. No loss is caused except in `lossControl` (a person
// removes the server's line, 1 write in 10): any alert note in another variant is noise.
// usage: node sync-reconciler-alert-noise.mjs <variant> [writes=100]; prints one JSON line.
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

if (process.platform !== "linux" && process.platform !== "darwin") {
  console.log(JSON.stringify({ skipped: `no native exchange on ${process.platform}` }));
  process.exit(0);
}
const checkout = fileURLToPath(new URL("../../", import.meta.url));
const [variant, writesArg] = process.argv.slice(2);
const WRITES = Number(writesArg ?? 100);
const dist = f => pathToFileURL(path.join(checkout, "dist", f)).href;
await import("./isolated-state.mjs");
process.env.OBSIDIAN_RUNTIME_MODE = "headless-filesystem";
process.env.OPTIMIKE_VAULT_TIMEZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;
process.env.OBSIDIAN_VAULT ??= os.tmpdir();
const { FilesystemNoteBackend } = await import(dist("services/operations/filesystemNoteBackend.js"));
const { ObsidianNoteReplaceJournal } = await import(dist("services/operations/obsidianNoteReplaceJournal.js"));
const { ObsidianNoteReplaceOperationAdapter } = await import(dist("services/operations/obsidianNoteReplaceOperationAdapter.js"));
const { SyncReconciler } = await import(dist("services/syncReconciler/reconciler.js"));
const { SyncReconcilerLedger } = await import(dist("services/syncReconciler/ledger.js"));

const sha = t => createHash("sha256").update(t).digest("hex");
const MIN = 60_000;
const V = {
  nominal: { delayMs: 10_000 },
  restart: { delayMs: 10_000, restartEvery: 10 },            // redémarrage propre toutes les 10 écritures (juste après une écriture, avant l'envoi Sync)
  slowSync: { delayMs: 20 * MIN },                            // Sync met 20 min à envoyer
  verySlowSync: { delayMs: 3 * 60 * MIN },                    // 3 h
  outage: { delayMs: 10_000, outageEvery: 10, outageMin: 5 }, // réseau coupé 5 min, une fois toutes les 10 écritures (écriture pendant la coupure)
  outage30: { delayMs: 10_000, outageEvery: 10, outageMin: 30 },
  human: { delayMs: 10_000, humanEvery: 2 },                  // une personne ajoute une ligne ailleurs (sans perte), reçue par le serveur
  lossControl: { delayMs: 10_000, lossEvery: 10 },             // témoin positif : une personne efface la ligne serveur (vraie perte)
  mixed: { delayMs: 2 * MIN, restartEvery: 7, outageEvery: 5, outageMin: 8, humanEvery: 3 },
}[variant];
if (!V) throw Error("variant?");
if (process.env.DELAY_MS) V.delayMs = Number(process.env.DELAY_MS);
// ALERT_LOSS_IMMEDIATE=true measures the experimental variant: a local loss gets its note on the pass that records it.
const lossImmediate = process.env.ALERT_LOSS_IMMEDIATE === "true";

const root = mkdtempSync(path.join(os.tmpdir(), "nominal-"));
const vault = path.join(root, "vault");
mkdirSync(path.join(vault, ".obsidian", "plugins", "frontmatter-date-manager"), { recursive: true });
writeFileSync(path.join(vault, ".obsidian", "community-plugins.json"), JSON.stringify(["frontmatter-date-manager"]));
writeFileSync(path.join(vault, ".obsidian", "plugins", "frontmatter-date-manager", "data.json"), JSON.stringify({ headerCreated: "created_at", headerUpdated: "updated_at", headerLastViewed: "viewed_at", enableAutoUpdate: true, enableCreateTime: true, enableModifiedTime: true, enableLastViewed: true, enableNumberProperties: false, dateFormat: "yyyy-MM-dd'T'HH:mm:ss", timezone: "", filterRules: "**", countUpdatesEnabled: false, postUpdateCommand: "", inversionFixStrategy: "disabled", minSecondsBetweenSaves: 30, hashTrackingMode: "both" }));
const state = path.join(root, "journal.sqlite");
const NOTES = 10;
let T = Date.now(), processStart = T;
const mono = () => T - processStart + 1_000;
const versions = new Map(); // path -> versions
let uid = 0, offline = undefined; // offline = end time
const notes = [...Array(NOTES)].map((_, i) => `Projet ${i}.md`);
for (const n of notes) {
  const text = `Note ${n}.\nLigne humaine d'origine.\n`;
  writeFileSync(path.join(vault, n), text);
  versions.set(n, [{ uid: ++uid, ts: T - 86_400_000, device: "desktop", deleted: false, text, sha256: sha(text) }]);
}
const history = {
  async list(p, since) {
    if (offline !== undefined && T < offline) throw Error("network down");
    return { complete: true, versions: (versions.get(p) ?? []).filter(v => v.ts <= T && v.ts >= since) };
  },
  state: () => ({ state: "ready" }), close() {},
};
const upload = (p, text, device, at) => {
  // The Sync client cannot upload while the network is down.
  const ts = offline !== undefined && at < offline ? offline + V.delayMs : at;
  versions.get(p).push({ uid: ++uid, ts, device, deleted: false, text, sha256: sha(text) });
};
// In-memory alert notes, keyed like the governed path: a key already used returns its operation, never a second note.
const notesWritten = new Map(), operations = new Map(), noteMinute = new Map(), lossAt = new Map();
const writer = {
  folder: "Sync alerts",
  async create(notePath, content, key) {
    if (!operations.has(key)) { operations.set(key, "op-" + operations.size); notesWritten.set(notePath, content); noteMinute.set(notePath, T); }
    return { operationId: operations.get(key), outcome: "committed" };
  },
  async setState(notePath, state, closedAt, key) {
    if (!notesWritten.has(notePath)) return { operationId: null, outcome: "missing" };
    if (!operations.has(key)) operations.set(key, "op-" + operations.size);
    return { operationId: operations.get(key), outcome: "committed" };
  },
};
let journal, backend, adapter, ledger, reconciler;
function open() {
  processStart = T;
  journal = new ObsidianNoteReplaceJournal(state, { now: () => T, monotonicNow: mono });
  backend = new FilesystemNoteBackend(vault, state, journal, () => T);
  ledger = new SyncReconcilerLedger(path.join(root, "ledger.sqlite"));
  reconciler = new SyncReconciler({ vaultRoot: vault, ledger, history, serverDevices: ["server"], now: () => T, monotonicNow: mono, alertWriter: writer,
    alertLossImmediate: lossImmediate });
  backend.setPublishedListener(w => { upload(w.path, w.afterText, "server", T + V.delayMs); reconciler.recordWrite(w); });
  reconciler.setPendingSource({ list: () => journal.pendingPublications(), done: id => journal.clearPendingPublication(id) });
  adapter = new ObsidianNoteReplaceOperationAdapter(backend, journal, undefined, { filesystem: backend });
}
function close() { reconciler.stop(); journal.close(); ledger.close(); }
const tick = async () => { await reconciler.tick(); };
const advance = async minutes => { for (let i = 0; i < minutes; i++) { T += MIN; await tick(); } };

open();
const ops = [];
for (let k = 1; k <= WRITES; k++) {
  const n = notes[(k - 1) % NOTES];
  const file = path.join(vault, n);
  if (V.outageEvery && k % V.outageEvery === 0) offline = T + V.outageMin * MIN;
  const current = readFileSync(file, "utf8");
  const next = current + `Ligne serveur ${k}.\n`;
  const plan = await adapter.plan({ path: n, idempotencyKey: `k${k}`, nextContent: next });
  const receipt = await adapter.apply(plan.planRef, `k${k}`);
  ops.push({ k, operationId: plan.operationId, outcome: receipt.outcome });
  if (V.restartEvery && k % V.restartEvery === 0) { close(); T += 30_000; open(); }
  await advance(1);
  if (V.humanEvery && k % V.humanEvery === 0) {
    // A person adds a line on another device a little later; the server's client receives it.
    await advance(1);
    const now = readFileSync(file, "utf8");
    const human = now + `Ajout humain après ${k}.\n`;
    upload(n, human, "phone", T);
    writeFileSync(file, human);
  }
  if (V.lossEvery && k % V.lossEvery === 0) {
    await advance(2);
    const now = readFileSync(file, "utf8");
    const lost = now.replace(`Ligne serveur ${k}.
`, "");
    upload(n, lost, "phone", T);
    writeFileSync(file, lost);
    lossAt.set(`Ligne serveur ${k}.`, T);
  }
  await advance(1);
}
// Then 6 h of passes, minute by minute.
await advance(6 * 60);
const notices = ledger.notifiedProposals();
const all = ledger.proposals({});
const notified = all.filter(p => notices.has(p.id));
const reasons = {};
for (const p of notified) for (const f of p.findings) { const key = `${f.kind}/${f.reason ?? "-"}/${f.severity ?? "-"}`; reasons[key] = (reasons[key] ?? 0) + 1; }
const allReasons = {};
for (const p of all) for (const f of p.findings) { const key = `${f.kind}/${f.reason ?? "-"}/${f.severity ?? "-"}`; allReasons[key] = (allReasons[key] ?? 0) + 1; }
const states = ops.map(o => ledger.known(o.operationId));
const alerts = ledger.alerts();
const result = {
  variant,
  alertsRecorded: alerts.length, alertsOpenAtEnd: alerts.filter(a => a.state === "open").length,
  alertNotes: notesWritten.size, alertNotesByKind: alerts.filter(a => a.noteState !== "none").reduce((m, a) => ({ ...m, [a.kind]: (m[a.kind] ?? 0) + 1 }), {}),
  alertNoteIdsMatch: alerts.filter(a => a.noteState !== "none").every(a => notesWritten.get(a.notePath)?.includes(`sync_alert_id: ${a.alertId}`)), writes: WRITES, committed: ops.filter(o => o.outcome === "committed").length,
  inscribed: states.filter(Boolean).length, confirmed: states.filter(s => s && !s.unconfirmed).length,
  unconfirmed: states.filter(s => s && s.unconfirmed).length,
  proposals: all.length, notifiedProposals: notified.length,
  notifiedPublicationUnconfirmed: notified.filter(p => p.findings.some(f => f.reason === "publication_unconfirmed")).length,
  notifiedWithAlert: notified.filter(p => p.findings.some(f => (f.severity ?? "alert") === "alert")).length,
  notifiedReasons: reasons, allReasons,
  pendingLeft: journal.pendingPublications().length,
  openAtEnd: ledger.proposals({ state: "open" }).length, delayMs: V.delayMs, lossImmediate,
  // Each real loss: minutes from the removal, and from the first alert citing it, to its first individual note.
  realLosses: [...lossAt].map(([line, removedAt]) => {
    const citing = alerts.filter(a => a.finding.missingLines?.includes(line));
    const detected = Math.min(...citing.map(a => a.createdAtMs));
    const noted = Math.min(...citing.filter(a => a.grouping === 0 && noteMinute.has(a.notePath)).map(a => noteMinute.get(a.notePath)));
    return { line, individualNote: Number.isFinite(noted), removalToNoteMin: Number.isFinite(noted) ? (noted - removedAt) / MIN : null,
      detectionToNoteMin: Number.isFinite(noted) && Number.isFinite(detected) ? (noted - detected) / MIN : null };
  }),
};
close();
rmSync(root, { recursive: true, force: true });
console.log(JSON.stringify(result));
