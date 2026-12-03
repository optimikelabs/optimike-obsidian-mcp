// Alert notes through the real governed path (headless-guarded runtime: exclusive creation, frontmatter patch, real
// files). A real loss found by the reconciler gives exactly one alert note, bearing the same identifier as the MCP view;
// a crash between the governed commit and the ledger's update, and a restart, give no second note; closing changes only
// the alert's keys (a person's edit of the note is kept). Prints one JSON line; exits 1 on a failed check.
// Needs a native exchange for governed edits (Linux, macOS).
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, appendFileSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

if (process.platform !== "linux" && process.platform !== "darwin") {
  console.log(JSON.stringify({ skipped: `no native exchange on ${process.platform}` }));
  process.exit(0);
}
const checkout = fileURLToPath(new URL("../../", import.meta.url));
const dist = file => pathToFileURL(path.join(checkout, "dist", file)).href;
await import("./isolated-state.mjs");
const root = mkdtempSync(path.join(os.tmpdir(), "alert-notes-"));
const vault = path.join(root, "vault");
const plugin = path.join(vault, ".obsidian", "plugins", "frontmatter-date-manager");
mkdirSync(plugin, { recursive: true });
writeFileSync(path.join(vault, ".obsidian", "community-plugins.json"), JSON.stringify(["frontmatter-date-manager"]));
writeFileSync(path.join(plugin, "data.json"), JSON.stringify({ headerCreated: "created_at", headerUpdated: "updated_at",
  headerLastViewed: "viewed_at", enableAutoUpdate: true, enableCreateTime: true, enableModifiedTime: true, enableLastViewed: true,
  enableNumberProperties: false, dateFormat: "yyyy-MM-dd'T'HH:mm:ss", timezone: "", filterRules: "**", countUpdatesEnabled: false,
  postUpdateCommand: "", inversionFixStrategy: "disabled", minSecondsBetweenSaves: 30, hashTrackingMode: "both" }));
process.env.OBSIDIAN_RUNTIME_MODE = "headless-guarded";
process.env.OBSIDIAN_VAULT = vault;
process.env.OPTIMIKE_VAULT_TIMEZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;
delete process.env.MCP_WRITE_MODE;

const { createGovernedNoteReplaceRuntime } = await import(dist("mcp-server/tools/governedNoteReplaceTools/runtime.js"));
const { governedAlertNoteWriter } = await import(dist("mcp-server/tools/governedNoteReplaceTools/alertNoteWriter.js"));
const { syncAlertsView } = await import(dist("mcp-server/tools/syncAlertsTool/registration.js"));
const { renderAlertNote } = await import(dist("services/syncReconciler/alerts.js"));
const { GovernedFrontmatterRuntime } = await import(dist("services/frontmatterProjectionRuntime.js"));
const { SyncReconciler } = await import(dist("services/syncReconciler/reconciler.js"));
const { SyncReconcilerLedger } = await import(dist("services/syncReconciler/ledger.js"));

const sha = text => createHash("sha256").update(text).digest("hex");
let uid = 1;
const version = (device, ts, text) => ({ uid: uid++, device, ts, deleted: false, sha256: sha(text), text });
const base = "Titre\n\nPremière section.\n\nAncre.\n\nDernière section.\n";
const insertAfter = (text, anchor, line) => text.replace(`${anchor}\n`, `${anchor}\n${line}\n`);
const write = (operationId, notePath, before, after, committedAtMs) => ({ operationId, path: notePath, beforeSha256: sha(before),
  afterSha256: sha(after), beforeText: before, afterText: after, committedAtMs });
const FOLDER = "Agents/Sync alerts";
const failures = [];
const check = (name, ok, detail) => { if (!ok) failures.push({ name, detail }); };
const alertFiles = () => { try { return readdirSync(path.join(vault, FOLDER)).filter(f => f.endsWith(".md")).sort(); } catch { return []; } };
const read = name => readFileSync(path.join(vault, FOLDER, name), "utf8");

const runtime = createGovernedNoteReplaceRuntime(undefined);
let now = Date.now();
const server = insertAfter(base, "Première section.", "Ajout serveur.");
const human = insertAfter(base, "Ancre.", "Ajout humain.");
writeFileSync(path.join(vault, "Note.md"), server);
const other = insertAfter(base, "Dernière section.", "Ajout serveur 2.");
writeFileSync(path.join(vault, "Other.md"), other);
const t = now - 60_000;
const histories = {
  "Note.md": [version("phone", t, base), version("phone", t + 20_000, human), version("server", t + 20_100, server)],
  "Other.md": [version("phone", t, base), version("phone", t + 20_000, insertAfter(base, "Ancre.", "Ligne B.")), version("server", t + 20_100, other)],
};
const history = { list: async p => ({ versions: histories[p] ?? [], complete: true }), state: () => ({ state: "ready" }), close() {} };
const ledgerFile = path.join(root, "reconciler.sqlite");
let ledger = new SyncReconcilerLedger(ledgerFile);
const make = () => new SyncReconciler({ vaultRoot: vault, ledger, history, serverDevices: ["server"], now: () => now,
  alertWriter: governedAlertNoteWriter(runtime, vault, FOLDER), alertStableMs: 60_000 });
let reconciler = make();
const result = {};
try {
  reconciler.recordWrite(write("op-a", "Note.md", base, server, t + 15_000));
  reconciler.recordWrite(write("op-b", "Other.md", base, other, t + 15_000));
  await reconciler.checkAll();
  const first = reconciler.alerts().find(a => a.path === "Note.md");
  const second = reconciler.alerts().find(a => a.path === "Other.md");
  check("losses recorded", first && second, reconciler.alerts());
  // The alert folder does not exist yet: nothing is written, the error is visible, and retried.
  for (let pass = 0; pass < 2; pass++) { now += 60_000; await reconciler.tick(); }
  const missing = syncAlertsView(reconciler, {}).alerts.find(a => a.alertId === first.alertId);
  check("missing folder is visible", missing?.note.state === "none" && /^alert_folder_missing/u.test(missing?.note.error ?? ""), missing);
  mkdirSync(path.join(vault, FOLDER), { recursive: true });
  // Crash between the governed commit and the ledger's update: the second alert's note is committed by the governed
  // path, but the ledger never hears of it.
  const crashed = await governedAlertNoteWriter(runtime, vault, FOLDER).create(`${FOLDER}/${second.alertId}.md`, renderAlertNote(second), second.alertId);
  check("crash commit", crashed.outcome === "committed", crashed);
  for (let pass = 0; pass < 3; pass++) { now += 60_000; await reconciler.tick(); }
  result.afterDelivery = alertFiles();
  check("one note per alert", JSON.stringify(result.afterDelivery) === JSON.stringify([`${first.alertId}.md`, `${second.alertId}.md`].sort()), result.afterDelivery);
  const view = syncAlertsView(reconciler, {});
  for (const alert of [first, second]) {
    const entry = view.alerts.find(a => a.alertId === alert.alertId);
    const note = read(`${alert.alertId}.md`);
    check(`same identifier ${alert.path}`, entry && note.includes(`sync_alert_id: ${alert.alertId}`) && entry.note.state === "open" &&
      entry.note.path === `${FOLDER}/${alert.alertId}.md` && typeof entry.note.operationId === "string", { entry, note });
    check(`readable ${alert.path}`, note.includes(`[[${alert.path.replace(/\.md$/u, "")}]]`) && note.includes("## Ce qui a disparu") && note.includes("## Comment récupérer"), note);
  }
  check("crash retry returns the committed operation", view.alerts.find(a => a.alertId === second.alertId)?.note.operationId === crashed.operationId,
    { crashed, entry: view.alerts.find(a => a.alertId === second.alertId) });
  // Restart: no second note.
  ledger.close();
  ledger = new SyncReconcilerLedger(ledgerFile);
  reconciler = make();
  for (let pass = 0; pass < 3; pass++) { now += 60_000; await reconciler.checkAll(); await reconciler.tick(); }
  check("no note after a restart", alertFiles().length === 2, alertFiles());
  // A person writes in the alert note; then the note is whole again and the alert closes.
  appendFileSync(path.join(vault, FOLDER, `${first.alertId}.md`), "Vu par Mike.\n");
  const repaired = insertAfter(server, "Ancre.", "Ajout humain.");
  writeFileSync(path.join(vault, "Note.md"), repaired);
  histories["Note.md"].push(version("phone", now + 1_000, repaired));
  now += 5_000;
  await reconciler.checkAll();
  // Review of #331 (D): Mike edits the alert note again while the closing patch runs. That attempt ends without a commit;
  // the next one, under a new key, plans on the note as it is and closes it, keeping both edits.
  const original = GovernedFrontmatterRuntime.prototype.apply;
  let raced = 0;
  GovernedFrontmatterRuntime.prototype.apply = async function (...args) {
    if (!raced++) appendFileSync(path.join(vault, FOLDER, `${first.alertId}.md`), "Ajouté pendant la fermeture.\n");
    return original.apply(this, args);
  };
  const writes = [];
  for (let pass = 0; pass < 4; pass++) {
    now += 60_000; await reconciler.tick();
    writes.push(syncAlertsView(reconciler, { state: "closed" }).alerts.find(a => a.alertId === first.alertId)?.note.write);
  }
  GovernedFrontmatterRuntime.prototype.apply = original;
  result.closingWrites = writes;
  check("the race was exercised and retried", raced >= 2 && writes.at(-1) === "ok", { raced, writes });
  const closedNote = read(`${first.alertId}.md`);
  result.closedNote = closedNote;
  check("closed in the note", /sync_alert_state: "?closed"?$/mu.test(closedNote) && /sync_alert_closed_at:/u.test(closedNote), closedNote);
  check("a person's edits are kept", closedNote.includes("Vu par Mike.") && closedNote.includes("Ajouté pendant la fermeture."), closedNote);
  check("still two notes", alertFiles().length === 2, alertFiles());
  const closedView = syncAlertsView(reconciler, { state: "closed" });
  check("closed through MCP", closedView.alerts.some(a => a.alertId === first.alertId && a.note.state === "closed"), closedView);
  // Review of #331 (E): an alert folder that is a symbolic link out of the vault is refused; nothing is written outside.
  const outside = path.join(root, "outside");
  mkdirSync(outside);
  symlinkSync(outside, path.join(vault, "Linked alerts"));
  let refused;
  try { refused = await governedAlertNoteWriter(runtime, vault, "Linked alerts").create(`Linked alerts/${first.alertId}.md`, renderAlertNote(first), "link-test", first.alertId); }
  catch (error) { refused = { thrown: String(error?.message ?? error).slice(0, 160) }; }
  check("a linked folder is refused", refused.outcome !== "committed" && readdirSync(outside).length === 0, { refused, outside: readdirSync(outside) });
  result.view = syncAlertsView(reconciler, { state: "all" }).alerts.map(a => ({ alertId: a.alertId, state: a.state, note: a.note.state }));
} catch (error) {
  failures.push({ name: "crash", detail: String(error?.stack ?? error) });
} finally {
  try { ledger.close(); } catch { /* closed */ }
  try { runtime.close(); } catch { /* closed */ }
  rmSync(root, { recursive: true, force: true });
}
console.log(JSON.stringify({ ok: failures.length === 0, failures, ...result }));
process.exit(failures.length ? 1 : 0);
