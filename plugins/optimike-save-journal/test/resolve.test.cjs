// The operator command resolve.cjs: a loss alert closes only through the store's operator handle, after the alertId is
// typed again, with one registry line beside the journal. Every refusal and every cancellation leaves the journal file
// byte for byte and writes no registry line; nothing is ever written in the vault. Concurrency, replacement and
// failure cases are driven at fixed points (while the person types, just before the transaction, just after the
// commit), never by a delay.
const { rebaseline } = require("./monotonic-oracle.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawnSync } = require("node:child_process");
const { Readable, Writable } = require("node:stream");
const { pathToFileURL } = require("node:url");
const { test } = require("node:test");
const { DatabaseSync } = require("node:sqlite");
const { DB_NAME, AUTHORITY_NAME, openJournal } = require("../store.cjs");
const { openAlertReader } = require("../reader.cjs");
const { sha256 } = require("../paths.cjs");
const { runResolve, REGISTRY_NAME, LOCK_NAME, EXIT } = require("../resolve.cjs");

const PLUGIN = path.join(__dirname, "..");
const RESOLVE = path.join(PLUGIN, "resolve.cjs");
const SERVICE = path.join(PLUGIN, "..", "..", "dist", "services", "saveJournalAlerts.js");
const char = code => String.fromCodePoint(code);
const ESC = char(0x1b), RLO = char(0x202e), LRI = char(0x2066), CSI_C1 = char(0x9b);

// The default journal: five losses of five notes, one already closed.
function defaultAlerts({ j, put, save }) {
  save("Notes/Modified.md", "Base\nSaved line M\n"); put("Notes/Modified.md", "Base\n");
  save("Notes/Restored.md", "Base\nSaved line R\n"); put("Notes/Restored.md", "Base\n");
  save("Notes/Deleted.md", "Deleted by another device.\n"); put("Notes/Deleted.md", null, { event: "delete" });
  save("Notes/Ignored.md", "Moved elsewhere.\n"); put("Notes/Ignored.md", null, { event: "delete" });
  put("Archive/Ignored.md", "Moved elsewhere.\n", { event: "create" });
  save("Notes/Done.md", "Base\nSaved line D\n"); put("Notes/Done.md", "Base\n");
  const alerts = j.checkDisappearances();
  assert.equal(alerts.length, 5);
  const done = alerts.find(alert => alert.path === "Notes/Done.md");
  j.resolveDisappearance(done.seq, done.triggerSeq, "ignored");
  const confirmable = Object.fromEntries(j.openDisappearances().map(alert => [alert.path, alert.confirmableDeletion]));
  assert.equal(confirmable["Notes/Deleted.md"], alerts.find(alert => alert.path === "Notes/Deleted.md").triggerSeq);
  assert.equal(confirmable["Notes/Modified.md"], undefined);
}
// Two saves, the second over a base the editor did not attest, then a deletion: two open alerts at one deletion.
function twoAtOneDeletion({ put }) {
  put("Notes/Twice.md", "Base\nfirst\n", { origin: "editor-save", event: "create" });
  put("Notes/Twice.md", "Base\nsecond\n", { origin: "editor-save", editorBaseSha256: "0".repeat(64) });
  put("Notes/Twice.md", null, { event: "delete" });
}

function fixture(t, populate = defaultAlerts, maxBytes = null) {
  const parent = fs.realpathSync.native(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(parent, "save-journal-resolve-"));
  const vault = path.join(dir, "vault");
  const root = path.join(dir, "local");
  fs.mkdirSync(path.join(vault, "Notes"), { recursive: true });
  fs.writeFileSync(path.join(vault, "Notes", "Present.md"), "A note of the vault.\n");
  const limit = bytes => fs.writeFileSync(path.join(root, "settings.json"), JSON.stringify({ retentionDays: 30, maxBytes: bytes }));
  if (maxBytes) { fs.mkdirSync(root); limit(maxBytes); }
  let clock = Date.now() - 3_600_000;
  let journal = null;
  const open = () => journal = openJournal({ root, vault, syncRoots: [], now: () => clock, monotonicNow: () => clock });
  const close = () => { journal?.close(); journal = null; };
  t.after(() => {
    close();
    const real = fs.realpathSync.native(dir);
    if (/^save-journal-resolve-[A-Za-z0-9]+$/.test(path.relative(parent, real))) fs.rmSync(real, { recursive: true, force: true });
  });
  const j = open();
  const put = (name, content, options = {}) => j.append({ path: name, event: "modify", origin: "external", observedMs: ++clock,
    bytes: content == null ? null : Buffer.from(content), ...options });
  const save = (name, content, options = {}) => put(name, content, { origin: "editor-save", event: "create", ...options });
  populate({ j, put, save });
  j.checkDisappearances();
  const all = j.openDisappearances().concat(j.closedDisappearances()).filter(alert => alert.seq > 0);
  const alerts = Object.fromEntries(all.map(alert => [alert.path, alert]));
  const folder = j.directory;
  close();
  const id = name => "loss:" + alerts[name].seq + ":" + alerts[name].triggerSeq;
  return { dir, vault, root, folder, file: path.join(folder, DB_NAME), alerts, all, id, open, close, put, save, limit };
}

// A stdin that delivers its input only after `during` ran: what happens while the person types.
function typed(input, during) {
  let started = false;
  return new Readable({ read() {
    if (started) return;
    started = true;
    Promise.resolve().then(during).then(() => { if (input != null) this.push(input); this.push(null); }, error => this.destroy(error));
  } });
}
async function run(argv, input, { during, hooks, io } = {}) {
  let out = "", err = "";
  const sink = append => new Writable({ write(chunk, _encoding, done) { append(chunk.toString()); done(); } });
  const stdin = Object.assign(during ? typed(input, during) : Readable.from(input == null ? [] : [input]), { isTTY: true });
  const code = await runResolve(argv, { stdin, stdout: sink(text => out += text), stderr: sink(text => err += text), env: {}, hooks, io });
  return { code, out, err };
}
// The same confirmation in another process: the function on an input that says it is a terminal (no pseudo-terminal here).
const childResolve = (argv, input) => spawnSync(process.execPath, ["-e", `const { Readable } = require("node:stream");
  const [argv, input] = JSON.parse(process.env.RESOLVE_TEST_INPUT);
  require(${JSON.stringify(RESOLVE)}).runResolve(argv, { stdin: Object.assign(Readable.from([input]), { isTTY: true }) })
    .then(code => { process.exitCode = code; });`],
{ env: { ...process.env, RESOLVE_TEST_INPUT: JSON.stringify([argv, input]) }, encoding: "utf8", timeout: 60_000 });
const argsFor = (s, action, alertId, reason = "r") => [action, s.folder, alertId, "--reason", reason, "--vault", s.vault];

const journalBytes = folder => sha256(fs.readFileSync(path.join(folder, DB_NAME)));
const registryLines = folder => {
  const file = path.join(folder, REGISTRY_NAME);
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
};
function vaultState(vault) {
  const files = [];
  const walk = folder => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const at = path.join(folder, entry.name);
      if (entry.isDirectory()) walk(at);
      else { const stat = fs.statSync(at); files.push([path.relative(vault, at), stat.size, stat.mtimeMs, sha256(fs.readFileSync(at))]); }
    }
  };
  walk(vault);
  return files.sort();
}
function lists(folder) {
  const reader = openAlertReader(folder);
  try { return reader.read(() => ({ open: reader.losses("open"), closed: reader.losses("closed") })); }
  finally { reader.close(); }
}
const statusOf = (folder, alert) => {
  const { open, closed } = lists(folder);
  const same = other => other.seq === alert.seq && other.triggerSeq === alert.triggerSeq;
  if (open.some(same)) return "open";
  return closed.find(same)?.resolution ?? "absent";
};
// What a read-only connection sees of the journal's schema (no write, no migration).
function schemaOf(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return { userVersion: db.prepare("PRAGMA user_version").get().user_version, schemaVersion: db.prepare("PRAGMA schema_version").get().schema_version,
      earlier: Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'earlier_journals'").get()) };
  } finally { db.close(); }
}
function deletionPins(file, deletionSeq) {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return db.prepare("SELECT COUNT(*) AS n FROM retention_active WHERE detached = ?").get(deletionSeq).n; } finally { db.close(); }
}
function setUserVersion(file, version) {
  const db = new DatabaseSync(file);
  try { db.exec("PRAGMA user_version = " + version); } finally { db.close(); }
}
// Refused or cancelled: the journal keeps every byte, no registry line, the vault unchanged.
async function unchanged(s, argv, input, expected, pattern, options) {
  const before = { journal: journalBytes(s.folder), vault: vaultState(s.vault) };
  const result = await run(argv, input, options);
  assert.equal(result.code, expected, result.err);
  if (pattern) assert.match(result.err, pattern);
  assert.equal(journalBytes(s.folder), before.journal, "the journal file is byte for byte the same");
  assert.equal(fs.existsSync(path.join(s.folder, REGISTRY_NAME)), false, "no registry line, no registry file");
  assert.deepEqual(vaultState(s.vault), before.vault, "nothing is written in the vault");
  return result;
}
const RECORD_KEYS = ["action", "alertId", "at", "journal", "journalId", "operator", "packageVersion", "path", "pluginVersion", "reason",
  "reasonCode", "resolution", "resolveSha256", "seq", "sha256", "storeSha256", "triggerSeq", "vaultId"];

async function closes(t, s, action, name, resolution, alert = s.alerts[name]) {
  const alertId = "loss:" + alert.seq + ":" + alert.triggerSeq;
  const before = vaultState(s.vault);
  const result = await run([action, s.folder, alertId, "--reason", "  rangée depuis le téléphone  ", "--vault", s.vault], alertId + "\n");
  assert.equal(result.code, EXIT.done, result.err);
  assert.match(result.out, new RegExp("Alert +" + alertId + " \\(open\\)"));
  assert.ok(!result.out.includes("Saved line") && !result.out.includes("Deleted by another"), "no note content is printed");
  assert.equal(statusOf(s.folder, alert), resolution);
  const [line, ...more] = registryLines(s.folder);
  assert.deepEqual(more, []);
  assert.deepEqual(Object.keys(line).sort(), [...RECORD_KEYS, ...(action === "confirm-deletion" ? ["alsoClosed", "releasedPins"] : [])].sort());
  const shown = lists(s.folder).closed.find(other => other.seq === alert.seq && other.triggerSeq === alert.triggerSeq);
  assert.deepEqual([line.action, line.alertId, line.seq, line.triggerSeq, line.path, line.sha256, line.resolution, line.reason, line.at],
    [action, alertId, alert.seq, alert.triggerSeq, alert.path, alert.sha256, resolution, "rangée depuis le téléphone", shown.resolvedAt]);
  assert.match(line.at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  assert.equal(line.vaultId, path.basename(s.folder));
  assert.equal(line.storeSha256, sha256(fs.readFileSync(path.join(PLUGIN, "store.cjs"))));
  assert.equal(line.resolveSha256, sha256(fs.readFileSync(RESOLVE)));
  assert.equal(line.operator, os.userInfo().username);
  assert.equal(line.packageVersion, require("../../../package.json").version);
  assert.equal(line.journal, DB_NAME);
  // The last stdout line is the same record, parseable.
  assert.deepEqual(JSON.parse(result.out.trimEnd().split("\n").at(-1)), line);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(path.join(s.folder, REGISTRY_NAME)).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(s.folder, LOCK_NAME)).mode & 0o777, 0o600);
  }
  assert.deepEqual(fs.readdirSync(s.folder).sort(), [AUTHORITY_NAME, DB_NAME, LOCK_NAME, REGISTRY_NAME].sort(), "no other file in the journal folder");
  assert.deepEqual(vaultState(s.vault), before, "nothing is written in the vault");
  // The MCP tool reads the same journal through the same reader: the alert is closed there, with the resolution.
  if (fs.existsSync(SERVICE)) {
    const { readSaveJournalAlerts } = await import(pathToFileURL(SERVICE).href);
    const answer = readSaveJournalAlerts({ directory: s.folder, readerModule: path.join(PLUGIN, "reader.cjs"), vaultPath: s.vault },
      { state: "all", limit: 50, alertId });
    assert.deepEqual([answer.alert.status, answer.alert.resolution], ["closed", resolution]);
  } else {
    t.diagnostic("dist/services/saveJournalAlerts.js absent (npm run build): checked through openAlertReader only");
  }
  return { line, result };
}

test("ignore closes an open loss as ignored, with one registry line", async t => {
  const s = fixture(t);
  const { result } = await closes(t, s, "ignore", "Notes/Ignored.md", "ignored");
  assert.match(result.out, /Kind +loss \(unconfirmed deletion, 1 kept version\)/);
  assert.match(result.out, /Same bytes at Archive\/Ignored\.md \(not proven to be this note\)/);
  assert.match(result.out, new RegExp("Kept bytes +readable: node reader\\.cjs get .* " + s.alerts["Notes/Ignored.md"].sha256));
});

test("restored closes an open loss as restored, with one registry line; a line ended by \\r\\n is an answer", async t => {
  const s = fixture(t);
  const alertId = s.id("Notes/Restored.md");
  const result = await run(argsFor(s, "restored", alertId), alertId + "\r\n");
  assert.equal(result.code, EXIT.done, result.err);
  assert.equal(statusOf(s.folder, s.alerts["Notes/Restored.md"]), "restored");
  assert.deepEqual(registryLines(s.folder).map(line => line.alertId), [alertId]);
});

test("confirm-deletion confirms the deletion through the store: the alert closes and the retention starts", async t => {
  const s = fixture(t);
  const { line } = await closes(t, s, "confirm-deletion", "Notes/Deleted.md", "deletion-confirmed");
  assert.deepEqual([line.alsoClosed, line.releasedPins], [[], 1]);
  const journal = s.open();
  try {
    assert.equal(journal.unconfirmedDeletions().some(deletion => deletion.seq === s.alerts["Notes/Deleted.md"].triggerSeq), false);
    assert.equal(journal.unconfirmedDeletions().some(deletion => deletion.seq === s.alerts["Notes/Ignored.md"].triggerSeq), true,
      "only the named deletion is confirmed");
    assert.deepEqual(journal.restoreDisappearance(s.alerts["Notes/Deleted.md"].seq, s.alerts["Notes/Deleted.md"].triggerSeq),
      Buffer.from("Deleted by another device.\n"), "the kept bytes stay");
  } finally { s.close(); }
});

test("confirm-deletion of a deletion with two open alerts closes both: alsoClosed, pins released, bytes kept", async t => {
  const s = fixture(t, twoAtOneDeletion);
  const trigger = Math.max(...s.all.map(alert => alert.triggerSeq));
  const [first, second] = s.all.filter(alert => alert.triggerSeq === trigger).sort((a, b) => a.seq - b.seq);
  assert.ok(first && second && deletionPins(s.file, trigger) > 0);
  const pins = deletionPins(s.file, trigger);
  const { line, result } = await closes(t, s, "confirm-deletion", "Notes/Twice.md", "deletion-confirmed", second);
  assert.match(result.out, new RegExp("Also closes +loss:" + first.seq + ":" + trigger + " \\(same deletion\\)"));
  assert.deepEqual([line.alsoClosed, line.releasedPins], [["loss:" + first.seq + ":" + trigger], pins]);
  assert.equal(statusOf(s.folder, first), "deletion-confirmed");
  assert.equal(deletionPins(s.file, trigger), 0);
  const journal = s.open();
  try {
    assert.deepEqual(journal.restoreDisappearance(first.seq, first.triggerSeq), Buffer.from("Base\nfirst\n"));
    assert.deepEqual(journal.restoreDisappearance(second.seq, second.triggerSeq), Buffer.from("Base\nsecond\n"));
  } finally { s.close(); }
});

test("confirm-deletion on a loss that is not a deletion is refused, nothing changed", async t => {
  const s = fixture(t);
  await unchanged(s, argsFor(s, "confirm-deletion", s.id("Notes/Modified.md")), s.id("Notes/Modified.md") + "\n", EXIT.refused,
    /not a deletion the journal can confirm/);
});

test("a wrong, empty, missing or unterminated confirmation cancels, nothing changed", async t => {
  const s = fixture(t);
  const alertId = s.id("Notes/Modified.md");
  for (const input of [alertId + " \n", alertId.toUpperCase() + "\n", s.id("Notes/Restored.md") + "\n", "\n", "yes\n", "", null, alertId,
    alertId + "\r", "x".repeat(5000) + alertId + "\n"]) {
    await unchanged(s, argsFor(s, "ignore", alertId), input, EXIT.cancelled, /Cancelled/);
  }
  assert.equal(lists(s.folder).open.length, 4);
});

test("a missing or blank reason is refused, nothing changed", async t => {
  const s = fixture(t);
  const alertId = s.id("Notes/Modified.md");
  for (const reason of [[], ["--reason", ""], ["--reason", "   "], ["--reason", "two\nlines"], ["--reason"]]) {
    await unchanged(s, ["ignore", s.folder, alertId, ...reason, "--vault", s.vault], alertId + "\n", EXIT.refused);
  }
});

test("an alert already closed keeps its resolution: refused, no new registry line", async t => {
  const s = fixture(t);
  const done = s.id("Notes/Done.md");
  const { err } = await unchanged(s, argsFor(s, "restored", done), done + "\n", EXIT.refused, /already closed \(ignored, /);
  assert.ok(err.includes(done));
  // Closed by this command, then asked again: the first resolution and its line stay alone.
  const alertId = s.id("Notes/Ignored.md");
  assert.equal((await run(argsFor(s, "ignore", alertId, "first"), alertId + "\n")).code, EXIT.done);
  const journal = journalBytes(s.folder);
  const again = await run(argsFor(s, "confirm-deletion", alertId, "second"), alertId + "\n");
  assert.equal(again.code, EXIT.refused);
  assert.match(again.err, /already closed \(ignored, /);
  assert.equal(journalBytes(s.folder), journal);
  assert.deepEqual(registryLines(s.folder).map(line => line.reason), ["first"]);
});

test("unknown, malformed, non-canonical, publication and synthetic alertIds are refused, nothing changed", async t => {
  const s = fixture(t);
  const [seq, triggerSeq] = s.id("Notes/Modified.md").slice(5).split(":");
  const cases = [
    ["loss:999:1000", /No open loss alert/], ["loss:abc", /Malformed/], ["loss:1", /Malformed/], ["loss:-1:2", /Malformed/],
    ["loss:1:-2", /Malformed/], ["loss:1:2:3", /Malformed/], ["loss:99999999999999999:1", /Malformed/], ["", /Malformed/],
    ["loss:01:02", /Malformed/], ["loss:0" + seq + ":" + triggerSeq, /Malformed/], ["loss:" + seq + ":0" + triggerSeq, /Malformed/],
    ["loss:+" + seq + ":" + triggerSeq, /Malformed/], [" loss:" + seq + ":" + triggerSeq, /Malformed/], ["LOSS:" + seq + ":" + triggerSeq, /Malformed/],
    ["publication:plan-1", /obsidian_note_create_status/], ["loss:0:-1000000000001", /earlier journal file/],
    ["loss:0:-5", /No open loss alert/], ["loss:0:-999999999999", /No open loss alert/], ["loss:0:-05", /Malformed/], ["loss:0:5", /Malformed/], ["loss:0:0", /Malformed/],
  ];
  for (const [alertId, pattern] of cases) {
    await unchanged(s, argsFor(s, "ignore", alertId), alertId + "\n", EXIT.refused, pattern);
  }
});

test("an action is an own key only: constructor, toString and __proto__ are refused before anything is shown or opened", async t => {
  const s = fixture(t);
  const alertId = s.id("Notes/Modified.md");
  for (const action of ["constructor", "toString", "__proto__", "hasOwnProperty", "valueOf"]) {
    const result = await unchanged(s, argsFor(s, action, alertId), alertId + "\n", EXIT.refused, /Unknown action/);
    assert.equal(result.out, "", "nothing is shown, no question is asked");
  }
});

test("options and folders: no --yes or --force, no --file, the journal folder of this vault only", async t => {
  const s = fixture(t);
  const alertId = s.id("Notes/Modified.md");
  const base = [s.folder, alertId, "--reason", "r", "--vault", s.vault];
  await unchanged(s, ["ignore", ...base, "--yes"], alertId + "\n", EXIT.refused, /There is no --yes or --force/);
  await unchanged(s, ["ignore", ...base, "--force", "1"], alertId + "\n", EXIT.refused, /There is no --yes or --force/);
  await unchanged(s, ["ignore", ...base, "--file", "journal.sqlite"], alertId + "\n", EXIT.refused, /Only the current journal/);
  await unchanged(s, ["ignore", ...base, "--vault", s.vault], alertId + "\n", EXIT.refused, /given twice/);
  await unchanged(s, ["ignore", ...base, "--__proto__", "x"], alertId + "\n", EXIT.refused, /Unknown option/);
  await unchanged(s, ["delete", ...base], alertId + "\n", EXIT.refused, /Unknown action/);
  await unchanged(s, ["ignore", s.folder, alertId, "--reason", "r"], alertId + "\n", EXIT.refused, /vault path is required/);
  await unchanged(s, ["ignore", s.root, alertId, "--reason", "r", "--vault", s.vault], alertId + "\n", EXIT.refused,
    /looks like the journals' root/);
  const other = path.join(s.dir, "other-vault");
  fs.mkdirSync(other);
  await unchanged(s, ["ignore", s.folder, alertId, "--reason", "r", "--vault", other], alertId + "\n", EXIT.refused, /another vault/);
  await unchanged(s, ["ignore", path.join(s.vault, "Notes"), alertId, "--reason", "r", "--vault", s.vault], alertId + "\n", EXIT.refused,
    /inside the vault/);
  assert.deepEqual(fs.readdirSync(s.root).sort(), [path.basename(s.folder), "device-format-1.sqlite"].sort(), "no journal folder was created");
});

// H1: the closure is decided in the transaction that makes it; no time window, no guess.
test("H1: two concurrent ignores of one alert: the first closes it, the second is refused with no registry line", async t => {
  const s = fixture(t);
  const alertId = s.id("Notes/Modified.md");
  let first;
  const second = await run(argsFor(s, "ignore", alertId, "second"), alertId + "\n", {
    during: async () => { first = await run(argsFor(s, "ignore", alertId, "first"), alertId + "\n"); } });
  assert.equal(first.code, EXIT.done, first.err);
  assert.equal(second.code, EXIT.refused, second.err);
  assert.match(second.err, /was closed meanwhile \(ignored, /);
  assert.deepEqual(registryLines(s.folder).map(line => [line.alertId, line.reason]), [[alertId, "first"]]);
});

test("H1: another process closes the alert just before the transaction: refused, exactly its own line in the registry", async t => {
  const s = fixture(t);
  const alertId = s.id("Notes/Restored.md");
  let child;
  const result = await run(argsFor(s, "restored", alertId, "mine"), alertId + "\n", { hooks: { beforeTransaction: () => {
    child = childResolve(argsFor(s, "ignore", alertId, "other"), alertId + "\n");
  } } });
  assert.equal(child.status, EXIT.done, child.stderr);
  assert.equal(result.code, EXIT.refused, result.err);
  assert.match(result.err, /was closed meanwhile \(ignored, /);
  assert.equal(statusOf(s.folder, s.alerts["Notes/Restored.md"]), "ignored");
  assert.deepEqual(registryLines(s.folder).map(line => [line.alertId, line.reason, line.resolution]), [[alertId, "other", "ignored"]]);
});

test("H1: an ignore of the target while the person types: confirm-deletion is refused, no retention released", async t => {
  const s = fixture(t);
  const alertId = s.id("Notes/Deleted.md");
  const trigger = s.alerts["Notes/Deleted.md"].triggerSeq;
  const pins = deletionPins(s.file, trigger);
  let ignored;
  const result = await run(argsFor(s, "confirm-deletion", alertId), alertId + "\n", {
    during: async () => { ignored = await run(argsFor(s, "ignore", alertId, "ignored first"), alertId + "\n"); } });
  assert.equal(ignored.code, EXIT.done, ignored.err);
  assert.equal(result.code, EXIT.refused, result.err);
  assert.equal(statusOf(s.folder, s.alerts["Notes/Deleted.md"]), "ignored");
  assert.equal(deletionPins(s.file, trigger), pins, "the deletion's kept versions keep their protection");
  assert.deepEqual(registryLines(s.folder).map(line => line.action), ["ignore"]);
});

test("H1: an ignore of another alert of the same deletion while the person types: confirm-deletion is refused, nothing released", async t => {
  const s = fixture(t, twoAtOneDeletion);
  const trigger = Math.max(...s.all.map(alert => alert.triggerSeq));
  const [first, second] = s.all.filter(alert => alert.triggerSeq === trigger).sort((a, b) => a.seq - b.seq);
  const pins = deletionPins(s.file, trigger);
  const target = "loss:" + second.seq + ":" + trigger, sibling = "loss:" + first.seq + ":" + trigger;
  let ignored;
  const result = await run(argsFor(s, "confirm-deletion", target), target + "\n", {
    during: async () => { ignored = await run(argsFor(s, "ignore", sibling), sibling + "\n"); } });
  assert.equal(ignored.code, EXIT.done, ignored.err);
  assert.equal(result.code, EXIT.refused, result.err);
  assert.match(result.err, /changed since it was shown/);
  assert.deepEqual([statusOf(s.folder, first), statusOf(s.folder, second)], ["ignored", "open"]);
  assert.equal(deletionPins(s.file, trigger), pins);
  assert.deepEqual(registryLines(s.folder).map(line => line.alertId), [sibling]);
});

// H2: the journal and the alert shown are the ones changed, or nothing changes.
test("H2: another journal put in place of the folder while the person types: refused, neither journal changed", async t => {
  const a = fixture(t);
  const b = fixture(t);
  const alertId = a.id("Notes/Modified.md");
  assert.equal(alertId, b.id("Notes/Modified.md"), "the same alertId exists in both journals");
  const [aBytes, bBytes] = [journalBytes(a.folder), journalBytes(b.folder)];
  const aside = a.folder + "-aside";
  const result = await run(argsFor(a, "ignore", alertId), alertId + "\n", { during: () => {
    fs.renameSync(a.folder, aside);
    fs.renameSync(b.folder, a.folder);
  } });
  assert.equal(result.code, EXIT.refused, result.err);
  assert.match(result.err, /not the one read before the confirmation|was replaced/);
  assert.equal(journalBytes(a.folder), bBytes, "the journal put in place is unchanged");
  assert.equal(journalBytes(aside), aBytes, "the journal that was shown is unchanged");
  assert.equal(statusOf(a.folder, b.alerts["Notes/Modified.md"]), "open");
  assert.deepEqual([fs.existsSync(path.join(a.folder, REGISTRY_NAME)), fs.existsSync(path.join(aside, REGISTRY_NAME))], [false, false]);
});

test("H2: a journal renamed to this vault's id but recorded for another vault is refused before the question", async t => {
  const a = fixture(t);
  const b = fixture(t);
  fs.renameSync(a.folder, a.folder + "-aside");
  fs.renameSync(b.folder, a.folder);
  const alertId = a.id("Notes/Modified.md");
  const result = await unchanged(a, argsFor(a, "ignore", alertId), alertId + "\n", EXIT.refused, /recorded for another vault/);
  assert.doesNotMatch(result.out, /Type the alertId/);
});

test("H2: a --vault link re-pointed while the person types changes nothing of what was shown: the shown alert closes", async t => {
  const a = fixture(t);
  const b = fixture(t);
  const link = path.join(a.dir, "vault-link");
  const kind = process.platform === "win32" ? "junction" : "dir";
  fs.symlinkSync(a.vault, link, kind);
  const alertId = a.id("Notes/Modified.md");
  const bBytes = journalBytes(b.folder);
  const result = await run(["ignore", a.folder, alertId, "--reason", "r", "--vault", link], alertId + "\n", { during: () => {
    fs.unlinkSync(link);
    fs.symlinkSync(b.vault, link, kind);
  } });
  assert.equal(result.code, EXIT.done, result.err);
  assert.equal(statusOf(a.folder, a.alerts["Notes/Modified.md"]), "ignored");
  assert.equal(journalBytes(b.folder), bBytes);
  assert.deepEqual(registryLines(a.folder).map(line => [line.path, line.vaultId]), [["Notes/Modified.md", path.basename(a.folder)]]);
  assert.equal(fs.existsSync(path.join(b.folder, REGISTRY_NAME)), false);
});

// H3: once committed, nothing turns the closure into a refusal, and its line is never lost.
test("H3: a write lock taken right after the commit changes nothing: code 0, one registry line", async t => {
  const s = fixture(t);
  const alertId = s.id("Notes/Modified.md");
  const locker = new DatabaseSync(s.file);
  let locked = false;
  try {
    const result = await run(argsFor(s, "ignore", alertId), alertId + "\n", { hooks: { afterCommit: () => {
      locker.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE");
      locked = true;
    } } });
    assert.ok(locked);
    assert.equal(result.code, EXIT.done, result.err);
    assert.deepEqual(registryLines(s.folder).map(line => line.alertId), [alertId]);
  } finally { if (locked) locker.exec("ROLLBACK"); locker.close(); }
  assert.equal(statusOf(s.folder, s.alerts["Notes/Modified.md"]), "ignored");
});

for (const [label, options, pattern] of [
  ["the registry write fails", { io: { writeSync: () => { throw Object.assign(new Error("EIO: i/o error, write"), { code: "EIO" }); } } }, /EIO/],
  ["the registry accepts no byte", { io: { writeSync: () => 0 } }, /accepted no byte/],
  ["the fsync fails", { io: { fsyncSync: () => { throw new Error("EIO: fsync"); } } }, /fsync/],
  ["an error follows the commit", { hooks: { afterCommit: () => { throw new Error("after the commit"); } } }, /after the commit/],
]) {
  test("H3: " + label + " after the commit: code 3, the exact line to keep is printed, the journal is closed", async t => {
    const s = fixture(t);
    const alertId = s.id("Notes/Modified.md");
    const result = await run(argsFor(s, "ignore", alertId), alertId + "\n", options);
    assert.equal(result.code, EXIT.unrecorded, result.err);
    assert.match(result.err, /The alert IS closed in the journal \(ignored, /);
    assert.match(result.err, pattern);
    const kept = JSON.parse(result.err.trimEnd().split("\n").at(-1));
    assert.deepEqual([kept.alertId, kept.resolution, kept.path, kept.reason], [alertId, "ignored", "Notes/Modified.md", "r"]);
    const closed = lists(s.folder).closed.find(alert => alert.seq === s.alerts["Notes/Modified.md"].seq);
    assert.deepEqual([closed.resolution, closed.resolvedAt], ["ignored", kept.at], "the line names the journal's own closure");
    if (!options.io?.fsyncSync) assert.deepEqual(registryLines(s.folder), [], "nothing reached the registry");
  });
}

test("H3: a partial registry write exits with code 3; the fragment then stops every closure until it is repaired", async t => {
  const s = fixture(t);
  const alertId = s.id("Notes/Modified.md");
  const result = await run(argsFor(s, "ignore", alertId), alertId + "\n", { io: { writeSync: (fd, buffer, offset) => {
    fs.writeSync(fd, buffer, offset, 10);
    throw new Error("ENOSPC: no space left on device, write");
  } } });
  assert.equal(result.code, EXIT.unrecorded, result.err);
  const registry = fs.readFileSync(path.join(s.folder, REGISTRY_NAME));
  assert.equal(registry.length, 10);
  const next = s.id("Notes/Restored.md");
  const before = journalBytes(s.folder);
  const refused = await run(argsFor(s, "ignore", next), next + "\n");
  assert.equal(refused.code, EXIT.refused);
  assert.match(refused.err, /damaged: it does not end with a line break/);
  assert.equal(journalBytes(s.folder), before);
  assert.deepEqual(fs.readFileSync(path.join(s.folder, REGISTRY_NAME)), registry);
});

// H4: the operator handle opens only what exists, in this schema, and creates or migrates nothing.
test("H4: the journal folder moved while the person types: refused, no file or folder created", async t => {
  const s = fixture(t);
  const alertId = s.id("Notes/Modified.md");
  const moved = s.folder + "-moved";
  const bytes = journalBytes(s.folder);
  const result = await run(argsFor(s, "ignore", alertId), alertId + "\n", { during: () => fs.renameSync(s.folder, moved) });
  assert.equal(result.code, EXIT.refused, result.err);
  assert.match(result.err, /no longer the folder that was read/);
  assert.equal(fs.existsSync(s.folder), false, "the folder is not created again");
  assert.deepEqual(fs.readdirSync(s.root).sort(), [path.basename(moved), "device-format-1.sqlite"].sort());
  assert.deepEqual(fs.readdirSync(moved).sort(), [AUTHORITY_NAME, DB_NAME].sort());
  assert.equal(journalBytes(moved), bytes);
});

test("H4: the journal file or the authority gone while the person types: refused, neither created", async t => {
  for (const name of [DB_NAME, AUTHORITY_NAME]) {
    const s = fixture(t);
    const alertId = s.id("Notes/Modified.md");
    const aside = path.join(s.dir, name + ".aside");
    const result = await run(argsFor(s, "ignore", alertId), alertId + "\n", { during: () => fs.renameSync(path.join(s.folder, name), aside) });
    assert.equal(result.code, EXIT.refused, result.err);
    assert.match(result.err, /nothing was created/);
    assert.equal(fs.existsSync(path.join(s.folder, name)), false, name + " is not created");
    assert.deepEqual(fs.readdirSync(s.folder).filter(file => file !== REGISTRY_NAME && file !== LOCK_NAME).sort(),
      [DB_NAME, AUTHORITY_NAME].filter(file => file !== name));
  }
});

test("H4: an earlier journal.sqlite appearing beside the journal is never recorded: no earlier_journals, same schema", async t => {
  const s = fixture(t);
  const alertId = s.id("Notes/Modified.md");
  const schema = schemaOf(s.file);
  const result = await run(argsFor(s, "ignore", alertId), alertId + "\n", { during: () => {
    fs.writeFileSync(path.join(s.folder, "journal.sqlite"), "an earlier build's journal");
  } });
  assert.equal(result.code, EXIT.done, result.err);
  assert.deepEqual(schemaOf(s.file), schema, "no earlier_journals table, no schema change");
  assert.equal(schema.earlier, false);
});

test("H4: a journal in an earlier schema version is refused, before or after the question, and not migrated", async t => {
  const s = fixture(t);
  const alertId = s.id("Notes/Modified.md");
  setUserVersion(s.file, 4);
  rebaseline();
  const before = schemaOf(s.file);
  await unchanged(s, argsFor(s, "ignore", alertId), alertId + "\n", EXIT.refused, /schema 4, not 5/);
  setUserVersion(s.file, 5);
  rebaseline();
  const bytes = { value: null };
  const result = await run(argsFor(s, "ignore", alertId), alertId + "\n", { during: () => {
    setUserVersion(s.file, 4);
    bytes.value = journalBytes(s.folder);
  } });
  assert.equal(result.code, EXIT.refused, result.err);
  assert.match(result.err, /schema 4, not 5/);
  assert.equal(journalBytes(s.folder), bytes.value);
  assert.deepEqual(schemaOf(s.file), before);
  assert.equal(fs.existsSync(path.join(s.folder, REGISTRY_NAME)), false);
});

// M1: the registry is complete before anything changes.
test("M1: a registry that does not end with a complete JSON line is refused before the question and before the mutation", async t => {
  const s = fixture(t);
  const alertId = s.id("Notes/Modified.md");
  const registry = path.join(s.folder, REGISTRY_NAME);
  for (const content of ["{\"alertId\":\"loss:1:2\"}", "{\"alertId\":\"loss:1:2\"}\n{\"trunc", "{broken\n", "[1]\n"]) {
    fs.writeFileSync(registry, content);
    const before = journalBytes(s.folder);
    const result = await run(argsFor(s, "ignore", alertId), alertId + "\n");
    assert.equal(result.code, EXIT.refused, content);
    assert.match(result.err, /is damaged/);
    assert.doesNotMatch(result.out, /Type the alertId/);
    assert.equal(journalBytes(s.folder), before);
    assert.equal(fs.readFileSync(registry, "utf8"), content);
  }
  fs.writeFileSync(registry, "{\"alertId\":\"loss:1:2\"}\n");
  const before = journalBytes(s.folder);
  const result = await run(argsFor(s, "ignore", alertId), alertId + "\n", { during: () => fs.appendFileSync(registry, "{\"half") });
  assert.equal(result.code, EXIT.refused);
  assert.match(result.err, /is damaged/);
  assert.equal(journalBytes(s.folder), before, "the journal is not changed");
  assert.equal(statusOf(s.folder, s.alerts["Notes/Modified.md"]), "open");
});

// M2: what the terminal shows is escaped; the registry keeps the exact value.
test("M2: a path with a line break, an ANSI sequence and direction controls is escaped on the terminal, exact in the registry", async t => {
  const evil = "Notes/evil\n" + ESC + "[31mred" + CSI_C1 + "2J" + RLO + "dm." + LRI + "txt.md";
  const s = fixture(t, ({ save, put }) => { save(evil, "Base\nlost\n"); put(evil, "Base\n"); });
  const alertId = s.id(evil);
  const reason = "tidy " + RLO + "up";
  const result = await run(argsFor(s, "ignore", alertId, reason), alertId + "\n");
  assert.equal(result.code, EXIT.done, result.err);
  for (const raw of [ESC, CSI_C1, RLO, LRI]) {
    assert.ok(!result.out.includes(raw) && !result.err.includes(raw), "no raw U+" + raw.codePointAt(0).toString(16) + " on the terminal");
  }
  assert.match(result.out, /Path +Notes\/evil\\u000a\\u001b\[31mred\\u009b2J\\u202edm\.\\u2066txt\.md\n/);
  assert.match(result.out, /Reason +tidy \\u202eup\n/);
  const [line] = registryLines(s.folder);
  assert.deepEqual([line.path, line.reason], [evil, reason], "the registry keeps the exact values");
  assert.ok(fs.readFileSync(path.join(s.folder, REGISTRY_NAME), "utf8").includes(RLO), "raw in the JSONL");
  assert.deepEqual(JSON.parse(result.out.trimEnd().split("\n").at(-1)), line, "the line shown parses to the same record");
  const refused = await run(["ignore", s.folder, alertId, "--reason", "r", "--vault", path.join(s.dir, "none" + ESC + "[2J" + RLO)], alertId + "\n");
  assert.equal(refused.code, EXIT.refused);
  assert.ok(!refused.err.includes(ESC) && !refused.err.includes(RLO));
  assert.match(refused.err, /\\u001b\[2J\\u202e/);
});

// M3: every alert of the disappearances table is closable the same way; kept bytes are shown only when they are.
test("M3: blob-integrity alerts, the first occurrence (triggerSeq 0) and a later one, close the same way; no bytes announced", async t => {
  const s = fixture(t);
  const lost = s.alerts["Notes/Modified.md"];
  const corrupt = () => {
    const db = new DatabaseSync(s.file);
    try { db.prepare("UPDATE blobs SET bytes = ? WHERE sha256 = ?").run(Buffer.from("not these bytes"), lost.sha256); } finally { db.close(); }
    rebaseline();
  };
  const occurrence = () => {
    const journal = s.open();
    try {
      assert.throws(() => journal.restoreDisappearance(lost.seq, lost.triggerSeq), /SHA-256/);
      return journal.openDisappearances().find(alert => alert.reasonCode === "blob-integrity");
    } finally { s.close(); }
  };
  corrupt();
  const first = occurrence();
  assert.equal(first.triggerSeq, 0);
  const firstId = "loss:" + first.seq + ":0";
  const one = await run(argsFor(s, "ignore", firstId, "known corruption"), firstId + "\n");
  assert.equal(one.code, EXIT.done, one.err);
  assert.match(one.out, /Kind +blob-integrity\n/);
  assert.match(one.out, /Kept bytes +none this command can point to \(absent, or failing their SHA-256 check\)/);
  assert.doesNotMatch(one.out, /reader\.cjs get/);
  const later = occurrence();
  assert.ok(later.triggerSeq > 0 && later.seq === first.seq);
  const laterId = "loss:" + later.seq + ":" + later.triggerSeq;
  const two = await run(argsFor(s, "ignore", laterId, "again"), laterId + "\n");
  assert.equal(two.code, EXIT.done, two.err);
  assert.deepEqual(registryLines(s.folder).map(line => [line.alertId, line.reasonCode, line.resolution]),
    [[firstId, "blob-integrity", "ignored"], [laterId, "blob-integrity", "ignored"]]);
  assert.deepEqual([statusOf(s.folder, first), statusOf(s.folder, later)], ["ignored", "ignored"]);
});

test("M3: a preimage-unknown alert announces no kept bytes, and closes like any other", async t => {
  const s = fixture(t, ({ put }) => {
    put("Notes/Stalled.md", "Earlier journal copy\n", { origin: "editor-save", event: "create" });
    put("Notes/Stalled.md", "New editor text\n", { origin: "editor-save", preimageUnknown: true, captureId: "restart:1" });
  });
  const alert = s.all.find(other => other.reasonCode === "preimage-unknown");
  assert.ok(alert);
  const alertId = "loss:" + alert.seq + ":" + alert.triggerSeq;
  const result = await run(argsFor(s, "restored", alertId), alertId + "\n");
  assert.equal(result.code, EXIT.done, result.err);
  assert.match(result.out, /Kept bytes +none this command can point to \(the lost version's bytes are unknown\)/);
  assert.doesNotMatch(result.out, /reader\.cjs get/);
  assert.equal(statusOf(s.folder, alert), "restored");
});

test("the real command refuses a confirmation that is not typed in a terminal, for every action and every kind of alert", async t => {
  const s = fixture(t), full = fixture(t, refusedCapture, 256 * KIB);
  for (const [at, action, alertId] of [[s, "ignore", s.id("Notes/Modified.md")], [s, "restored", s.id("Notes/Restored.md")],
    [s, "confirm-deletion", s.id("Notes/Deleted.md")], [full, "ignore", "loss:0:-1"]]) {
    const files = fs.readdirSync(at.folder), bytes = journalBytes(at.folder);
    for (const input of [alertId + "\n", ""]) {
      const result = spawnSync(process.execPath, [RESOLVE, ...argsFor(at, action, alertId)], { input, encoding: "utf8", timeout: 60_000 });
      assert.equal(result.status, EXIT.refused, result.stdout + result.stderr);
      assert.match(result.stderr, /typed by a person in a terminal/);
      assert.equal(result.stdout, "", "nothing is asked");
    }
    assert.deepEqual([fs.readdirSync(at.folder), journalBytes(at.folder)], [files, bytes]);
  }
});

test("another process closes the alert while the server keeps its journal open; a wrong confirmation cancels", t => {
  const s = fixture(t);
  const server = s.open();
  const alertId = s.id("Notes/Modified.md");
  const env = { ...process.env, OBSIDIAN_VAULT_PATH: s.vault };
  const command = input => childResolve(argsFor(s, "ignore", alertId, "phone tidy-up"), input);
  const cancelled = command("not the id\n");
  assert.equal(cancelled.status, EXIT.cancelled, cancelled.stderr);
  assert.deepEqual(registryLines(s.folder), []);
  const unterminated = command(alertId);
  assert.equal(unterminated.status, EXIT.cancelled, unterminated.stderr);
  assert.deepEqual(registryLines(s.folder), []);
  const done = command(alertId + "\n");
  assert.equal(done.status, EXIT.done, done.stderr);
  assert.match(done.stdout, /Type the alertId again/);
  assert.deepEqual(registryLines(s.folder).map(line => [line.alertId, line.resolution, line.reason]), [[alertId, "ignored", "phone tidy-up"]]);
  // The server's own connection sees the closure.
  assert.deepEqual(server.closedDisappearances().filter(alert => alert.seq === s.alerts["Notes/Modified.md"].seq).map(alert => alert.resolution),
    ["ignored"]);
  const usage = spawnSync(process.execPath, [RESOLVE], { encoding: "utf8", env });
  assert.equal(usage.status, EXIT.refused);
  assert.match(usage.stderr, /Usage: node resolve\.cjs/);
});

// Recheck regressions (Astra on 6b59fb26): HIGH 1, HIGH 2, MEDIUM, LOW.
test("R2-H1a: confirm-deletion refused when shown identicalContentAt disappears before commit", async t => {
  const s = fixture(t);
  const alert = s.alerts["Notes/Ignored.md"];
  const alertId = s.id("Notes/Ignored.md");
  const result = await run(argsFor(s, "confirm-deletion", alertId, "archive exists"), alertId + "\n", {
    during: () => {
      const j = s.open();
      try { j.reconcile("Archive/Ignored.md", null); } finally { s.close(); }
    },
  });
  assert.match(result.out, /Same bytes at Archive\/Ignored\.md/);
  assert.equal(result.code, EXIT.refused, result.err);
  assert.match(result.err, /identicalContentAt differs/);
  assert.equal(statusOf(s.folder, alert), "open");
  assert.deepEqual(registryLines(s.folder), []);
});

test("R2-H1b: confirm-deletion refused when shown kept blob becomes corrupt before commit", async t => {
  const s = fixture(t);
  const alert = s.alerts["Notes/Deleted.md"];
  const alertId = s.id("Notes/Deleted.md");
  const result = await run(argsFor(s, "confirm-deletion", alertId, "blob checked"), alertId + "\n", {
    during: () => {
      const db = new DatabaseSync(s.file);
      try { db.prepare("UPDATE blobs SET bytes = ? WHERE sha256 = ?").run(Buffer.from("corrupted"), alert.sha256); }
      finally { db.close(); }
      rebaseline();
    },
  });
  assert.match(result.out, /reader\.cjs get/);
  assert.equal(result.code, EXIT.refused, result.err);
  assert.match(result.err, /keptSha256 differs/);
  assert.equal(statusOf(s.folder, alert), "open");
  assert.deepEqual(registryLines(s.folder), []);
});

test("R2-H1c: confirm-deletion refused when protected version ids change while preserving pin count", async t => {
  const s = fixture(t);
  const alert = s.alerts["Notes/Deleted.md"];
  const other = s.alerts["Notes/Modified.md"];
  const alertId = s.id("Notes/Deleted.md");
  const result = await run(argsFor(s, "confirm-deletion", alertId, "pins checked"), alertId + "\n", {
    during: () => {
      const db = new DatabaseSync(s.file);
      try {
        db.prepare("DELETE FROM retention_active WHERE detached = ?").run(alert.triggerSeq);
        db.prepare("INSERT OR REPLACE INTO retention_active (path, seq, detached) VALUES (?, ?, ?)").run(alert.path, other.seq, alert.triggerSeq);
      } finally { db.close(); }
      rebaseline();
    },
  });
  assert.equal(result.code, EXIT.refused, result.err);
  assert.match(result.err, /kept versions protected by .* changed/);
  assert.equal(statusOf(s.folder, alert), "open");
  assert.deepEqual(registryLines(s.folder), []);
});

test("R2-H2a: operator lock serializes concurrent resolutions and a 10-byte partial write blocks the next alert", async t => {
  // Part 1: B fails mid-write leaving 10 bytes in the registry between A's confirmation and A's lock acquisition.
  const s = fixture(t);
  const alertA = s.alerts["Notes/Modified.md"];
  const alertB = s.alerts["Notes/Restored.md"];
  const idA = s.id("Notes/Modified.md");
  const idB = s.id("Notes/Restored.md");
  const childScript = `
    const fs = require("node:fs");
    const { Readable, Writable } = require("node:stream");
    const { runResolve } = require(${JSON.stringify(RESOLVE)});
    const argv = JSON.parse(process.env.K12_ARGV);
    const input = Object.assign(Readable.from([process.env.K12_INPUT]), { isTTY: true });
    const sink = () => new Writable({ write(_c, _e, cb) { cb(); } });
    runResolve(argv, {
      stdin: input, stdout: sink(), stderr: sink(), env: {},
      io: { writeSync(fd, buf, off, len) { fs.writeSync(fd, buf, off, Math.min(10, len)); throw Object.assign(new Error("ENOSPC: short write"), { code: "ENOSPC" }); } },
    }).then(code => { process.exitCode = code; });
  `;
  let childB;
  const resA = await run(argsFor(s, "ignore", idA, "operator A"), idA + "\n", {
    hooks: {
      beforeTransaction: () => {
        childB = spawnSync(process.execPath, ["-e", childScript], {
          env: { ...process.env, K12_ARGV: JSON.stringify(argsFor(s, "ignore", idB, "operator B")), K12_INPUT: idB + "\n" },
          encoding: "utf8",
          timeout: 60_000,
        });
      },
    },
  });
  assert.equal(childB.status, EXIT.unrecorded, childB.stderr);
  assert.equal(statusOf(s.folder, alertB), "ignored");
  assert.equal(resA.code, EXIT.refused, resA.err);
  assert.match(resA.err, /is damaged/);
  assert.equal(statusOf(s.folder, alertA), "open", "A did not close its alert on top of B's 10-byte fragment");
  assert.equal(fs.readFileSync(path.join(s.folder, REGISTRY_NAME)).length, 10, "nothing concatenated to the fragment");

  // Part 2: while A holds the operator lock (beforeCommit through afterCommit), another connection cannot acquire it.
  const s2 = fixture(t);
  const id2 = s2.id("Notes/Modified.md");
  const probeLock = () => {
    const probe = new DatabaseSync(path.join(s2.folder, LOCK_NAME));
    try {
      probe.exec("PRAGMA busy_timeout = 20;");
      probe.exec("BEGIN IMMEDIATE");
      probe.exec("ROLLBACK");
      return false;
    } catch (error) {
      return /locked/i.test(error.message);
    } finally {
      probe.close();
    }
  };
  let lockedBefore = false, lockedAfter = false;
  const res2 = await run(argsFor(s2, "ignore", id2, "lock check"), id2 + "\n", {
    hooks: {
      beforeCommit: () => { lockedBefore = probeLock(); },
      afterCommit: () => { lockedAfter = probeLock(); },
    },
  });
  assert.equal(res2.code, EXIT.done, res2.err);
  assert.equal(lockedBefore, true, "operator lock held before SQLite transaction");
  assert.equal(lockedAfter, true, "operator lock still held after SQLite commit until fsync completes");
  assert.equal(probeLock(), false, "operator lock released after runResolve returns");
});

test("R2-H2b: registry replaced after opening is refused before commit (code 1) or reported unrecorded after commit (code 3)", async t => {
  const s1 = fixture(t);
  const a1 = s1.alerts["Notes/Modified.md"];
  const id1 = s1.id("Notes/Modified.md");
  const reg1 = path.join(s1.folder, REGISTRY_NAME);
  const moved1 = path.join(s1.dir, "moved-before.jsonl");
  const beforeRes = await run(argsFor(s1, "ignore", id1, "replace before"), id1 + "\n", {
    hooks: {
      beforeCommit: () => {
        fs.renameSync(reg1, moved1);
        fs.writeFileSync(reg1, "");
      },
    },
  });
  assert.equal(beforeRes.code, EXIT.refused, beforeRes.err);
  assert.match(beforeRes.err, /moved, unlinked or replaced/);
  assert.equal(statusOf(s1.folder, a1), "open", "alert untouched when registry replaced before commit");
  assert.equal(fs.readFileSync(reg1).length, 0);

  const s2 = fixture(t);
  const a2 = s2.alerts["Notes/Modified.md"];
  const id2 = s2.id("Notes/Modified.md");
  const reg2 = path.join(s2.folder, REGISTRY_NAME);
  const moved2 = path.join(s2.dir, "moved-after.jsonl");
  const afterRes = await run(argsFor(s2, "ignore", id2, "replace after"), id2 + "\n", {
    hooks: {
      afterCommit: () => {
        fs.renameSync(reg2, moved2);
        fs.writeFileSync(reg2, "");
      },
    },
  });
  assert.equal(afterRes.code, EXIT.unrecorded, afterRes.err);
  assert.match(afterRes.err, /moved, unlinked or replaced/);
  assert.match(afterRes.err, /Keep this line by hand:/);
  assert.equal(statusOf(s2.folder, a2), "ignored");
  assert.equal(fs.readFileSync(reg2).length, 0);
});

test("R2-MEDIUM: inspection with an active hot rollback journal refuses without modifying DB or deleting -journal", async t => {
  const s = fixture(t);
  const alertId = s.id("Notes/Modified.md");
  // Force SQLite to spill dirty pages into a real hot rollback -journal, then snapshot DB + -journal.
  const writer = new DatabaseSync(s.file);
  const hotDir = path.join(s.dir, "hot-root", path.basename(s.folder));
  fs.mkdirSync(hotDir, { recursive: true });
  fs.copyFileSync(path.join(s.folder, AUTHORITY_NAME), path.join(hotDir, AUTHORITY_NAME));
  try {
    writer.exec("PRAGMA cache_size = 1; BEGIN IMMEDIATE;");
    for (let i = 0; i < 60; i++) {
      writer.prepare("INSERT INTO blobs (sha256, bytes) VALUES (?, ?)").run("h" + String(i).padStart(63, "0"), Buffer.alloc(2048, 0x41));
    }
    assert.ok(fs.existsSync(s.file + "-journal"), "hot rollback journal created");
    fs.copyFileSync(s.file, path.join(hotDir, DB_NAME));
    fs.copyFileSync(s.file + "-journal", path.join(hotDir, DB_NAME + "-journal"));
    writer.exec("ROLLBACK");
  } finally {
    writer.close();
  }
  const dbBefore = sha256(fs.readFileSync(path.join(hotDir, DB_NAME)));
  const jBefore = sha256(fs.readFileSync(path.join(hotDir, DB_NAME + "-journal")));
  const res = await run(["ignore", hotDir, alertId, "--reason", "hot check", "--vault", s.vault], alertId + "\n");
  assert.equal(res.code, EXIT.refused, res.err);
  assert.match(res.err, /recovery|readonly/i);
  assert.equal(sha256(fs.readFileSync(path.join(hotDir, DB_NAME))), dbBefore, "DB bytes untouched before confirmation");
  assert.equal(fs.existsSync(path.join(hotDir, DB_NAME + "-journal")), true, "-journal file preserved");
  assert.equal(sha256(fs.readFileSync(path.join(hotDir, DB_NAME + "-journal"))), jBefore);
});

test("R2-LOW: journalId containing ESC and U+202E is escaped on stdout", async t => {
  const s = fixture(t);
  const alertId = s.id("Notes/Modified.md");
  const evilId = "jid-" + ESC + "[31m" + RLO + "fake";
  const db = new DatabaseSync(s.file);
  const auth = new DatabaseSync(path.join(s.folder, AUTHORITY_NAME));
  try {
    db.prepare("UPDATE journal_identity SET id = ? WHERE slot = 1").run(evilId);
    auth.prepare("UPDATE journal_identities SET id = ?").run(evilId);
  } finally {
    db.close();
    auth.close();
  }
  rebaseline();
  const res = await run(argsFor(s, "ignore", alertId, "check escape"), "\n");
  assert.equal(res.code, EXIT.cancelled, res.err);
  assert.ok(!res.out.includes(ESC) && !res.out.includes(RLO), "no raw ESC or RLO in stdout");
  assert.match(res.out, /jid-\\u001b\[31m\\u202efake/);
});

// Recheck 2 regressions (Astra on 7e008f63): post-commit fragment, post-fsync truncation, WAL header check, late refusal.
test("R3-HIGH-a: fragment appended to registry after commit before appendLine exits code 3 without concatenating", async t => {
  const s = fixture(t);
  const alert = s.alerts["Notes/Modified.md"];
  const alertId = s.id("Notes/Modified.md");
  const reg = path.join(s.folder, REGISTRY_NAME);
  const res = await run(argsFor(s, "ignore", alertId, "post-commit fragment"), alertId + "\n", {
    hooks: {
      afterCommit: () => { fs.appendFileSync(reg, "{\"partial"); },
    },
  });
  assert.equal(res.code, EXIT.unrecorded, res.err);
  assert.match(res.err, /is damaged/);
  assert.match(res.err, /Keep this line by hand:/);
  assert.equal(statusOf(s.folder, alert), "ignored");
  assert.equal(fs.readFileSync(reg, "utf8"), "{\"partial", "receipt not concatenated onto fragment");
});

test("R3-HIGH-b: registry truncated to 0 bytes right after fsync exits code 3 with recoverable line", async t => {
  const s = fixture(t);
  const alert = s.alerts["Notes/Modified.md"];
  const alertId = s.id("Notes/Modified.md");
  const reg = path.join(s.folder, REGISTRY_NAME);
  const res = await run(argsFor(s, "ignore", alertId, "post-fsync truncate"), alertId + "\n", {
    hooks: {
      afterFsync: () => { fs.truncateSync(reg, 0); },
    },
  });
  assert.equal(res.code, EXIT.unrecorded, res.err);
  assert.match(res.err, /size after fsync is 0 bytes/);
  assert.match(res.err, /Keep this line by hand:/);
  assert.equal(statusOf(s.folder, alert), "ignored");
  assert.equal(fs.readFileSync(reg).length, 0);
});

test("R3-MEDIUM-wal: WAL main or authority database is refused before opening with zero -shm/-wal files created", async t => {
  for (const targetName of [DB_NAME, AUTHORITY_NAME]) {
    const s = fixture(t);
    const alertId = s.id("Notes/Modified.md");
    const targetPath = path.join(s.folder, targetName);
    const db = new DatabaseSync(targetPath);
    try { db.exec("PRAGMA journal_mode = WAL;"); } finally { db.close(); }
    // Ensure no -shm/-wal left from setup before calling resolve.
    for (const suffix of ["-shm", "-wal"]) {
      const side = targetPath + suffix;
      if (fs.existsSync(side)) fs.unlinkSync(side);
    }
    const beforeFiles = fs.readdirSync(s.folder).sort();
    const res = await run(argsFor(s, "ignore", alertId, "wal check"), alertId + "\n");
    assert.equal(res.code, EXIT.refused, targetName + ": " + res.err);
    assert.match(res.err, /WAL|format version/i);
    assert.deepEqual(fs.readdirSync(s.folder).sort(), beforeFiles, targetName + ": no -shm/-wal created");
    assert.equal(fs.existsSync(targetPath + "-shm"), false);
    assert.equal(fs.existsSync(targetPath + "-wal"), false);
  }
});

test("R3-LOW-late-refusal: server closes alert while typing -> refused without creating empty operator-resolutions.jsonl", async t => {
  const s = fixture(t);
  const alert = s.alerts["Notes/Modified.md"];
  const alertId = s.id("Notes/Modified.md");
  const res = await run(argsFor(s, "ignore", alertId, "late refusal"), alertId + "\n", {
    during: () => {
      const j = s.open();
      try { j.resolveDisappearance(alert.seq, alert.triggerSeq, "restored"); } finally { s.close(); }
    },
  });
  assert.equal(res.code, EXIT.refused, res.err);
  assert.match(res.err, /closed meanwhile/);
  assert.equal(fs.existsSync(path.join(s.folder, REGISTRY_NAME)), false, "no empty registry file created on late refusal");
});

// A full journal refuses captures. The refusal stays open, and agent writes stay refused, after room is back.
const KIB = 1024, NO_ROOM = "Notes/No room.md";
const refuse = (j, name) => assert.throws(() => j.append({ path: name, event: "create", origin: "external", observedMs: Date.now(),
  bytes: Buffer.from("x".repeat(300 * KIB)) }), { code: "JOURNAL_CAPACITY" });
const refusedCapture = ({ j }) => refuse(j, NO_ROOM);
function refuseAgain(s, name) {
  try { refuse(s.open(), name); } finally { s.close(); }
}
function capacity(s) {
  try { return s.open().capacityStatus(); } finally { s.close(); }
}

test("ignore closes a refused capture, the only thing that kept the journal saturated once room is back", async t => {
  const s = fixture(t, refusedCapture, 256 * KIB);
  s.limit(8 * 1024 * KIB);
  const before = capacity(s);
  assert.deepEqual([before.saturated, before.causes.openRefusals, before.causes.refusedCapture], [true, 1, null], "only the open refusal is left");
  if (fs.existsSync(SERVICE)) {
    const { readSaveJournalAlerts } = await import(pathToFileURL(SERVICE).href);
    const [loss] = readSaveJournalAlerts({ directory: s.folder, readerModule: path.join(PLUGIN, "reader.cjs"), vaultPath: s.vault },
      { state: "open", limit: 50 }).losses;
    assert.equal(loss.suspendsAgentWrites, true);
    assert.match(loss.operatorCommand, /resolve\.cjs ignore .* loss:0:-1 --reason .* --vault "<vault-path>"$/);
    assert.match(loss.operatorAction, /ask them to run operatorCommand in their own terminal/);
    assert.ok(!JSON.stringify(loss).includes(JSON.stringify(s.vault).slice(1, -1)), "the vault path stays private");
  }
  const [notice] = lists(s.folder).open;
  const { line, result } = await closes(t, s, "ignore", NO_ROOM, "ignored", notice);
  assert.equal(line.reasonCode, "journal-capacity");
  assert.match(result.out, /this version was refused, not copied then/);
  assert.match(result.out, /Not checked +whether a version this notice stands for was copied since/);
  const after = capacity(s);
  assert.deepEqual([after.saturated, after.causes.openRefusals], [false, 0]);
});

test("closing a refused capture lifts no cause that lasts: a journal still full stays saturated", async t => {
  const s = fixture(t, refusedCapture, 256 * KIB);
  assert.equal((await run(argsFor(s, "ignore", "loss:0:-1"), "loss:0:-1\n")).code, EXIT.done);
  const status = capacity(s);
  assert.deepEqual([status.saturated, status.causes.openRefusals, status.causes.refusedCapture], [true, 0, "limit"]);
});

test("a refused capture is closed only by ignore, once, and only as it was shown", async t => {
  const s = fixture(t, refusedCapture, 256 * KIB);
  for (const action of ["restored", "confirm-deletion"]) {
    await unchanged(s, argsFor(s, action, "loss:0:-1"), "loss:0:-1\n", EXIT.refused, /use ignore/);
  }
  await unchanged(s, argsFor(s, "ignore", "loss:0:-1"), "loss:0:-2\n", EXIT.cancelled);
  // The same note refused once more while the person types: another refusal than the one shown.
  const again = () => refuseAgain(s, NO_ROOM);
  const raced = await run(argsFor(s, "ignore", "loss:0:-1"), "loss:0:-1\n", { during: again });
  assert.equal(raced.code, EXIT.refused);
  assert.match(raced.err, /not the alert that was shown/);
  assert.equal(lists(s.folder).open.length, 1);
  assert.equal((await run(argsFor(s, "ignore", "loss:0:-1"), "loss:0:-1\n")).code, EXIT.done);
  const twice = await run(argsFor(s, "ignore", "loss:0:-1"), "loss:0:-1\n");
  assert.equal(twice.code, EXIT.refused);
  assert.match(twice.err, /already closed/);
  assert.equal(registryLines(s.folder).length, 1);
});

test("ignore closes the alerts a full journal could only count, and no more than the count shown", async t => {
  const s = fixture(t, ({ j, put }) => {
    // Refusals a person handled stay as history in the reserve, until it can hold no more.
    for (let index = 0, counted = false; !counted; index++) {
      assert.ok(index < 400, "the reserve filled");
      try { put("Notes/" + String(index).padStart(4, "0") + "x".repeat(180) + ".md", "x".repeat(300 * KIB), { event: "create" }); }
      catch (error) { assert.equal(error.code, "JOURNAL_CAPACITY"); counted = error.persisted === false; }
      const own = j.openDisappearances().filter(alert => alert.unrecorded === undefined);
      try { j.resolveDisappearances(own.map(({ seq, triggerSeq }) => ({ seq, triggerSeq })), "ignored"); }
      catch (error) { if (error.code !== "JOURNAL_CAPACITY") throw error; }
    }
  }, 128 * KIB);
  const id = "loss:0:-999999999999";
  const before = capacity(s);
  assert.equal(before.causes.unrecordedAlerts, 1);
  const again = () => refuseAgain(s, "Notes/Later" + "x".repeat(180) + ".md");
  const raced = await run(argsFor(s, "ignore", id), id + "\n", { during: again });
  assert.equal(raced.code, EXIT.refused, raced.out);
  assert.match(raced.err, /not the alert that was shown/);
  assert.equal(capacity(s).causes.unrecordedAlerts, 2);
  // The last alert it counted is a damaged stored copy: that version was copied, so it is not called refused.
  const db = new DatabaseSync(s.file);
  try {
    db.prepare("UPDATE retention_clock SET unrecordedIntegrity = ? WHERE slot = 1").run(JSON.stringify({ n: 2, sha256: "a".repeat(64), path: "Notes/Damaged.md" }));
  } finally { db.close(); }
  const damaged = await run(argsFor(s, "ignore", id), "no\n");
  assert.equal(damaged.code, EXIT.cancelled, damaged.err);
  assert.match(damaged.out, /Kept bytes +none this command can point to \(a stored copy failed its SHA-256 check\)/);
  const closed = await run(argsFor(s, "ignore", id), id + "\n");
  assert.equal(closed.code, EXIT.done, closed.err);
  assert.equal(capacity(s).causes.unrecordedAlerts, 0);
});

// A store without recordDisplacement keeps the version only: the tests below then fail on the missing alert.
const displace = (j, displacement) => j.recordDisplacement
  ? j.recordDisplacement(displacement) : j.reconcile(displacement.path, displacement.bytes);

test("ignore closes the loss of a version an agent's replacement displaced; only a person closes it, and it never reopens", async t => {
  const external = Buffer.from("A person saved this.\r\nExactly \u00e9.");
  const displacement = { planId: "plan-1", path: "Notes/Displaced.md", bytes: external, published: Buffer.from("Published.\n") };
  const s = fixture(t, ({ j, put }) => {
    put("Notes/Displaced.md", "Before.\n", { event: "create" });
    displace(j, displacement);
    // The note's history goes on, and the server's recovery may record the same displacement again.
    j.reconcile("Notes/Displaced.md", Buffer.from("Published.\nThen edited.\n"));
    displace(j, displacement);
  });
  assert.equal(s.all.length, 1);
  const [alert] = s.all;
  assert.equal(alert.sha256, sha256(external));
  assert.equal(alert.headSha256, sha256(displacement.published));
  assert.equal(alert.recoveredAt, undefined);
  const reader = openAlertReader(s.folder);
  try { assert.deepEqual(Buffer.from(reader.restoreAlert(alert).bytes), external); } finally { reader.close(); }
  const alertId = s.id("Notes/Displaced.md");
  const cancelled = await run(argsFor(s, "ignore", alertId), "another\n");
  assert.equal(cancelled.code, EXIT.cancelled);
  assert.equal(statusOf(s.folder, alert), "open");
  const closed = await run(argsFor(s, "ignore", alertId), alertId + "\n");
  assert.equal(closed.code, 0, closed.err);
  assert.equal(statusOf(s.folder, alert), "ignored");
  const j = s.open();
  displace(j, displacement);
  assert.deepEqual(j.openDisappearances(), []);
  s.close();
});

test("a displaced version the journal has no room for keeps an alert that names its note, then its own loss once there is room", t => {
  const displacement = { planId: "plan-1", path: "Notes/Displaced.md", published: Buffer.from("Published.\n"),
    bytes: Buffer.from("A person saved this.\n" + "x".repeat(4 * 1024 * 1024)) };
  const s = fixture(t, ({ j, put }) => {
    put("Notes/Displaced.md", "Before.\n", { event: "create" });
    assert.throws(() => displace(j, displacement), { code: "JOURNAL_CAPACITY" });
  }, 2 * 1024 * 1024);
  const open = () => lists(s.folder).open.map(alert => [alert.path, alert.reasonCode, alert.displacedByPlanId]);
  const refused = ["Notes/Displaced.md", "journal-capacity", undefined];
  assert.deepEqual(open(), [refused]);
  s.limit(64 * 1024 * 1024);
  const j = s.open();
  displace(j, displacement);
  displace(j, displacement);
  s.close();
  assert.deepEqual(open().filter(alert => alert[1] !== "journal-capacity"), [["Notes/Displaced.md", "displaced-by-agent-write", "plan-1"]]);
});
