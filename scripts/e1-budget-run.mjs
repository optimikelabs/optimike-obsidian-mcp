import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { crashPublication } from "./e1-publication-crash.mjs";
import { lostSave } from "./e1-loss-judge.mjs";
import { openJournal } from "../plugins/optimike-save-journal/store.cjs";
import { openReader } from "../plugins/optimike-save-journal/reader.cjs";

import { families, scenarios, coverage } from "./e1-scenarios.mjs";
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
export async function memoryGate() {
  if (process.platform !== "darwin") return;
  for (;;) {
    const stats = execFileSync("vm_stat", { encoding: "utf8" });
    const pages = label => Number(stats.match(new RegExp("^" + label + ":\\s+(\\d+)", "m"))[1]);
    const size = Number(stats.match(/page size of (\d+)/)[1]);
    const speculative = pages("Pages speculative");
    const available = pages("Pages free") + speculative +
      Math.min(pages("Pages inactive"), Math.max(0, pages("File-backed pages") - speculative));
    if (available * size >= 2 * 1024 ** 3) return;
    console.error("Waiting for 2 GiB available memory.");
    await new Promise(resolve => setTimeout(resolve, 15000));
  }
}
function read(root, name) {
  try { return readFileSync(path.join(root, name)); } catch (e) { if (e.code !== "ENOENT") throw e; }
}
// Model the device and transport. Crash injection uses the real stdio server and publisher.
async function disturb(root, family, s, inject, i, restart, jump, calibrating = false) {
  const f = path.join(root, s.name);
  const extra = "External " + i + "\n";
  const retained = s.saved + extra;
  switch (family) {
    case "sync": writeFileSync(f + ".remote", inject ? extra : retained); renameSync(f + ".remote", f); break;
    case "order": writeFileSync(f, (inject ? s.base : s.saved) + extra); break;
    case "extension": writeFileSync(f, inject ? s.saved.replace(s.lines[s.shape === "duplicate" ? 1 : 0] + "\n", "") : extra + s.saved); break;
    case "folder":
      if (inject) rmSync(path.dirname(f), { recursive: true });
      else { writeFileSync(f + ".scratch", extra); rmSync(f + ".scratch"); }
      break;
    case "rename":
      renameSync(f, path.join(root, s.names[1]));
      writeFileSync(f, inject ? extra : retained);
      renameSync(f, path.join(root, s.names[2]));
      if (inject) rmSync(path.join(root, s.names[1]));
      break;
    case "offline": {
      const queued = inject ? s.base : retained;
      writeFileSync(f + ".outbox", queued);
      renameSync(f + ".outbox", f);
      break;
    }
    case "restart":
      if (inject || calibrating) {
        await crashPublication(root, s, inject ? s.base + extra : retained);
        await restart();
      } else writeFileSync(f, retained);
      break;
    case "clock":
      const jumped = jump((s.localId % 3 === 0 ? 90 : 45) * 86400000);
      writeFileSync(f, inject ? extra : retained);
      utimesSync(f, jumped / 1000, jumped / 1000);
      break;
  }
}
async function beforeFault(s, vault, journalState, transport) {
  const snapshot = read(vault, s.name);
  // Device order and delay are visible in the history consumed by the reconciler.
  transport.observe(s, undefined, "save");
  journalState.advance(s.delayMs);
  switch (s.phase) {
    case "after-peer-read":
      assert.deepEqual(snapshot, Buffer.from(s.saved));
      transport.observe(s, snapshot, "peer-read");
      break;
    case "after-client-reopen": journalState.reopen(); break;
    case "after-reconciliation-poll":
      journalState.journal.checkDisappearances(); await transport.check(); break;
  }
}
function deviceJournal(root, vault) {
  let wall = Date.now(), mono = 0;
  const options = { root: path.join(root, "lab-client"), vault, syncRoots: [], now: () => wall, monotonicNow: () => mono };
  let journal = openJournal(options);
  return {
    get journal() { return journal; },
    capture(s, body, origin, event = "modify") { return journal.append({ path: s.name, event, origin, bytes: body, observedMs: ++wall }); },
    advance(ms) { wall += ms; mono += ms; }, jump(ms) { return wall += ms; },
    reopen() { journal.close(); journal = openJournal(options); }, close() { journal.close(); },
  };
}

export async function calibrate({ root, vault, check, restart, observe }) {
  const cases = scenarios(true), stats = {};
  const positives = coverage(cases.filter(s => s.inject)), controls = coverage(cases.filter(s => !s.inject));
  console.log("CALIBRATION_COVERAGE", JSON.stringify({ positives, controls, all: coverage(cases) }));
  const device = deviceJournal(root, vault);
  try {
    for (const [index, s] of cases.entries()) {
      if (index%30 === 0) await memoryGate();
      const f = path.join(vault, s.name);
      mkdirSync(path.dirname(f), { recursive: true });
      writeFileSync(f, s.saved);
      const ack = device.capture(s, readFileSync(f), "editor-save");
      assert.equal(ack.sha256, sha(s.saved));
      await beforeFault(s, vault, device, { observe, check });
      await disturb(vault, s.family, s, s.inject, s.localId, restart, device.jump, true);
      observe(s, read(vault, s.name), "effect");
      const lost = lostSave(s, name => read(vault, name));
      const row = stats[s.family] ??= { family: s.family, seeded: 0, detected: 0, missed: 0, controls: 0, falseAlarms: 0 };
      if (s.inject) { row.seeded++; if (lost) row.detected++; else row.missed++; }
      else { row.controls++; if (lost) row.falseAlarms++; }
      rmSync(path.dirname(f), { recursive: true, force: true });
    }
  } finally { device.close(); }
  console.log("CALIBRATION", JSON.stringify(Object.values(stats)));
  assert.ok(Object.values(stats).every(r => r.detected === 30 && r.controls === 30 && r.falseAlarms === 0), "calibration gate");
}

export async function qualification({ root, vault, call, restart, check, observe }) {
  const cases = scenarios();
  const cover = coverage(cases);
  console.log("LAB_COVERAGE", JSON.stringify(cover));
  const device = deviceJournal(root, vault), reader = openReader(device.journal.directory);
  const losses = [];
  let acknowledged = 0, recovered = 0;
  try {
    for (const [i, s] of cases.entries()) {
      if (i%30 === 0) await memoryGate();
      const f = path.join(vault, s.name);
      mkdirSync(path.dirname(f), { recursive: true });
      writeFileSync(f, s.base);
      device.capture(s, readFileSync(f), "external");
      writeFileSync(f, s.saved);
      const receipt = device.capture(s, readFileSync(f), "editor-save");
      assert.equal(receipt.sha256, sha(s.saved));
      acknowledged++;
      await beforeFault(s, vault, device, { observe, check });
      await disturb(vault, s.family, s, s.inject, i, async () => { device.reopen(); await restart(); }, device.jump);
      const observed = read(vault, s.name);
      observe(s, observed, "effect");
      device.capture(s, observed ?? null, "external", observed ? "modify" : "delete");
      if (lostSave(s, name => read(vault, name))) losses.push({ path: s.name, seq: receipt.seq,
        hash: sha(s.saved), remoteUid: s.uid+1, family: s.family });
      if (reader.restore(sha(s.saved))?.equals(Buffer.from(s.saved))) recovered++;
      if ((i+1)%300 === 0) {
        device.journal.checkDisappearances(); await check();
        console.log("batch", (i+1)/300, "acknowledged", acknowledged, "observed losses", losses.length);
      }
    }
    const local = [...reader.disappearances()], alerts = [], cursors = new Set();
    let cursor;
    do {
      const page = await call("obsidian_sync_alerts", { state: "all", limit: 200, ...(cursor && { cursor }) });
      alerts.push(...page.alerts); cursor = page.nextCursor;
      if (cursor) { assert.ok(!cursors.has(cursor)); cursors.add(cursor); }
    } while (cursor);
    const silent = losses.filter(loss => !alerts.some(a => a.path === loss.path &&
      (a.lostVersion?.sha256 === loss.hash || a.lostVersion?.uid === loss.remoteUid)));
    const report = { acknowledged, recoveredAfterDisturbance: recovered, losses: losses.length,
      localReportsMatched: losses.filter(loss => local.some(f => f.path === loss.path && f.seq === loss.seq && f.sha256 === loss.hash)).length,
      clientReadAlerts: alerts.length, silent: silent.length, perFamily: Object.fromEntries(families.map(f => [f, losses.filter(l => l.family === f).length])) };
    console.log("QUALIFICATION", JSON.stringify(report));
    return acknowledged === cases.length && recovered === acknowledged && silent.length === 0;
  } finally { reader.close(); device.close(); }
}
