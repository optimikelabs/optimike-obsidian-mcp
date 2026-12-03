import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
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
const { alertIdentity, citedLines, disappearanceIdentity, groupedInIncident } = await import("../../dist/services/syncReconciler/alerts.js");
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
/** The identifier of the disappearance a finding citing lines opens when first recorded. */
const lossId = finding => disappearanceIdentity(null, finding.path, citedLines(finding));

function fixture(t, name, { writer = true, stableMs } = {}) {
  const vaultRoot = path.join(isolatedStateDirectory, name);
  mkdirSync(vaultRoot);
  const ledger = new SyncReconcilerLedger(path.join(vaultRoot, "ledger.sqlite"));
  t.after(() => ledger.close());
  let now = Date.UTC(2026, 11, 3);
  const notes = new Map(), failed = new Set(), findings = new Map(), detectionFailed = new Set(), syncVersions = new Map();
  const service = new SyncReconciler({
    vaultRoot, ledger, now: () => now, serverDevices: ["server"], alertStableMs: stableMs,
    history: {
      async list(note) {
        if (failed.has(note)) throw Error("network down");
        return { versions: syncVersions.get(note) ?? [], complete: true };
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
  // The server's copy of a note: an alert citing lines closes only once they are back in it.
  const disk = (note, lines) => writeFileSync(path.join(vaultRoot, note), lines.map(line => `${line}\n`).join(""));
  // The server's governed write leaving `lines` (rule 1's reference), and a Sync version of the note.
  const text = lines => lines.map(line => `${line}\n`).join("");
  const sha = value => createHash("sha256").update(value).digest("hex");
  let written = 0;
  const governed = (note, lines, before = []) => ledger.recordWrite({ operationId: `op-${note}-${++written}`, path: note,
    beforeSha256: sha(text(before)), afterSha256: sha(text(lines)), beforeText: text(before), afterText: text(lines), committedAtMs: now - MIN,
    seenObservedMs: ledger.observedNow() });
  let uid = 0;
  const sync = (note, lines, device = "phone") => syncVersions.set(note, [...(syncVersions.get(note) ?? []),
    { uid: ++uid, device, ts: now, deleted: false, sha256: sha(text(lines)), text: text(lines) }]);
  return { ledger, service, vaultRoot, writeLocal, notes, failed, findings, detectionFailed, check, advance, incidents, disk, governed, sync,
    now: () => now };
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
  assert.equal(f.ledger.alert(lossId(loss)).state, "open");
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
  const id = lossId(loss);
  f.findings.set(loss.path, [loss]);
  await f.check(loss.path);
  f.advance(25);
  await f.service.deliverAlerts();
  assert.equal(f.notes.size, 0);
  f.findings.delete(loss.path);
  f.disk(loss.path, loss.missingLines);
  await f.check(loss.path);
  assert.equal(f.ledger.alert(id).state, "closed", "closed once the line is back");
  f.advance(1);
  f.findings.set(loss.path, [loss]);
  f.disk(loss.path, []);
  await f.check(loss.path);
  f.advance(4);
  await f.service.deliverAlerts();
  assert.equal(f.ledger.alert(id).noteState, "open", "the original delay expires after 30 observed minutes");
  assert.equal(f.notes.size, 1);
});

test("one disappearance seen in stages keeps its identifier and its deadline until its note is written", async t => {
  // D3/D5: the identifier follows the note and the lines first found lost, not the alert that cites them (kind, lost
  // version, overwriting version). Lines cited with them before the note is written join it; after, they are another
  // disappearance, with its own identifier, delay and note.
  const f = fixture(t, "stages");
  const original = { ...loss, kind: "server_overwrote_server", operationId: undefined, lostUid: 5, overwriterUid: 6, missingLines: ["Common.", "First."] };
  const otherHead = { ...original, overwriterUid: 7, missingLines: [...original.missingLines].reverse() };
  const otherKind = { ...original, kind: "other_overwrote_server", overwriterUid: 8, missingLines: ["Common.", "Second."] };
  const id = lossId(original);
  assert.notEqual(alertIdentity(null, otherHead), alertIdentity(null, original), "the per-alert identifier follows the Sync head");

  f.findings.set(loss.path, [original]);
  await f.check(loss.path);
  f.advance(10);
  f.findings.set(loss.path, [otherHead, otherKind]);
  await f.check(loss.path);
  assert.deepEqual(f.ledger.alerts({}).map(a => a.alertId), [id], "one disappearance, whatever head or kind cites it");
  f.advance(25);
  await f.service.deliverAlerts();
  assert.equal(f.notes.size, 1, "due 30 observed minutes after the disappearance began");
  const [content] = f.notes.values();
  for (const line of ["Common.", "First.", "Second."]) assert.ok(content.includes(line), line);
  assert.match(content, /plusieurs constats : other_overwrote_server, server_overwrote_server/u);

  const later = { ...otherKind, overwriterUid: 9, missingLines: ["Common.", "Third."] };
  f.findings.set(loss.path, [otherKind, later]);
  await f.check(loss.path);
  const fresh = f.ledger.alerts({}).find(a => a.alertId !== id);
  assert.equal(fresh?.alertId, disappearanceIdentity(null, loss.path, ["Third."]), "a line lost after the note is a new disappearance");
  f.advance(29);
  await f.service.deliverAlerts();
  assert.equal(f.notes.size, 1);
  f.advance(1);
  await f.service.deliverAlerts();
  assert.equal(f.notes.size, 2, "its own note, after its own delay");
  assert.equal(f.ledger.alert(id).state, "open");
});

test("H: a 30-minute closure starts a fresh episode", async t => {
  const f = fixture(t, "separate-episodes");
  f.findings.set(loss.path, [loss]);
  await f.check(loss.path);
  f.advance(25);
  f.findings.delete(loss.path);
  f.disk(loss.path, loss.missingLines);
  await f.check(loss.path);
  f.advance(30, 1);
  f.findings.set(loss.path, [loss]);
  f.disk(loss.path, []);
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

test("H: part of a disappearance lost again within 30 minutes reopens it with its identifier and deadline", async t => {
  const f = fixture(t, "continued-after-closure");
  const original = { ...loss, missingLines: ["Ligne perdue.", "Autre ligne."] };
  const id = lossId(original);
  f.findings.set(loss.path, [original]);
  await f.check(loss.path);
  f.advance(20);
  f.findings.delete(loss.path);
  f.disk(loss.path, original.missingLines);
  await f.check(loss.path);
  assert.equal(f.ledger.alert(id).state, "closed");
  f.advance(5);
  // One of its lines is lost again: the same disappearance, not a new identifier.
  f.findings.set(loss.path, [loss]);
  f.disk(loss.path, ["Autre ligne."]);
  await f.check(loss.path);
  assert.deepEqual(f.ledger.alerts({}).map(a => [a.alertId, a.state]), [[id, "open"]]);
  f.advance(4);
  await f.service.deliverAlerts();
  assert.equal(f.notes.size, 0);
  f.advance(1);
  await f.service.deliverAlerts();
  assert.equal(f.notes.size, 1, "due 30 observed minutes after the episode began");
});

test("D7: a partial return keeps the disappearance open; it closes once all its content is back", async t => {
  const f = fixture(t, "partial-return");
  const lost = { ...loss, missingLines: ["Un.", "Deux."] };
  const id = lossId(lost);
  f.findings.set(loss.path, [lost]);
  f.disk(loss.path, []);
  await f.check(loss.path);
  f.advance(31);
  await f.service.deliverAlerts();
  assert.equal(f.notes.size, 1);
  // "Un." is back; the detector no longer cites anything (the head holds the restore), "Deux." still missing.
  f.findings.delete(loss.path);
  f.disk(loss.path, ["Un."]);
  for (let pass = 0; pass < 3; pass++) { f.advance(10); await f.check(loss.path); await f.service.deliverAlerts(); }
  assert.equal(f.ledger.alert(id).state, "open", "a partial return leaves it open");
  assert.equal(f.notes.size, 1, "and opens no second note");
  f.disk(loss.path, ["Un.", "Deux."]);
  await f.check(loss.path);
  await f.service.deliverAlerts();
  assert.equal(f.ledger.alert(id).state, "closed", "closed when the whole content is back");
  assert.equal(f.notes.size, 1);
});

test("an alert citing revived lines keeps its disappearance while the server adds lines", async t => {
  // Sync late: the server's copy gets a line more every 10 minutes; each alert has another per-alert identifier, the
  // disappearance keeps the first one and takes the new lines until its note is written.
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
  assert.deepEqual(f.ledger.alerts({}).map(a => [a.alertId, a.finding.revivedLines.length]), [[lossId(diverged(1)), 3]], "one disappearance");
  await f.service.deliverAlerts();
  assert.equal(f.notes.size, 1, "due 30 observed minutes after the first alert");
});

test("alerts first seen together join a disappearance whatever their order", async t => {
  // B shares only the operation with C; C shares a line with the open disappearance of A. B joins it even when listed first.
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
    assert.deepEqual(f.ledger.alerts({}).map(row => [row.alertId, citedLines(row.finding).sort()]), [[lossId(a), ["Autre ligne.", "Ligne perdue."]]], order);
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
  ledger.syncAlerts(path, [{ alertId, finding, grouping: options.grouping ?? (options.grouped ? 1 : 0) }], now);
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

/** A note whose lines the server wrote and still holds: what a late upload leaves behind (rule 1, conditions 1 to 3). */
function lateNote(f, note, lines) {
  f.governed(note, lines);
  f.writeLocal(note, lines);
}

// One delivery pass every `step` minutes from `from` to `to`; the minute of the pass that first wrote a matching note.
async function firstDeliveryMinute(f, from, to, predicate, step = 1) {
  for (let minute = from; ; minute += step) {
    await f.service.deliverAlerts();
    if ([...f.notes.values()].some(predicate)) return minute;
    if (minute >= to) return null;
    f.advance(step);
  }
}
const delayNote = content => /Incident Sync : Sync en retard\./u.test(content);
const exceededNote = content => /plus de six heures/u.test(content);
const individualNote = content => !/Incident Sync/u.test(content);
const disappearanceOf = (f, line) => mcpRows(f).find(r => r.disappearance && r.missingLines.concat(r.revivedLines).includes(line));

test("Delay MCP: every member keeps its citations and identifier across pages", async t => {
  const f = fixture(t, "delay-mcp");
  const findings = [delayedFinding(loss.path), delayedFinding(loss.path, "server_write_never_published")];
  lateNote(f, loss.path, loss.missingLines);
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

test("Delay stability: the incident waits for a member still late for 30 minutes", async t => {
  const f = fixture(t, "delay-stability", { stableMs: MIN });
  const a = delayedFinding("A.md"), b = delayedFinding("B.md");
  lateNote(f, a.path, a.missingLines);
  lateNote(f, b.path, b.missingLines);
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
  assert.equal(f.notes.size, 0, "the current member is 29 minutes old: a late line is never noted before the delay");
  f.advance(1);
  await f.service.deliverAlerts();
  assert.equal(f.notes.size, 1);
  const [note] = f.notes.values();
  assert.match(note, /Sync en retard/u);
  assert.match(note, /\[\[B\]\]/u);
  assert.doesNotMatch(note, /\[\[A\]\]/u);
});

test("D1: a lost line order is a disappearance noted at once, never a delay", async t => {
  const order = ["Un.", "Deux.", "Trois."];
  const reordered = ["Un.", "Trois.", "Deux."];
  const differs = note => ({ kind: "local_copy_diverged", path: note, lostDevice: "phone", overwriterUid: 2, overwriterDevice: "server",
    missingLines: ["Deux.", "Trois."], revivedLines: [], reason: "local_copy_order_differs", severity: "alert" });
  const f = fixture(t, "d1-order", { stableMs: 120 * MIN });
  // The server's copy lost the order its own write left (same lines, same count).
  f.governed("Copy.md", order);
  f.writeLocal("Copy.md", reordered);
  f.findings.set("Copy.md", [delayedFinding("Copy.md", "server_content_missing", { missingLines: ["Deux."] })]);
  await f.check("Copy.md");
  // Sync had the server's order (its upload), then a phone put the old order back; the server has not received it yet.
  lateNote(f, "Sync.md", order);
  f.sync("Sync.md", order, "server");
  f.sync("Sync.md", reordered);
  f.findings.set("Sync.md", [differs("Sync.md")]);
  await f.check("Sync.md");
  // The server reordered and Sync never showed that order: only this is late.
  lateNote(f, "Late.md", order);
  f.sync("Late.md", reordered);
  f.findings.set("Late.md", [differs("Late.md")]);
  await f.check("Late.md");
  await f.service.deliverAlerts();
  const rows = mcpRows(f);
  const copy = rows.find(r => r.path === "Copy.md"), sync = rows.find(r => r.path === "Sync.md");
  assert.deepEqual([copy.disappearance, copy.realLoss, copy.localLoss, copy.groupedIn], [true, true, true, undefined]);
  assert.deepEqual([sync.disappearance, sync.realLoss, sync.syncLoss, sync.groupedIn], [true, true, true, undefined]);
  assert.ok(rows.find(r => r.path === "Late.md").groupedIn, "an order Sync never had is late");
  assert.deepEqual([copy.note.state, sync.note.state], ["open", "open"], "both noted at detection, not after 120 minutes");
  assert.equal([...f.notes.values()].filter(individualNote).length, 2);
});

test("D6: a loss made in Sync that the server has not received yet is a real loss, noted at once", async t => {
  const f = fixture(t, "d6-sync-loss", { stableMs: 120 * MIN });
  lateNote(f, "N.md", ["A.", "B."]);
  f.sync("N.md", ["A.", "B."], "server");
  f.sync("N.md", ["A."]);
  f.findings.set("N.md", [delayedFinding("N.md", "server_content_missing", { missingLines: ["B."] })]);
  await f.check("N.md");
  await f.service.deliverAlerts();
  const row = mcpRows(f).find(r => r.path === "N.md");
  assert.deepEqual([row.groupedIn, row.realLoss, row.syncLoss, row.localLoss, row.note.state], [undefined, true, true, undefined, "open"]);
  assert.equal(f.incidents().length, 0, "never explained as Sync late");
});

test("D2: a late line the copy loses leaves the incident alone, noted in the same pass; the others stay late", async t => {
  const f = fixture(t, "d2-local-loss", { stableMs: 120 * MIN });
  const lines = ["Même ligne.", "Même ligne.", "Autre."];
  const finding = delayedFinding(loss.path, "server_content_missing", { missingLines: lines });
  lateNote(f, loss.path, lines);
  f.findings.set(loss.path, [finding]);
  await f.check(loss.path);
  f.advance(30);
  await f.service.deliverAlerts();
  assert.ok(mcpRows(f).find(a => a.alertId === alertIdentity(null, finding)).groupedIn);
  assert.equal([...f.notes.values()].filter(delayNote).length, 1);
  // One occurrence leaves the server's copy. No history read: the delivery pass judges the copy again.
  f.writeLocal(loss.path, ["Même ligne.", "Autre."]);
  await f.service.deliverAlerts();
  const lost = disappearanceOf(f, "Même ligne.");
  assert.deepEqual([lost.realLoss, lost.localLoss, lost.groupedIn, lost.note.state], [true, true, undefined, "open"]);
  assert.deepEqual(lost.missingLines, ["Même ligne.", "Même ligne."]);
  const late = mcpRows(f).find(r => r.alertId === alertIdentity(null, restricted(finding, ["Autre."])));
  assert.ok(late?.groupedIn, "the line still late stays in the incident");
  assert.equal([...f.notes.values()].filter(individualNote).length, 1, "one note: the real loss only");
  // The line comes back to the copy: a loss never turns back into a delay.
  f.writeLocal(loss.path, lines);
  await f.check(loss.path);
  assert.equal(disappearanceOf(f, "Même ligne.").groupedIn, undefined);
  assert.ok(!mcpRows(f).some(r => r.groupedIn && r.missingLines.includes("Même ligne.")));
});

test("Rule 1: what can be late, and which disappearances are real losses", async t => {
  const f = fixture(t, "delay-eligibility");
  const cases = [
    // The copy lost the line its write left: a real loss.
    [delayedFinding("A.md"), ["autre contenu"]],
    // A revived line cannot come from a late upload: the missing line is late, the revived one disappeared (unproven).
    [delayedFinding("B.md", "server_write_never_published", { revivedLines: ["Revenu."] }), loss.missingLines],
    // Content missing without "intent unknown" is not a delay; nothing proves the loss here.
    [delayedFinding("C.md", "server_content_missing", { certainty: undefined }), loss.missingLines],
    // An overwrite of the server's version Sync held: a real loss.
    [delayedFinding("D.md", "other_overwrote_server", { certainty: undefined }), loss.missingLines],
    // No cited line: an alert of its own.
    [delayedFinding("E.md", "server_write_never_published", { missingLines: [] }), loss.missingLines],
    // A copy that cannot be read proves nothing: not late, not a real loss.
    [delayedFinding("F.md"), null],
  ];
  for (const [finding, local] of cases) {
    f.governed(finding.path, loss.missingLines);
    if (local) f.writeLocal(finding.path, local);
    else writeFileSync(path.join(f.vaultRoot, finding.path), Buffer.from([0xff]));
    if (finding.path === "D.md") { f.sync("D.md", loss.missingLines, "server"); f.sync("D.md", []); }
    f.findings.set(finding.path, [finding]);
    await f.check(finding.path);
  }
  const rows = mcpRows(f);
  const of = note => rows.filter(r => r.path === note);
  assert.deepEqual(of("A.md").map(r => [r.disappearance, r.realLoss, r.localLoss, r.groupedIn]), [[true, true, true, undefined]]);
  assert.deepEqual(of("B.md").map(r => [r.disappearance ?? false, r.realLoss ?? false, Boolean(r.groupedIn)]).sort(),
    [[false, false, true], [true, false, false]]);
  assert.deepEqual(of("C.md").map(r => [r.disappearance, r.realLoss, r.groupedIn]), [[true, undefined, undefined]]);
  assert.deepEqual(of("D.md").map(r => [r.disappearance, r.realLoss, r.syncLoss]), [[true, true, true]]);
  assert.deepEqual(of("E.md").map(r => [r.disappearance, r.groupedIn]), [[undefined, undefined]]);
  assert.deepEqual(of("F.md").map(r => [r.disappearance, r.realLoss, r.localLoss, r.groupedIn]), [[true, undefined, undefined, undefined]]);
  // Real losses are noted at once; the others wait the confirmation delay.
  await f.service.deliverAlerts();
  assert.deepEqual(rows.filter(r => r.disappearance).map(r => [r.path, f.ledger.alert(r.alertId).noteState]).sort(),
    [["A.md", "open"], ["B.md", "none"], ["C.md", "none"], ["D.md", "open"], ["F.md", "none"]]);
  f.advance(29);
  await f.service.deliverAlerts();
  assert.equal(f.ledger.alert(of("C.md")[0].alertId).noteState, "none", "an ambiguous disappearance is not noted before 30 minutes");
  f.advance(1);
  await f.service.deliverAlerts();
  assert.equal(f.ledger.alert(of("C.md")[0].alertId).noteState, "open");
});

test("Rule 1: a line the copy and the newest Sync version both hold is not a proven loss until Sync loses it", async t => {
  const f = fixture(t, "sync-still-holds");
  const lines = ["Autre ligne.", "Ligne citée."];
  // A detector's false alarm: the alert says the line is missing, but the copy and Sync's newest version hold it.
  f.governed("G.md", lines);
  f.writeLocal("G.md", lines);
  f.sync("G.md", lines, "server");
  f.findings.set("G.md", [delayedFinding("G.md", "server_content_missing", { certainty: undefined, missingLines: ["Ligne citée."] })]);
  await f.check("G.md");
  await f.service.deliverAlerts();
  let row = disappearanceOf(f, "Ligne citée.");
  assert.deepEqual([row.realLoss, row.syncLoss, row.localLoss, row.groupedIn, f.notes.size], [undefined, undefined, undefined, undefined, 0],
    "Sync received it (not late) and nothing proves it lost: the confirmation delay applies");
  // A phone then removes it: the newest Sync version no longer holds it, the loss is made in Sync and noted at once.
  f.advance(2);
  f.sync("G.md", ["Autre ligne."]);
  await f.check("G.md");
  await f.service.deliverAlerts();
  row = disappearanceOf(f, "Ligne citée.");
  assert.deepEqual([row.realLoss, row.syncLoss, row.note?.state, f.notes.size], [true, true, "open", 1]);
});

test("D4: six hours late writes one more incident note; no member leaves the delay incident", async t => {
  const f = fixture(t, "delay-bound", { stableMs: 10 * 60 * MIN });
  const ids = [];
  for (const note of ["A.md", "B.md", "C.md"]) {
    const finding = delayedFinding(note, "server_content_missing", { missingLines: ["A", "B"] });
    lateNote(f, note, ["A", "B"]);
    f.findings.set(note, [finding]);
    await f.check(note);
    ids.push(alertIdentity(null, finding));
  }
  // A pass every ten minutes up to 350, then every minute: no note before six hours, and the note at 360.
  assert.equal(await firstDeliveryMinute(f, 0, 350, exceededNote, 10), null, "not before six hours");
  assert.equal(await firstDeliveryMinute(f, 350, 400, exceededNote), 360, "at six hours");
  assert.equal(f.notes.size, 2, "the delay incident (at 30) and the six-hour incident: no burst");
  // Sync receives A on one note: other citations, the same line still late, still no note of its own.
  f.findings.set("A.md", [delayedFinding("A.md", "server_content_missing", { missingLines: ["B"] })]);
  await f.check("A.md");
  for (let minute = 0; minute < 60; minute += 10) { f.advance(10); await f.service.deliverAlerts(); }
  assert.equal(f.notes.size, 2);
  assert.ok(mcpRows(f).filter(r => r.path).every(r => r.groupedIn && r.note.state === "none"));
  // Sync catches up: both incidents close.
  for (const note of ["A.md", "B.md", "C.md"]) { f.findings.delete(note); await f.check(note); }
  assert.equal(f.incidents().length, 0);
});

test("D4: a steady four-hour delay with a write every ten minutes never reaches the six-hour bound", async t => {
  const f = fixture(t, "delay-steady");
  const written = [];
  for (let minute = 0; minute <= 8 * 60; minute += 10) {
    written.push({ line: `Ligne ${minute}.`, at: minute });
    const lines = written.map(w => w.line);
    f.governed("N.md", lines, lines.slice(0, -1));
    f.writeLocal("N.md", lines);
    const late = written.filter(w => minute - w.at < 240).map(w => w.line);
    f.findings.set("N.md", [delayedFinding("N.md", "server_write_never_published", { missingLines: late, operationId: undefined })]);
    await f.check("N.md");
    f.advance(10);
    await f.service.deliverAlerts();
  }
  assert.equal([...f.notes.values()].filter(exceededNote).length, 0, "no line waited six hours");
  assert.equal(f.notes.size, 1, "one delay incident note, nothing individual");
});

test("Delay opt-out: without a writer nothing is late, and no grouping is shown", async t => {
  const f = fixture(t, "delay-opt-out", { writer: false });
  const present = delayedFinding("A.md"), missing = delayedFinding("B.md");
  lateNote(f, present.path, present.missingLines);
  f.governed(missing.path, missing.missingLines);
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
  lateNote(active, present.path, present.missingLines);
  active.findings.set(present.path, [present]);
  await active.check(present.path);
  assert.ok(mcpRows(active).some(r => r.reason === "sync_delayed"));
  active.service.setAlertWriter(undefined);
  const [remaining] = mcpRows(active);
  assert.equal(remaining.alertId, alertIdentity(null, present));
  assert.equal(remaining.groupedIn, undefined);
  assert.equal(mcpRows(active).length, 1, "the old incident closes when delivery is disabled");
});

test("Delay episode: a member whose citations change at minute 29 keeps its episode, the incident is due at 30", async t => {
  const f = fixture(t, "delay-episode-citations");
  const both = delayedFinding("N.md", "server_content_missing", { missingLines: ["A", "B"] });
  lateNote(f, "N.md", ["A", "B"]);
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

test("Delay episode: a late line the copy loses is noted at once, whatever the stability delay", async t => {
  const f = fixture(t, "delay-episode-local-loss", { stableMs: 120 * MIN });
  const both = delayedFinding("N.md", "server_content_missing", { missingLines: ["A", "B"] });
  lateNote(f, "N.md", ["A", "B"]);
  f.findings.set("N.md", [both]);
  await f.check("N.md");
  f.advance(29);
  f.writeLocal("N.md", ["A"]);
  f.findings.set("N.md", [{ ...both, missingLines: ["B"] }]);
  await f.check("N.md");
  const row = disappearanceOf(f, "B");
  assert.deepEqual([row.localLoss, row.realLoss, row.groupedIn], [true, true, undefined]);
  assert.equal(await firstDeliveryMinute(f, 29, 130, individualNote), 29);
});

test("Delay episode: a member's copy is judged again on every pass, even when another note is checked first", async t => {
  const f = fixture(t, "delay-episode-expiry");
  const member = delayedFinding("X.md", "server_content_missing", { missingLines: ["A"] });
  lateNote(f, "X.md", ["A"]);
  f.findings.set("X.md", [member]);
  await f.check("X.md");
  f.writeLocal("Z.md", ["other"]);
  await f.check("Z.md");
  f.advance(360);
  f.writeLocal("X.md", []);
  await f.check("Z.md");
  assert.ok(mcpRows(f).find(a => a.path === "X.md").groupedIn, "a check of another note never judges this one");
  await f.service.deliverAlerts();
  const row = mcpRows(f).find(a => a.path === "X.md");
  assert.deepEqual([row.groupedIn, row.localLoss, row.realLoss, row.note.state], [undefined, true, true, "open"]);
});

test("A disappearance not yet proven is judged again on every pass: once the copy proves it, it is noted at once", async t => {
  const f = fixture(t, "unproven-disappearance");
  const finding = delayedFinding("U.md", "server_content_missing", { certainty: undefined, missingLines: ["Ligne perdue."] });
  f.governed("U.md", ["Autre ligne.", "Ligne perdue."]);
  f.writeLocal("U.md", ["Autre ligne.", "Ligne perdue."]);
  f.findings.set("U.md", [finding]);
  await f.check("U.md");
  await f.service.deliverAlerts();
  let row = disappearanceOf(f, "Ligne perdue.");
  assert.deepEqual([row.realLoss, f.notes.size], [undefined, 0], "nothing proves the loss yet: the confirmation delay applies");
  f.advance(5);
  f.writeLocal("U.md", ["Autre ligne."]);
  await f.service.deliverAlerts();
  row = disappearanceOf(f, "Ligne perdue.");
  assert.deepEqual([row.localLoss, row.realLoss, row.note?.state, f.notes.size], [true, true, "open", 1], "noted on the pass, before any new check");
});

test("Delay opt-out at startup: a reconciler without a writer lists no Sync delay grouping from its first read", async t => {
  const f = fixture(t, "delay-startup");
  for (const name of ["A.md", "B.md"]) {
    const finding = delayedFinding(name);
    lateNote(f, name, finding.missingLines);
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
  lateNote(other, "C.md", finding.missingLines);
  other.findings.set("C.md", [finding]);
  await other.check("C.md");
  const pending = new SyncReconciler({ ledger: other.ledger, vaultRoot: other.vaultRoot, serverDevices: [], history, alertWriterPending: true });
  assert.ok(syncAlertsView(pending, { state: "open" }).alerts.find(r => r.path === "C.md").groupedIn);
  pending.setAlertWriter(undefined);
  assert.equal(syncAlertsView(pending, { state: "open" }).alerts.find(r => r.path === "C.md").groupedIn, undefined);
});

test("D2: a note for a real loss never takes the other late lines of its episode out of the incident", async t => {
  const f = fixture(t, "delay-episode-delivered");
  const both = delayedFinding("N.md", "server_content_missing", { missingLines: ["A", "B"] });
  lateNote(f, "N.md", ["A", "B"]);
  f.findings.set("N.md", [both]);
  await f.check("N.md");
  f.advance(20);
  f.writeLocal("N.md", ["B"]);
  await f.check("N.md");
  await f.service.deliverAlerts();
  assert.equal(disappearanceOf(f, "A").note.state, "open", "the real loss is noted at once");
  for (let minute = 20; minute < 40; minute++) { f.advance(1); await f.service.deliverAlerts(); }
  const late = mcpRows(f).find(r => r.alertId === alertIdentity(null, restricted(both, ["B"])));
  assert.deepEqual([Boolean(late.groupedIn), late.note.state], [true, "none"], "B stays late, without a note of its own");
  assert.equal([...f.notes.values()].filter(individualNote).length, 1);
  assert.equal([...f.notes.values()].filter(delayNote).length, 1, "B's incident is due 30 minutes after its episode began");
});

test("Delay: a server copy ahead of the Sync head joins the incident while its lines stay in place", async t => {
  // Sync late: each server write gives a new identifier citing only the lines Sync has not received.
  const f = fixture(t, "delay-server-ahead");
  const ahead = count => ({ kind: "local_copy_diverged", path: "N.md", lostDevice: "server", overwriterUid: 5, overwriterDevice: "server",
    missingLines: [], revivedLines: [...Array(count)].map((_, i) => `Ligne serveur ${i}.`), reason: "server_copy_differs_from_sync_head",
    severity: "alert" });
  for (let write = 1; write <= 3; write++) {
    const finding = ahead(write);
    f.governed("N.md", ["Note.", ...finding.revivedLines], ["Note.", ...finding.revivedLines.slice(0, -1)]);
    f.writeLocal("N.md", ["Note.", ...finding.revivedLines]);
    f.findings.set("N.md", [finding]);
    await f.check("N.md");
    assert.ok(mcpRows(f).find(r => r.alertId === alertIdentity(null, finding)).groupedIn, `write ${write} grouped`);
    f.advance(20);
    await f.service.deliverAlerts();
  }
  assert.equal(f.notes.size, 1, "one incident note, no individual note");
  assert.equal(f.incidents().filter(r => r.reason === "sync_delayed").length, 1);
  // The server's own lines disappear: a real loss, out of the group and noted at once.
  f.writeLocal("N.md", ["Note.", "Ligne serveur 0."]);
  await f.check("N.md");
  await f.service.deliverAlerts();
  const row = disappearanceOf(f, "Ligne serveur 1.");
  assert.deepEqual([row.localLoss, row.realLoss, row.groupedIn, row.note.state], [true, true, undefined, "open"]);
  assert.ok(mcpRows(f).find(r => r.alertId === alertIdentity(null, restricted(ahead(3), ["Ligne serveur 0."]))).groupedIn);
});

test("A real loss is noted at detection; a late line is not noted before the delay", async t => {
  const f = fixture(t, "loss-immediate");
  const finding = delayedFinding(loss.path, "server_content_missing", { missingLines: ["Ligne perdue."] });
  f.governed(loss.path, ["Autre ligne.", "Ligne perdue."]);
  f.writeLocal(loss.path, ["Autre ligne."]);
  f.findings.set(loss.path, [finding]);
  lateNote(f, "Late.md", ["Ligne en retard."]);
  f.findings.set("Late.md", [delayedFinding("Late.md", "server_content_missing", { missingLines: ["Ligne en retard."] })]);
  await f.check(loss.path);
  await f.check("Late.md");
  const row = disappearanceOf(f, "Ligne perdue.");
  assert.deepEqual([row.localLoss, row.realLoss], [true, true]);
  await f.service.deliverAlerts();
  assert.equal(f.notes.size, 1, "the real loss, on the pass that records it");
  assert.equal(await firstDeliveryMinute(f, 0, 60, delayNote), 30, "the delay incident after 30 minutes, not before");
});

/**
 * B1 family: the server's write holds a line (or block) further down; another writer then inserts a copy of it higher
 * up in the server's copy, Sync still late. The server's lines are all there, in their order: they stay late, never a
 * real loss. Moving the server's own occurrence up, with no copy left in its place, still loses its place (D1).
 */
async function insertedCopyAbove(t, name, { synced, written, copy, cited }) {
  const f = fixture(t, name);
  const note = "Liste.md";
  f.sync(note, synced);
  f.governed(note, written, synced);
  f.writeLocal(note, written);
  f.findings.set(note, [delayedFinding(note, "server_write_never_published", { operationId: "op-b1", missingLines: cited })]);
  await f.check(note);
  f.advance(2);
  f.writeLocal(note, copy);
  await f.check(note);
  for (let minute = 2; minute < 29; minute++) { f.advance(1); await f.service.deliverAlerts(); }
  return { f, rows: mcpRows(f).filter(r => r.path === note) };
}

test("B1: a copy of a late line inserted above it leaves the line late, never a real loss", async t => {
  const synced = ["Alpha.", "Beta.", "Gamma."];
  const written = [...synced, "- [ ] Review checklist"];
  const { f, rows } = await insertedCopyAbove(t, "b1-copy-above", {
    synced, written, copy: ["- [ ] Review checklist", ...written], cited: ["- [ ] Review checklist"] });
  assert.ok(rows.length > 0 && rows.every(r => r.groupedIn && !r.realLoss && !r.localLoss && !r.disappearance),
    `the line stays in the Sync delay: ${JSON.stringify(rows)}`);
  assert.equal([...f.notes.values()].filter(individualNote).length, 0, "no individual note at minute 4 nor before the delay");
  // Control: the server's occurrence moved up, none left in its place: its place is lost, a real loss noted at once (D1).
  const moved = await insertedCopyAbove(t, "b1-moved-above", {
    synced, written, copy: ["- [ ] Review checklist", ...synced], cited: ["- [ ] Review checklist"] });
  const lost = moved.rows.find(r => r.disappearance);
  assert.deepEqual([lost?.realLoss, lost?.localLoss, lost?.groupedIn], [true, true, undefined], JSON.stringify(moved.rows));
  assert.equal([...moved.f.notes.values()].filter(individualNote).length, 1);
});

test("B1: a separator and a repeated subtitle copied above the server's block stay late", async t => {
  const synced = ["## Suivi", "Alpha.", "---", "Beta."];
  const block = ["---", "## Suivi", "- [ ] Relancer"];
  const written = [...synced, ...block];
  const { f, rows } = await insertedCopyAbove(t, "b1-separator-subtitle", {
    synced, written, copy: ["---", "## Suivi", ...written], cited: block });
  assert.ok(rows.length > 0 && rows.every(r => r.groupedIn && !r.realLoss && !r.localLoss && !r.disappearance),
    `the block stays in the Sync delay: ${JSON.stringify(rows)}`);
  assert.equal([...f.notes.values()].filter(individualNote).length, 0);
  // Control: the block's subtitle swapped with its separator in the copy is a lost order, noted at once (D1).
  const swapped = await insertedCopyAbove(t, "b1-separator-swapped", {
    synced, written, copy: [...synced, "## Suivi", "---", "- [ ] Relancer"], cited: block });
  const lost = swapped.rows.find(r => r.disappearance);
  assert.deepEqual([lost?.realLoss, lost?.localLoss], [true, true], JSON.stringify(swapped.rows));
});

/** The alert restricted to some of its lines, as the delay incident records its late part. */
function restricted(finding, lines) {
  return { ...finding, missingLines: finding.missingLines.filter(l => lines.includes(l)), revivedLines: finding.revivedLines.filter(l => lines.includes(l)) };
}
