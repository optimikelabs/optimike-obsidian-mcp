// Concurrent applies of one sealed plan (note-replace or note-create), against the built server (dist), in one
// process: one runtime (a resend while the first apply is in flight) or two runtimes on the same state (two server
// instances). Breakpoints hold the real planner at chosen steps. Run by scripts/test-headless-dates-at-apply.mjs
// (Linux: the atomic exchange); prints one line `RESULT <json>` that the test asserts.
// usage: node scripts/headless-apply-race.mjs <scenario> <scratch directory>
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const [scenario, scratch] = process.argv.slice(2);
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const vault = path.join(scratch, "vault"), state = path.join(scratch, "state"), saveJournal = path.join(scratch, "save-journal");
const receipt = path.join(scratch, "receipt.json"), staging = path.join(scratch, "staging");
Object.assign(process.env, {
  OBSIDIAN_RUNTIME_MODE: "headless-filesystem", OBSIDIAN_VAULT: vault, OBSIDIAN_ENABLE_CACHE: "false", OBSIDIAN_API_KEY: "",
  OBSIDIAN_BASE_URL: "http://127.0.0.1:9", OBSIDIAN_SYNC_HEARTBEAT_FILE: receipt, OBSIDIAN_SYNC_WRITE_MAX_AGE_SECONDS: "180",
  OBSIDIAN_HEADLESS_MARKDOWN_PLAN_FAMILIES: "note-replace,note-create", OBSIDIAN_HEADLESS_MARKDOWN_PLAN_ALLOWED_PATHS: "Allowed",
  OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES: "Allowed", OBSIDIAN_HEADLESS_MARKDOWN_APPLY_FAMILIES: "note-replace,note-create",
  OBSIDIAN_HEADLESS_CREATE_PROTECTION: "unprotected-lab", OBSIDIAN_HEADLESS_CREATE_STAGING_DIRECTORY: staging,
  OBSIDIAN_HEADLESS_CREATE_SAVE_JOURNAL_DIR: saveJournal, OPTIMIKE_VAULT_TIMEZONE: "UTC", TZ: "UTC", NODE_ENV: "test",
  MCP_WRITE_MODE: "guarded", MCP_VAULT_INSTRUCTIONS: "off", MCP_TOOL_PROFILE: "full", MCP_LOG_LEVEL: "error",
  LOCALAPPDATA: state, XDG_STATE_HOME: state, OPTIMIKE_TEST_HEADLESS_LOCK_ROOT: path.join(scratch, "lock-root"),
});
const dist = file => import(path.join(repo, "dist", file));
const { vaultIdentity } = await dist("services/operations/filesystemVaultIdentity.js");
const { syncVaultBinding } = await dist("services/syncVaultBinding.js");
const fdm = { enableAutoUpdate: true, enableCreateTime: true, headerCreated: "created_at", headerUpdated: "updated_at",
  dateFormat: "yyyy-MM-dd'T'HH:mm:ss", filterRules: "", hashTrackingMode: "body", minSecondsBetweenSaves: 5,
  enableContentHashCheck: true, trackExcalidraw: true };
await mkdir(path.join(vault, "Allowed"), { recursive: true });
await mkdir(path.join(vault, ".obsidian/plugins/frontmatter-date-manager"), { recursive: true });
await writeFile(path.join(vault, ".obsidian/plugins/frontmatter-date-manager/data.json"), JSON.stringify(fdm));
await writeFile(path.join(vault, ".obsidian/community-plugins.json"), '["frontmatter-date-manager"]');
await writeFile(path.join(vault, ".optimike-headless-test-vault"), vaultIdentity(vault) + "\n");
await mkdir(staging, { recursive: true });
await mkdir(saveJournal, { recursive: true });
const iso = epoch => new Date(epoch).toISOString();
const freshReceipt = async () => {
  const now = Date.now();
  await writeFile(receipt, JSON.stringify({ version: 3, vaultBinding: await syncVaultBinding(vault), clientBinding: "a".repeat(64),
    heartbeatAt: iso(now - 1000), state: "ok", lastSuccessfulPull: { startedAt: iso(now - 3000), completedAt: iso(now - 2000) } }));
};
await freshReceipt();
const { createGovernedNoteReplaceRuntime } = await dist("mcp-server/tools/governedNoteReplaceTools/runtime.js");
const open = async () => {
  const runtime = createGovernedNoteReplaceRuntime(undefined);
  await runtime.checkStartup();
  return { runtime, journal: runtime.journal, planner: runtime.adapter.options.headlessPlanner, replace: runtime.adapter, create: runtime.noteCreate };
};
const { openJournal } = createRequire(import.meta.url)(path.join(repo, "plugins", "optimike-save-journal", "store.cjs"));
const saved = fn => { const j = openJournal({ root: saveJournal, vault, syncRoots: [] }); try { return fn(j); } finally { j.close(); } };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Hold the first call of planner[method] whose arguments match, until opened. */
function hold(planner, method, matches) {
  let hit, release, used = false;
  const reached = new Promise(resolve => { hit = resolve; });
  const opened = new Promise(resolve => { release = resolve; });
  const real = planner[method].bind(planner);
  planner[method] = async (...args) => {
    if (!used && matches(...args)) { used = true; hit(); await opened; }
    return real(...args);
  };
  return { reached, open: release, get used() { return used; } };
}
/** A dated attempt as the planner's admission check sees it (the plan, before the worker's command). */
const dated = attempt => plan => plan?.headlessDates !== undefined && (plan.headlessDates.attempt ?? 0) === attempt;
/** The n-th admission check of a plan dated with attempt 0. */
const datedCall = n => { let seen = 0; return plan => dated(0)(plan) && ++seen === n; };
/** The lease of runtime `a` lapses while it is still running (a stalled server): another runtime may then retire. */
const lapse = a => {
  a.journal.renewExecutionLease = () => {};
  a.journal.db.prepare("DELETE FROM obsidian_note_replace_runtime_leases WHERE instance_id = ?").run(a.journal.executionOwner.instanceId);
};
const answer = r => r && { outcome: r.outcome ?? null, status: r.status ?? null, reasonCode: r.refusal?.reasonCode ?? null,
  mutationMayHaveApplied: r.refusal?.mutationMayHaveApplied ?? null, resultSha256: r.dateRewrite?.resultSha256 ?? null };
const settle = promise => promise.then(answer, error => ({ threw: error?.details?.reasonCode ?? error?.message ?? String(error) }));

const before = "---\ncreated_at: 2026-01-01T00:00:00\nupdated_at: 2026-01-02T00:00:00\ntitle: Before\n---\nBefore.\n";
const next = "---\ncreated_at: 2026-01-01T00:00:00\nupdated_at: 2026-01-02T00:00:00\ntitle: After\n---\nAfter.\n";
const created = "---\ntitle: New\n---\nCreated.\n";

async function planOf(a, family, relative) {
  const key = relative;
  if (family === "replace") {
    await writeFile(path.join(vault, relative), before);
    return (await a.replace.plan({ path: relative, idempotencyKey: key, nextContent: next, expectedBeforeSha256: sha(before) })).planRef;
  }
  return (await a.create.plan({ path: relative, idempotencyKey: key, content: created })).planRef;
}

/** The end state once the plan is settled by status (and recover for a replacement), with every answer seen. */
async function outcome(a, family, relative, ref, answers) {
  const id = ref.split(":").at(-1);
  await freshReceipt();
  answers.status = await settle(a[family].status(ref));
  if (family === "replace" && a.journal.get(id).status === "outcome_unknown") answers.recover = await settle(a.replace.recover(ref, relative));
  const plan = a.journal.get(id);
  let disk = null;
  try { disk = await readFile(path.join(vault, relative), "utf8"); } catch { /* absent */ }
  const toVerify = saved(j => j.publicationsToVerify().filter(item => item.planId.split("~")[0] === id).map(item => item.planId));
  return { status: plan.status, failure: plan.failure ?? null, attempt: plan.headlessDates?.attempt ?? 0,
    diskSha256: disk === null ? null : sha(disk), planSha256: plan.afterSha256, untouched: family === "replace" ? disk === before : disk === null,
    toVerify, answers };
}

/** A resend while the first apply is held after dating its attempt; the resend is held after dating the next one, if
 * it does. Then the first goes on, then the resend. `lapsed`: the first runtime's lease lapses before the resend. */
async function resend(family, runtimes, { lapsed = false } = {}) {
  const a = await open(), b = runtimes === 2 ? await open() : a;
  const relative = `Allowed/Race-${family}-${runtimes}-${lapsed ? "lapsed" : "live"}.md`;
  const ref = await planOf(a, family, relative);
  const check = family === "replace" ? "replacementCommand" : "creationCommand";
  const first = hold(a.planner, check, dated(0));
  const second = hold(b.planner, check, dated(1));
  const A = settle(a[family].apply(ref, relative));
  await first.reached;
  if (lapsed) lapse(a);
  const B = settle(b[family].apply(ref, relative));
  await Promise.race([second.reached, B, sleep(500)]);
  first.open();
  const answers = { first: await A };
  second.open();
  answers.resend = await B;
  return outcome(a, family, relative, ref, answers);
}

/** A resend that reads the plan planned while the first apply is held after dating, then is held itself while the
 * first is admitted and reaches its worker; the resend goes on (from its older read), then the worker. */
async function stale(family) {
  const a = await open();
  const relative = `Allowed/Stale-${family}.md`;
  const ref = await planOf(a, family, relative);
  const check = family === "replace" ? "replacementCommand" : "creationCommand";
  const first = hold(a.planner, check, datedCall(1));
  const second = hold(a.planner, check, datedCall(2));
  const worker = hold(a.planner, family === "replace" ? "replaceNote" : "createNote", () => true);
  const A = settle(a[family].apply(ref, relative));
  await first.reached;
  const B = settle(a[family].apply(ref, relative));
  await Promise.race([second.reached, B, sleep(500)]);
  first.open();
  await Promise.race([worker.reached, A]);
  second.open();
  await Promise.race([B, sleep(500)]);
  worker.open();
  const answers = { first: await A, resend: await B };
  return outcome(a, family, relative, ref, answers);
}

/** Pairs of applies of fresh plans, the resend sent 0 to 60 ms after the first, without breakpoints. */
async function natural(runtimes) {
  const a = await open(), b = runtimes === 2 ? await open() : a;
  const counts = {};
  for (let i = 0; i < 30; i++) {
    const relative = `Allowed/Natural-${runtimes}-${i}.md`;
    await freshReceipt();
    const ref = await planOf(a, "replace", relative);
    const A = settle(a.replace.apply(ref, relative));
    await sleep((i * 7) % 60);
    const B = settle(b.replace.apply(ref, relative));
    await Promise.all([A, B]);
    // The resend answered while the first was in flight: it is sent again, as its answer says, once that one is done.
    if ((await B).reasonCode === "headless_apply_in_progress_retry") await settle(b.replace.apply(ref, relative));
    const end = await outcome(a, "replace", relative, ref, {});
    const kind = `${end.status}|${end.untouched ? "untouched" : end.diskSha256 === end.planSha256 ? "disk=plan" : "disk!=plan"}`;
    counts[kind] = (counts[kind] ?? 0) + 1;
  }
  return { counts };
}

const scenarios = {
  "replace-same": () => resend("replace", 1),
  "replace-live": () => resend("replace", 2),
  "replace-lapsed": () => resend("replace", 2, { lapsed: true }),
  "replace-stale": () => stale("replace"),
  "create-same": () => resend("create", 1),
  "create-live": () => resend("create", 2),
  "create-lapsed": () => resend("create", 2, { lapsed: true }),
  "create-stale": () => stale("create"),
  "natural-same": () => natural(1),
  "natural-live": () => natural(2),
};
const result = await Promise.race([scenarios[scenario](), sleep(120_000).then(() => ({ timedOut: true }))]);
console.log("RESULT " + JSON.stringify(result));
process.exit(0);
