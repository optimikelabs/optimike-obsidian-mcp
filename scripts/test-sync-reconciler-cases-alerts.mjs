// Sync reconciler: recovery identity, alert episodes, alert notes and alert noise.
// A part of the Sync reconciler's non-regression cases (see test-sync-reconciler-cases.mjs): the suite runs in parts so that
// no single script approaches the per-script budget of the matrix runner (scripts/run-mcp-2026-tests.mjs) on Windows.
import assert from "node:assert/strict";

// Recovery identity (I3 review of ff64b775): only the very staged file confirms an intent after a crash; the same
// bytes left by a tool during the downtime, in a new file or in place, leave it unconfirmed.
{
  const { spawnSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const child = spawnSync(process.execPath, [fileURLToPath(new URL("./test-support/sync-reconciler-recovery-identity.mjs", import.meta.url))],
    { encoding: "utf8", timeout: 300_000, maxBuffer: 16 * 1024 * 1024 });
  const rows = child.stdout.split(/\r?\n/).filter(line => line.startsWith("{")).map(line => JSON.parse(line));
  assert.equal(child.status, 0, `recovery identity: ${child.stdout.slice(-2000)} ${child.stderr?.slice(-2000)}`);
  if (!rows[0]?.skipped) {
    assert.equal(rows.length, 5, `recovery identity: every case ran ${child.stdout.slice(-500)}`);
    for (const r of rows) assert.ok(r.ok, `recovery identity ${r.name}: ${JSON.stringify(r)}`);
  }
}

// Incident and alert episode regressions, also exercised on platforms without native exchange.
{
  const { spawnSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  // Its readers are separate Node processes; a cold start on a Windows runner takes seconds each.
  const child = spawnSync(process.execPath, ["--test", fileURLToPath(new URL("./test-support/sync-reconciler-alert-episodes.mjs", import.meta.url))],
    { encoding: "utf8", timeout: 300_000, maxBuffer: 16 * 1024 * 1024 });
  assert.equal(child.status, 0, `alert episodes: ${child.stdout} ${child.stderr}`);
}

// Alert notes through the real governed path (headless-guarded): one note per real loss, the same identifier as MCP,
// no second note after a crash between the governed commit and the ledger or after a restart, closing keeps edits.
{
  const { spawnSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const child = spawnSync(process.execPath, [fileURLToPath(new URL("./test-support/sync-reconciler-alert-notes.mjs", import.meta.url))],
    { encoding: "utf8", timeout: 300_000, maxBuffer: 16 * 1024 * 1024 });
  const line = child.stdout.split(/\r?\n/).find(l => l.startsWith("{"));
  assert.equal(child.status, 0, `alert notes: ${child.stdout.slice(-3000)} ${child.stderr?.slice(-2000)}`);
  assert.ok(line && (JSON.parse(line).skipped || JSON.parse(line).ok), `alert notes: ${line}`);
}

// Alert notes in nominal use (real governed writes, simulated Sync): no note without a loss, even with Sync 20 minutes
// late; with 10 real losses, 10 notes, each with its alert's identifier, written at detection. The network goes down 5 minutes every 20
// minutes: each closure is shorter than 30 minutes, so the ten outages are one incident episode, written once.
{
  const { spawnSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const expected = { nominal: 0, slowSync: 0, outage: 1, lossControl: 10 };
  for (const [variant, notes] of Object.entries(expected)) {
    const child = spawnSync(process.execPath, [fileURLToPath(new URL("./test-support/sync-reconciler-alert-noise.mjs", import.meta.url)), variant],
      { encoding: "utf8", timeout: 600_000, maxBuffer: 16 * 1024 * 1024 });
    assert.equal(child.status, 0, `alert noise ${variant}: ${child.stderr?.slice(-2000)}`);
    const r = JSON.parse(child.stdout.split(/\r?\n/).find(l => l.startsWith("{")));
    if (r.skipped) continue;
    assert.equal(r.alertNotes, notes, `alert noise ${variant}: ${JSON.stringify(r)}`);
    assert.ok(r.alertNoteIdsMatch, `alert noise ${variant}: identifiers ${JSON.stringify(r)}`);
    if (variant === "lossControl") {
      assert.equal(r.alertsOpenAtEnd, 10, `alert noise ${variant}: one open alert per loss ${JSON.stringify(r)}`);
      // A real loss is noted on the pass that detects it; Sync 20 minutes late (slowSync) writes none.
      assert.ok(r.realLosses.length === 10 && r.realLosses.every(x => x.individualNote && x.detectionToNoteMin === 0),
        `alert noise ${variant}: each real loss noted at detection ${JSON.stringify(r.realLosses)}`);
    }
  }
}

console.log(`sync reconciler cases: ok (recovery identity, alert episodes, alert notes, alert noise)`);
