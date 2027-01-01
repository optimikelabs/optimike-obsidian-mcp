// The previous text is kept before every covered write, and a write that cannot keep it does not happen.
// Sections can run apart: `writes`, `cuts` (or `cuts before`, `cuts after`), `settings`, `store`.
import { startServer, sha256, UndoVault } from "./test-support/undo-vault.mjs";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
const { UndoStore } = await import("../dist/services/operations/undoStore.js");

const vault = await new UndoVault().listen();
const read = (file, sql, ...args) => { const db = new DatabaseSync(file, { readOnly: true }); try { return db.prepare(sql).all(...args).map((row) => ({ ...row })); } finally { db.close(); } };
const reset = () => { vault.notes.clear(); vault.before = vault.after = undefined; vault.effects = [];
  vault.set("Edit.md", "\uFEFF---\r\nstatut: actif\r\n---\r\nancien 🌿\r\nfin sans saut"); vault.set("Move.md", "corps\n"); vault.set("Link.md", "voir [[Move|x]]\n");
  vault.set("Drop.md", "à supprimer\n"); vault.folders.add("Dossier"); };
/** One write of each covered kind, with the path it touches. */
const writes = {
  text: ["obsidian_text_patch", { path: "Edit.md", operations: [{ op: "replace_literal", search: "ancien", replacement: "nouveau" }] }, "Edit.md"],
  frontmatter: ["obsidian_frontmatter_patch", { path: "Edit.md", operations: [{ op: "set", key: "statut", value: "clos" }] }, "Edit.md"],
  replace: ["obsidian_note_replace", { path: "Drop.md", nextContent: "tout neuf\n" }, "Drop.md"],
  create: ["obsidian_note_create", { path: "Neuve.md", content: "neuve\n" }, "Neuve.md"],
  move: ["obsidian_note_move", { sourcePath: "Move.md", destinationPath: "Dossier/Move 2.md" }, "Move.md"],
  delete: ["obsidian_note_delete", { path: "Drop.md" }, "Drop.md"],
};

const sections = process.argv.slice(2);
const runs = (section) => sections.length === 0 || sections.includes(section);
const name = `capture-${process.pid}`;
let server;
try {
  if (runs("writes") || runs("cuts") || runs("settings")) server = await startServer(vault, { name });
  if (runs("writes")) {
  // --- Kept texts: exact, before the effect, and settled ------------------------------------------------------------
  for (const [kind, [family, args]] of Object.entries(writes)) {
    reset();
    const before = vault.bytes();
    let keptBeforeEffect;
    vault.before = () => { keptBeforeEffect = read(server.undoFile, "SELECT count(*) AS n FROM changes WHERE outcome = 'prepared'")[0].n; };
    const receipt = await server.write(family, args);
    assert.equal(receipt.refusal, undefined, kind);
    assert.equal(keptBeforeEffect, 1, `${kind}: the text is durable before the effect`);
    const store = new UndoStore(server.undoFile, { retentionDays: 30, maxBytes: 1e9 });
    const change = store.getChange(receipt.planRef.split(":").at(-1));
    assert.equal(change.changeRef, receipt.planRef);
    assert.equal(change.tool, family);
    assert.equal(change.outcome, "committed", kind);
    const kept = store.imagePaths(change.operationId);
    assert.deepEqual(kept.map((image) => image.path), kind === "create" ? [] : kind === "move" ? ["Link.md", "Move.md"] : [args.path]);
    for (const image of kept) assert.equal(store.imageText(change.operationId, image.path), before[image.path], `${kind}: exact bytes`);
    store.close();
  }

  // --- Another program holds the undo file: refused before the effect, then it heals by itself ----------------------
  for (const [kind, [family, args]] of Object.entries(writes)) {
    reset();
    const before = vault.bytes(), key = randomUUID();
    const planned = await server.call(`${family}_plan`, { ...args, idempotencyKey: key });
    const holder = new DatabaseSync(server.undoFile);
    holder.exec("BEGIN IMMEDIATE");
    const started = Date.now();
    const receipt = await server.call(`${family}_apply`, { planRef: planned.planRef, idempotencyKey: key });
    const waited = Date.now() - started;
    holder.exec("ROLLBACK"); holder.close();
    assert.equal(receipt.outcome, "rejected", `${kind}: ${JSON.stringify(receipt)}`);
    assert.equal(receipt.refusal.reasonCode, "undo_capture_failed", kind);
    assert.equal(receipt.refusal.mutationMayHaveApplied, false);
    assert.deepEqual(vault.bytes(), before, `${kind}: not one byte written`);
    assert.deepEqual(vault.effects, [], `${kind}: no effect was requested`);
    assert.ok(waited < 6000, `${kind}: bounded wait, ${waited} ms`);
    assert.equal((await server.write(family, args)).refusal, undefined, `${kind}: works again once the file is free`);
  }

  // --- The disk refuses the kept text (simulated inside SQLite) -------------------------------------------------------
  reset();
  const full = new DatabaseSync(server.undoFile);
  full.exec("CREATE TRIGGER full BEFORE INSERT ON images BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END");
  for (const kind of ["text", "move", "delete"]) {
    const [family, args] = writes[kind], before = vault.bytes();
    const receipt = await server.write(family, args);
    assert.equal(receipt.refusal?.reasonCode, "undo_capture_failed", kind);
    assert.deepEqual(vault.bytes(), before, kind);
  }
  full.exec("DROP TRIGGER full"); full.close();

  }
  if (runs("cuts")) {
  // --- The server is cut just before and just after the effect ------------------------------------------------------
  for (const when of ["before", "after"]) if (runs("cuts") && (sections.length === 0 || !sections.includes(when === "before" ? "after" : "before"))) for (const kind of ["text", "move", "delete", "create"]) {
    if (when === "after" && kind === "create") continue;
    reset();
    const [family, args, touched] = writes[kind], before = vault.bytes(), key = randomUUID();
    const planned = await server.call(`${family}_plan`, { ...args, idempotencyKey: key });
    let cut;
    const reached = new Promise((resolve) => { vault[when] = async () => { vault[when] = undefined; await server.kill(); resolve(); return when === "before" ? new Promise(() => {}) : "drop"; }; });
    server.call(`${family}_apply`, { planRef: planned.planRef, idempotencyKey: key }).catch(() => { cut = true; });
    await reached;
    if (when === "before") assert.deepEqual(vault.bytes(), before);
    else assert.notDeepEqual(vault.bytes(), before);
    const operationId = planned.planRef.split(":").at(-1);
    assert.equal(read(server.undoFile, "SELECT outcome FROM changes WHERE operation_id = ?", operationId)[0].outcome, "prepared");
    if (kind !== "create") {
      const store = new UndoStore(server.undoFile, { retentionDays: 30, maxBytes: 1e9 });
      assert.equal(store.imageText(operationId, touched), before[touched], `${kind} cut ${when}: the text is on disk`);
      store.close();
    }
    server = await startServer(vault, { name });
  }

  }
  if (runs("settings")) {
  // --- Uncovered writes are listed ------------------------------------------------------------------------------------
  reset();
  await server.call("obsidian_update_note", { targetType: "filePath", targetIdentifier: "Directe.md", content: "x", modificationType: "wholeFile", wholeFileMode: "overwrite", createIfNeeded: true });
  const last = read(server.undoFile, "SELECT * FROM changes ORDER BY seq DESC LIMIT 1")[0];
  assert.equal(last.kind, "other");
  assert.equal(last.tool, "obsidian_update_note");
  assert.deepEqual(JSON.parse(last.other_paths), ["Directe.md"]);
  assert.equal(last.unavailable_reason, "undo_not_recorded");
  assert.match(last.connection, /^[a-f0-9]{64}$/u);
  const listed = read(server.undoFile, "SELECT count(*) AS n FROM changes")[0].n;
  await server.call("obsidian_manage_tags", { filePath: "Edit.md", operation: "list", tags: [] });
  await server.call("obsidian_text_patch_plan", { ...writes.text[1], idempotencyKey: randomUUID() });
  assert.equal(read(server.undoFile, "SELECT count(*) AS n FROM changes")[0].n, listed, "reads and plans are not changes");
  // Written, answer lost: it may have been written. Refused before any effect: nothing to list.
  const overwrite = { targetType: "filePath", targetIdentifier: "Directe.md", content: "y", modificationType: "wholeFile", wholeFileMode: "overwrite", overwriteIfExists: true };
  vault.losePut = true;
  const lost = await server.call("obsidian_update_note", overwrite);
  vault.losePut = false;
  assert.equal(lost.isError, true, JSON.stringify(lost));
  assert.deepEqual(read(server.undoFile, "SELECT tool, outcome FROM changes ORDER BY seq DESC LIMIT 1"), [{ tool: "obsidian_update_note", outcome: "uncertain" }]);
  assert.equal((await server.call("obsidian_update_note", { ...overwrite, targetIdentifier: "Absente.md", createIfNeeded: false })).isError, true);
  assert.equal(read(server.undoFile, "SELECT count(*) AS n FROM changes")[0].n, listed + 1, "a refusal is not a change");

  // --- Retention 0: 4.1.0 behaviour, and what was kept is erased -----------------------------------------------------
  const secret = randomBytes(24).toString("hex");
  vault.set("Secret.md", `${secret}\n`);
  await server.write("obsidian_note_replace", { path: "Secret.md", nextContent: "remplacé\n" });
  const [{ body }] = read(server.undoFile, "SELECT body FROM images WHERE path = 'Secret.md'");
  const holds = () => ["", "-wal"].some((suffix) => { try { return readFileSync(server.undoFile + suffix).includes(Buffer.from(body)); } catch { return false; } });
  assert.equal(holds(), true);
  // A setting left empty is an absent setting: nothing is erased. The person learns where the texts are.
  for (const empty of ["", "  "]) {
    await server.close();
    server = await startServer(vault, { name, env: { MCP_OBSIDIAN_UNDO_RETENTION_DAYS: empty, MCP_OBSIDIAN_UNDO_MAX_MB: empty } });
    assert.equal(holds(), true, "an empty setting erases nothing");
    assert.match((await server.call("obsidian_runtime_status", {})).previousTexts, /kept 30 days for undo \(200 MB at most\): compressed, not encrypted, outside the vault/u);
    assert.ok(server.stderr().includes(`kept 30 days, not encrypted, in ${server.undoFile}\n`), server.stderr());
  }
  await server.close();
  server = await startServer(vault, { name, env: { MCP_OBSIDIAN_UNDO_RETENTION_DAYS: "0" } });
  reset();
  for (const [family, args] of [writes.text, writes.move, writes.create]) assert.equal((await server.write(family, args)).outcome, "committed");
  assert.equal(read(server.undoFile, "SELECT (SELECT count(*) FROM changes) + (SELECT count(*) FROM images) AS n")[0].n, 0);
  assert.equal(holds(), false, "the erased bytes are gone from the file");
  // Without undo, nothing reads the note before the move is sent: the refusal of Obsidian is explained all the same.
  reset();
  const [family, args] = writes.move, key = randomUUID(), planned = await server.call(`${family}_plan`, { ...args, idempotencyKey: key });
  vault.set(args.sourcePath, `${vault.notes.get(args.sourcePath)}by hand\n`);
  const conflict = await server.call(`${family}_apply`, { planRef: planned.planRef, idempotencyKey: key });
  assert.deepEqual([conflict.outcome, conflict.refusal?.reasonCode, vault.notes.has(args.sourcePath)], ["conflict", "content_changed_since_plan", true], JSON.stringify(conflict));
  assert.match((await server.call("obsidian_runtime_status", {})).previousTexts, /^No previous text is kept/u);
  assert.equal(server.stderr().includes("Undo:"), false);
  assert.equal((await server.client.listTools()).tools.some((tool) => tool.name.startsWith("obsidian_undo")), false);

  }
  if (runs("store")) {
  // --- What is kept is what the sealed operation is about to replace ---------------------------------------------------
  {
    Object.assign(process.env, { OBSIDIAN_API_KEY: "fixture-key", OBSIDIAN_BASE_URL: "http://127.0.0.1:1" });
    const { UndoCapture } = await import("../dist/services/operations/undoRecorder.js");
    const prepared = [], notes = { "N.md": "scellé", "V.md": "[[N]]" };
    const capture = new UndoCapture({ enabled: true, prepare: (change, images) => prepared.push(images.map((image) => image.text)) },
      async (note) => ({ path: note, content: notes[note], sha256: sha256(notes[note]) }), async () => []);
    const row = { operationId: "a", path: "N.md", bindingFingerprint: "b" }, sealed = Object.entries(notes).map(([note, text]) => ({ path: note, sha256: sha256(text) }));
    const before = () => capture.before(row, { kind: "move", changeRef: "r", tool: "t", newPath: "M.md" }, sealed);
    assert.equal(await before(), undefined);
    for (const changed of ["N.md", "V.md"]) {
      const text = notes[changed];
      notes[changed] = "écrit entre-temps";
      assert.deepEqual(await before(), { outcome: "conflict", reason: "content_changed_since_plan" }, changed);
      notes[changed] = text;
    }
    assert.deepEqual(prepared, [["scellé", "[[N]]"]], "a text that is not the sealed one is never kept");
  }

  // --- Store: size limit, retention, damaged file --------------------------------------------------------------------
  const folder = mkdtempSync(path.join(os.tmpdir(), "undo-store-"));
  try {
    let now = 1_800_000_000_000;
    const file = path.join(folder, "store.sqlite"), noise = () => randomBytes(30_000).toString("hex");
    const change = (operationId) => ({ operationId, changeRef: operationId, kind: "edit", tool: "t", path: "N.md", newPath: null, otherPaths: [], connection: null, client: null,
      runId: null, runIndex: null, outcome: "committed", binding: null, dateKeys: [], afterUndatedSha256: null, unavailableReason: null });
    let store = new UndoStore(file, { retentionDays: 30, maxBytes: 80_000, now: () => now });
    for (const id of ["a", "b", "c", "d"]) store.putChange(change(id), [{ path: "N.md", text: noise(), role: "self" }]);
    assert.deepEqual([...store.changes()].map((item) => [item.operationId, item.unavailableReason]),
      [["d", null], ["c", null], ["b", "undo_text_expired"], ["a", "undo_text_expired"]], "the oldest texts leave first and say so");
    assert.equal(store.imageText("a", "N.md"), undefined);
    const big = randomBytes(200_000).toString("hex");
    store.putChange(change("e"), [{ path: "N.md", text: big, role: "self" }]);
    assert.equal(store.imageText("e", "N.md"), big, "the write in progress always keeps its text");
    now += 31 * 86_400_000;
    store.putChange(change("f"), []);
    assert.deepEqual([...store.changes()].map((item) => item.operationId), ["f"]);
    store.close();
    const damaged = new DatabaseSync(file); damaged.exec("PRAGMA wal_checkpoint(TRUNCATE)"); damaged.close();
    const { existsSync, readFileSync, utimesSync, writeFileSync } = await import("node:fs"), noiseFile = randomBytes(8192);
    writeFileSync(file, noiseFile);
    utimesSync(file, now / 1000, now / 1000);
    store = new UndoStore(file, { retentionDays: 30, maxBytes: 1e6, now: () => now });
    store.putChange(change("g"), []);
    assert.equal(store.getChange("g").operationId, "g", "a damaged file never blocks the writes");
    assert.deepEqual([store.replacements, store.earlierLost, readFileSync(file).equals(noiseFile)], [1, true, true], "its bytes stay aside");

    // One error that opening again cures changes nothing.
    const { prepare } = DatabaseSync.prototype;
    let failures = 1;
    DatabaseSync.prototype.prepare = function (sql) {
      if (failures-- > 0) throw Object.assign(new Error("database disk image is malformed"), { errcode: 11 });
      return prepare.call(this, sql);
    };
    try { assert.equal(store.getChange("g").operationId, "g"); } finally { DatabaseSync.prototype.prepare = prepare; }
    assert.equal(store.replacements, 1);

    // The damaged file leaves with the texts of its time, not before.
    now += 29 * 86_400_000;
    store.putChange(change("h"), []);
    assert.equal(existsSync(file), true);
    now += 2 * 86_400_000;
    store.putChange(change("i"), []);
    assert.deepEqual([existsSync(file), store.earlierLost], [false, false]);
    store.close();
    store = new UndoStore(file, { retentionDays: 30, maxBytes: 1e6, now: () => now });
    assert.equal(store.getChange("i").operationId, "i", "the first file is gone, the next one is still used");

    // A database that cannot grow, as SQLite itself says it.
    store.connection.exec("PRAGMA max_page_count=1");
    assert.throws(() => store.putChange(change("j"), [{ path: "N.md", text: big, role: "self" }]), (error) => error.details.reasonCode === "disk_full");
    store.close();
    const { ObsidianNoteReplaceJournal } = await import("../dist/services/operations/obsidianNoteReplaceJournal.js");
    const journal = new ObsidianNoteReplaceJournal(path.join(folder, "journal.sqlite"));
    const small = journal.create({ idempotencyKey: "petit", path: "N.md", nextContent: "x", beforeSha256: "a", afterSha256: "b", bindingFingerprint: "c", requestDigest: "d" });
    journal.db.exec("PRAGMA max_page_count=1");
    assert.throws(() => journal.create({ idempotencyKey: "k", path: "N.md", nextContent: big, beforeSha256: "a", afterSha256: "b", bindingFingerprint: "c", requestDigest: "d" }),
      (error) => error.details.reasonCode === "disk_full" && error.details.mutationMayHaveApplied === false);
    // Upkeep that finds no room waits: what the journal knows stays readable.
    journal.nextPurgeAt = 0;
    DatabaseSync.prototype.prepare = function (sql) {
      if (/^\s*(?:UPDATE|DELETE)/u.test(sql)) throw Object.assign(new Error("database or disk is full"), { errcode: 13 });
      return prepare.call(this, sql);
    };
    try { assert.equal(journal.get(small.operationId).status, "planned"); } finally { DatabaseSync.prototype.prepare = prepare; }
    journal.close();

    // Without Obsidian no attempt is recorded before the note is written: a full disk must not read as "nothing written",
    // which the publication takes for a proof and records as a refusal.
    const { applyHeadlessNoteReplace } = await import("../dist/services/operations/headlessNoteReplaceApply.js"), { config } = await import("../dist/config/index.js");
    const headless = new ObsidianNoteReplaceJournal(path.join(folder, "headless.sqlite")), configured = Object.getOwnPropertyDescriptor(config, "headlessCreateSaveJournalDirectory");
    const publication = headless.create({ idempotencyKey: "h", path: "N.md", nextContent: "x", beforeSha256: "a", afterSha256: "b", bindingFingerprint: "c", requestDigest: "d", headlessMarkdown: { family: "note-replace" } });
    let asked = 0, written = false, failing = 0;
    // Required by the first check only: this test keeps no real save journal.
    Object.defineProperty(config, "headlessCreateSaveJournalDirectory", { configurable: true, get: () => asked++ === 0 ? folder : undefined });
    DatabaseSync.prototype.prepare = function (sql) {
      if (/^\s*UPDATE obsidian_note_replace_plans/u.test(sql) && failing-- > 0) throw Object.assign(new Error("database or disk is full"), { errcode: 13 });
      return prepare.call(this, sql);
    };
    try {
      const result = await applyHeadlessNoteReplace(headless, { replacementCommand: async () => ({ command: {} }), reserveReplacement: (command) => command,
        replaceNote: async () => { written = true; failing = 1; return { phase: "committed" }; }, appliedDates: () => undefined }, publication);
      assert.deepEqual([written, result.status], [true, "outcome_unknown"], "a written note is never recorded as refused");
    } finally { DatabaseSync.prototype.prepare = prepare; if (configured) Object.defineProperty(config, "headlessCreateSaveJournalDirectory", configured); }
    headless.close();

    // A server that cannot start says that the disk is full.
    const { exec } = DatabaseSync.prototype;
    DatabaseSync.prototype.exec = function (sql) {
      if (/journal_mode/u.test(sql)) throw Object.assign(new Error("database or disk is full"), { errcode: 13 });
      return exec.call(this, sql);
    };
    try { assert.throws(() => new ObsidianNoteReplaceJournal(path.join(folder, "start.sqlite")), (error) => error.details?.reasonCode === "disk_full"); } finally { DatabaseSync.prototype.exec = exec; }

    // Another server holds the file: work nobody asked for never waits for it, and ends as soon as it is free.
    const { UndoRecorder } = await import("../dist/services/operations/undoRecorder.js"), held = path.join(folder, "held.sqlite");
    const recorder = new UndoRecorder(held, { retentionDays: 30, maxBytes: 1e6 });
    recorder.store.putChange({ ...change("held"), outcome: "prepared" }, []);
    const holder = new DatabaseSync(held);
    holder.exec("BEGIN IMMEDIATE");
    const started = performance.now();
    recorder.settled("held", "committed");
    recorder.store.nextPurgeAt = 0;
    assert.equal(recorder.store.withoutWaiting(() => recorder.store.purgeIfDue()), false, "busy is told, not waited for");
    assert.ok(performance.now() - started < 400, `${performance.now() - started} ms`);
    assert.equal(recorder.store.getChange("held").outcome, "prepared");
    holder.exec("ROLLBACK");
    for (let i = 0; i < 40 && recorder.store.getChange("held").outcome === "prepared"; i++) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(recorder.store.getChange("held").outcome, "committed");
    // The hourly purge neither waits, and comes back a second later.
    const { mock } = await import("node:test"), purged = path.join(folder, "purged.sqlite");
    let clock = Date.now();
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const hourly = new UndoRecorder(purged, { retentionDays: 30, maxBytes: 1e6, now: () => clock }), other = new DatabaseSync(purged);
      hourly.store.putChange(change("old"), []);
      clock += 31 * 86_400_000;
      other.exec("BEGIN IMMEDIATE");
      const due = performance.now();
      mock.timers.tick(60 * 60 * 1000);
      assert.ok(performance.now() - due < 400, `the purge took ${performance.now() - due} ms`);
      assert.ok(hourly.store.getChange("old"));
      other.exec("ROLLBACK");
      other.close();
      mock.timers.tick(1_000);
      assert.equal(hourly.store.getChange("old"), undefined);
      hourly.close();
    } finally { mock.timers.reset(); }
    // Closed while the file is held: what was learned is still recorded.
    holder.exec("BEGIN IMMEDIATE");
    recorder.settled("held", "not_applied");
    holder.exec("ROLLBACK");
    recorder.close();
    assert.deepEqual(holder.prepare("SELECT outcome FROM changes").all().map((row) => row.outcome), ["not_applied"]);
    // Still held when the server stops: it has nine seconds to exit in all, and an undo asks the operation itself.
    const stopping = new UndoRecorder(held, { retentionDays: 30, maxBytes: 1e6 });
    for (let id = 0; id < 30; id++) stopping.store.putChange({ ...change(`stop-${id}`), outcome: "prepared" }, []);
    holder.exec("BEGIN IMMEDIATE");
    for (let id = 0; id < 30; id++) stopping.settled(`stop-${id}`, "committed");
    const stop = performance.now();
    stopping.close();
    assert.ok(performance.now() - stop < 400, `closing took ${performance.now() - stop} ms`);
    holder.exec("ROLLBACK");
    holder.close();

    // Another server left this file: go on in the same new one.
    const shared = path.join(folder, "shared.sqlite"), late = new UndoStore(shared, { retentionDays: 30, maxBytes: 1e6 });
    late.putChange(change("k"), []);
    writeFileSync(`${shared}.r2`, "");
    late.putChange(change("l"), []);
    late.close();
    assert.deepEqual([late.replacements, read(`${shared}.r2`, "SELECT operation_id AS id FROM changes")], [1, [{ id: "l" }]]);

    // Four servers start the same new file at once: SQLite says "locked" without waiting. Opening again is enough.
    const opening = DatabaseSync.prototype.exec, raced = path.join(folder, "raced.sqlite");
    const failOpening = (code, times) => { DatabaseSync.prototype.exec = function (sql) {
      if (/journal_mode/u.test(sql) && times-- > 0) throw Object.assign(new Error("synthetic"), { errcode: code });
      return opening.call(this, sql);
    }; };
    try {
      failOpening(5, 3);
      const patient = new UndoStore(raced, { retentionDays: 30, maxBytes: 1e6 });
      patient.putChange(change("m"), []);
      assert.deepEqual([patient.replacements, patient.getChange("m").operationId], [0, "m"], "locked is not damaged");
      patient.close();
      // Locked for good: refused after the ordinary delay, never replaced.
      failOpening(5, Infinity);
      assert.throws(() => new UndoStore(raced, { retentionDays: 30, maxBytes: 1e6, busyTimeoutMs: 100 }), (error) => error.errcode === 5);
      // A file shorter than it says (SQLITE_IOERR_SHORT_READ) is a damaged file.
      failOpening(522, 2);
      const short = new UndoStore(raced, { retentionDays: 30, maxBytes: 1e6 });
      short.putChange(change("n"), []);
      assert.deepEqual([short.replacements, short.getChange("n").operationId], [1, "n"]);
      short.close();
    } finally { DatabaseSync.prototype.exec = opening; }
  } finally { try { rmSync(folder, { recursive: true, force: true }); } catch { /* A failed check left the store open. */ } }
  }
  console.log("test-undo-capture: ok");
} finally {
  await server?.close().catch(() => {});
  await vault.close();
}
process.exit(process.exitCode ?? 0);
