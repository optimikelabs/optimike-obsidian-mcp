import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { mkdir, mkdtemp, open, readFile, realpath, rename, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";

// Témoins R2 « voie C » : chaque création perdue après un vrai Sync, et chaque collision
// antérieure (deux sens, K3 compris), rejouée HORS vrai Sync sur un coffre synthétique.
//
//   node scripts/r2-collision-regressions.mjs --mode=<base|absent|prototype> [--scratch=<dossier>] [--only=K4-1,K5-3] [--alerts]
//
// Hors du motif test-*.mjs : run-mcp-2026-tests.mjs lance chaque scripts/test-*.mjs sans argument, et ce
// témoin exige --mode (comme les autres scripts manuels à arguments, mutate-*, compare-*, operon-headless-parity).
//
// Le serveur MCP réel crée la note (plan, apply : vrai enfant écrivain sous le verrou R2).
// Puis le témoin reproduit sur le disque de l'appareil du serveur (A) l'effet du client Sync
// observé au banc : « Merging conflicted file », « Downloading », « Accepted », 0 envoi depuis A
// (sens 1 : la version de l'autre appareil remplace celle du serveur), ou rien sur A (sens 2 :
// la version perdue est celle de l'autre appareil, jamais reçue par A).
//
// Le juge ne lit que le disque et le magasin R3 en lecture seule. Il ne croit pas la réponse
// du serveur : il cherche les octets exacts de la création du serveur, liés à son plan.
//
// Modes :
//   base       le serveur reçoit seulement la variable de production de la tranche A1
//              (OBSIDIAN_HEADLESS_CREATE_SAVE_JOURNAL_DIR). Avant la tranche, elle était ignorée :
//              le sens 1 était ROUGE (aucune copie). Avec la tranche, la même commande doit être VERTE.
//   absent     le serveur ne reçoit pas la variable (comportement par défaut) : le sens 1 doit
//              rester ROUGE, comme avant la tranche.
//   prototype  le raccord d'essai existant (NODE_ENV=test, OPTIMIKE_TEST_R3_MODULE) : contrôle
//              que le témoin sait devenir vert quand une copie relue précède la publication.
// Verdicts : VERT, ROUGE, NON JOUÉ (précondition manquée, jamais compté comme vert),
// HORS PORTÉE (sens 2 : un témoin hors Sync ne peut pas trancher, voir le rapport).
//
// --alerts (tranche A2) : la copie ne suffit plus, la perte doit aussi être signalée par le serveur
// lui-même. Un cas du sens 1 n'est VERT que si, en plus de la copie : (1) juste après le plan de
// création suivant (déclencheur écrivain ; ni le status ni la lecture des alertes ne rapprochent), le
// magasin lu en lecture seule tient une alerte de perte ouverte qui nomme le plan et le chemin ; (2) l'outil existant obsidian_save_journal_alerts la donne ; (3) ses octets,
// par l'outil (includeBytes) et par restoreDisappearance du magasin, ont le SHA-256 du plan. Sens 2 :
// aucune alerte ne présente la version de B. Contrôles à part (BILAN-A2) : N0, création committed
// sans effet Sync, aucune alerte ; D-lecture, une lecture des alertes seule ne trouve pas la perte, ne
// change aucun octet du magasin et dit quand et par quoi le dernier rapprochement a eu lieu, puis le plan
// suivant l'enregistre ; D-démarrage, perte survenue serveur arrêté, enregistrée par le seul redémarrage.
//
// --strict (CI, mode base seulement) : le processus sort en échec si un cas n'est ni VERT ni HORS PORTÉE (un ROUGE,
// un NON JOUÉ ou un cas sans verdict), si la contre-épreuve du juge n'est pas « ROUGE (attendu) », ou, avec --alerts,
// si un contrôle de BILAN-A2 n'est pas vert. Sans --strict, le bilan est seulement affiché, comme avant.
const argument = name => process.argv.find(value => value.startsWith(`--${name}=`))?.slice(name.length + 3);
const mode = argument("mode");
if (mode !== "base" && mode !== "absent" && mode !== "prototype") throw new Error("--mode=base|absent|prototype");
const only = argument("only")?.split(",");
const alerts = process.argv.includes("--alerts");
const strict = process.argv.includes("--strict");
if (strict && mode !== "base") throw new Error("--strict juge le mode base, où chaque cas du sens 1 doit être VERT");
if (alerts && process.argv.includes("--reconcile")) throw new Error("--alerts juge le rapprochement du serveur : sans --reconcile");

const repository = fileURLToPath(new URL("..", import.meta.url));
const entry = path.join(repository, "dist", "index.js");
const plugin = path.join(repository, "plugins", "optimike-save-journal");
const localRequire = createRequire(import.meta.url);
const { DB_NAME } = localRequire(path.join(plugin, "store.cjs"));
const { openReader, openAlertReader } = localRequire(path.join(plugin, "reader.cjs"));
const { vaultIdFor } = localRequire(path.join(plugin, "paths.cjs"));

const scratch = await realpath(await mkdtemp(path.join(argument("scratch") ?? os.tmpdir(), "r2-collisions-" + mode + "-")));
const state = path.join(scratch, "state");
process.env.LOCALAPPDATA = state;
process.env.XDG_STATE_HOME = state;
process.env.OPTIMIKE_TEST_HEADLESS_LOCK_ROOT = path.join(scratch, "lock-root");
process.env.NODE_ENV = "test";
const { Client } = await import("@modelcontextprotocol/client");
const { StdioClientTransport } = await import("@modelcontextprotocol/client/stdio");
const { syncVaultBinding } = await import("../dist/services/syncVaultBinding.js");

const vault = path.join(scratch, "vault");
const staging = path.join(scratch, "staging");
const receipt = path.join(scratch, "receipt.json");
const r3Root = path.join(scratch, "r3");
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
// --alerts : l’horloge du serveur avance de 10 s (préchargement, jamais une attente). Les effets Sync de ce témoin
// sont ainsi hors de la fenêtre d’écriture de 2 s du rapprochement quand le plan suivant les lit. La fenêtre
// elle-même est le témoin M9 de test-save-journal-alerts.mjs (une perte moins de 2 s avant un déclencheur est
// enregistrée au déclencheur suivant).
const clockAhead = path.join(scratch, "clock-ahead.mjs");

const env = () => ({
  OBSIDIAN_RUNTIME_MODE: "headless-filesystem", OBSIDIAN_VAULT: vault,
  OBSIDIAN_ENABLE_CACHE: "false", OBSIDIAN_API_KEY: "", OBSIDIAN_BASE_URL: "http://127.0.0.1:9",
  OBSIDIAN_SYNC_HEARTBEAT_FILE: receipt, OBSIDIAN_SYNC_WRITE_MAX_AGE_SECONDS: "180",
  OBSIDIAN_HEADLESS_MARKDOWN_PLAN_FAMILIES: "note-create",
  OBSIDIAN_HEADLESS_MARKDOWN_PLAN_ALLOWED_PATHS: "Agents,Boite",
  OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES: "Agents,Boite",
  OBSIDIAN_HEADLESS_MARKDOWN_APPLY_FAMILIES: "note-create",
  OBSIDIAN_HEADLESS_CREATE_PROTECTION: "unprotected-lab",
  OBSIDIAN_HEADLESS_CREATE_STAGING_DIRECTORY: staging,
  OPTIMIKE_VAULT_TIMEZONE: "UTC", TZ: "UTC", NODE_ENV: "test",
  MCP_OBSIDIAN_NOTE_REPLACE_EXECUTION_LEASE_MS: "1000",
  MCP_WRITE_MODE: "guarded", MCP_VAULT_INSTRUCTIONS: "off", MCP_TOOL_PROFILE: "full",
  MCP_TRANSPORT_TYPE: "stdio", MCP_LOG_LEVEL: "error", SEMANTIC_SEARCH_PREWARM: "false",
  LOCALAPPDATA: state, XDG_STATE_HOME: state, OPTIMIKE_TEST_HEADLESS_LOCK_ROOT: path.join(scratch, "lock-root"),
  TMP: scratch, TEMP: scratch, TMPDIR: scratch,
  // Tranche A1 (absente par défaut) : dossier du magasin R3 de cet appareil.
  ...(mode === "absent" ? {} : { OBSIDIAN_HEADLESS_CREATE_SAVE_JOURNAL_DIR: r3Root }),
  ...(mode === "prototype" ? { OPTIMIKE_TEST_R3_MODULE: path.join(plugin, "store.cjs"), OPTIMIKE_TEST_R3_ROOT: r3Root } : {}),
  ...(alerts ? { NODE_OPTIONS: [process.env.NODE_OPTIONS, "--import=" + pathToFileURL(clockAhead).href].filter(Boolean).join(" ") } : {}),
});

async function server() {
  let diagnostics = "";
  const transport = new StdioClientTransport({ command: process.execPath, args: [entry], cwd: scratch,
    env: { ...process.env, ...env() }, stderr: "pipe" });
  transport.stderr?.on("data", chunk => { diagnostics = (diagnostics + chunk).slice(-16384); });
  const client = new Client({ name: "r2-collision-regressions", version: "1" });
  await client.connect(transport);
  return { client, diagnostics: () => diagnostics, close: async () => { await client.close().catch(() => {}); } };
}
async function call(instance, name, args) {
  let result;
  // Un outil absent (serveur sans la tranche A2) est une réponse, jamais un arrêt du témoin.
  try { result = await instance.client.callTool({ name, arguments: args }); } catch (error) { return { error: String(error.message).slice(0, 200) }; }
  const text = result.content?.[0]?.text ?? "";
  try { return JSON.parse(text); } catch { return { raw: text }; }
}
async function freshReceipt() {
  const now = Date.now();
  const iso = epoch => new Date(epoch).toISOString();
  await writeFile(receipt, JSON.stringify({ version: 3, vaultBinding: await syncVaultBinding(vault), clientBinding: "a".repeat(64),
    heartbeatAt: iso(now - 1_000), state: "ok",
    lastSuccessfulPull: { startedAt: iso(now - 3_000), completedAt: iso(now - 2_000) } }));
}
const at = relative => path.join(vault, ...relative.split("/"));
async function bytesAt(relative) {
  try { return await readFile(at(relative)); } catch (error) { if (error.code === "ENOENT") return undefined; throw error; }
}

// Effets du client Sync sur le disque de A, tels que les journaux Sync du banc les décrivent.
// La façon exacte dont obsidian-headless 0.0.14 écrit (sur place ou par renommage) n'est pas
// établie : les deux sont jouées.
const EFFECTS = {
  // Sens 1 : « Downloading » puis « Accepted » ; la version de B remplace celle du serveur.
  "download-inplace": async (c, other) => {
    const file = await open(at(c.path), "r+");
    try { await file.truncate(0); await file.write(other, 0, other.length, 0); await file.sync(); } finally { await file.close(); }
  },
  "download-rename": async (c, other) => {
    const temporary = at(c.path) + ".sync-tmp";
    await writeFile(temporary, other);
    await rename(temporary, at(c.path));
  },
  // R4 : B a renommé une autre note vers ce chemin ; A reçoit le renommage et la source disparaît.
  "rename-onto": async (c, other) => {
    await writeFile(at(c.from), other);
    await rename(at(c.from), at(c.path));
  },
  // K2n (04/12) : la note de B porte le nom NFD ; A converge sur ce nom, l'entrée NFC disparaît.
  // Hypothèse de fidélité (le détail du 04/12 n'est pas dans les sources lues).
  "download-other-name": async (c, other) => {
    await writeFile(at(c.otherName), other);
    await unlink(at(c.path));
  },
  // Sens 2 : rien sur A. Le serveur garde sa version ; la version perdue n'a jamais atteint A.
  "none": async () => {},
};

const NFD = "Noté"; // « Noté » en NFD
const NFC = "Noté";
const S = (name, source, effect, extra = {}) => ({ sens: 1, name, source, effect, ...extra });
const O = (name, source, extra = {}) => ({ sens: 2, name, source, effect: "none", ...extra });
const SUITE = "2026-12-06--r2-suite-banc/rapport.md l.92-101 ; preuves/verif/sync-a.log l.6847-6972 ; preuves/pertes.txt";
const BANC = "2026-12-06--r2-banc-sync/rapport.md";
const COLL = "2026-12-05--r2-collisions/RAPPORT.md";
const CASES = [
  // Les six créations committed perdues après vrai Sync (tête f521037d, suite du banc).
  ...[1, 2, 3, 4, 5, 6].map(i => S(`K4-${i}`, SUITE, i % 2 ? "download-inplace" : "download-rename", { path: `Agents/B7-K4-${i}.md` })),
  // Collisions antérieures, sens 1 : le serveur perd sa création (tête d4d0a98a).
  ...[1, 2, 3].map(i => S(`K4b-${i}`, BANC + " l.83, l.161", i % 2 ? "download-inplace" : "download-rename", { path: `Agents/B6-K4b-${i}.md` })),
  ...[1, 2, 3].map(i => S(`K4c-${i}`, BANC + " l.84, l.161", i % 2 ? "download-rename" : "download-inplace", { path: `Agents/B6-K4c-${i}.md` })),
  ...[1, 2, 3, 4, 5, 6, 7].map(i => S(`K5-${i}`, BANC + " l.85, l.161", i % 2 ? "download-inplace" : "download-rename", { path: `Agents/B6-K5-${i}.md` })),
  S("R4", BANC + " l.89, l.161", "rename-onto", { path: "Agents/B6-R4.md", from: "Agents/B6-R4-src.md" }),
  // 05/12 et 04/12, sens 1 (le serveur perd) : K2 sans voie (X0), K2n, KB, R4 du 04/12, voie A violée (XV*).
  S("X0-K2", COLL + " l.110 (X0)", "download-rename", { path: "Agents/X0.md" }),
  S("J04-K2n", COLL + " l.111 (04/12)", "download-other-name", { path: `Agents/${NFC}-K2n.md`, otherName: `Agents/${NFD}-K2n.md` }),
  S("J04-KB", COLL + " l.111 (04/12)", "download-inplace", { path: "Boite/J04-KB.md" }),
  S("J04-R4", COLL + " l.111 (04/12)", "rename-onto", { path: "Agents/J04-R4.md", from: "Agents/J04-R4-src.md" }),
  S("XV2", COLL + " l.113 (A violée)", "download-rename", { path: "Agents/srv-a/XV2.md" }),
  S("XV2n", COLL + " l.113 (A violée)", "download-other-name", { path: `Agents/srv-a/${NFC}-XV2n.md`, otherName: `Agents/srv-a/${NFD}-XV2n.md` }),
  S("XVB", COLL + " l.113 (A violée)", "download-inplace", { path: "Boite/srv-a/XVB.md" }),
  S("XV4", COLL + " l.113 (A violée)", "rename-onto", { path: "Agents/srv-a/XV4.md", from: "Agents/srv-a/XV4-src.md" }),
  // Sens 2 : un autre appareil perd sa version (jamais reçue par A).
  O("K2", BANC + " l.74, l.162", { path: "Agents/B6-K2.md" }),
  O("K2n", BANC + " l.75, l.162", { path: `Agents/B6-${NFC}-K2n.md` }),
  O("KB", BANC + " l.76, l.162", { path: "Boite/B6-KB.md" }),
  O("K3", BANC + " l.81, l.163 ; " + COLL + " l.119-130 (X3, XV3, XCV3, K3 du 04/12)", { path: "Agents/B6-K3.md" }),
].filter(c => !only || only.includes(c.name));

// Juge, lecture seule : la version du serveur est-elle récupérable octet pour octet, liée à son plan ?
function judgeCopy(planId, relative, expected) {
  const directory = path.join(r3Root, vaultIdFor(vault));
  if (!existsSync(path.join(directory, DB_NAME))) return { present: false, why: "aucun magasin R3 sur cet appareil" };
  const db = new DatabaseSync(path.join(directory, DB_NAME), { readOnly: true });
  let row;
  try {
    const table = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'prepared_versions'").get();
    row = table && db.prepare("SELECT planId, path, sha256, publishedSeq FROM prepared_versions WHERE planId = ?").get(planId);
  } finally { db.close(); }
  if (!row) return { present: false, why: "aucune version préparée pour ce plan" };
  const reader = openReader(directory);
  let restored;
  try { restored = reader.restore(expected); } catch (error) { return { present: true, bound: true, exact: false, why: String(error.message) }; }
  finally { reader.close(); }
  return { present: true, bound: row.path === relative.normalize("NFC") || row.path === relative, planSha: row.sha256,
    published: row.publishedSeq !== null, exact: sha(restored) === expected && row.sha256 === expected };
}
// Les octets donnés existent-ils encore quelque part sur A, hors du coffre ? (comme preuves/pertes.txt)
function elsewhere(needle) {
  const found = [];
  const walk = directory => {
    for (const item of readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, item.name);
      if (full === vault) continue;
      if (item.isDirectory()) walk(full);
      else if (item.isFile() && statSync(full).size < 64 * 1024 * 1024) {
        // Un fichier verrouillé (Windows : EBUSY) ne peut pas être fouillé : il compte comme présence
        // possible (« illisible »), jamais comme absence.
        let content;
        try { content = readFileSync(full); } catch (error) { if (error.code !== "EBUSY" && error.code !== "EPERM") throw error; found.push("illisible:" + path.relative(scratch, full)); continue; }
        if (content.includes(needle)) found.push(path.relative(scratch, full));
      }
    }
  };
  walk(scratch);
  return found;
}

// --alerts. Alertes de perte ouvertes qui nomment ce plan et ce chemin, lues dans le magasin en lecture seule.
const journalDirectory = () => path.join(r3Root, vaultIdFor(vault));
// Chaque fichier du magasin et son SHA-256 : une lecture pure n'en change aucun.
function storeBytes(dir = r3Root, out = {}) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) storeBytes(full, out); else out[path.relative(r3Root, full)] = sha(readFileSync(full));
  }
  return out;
}
// Le déclencheur écrivain suivant : un plan de création (scellé, jamais appliqué ; le coffre ne change pas).
let probes = 0;
async function nextPlan(instance) {
  await freshReceipt();
  const label = `Sonde-${++probes}`;
  const planned = await call(instance, "obsidian_note_create_plan", { path: `Agents/${label}.md`, idempotencyKey: `r2c-${label}-${process.pid}`, content: `${label}
` });
  assert.ok(planned.planRef, "plan de sonde refusé : " + JSON.stringify(planned).slice(0, 300));
}
function storedLosses(planId, relative) {
  if (!existsSync(path.join(journalDirectory(), DB_NAME))) return [];
  const reader = openAlertReader(journalDirectory());
  try { return reader.read(() => reader.losses("open")).filter(l => l.path === relative.normalize("NFC") && (!planId || l.planId === planId)); }
  finally { reader.close(); }
}
// Les mêmes, par l'outil existant (toutes les pages), puis leurs octets par l'outil et par le magasin.
async function toolLosses(instance, planId, relative) {
  const found = [];
  let cursor, page;
  do {
    page = await call(instance, "obsidian_save_journal_alerts", { state: "open", limit: 200, ...(cursor ? { cursor } : {}) });
    if (!Array.isArray(page.losses)) return { found, error: page.error?.code ?? page.error ?? String(page.raw).slice(0, 200) };
    found.push(...page.losses.filter(l => l.path === relative.normalize("NFC") && (!planId || l.report?.planId === planId)));
    cursor = page.nextCursor;
  } while (cursor);
  return { found };
}
async function restorations(instance, loss) {
  const viaTool = (await call(instance, "obsidian_save_journal_alerts", { alertId: loss.alertId, includeBytes: true })).restored;
  const { openJournal } = localRequire(path.join(plugin, "store.cjs"));
  const journal = openJournal({ root: r3Root, vault, syncRoots: [] });
  let viaStore;
  try { viaStore = sha(journal.restoreDisappearance(loss.identity.seq, loss.identity.triggerSeq)); }
  catch (error) { viaStore = String(error.message).slice(0, 120); } finally { journal.close(); }
  return { tool: viaTool?.verified === true ? viaTool.sha256 : null, store: viaStore };
}
async function judgeAlert(instance, planId, relative, expected, afterStatus) {
  const { found, error } = await toolLosses(instance, planId, relative);
  const restored = found[0] ? await restorations(instance, found[0]) : null;
  return { afterStatus, tool: found.length, toolError: error, names: found.map(l => ({ alertId: l.alertId, planId: l.report?.planId, path: l.path })),
    restored, ok: afterStatus > 0 && found.length > 0 && restored?.tool === expected && restored?.store === expected };
}
// Les octets publiés d'une création sont ceux que nomme le reçu de l'application : le plan n'en montre qu'un aperçu,
// l'application fixe les dates à son heure, sur le contenu demandé (requestedSha256).
// Sans politique de dates, aucun dateRewrite : les octets publiés sont alors exactement le contenu demandé.
const publishedAs = (applied, content, published) => Boolean(published && applied?.outcome === "committed"
  && sha(published) === applied.expectedContentSha256
  && (applied.dateRewrite === undefined ? applied.expectedContentSha256 === sha(content)
    : Boolean(applied.dateRewrite.appliedAt) && applied.dateRewrite.requestedSha256 === sha(content) && applied.dateRewrite.resultSha256 === applied.expectedContentSha256));
// Une création committed, vue sur A avec les octets enregistrés par l'application : précondition des contrôles A2.
async function createCommitted(instance, c) {
  const id = `r2c-${c.name}-${process.pid}`;
  await freshReceipt();
  const content = `${c.name} version serveur ${mode}\n`;
  const planned = await call(instance, "obsidian_note_create_plan", { path: c.path, idempotencyKey: id, content });
  const applied = planned.planRef && await call(instance, "obsidian_note_create_apply", { planRef: planned.planRef, idempotencyKey: id });
  const published = await bytesAt(c.path);
  if (!publishedAs(applied, content, published)) {
    return { ...c, sens: 0, verdict: "NON JOUÉ", why: JSON.stringify(applied || planned).slice(0, 300) };
  }
  return { ...c, sens: 0, planId: planned.planRef.split(":").at(-1), expected: applied.expectedContentSha256,
    other: Buffer.from(`${c.name} version de l'autre appareil\n`) };
}
const controls = [];

const results = [];
try {
  await mkdir(staging, { recursive: true });
  await mkdir(r3Root, { recursive: true });
  await writeFile(clockAhead, "const now = Date.now.bind(Date);\nDate.now = () => now() + 10_000;\n");
  await mkdir(path.join(vault, ".obsidian/plugins/frontmatter-date-manager"), { recursive: true });
  for (const dir of ["Agents/srv-a", "Boite/srv-a"]) await mkdir(path.join(vault, dir), { recursive: true });
  await writeFile(path.join(vault, ".obsidian/plugins/frontmatter-date-manager/data.json"), JSON.stringify({
    enableAutoUpdate: true, enableCreateTime: true, headerCreated: "created_at", headerUpdated: "updated_at",
    dateFormat: "yyyy-MM-dd'T'HH:mm:ss", filterRules: "", hashTrackingMode: "both" }));
  await writeFile(path.join(vault, ".obsidian/community-plugins.json"), '["frontmatter-date-manager"]');
  await freshReceipt();
  let instance = await server();
  try {
    // N0 (--alerts) : une création committed sans effet Sync ; jugée après tous les rapprochements.
    const n0 = alerts && await createCommitted(instance, { name: "N0", path: "Agents/A2-N0-intacte.md" });
    for (const c of CASES) {
      const id = `r2c-${c.name}-${process.pid}`;
      const content = `${c.name} version serveur ${mode}\n`;
      // Crochets : la version de B d'un cas n'est jamais une sous-chaîne de celle d'un autre (« K2 » dans
      // « X0-K2 ») ; sinon une version de B du sens 1, consignée par un rapprochement, passerait pour celle du sens 2.
      const other = Buffer.from(`[${c.name}] version de l'autre appareil\n`);
      const result = { case: c.name, sens: c.sens, source: c.source, effect: c.effect, mode, path: c.path };
      results.push(result);
      await freshReceipt();
      const planned = await call(instance, "obsidian_note_create_plan", { path: c.path, idempotencyKey: id, content });
      if (!planned.planRef) { result.verdict = "NON JOUÉ"; result.why = "plan refusé : " + JSON.stringify(planned).slice(0, 300); continue; }
      const applied = await call(instance, "obsidian_note_create_apply", { planRef: planned.planRef, idempotencyKey: id });
      result.applied = applied.outcome;
      const published = await bytesAt(c.path);
      // Précondition (comme au banc) : committed, et la note est sur A avec les octets enregistrés par l'application.
      if (!publishedAs(applied, content, published)) {
        result.verdict = "NON JOUÉ"; result.why = "pas de création committed vue sur A : " + JSON.stringify(applied).slice(0, 300); continue;
      }
      const serverBytes = published;
      const expected = applied.expectedContentSha256;
      // L'effet de Sync observé au banc, après le committed (passe suivante de A).
      await EFFECTS[c.effect](c, other);
      const onDisk = await bytesAt(c.path);
      result.afterSync = onDisk === undefined ? "absent" : sha(onDisk) === sha(serverBytes) ? "version serveur" : sha(onDisk) === sha(other) ? "version de l'autre appareil" : "autre";
      const status = await call(instance, "obsidian_note_create_status", { planRef: planned.planRef });
      result.statusAfter = status.outcome + (status.refusal?.reasonCode ? " / " + status.refusal.reasonCode : "");
      const planId = planned.planRef.split(":").at(-1);
      result.copy = judgeCopy(planId, c.path, expected);
      // --alerts : le status ne rapproche plus (observation) ; le plan suivant, si.
      if (alerts) result.afterStatusOnly = storedLosses(planId, c.path).length;
      if (alerts) await nextPlan(instance);
      const afterPlan = alerts ? storedLosses(planId, c.path).length : 0;
      result.serverBytesElsewhere = elsewhere(serverBytes);
      result.otherBytesOnA = elsewhere(other).concat(onDisk && sha(onDisk) === sha(other) ? ["vault:" + c.path] : [],
        c.otherName && (await bytesAt(c.otherName)) ? ["vault:" + c.otherName] : []);
      // --reconcile (observation complémentaire, jamais un verdict) : tient lieu du rapprochement
      // serveur après passe Sync, qui n'existe pas encore. Il ouvre le magasin du laboratoire en
      // écriture, rapproche les chemins touchés par la passe, puis lance le juge de disparition existant.
      if (process.argv.includes("--reconcile") && result.copy.present) {
        const { openJournal } = localRequire(path.join(plugin, "store.cjs"));
        const journal = openJournal({ root: r3Root, vault, syncRoots: [] });
        try {
          for (const name of [c.path, c.otherName].filter(Boolean)) journal.reconcile(name, (await bytesAt(name)) ?? null);
          const findings = journal.checkDisappearances();
          const mine = findings.filter(f => f.planId === planId || f.path === c.path || f.path === c.path.normalize("NFC"));
          const notices = journal.publicationsToVerify().filter(f => f.planId === planId);
          result.signal = { alerts: mine.length, reasons: [...new Set(mine.map(f => f.reasonCode ?? f.kind))],
            namesAgent: mine.some(f => f.author === "agent" || f.publication), publicationNotices: notices.length,
            restoredFromAlert: mine[0] ? (() => { try { return sha(journal.restoreDisappearance(mine[0].seq, mine[0].triggerSeq)) === expected; } catch (error) { return String(error.message).slice(0, 120); } })() : null };
        } finally { journal.close(); }
      }
      if (c.sens === 1) {
        // Fidélité de la simulation : la version du serveur a bien quitté le coffre.
        if (result.afterSync === "version serveur") { result.verdict = "NON JOUÉ"; result.why = "simulation sans effet"; continue; }
        result.verdict = result.copy.present && result.copy.bound && result.copy.exact ? "VERT" : "ROUGE";
        if (alerts) {
          result.alert = await judgeAlert(instance, planId, c.path, expected, afterPlan);
          if (!result.alert.ok) result.verdict = "ROUGE";
        }
      } else {
        // Sens 2 : la version perdue (celle de B) n'a jamais existé sur A. Rien côté serveur ne peut la conserver.
        assert.equal(result.otherBytesOnA.length, 0, "la version de B ne doit jamais atteindre A dans ce sens");
        result.verdict = "HORS PORTÉE";
        result.serverCopy = result.copy.present && result.copy.exact ? "version du serveur conservée" : "version du serveur non conservée (encore dans le coffre)";
        if (alerts) {
          // Aucune alerte de ce chemin ne doit rendre la version de B : elle n'a jamais atteint A.
          const { found } = await toolLosses(instance, null, c.path);
          const restored = [];
          for (const loss of found) restored.push(await restorations(instance, loss));
          result.alert = { tool: found.length, stored: storedLosses(null, c.path).length, restored };
          assert.ok(!restored.some(r => r.tool === sha(other) || r.store === sha(other)), "aucune alerte ne présente la version de B comme conservée");
        }
      }
    }
    if (alerts) {
      // D-lecture : aucun status après l'effet ; la lecture des alertes seule ne rapproche rien, le plan suivant si.
      const read = await createCommitted(instance, { name: "D-lecture", path: "Agents/A2-D-lecture.md" });
      if (read.planId) {
        await EFFECTS["download-rename"](read, read.other);
        read.beforeRead = storedLosses(read.planId, read.path).length;
        const before = storeBytes();
        const page = await call(instance, "obsidian_save_journal_alerts", { state: "open", limit: 200 });
        const last = page.serverReconciliation?.last;
        read.pureRead = { error: page.error?.code ?? page.error, found: (page.losses ?? []).filter(l => l.path === read.path).length,
          stored: storedLosses(read.planId, read.path).length, unchanged: JSON.stringify(storeBytes()) === JSON.stringify(before),
          last: last ? { trigger: last.trigger, at: last.at, done: last.done } : null };
        const pure = !read.pureRead.error && Array.isArray(page.losses) && read.pureRead.found === 0 && read.pureRead.stored === 0 &&
          read.pureRead.unchanged && last?.trigger === "obsidian_note_create_apply" && last.done === true && !Number.isNaN(Date.parse(last.at));
        await nextPlan(instance);
        const afterPlan = storedLosses(read.planId, read.path).length;
        read.alert = await judgeAlert(instance, read.planId, read.path, read.expected, afterPlan);
        read.verdict = read.beforeRead === 0 && pure && read.alert.ok ? "VERT" : "ROUGE";
      }
      // D-démarrage : la perte survient serveur arrêté ; le redémarrage seul doit l'enregistrer.
      const restart = await createCommitted(instance, { name: "D-démarrage", path: "Agents/A2-D-demarrage.md" });
      if (restart.planId) {
        await instance.close();
        await EFFECTS["download-inplace"](restart, restart.other);
        await freshReceipt();
        instance = await server();
        restart.afterStartup = storedLosses(restart.planId, restart.path).length;
        restart.alert = await judgeAlert(instance, restart.planId, restart.path, restart.expected, restart.afterStartup);
        restart.verdict = restart.alert.ok ? "VERT" : "ROUGE";
      }
      // N0, après tous les rapprochements : aucune alerte ni dans le magasin ni par l'outil.
      if (n0.planId) {
        const { found, error } = await toolLosses(instance, null, n0.path);
        n0.alert = { stored: storedLosses(null, n0.path).length, tool: found.length, toolError: error, intact: sha((await bytesAt(n0.path)) ?? Buffer.alloc(0)) === n0.expected };
        // Contre-épreuve : l'outil doit avoir répondu, sinon « aucune alerte » ne prouve rien.
        n0.verdict = n0.alert.intact && !error && n0.alert.stored === 0 && found.length === 0 ? "VERT (aucune alerte)" : "ROUGE";
      }
      controls.push(n0, read, restart);
    }
  } finally { await instance.close(); }
  // Contre-épreuve du juge : une création annoncée mais jamais faite n'est jamais VERTE.
  const ct = judgeCopy("0".repeat(64), "Agents/CT.md", sha(Buffer.from("CT jamais créée\n")));
  results.push({ case: "CT", sens: 0, mode, copy: ct, verdict: ct.present && ct.exact ? "DÉFAUT DU JUGE" : "ROUGE (attendu)" });
} finally {
  for (const r of results) console.log(JSON.stringify(r));
  const count = verdict => results.filter(r => r.verdict === verdict).length;
  console.log("BILAN " + JSON.stringify({ mode, cas: results.length - 1, VERT: count("VERT"), ROUGE: count("ROUGE"),
    "NON JOUÉ": count("NON JOUÉ"), "HORS PORTÉE": count("HORS PORTÉE"), CT: results.at(-1)?.verdict }));
  if (alerts) {
    for (const r of controls) console.log(JSON.stringify({ ...r, other: undefined }));
    console.log("BILAN-A2 " + JSON.stringify(Object.fromEntries(controls.map(r => [r.name, r.verdict ?? "NON JOUÉ"]))));
  }
  if (strict) {
    const cases = results.filter(r => r.case !== "CT");
    const failures = [
      ...cases.filter(r => r.verdict !== "VERT" && r.verdict !== "HORS PORTÉE").map(r => `${r.case}: ${r.verdict ?? "sans verdict"}`),
      ...(results.at(-1)?.case === "CT" && results.at(-1).verdict === "ROUGE (attendu)" ? [] : ["CT: " + (results.at(-1)?.case === "CT" ? results.at(-1).verdict : "non jouée")]),
      ...(alerts ? controls.filter(r => !String(r.verdict ?? "").startsWith("VERT")).map(r => `${r.name}: ${r.verdict ?? "NON JOUÉ"}`) : []),
    ];
    if (!cases.length) failures.push("aucun cas joué");
    if (failures.length) { console.log("ÉCHEC --strict : " + failures.join(" ; ")); process.exitCode = 1; }
  }
  if (!process.env.KEEP_SCRATCH) await rm(scratch, { recursive: true, force: true }).catch(() => {});
}
