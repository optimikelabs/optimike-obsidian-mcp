// The operator command resolve.cjs: a loss alert closes only through the store's own functions, after the alertId is
// typed again, with one registry line beside the journal. Every refusal and every cancellation leaves the journal file
// byte for byte and writes no registry line; nothing is ever written in the vault.
require("./monotonic-oracle.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawnSync } = require("node:child_process");
const { Readable, Writable } = require("node:stream");
const { pathToFileURL } = require("node:url");
const { test } = require("node:test");
const { DB_NAME, openJournal } = require("../store.cjs");
const { openAlertReader } = require("../reader.cjs");
const { sha256 } = require("../paths.cjs");
const { runResolve, REGISTRY_NAME, EXIT } = require("../resolve.cjs");

const PLUGIN = path.join(__dirname, "..");
const RESOLVE = path.join(PLUGIN, "resolve.cjs");
const SERVICE = path.join(PLUGIN, "..", "..", "dist", "services", "saveJournalAlerts.js");

function fixture(t) {
  const parent = fs.realpathSync.native(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(parent, "save-journal-resolve-"));
  const vault = path.join(dir, "vault");
  const root = path.join(dir, "local");
  fs.mkdirSync(path.join(vault, "Notes"), { recursive: true });
  fs.writeFileSync(path.join(vault, "Notes", "Present.md"), "A note of the vault.\n");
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
  const save = (name, content) => put(name, content, { origin: "editor-save", event: "create" });
  save("Notes/Modified.md", "Base\nSaved line M\n"); put("Notes/Modified.md", "Base\n");
  save("Notes/Restored.md", "Base\nSaved line R\n"); put("Notes/Restored.md", "Base\n");
  save("Notes/Deleted.md", "Deleted by another device.\n"); put("Notes/Deleted.md", null, { event: "delete" });
  save("Notes/Ignored.md", "Moved elsewhere.\n"); put("Notes/Ignored.md", null, { event: "delete" });
  put("Archive/Ignored.md", "Moved elsewhere.\n", { event: "create" });
  save("Notes/Done.md", "Base\nSaved line D\n"); put("Notes/Done.md", "Base\n");
  const alerts = Object.fromEntries(j.checkDisappearances().map(alert => [alert.path, alert]));
  assert.equal(Object.keys(alerts).length, 5);
  j.resolveDisappearance(alerts["Notes/Done.md"].seq, alerts["Notes/Done.md"].triggerSeq, "ignored");
  const folder = j.directory;
  const id = name => "loss:" + alerts[name].seq + ":" + alerts[name].triggerSeq;
  const confirmable = Object.fromEntries(j.openDisappearances().map(alert => [alert.path, alert.confirmableDeletion]));
  assert.equal(confirmable["Notes/Deleted.md"], alerts["Notes/Deleted.md"].triggerSeq);
  assert.equal(confirmable["Notes/Modified.md"], undefined);
  close();
  return { dir, vault, root, folder, alerts, id, open, close };
}

async function run(argv, input) {
  let out = "", err = "";
  const sink = append => new Writable({ write(chunk, _encoding, done) { append(chunk.toString()); done(); } });
  const code = await runResolve(argv, { stdin: Readable.from(input == null ? [] : [input]), stdout: sink(text => out += text),
    stderr: sink(text => err += text), env: {} });
  return { code, out, err };
}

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
// Refused or cancelled: the journal keeps every byte, no registry line, the vault unchanged.
async function unchanged(s, argv, input, expected, pattern) {
  const before = { journal: journalBytes(s.folder), vault: vaultState(s.vault) };
  const result = await run(argv, input);
  assert.equal(result.code, expected, result.err);
  if (pattern) assert.match(result.err, pattern);
  assert.equal(journalBytes(s.folder), before.journal, "the journal file is byte for byte the same");
  assert.equal(fs.existsSync(path.join(s.folder, REGISTRY_NAME)), false, "no registry line, no registry file");
  assert.deepEqual(vaultState(s.vault), before.vault, "nothing is written in the vault");
  return result;
}

async function closes(t, s, action, name, resolution) {
  const alertId = s.id(name);
  const before = vaultState(s.vault);
  const result = await run([action, s.folder, alertId, "--reason", "  rangée depuis le téléphone  ", "--vault", s.vault], alertId + "\n");
  assert.equal(result.code, EXIT.done, result.err);
  assert.match(result.out, new RegExp("Alert +" + alertId + " \\(open\\)"));
  assert.ok(!result.out.includes("Saved line") && !result.out.includes("Deleted by another"), "no note content is printed");
  const { open, closed } = lists(s.folder);
  assert.equal(open.some(alert => alert.seq === s.alerts[name].seq && alert.triggerSeq === s.alerts[name].triggerSeq), false);
  const shown = closed.find(alert => alert.seq === s.alerts[name].seq && alert.triggerSeq === s.alerts[name].triggerSeq);
  assert.equal(shown.resolution, resolution);
  const [line, ...more] = registryLines(s.folder);
  assert.deepEqual(more, []);
  assert.deepEqual(Object.keys(line).sort(), ["action", "alertId", "at", "journal", "operator", "packageVersion", "path", "pluginVersion",
    "reason", "resolution", "resolveSha256", "seq", "sha256", "storeSha256", "triggerSeq",
    ...(action === "confirm-deletion" ? ["alsoClosed"] : [])].sort());
  assert.deepEqual([line.action, line.alertId, line.seq, line.triggerSeq, line.path, line.sha256, line.resolution, line.reason, line.at],
    [action, alertId, s.alerts[name].seq, s.alerts[name].triggerSeq, name, s.alerts[name].sha256, resolution, "rangée depuis le téléphone",
      shown.resolvedAt]);
  assert.match(line.at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  assert.equal(line.storeSha256, sha256(fs.readFileSync(path.join(PLUGIN, "store.cjs"))));
  assert.equal(line.resolveSha256, sha256(fs.readFileSync(RESOLVE)));
  assert.equal(line.operator, os.userInfo().username);
  assert.equal(line.packageVersion, require("../../../package.json").version);
  assert.equal(line.journal, DB_NAME);
  if (process.platform !== "win32") assert.equal(fs.statSync(path.join(s.folder, REGISTRY_NAME)).mode & 0o777, 0o600);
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
  assert.match(result.out, /Kind +loss \(unconfirmed deletion\)/);
  assert.match(result.out, /Same bytes at Archive\/Ignored\.md \(not proven to be this note\)/);
});

test("restored closes an open loss as restored, with one registry line", async t => {
  const s = fixture(t);
  await closes(t, s, "restored", "Notes/Restored.md", "restored");
});

test("confirm-deletion confirms the deletion through the store: the alert closes and the retention starts", async t => {
  const s = fixture(t);
  const { line } = await closes(t, s, "confirm-deletion", "Notes/Deleted.md", "deletion-confirmed");
  assert.deepEqual(line.alsoClosed, []);
  const journal = s.open();
  try {
    assert.equal(journal.unconfirmedDeletions().some(deletion => deletion.seq === s.alerts["Notes/Deleted.md"].triggerSeq), false);
    assert.equal(journal.unconfirmedDeletions().some(deletion => deletion.seq === s.alerts["Notes/Ignored.md"].triggerSeq), true,
      "only the named deletion is confirmed");
    assert.deepEqual(journal.restoreDisappearance(s.alerts["Notes/Deleted.md"].seq, s.alerts["Notes/Deleted.md"].triggerSeq),
      Buffer.from("Deleted by another device.\n"), "the kept bytes stay");
  } finally { s.close(); }
});

test("confirm-deletion on a loss that is not a deletion is refused, nothing changed", async t => {
  const s = fixture(t);
  await unchanged(s, ["confirm-deletion", s.folder, s.id("Notes/Modified.md"), "--reason", "r", "--vault", s.vault],
    s.id("Notes/Modified.md") + "\n", EXIT.refused, /not a deletion the journal can confirm/);
});

test("a wrong, empty or missing confirmation cancels, nothing changed", async t => {
  const s = fixture(t);
  const alertId = s.id("Notes/Modified.md");
  const argv = ["ignore", s.folder, alertId, "--reason", "r", "--vault", s.vault];
  for (const input of [alertId + " \n", alertId.toUpperCase() + "\n", s.id("Notes/Restored.md") + "\n", "\n", "yes\n", "", null]) {
    await unchanged(s, argv, input, EXIT.cancelled, /Cancelled/);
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
  const { err } = await unchanged(s, ["restored", s.folder, done, "--reason", "r", "--vault", s.vault], done + "\n", EXIT.refused,
    /already closed \(ignored, /);
  assert.ok(err.includes(done));
  // Closed by this command, then asked again: the first resolution and its line stay alone.
  const alertId = s.id("Notes/Ignored.md");
  assert.equal((await run(["ignore", s.folder, alertId, "--reason", "first", "--vault", s.vault], alertId + "\n")).code, EXIT.done);
  const journal = journalBytes(s.folder);
  const again = await run(["confirm-deletion", s.folder, alertId, "--reason", "second", "--vault", s.vault], alertId + "\n");
  assert.equal(again.code, EXIT.refused);
  assert.match(again.err, /already closed \(ignored, /);
  assert.equal(journalBytes(s.folder), journal);
  assert.deepEqual(registryLines(s.folder).map(line => line.reason), ["first"]);
});

test("unknown, malformed, publication and synthetic alertIds are refused, nothing changed", async t => {
  const s = fixture(t);
  const cases = [
    ["loss:999:1000", /No open loss alert/], ["loss:abc", /Malformed/], ["loss:1", /Malformed/], ["loss:-1:2", /Malformed/],
    ["loss:1:-2", /Malformed/], ["loss:1:2:3", /Malformed/], ["loss:99999999999999999:1", /Malformed/], ["", /Malformed/],
    ["publication:plan-1", /obsidian_note_create_status/], ["loss:0:-5", /journal notice/], ["loss:0:-1000000000001", /journal notice/],
  ];
  for (const [alertId, pattern] of cases) {
    await unchanged(s, ["ignore", s.folder, alertId, "--reason", "r", "--vault", s.vault], alertId + "\n", EXIT.refused, pattern);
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

test("the real command: piped confirmation closes the alert while the server keeps its journal open; a wrong one cancels", t => {
  const s = fixture(t);
  const server = s.open();
  const alertId = s.id("Notes/Modified.md");
  const env = { ...process.env, OBSIDIAN_VAULT_PATH: s.vault };
  const command = input => spawnSync(process.execPath, [RESOLVE, "ignore", s.folder, alertId, "--reason", "phone tidy-up"],
    { input, env, encoding: "utf8", timeout: 60_000 });
  const cancelled = command("not the id\n");
  assert.equal(cancelled.status, EXIT.cancelled, cancelled.stderr);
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
