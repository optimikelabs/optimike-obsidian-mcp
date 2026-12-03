import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isolatedStateDirectory } from "./isolated-state.mjs";

const configVault = path.join(isolatedStateDirectory, "config-vault");
mkdirSync(configVault);
process.env.OBSIDIAN_RUNTIME_MODE = "headless-filesystem";
process.env.OBSIDIAN_VAULT = configVault;
process.env.OPTIMIKE_VAULT_TIMEZONE = "UTC";

const { SyncReconciler } = await import("../../dist/services/syncReconciler/reconciler.js");
const { SyncReconcilerLedger } = await import("../../dist/services/syncReconciler/ledger.js");
const { alertIdentity, groupedInIncident } = await import("../../dist/services/syncReconciler/alerts.js");
const { syncAlertsView } = await import("../../dist/mcp-server/tools/syncAlertsTool/registration.js");

const MIN = 60_000;
const unverified = (path, reason) => ({
  kind: "check_unverified", path, missingLines: [], revivedLines: [], severity: "alert", certainty: "unknown", reason,
});
const loss = {
  kind: "server_content_missing", path: "Note.md", operationId: "op-1",
  missingLines: ["Ligne perdue."], revivedLines: [], severity: "alert",
};

function fixture(t, name, { writer = true, stableMs } = {}) {
  const vaultRoot = path.join(isolatedStateDirectory, name);
  mkdirSync(vaultRoot);
  const ledger = new SyncReconcilerLedger(path.join(vaultRoot, "ledger.sqlite"));
  t.after(() => ledger.close());
  let now = Date.UTC(2026, 11, 3);
  const notes = new Map(), failed = new Set(), findings = new Map(), detectionFailed = new Set();
  const service = new SyncReconciler({
    vaultRoot, ledger, now: () => now, serverDevices: ["server"], alertStableMs: stableMs,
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
