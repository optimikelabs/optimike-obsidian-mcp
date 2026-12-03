import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { lostSave } from "./e1-loss-judge.mjs";
import { openJournal } from "../plugins/optimike-save-journal/store.cjs";
import { openReader } from "../plugins/optimike-save-journal/reader.cjs";

const families = ["sync", "order", "extension", "folder", "rename", "offline", "restart", "clock"];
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
function spec(i, family) {
  const dir = "Allowed/case-" + i;
  const name = dir + "/note.md";
  const names = [name];
  if (family === "rename") names.push(dir + "/from-phone.md", dir + "/from-desktop.md");
  const lines = ["B-" + i, "A-" + i];
  const base = ["Title", lines[1], lines[0], ""].join("\n");
  const saved = ["Title", ...lines, ""].join("\n");
  return { name, names, lines, base, saved, dir };
}
function read(root, name) {
  try { return readFileSync(path.join(root, name)); } catch (e) { if (e.code !== "ENOENT") throw e; }
}
// Deterministic device / Sync model. The restart discards a pending stage and
// reopens the observer. Crash/dispatch identity itself has its own real-worker witness.
async function disturb(root, family, s, inject, i, restart, jump) {
  const f = path.join(root, s.name);
  const extra = "External " + i + "\n";
  const retained = s.saved + extra;
  switch (family) {
    case "sync": writeFileSync(f + ".remote", inject ? extra : retained); renameSync(f + ".remote", f); break;
    case "order": writeFileSync(f, (inject ? s.base : s.saved) + extra); break;
    case "extension": writeFileSync(f, inject ? s.saved.replace(s.lines[0] + "\n", "") : extra + s.saved); break;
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
      // A separate synthetic publisher exits between writing the stage and promotion.
      const crash = spawnSync(process.execPath, ["-e",
        "require('node:fs').writeFileSync(process.argv[1], process.argv[2], { flush: true }); process.exit(19)",
        f + ".stage", retained]);
      assert.equal(crash.status, 19, crash.error?.message);
      await restart();
      if (inject) { rmSync(f + ".stage"); writeFileSync(f, s.base); }
      else renameSync(f + ".stage", f);
      break;
    case "clock":
      const jumped = jump(45 * 86400000);
      writeFileSync(f, inject ? extra : retained);
      utimesSync(f, jumped / 1000, jumped / 1000);
      break;
  }
}
export async function calibrate(vault, restart) {
  const report = [];
  for (const family of families) {
    await memoryGate();
    let caught = 0, falseAlarms = 0;
    for (let i = 0; i < 60; i++) {
      const seed = i % 2 === 0;
      const s = spec(i, family);
      mkdirSync(path.join(vault, s.dir), { recursive: true });
      writeFileSync(path.join(vault, s.name), s.saved);
      let clock = 0;
      await disturb(vault, family, s, seed, i, restart, ms => (clock += ms));
      if (family === "clock") assert.equal(clock, 45 * 86400000);
      const lost = lostSave(s, name => read(vault, name));
      if (lost && seed) caught++;
      if (lost && !seed) falseAlarms++;
      rmSync(path.join(vault, s.dir), { recursive: true, force: true });
    }
    report.push({ family, seeded: 30, detected: caught, missed: 30 - caught, controls: 30, falseAlarms });
  }
  console.log("CALIBRATION", JSON.stringify(report));
  assert.ok(report.every(r => r.missed === 0 && r.falseAlarms === 0), "calibration gate");
}
export async function qualification({ root, vault, call, restart, check, observe }) {
  await calibrate(vault, restart);
  let wall = Date.now(), mono = 0;
  const options = { root: path.join(root, "lab-client"), vault, syncRoots: [], now: () => wall, monotonicNow: () => mono };
  let journal = openJournal(options);
  const reader = openReader(journal.directory);
  const losses = [];
  let acknowledged = 0, recovered = 0;
  try {
    for (let batch = 0; batch < 10; batch++) {
      await memoryGate();
      for (let j = 0; j < 300; j++) {
        const i = batch * 300 + j;
        const family = families[Math.floor(i / 8) % 8], inject = i % 8 === 0;
        const s = spec(i, family), f = path.join(vault, s.name);
        mkdirSync(path.dirname(f), { recursive: true });
        function capture(body, origin, event = "modify") {
          return journal.append({ path: s.name, event, origin, bytes: body, observedMs: ++wall });
        }
        writeFileSync(f, s.base);
        capture(readFileSync(f), "external");
        writeFileSync(f, s.saved);
        const receipt = capture(readFileSync(f), "editor-save");
        assert.equal(receipt.sha256, sha(s.saved));
        acknowledged++;
        if (reader.restore(sha(s.saved))?.equals(Buffer.from(s.saved))) recovered++;
        await disturb(vault, family, s, inject, i, async () => {
          journal.close(); journal = openJournal(options); await restart();
        }, ms => (wall += ms));
        const observed = read(vault, s.name);
        observe(s.name, i, s.base, s.saved, observed?.toString("utf8"));
        if (observed) capture(observed, "external");
        else capture(null, "external", "delete");
        if (lostSave(s, name => read(vault, name))) losses.push({ path: s.name, seq: receipt.seq, lines: s.lines, hash: sha(s.saved), family });
        mono += 10;
      }
      journal.checkDisappearances();
      await check();
      console.log("batch", batch + 1, "acknowledged", acknowledged, "observed losses", losses.length);
    }
    const local = [...reader.disappearances()];
    const alerts = [];
    let cursor;
    do {
      const page = await call("obsidian_sync_alerts", { state: "all", limit: 200, ...(cursor && { cursor }) });
      alerts.push(...page.alerts); cursor = page.nextCursor;
    } while (cursor);
    const silent = losses.filter(loss => !alerts.some(a => a.path === loss.path && (a.lostVersion?.sha256 === loss.hash || a.lostVersion?.uid === 100001 + 3 * Number(loss.path.split("/")[1].slice(5)))));
    const report = { acknowledged, recoveredAtAck: recovered, losses: losses.length,
      localReportsMatched: losses.filter(loss => local.some(f => f.path === loss.path && f.seq === loss.seq && f.sha256 === loss.hash)).length,
      clientReadAlerts: alerts.length, silent: silent.length, perFamily: Object.fromEntries(families.map(f => [f, losses.filter(l => l.family === f).length])) };
    console.log("QUALIFICATION", JSON.stringify(report));
    return acknowledged === 3000 && recovered === acknowledged && silent.length === 0;
  } finally { reader.close(); journal.close(); }
}
