// Qualification of the pinned train. Exit 1 for an observed E1 gap, 2 for a broken lab.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { syncBuiltinESMExports } from "node:module";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, lstatSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { openJournal } from "../plugins/optimike-save-journal/store.cjs";
import { openReader } from "../plugins/optimike-save-journal/reader.cjs";

import { memoryGate, qualification, calibrate } from "./e1-budget-run.mjs";

await memoryGate();
const repository = fileURLToPath(new URL("../", import.meta.url));
const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "e1-lab-")));
const vault = path.join(root, "vault");
const state = path.join(root, "state");
const relative = "Allowed/Inventory.md";
const folder = "Allowed/Alerts";
const file = path.join(vault, relative);
mkdirSync(path.join(vault, folder), { recursive: true });
mkdirSync(state);
const dates = path.join(vault, ".obsidian/plugins/frontmatter-date-manager");
mkdirSync(dates, { recursive: true });
writeFileSync(path.join(vault, ".obsidian/community-plugins.json"), JSON.stringify(["frontmatter-date-manager"]));
writeFileSync(path.join(dates, "data.json"), JSON.stringify({ enableAutoUpdate: true, enableCreateTime: true,
  headerCreated: "created_at", headerUpdated: "updated_at", dateFormat: "yyyy-MM-dd'T'HH:mm:ss", filterRules: "Allowed" }));
for (const name of Object.keys(process.env)) {
  if (/^(OBSIDIAN_|MCP_|OPTIMIKE_|SYNC_RECONCILER_|SEMANTIC_)/.test(name)) delete process.env[name];
}
Object.assign(process.env, {
  HOME: root, LOCALAPPDATA: state, XDG_STATE_HOME: state, XDG_CONFIG_HOME: state,
  OBSIDIAN_RUNTIME_MODE: "headless-filesystem", OBSIDIAN_VAULT: vault,
  OBSIDIAN_SHARED_CACHE_DB_PATH: path.join(state, "cache.sqlite"), OBSIDIAN_ENABLE_CACHE: "false",
  OBSIDIAN_BASE_URL: "http://127.0.0.1:9", OBSIDIAN_API_KEY: "", OPTIMIKE_VAULT_TIMEZONE: "UTC", TZ: "UTC",
  OBSIDIAN_HEADLESS_MARKDOWN_PLAN_ALLOWED_PATHS: "Allowed", OBSIDIAN_HEADLESS_MARKDOWN_RECOVERY: "true",
  OBSIDIAN_HEADLESS_MARKDOWN_APPLY_FAMILIES: "note-create,note-replace,frontmatter-patch",
  OBSIDIAN_HEADLESS_MARKDOWN_PLAN_FAMILIES: "note-create,note-replace,frontmatter-patch",
  OBSIDIAN_SYNC_HEARTBEAT_FILE: path.join(state, "heartbeat.json"), OBSIDIAN_SYNC_WRITE_MAX_AGE_SECONDS: "180",
  MCP_SYNC_RECONCILER_ALERT_FOLDER: folder, MCP_WRITE_MODE: "guarded", MCP_VAULT_INSTRUCTIONS: "off",
  MCP_TOOL_PROFILE: "full", MCP_LOG_LEVEL: "error", SEMANTIC_SEARCH_PREWARM: "false", NODE_ENV: "test",
});
const sha = value => crypto.createHash("sha256").update(value).digest("hex");
const DAY = 86_400_000;
const t = Date.now();
const base = "Inventory.\n";
const saved = base + "Client contribution.\n";
const line = "Server contribution.";
const published = saved + line + "\n";
const remote = base + "Independent change.\n";
// Allocate fixture identities before observing anything. Only the plan's UUID source
// is controlled; dispatch, attribution, detection and notification code run unmodified.
const fixtureId = n => "7f520ab9-ab58-4181-8c43-" + String(n).padStart(12, "0");
const op = fixtureId(1);
const key = "e1-qualification-replace";
const lostUid = 102, overwriterUid = 103, saveSeq = 2;
function overwriteAlertId(note, operationId, lostUid, overwriterUid, missingLine) {
  return "sra-" + sha(JSON.stringify({ v: 2, note, kind: "other_overwrote_server",
    operationId, lostUid, overwriterUid, missing: [missingLine], revived: [] })).slice(0, 24);
}
const expectedId = overwriteAlertId(relative, op, lostUid, overwriterUid, line);
const version = (uid, ts, device, text) => ({ uid, ts, device, text, sha256: sha(text), deleted: false });
const versions = [version(101, t - 40_000, "desktop", saved)];
const histories = new Map([[relative, versions]]);
let now = t, monoOverride, historyReads = 0;
const offline = new Set();
const history = {
  async list(p, since) {
    historyReads++;
    if (offline.has(p)) throw Error("synthetic transport offline");
    return { complete: true, versions: (histories.get(p) ?? []).filter(v => v.ts >= since) };
  },
  state: () => ({ state: "stopped" }), close() {},
};
const jumps = new Map(), boundaries = new Map();
function result(map, id, ok, reason) {
  map.set(id, ok);
  console.log(id, map === jumps ? (ok ? "relié" : "manquant") : (ok ? "passe" : "échoue"), "—", reason);
}
function append(journal, name, text, origin, observedMs) {
  return journal.append({ path: name, event: "modify", origin, observedMs, bytes: Buffer.from(text) });
}
function child(args) {
  const r = spawnSync(process.execPath, args, { cwd: repository, encoding: "utf8", timeout: args.includes("--calibrate-only") ? 1_800_000 : 150_000,
    env: { ...process.env, MCP_TEST_KEEP_STATE: "0" } });
  if (r.error || r.status !== 0) throw Error([r.error, r.stdout, r.stderr].filter(Boolean).join("\n"));
  return r.stdout;
}

async function train() {
  const { syncVaultBinding } = await import("../dist/services/syncVaultBinding.js");
  const { createFilesystemWriteAuthority } = await import("../dist/services/operations/headlessWriteAuthority.js");
  const { HeadlessOperationJournal } = await import("../dist/services/operations/headlessOperationJournal.js");
  const { SyncReconciler } = await import("../dist/services/syncReconciler/reconciler.js");
  const { SyncReconcilerLedger } = await import("../dist/services/syncReconciler/ledger.js");
  const { setActiveSyncReconciler } = await import("../dist/services/syncReconciler/registry.js");
  const { createGovernedNoteReplaceRuntime } = await import("../dist/mcp-server/tools/governedNoteReplaceTools/runtime.js");
  const { registerRuntimeTools } = await import("../dist/mcp-server/tools/runtimeTools/registration.js");
  const authority = createFilesystemWriteAuthority(vault, path.join(state, "optimike-mcp", "headless"));
  const fileJournal = new HeadlessOperationJournal(authority);
  const iso = n => new Date(n).toISOString();
  writeFileSync(process.env.OBSIDIAN_SYNC_HEARTBEAT_FILE, JSON.stringify({
    version: 3, vaultBinding: await syncVaultBinding(vault), clientBinding: "c".repeat(64), state: "ok",
    heartbeatAt: iso(t - 1000), lastSuccessfulPull: { startedAt: iso(t - 3000), completedAt: iso(t - 2000) },
  }));
  let ledger, observer, runtime, client, server, journal, reader;
  const journalOptions = { vault, root: path.join(root, "client"), syncRoots: [], now: () => now };
  async function connect() {
    ledger = new SyncReconcilerLedger(authority.journal + ".markdown-plans.sync-reconciler.sqlite");
    observer = new SyncReconciler({ vaultRoot: vault, ledger, history, serverDevices: ["server"],
      now: () => now, monotonicNow: () => monoOverride ?? now - t, alertStableMs: 60_000 });
    // Substitute the history transport and clocks only. The runtime installs its own
    // pending journal source and governed writer on this instance via the registry.
    setActiveSyncReconciler(observer);
    runtime = createGovernedNoteReplaceRuntime(undefined);
    assert.ok(runtime);
    await connectClient();
  }
  async function connectClient() {
    server = new McpServer({ name: "train", version: "1" });
    await registerRuntimeTools(server, undefined, undefined, runtime);
    const [ct, st] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: "e1-reader", version: "1" });
    await server.connect(st);
    await client.connect(ct);
  }
  async function disconnectClient() {
    await client?.close(); await server?.close();
    client = server = undefined;
  }
  async function disconnect() {
    await disconnectClient();
    observer?.stop(); setActiveSyncReconciler(undefined); runtime?.close(); ledger?.close();
    runtime = observer = ledger = undefined;
  }
  async function call(name, args) {
    const reply = await client.callTool({ name, arguments: args });
    assert.ok(!reply.isError, reply.content[0]?.text);
    return JSON.parse(reply.content[0].text);
  }
  const alerts = () => call("obsidian_sync_alerts", { state: "all" });
  try {
    if (process.argv.includes("--retention")) {
      await connect();
      const { retention } = await import("./e1-retention.mjs");
      return await retention({ root, vault, histories, offline, version, observer, ledger, call, start: t,
        setTime(wall, mono) { now = wall; monoOverride = mono; } });
    }
    if (process.argv.some(arg => ["--qualification", "--calibrate-only"].includes(arg))) {
      const calibrating = process.argv.includes("--calibrate-only");
      if (!calibrating) console.log(child(["scripts/test-e1-lab.mjs", "--calibrate-only"]).trim());
      await connect();
      const transport = { root, vault, call, restart: async () => { await disconnect(); await connect(); },
        check: async () => { await observer.checkAll(); await observer.tick(); },
        observe(s, bytes, event) {
          if (event === "save") {
            histories.set(s.name, [version(s.uid, now-1, s.peer, s.base), version(s.uid+1, now, s.writer, s.saved)]);
            now += s.delayMs;
          } else if (event === "peer-read") {
            assert.equal(sha(bytes), histories.get(s.name).at(-1).sha256);
            now += 1;
          } else {
            const device = s.family === "restart" && s.inject ? "server" : s.peer;
            histories.get(s.name).push({ ...version(s.uid+2, now, device, bytes?.toString("utf8") ?? ""), deleted: !bytes });
          }
        } };
      if (calibrating) { await calibrate(transport); return true; }
      return await qualification(transport);
    }
    journal = openJournal(journalOptions);
    append(journal, relative, base, "external", t - 1000);
    writeFileSync(file, saved);
    const receipt = append(journal, relative, saved, "editor-save", t);
    assert.deepEqual([receipt.seq, receipt.sha256], [saveSeq, sha(saved)]);
    journal.close(); journal = openJournal(journalOptions);
    reader = openReader(journal.directory);
    assert.deepEqual(reader.restore(sha(saved)), Buffer.from(saved));
    result(jumps, "J1", true, "editor-save acknowledged; exact bytes after reopening SQLite");
    result(boundaries, "F1", true, "acknowledged bytes durable at capture and after reopen");
    await connect();
    const randomUUID = crypto.randomUUID;
    let plan;
    try {
      let issued = 0;
      crypto.randomUUID = () => fixtureId(++issued); syncBuiltinESMExports();
      plan = await call("obsidian_note_replace_plan", { path: relative, idempotencyKey: key,
        expectedBeforeSha256: sha(saved), nextContent: published });
    } finally { crypto.randomUUID = randomUUID; syncBuiltinESMExports(); }
    assert.equal(plan.operationId, op);
    const applied = await call("obsidian_note_replace_apply", { planRef: plan.planRef, idempotencyKey: key });
    assert.equal(applied.outcome, "committed", JSON.stringify(applied));
    assert.deepEqual(readFileSync(file), Buffer.from(published));
    const publicationId = sha(JSON.stringify({ binding: authority.binding, headlessMarkdownPublication: op }));
    const proof = fileJournal.transaction(tx => ({ intent: tx.publication(publicationId), dispatch: tx.dispatchState(publicationId) }));
    assert.equal(proof.dispatch, "sent");
    const stat = lstatSync(file, { bigint: true });
    assert.equal(proof.intent.stageIdentity, [stat.dev, stat.ino, stat.birthtimeNs].join(":"));
    assert.deepEqual([proof.intent.state, proof.intent.path, proof.intent.beforeSha256, proof.intent.afterSha256],
      ["published", relative, sha(saved), sha(published)]);
    result(jumps, "J2", true, "same path and saved basis hash sealed and applied (file/CAS, no client save ID)");
    result(boundaries, "F2", true, "plan UUID, durable dispatch, staged identity, committed bytes");
    versions.push(version(lostUid, t + 200, "server", readFileSync(file, "utf8")));
    now = t + 1000;
    await observer.checkAll();
    const nativeUpload = observer.operation(op) ?? observer.operation(publicationId);
    const beforeLoss = await call("obsidian_note_replace_status", { planRef: plan.planRef });
    const upstream = beforeLoss.upstreamReconciliation;
    const values = item => item && typeof item === "object" ? Object.values(item).flatMap(values) : [item];
    const evidence = values(upstream);
    const remoteEvidence = evidence.includes(lostUid) && evidence.includes(sha(published));
    result(boundaries, "F3", Boolean(nativeUpload && upstream?.state === "uploaded" && remoteEvidence),
      "remote uid 102 offered; native receipt state " + (upstream?.state ?? "absent") + ", reads " + historyReads);
    versions.push(version(overwriterUid, t + 600, "phone", remote));
    writeFileSync(file, remote);
    assert.deepEqual(readFileSync(file), Buffer.from(versions.at(-1).text));
    result(jumps, "J3", true, "simulated Sync uploads exact published bytes (102), then replaces the file (103)");
    append(journal, relative, remote, "external", now);
    journal.checkDisappearances();
    const local = [...reader.disappearances({ path: relative })];
    assert.ok(local.some(a => a.seq === saveSeq && a.triggerSeq === saveSeq + 1 && a.sha256 === sha(saved)), JSON.stringify(local));
    now += 90_000; await observer.checkAll(); await observer.tick();
    const native = (await alerts()).alerts;
    const nativeLoss = native.some(a => a.alertId === expectedId);
    result(jumps, "J4", nativeLoss, "unassisted overwrite: " + historyReads + " history reads, " + native.length + " MCP alerts");
    result(boundaries, "F4", nativeLoss, "client has a durable loss; unassisted server alerts: " + native.length);
    if (!nativeLoss) {
      console.log("Diagnostic downstream only: supply the verified publication to recordWrite; never seed a finding, an alert or a note.");
      observer.recordWrite({ path: relative, operationId: op, beforeSha256: sha(saved), afterSha256: sha(published),
        beforeText: saved, afterText: published, committedAtMs: t });
    }
    await observer.checkAll();
    now += 90_000; await observer.checkAll(); await observer.tick();
    const durable = ledger.alerts({}).find(a => a.alertId === expectedId);
    assert.ok(durable, "expected " + expectedId + ", ledger " + JSON.stringify(ledger.alerts({})));
    const notePath = path.join(vault, folder, expectedId + ".md");
    const noteWritten = existsSync(notePath) && readFileSync(notePath, "utf8").includes("sync_alert_id: " + expectedId);
    result(jumps, "J5", noteWritten && durable.noteReceipt === "governed",
      "ledger " + expectedId + ", note " + durable.noteState + ", receipt " + (durable.noteReceipt ?? durable.noteError));
    const verifyRead = async () => {
      const match = (await alerts()).alerts.filter(a => a.alertId === expectedId);
      assert.equal(match.length, 1);
      const a = match[0];
      assert.deepEqual([a.path, a.operationId, a.lostVersion.uid, a.overwriterVersion.uid, a.missingLines],
        [relative, op, lostUid, overwriterUid, [line]]);
      return a;
    };
    function consume(a) {
      // Receipts of the lab client only. Insert exclusively after an actual MCP response.
      const inbox = new DatabaseSync(path.join(state, "lab-client.sqlite"));
      try {
        inbox.exec("CREATE TABLE IF NOT EXISTS reads (alert_id TEXT PRIMARY KEY, body TEXT NOT NULL)");
        return Number(inbox.prepare("INSERT OR IGNORE INTO reads VALUES (?, ?)").run(a.alertId, JSON.stringify(a)).changes);
      } finally { inbox.close(); }
    }
    const firstRead = await verifyRead();
    assert.equal(consume(firstRead), 1);
    await disconnect(); await connect(); await observer.checkAll(); await observer.tick();
    const afterRestart = await verifyRead();
    assert.equal(consume(afterRestart), 0);
    result(jumps, "J6", true, "SDK client calls registered tool before and after restart; one stable ID per response");
    const bytes = reader.restore(sha(saved));
    assert.deepEqual(bytes, Buffer.from(saved));
    const linked = JSON.stringify(afterRestart).includes(sha(saved));
    result(jumps, "J7", linked, "original client bytes restored by independent oracle digest; MCP alert has no client blob reference");
    const restoreKey = "e1-restore";
    const restore = await call("obsidian_note_replace_plan", { path: relative, idempotencyKey: restoreKey,
      expectedBeforeSha256: sha(remote), nextContent: bytes.toString("utf8") });
    assert.equal((await call("obsidian_note_replace_apply", { planRef: restore.planRef, idempotencyKey: restoreKey })).outcome, "committed");
    assert.deepEqual(readFileSync(file), Buffer.from(saved));
    console.log("Restore: fresh governed publication after reconnect; exact original bytes on disk.");

    // An offline reader must recover every event even if more than one page was
    // recorded. Model publications and device histories only, through the same
    // diagnostic input as above. All 201 findings must come from the detector.
    await disconnectClient();
    const backlog = new Set();
    const at = now;
    const addition = "Backlog contribution.";
    const after = base + addition + "\n";
    for (let i = 0; i < 201; i++) {
      const name = "Allowed/Offline-" + i + ".md", operation = fixtureId(1000 + i);
      const uid = 2000 + i * 3;
      backlog.add(overwriteAlertId(name, operation, uid + 1, uid + 2, addition));
      histories.set(name, [version(uid, at - 40_000, "desktop", base),
        version(uid + 1, at + 200, "server", after), version(uid + 2, at + 600, "phone", remote)]);
      writeFileSync(path.join(vault, name), remote);
      observer.recordWrite({ path: name, operationId: operation, beforeText: base, afterText: after,
        beforeSha256: sha(base), afterSha256: sha(after), committedAtMs: at });
    }
    now += 90_000;
    await observer.checkAll();
    assert.ok([...backlog].every(id => ledger.alert(id)?.state === "open"), "all expected losses durably recorded");
    await disconnect(); await connect();
    const descriptor = (await client.listTools()).tools.find(tool => tool.name === "obsidian_sync_alerts");
    const inputs = Object.keys(descriptor.inputSchema.properties);
    const delivered = new Set(), pages = [];
    let cursor;
    const seen = new Set();
    do {
      const page = await call("obsidian_sync_alerts", { state: "open", limit: 200, ...(cursor && { cursor }) });
      pages.push(page.alerts.length);
      for (const a of page.alerts) {
        if (backlog.has(a.alertId)) { assert.equal(consume(a), 1); delivered.add(a.alertId); }
      }
      cursor = page.nextCursor;
      if (cursor) {
        assert.ok(!seen.has(cursor)); seen.add(cursor);
        await disconnect(); await connect();
      }
    } while (cursor);
    result(boundaries, "F5", delivered.size === backlog.size, "offline reader: " + delivered.size + "/" +
      backlog.size + " alerts read; pages=" + pages.join(",") + ", inputs=" + inputs.join(","));
  } finally { reader?.close(); journal?.close(); await disconnect(); }
}

async function corpus() {
  // v18's reduced 1744-I3 and the offline witness, in addition to the current
  // generator's seed (generators evolve). Ground truth contains no publish event.
  const { exercise } = await import("./sync-reconciler-generator/fixture.mjs");
  const { generate } = await import("./sync-reconciler-generator/scenarios.mjs");
  const edit = { type: "deviceEdit", device: "phone", received: false };
  const middle = [{ type: "plan", id: 1, copies: 1, target: 3 }, { type: "restoreTool", pick: 0 }, { type: "purge" }];
  const end = [{ type: "die", id: 1 }, { type: "overwrite", device: "phone" }];
  for (const [label, events] of [["generated", generate(1744)], ["reduced", [edit, ...middle, ...end]],
    ["offline", [edit, { type: "offline" }, ...middle, { type: "online" }, ...end]]]) {
    const run = await exercise(events, { simulateAlertNotes: false, inspect({ ledger, note }) {
      if (label === "generated") return;
      const writes = ledger.writesFor(note).filter(w => w.operationId === "1");
      assert.equal(writes.length, 1, "unpublished intent was actually examined");
      assert.equal(Boolean(writes[0].unconfirmed), true);
    } });
    assert.deepEqual(run.violations, [], label);
    console.log("1744", label, "passe");
  }
  let wall = t, elapsed = 0;
  const options = { vault, root: path.join(root, "corpus"), syncRoots: [], now: () => wall, monotonicNow: () => elapsed,
    settings: { retentionDays: 30, maxBytes: 128 * 1024, actorId: "e1-client" } };
  let journal = openJournal(options), reader;
  try {
    append(journal, "Clock.md", base, "external", wall);
    const original = append(journal, "Clock.md", saved, "editor-save", wall);
    journal.close(); wall += 45 * DAY; journal = openJournal(options);
    journal.reconcile("Clock.md", Buffer.from(base)); journal.prune();
    assert.ok(journal.checkDisappearances().some(f => f.seq === original.seq && f.sha256 === sha(saved)));
    assert.deepEqual(journal.restoreDisappearance(original.seq), Buffer.from(saved));
    console.log("+45 jours passe: perte reconnue, octets intacts");
    append(journal, "Order.md", "A\nB\n", "external", wall);
    const reordered = append(journal, "Order.md", "B\nA\n", "editor-save", wall);
    const overwrite = append(journal, "Order.md", "A\nB\nExternal line.\n", "external", wall);
    journal.checkDisappearances(); reader = openReader(journal.directory);
    const report = [...reader.disappearances({ path: "Order.md" })].some(f =>
      f.seq === reordered.seq && f.triggerSeq === overwrite.seq && f.sha256 === sha("B\nA\n"));
    console.log("A/B → B/A → A/B+ligne", report ? "passe" : "échoue", "— alerte persistante liée aux deux versions:", report);
    if (!report) boundaries.set("F4", false);
    assert.deepEqual(reader.restore(sha("B\nA\n")), Buffer.from("B\nA\n"));
    assert.throws(() => append(journal, "Big.md", Buffer.alloc(250_000), "editor-save", wall), { code: "JOURNAL_CAPACITY" });
    assert.deepEqual(reader.restore(sha(saved)), Buffer.from(saved));
    const earlier = "First acknowledged revision.\n";
    for (const body of [earlier, "Second revision.\n", "Third revision.\n"]) {
      append(journal, "Expiry.md", body, "editor-save", ++wall);
    }
    assert.deepEqual(reader.restore(sha(earlier)), Buffer.from(earlier));
    // Elapsed retention time, distinct from the discontinuity exercised above.
    elapsed += 31 * DAY; wall += 31 * DAY;
    journal.prune();
    const retained = reader.restore(sha(earlier))?.equals(Buffer.from(earlier)) === true;
    const recovery = child(["scripts/test-headless-markdown-recovery.mjs", "--only=reservation"]);
    assert.match(recovery, /PASS review2 N3b .*next write committed/);
    assert.equal(retained, false, "ordinary superseded bytes may expire after 30 days in this fixture");
    const r = spawnSync(process.execPath, ["scripts/test-e1-lab.mjs", "--retention"], { cwd: repository, encoding: "utf8" });
    if (r.error || ![0, 1].includes(r.status)) throw Error([r.error, r.stdout, r.stderr].join("\n"));
    console.log(r.stdout.trim());
    result(boundaries, "F6", r.status === 0, "governed restore, quota refusal and reservation recovery pass; retention requires A1–A4");
  } finally { reader?.close(); journal.close(); }
}

try {
  if (process.argv.some(arg => ["--qualification", "--retention", "--calibrate-only"].includes(arg))) { process.exitCode = (await train()) ? 0 : 1; } else {
  await train();
  await corpus();
  const linked = [...jumps.values()].filter(Boolean).length;
  const passed = [...boundaries.values()].filter(Boolean).length;
  assert.equal(jumps.size, 7); assert.equal(boundaries.size, 6);
  console.log("E1: " + linked + "/7 sauts, " + passed + "/6 frontières.");
  process.exitCode = linked === 7 && passed === 6 ? 0 : 1;
  }
} catch (error) {
  console.error(error); process.exitCode = 2;
} finally { rmSync(root, { recursive: true, force: true }); }
