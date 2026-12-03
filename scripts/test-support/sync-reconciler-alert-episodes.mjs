import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { isolatedStateDirectory } from "./isolated-state.mjs";

const configVault = path.join(isolatedStateDirectory, "config-vault");
mkdirSync(configVault);
process.env.OBSIDIAN_RUNTIME_MODE = "headless-filesystem";
process.env.OBSIDIAN_VAULT = configVault;
process.env.OPTIMIKE_VAULT_TIMEZONE = "UTC";

const { SyncReconciler } = await import("../../dist/services/syncReconciler/reconciler.js");
const { SyncReconcilerLedger } = await import("../../dist/services/syncReconciler/ledger.js");
const { alertIdentity, groupedInIncident } = await import("../../dist/services/syncReconciler/alerts.js");
const { setActiveSyncReconciler } = await import("../../dist/services/syncReconciler/registry.js");
const { registerSyncAlertsTool, syncAlertsView } = await import("../../dist/mcp-server/tools/syncAlertsTool/registration.js");

const MIN = 60_000;
const unverified = (path, reason) => ({
  kind: "check_unverified", path, missingLines: [], revivedLines: [], severity: "alert", certainty: "unknown", reason,
});
const loss = {
  kind: "server_content_missing", path: "Note.md", operationId: "op-1",
  missingLines: ["Ligne perdue."], revivedLines: [], severity: "alert",
};

function fixture(t, name, { writer = true, stableMs, lossImmediate } = {}) {
  const vaultRoot = path.join(isolatedStateDirectory, name);
  mkdirSync(vaultRoot);
  const ledger = new SyncReconcilerLedger(path.join(vaultRoot, "ledger.sqlite"));
  t.after(() => ledger.close());
  let now = Date.UTC(2026, 11, 3);
  const notes = new Map(), failed = new Set(), findings = new Map(), detectionFailed = new Set();
  const service = new SyncReconciler({
    vaultRoot, ledger, now: () => now, serverDevices: ["server"], alertStableMs: stableMs, alertLossImmediate: lossImmediate,
    history: {
      async list(note) {
        if (failed.has(note)) throw Error("network down");
        return { versions: [], complete: true };
      },
      state: () => ({ state: "ready" }), close() {},
    },
    runner: {
      async run({ path }) {
        if (detectionFailed.has(path)) throw Error("detection unavailable");
        return { findings: findings.get(path) ?? [], head: null, publishedOperations: [] };
      },
    },
    ...(writer ? { alertWriter: {
      folder: "Sync alerts",
      async create(path, content, key) {
        assert.ok(!notes.has(path), `second creation of ${path}`);
        notes.set(path, content);
        return { operationId: key, outcome: "committed" };
      },
      async setState(path, state, at, key) {
        assert.ok(notes.has(path), path);
        return { operationId: key, outcome: "committed" };
      },
    } } : {}),
  });
  const check = async note => {
    const row = ledger.watched().find(w => w.path === note);
    if (!row) ledger.watch(note, now + 24 * 60 * MIN, now, now);
    return service.check(row ?? ledger.watched().find(w => w.path === note));
  };
  const advance = (minutes, wallMinutes = minutes) => {
    now += wallMinutes * MIN;
    ledger.advanceObserved(minutes * MIN);
  };
  const incidents = () => syncAlertsView(service, { state: "open" }).alerts.filter(a => a.scope === "vault");
  const writeLocal = (name, lines) => writeFileSync(path.join(vaultRoot, name), lines.join("\n") + "\n");
  return { ledger, service, vaultRoot, writeLocal, notes, failed, findings, detectionFailed, check, advance, incidents, now: () => now };
}

test("F: every 35-minute outage on the same note produces an incident", async t => {
  const f = fixture(t, "outages");
  const note = "Note.md";
  const seen = new Set();
  for (let cycle = 1; cycle <= 3; cycle++) {
    f.failed.add(note);
    const outcome = await f.check(note);
    assert.deepEqual(outcome.findings, [unverified(note, "network down")]);
    assert.deepEqual(f.service.proposals()[0].findings, outcome.findings);
    const openedAt = f.now();
    f.advance(35);
    await f.service.deliverAlerts();
    const [incident] = f.incidents();
    assert.equal(f.incidents().length, 1, `outage ${cycle}: open incident in MCP`);
    assert.equal(f.notes.size, cycle, `outage ${cycle}: one new note`);
    assert.ok(f.notes.has(incident.note.path));
    assert.ok(!seen.has(incident.alertId), `outage ${cycle}: a distinct identifier`);
    seen.add(incident.alertId);
    assert.equal(f.ledger.alert(incident.alertId).createdAtMs, openedAt);
    f.failed.delete(note);
    await f.check(note);
    assert.equal(f.incidents().length, 0);
    // The third outage opens at the same wall time as the second after a clock correction.
    f.advance(60, cycle === 2 ? -35 : 60);
  }
});

test("G: only access failures join an incident, even on a note already unverified", async t => {
  const f = fixture(t, "grouping");
  const big = unverified("Grosse.md", "history_too_large: 3 older versions not judged");
  const truncated = unverified("Tronquee.md", "history_truncated");
  for (const finding of [big, truncated]) {
    f.findings.set(finding.path, [finding]);
    await f.check(finding.path);
  }
  f.findings.set(loss.path, [loss]);
  await f.check(loss.path);
  f.advance(35);
  await f.service.deliverAlerts();
  assert.equal(f.incidents().length, 0, "limited history never opens an incident");
  assert.equal(f.notes.size, 3, "the two limitations and the cited loss have their own notes");
  assert.ok([...f.notes.values()].some(content => content.includes(loss.missingLines[0])));

  f.failed.add(big.path);
  f.failed.add(loss.path);
  await f.check(big.path);
  await f.check(loss.path);
  f.advance(35);
  await f.service.deliverAlerts();
  assert.equal(f.incidents().length, 1, "the later outage opens an incident");
  const [incident] = f.incidents();
  assert.equal(f.notes.size, 4, "the outage has a fourth, separate note");
  assert.equal(groupedInIncident({ ...big, checkFailure: "history", revivedLines: ["Une ligne revenue."] }), false);
  assert.match(f.notes.get(incident.note.path), /\[\[Grosse\]\]/u);
  assert.match(f.notes.get(incident.note.path), /\[\[Note\]\]/u);
  assert.ok(!f.notes.get(incident.note.path).includes(loss.missingLines[0]));
  assert.equal(f.ledger.alert(alertIdentity(null, loss)).state, "open");
  f.failed.clear();
  await f.check(big.path);
  await f.check(loss.path);
  assert.equal(f.incidents().length, 0, "history access recovered, despite the permanent limitation");

  f.detectionFailed.add("Detection.md");
  await f.check("Detection.md");
  f.advance(35);
  await f.service.deliverAlerts();
  assert.equal(f.incidents().length, 0, "a failure outside the history read stays individual");
  assert.equal(f.notes.size, 5);
});

test("H: a briefly closed, unwritten loss is due in its original episode", async t => {
  const f = fixture(t, "flapping");
  const id = alertIdentity(null, loss);
  f.findings.set(loss.path, [loss]);
  await f.check(loss.path);
  f.advance(25);
  await f.service.deliverAlerts();
  assert.equal(f.notes.size, 0);
  f.findings.delete(loss.path);
  await f.check(loss.path);
  f.advance(1);
  f.findings.set(loss.path, [loss]);
  await f.check(loss.path);
  f.advance(4);
  await f.service.deliverAlerts();
  assert.equal(f.ledger.alert(id).noteState, "open", "the original delay expires after 30 observed minutes");
  assert.equal(f.notes.size, 1);
});

test("a replacement with changed citations inherits the earlier deadline and keeps a distinct identifier", async t => {
  const f = fixture(t, "replacement");
  const original = { ...loss, kind: "local_copy_diverged", lostUid: 5, missingLines: ["Common.", "First."] };
  const sameLines = { ...original, lostUid: 6, missingLines: [...original.missingLines].reverse() };
  const replacement = { ...sameLines, missingLines: ["Common.", "Second."] };
  const id = alertIdentity(null, original);
  assert.equal(alertIdentity(null, sameLines), id);
  assert.notEqual(alertIdentity(null, replacement), id);

  f.findings.set(loss.path, [original]);
  await f.check(loss.path);
  f.advance(35);
  f.findings.set(loss.path, [replacement]);
  await f.check(loss.path);
  await f.service.deliverAlerts();
  assert.equal(f.notes.size, 1);
  assert.ok([...f.notes.values()][0].includes("Second."));
});

test("H: a 30-minute closure starts a fresh episode", async t => {
  const f = fixture(t, "separate-episodes");
  f.findings.set(loss.path, [loss]);
  await f.check(loss.path);
  f.advance(25);
  f.findings.delete(loss.path);
  await f.check(loss.path);
  f.advance(30, 1);
  f.findings.set(loss.path, [loss]);
  await f.check(loss.path);
  f.advance(29);
  await f.service.deliverAlerts();
  assert.equal(f.notes.size, 0);
  f.advance(1);
  await f.service.deliverAlerts();
  assert.equal(f.notes.size, 1);
});

for (const gap of [1, 30]) {
  test(`H: an incident closed ${gap} minute${gap > 1 ? "s" : ""} ${gap < 30 ? "keeps its identifier and its episode deadline" : "starts a fresh episode"}`, async t => {
    const f = fixture(t, `incident-gap-${gap}`);
    const note = "Intermittent.md";
    f.failed.add(note);
    await f.check(note);
    const [original] = f.incidents();
    f.advance(25);
    f.failed.delete(note);
    await f.check(note);
    assert.equal(f.incidents().length, 0);
    await f.service.deliverAlerts();
    f.advance(gap);
    f.failed.add(note);
    await f.check(note);
    const [reopened] = f.incidents();
    const deadline = gap < 30 ? 30 : 25 + gap + 30;
    let minute = 25 + gap;
    for (; minute < deadline; minute++) {
      await f.service.deliverAlerts();
      assert.equal(f.notes.size, 0, `no incident note at minute ${minute}`);
      f.advance(1);
    }
    await f.service.deliverAlerts();
    assert.equal(f.notes.size, 1, `the incident note at minute ${deadline}`);
    if (gap < 30) {
      assert.equal(reopened.alertId, original.alertId);
      assert.equal(f.ledger.alert(reopened.alertId).episodeId, f.ledger.alert(original.alertId).episodeId);
    } else assert.notEqual(reopened.alertId, original.alertId);
  });
}

test("H: a new identifier continuing a briefly closed loss keeps its episode deadline", async t => {
  const f = fixture(t, "continued-after-closure");
  const original = { ...loss, missingLines: ["Ligne perdue.", "Autre ligne."] };
  f.findings.set(loss.path, [original]);
  await f.check(loss.path);
  f.advance(20);
  f.findings.delete(loss.path);
  await f.check(loss.path);
  f.advance(5);
  // The same write's loss comes back with other citations: a new identifier, the same episode.
  f.findings.set(loss.path, [loss]);
  await f.check(loss.path);
  const replacement = f.ledger.alert(alertIdentity(null, loss));
  assert.notEqual(replacement.alertId, alertIdentity(null, original));
  assert.equal(replacement.episodeId, f.ledger.alert(alertIdentity(null, original)).episodeId);
  f.advance(4);
  await f.service.deliverAlerts();
  assert.equal(f.notes.size, 0);
  f.advance(1);
  await f.service.deliverAlerts();
  assert.equal(f.notes.size, 1, "due 30 observed minutes after the episode began");
});

test("an alert citing revived lines keeps its episode while the server adds lines", async t => {
  // Sync late: the server's copy gets a line more every 10 minutes, so the alert's identifier changes each time.
  const f = fixture(t, "revived-lines");
  const diverged = count => ({ kind: "local_copy_diverged", path: "N.md", lostDevice: "server", overwriterUid: 5, overwriterDevice: "server",
    missingLines: [], revivedLines: [...Array(count)].map((_, i) => `Ligne serveur ${i}.`), reason: "server_copy_differs_from_sync_head",
    severity: "alert" });
  const ids = new Set();
  for (let minute = 0; minute < 30; minute += 10) {
    const finding = diverged(minute / 10 + 1);
    ids.add(alertIdentity(null, finding));
    f.findings.set("N.md", [finding]);
    await f.check("N.md");
    f.advance(10);
  }
  assert.equal(ids.size, 3);
  assert.equal(new Set(f.ledger.alerts({}).map(a => a.episodeId)).size, 1, "one episode across identifiers");
  await f.service.deliverAlerts();
  assert.equal(f.notes.size, 1, "due 30 observed minutes after the first identifier");
});

test("alerts first seen together join an episode whatever their order", async t => {
  // B shares only the operation with C; C shares a line with the live alert A. B joins A's episode even when listed first.
  for (const order of ["operation first", "line first"]) {
    const f = fixture(t, `same-pass-${order.replace(" ", "-")}`);
    const a = { ...loss, operationId: undefined, kind: "server_overwrote_other" };
    f.findings.set(loss.path, [a]);
    await f.check(loss.path);
    f.advance(15);
    const b = { ...loss, kind: "server_write_never_published", missingLines: [], revivedLines: ["Autre ligne."], operationId: "op-3" };
    const c = { ...loss, operationId: "op-3" };
    f.findings.set(loss.path, order === "operation first" ? [b, c] : [c, b]);
    await f.check(loss.path);
    const episode = id => f.ledger.alert(alertIdentity(null, id)).episodeId;
    assert.equal(episode(b), episode(a), order);
    assert.equal(episode(c), episode(a), order);
  }
});

test("two servers sharing a ledger count observed time once", async t => {
  const vaultRoot = path.join(isolatedStateDirectory, "two-servers");
  mkdirSync(vaultRoot);
  const filename = path.join(vaultRoot, "ledger.sqlite");
  let now = Date.UTC(2026, 11, 3);
  const history = { async list() { return { versions: [], complete: true }; }, state: () => ({ state: "ready" }), close() {} };
  const servers = [0, 1].map(() => {
    const ledger = new SyncReconcilerLedger(filename);
    t.after(() => ledger.close());
    return { ledger, service: new SyncReconciler({ vaultRoot, ledger, history, serverDevices: ["server"], now: () => now, monotonicNow: () => now }) };
  });
  for (let minute = 0; minute <= 60; minute++) {
    for (const { service } of servers) await service.tick();
    now += MIN;
  }
  assert.equal(servers[0].ledger.observedNow(), 60 * MIN);
});

test("a restart after the wall clock moved back keeps counting observed time", async t => {
  const vaultRoot = path.join(isolatedStateDirectory, "clock-back-restart");
  mkdirSync(vaultRoot);
  const filename = path.join(vaultRoot, "ledger.sqlite");
  let now = Date.UTC(2026, 11, 3);
  const history = { async list() { return { versions: [], complete: true }; }, state: () => ({ state: "ready" }), close() {} };
  const run = async minutes => {
    const ledger = new SyncReconcilerLedger(filename);
    const service = new SyncReconciler({ vaultRoot, ledger, history, serverDevices: ["server"], now: () => now, monotonicNow: () => now });
    for (let minute = 0; minute <= minutes; minute++) { await service.tick(); if (minute < minutes) now += MIN; }
    service.stop();
    const observed = ledger.observedNow();
    ledger.close();
    return observed;
  };
  assert.equal(await run(10), 10 * MIN);
  now -= 60 * MIN; // the clock moved back an hour while no process ran
  assert.equal(await run(5), 15 * MIN, "the restarted process counts its five minutes");
});

function record(ledger, path, now, options = {}) {
  const finding = { ...loss, path, ...options.finding };
  const alertId = alertIdentity(null, finding);
  ledger.syncAlerts(path, [{ alertId, finding, grouped: options.grouped }], now);
  return alertId;
}

function walk(read, input, cursor) {
  const alerts = [];
  for (let page = 0; page < 500; page++) {
    const result = read({ ...input, ...(cursor ? { cursor } : {}) });
    alerts.push(...result.alerts);
    if (result.nextCursor === null) return alerts;
    cursor = result.nextCursor;
  }
  assert.fail("alert walk did not finish");
}

for (const state of ["open", "all", "closed"]) {
  test(`paging never repeats a transitioned alert (${state})`, t => {
    const f = fixture(t, `paging-${state}`);
    const { ledger } = f;
    const read = input => syncAlertsView(f.service, input);
    let now = f.now();
    const open = path => record(ledger, path, now++);
    const close = path => ledger.syncAlerts(path, [], now++);
    const a = open("A.md"), b = open("B.md");
    if (state === "closed") {
      close("A.md");
      close("B.md");
    }

    const input = { state, limit: 1 };
    const first = read(input);
    assert.deepEqual(first.alerts.map(row => row.alertId), [a]);
    assert.ok(first.nextCursor);
    if (state === "closed") {
      open("A.md");
      close("A.md");
    } else {
      close("A.md");
      open("A.md");
    }
    assert.deepEqual(ledger.alerts().map(row => row.alertId).sort(), [a, b].sort());
    const rest = walk(read, input, first.nextCursor);
    assert.deepEqual([...first.alerts, ...rest].map(row => row.alertId), [a, b]);
    const obsolete = Buffer.from(JSON.stringify({ v: 1, s: state, a: 1 })).toString("base64url");
    assert.throws(() => read({ ...input, cursor: obsolete }), /invalid_alerts_cursor/u);
  });
}

test("paging joins new records and uses live state after a process restart", () => {
  const vaultRoot = path.join(isolatedStateDirectory, "paging-restart");
  mkdirSync(vaultRoot);
  const filename = path.join(vaultRoot, "ledger.sqlite");
  let ledger = new SyncReconcilerLedger(filename);
  let a, b;
  try {
    a = record(ledger, "A.md", 100);
    record(ledger, "Closing.md", 101);
    b = record(ledger, "B.md", 102);
  } finally {
    ledger.close();
  }

  const script = `
    import assert from "node:assert/strict";
    import { SyncReconciler } from ${JSON.stringify(new URL("../../dist/services/syncReconciler/reconciler.js", import.meta.url).href)};
    import { SyncReconcilerLedger } from ${JSON.stringify(new URL("../../dist/services/syncReconciler/ledger.js", import.meta.url).href)};
    import { syncAlertsView } from ${JSON.stringify(new URL("../../dist/mcp-server/tools/syncAlertsTool/registration.js", import.meta.url).href)};
    const [filename, vaultRoot, cursor] = process.argv.slice(1);
    const ledger = new SyncReconcilerLedger(filename);
    try {
      const service = new SyncReconciler({
        ledger, vaultRoot, serverDevices: [], history: { state: () => ({ state: "ready" }) },
      });
      const input = { state: "open", limit: 1 };
      const page = syncAlertsView(service, { ...input, ...(cursor ? { cursor } : {}) });
      if (cursor) {
        assert.ok(page.nextCursor);
        const last = syncAlertsView(service, { ...input, cursor: page.nextCursor });
        assert.equal(last.nextCursor, null);
        console.log(JSON.stringify({ pid: process.pid, ids: [...page.alerts, ...last.alerts].map(alert => alert.alertId) }));
      } else {
        console.log(JSON.stringify({ pid: process.pid, ids: page.alerts.map(alert => alert.alertId), cursor: page.nextCursor }));
      }
    } finally {
      ledger.close();
    }
  `;
  const readInProcess = (...args) => {
    const child = spawnSync(process.execPath, ["--input-type=module", "--eval", script, filename, vaultRoot, ...args],
      { encoding: "utf8", timeout: 120_000 });
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(child.stdout.trim().split("\n").at(-1));
  };
  const first = readInProcess();
  assert.deepEqual(first.ids, [a]);
  assert.ok(first.cursor);
  // The first reader has exited. Change the ledger before the second reader starts.
  ledger = new SyncReconcilerLedger(filename);
  let d;
  try {
    ledger.syncAlerts("Closing.md", [], 103);
    // The wall clock can move back. The new row still comes after every existing row.
    d = record(ledger, "D.md", 99);
  } finally {
    ledger.close();
  }
  const resumed = readInProcess(first.cursor);
  assert.notEqual(resumed.pid, first.pid);
  assert.deepEqual(resumed.ids, [b, d]);
});

for (const legacyPaging of [false, true]) {
  test(`paging migrates 270 existing alerts (${legacyPaging ? "d61fe6ab" : "pre-pagination"})`, () => {
    const filename = path.join(isolatedStateDirectory, `legacy-alerts-${legacyPaging}.sqlite`);
    const db = new DatabaseSync(filename);
    const ids = { open: [], closed: [], all: [] };
    try {
      db.exec(`CREATE TABLE sync_reconciler_alerts (
        alert_id TEXT PRIMARY KEY, path TEXT NOT NULL, kind TEXT NOT NULL, finding_json TEXT NOT NULL,
        state TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0, created_at_ms INTEGER NOT NULL, opened_observed_ms INTEGER NOT NULL,
        closed_at_ms INTEGER, note_path TEXT, note_state TEXT NOT NULL DEFAULT 'none', note_revision INTEGER NOT NULL DEFAULT -1,
        note_operation_id TEXT, note_written_at_ms INTEGER, note_error TEXT, note_attempts INTEGER NOT NULL DEFAULT 0
      ) STRICT`);
      if (legacyPaging) db.exec(`ALTER TABLE sync_reconciler_alerts ADD COLUMN open_seq INTEGER;
        ALTER TABLE sync_reconciler_alerts ADD COLUMN closed_seq INTEGER`);
      const insert = db.prepare(`INSERT INTO sync_reconciler_alerts
        (alert_id, path, kind, finding_json, state, created_at_ms, opened_observed_ms, closed_at_ms)
        VALUES (?, ?, ?, ?, ?, ?, 0, ?)`);
      const sequences = legacyPaging && db.prepare("UPDATE sync_reconciler_alerts SET open_seq = ?, closed_seq = ? WHERE alert_id = ?");
      for (let i = 1; i <= 270; i++) {
        const finding = { ...loss, path: `Legacy-${i}.md` };
        const id = alertIdentity(null, finding);
        const state = i % 5 === 0 ? "closed" : "open";
        insert.run(id, finding.path, finding.kind, JSON.stringify(finding), state, i, state === "closed" ? 271 + i : null);
        if (sequences) sequences.run(500 - i, state === "closed" ? 500 - i : null, id);
        ids[state].push(id);
        ids.all.push(id);
      }
    } finally {
      db.close();
    }
    const ledger = new SyncReconcilerLedger(filename);
    try {
      const reconciler = new SyncReconciler({
        ledger, vaultRoot: configVault, serverDevices: [], history: { state: () => ({ state: "ready" }) },
      });
      // The first new record follows every migrated row, even with an older timestamp.
      const added = record(ledger, "New.md", 1);
      ids.open.push(added);
      ids.all.push(added);
      for (const [state, expected] of Object.entries(ids)) {
        const alerts = walk(params => syncAlertsView(reconciler, params), { state, limit: 37 });
        assert.deepEqual(alerts.map(row => row.alertId), expected);
      }
    } finally {
      ledger.close();
    }
  });
}

test("paging keys come from the database, whatever build inserts the row", () => {
  const vaultRoot = path.join(isolatedStateDirectory, "paging-any-writer");
  mkdirSync(vaultRoot);
  const filename = path.join(vaultRoot, "ledger.sqlite");
  let ledger = new SyncReconcilerLedger(filename);
  const raw = new DatabaseSync(filename);
  try {
    const first = record(ledger, "First.md", 100);
    // An older build still running inserts the way it always did: without created_seq.
    const legacy = { ...loss, path: "Older.md" };
    raw.prepare(`INSERT INTO sync_reconciler_alerts (alert_id, path, kind, finding_json, state, created_at_ms, opened_observed_ms)
      VALUES (?, ?, ?, ?, 'open', 101, 0)`).run(alertIdentity(null, legacy), legacy.path, legacy.kind, JSON.stringify(legacy));
    const last = record(ledger, "Last.md", 102);
    const read = params => syncAlertsView(new SyncReconciler({ ledger, vaultRoot, serverDevices: [], history: { state: () => ({ state: "ready" }) } }), params);
    assert.deepEqual(walk(read, { state: "open", limit: 1 }).map(row => row.alertId), [first, alertIdentity(null, legacy), last]);
    // A row left without a key before the trigger existed is given one when the ledger opens, after the others.
    ledger.close();
    raw.exec("DROP TRIGGER sync_reconciler_alerts_created_seq");
    const stray = { ...loss, path: "Stray.md" };
    raw.prepare(`INSERT INTO sync_reconciler_alerts (alert_id, path, kind, finding_json, state, created_at_ms, opened_observed_ms)
      VALUES (?, ?, ?, ?, 'open', 50, 0)`).run(alertIdentity(null, stray), stray.path, stray.kind, JSON.stringify(stray));
    ledger = new SyncReconcilerLedger(filename);
    const reopened = params => syncAlertsView(new SyncReconciler({ ledger, vaultRoot, serverDevices: [], history: { state: () => ({ state: "ready" }) } }), params);
    assert.deepEqual(walk(reopened, { state: "all", limit: 2 }).map(row => row.path), ["First.md", "Older.md", "Last.md", "Stray.md"]);
    assert.equal(raw.prepare("SELECT count(*) AS n FROM sync_reconciler_alerts WHERE created_seq IS NULL").get().n, 0);
  } finally {
    raw.close();
    ledger.close();
  }
});

test("a cursor issued by another ledger is refused", t => {
  const one = fixture(t, "cursor-ledger-one"), other = fixture(t, "cursor-ledger-two");
  for (const f of [one, other]) for (const name of ["A.md", "B.md", "C.md"]) record(f.ledger, name, f.now());
  const { nextCursor } = syncAlertsView(one.service, { limit: 1 });
  assert.ok(nextCursor);
  assert.throws(() => syncAlertsView(other.service, { limit: 1, cursor: nextCursor }), /alerts_cursor_ledger_mismatch/u);
  assert.deepEqual(syncAlertsView(one.service, { limit: 5, cursor: nextCursor }).alerts.map(row => row.path), ["B.md", "C.md"]);
});

test("alert ID reads only that member and pages all its citations", async t => {
  const f = fixture(t, "alert-detail");
  const tool = "obsidian_sync_alerts";
  const server = new McpServer({ name: "sync-alert-fixture", version: "1.0.0" });
  const client = new Client({ name: "sync-alert-test", version: "1.0.0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  setActiveSyncReconciler(f.service);
  t.after(async () => {
    setActiveSyncReconciler(undefined);
    await client.close();
    await server.close();
  });
  registerSyncAlertsTool(server);
  await server.connect(st);
  await client.connect(ct);
  const read = async input => {
    const result = await client.callTool({ name: tool, arguments: input });
    const body = result.content[0].text;
    assert.ok(!result.isError, body);
    return JSON.parse(body);
  };
  const missingLines = Array.from({ length: 21 }, (_, i) => `Missing ${i + 1}`);
  const revivedLines = Array.from({ length: 43 }, (_, i) => `Revived ${i + 1}`);
  const member = record(f.ledger, "Cited.md", f.now(), { finding: { missingLines, revivedLines } });
  const grouped = record(f.ledger, "Offline.md", f.now(), { grouped: true, finding: unverified("Offline.md", "network down") });
  const incident = f.ledger.syncIncident(f.now(), time =>
    alertIdentity(null, unverified(`Incident-${time}`, "network down")));
  const summary = await read({ limit: 1 });
  assert.equal(summary.alerts[0].alertId, member);
  assert.equal(summary.alerts[0].missingLines.length, 20);
  assert.equal(summary.alerts[0].missingLinesOmitted, 1);
  assert.deepEqual((await read({ alertId: member })).alerts.map(row => row.alertId), [member]);
  const first = await read({ alertId: member, limit: 1 });
  assert.deepEqual(first.alerts.map(row => row.alertId), [member]);
  assert.equal(first.alerts[0].missingLines.length, 20);
  assert.equal(first.alerts[0].revivedLines.length, 20);
  assert.ok(first.nextCursor, "citation overflow must be reachable");
  await assert.rejects(() => read({ alertId: incident.alertId, cursor: first.nextCursor }), /cursor/u);
  await assert.rejects(() => read({ cursor: first.nextCursor }), /cursor/u);
  await assert.rejects(() => read({ alertId: member, cursor: summary.nextCursor }), /cursor/u);
  f.ledger.syncAlerts("Cited.md", [], f.now());
  const second = await read({ alertId: member, limit: 1, cursor: first.nextCursor });
  assert.ok(second.nextCursor);
  const last = await read({ alertId: member, limit: 1, cursor: second.nextCursor });
  assert.equal(last.nextCursor, null);
  const pages = [...first.alerts, ...second.alerts, ...last.alerts];
  assert.deepEqual(pages.map(row => row.alertId), [member, member, member]);
  assert.deepEqual(pages.flatMap(row => row.missingLines), missingLines);
  assert.deepEqual(pages.flatMap(row => row.revivedLines), revivedLines);
  assert.equal(pages.at(-1).state, "closed");
  assert.deepEqual((await read({ alertId: grouped })).alerts.map(row => [row.alertId, row.groupedIn]), [[grouped, incident.alertId]]);
  assert.deepEqual((await read({ alertId: incident.alertId })).alerts.map(row => row.alertId), [incident.alertId]);
  assert.deepEqual((await read({ alertId: alertIdentity(null, loss) })).alerts, []);
});

const delayedFinding = (note, kind = "server_content_missing", overrides = {}) => ({
  ...loss, path: note, kind, certainty: "intent_unknown", ...overrides,
});

function mcpRows(f, limit = 50) {
  const rows = [];
  let cursor;
  do {
    const page = syncAlertsView(f.service, { state: "open", limit, cursor });
    rows.push(...page.alerts);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return rows;
}

test("Delay MCP: every member keeps its citations and identifier across pages", async t => {
  const f = fixture(t, "delay-mcp");
  const findings = [delayedFinding(loss.path), delayedFinding(loss.path, "server_write_never_published")];
  f.writeLocal(loss.path, loss.missingLines);
  f.findings.set(loss.path, findings);
  await f.check(loss.path);
  f.failed.add("Outage.md");
  await f.check("Outage.md");
  const rows = mcpRows(f, 1);
  assert.equal(new Set(rows.map(r => r.alertId)).size, rows.length);
  const delay = rows.find(r => r.reason === "sync_delayed");
  const outage = rows.find(r => r.reason === "history_unreachable");
  assert.ok(delay && outage);
  assert.notEqual(delay.alertId, outage.alertId);
  for (const finding of findings) {
    const id = alertIdentity(null, finding);
    const row = rows.find(a => a.alertId === id);
    assert.ok(row, `grouped alert ${id} is accessible through MCP`);
    assert.deepEqual({ kind: row.kind, missingLines: row.missingLines, groupedIn: row.groupedIn },
      { kind: finding.kind, missingLines: finding.missingLines, groupedIn: delay.alertId });
    assert.equal(row.localLoss, undefined);
  }
  assert.equal(rows.find(r => r.path === "Outage.md").groupedIn, outage.alertId);
});

test("Delay stability: the incident waits for a member still missing for 30 minutes", async t => {
  const f = fixture(t, "delay-stability", { stableMs: MIN });
  const a = delayedFinding("A.md"), b = delayedFinding("B.md");
  f.writeLocal(a.path, a.missingLines);
  f.writeLocal(b.path, b.missingLines);
  f.findings.set(a.path, [a]);
  await f.check(a.path);
  f.advance(20);
  f.findings.set(b.path, [b]);
  await f.check(b.path);
  f.advance(1);
  f.findings.delete(a.path);
  await f.check(a.path);
  f.advance(28);
  await f.service.deliverAlerts();
  assert.equal(f.notes.size, 0, "the current member is 29 minutes old");
  f.advance(1);
  await f.service.deliverAlerts();
  assert.equal(f.notes.size, 1);
  const [note] = f.notes.values();
  assert.match(note, /Sync en retard/u);
  assert.match(note, /\[\[B\]\]/u);
  assert.doesNotMatch(note, /\[\[A\]\]/u);
});

test("Delay local loss: a missing occurrence is visible immediately and keeps its original deadline", async t => {
  const f = fixture(t, "delay-local-loss", { stableMs: 120 * MIN });
  const finding = delayedFinding(loss.path, "server_content_missing", { missingLines: ["Même ligne.", "Même ligne."] });
  const id = alertIdentity(null, finding);
  f.findings.set(loss.path, [finding]);
  f.writeLocal(loss.path, finding.missingLines);
  await f.check(loss.path);
  const opened = f.ledger.alert(id).openedObservedMs;
  f.advance(30);
  await f.service.deliverAlerts();
  const grouped = mcpRows(f).find(a => a.alertId === id);
  assert.ok(grouped.groupedIn);
  assert.equal(grouped.note.path, null);
  f.writeLocal(loss.path, ["Même ligne."]);
  // No history read: revalidation runs even while the history is in backoff.
  await f.service.deliverAlerts();
  const row = mcpRows(f).find(a => a.alertId === id);
  assert.equal(row.localLoss, true);
  assert.equal(row.groupedIn, undefined);
  assert.deepEqual(row.missingLines, finding.missingLines);
  assert.equal(f.ledger.alert(id).openedObservedMs, opened);
  assert.ok(f.notes.has(row.note.path), "the individual note is due in this pass");
  f.writeLocal(loss.path, finding.missingLines);
  await f.check(loss.path);
  assert.equal(mcpRows(f).find(a => a.alertId === id).groupedIn, undefined, "a written note stays individual");
});

test("Delay eligibility: local losses, revived lines and other findings stay individual", async t => {
  const f = fixture(t, "delay-eligibility");
  const findings = [
    delayedFinding("A.md"),
    delayedFinding("B.md", "server_write_never_published", { revivedLines: ["Revenu."] }),
    delayedFinding("C.md", "server_content_missing", { certainty: undefined }),
    delayedFinding("D.md", "other_overwrote_server"),
    delayedFinding("E.md", "server_write_never_published", { missingLines: [] }),
    delayedFinding("F.md"),
  ];
  for (const finding of findings) {
    if (finding.path === "F.md") writeFileSync(path.join(f.vaultRoot, finding.path), Buffer.from([0xff]));
    else f.writeLocal(finding.path, finding.path === "A.md" ? ["autre contenu"] : loss.missingLines);
    f.findings.set(finding.path, [finding]);
    await f.check(finding.path);
  }
  const rows = mcpRows(f);
  assert.equal(rows.length, findings.length);
  assert.ok(rows.every(a => a.groupedIn === undefined));
  assert.equal(rows.find(a => a.path === "A.md").localLoss, true);
  assert.equal(rows.find(a => a.path === "F.md").localLoss, undefined);
});

test("Delay bound: after six hours even a still eligible member gets its own note", async t => {
  const f = fixture(t, "delay-bound", { stableMs: 10 * 60 * MIN });
  const finding = delayedFinding(loss.path);
  const id = alertIdentity(null, finding);
  f.findings.set(loss.path, [finding]);
  f.writeLocal(loss.path, finding.missingLines);
  await f.check(loss.path);
  f.advance(359);
  await f.service.deliverAlerts();
  assert.ok(mcpRows(f).find(a => a.alertId === id).groupedIn);
  assert.equal(f.notes.size, 1);
  f.advance(1);
  await f.service.deliverAlerts();
  assert.equal(f.notes.size, 2);
  assert.equal(mcpRows(f).find(a => a.alertId === id).groupedIn, undefined);
  assert.equal(f.ledger.alert(id).noteState, "open");
  assert.equal(f.ledger.alerts({ state: "closed" }).find(a => a.finding.reason === "sync_delayed").noteState, "closed");
});

test("Delay opt-out: without a writer the #331 MCP rows are unchanged", async t => {
  const f = fixture(t, "delay-opt-out", { writer: false });
  const present = delayedFinding("A.md"), missing = delayedFinding("B.md");
  f.writeLocal(present.path, present.missingLines);
  for (const finding of [present, missing]) {
    f.findings.set(finding.path, [finding]);
    await f.check(finding.path);
  }
  f.advance(60);
  await f.service.deliverAlerts();
  const rows = mcpRows(f);
  assert.equal(rows.length, 2);
  assert.ok(rows.every(r => r.groupedIn === undefined && r.localLoss === undefined && r.note.state === "none"));
  assert.equal(f.notes.size, 0);

  const active = fixture(t, "delay-folder-removed");
  active.writeLocal(present.path, present.missingLines);
  active.findings.set(present.path, [present]);
  await active.check(present.path);
  assert.ok(mcpRows(active).some(r => r.reason === "sync_delayed"));
  active.service.setAlertWriter(undefined);
  const [remaining] = mcpRows(active);
  assert.equal(remaining.alertId, alertIdentity(null, present));
  assert.equal(remaining.groupedIn, undefined);
  assert.equal(mcpRows(active).length, 1, "the old incident closes when delivery is disabled");
});

async function firstDeliveryMinute(f, from, to, predicate) {
  for (let minute = from; ; minute++) {
    await f.service.deliverAlerts();
    if ([...f.notes.values()].some(predicate)) return minute;
    if (minute >= to) return null;
    f.advance(1);
  }
}
const delayNote = content => /Sync en retard/u.test(content);
const individualNote = content => !/Incident Sync/u.test(content);

test("Delay episode: a member whose citations change at minute 29 keeps its episode, the incident is due at 30", async t => {
  const f = fixture(t, "delay-episode-citations");
  const both = delayedFinding("N.md", "server_content_missing", { missingLines: ["A", "B"] });
  f.writeLocal("N.md", ["A", "B"]);
  f.findings.set("N.md", [both]);
  await f.check("N.md");
  f.advance(29);
  // Sync received A; B is still missing from Sync and still on the server's disk: a new identifier, the same episode.
  f.findings.set("N.md", [{ ...both, missingLines: ["B"] }]);
  await f.check("N.md");
  const member = f.ledger.alert(alertIdentity(null, { ...both, missingLines: ["B"] }));
  assert.equal(member.grouping, 3);
  assert.equal(member.episodeId, f.ledger.alert(alertIdentity(null, both)).episodeId);
  assert.equal(await firstDeliveryMinute(f, 29, 70, delayNote), 30);
});

test("Delay episode: a replacement found lost locally is due at the group's 30 minutes, not the individual delay", async t => {
  const f = fixture(t, "delay-episode-local-loss", { stableMs: 120 * MIN });
  const both = delayedFinding("N.md", "server_content_missing", { missingLines: ["A", "B"] });
  f.writeLocal("N.md", ["A", "B"]);
  f.findings.set("N.md", [both]);
  await f.check("N.md");
  f.advance(29);
  f.writeLocal("N.md", ["A"]);
  f.findings.set("N.md", [{ ...both, missingLines: ["B"] }]);
  await f.check("N.md");
  const row = mcpRows(f).find(a => a.path === "N.md");
  assert.equal(row.localLoss, true);
  assert.equal(row.groupedIn, undefined);
  assert.equal(await firstDeliveryMinute(f, 29, 130, individualNote), 30);
});

test("Delay episode: at six hours, a replacement with other citations is due at once", async t => {
  const f = fixture(t, "delay-episode-six-hours", { stableMs: 10 * 60 * MIN });
  const both = delayedFinding("N.md", "server_content_missing", { missingLines: ["A", "B"] });
  f.writeLocal("N.md", ["A", "B"]);
  f.findings.set("N.md", [both]);
  await f.check("N.md");
  f.advance(359);
  await f.service.deliverAlerts();
  assert.equal([...f.notes.values()].filter(individualNote).length, 0);
  f.advance(1);
  f.findings.set("N.md", [{ ...both, missingLines: ["B"] }]);
  await f.check("N.md");
  assert.equal(await firstDeliveryMinute(f, 360, 610, individualNote), 360);
});

test("Delay episode: an expiring member's local copy is read before it leaves, even when another note is checked first", async t => {
  const f = fixture(t, "delay-episode-expiry");
  const member = delayedFinding("X.md", "server_content_missing", { missingLines: ["A"] });
  f.writeLocal("X.md", ["A"]);
  f.findings.set("X.md", [member]);
  await f.check("X.md");
  f.writeLocal("Z.md", ["other"]);
  await f.check("Z.md");
  f.advance(360);
  f.writeLocal("X.md", []);
  await f.check("Z.md");
  assert.ok(mcpRows(f).find(a => a.path === "X.md").groupedIn, "a check of another note never releases a member unread");
  await f.service.deliverAlerts();
  const row = mcpRows(f).find(a => a.path === "X.md");
  assert.equal(row.groupedIn, undefined);
  assert.equal(row.localLoss, true);
  assert.equal(row.note.state, "open");
});

test("Delay opt-out at startup: a reconciler without a writer lists no Sync delay grouping from its first read", async t => {
  const f = fixture(t, "delay-startup");
  for (const name of ["A.md", "B.md"]) {
    const finding = delayedFinding(name);
    f.writeLocal(name, finding.missingLines);
    f.findings.set(name, [finding]);
    await f.check(name);
  }
  assert.equal(mcpRows(f).filter(r => r.groupedIn).length, 2);
  const history = { state: () => ({ state: "ready" }) };
  const restarted = new SyncReconciler({ ledger: f.ledger, vaultRoot: f.vaultRoot, serverDevices: [], history });
  const first = syncAlertsView(restarted, { state: "open" });
  assert.equal(first.reconciler.alertNotes.folder, null);
  assert.deepEqual(first.alerts.map(r => [r.path, r.groupedIn ?? null]), [["A.md", null], ["B.md", null]]);
  // A writer still to come (the runtime sets it after start) keeps the grouping until it is set or refused.
  const other = fixture(t, "delay-startup-pending");
  const finding = delayedFinding("C.md");
  other.writeLocal("C.md", finding.missingLines);
  other.findings.set("C.md", [finding]);
  await other.check("C.md");
  const pending = new SyncReconciler({ ledger: other.ledger, vaultRoot: other.vaultRoot, serverDevices: [], history, alertWriterPending: true });
  assert.ok(syncAlertsView(pending, { state: "open" }).alerts.find(r => r.path === "C.md").groupedIn);
  pending.setAlertWriter(undefined);
  assert.equal(syncAlertsView(pending, { state: "open" }).alerts.find(r => r.path === "C.md").groupedIn, undefined);
});

test("Delay episode: a member leaves at the next pass once another alert of its episode has a note", async t => {
  const f = fixture(t, "delay-episode-delivered");
  const both = delayedFinding("N.md", "server_content_missing", { missingLines: ["A", "A"] });
  f.writeLocal("N.md", ["A", "A"]);
  f.findings.set("N.md", [both]);
  await f.check("N.md");
  f.advance(20);
  // One occurrence is lost on the server: that alert leaves the group; another alert citing the remaining one joins it.
  const remaining = delayedFinding("N.md", "server_write_never_published", { missingLines: ["A"] });
  f.writeLocal("N.md", ["A"]);
  f.findings.set("N.md", [both, remaining]);
  await f.check("N.md");
  const member = alertIdentity(null, remaining);
  assert.ok(mcpRows(f).find(r => r.alertId === member).groupedIn);
  f.advance(10);
  await f.service.deliverAlerts();
  assert.equal(f.ledger.alert(alertIdentity(null, both)).noteState, "open", "the lost alert's note at 30");
  f.advance(1);
  // No check of N.md: the delivery pass alone releases the member, whose episode is already 31 minutes old.
  await f.service.deliverAlerts();
  const row = mcpRows(f).find(r => r.alertId === member);
  assert.equal(row.groupedIn, undefined);
  assert.equal(row.note.state, "open");
  assert.equal(f.incidents().filter(r => r.reason === "sync_delayed").length, 0);
});

test("Delay: a server copy ahead of the Sync head joins the incident while its lines stay on disk", async t => {
  // Sync late: each server write gives a new identifier citing only the lines Sync has not received.
  const f = fixture(t, "delay-server-ahead");
  const ahead = count => ({ kind: "local_copy_diverged", path: "N.md", lostDevice: "server", overwriterUid: 5, overwriterDevice: "server",
    missingLines: [], revivedLines: [...Array(count)].map((_, i) => `Ligne serveur ${i}.`), reason: "server_copy_differs_from_sync_head",
    severity: "alert" });
  for (let write = 1; write <= 3; write++) {
    const finding = ahead(write);
    f.writeLocal("N.md", ["Note.", ...finding.revivedLines]);
    f.findings.set("N.md", [finding]);
    await f.check("N.md");
    assert.ok(mcpRows(f).find(r => r.alertId === alertIdentity(null, finding)).groupedIn, `write ${write} grouped`);
    f.advance(20);
    await f.service.deliverAlerts();
  }
  assert.equal(f.notes.size, 1, "one incident note, no individual note");
  assert.equal(f.incidents().filter(r => r.reason === "sync_delayed").length, 1);
  // The server's own line disappears: a local loss, out of the group at once.
  const lost = ahead(3);
  f.writeLocal("N.md", ["Note.", "Ligne serveur 0."]);
  await f.check("N.md");
  const row = mcpRows(f).find(r => r.alertId === alertIdentity(null, lost));
  assert.equal(row.localLoss, true);
  assert.equal(row.groupedIn, undefined);
});

for (const lossImmediate of [false, true]) {
  test(`Loss note ${lossImmediate ? "at detection with the experimental setting" : "after the stability delay by default"}`, async t => {
    const f = fixture(t, `loss-immediate-${lossImmediate}`, { lossImmediate });
    const finding = delayedFinding(loss.path, "server_content_missing", { missingLines: ["Ligne perdue."] });
    f.writeLocal(loss.path, ["Autre ligne."]);
    f.findings.set(loss.path, [finding]);
    await f.check(loss.path);
    assert.equal(mcpRows(f).find(r => r.alertId === alertIdentity(null, finding)).localLoss, true);
    await f.service.deliverAlerts();
    assert.equal(f.notes.size, lossImmediate ? 1 : 0);
    f.advance(30);
    await f.service.deliverAlerts();
    assert.equal(f.notes.size, 1);
  });
}
