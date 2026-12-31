import assert from "node:assert/strict";
import test from "node:test";
import { createDatePreparation, DatePreparationArriving, DatePreparationDeferred, DatePreparationError, DatePreparationUnchanged } from "./datePreparation.js";
import { sha256 } from "./contract.js";

/**
 * Simulated FDM 1.6.0 pipeline, reduced to what the source shows
 * (setupCreateHandler/armNewFileWindow, the modify handler during the window,
 * onNewFileWindowExpired and the manual command), on one shared clock.
 */
function fixture(windowMs = 20_000, timeoutMs = 55_000) {
  let clock = 0;
  let commands = 0;
  let effects = 0;
  const started = Date.parse("2026-10-27T10:00:00Z");
  const timers: Array<{ at: number; run: () => void }> = [];
  const file = { path: "Nouvelle.md", extension: "md", stat: { ctime: Date.parse("2026-10-27T10:00:00Z"), mtime: Date.parse("2026-10-27T10:00:00Z") } };
  let content = "---\nstatut: actif\n---\ncorps\n";
  const stamp = () => `2026-10-27T10:${String(Math.floor(clock / 60_000)).padStart(2, "0")}:${String(Math.floor(clock / 1000) % 60).padStart(2, "0")}`;
  const fdm: any = {
    settings: { enableAutoUpdate: true, enableCreateTime: true, headerCreated: "création", headerUpdated: "modification", dateFormat: "yyyy-MM-dd'T'HH:mm:ss" },
    recentlyCreated: new Set<string>(), newFileTimers: new Map<string, unknown>(), newFileModified: new Set<string>(),
    modifyTimers: new Map<string, unknown>(), manualPending: new Set<string>(), processingFiles: new Set<string>(),
  };
  let loaded = fdm;
  const write = (next: string) => {
    content = next;
    file.stat.mtime = Date.parse("2026-10-27T10:00:00Z") + clock;
    // FDM's modify handler: inside the new-file window the pass is remembered for later.
    if (fdm.recentlyCreated.has(file.path)) fdm.newFileModified.add(file.path);
  };
  const date = () => {
    const created = /création:/u.test(content) ? content : content.replace("statut: actif", `statut: actif\ncréation: ${stamp()}`);
    write(/modification:/u.test(created) ? created.replace(/modification: .*/u, `modification: ${stamp()}`) : created.replace("statut: actif", `statut: actif\nmodification: ${stamp()}`));
  };
  // vault "create" event -> armNewFileWindow
  fdm.recentlyCreated.add(file.path);
  fdm.newFileTimers.set(file.path, {});
  timers.push({ at: windowMs, run: () => {
    fdm.newFileTimers.delete(file.path);
    fdm.recentlyCreated.delete(file.path);
    if (fdm.newFileModified.delete(file.path)) date();
  } });
  const advance = (ms: number) => {
    clock += ms;
    for (const timer of timers.splice(0).sort((a, b) => a.at - b.at)) {
      if (timer.at <= clock) timer.run(); else timers.push(timer);
    }
  };
  const app: any = {
    vault: { getAbstractFileByPath: () => file, readBinary: async () => Uint8Array.from(Buffer.from(content, "utf8")).buffer },
    plugins: { getPlugin: (id: string) => id === "frontmatter-date-manager" ? loaded : undefined },
    workspace: { activeLeaf: null, getLeaf: () => ({ openFile: async () => { f.onOpen(); }, detach() {} }), getActiveFile: () => file,
      setActiveLeaf(value: any) { this.activeLeaf = value; } },
    commands: { commands: { "frontmatter-date-manager:update-timestamps-current-file": {} }, executeCommandById() { commands++; fdm.manual ? fdm.manual() : date(); return true; } },
  };
  const parse = (yaml: string) => Object.fromEntries(yaml.split("\n").map((line) => [line.slice(0, line.indexOf(":")), line.slice(line.indexOf(":") + 1).trim()]));
  const prepare = createDatePreparation(app, parse, { enabled: () => true, now: () => clock, wallClock: () => started + clock, sleep: async (ms) => advance(ms), timeoutMs,
    enterEffect: () => { effects++; return () => undefined; } });
  const f = { onOpen: () => {}, fdm, prepare, advance, content: () => content, request: () => ({ path: file.path, expectedSha256: sha256(content) }),
    schedule: (delay: number, run: () => void) => { timers.push({ at: clock + delay, run }); }, dateNow: () => date(), commands: () => commands,
    reload: () => { loaded = { ...fdm }; }, effects: () => effects, clock: () => clock, write, started, file };
  return f;
}

test("a note still in FDM's new-file window is not dated twice: preparation waits for the window", async () => {
  const f = fixture();
  const prepared = await f.prepare(f.request());
  assert.equal(prepared.datePreparation?.kind, "date-manager-before-plan");
  // FDM's own deferred pass would rewrite the note after the preparation returned
  // (the race observed by lot E): nothing may change once the preparation is sealed.
  f.advance(60_000);
  assert.equal(f.content(), prepared.content, "FDM's new-file pass rewrote the note after the preparation returned");
});

test("pending FDM work beyond the request budget is refused before any effect", async () => {
  const f = fixture(120_000);
  const before = f.content();
  await assert.rejects(f.prepare(f.request()), (error) => error instanceof DatePreparationDeferred);
  assert.equal(f.content(), before);
  assert.equal(f.commands(), 0, "no command ran inside the window");
});

test("a pending FDM pass that changes the note during the wait is a conflict before any effect", async () => {
  const f = fixture(0);
  f.advance(1);
  const request = f.request();
  f.fdm.modifyTimers.set("Nouvelle.md", {});
  f.schedule(2_000, () => { f.fdm.modifyTimers.delete("Nouvelle.md"); f.dateNow(); });
  const run = f.prepare(request);
  await assert.rejects(run, (error: any) => error?.constructor?.name === "HashConflictError");
  assert.equal(f.commands(), 0);
  assert.match(f.content(), /création:/u, "only FDM's own pass dated the note");
});

test("deadline spent waiting in the preparation queue reports retryable pre-effect deferral", async () => {
  const f = fixture(120_000);
  const before = f.content();
  f.schedule(1000, () => f.advance(60_000));
  const results = await Promise.allSettled([f.prepare(f.request()), f.prepare(f.request())]);
  for (const result of results) {
    assert.equal(result.status, "rejected");
    if (result.status === "rejected") assert.ok(result.reason instanceof DatePreparationDeferred);
  }
  assert.equal(f.commands(), 0);
  assert.equal(f.content(), before);
});

test("insufficient budget before opening the note is deferral without an effect", async () => {
  const f = fixture(0, 100);
  f.advance(1);
  const before = f.content();
  await assert.rejects(f.prepare(f.request()), error => error instanceof DatePreparationDeferred);
  assert.equal(f.commands(), 0);
  assert.equal(f.content(), before);
});

/** FDM 1.7.0: a note Obsidian Sync brought less than a minute ago is refused by the manual command. */
function arriving(f: ReturnType<typeof fixture>, from: number, until: number) {
  f.fdm.settlesIn = (file: unknown) => { assert.equal(file, f.file); return f.clock() >= from ? Math.max(0, until - f.clock()) : 0; };
  f.fdm.isArriving = (file: unknown) => f.fdm.settlesIn(file) > 0;
  f.fdm.manual = () => { if (!f.fdm.isArriving(f.file)) f.dateNow(); };
}

test("a note Obsidian Sync just brought is refused before any effect, quickly, with the time to retry", async () => {
  const f = fixture(0);
  f.advance(1_000);
  arriving(f, 0, 41_500);
  const before = f.content(), asked = f.clock();
  await assert.rejects(f.prepare(f.request()), (error: any) => {
    assert.ok(error instanceof DatePreparationArriving);
    assert.equal(new Date(error.retryAtMs).toISOString(), new Date(f.started + 42_000).toISOString());
    return true;
  });
  assert.ok(f.clock() - asked <= 5_100, `waited ${f.clock() - asked} ms`);
  assert.equal(f.effects(), 0, "the effect point was not reached");
  assert.equal(f.commands(), 0);
  assert.equal(f.content(), before);
  // At the announced time the same request is dated.
  f.advance(42_000 - f.clock());
  assert.equal((await f.prepare(f.request())).datePreparation?.kind, "date-manager-before-plan");
});

test("a revision still queued in Sync gives no remaining time: retry after one full minute", async () => {
  const f = fixture(0);
  f.advance(1_000);
  f.fdm.isArriving = () => true;
  await assert.rejects(f.prepare(f.request()), (error: any) =>
    error instanceof DatePreparationArriving && error.retryAtMs === f.started + f.clock() + 60_000);
  assert.equal(f.effects(), 0);
});

test("a remaining time that is not a number is ignored: retry after one full minute", async () => {
  for (const left of ["41500", 41_500n, Number.NaN, Promise.resolve(41_500), null]) {
    const f = fixture(0);
    f.advance(1_000);
    f.fdm.isArriving = () => true;
    f.fdm.settlesIn = () => left;
    await assert.rejects(f.prepare(f.request()), (error: any) =>
      error instanceof DatePreparationArriving && error.retryAtMs === f.started + f.clock() + 60_000, String(left));
    assert.equal(f.effects(), 0);
  }
});

test("an arrival about to settle is waited for, and a note that has its date is never delayed", async () => {
  const f = fixture(0);
  f.advance(1_000);
  arriving(f, 0, 4_000);
  assert.equal((await f.prepare(f.request())).datePreparation?.kind, "date-manager-before-plan");
  arriving(f, 0, 600_000);
  const asked = f.clock();
  assert.equal((await f.prepare(f.request())).content, f.content());
  assert.equal(f.clock(), asked);
});

test("a revision that arrives during the preparation: FDM writes nothing, and the refusal still says when to retry", async () => {
  const f = fixture(0);
  f.advance(1_000);
  f.fdm.manual = () => arriving(f, 0, f.clock() + 60_000);
  const before = f.content();
  await assert.rejects(f.prepare(f.request()), (error) => error instanceof DatePreparationArriving);
  assert.equal(f.effects(), 1);
  assert.equal(f.content(), before);
});

test("a revision announced while the note is being opened: the command is not sent, so FDM keeps no pass for later", async () => {
  const f = fixture(0);
  f.advance(1_000);
  // Real FDM 1.7.0 defers the manual pass while Sync has a revision queued: it would act later.
  f.fdm.manual = () => { f.fdm.modifyTimers.set(f.file.path, {}); };
  f.onOpen = () => { f.fdm.isArriving = () => true; };
  const before = f.content();
  await assert.rejects(f.prepare(f.request()), (error) => error instanceof DatePreparationArriving);
  assert.equal(f.commands(), 0);
  assert.equal(f.content(), before);
  // The bytes changed meanwhile: nothing is proven, so it is not the lock-free refusal.
  const g = fixture(0);
  g.advance(1_000);
  g.onOpen = () => { g.fdm.isArriving = () => true; g.schedule(500, () => g.write(g.content() + "suite\n")); };
  await assert.rejects(g.prepare(g.request()), (error) => error instanceof DatePreparationError && !(error instanceof DatePreparationUnchanged));
  assert.equal(g.commands(), 0);
});

test("a failed preparation is reported as unchanged only when the bytes are the same and FDM is idle", async () => {
  const outcome = async (manual: (f: ReturnType<typeof fixture>) => void) => {
    const f = fixture(0);
    f.advance(1_000);
    f.fdm.manual = () => manual(f);
    try { await f.prepare(f.request()); } catch (error) { return error; }
    return assert.fail("the preparation must fail");
  };
  // FDM ignores the note (excluded folder, another of its own rules).
  assert.ok(await outcome(() => undefined) instanceof DatePreparationUnchanged);
  const locked = [
    // It still owes a pass, a header date moved, or the build does not say whether it is idle.
    await outcome((f) => { f.fdm.processingFiles.add(f.file.path); }),
    await outcome((f) => f.write(f.content().replace("statut: actif", "statut: actif\nmodification: 2026-10-27T10:00"))),
    await outcome((f) => { delete f.fdm.processingFiles; }),
    // An FDM build that renamed a queue, gave it another shape or keys it by file:
    // its pass is pending (here, FDM's own rate limit) and the Bridge cannot see it.
    await outcome((f) => { delete f.fdm.manualPending; f.fdm.pendingManual = new Set([f.file.path]); f.schedule(70_000, () => f.dateNow()); }),
    await outcome((f) => { f.fdm.manualPending = { [f.file.path]: true }; f.schedule(70_000, () => f.dateNow()); }),
    await outcome((f) => { f.fdm.modifyTimers = new Map([[f.file, {}]]); f.schedule(70_000, () => f.dateNow()); }),
    // FDM reloaded during the last second: the new instance was never asked.
    await outcome((f) => { f.schedule(55_100, () => { f.reload(); }); }),
  ];
  for (const error of locked) assert.ok(error instanceof DatePreparationError && !(error instanceof DatePreparationUnchanged), String(error));
});
