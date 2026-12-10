// Concurrent applies of one sealed plan (note-replace or note-create), against the built server (dist), in one
// process: one runtime (a resend while the first apply is in flight) or two runtimes on the same state (two server
// instances). Breakpoints hold the real planner at chosen steps. Run by scripts/test-headless-dates-at-apply.mjs
// (Linux: the atomic exchange); prints one line `RESULT <json>` that the test asserts.
// usage: node scripts/headless-apply-race.mjs <scenario> <scratch directory>
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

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
const dist = file => import(pathToFileURL(path.join(repo, "dist", file)).href);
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

/** Hold the first call of planner[method] whose arguments match, until opened; `reached` gives those arguments. */
function hold(planner, method, matches) {
  let hit, release, used = false;
  const reached = new Promise(resolve => { hit = resolve; });
  const opened = new Promise(resolve => { release = resolve; });
  const real = planner[method].bind(planner);
  planner[method] = async (...args) => {
    if (!used && matches(...args)) { used = true; hit(args); await opened; }
    return real(...args);
  };
  return { reached, open: release, get used() { return used; } };
}
/** A watchdog that only fails a hung step (docs/testing.md, rule 6): it never orders events. */
const watch = (promise, step, ms = 60_000) => {
  let timer;
  const hung = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`hung: ${step}`)), ms); });
  return Promise.race([promise, hung]).finally(() => clearTimeout(timer));
};
/** `event` must happen before `other` settles: otherwise the scenario did not exercise the order it names, and fails. */
const ahead = (event, other, step) => watch(Promise.race([event,
  other.then(value => { throw new Error(`not exercised: ${step} (answered first: ${JSON.stringify(value)})`); })]), step);
/** A slow runner, simulated: the resend starts this many ms late. The witnesses must hold whatever the value. */
const lateBy = Number(process.env.OPTIMIKE_TEST_RACE_RESEND_DELAY_MS ?? 0);
const late = start => (lateBy > 0 ? new Promise(resolve => setTimeout(resolve, lateBy)).then(start) : start());
/** The plan's revision in the journal, to prove which decision moved it. */
const revision = (a, id) => JSON.stringify(a.journal.get(id));
/** The n-th admission check of the plan (the planner's command, before the plan is admitted and before any date). */
const nth = n => { let seen = 0; return () => ++seen === n; };
/** The lease of runtime `a` lapses while it is still running (a stalled server): another runtime may then retire. */
const lapse = a => {
  a.journal.renewExecutionLease = () => {};
  a.journal.db.prepare("DELETE FROM obsidian_note_replace_runtime_leases WHERE instance_id = ?").run(a.journal.executionOwner.instanceId);
};
const answer = r => r && { outcome: r.outcome ?? null, phase: r.phase ?? null, reasonCode: r.refusal?.reasonCode ?? null,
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
  return { status: plan.status, failure: plan.failure ?? null,
    diskSha256: disk === null ? null : sha(disk), planSha256: plan.afterSha256, untouched: family === "replace" ? disk === before : disk === null,
    toVerify, answers };
}

/** A resend while the first apply is held at its admission check: the resend reaches its own, on the plan still planned,
 * and is held there. Then the first goes on to its answer, then the resend. `lapsed`: the first runtime's lease lapses
 * before the resend. Witness: the resend, deciding on its older read, never moves the plan the first settled. */
async function resend(family, runtimes, { lapsed = false } = {}) {
  const a = await open(), b = runtimes === 2 ? await open() : a;
  const relative = `Allowed/Race-${family}-${runtimes}-${lapsed ? "lapsed" : "live"}.md`;
  const ref = await planOf(a, family, relative), id = ref.split(":").at(-1);
  const check = family === "replace" ? "replacementCommand" : "creationCommand";
  const first = hold(a.planner, check, nth(1));
  const second = hold(b.planner, check, nth(runtimes === 2 ? 1 : 2));
  const A = settle(a[family].apply(ref, relative));
  await ahead(first.reached, A, "the first apply reaches its admission check");
  if (lapsed) lapse(a);
  const B = settle(late(() => b[family].apply(ref, relative)));
  const [read] = await ahead(second.reached, B, "the resend reaches its admission check while the first is held at its own");
  const order = { resendRead: read.status };
  first.open();
  const answers = { first: await watch(A, "the first apply answers") };
  const settled = revision(a, id);
  second.open();
  answers.resend = await watch(B, "the resend answers");
  order.resendMovedNothing = revision(a, id) === settled;
  return { ...await outcome(a, family, relative, ref, answers), order };
}

/** A resend that reads the plan planned while the first apply is held at its admission check, then is held itself while
 * the first is admitted and held before its worker; the resend goes on (from its older read) to its answer, then the
 * worker. Witness: the resend's decision on its older read is refused, and leaves the first's admission as it was. */
async function stale(family) {
  const a = await open();
  const relative = `Allowed/Stale-${family}.md`;
  const ref = await planOf(a, family, relative), id = ref.split(":").at(-1);
  const check = family === "replace" ? "replacementCommand" : "creationCommand";
  const first = hold(a.planner, check, nth(1));
  const second = hold(a.planner, check, nth(2));
  const worker = hold(a.planner, family === "replace" ? "replaceNote" : "createNote", () => true);
  const A = settle(a[family].apply(ref, relative));
  await ahead(first.reached, A, "the first apply reaches its admission check");
  const B = settle(late(() => a[family].apply(ref, relative)));
  const [read] = await ahead(second.reached, B, "the resend reaches its admission check while the first is held at its own");
  first.open();
  await ahead(worker.reached, A, "the first apply is admitted and reaches its worker");
  const admitted = revision(a, id);
  second.open();
  const answers = { resend: await ahead(B, A, "the resend answers while the first one's worker is held") };
  const order = { resendRead: read.status, admittedStatus: JSON.parse(admitted).status, resendMovedNothing: revision(a, id) === admitted };
  worker.open();
  answers.first = await watch(A, "the first apply answers");
  return { ...await outcome(a, family, relative, ref, answers), order };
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
const result = await Promise.race([scenarios[scenario]().catch(error => ({ broken: error?.message ?? String(error) })),
  sleep(120_000).then(() => ({ timedOut: true }))]);
console.log("RESULT " + JSON.stringify(result));
process.exit(0);
