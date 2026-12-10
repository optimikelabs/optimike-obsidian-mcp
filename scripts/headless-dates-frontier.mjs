// Witnesses of the frontier "the worker dates under the vault lock" (note-replace, note-create), against the built
// server (dist), in one process: one or two runtimes on the same state. Each scenario reads the truth on disk (bytes,
// date values, save journal), never from receipts alone, and prints `RESULT <json>` with `ok`, the facts seen and
// `order`: the steps of the interleaving it names, as observed. Steps await events (held calls, markers the workers write
// at test seams), time is a controlled clock advanced between steps, never waited (docs/testing.md, rule 6): a scenario
// that cannot play its order fails as `not exercised`. Run by scripts/test-headless-dates-at-apply.mjs, which asserts
// `ok` and the order (Linux: the atomic exchange).
// usage: node scripts/headless-dates-frontier.mjs <scenario> <scratch directory>
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";

const [scenario, scratch] = process.argv.slice(2);
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const vault = path.join(scratch, "vault"), state = path.join(scratch, "state"), saveJournal = path.join(scratch, "save-journal");
const receipt = path.join(scratch, "receipt.json"), staging = path.join(scratch, "staging"), lockRoot = path.join(scratch, "lock-root");
const faults = path.join(scratch, "faults"), clockControl = path.join(scratch, "clock.json");
Object.assign(process.env, {
  OBSIDIAN_RUNTIME_MODE: "headless-filesystem", OBSIDIAN_VAULT: vault, OBSIDIAN_ENABLE_CACHE: "false", OBSIDIAN_API_KEY: "",
  OBSIDIAN_BASE_URL: "http://127.0.0.1:9", OBSIDIAN_SYNC_HEARTBEAT_FILE: receipt, OBSIDIAN_SYNC_WRITE_MAX_AGE_SECONDS: "180",
  OBSIDIAN_HEADLESS_MARKDOWN_PLAN_FAMILIES: "note-replace,note-create", OBSIDIAN_HEADLESS_MARKDOWN_PLAN_ALLOWED_PATHS: "Allowed",
  OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES: "Allowed", OBSIDIAN_HEADLESS_MARKDOWN_APPLY_FAMILIES: "note-replace,note-create",
  OBSIDIAN_HEADLESS_CREATE_PROTECTION: "unprotected-lab", OBSIDIAN_HEADLESS_CREATE_STAGING_DIRECTORY: staging,
  OBSIDIAN_HEADLESS_CREATE_SAVE_JOURNAL_DIR: saveJournal, OPTIMIKE_VAULT_TIMEZONE: "UTC", TZ: "UTC", NODE_ENV: "test",
  MCP_WRITE_MODE: "guarded", MCP_VAULT_INSTRUCTIONS: "off", MCP_TOOL_PROFILE: "full", MCP_LOG_LEVEL: "error",
  LOCALAPPDATA: state, XDG_STATE_HOME: state, OPTIMIKE_TEST_HEADLESS_LOCK_ROOT: lockRoot, OPTIMIKE_TEST_HEADLESS_FAULT_DIR: faults,
});
// This process is the server: it and its forked workers read one controlled clock (scripts/headless-test-clock.mjs).
const clockModule = pathToFileURL(path.join(repo, "scripts", "headless-test-clock.mjs")).href;
await mkdir(scratch, { recursive: true });
await writeFile(clockControl, JSON.stringify({ offset: 0 }));
process.env.OPTIMIKE_TEST_CLOCK_CONTROL = clockControl;
process.env.NODE_OPTIONS = [process.env.NODE_OPTIONS, "--import=" + clockModule].filter(Boolean).join(" ");
await import(clockModule);
let offset = 0, monotonic = 0;
/** Written whole (a rename), so a worker reading the clock never sees a partial file. */
const writeClock = async () => { await writeFile(clockControl + ".next", JSON.stringify({ offset, monotonic })); await rename(clockControl + ".next", clockControl); };
/** Move the clock of this server and its workers forward. 10 s stays well inside the 30 s execution lease (renewed every
 * 5 s), and puts every date written before it at an earlier second than any date written after it. */
const advance = async (ms = 10_000) => { offset += ms; await writeClock(); };
/** Move only the monotonic clock (performance.now) of this server and its workers: a product deadline measured on it
 * expires at once, never waited out. */
const expire = async ms => { monotonic += ms; await writeClock(); };
const dist = file => import(pathToFileURL(path.join(repo, "dist", file)).href);
const { ahead, appeared, hold, late, watch } = await import(pathToFileURL(path.join(repo, "scripts", "headless-breakpoints.mjs")).href);
const { vaultIdentity } = await dist("services/operations/filesystemVaultIdentity.js");
const { syncVaultBinding } = await dist("services/syncVaultBinding.js");
const { McpError, BaseErrorCode } = await dist("types-global/errors.js");
const fdm = { enableAutoUpdate: true, enableCreateTime: true, headerCreated: "created_at", headerUpdated: "updated_at",
  dateFormat: "yyyy-MM-dd'T'HH:mm:ss", filterRules: "", hashTrackingMode: "body", minSecondsBetweenSaves: 5,
  enableContentHashCheck: true, trackExcalidraw: true };
await mkdir(path.join(vault, "Allowed"), { recursive: true });
await mkdir(path.join(vault, ".obsidian/plugins/frontmatter-date-manager"), { recursive: true });
await writeFile(path.join(vault, ".obsidian/plugins/frontmatter-date-manager/data.json"), JSON.stringify(fdm));
await writeFile(path.join(vault, ".obsidian/community-plugins.json"), '["frontmatter-date-manager"]');
await writeFile(path.join(vault, ".optimike-headless-test-vault"), vaultIdentity(vault) + "\n");
for (const directory of [staging, saveJournal, faults]) await mkdir(directory, { recursive: true });
if (scenario === "i1-saturated") await writeFile(path.join(saveJournal, "settings.json"), JSON.stringify({ retentionDays: 30, maxBytes: 256 * 1024 }));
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
const saved = fn => { const journal = openJournal({ root: saveJournal, vault, syncRoots: [] }); try { return fn(journal); } finally { journal.close(); } };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Replace the next matching call with a rejection (a worker that died before taking the lock, an I/O error). */
function failOnce(object, method, matches, error) {
  const real = object[method].bind(object);
  let used = false;
  object[method] = async (...args) => { if (!used && matches(...args)) { used = true; throw error(); } return real(...args); };
  return { get used() { return used; } };
}
/** What the first call of object[method] answered, seen as it returns: `{ threw: reasonCode, mma }` when it was refused,
 * `{ resolved: true }` otherwise, null while it has not answered. Wrapped over a `hold`, it sees the held call itself. */
function answered(object, method) {
  const real = object[method].bind(object);
  let seen = null, used = false;
  object[method] = async (...args) => {
    if (used) return real(...args);
    used = true;
    try { const value = await real(...args); seen = { resolved: true }; return value; }
    catch (error) { seen = { threw: error?.details?.reasonCode ?? error?.message ?? String(error), mma: error?.details?.mutationMayHaveApplied ?? null }; throw error; }
  };
  return () => seen;
}
/** Whether `promise` has settled yet (read at the moment a step acts). */
const pending = promise => { let done = false; promise.then(() => { done = true; }, () => { done = true; }); return () => !done; };
const stopped = () => new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, "worker stopped (injected)",
  { reasonCode: "headless_vault_lock_worker_stopped", retryable: false });
/** The lease of runtime `a` lapses while it still runs (a stalled server). */
const lapse = a => {
  a.journal.renewExecutionLease = () => {};
  a.journal.db.prepare("DELETE FROM obsidian_note_replace_runtime_leases WHERE instance_id = ?").run(a.journal.executionOwner.instanceId);
};
/** Whether runtime `a` holds a lease row (read from the shared state, as another runtime sees it). */
const leased = a => Boolean(a.journal.db.prepare("SELECT 1 FROM obsidian_note_replace_runtime_leases WHERE instance_id = ?")
  .get(a.journal.executionOwner.instanceId));
const answer = r => r && { outcome: r.outcome ?? null, reasonCode: r.refusal?.reasonCode ?? null,
  mma: r.refusal?.mutationMayHaveApplied ?? null, planStatus: r.plan?.status ?? r.status ?? null, applyAllowed: r.applyAllowed ?? null,
  resultSha256: r.dateRewrite?.resultSha256 ?? null };
const settle = promise => promise.then(answer, error => ({ threw: error?.details?.reasonCode ?? error?.message ?? String(error) }));
/** An answer that says this plan wrote nothing (or can be applied again). */
const saysNothing = r => r.mma === false || r.applyAllowed === true;

/** Really hold the vault lock (the kernel lock the workers take), until released: resolves once it is held. */
async function holdVaultLock() {
  const walk = async directory => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) { const found = await walk(full); if (found) return found; } else if (entry.name === "vault.sqlite") return full;
    }
  };
  const file = await walk(lockRoot);
  if (!file) throw new Error("no lock file yet");
  await rm(path.join(path.dirname(file), "owner.json"), { force: true });
  const db = new DatabaseSync(file);
  db.exec("PRAGMA busy_timeout = 0");
  db.exec("BEGIN IMMEDIATE");
  let held = true;
  return { get held() { return held; }, release: () => { held = false; db.exec("ROLLBACK"); db.close(); } };
}
/** Every step of `order` must be true: the scenario played the interleaving it names. */
const unplayed = order => Object.entries(order).filter(([, seen]) => seen !== true).map(([step]) => `order not played: ${step}`);

const before = "---\ncreated_at: 2026-01-01T00:00:00\nupdated_at: 2026-01-02T00:00:00\ntitle: Before\n---\nBefore.\n";
const next = "---\ncreated_at: 2026-01-01T00:00:00\nupdated_at: 2026-01-02T00:00:00\ntitle: After\n---\nAfter.\n";
const created = "---\ntitle: New\n---\nCreated.\n";
async function planReplace(a, relative, content = next, key = relative) {
  const current = await readFile(path.join(vault, relative), "utf8").catch(() => undefined);
  if (current === undefined) await writeFile(path.join(vault, relative), before);
  const base = current ?? before;
  return (await a.replace.plan({ path: relative, idempotencyKey: key, nextContent: content, expectedBeforeSha256: sha(base) })).planRef;
}
const planCreate = async (a, relative) => (await a.create.plan({ path: relative, idempotencyKey: relative, content: created })).planRef;
const diskOf = async relative => { try { return await readFile(path.join(vault, relative), "utf8"); } catch { return null; } };
const field = (text, name) => text?.match(new RegExp(`^${name}: (.*)$`, "m"))?.[1] ?? null;
const second = epoch => iso(Math.floor(epoch / 1000) * 1000).slice(0, 19);
const idOf = ref => ref.split(":").at(-1);

/** The truth on disk and in the journals, independent of receipts. */
async function truth(a, relative, ref, family) {
  const id = idOf(ref), plan = a.journal.get(id), disk = await diskOf(relative);
  const copy = saved(journal => journal.preparedStatus(id));
  const toVerify = saved(journal => journal.publicationsToVerify().filter(item => item.planId === id).map(item => item.planId));
  return { status: plan.status, failure: plan.failure ?? null, disk: disk === null ? null : sha(disk), plan: plan.afterSha256,
    untouched: family === "replace" ? disk === before : disk === null, diskIsPlan: disk !== null && sha(disk) === plan.afterSha256,
    updatedAt: field(disk, "updated_at"), createdAt: field(disk, "created_at"),
    copy: copy && { state: copy.state, abandoned: Boolean(copy.abandonedAt), published: copy.publishedSeq !== undefined, sha256: copy.sha256 },
    toVerify };
}
/** Settle as a person would: status, then recover while the plan stays unknown. */
async function settleAll(a, family, relative, ref, out) {
  await freshReceipt();
  out.status = await settle(a[family].status(ref));
  if (family === "replace" && a.journal.get(idOf(ref)).status === "outcome_unknown") out.recover = await settle(a.replace.recover(ref, relative));
  return truth(a, relative, ref, family);
}
/** A receipt that disagrees with the disk, or a final state that says nothing was written over a changed note. */
function lies(out, end, disk) {
  const found = [];
  for (const [who, r] of Object.entries(out)) {
    if (r?.outcome === "committed" && r.resultSha256 && disk !== null && r.resultSha256 !== sha(disk)) found.push(`${who}: committed receipt != disk`);
  }
  if (end.status === "committed" && !end.diskIsPlan) found.push("plan committed, disk != plan");
  if (!end.untouched && ["planned", "rejected", "conflict"].includes(end.status)) found.push("final says nothing written, note changed");
  if (end.toVerify.length) found.push("a publication left to verify");
  return found;
}

const S = {};

/** F1/F2 (kept): the worker of the first apply dies before taking the lock. Status never gives the plan back from a read
 * without the lock; recover gives it back only once it decided under the lock (here held by another process until the
 * blocked recover has met it and answered once its wait expired on the controlled clock, or its worker dies too). The apply sent then, the clock moved on, publishes
 * with its own dates, never older ones. */
async function kept(mode) {
  const a = await open(), relative = `Allowed/Kept-${mode}.md`, ref = await planReplace(a, relative), out = {}, order = {};
  const died = failOnce(a.planner, "replaceNote", () => true, stopped);
  out.first = await settle(a.replace.apply(ref, relative));
  order.firstWorkerDiedBeforeLock = died.used;
  await freshReceipt();
  out.status = await settle(a.replace.status(ref));
  if (mode === "lock") {
    // The worker writes the marker when it meets the held lock (test seam); the lock is released only after the answer.
    const contended = path.join(scratch, "contended");
    process.env.OPTIMIKE_TEST_HEADLESS_LOCK_CONTENDED = contended;
    const lock = await holdVaultLock();
    const met = appeared(contended);
    const blocked = settle(late(() => a.replace.recover(ref, relative)));
    await ahead(met, blocked, "the recover meets the vault lock held by another process");
    order.recoverMetHeldLock = true;
    // Its wait for the lock (15 s, measured on performance.now) expires now, on the controlled clock, not in real time.
    await expire(15_001);
    out.blockedRecover = await watch(blocked, "the blocked recover answers");
    order.blockedAnsweredWhileHeld = lock.held;
    lock.release();
    delete process.env.OPTIMIKE_TEST_HEADLESS_LOCK_CONTENDED;
  } else {
    const killed = failOnce(a.planner.authority.lock, "run", command => command?.kind !== "startup-recover", stopped);
    out.blockedRecover = await settle(late(() => a.replace.recover(ref, relative)));
    order.recoverWorkerDied = killed.used;
  }
  await freshReceipt();
  out.recover = await settle(a.replace.recover(ref, relative));
  await advance();
  await freshReceipt();
  const start = Date.now();
  out.apply = await settle(a.replace.apply(ref, relative));
  const end = await settleAll(a, "replace", relative, ref, {});
  const found = lies(out, end, await diskOf(relative));
  if (out.status.planStatus === "planned" || saysNothing(out.status)) found.push("status gave the plan back without the lock");
  if (out.blockedRecover.planStatus === "planned" || saysNothing(out.blockedRecover)) found.push("recover gave the plan back without deciding under the lock");
  if (out.recover.reasonCode !== "publication_not_started_retry" || out.recover.mma !== false) found.push("recover did not prove the absence under the lock");
  if (end.status !== "committed" || !end.diskIsPlan) found.push("not published once");
  if (!end.updatedAt || end.updatedAt < second(start)) found.push(`dates older than the apply that writes (${end.updatedAt} < ${second(start)})`);
  found.push(...unplayed(order));
  return { ok: !found.length, found, order, out, end };
}
S["kept-lock"] = () => kept("lock");
S["kept-kill"] = () => kept("kill");

/** F3/F4 (lapse): A is admitted and held before its worker, and its lease lapses while A lives. Runtime B: status, then
 * apply (b-first), or recover (fence: a-first). A is then released. One publication at most, honest answers, and the
 * dates are those of the worker that writes. */
async function lapsed(mode) {
  const a = await open(), b = await open(), relative = `Allowed/Lapse-${mode}.md`, ref = await planReplace(a, relative), out = {};
  const worker = hold(a.planner, "replaceNote");
  const A = settle(a.replace.apply(ref, relative)), aPending = pending(A);
  await ahead(worker.reached, A, "A is admitted and held before its worker");
  // Observed, not declared: when A is held, and again once B read status, A's worker has dated and written nothing yet.
  const workerNotRun = async () => !a.planner.appliedDates(a.journal.get(idOf(ref))) && (await diskOf(relative)) === before;
  out.aWorkerNotRun = { whenHeld: await workerNotRun() };
  lapse(a);
  const order = { aLeaseLapsed: !leased(a) };
  await freshReceipt();
  out.bStatus = await settle(late(() => b.replace.status(ref)));
  order.bStatusWhileAPending = aPending();
  out.aWorkerNotRun.whenBReadStatus = await workerNotRun();
  const notRun = out.aWorkerNotRun.whenHeld && out.aWorkerNotRun.whenBReadStatus;
  let start;
  if (mode === "b-first") {
    out.bApply = await settle(b.replace.apply(ref, relative));
    order.bApplyWhileAPending = aPending();
    start = Date.now();
    order.aHeldBeforeWorker = worker.open("A is held before its worker while B reads status and applies") && notRun;
    out.aApply = await watch(A, "A answers");
  } else {
    out.bRecover = await settle(b.replace.recover(ref, relative));
    order.bRecoverWhileAPending = aPending();
    order.aHeldBeforeWorker = worker.open("A is held before its worker while B reads status and recovers") && notRun;
    out.aApply = await watch(A, "A answers");
    // The late worker, fenced, dated nothing and wrote nothing.
    order.lateWorkerDatedNothing = !b.planner.appliedDates(b.journal.get(idOf(ref))) && (await diskOf(relative)) === before;
    await advance();
    await freshReceipt();
    start = Date.now();
    out.bApply = await settle(b.replace.apply(ref, relative));
  }
  const end = await settleAll(b, "replace", relative, ref, out);
  const found = lies(out, end, await diskOf(relative));
  if (saysNothing(out.bStatus) || out.bStatus.planStatus === "planned") found.push("status said nothing written while A's worker could still write");
  if (mode === "b-first" && saysNothing(out.bApply)) found.push("B's apply said nothing written while A's worker could still write");
  if (end.status !== "committed" || !end.diskIsPlan) found.push("not published once");
  if (!end.updatedAt || end.updatedAt < second(start)) found.push(`dates older than the worker that writes (${end.updatedAt} < ${second(start)})`);
  found.push(...unplayed(order));
  return { ok: !found.length, found, order, out, end };
}
S["lapse-b-first"] = () => lapsed("b-first");
S["lapse-a-first"] = () => lapsed("a-first");

/** F5: A's creation worker holds the vault lock, paused before its link (real seam), and A's lease lapses; B: status and
 * apply; A released. */
S["lapse-create"] = async () => {
  const a = await open(), b = await open(), relative = "Allowed/LapseCreate.md", ref = await planCreate(a, relative), out = {};
  // The worker writes the marker when it pauses before its exchange, under the lock (test seam), and waits for its removal.
  const marker = path.join(scratch, "pause-marker");
  process.env.OPTIMIKE_TEST_HEADLESS_PUBLISH_PAUSE = `before_exchange:${marker}`;
  const paused = appeared(marker);
  const start = Date.now();
  const A = settle(a.create.apply(ref, relative)), aPending = pending(A);
  await ahead(paused, A, "A's creation worker pauses before its exchange, holding the lock");
  delete process.env.OPTIMIKE_TEST_HEADLESS_PUBLISH_PAUSE;
  lapse(a);
  const order = { aPausedUnderLock: true, aLeaseLapsed: !leased(a) };
  await freshReceipt();
  out.bStatus = await settle(late(() => b.create.status(ref)));
  out.bApply = await settle(b.create.apply(ref, relative));
  order.bWhileAPaused = aPending() && existsSync(marker);
  await rm(marker, { force: true });
  out.aApply = await watch(A, "A answers");
  const end = await settleAll(b, "create", relative, ref, out);
  const found = lies(out, end, await diskOf(relative));
  if (saysNothing(out.bStatus) || saysNothing(out.bApply)) found.push("B said nothing written while A's worker held the lock");
  if (end.status !== "committed" || !end.diskIsPlan) found.push("not published once");
  if (!end.createdAt || end.createdAt < second(start)) found.push("dates older than the apply that writes");
  found.push(...unplayed(order));
  return { ok: !found.length, found, order, out, end };
};

/** F6: pairs and triples of applies of fresh plans from two runtimes, with a status poller, no breakpoints. */
S["natural3"] = async () => {
  const a = await open(), b = await open(), counts = {}, found = [];
  for (let i = 0; i < Number(process.env.N ?? 20); i++) {
    const relative = `Allowed/N3-${i}.md`;
    await freshReceipt();
    const ref = await planReplace(a, relative);
    let stop = false;
    const poll = (async () => {
      while (!stop) {
        const seen = await diskOf(relative);
        const r = await settle(b.replace.status(ref));
        if (seen !== before && (r.planStatus === "planned" || r.mma === false)) found.push(`${i}: status says nothing written after the write`);
        await sleep(3);
      }
    })();
    const A = settle(a.replace.apply(ref, relative));
    await sleep((i * 7) % 40);
    const B = settle(b.replace.apply(ref, relative));
    await sleep((i * 3) % 20);
    const C = settle(a.replace.apply(ref, relative));
    const answers = await Promise.all([A, B, C]);
    stop = true;
    await poll;
    const end = await settleAll(a, "replace", relative, ref, {});
    found.push(...lies(Object.fromEntries(answers.map((r, k) => [`${i}.${k}`, r])), end, await diskOf(relative)));
    const kind = `${end.status}|${end.untouched ? "untouched" : end.diskIsPlan ? "disk=plan" : "disk!=plan"}`;
    counts[kind] = (counts[kind] ?? 0) + 1;
  }
  const all = Object.keys(counts).length === 1 && counts["committed|disk=plan"] !== undefined;
  // No order is named: the dispersion and the poller only vary the interleavings (no breakpoint).
  return { ok: all && !found.length, counts, found: found.slice(0, 5), order: {} };
};

/** F7: an external write between plan and apply, then one just before the exchange (real fault seam). */
S["cas-external"] = async () => {
  const a = await open(), out = {};
  const r1 = "Allowed/Ext1.md", ref1 = await planReplace(a, r1);
  const external = "---\ntitle: External\n---\nExternal edit.\n";
  await writeFile(path.join(vault, r1), external);
  out.ext1 = await settle(a.replace.apply(ref1, r1));
  const end1 = await settleAll(a, "replace", r1, ref1, {});
  const r2 = "Allowed/Ext2.md", ref2 = await planReplace(a, r2);
  const lateEdit = "---\ntitle: Late\n---\nLate external edit.\n";
  await writeFile(path.join(faults, "before-exchange"), lateEdit);
  out.ext2 = await settle(a.replace.apply(ref2, r2));
  // The worker consumes the fault file at the seam, just before its exchange: the late write happened there.
  const order = { externalBeforeApply: true, lateWriteBeforeExchange: !existsSync(path.join(faults, "before-exchange")) };
  const end2 = await settleAll(a, "replace", r2, ref2, {});
  const found = [];
  if (end1.status !== "conflict" || out.ext1.mma !== false || (await diskOf(r1)) !== external) found.push("external write before apply");
  if (end2.status === "committed") found.push("committed over a late external write");
  found.push(...unplayed(order));
  return { ok: !found.length, found, order, out, end1, end2 };
};

/** F8 (I1): the worker is killed after the save journal kept its dated copy. Recover proves under the lock that nothing
 * was written and refuses honestly (a plan is dated once); the journal then saturates. Nothing ever publishes the
 * stopped attempt's dates; a new plan meets an honest refusal while the journal is full. */
S["i1-saturated"] = async () => {
  const a = await open(), relative = "Allowed/I1.md", ref = await planReplace(a, relative), out = {};
  process.env.OPTIMIKE_TEST_R3_CRASH = "after_replace_prepare";
  out.first = await settle(a.replace.apply(ref, relative));
  delete process.env.OPTIMIKE_TEST_R3_CRASH;
  out.afterFirst = await truth(a, relative, ref, "replace");
  const datedAt = a.planner.appliedDates(a.journal.get(idOf(ref)))?.stampedAt ?? null;
  const order = { stoppedAfterDating: datedAt !== null };
  await freshReceipt();
  out.recover = await settle(a.replace.recover(ref, relative));
  let n = 0;
  saved(journal => {
    for (; n < 200 && !journal.capacityStatus().saturated; n++) {
      try { journal.append({ path: `Filler/${n}.md`, event: "create", origin: "editor-save", bytes: Buffer.from(`capacity filler ${n}\n`.repeat(1000)), observedMs: Date.now() }); }
      catch { /* full */ }
    }
  });
  out.saturated = saved(journal => journal.capacityStatus().saturated);
  await advance();
  await freshReceipt();
  order.resumeAfterClockMoved = datedAt !== null && second(Date.now()) > second(Date.parse(datedAt));
  out.resume = await settle(a.replace.apply(ref, relative));
  const end = await settleAll(a, "replace", relative, ref, out);
  const again = await planReplace(a, relative, next.replace("After.", "Again."), "Allowed/I1-again");
  out.newPlan = await settle(a.replace.apply(again, "Allowed/I1-again"));
  const found = [];
  if (out.afterFirst.status !== "outcome_unknown") found.push("the stopped dated attempt was not left unknown");
  if (out.recover.reasonCode !== "dated_attempt_stopped" || out.recover.mma !== false) found.push("recover did not refuse honestly under the lock");
  if (!out.saturated) found.push("the journal did not saturate");
  if (!end.untouched || (await diskOf(relative)) !== before) found.push("the note was written");
  if (end.status !== "rejected" || !end.copy?.abandoned || end.copy.published) found.push("the stopped attempt's copy is not abandoned");
  if (end.toVerify.length) found.push("a publication left to verify");
  if (out.newPlan.threw || out.newPlan.outcome === "committed" || out.newPlan.mma !== false) found.push("a new plan was not refused honestly while the journal is full");
  found.push(...unplayed(order));
  return { ok: !found.length, found, order, out, end };
};

/** F9 (in progress): A's admission check throws an I/O error (not a refusal) and A lives on: nothing was admitted, so
 * B applies at once. */
S["in-progress-stuck"] = async () => {
  const a = await open(), b = await open(), family = process.env.FAM || "replace", relative = `Allowed/Stuck-${family}.md`, out = {};
  const ref = family === "replace" ? await planReplace(a, relative) : await planCreate(a, relative);
  const threw = failOnce(a.planner, family === "replace" ? "replacementCommand" : "creationCommand", () => true, () => new Error("EIO injected"));
  out.a = await settle(a[family].apply(ref, relative));
  const order = { aAdmissionThrew: threw.used, aAnsweredBeforeB: true };
  await freshReceipt();
  out.b = await settle(b[family].apply(ref, relative));
  const end = await settleAll(a, family, relative, ref, out);
  const found = lies(out, end, await diskOf(relative));
  if (out.b.outcome !== "committed") found.push("B is shut out while A lives");
  found.push(...unplayed(order));
  return { ok: !found.length, found, order, out, end };
};

/** F10 (proven or unknown, new): A is admitted, held before its worker, and its lease lapses: whether it publishes is
 * unknown. Runtime B reads status, plans the same note again and reads status again: the
 * first plan stays unknown with its alert, never planned, rejected or closed. A then publishes; the first plan settles
 * committed on the bytes on disk, and the second one is refused on the changed note without masking the first. */
S["unknown-not-masked"] = async () => {
  const a = await open(), b = await open(), relative = "Allowed/Unknown.md", ref = await planReplace(a, relative), out = {}, found0 = [];
  const worker = hold(a.planner, "replaceNote");
  const A = settle(a.replace.apply(ref, relative)), aPending = pending(A);
  await ahead(worker.reached, A, "A is admitted and held before its worker");
  lapse(a);
  const order = { aLeaseLapsed: !leased(a) };
  await freshReceipt();
  out.status1 = await settle(late(() => b.replace.status(ref)));
  const other = next.replace("After.", "Other.");
  const ref2 = await planReplace(b, relative, other, "Unknown-second");
  out.status2 = await settle(b.replace.status(ref));
  order.secondPlanWhileAPending = aPending();
  out.planAfter = a.journal.get(idOf(ref)).status;
  order.aHeldBeforeWorker = worker.open("A is held before its worker while B reads status and plans the note again");
  out.aApply = await watch(A, "A answers");
  await freshReceipt();
  out.second = await settle(b.replace.apply(ref2, "Unknown-second"));
  if (out.second.threw) found0.push(`the second apply threw: ${out.second.threw}`);
  const end = await settleAll(b, "replace", relative, ref, out);
  const found = lies(out, end, await diskOf(relative));
  for (const who of ["status1", "status2"]) {
    const r = out[who];
    if (r.planStatus === "planned" || r.mma !== true || r.reasonCode !== "publication_unverified") found.push(`${who}: the unknown publication was masked (${JSON.stringify(r)})`);
  }
  if (out.planAfter !== "outcome_unknown") found.push(`a new plan on the note changed the unknown one (${out.planAfter})`);
  found.push(...found0);
  if (out.second.outcome === "committed") found.push("the second plan published over the first one's unknown publication");
  if (end.status !== "committed" || !end.diskIsPlan) found.push("the first plan did not settle on the bytes on disk");
  found.push(...unplayed(order));
  return { ok: !found.length, found, order, out, end };
};

/** F11 (double recover): two recovers of one unknown plan, the second decided on its read made before the first gave the
 * plan back, and an apply admitted between them. The late fence supersedes that apply's worker, which refuses under the
 * lock before dating anything: the apply gives its own revision back to apply instead of leaving the plan `applying`
 * with no worker while its server lives. Ordered by breakpoints only (`two`: the second recover on another runtime). */
async function doubleRecover(mode) {
  const a = await open(), b = mode === "two" ? await open() : a, relative = `Allowed/Double-${mode}.md`;
  const ref = await planReplace(a, relative), id = idOf(ref), out = {};
  const sealed = () => { const p = a.journal.get(id); return JSON.stringify([p.afterSha256, sha(p.nextContent), p.headlessDates ?? null]); };
  const sealedAtPlan = sealed();
  failOnce(a.planner, "replaceNote", () => true, stopped);
  out.first = await settle(a.replace.apply(ref, relative));
  const lateFence = hold(b.planner, "fenceReplacement");
  const lateRecover = settle(b.replace.recover(ref, relative));
  await ahead(lateFence.reached, lateRecover, "the second recover reads the plan and is held at its fence");
  out.recover = await settle(late(() => a.replace.recover(ref, relative)));
  const worker = hold(a.planner, "replaceNote");
  const admitted = settle(a.replace.apply(ref, relative));
  await ahead(worker.reached, admitted, "an apply is admitted after the first recover and held before its worker");
  out.admitted = a.journal.get(id).status;
  const order = { applyAdmittedBeforeLateFence: out.admitted === "applying" };
  order.lateFenceHeldBeforeFirstRecover = lateFence.open("the second recover is held at its fence while the first recovers and an apply is admitted");
  out.lateRecover = await watch(lateRecover, "the second recover answers");
  worker.open("the admitted apply is held before its worker until the late fence answered");
  out.apply = await watch(admitted, "the superseded apply answers");
  out.afterApply = { status: a.journal.get(id).status, untouched: (await diskOf(relative)) === before, sealed: sealed() === sealedAtPlan };
  await advance();
  await freshReceipt();
  const start = Date.now();
  out.again = await settle(a.replace.apply(ref, relative));
  const end = await settleAll(a, "replace", relative, ref, {});
  const found = lies(out, end, await diskOf(relative));
  if (out.first.outcome !== "outcome_unknown") found.push("the first apply was not left unknown");
  if (out.recover.reasonCode !== "publication_not_started_retry") found.push("the first recover did not give the plan back");
  if (out.admitted !== "applying") found.push("the apply was not admitted before the late fence");
  if (out.afterApply.status === "applying") found.push("the superseded apply left the plan applying with no worker");
  if (!out.apply.applyAllowed || out.apply.reasonCode !== "publication_not_started_retry" || out.apply.mma !== false) found.push("the superseded apply did not give the plan back to apply");
  if (!out.afterApply.untouched) found.push("the note changed before the apply that publishes");
  if (!out.afterApply.sealed) found.push("the plan given back is not the sealed plan");
  if (end.status !== "committed" || !end.diskIsPlan) found.push("not published once");
  if (!end.updatedAt || end.updatedAt < second(start)) found.push(`dates older than the apply that writes (${end.updatedAt} < ${second(start)})`);
  found.push(...unplayed(order));
  return { ok: !found.length, found, order, out, end };
}
S["double-recover"] = () => doubleRecover("two");
S["double-recover-same"] = () => doubleRecover("same");

/** F12 (superseded after the plan moved): C (server A) is admitted after a first recover and held before its worker; a
 * late recover, decided on its older read, fences the row; A stalls (its lease lapses); B sweeps C's admission to unknown,
 * recovers it under the lock and admits D, held before its worker. C's worker is then refused as superseded (observed:
 * its own answer under the lock, and nothing dated or written before D runs): C gives back
 * only the revision it decided on, so it must leave D's admission as it is and not answer that the plan can be applied
 * again. D then publishes once, and the plan commits on the bytes on disk. */
S["moved-before-superseded"] = async () => {
  const a = await open(), b = await open(), relative = "Allowed/Moved.md", ref = await planReplace(a, relative), id = idOf(ref), out = {};
  failOnce(a.planner, "replaceNote", () => true, stopped);
  out.first = await settle(a.replace.apply(ref, relative));
  const lateFence = hold(b.planner, "fenceReplacement");
  const lateRecover = settle(b.replace.recover(ref, relative));
  await ahead(lateFence.reached, lateRecover, "the late recover reads the plan and is held at its fence");
  out.recover1 = await settle(late(() => a.replace.recover(ref, relative)));
  const workerC = hold(a.planner, "replaceNote");
  const cWorker = answered(a.planner, "replaceNote");
  const C = settle(a.replace.apply(ref, relative));
  await ahead(workerC.reached, C, "C is admitted and held before its worker");
  lateFence.open("the late recover is held at its fence while the first recovers and C is admitted");
  out.lateRecover = await watch(lateRecover, "the late recover answers");
  lapse(a);
  await advance();
  await freshReceipt();
  out.bStatus = await settle(b.replace.status(ref));
  out.planAfterSweep = b.journal.get(id).status;
  out.recover3 = await settle(b.replace.recover(ref, relative));
  const workerD = hold(b.planner, "replaceNote");
  const D = settle(b.replace.apply(ref, relative));
  await ahead(workerD.reached, D, "D is admitted and held before its worker");
  const dRevision = JSON.stringify(b.journal.get(id));
  const order = { cSweptToUnknown: out.planAfterSweep === "outcome_unknown",
    recoveredUnderLock: out.recover3.reasonCode === "publication_not_started_retry", dAdmitted: JSON.parse(dRevision).status === "applying" };
  order.cHeldBeforeWorker = workerC.open("C is held before its worker while B sweeps, recovers and admits D");
  out.c = await watch(C, "C answers");
  // C's own worker answered under the lock (not inferred from C's answer, which reads the same either way).
  out.cWorker = cWorker();
  out.afterC = { status: b.journal.get(id).status, dUntouched: JSON.stringify(b.journal.get(id)) === dRevision,
    noteUntouched: (await diskOf(relative)) === before, undated: !b.planner.appliedDates(b.journal.get(id)) };
  order.cRefusedAsSuperseded = out.cWorker?.threw === "headless_replacement_superseded" && out.cWorker.mma === false;
  workerD.open("D is held before its worker until C answered");
  out.d = await watch(D, "D answers");
  const end = await settleAll(b, "replace", relative, ref, {});
  const found = lies(out, end, await diskOf(relative));
  if (!out.afterC.dUntouched) found.push(`C's superseded answer moved D's admission (${out.afterC.status})`);
  if (!out.afterC.noteUntouched || !out.afterC.undated) found.push("C's superseded worker dated or wrote the note");
  if (saysNothing(out.c) && end.status === "committed") found.push("C answered that the plan can be applied again while D published it");
  if (end.status !== "committed" || !end.diskIsPlan) found.push("not published once");
  found.push(...unplayed(order));
  return { ok: !found.length, found, order, out, end };
};

// A step that cannot play its order throws `not exercised` (or `hung`): the scenario fails with it.
const result = await Promise.race([S[scenario]().catch(error => ({ ok: false, broken: error?.message ?? String(error) })),
  sleep(240_000).then(() => ({ ok: false, timedOut: true }))]);
console.log("RESULT " + JSON.stringify(result));
process.exit(0);
