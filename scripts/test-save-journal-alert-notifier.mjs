// notify-save-journal-alerts.mjs as a scheduled task runs it: a real process, on journals written by this
// repository's store.cjs in a temporary folder, with a local program standing for the one that sends the
// message (it only writes to a file). Nothing is sent anywhere. Run: node --test scripts/test-save-journal-alert-notifier.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const plugin = path.join(fileURLToPath(new URL("..", import.meta.url)), "plugins", "optimike-save-journal");
const { openJournal, DB_NAME, GENERATION, AUTHORITY_NAME, journalName } = require(path.join(plugin, "store.cjs"));
const { vaultIdFor, sha256 } = require(path.join(plugin, "paths.cjs"));
const command = fileURLToPath(new URL("./notify-save-journal-alerts.mjs", import.meta.url));
const HOUR = 3_600_000;
// Every synthetic note, folder and plan name holds this word, and so does the temporary folder.
const CANARY = "Zanzibar";

// Appends the message it got to a file, then ends as asked.
const SENDER = `import fs from "node:fs"; import net from "node:net";
const [log, mode, port] = process.argv.slice(2);
const text = fs.readFileSync(0, "utf8");
if (mode === "wait") { const socket = net.connect(Number(port), "127.0.0.1"); await new Promise(done => socket.once("data", done)); socket.destroy(); }
if (mode === "hang") { setInterval(() => {}, 1000); await new Promise(() => {}); }
if (mode === "fail") { console.log("Cannot deliver " + log); console.error("Cannot deliver " + log); process.exit(75); }
fs.appendFileSync(log, JSON.stringify(text) + "\\n");`;

function setup(t) {
  const base = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), `notifier-${CANARY}-`));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const vault = path.join(base, "vault"), root = path.join(base, "storage"), log = path.join(base, "sent.log");
  const sender = path.join(base, "sender.mjs"), state = path.join(base, "operator", "state.json");
  fs.mkdirSync(path.join(vault, ".obsidian"), { recursive: true });
  fs.writeFileSync(sender, SENDER);
  const directory = path.join(root, vaultIdFor(vault));
  const start = (options, { mode = "ok", port = "", program = [process.execPath, sender, log, mode, String(port)], preload = [] } = {}) => {
    const child = spawn(process.execPath, [...preload, command, ...options, ...(program.length ? ["--", ...program] : [])], { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", chunk => { output += chunk; });
    child.stderr.on("data", chunk => { output += chunk; });
    return once(child, "close").then(([code]) => ({ code, output }));
  };
  const here = ["--journal", directory, "--state", state];
  return {
    base, vault, root, state, directory, start, here,
    run: (options = [], sending) => start([...here, ...options], sending),
    sent: () => fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [],
    readState: () => JSON.parse(fs.readFileSync(state, "utf8")),
    /** Moves what was announced into the past, as the hours would. */
    age(hours) {
      const kept = JSON.parse(fs.readFileSync(state, "utf8"));
      const earlier = at => at && new Date(Date.parse(at) - hours * HOUR).toISOString();
      kept.announcedAt = earlier(kept.announcedAt);
      if (kept.problem) kept.problem.announcedAt = earlier(kept.problem.announcedAt);
      fs.writeFileSync(state, JSON.stringify(kept));
    },
    /** The journal as the extension keeps it, with a clock that starts 40 minutes ago (past every wait). */
    journal(write, options = {}) {
      let clock = Date.now() - 40 * 60_000;
      const journal = openJournal({ root, vault, syncRoots: [], now: () => clock, monotonicNow: () => clock, ...options });
      try {
        const put = (name, content, more = {}) => journal.append({ path: `${CANARY}/${name}.md`, event: "modify", origin: "external",
          observedMs: ++clock, bytes: Buffer.from(content), ...more });
        const lose = name => {
          put(name, "Base\nSaved line\n", { origin: "editor-save" });
          put(name, "Base\n");
          journal.checkDisappearances();
        };
        const prepare = (planId, name) => {
          const bytes = Buffer.from(`Agent bytes of ${name}.\n`);
          journal.preparePublication({ planId, vaultId: vaultIdFor(vault), path: `${CANARY}/${name}.md`, bytes, sha256: sha256(bytes),
            baseSha256: null, observedMs: clock });
        };
        write({ journal, put, lose, prepare });
        clock = Date.now();
      } finally { journal.close(); }
    },
    sql(statement, ...values) {
      const db = new DatabaseSync(path.join(directory, DB_NAME));
      try { return db.prepare(statement).run(...values); } finally { db.close(); }
    },
    /** Several statements, on the journal or on the authority file beside it. */
    exec(statements, file = DB_NAME) {
      const db = new DatabaseSync(path.join(directory, file));
      try { db.exec(statements); } finally { db.close(); }
    },
  };
}
const oneLoss = s => s.journal(({ lose }) => lose("Lost"));
const handleAll = s => s.journal(({ journal }) => journal.resolveDisappearances(journal.openDisappearances(), "ignored"));

/** Every file under a folder with its bytes and modification time. */
function fingerprint(folder) {
  return fs.readdirSync(folder, { recursive: true }).sort().map(name => {
    const at = path.join(folder, name), stat = fs.statSync(at);
    return [name, stat.mtimeMs, stat.isFile() ? createHash("sha256").update(fs.readFileSync(at)).digest("hex") : "folder"];
  });
}
function assertNeutral(s, text) {
  for (const secret of [CANARY, s.vault, s.directory, path.basename(s.directory), os.hostname(), DB_NAME, "Agent bytes", "Saved line"]) {
    assert.ok(!text.toLowerCase().includes(secret.toLowerCase()), `"${secret}" appears in: ${text}`);
  }
  assert.doesNotMatch(text, /[\da-f]{32}/i, "no hash");
}

// Each case has its own folder and its own processes.
describe("notify-save-journal-alerts", { concurrency: 3 }, () => {
  test("every open alert is announced once, in neutral words, without writing in the journal or the vault", async t => {
    const s = setup(t);
    fs.mkdirSync(s.directory, { recursive: true });
    fs.writeFileSync(path.join(s.directory, "journal.sqlite"), "an earlier journal");
    s.journal(({ put, lose, prepare }) => {
      lose("Lost");
      prepare(`${CANARY}-never-seen`, "NeverSeen");
      prepare(`${CANARY}-diverged`, "Diverged");
      put("Diverged", "Another version.\n", { event: "create" });
      assert.throws(() => put("TooBig", "x".repeat(1024 * 1024)), { code: "JOURNAL_CAPACITY" });
    }, { settings: { retentionDays: 30, maxBytes: 512 * 1024 } });
    // What the store records when a watched note cannot be read, and when its storage fails for an unexplained reason.
    s.sql("INSERT INTO retention_unreadable VALUES (?)", `${CANARY}/Unread.md`);
    s.sql("INSERT INTO refusal_causes (kind, path, sha256, size, planId, refusedMs) VALUES ('capture', ?, NULL, 0, NULL, ?)", `${CANARY}/Refused.md`, Date.now());
    const before = [fingerprint(s.root), fingerprint(s.vault)];

    const first = await s.run();
    assert.equal(first.code, 0, first.output);
    assert.equal(s.sent().length, 1);
    // A loss, two publications, a version not copied, an earlier journal, an unread note and a cause of refusal.
    assert.match(s.sent()[0], /^Save journal: 7 alerts to check\n\n/);
    assert.match(s.sent()[0], /obsidian_save_journal_alerts/);
    const second = await s.run();
    assert.equal(second.code, 0, second.output);
    assert.equal(s.sent().length, 1, "announced once");
    for (const text of [s.sent()[0], first.output, second.output, fs.readFileSync(s.state, "utf8").replace(/[\da-f]{64}/g, "")]) assertNeutral(s, text);
    assert.deepEqual([fingerprint(s.root), fingerprint(s.vault)], before);
  });

  test("a reminder while an alert stays open, a new alert at once, and nothing once all is handled", async t => {
    const s = setup(t);
    oneLoss(s);
    await s.run();
    s.age(23);
    await s.run();
    assert.equal(s.sent().length, 1, "not yet");
    await s.run(["--remind-hours", "12"]);
    assert.equal(s.sent().length, 2, "a shorter reminder");
    s.age(24);
    await s.run();
    assert.equal(s.sent().length, 3, "the default reminder");
    s.journal(({ lose }) => lose("LostToo"));
    await s.run();
    assert.match(s.sent()[3], /^Save journal: 2 alerts to check/);
    handleAll(s);
    s.age(48);
    const handled = await s.run();
    assert.equal(handled.code, 0);
    assert.equal(s.sent().length, 4, "nothing is open any more");
    s.journal(({ lose }) => lose("LostAgain"));
    await s.run();
    assert.match(s.sent()[4], /^Save journal: 1 alert to check/);
  });

  test("a message that was refused, cut short or never started is sent again at the next run", async t => {
    const s = setup(t);
    oneLoss(s);
    const failures = [
      [[], { mode: "fail" }, { step: "exit", code: 75 }],
      [["--timeout-seconds", "1"], { mode: "hang" }, { step: "timeout" }],
      [[], { program: [path.join(s.base, "no-such-program")] }, { step: "start", code: "ENOENT" }],
    ];
    for (const [options, sending, program] of failures) {
      const failed = await s.run(options, sending);
      assert.equal(failed.code, 4, failed.output);
      assertNeutral(s, failed.output);
      assert.ok(failed.output.includes(`"program":${JSON.stringify(program)}`), failed.output);
      assert.ok(!fs.existsSync(s.state), "nothing is recorded as announced");
    }
    assert.equal((await s.run()).code, 0);
    assert.equal(s.sent().length, 1);
  });

  const damages = {
    "journal-absent": s => fs.renameSync(s.directory, s.directory + "-away"),
    "journal-unreadable": s => fs.writeFileSync(path.join(s.directory, DB_NAME), `${CANARY} is not a database. `.repeat(500)),
    "journal-schema-unknown": s => s.sql("PRAGMA user_version = 99"),
  };
  const refusedByStore = (s, code) => assert.throws(() => s.journal(() => {}), { code });
  for (const [name, problem, damage] of [
    ["no journal", "journal-absent", damages["journal-absent"]],
    ["not a database", "journal-unreadable", damages["journal-unreadable"]],
    ["a damaged alert", "journal-unreadable", s => s.sql("UPDATE disappearances SET report = ?", `{"path": "${CANARY}`)],
    ["another schema", "journal-schema-unknown", damages["journal-schema-unknown"]],
    ["an empty file", "journal-schema-unknown", s => fs.writeFileSync(path.join(s.directory, DB_NAME), "")],
    ["another journal put in its place", "journal-replaced", (s, t) => {
      const other = setup(t);
      other.journal(() => {});
      fs.copyFileSync(path.join(other.directory, DB_NAME), path.join(s.directory, DB_NAME));
      refusedByStore(s, "GENERATION_JOURNAL_REPLACED");
    }],
    ["its generation authority is missing", "journal-replaced", s => fs.rmSync(path.join(s.directory, AUTHORITY_NAME))],
    ["a later generation registered without its file", "journal-other-generation", s => {
      s.exec(`INSERT INTO generations (generation, journal, installedMs) VALUES (${GENERATION + 1}, '${journalName(GENERATION + 1)}', 1)`, AUTHORITY_NAME);
      refusedByStore(s, "GENERATION_TRANSITION_UNQUALIFIED");
    }],
    ["WAL mode", "journal-wal", s => s.exec("PRAGMA journal_mode = WAL")],
    ["a later generation beside it", "journal-other-generation", s => fs.writeFileSync(path.join(s.directory, journalName(GENERATION + 1)), "")],
  ]) {
    test(`a journal that cannot be checked is never an all-clear: ${name}`, async t => {
      const s = setup(t);
      oneLoss(s);
      damage(s, t);
      const failed = await s.run([], { mode: "fail" });
      assert.equal(failed.code, 5, failed.output);
      const told = await s.run();
      assert.equal(told.code, 3, told.output);
      assert.ok(told.output.includes(`"problem":"${problem}"`), told.output);
      assert.equal(s.sent().length, 1);
      assert.match(s.sent()[0], /^Save journal: check impossible\n/);
      const again = await s.run();
      assert.equal(again.code, 3, "still not an all-clear");
      assert.equal(s.sent().length, 1, "told once");
      s.age(24);
      await s.run();
      assert.equal(s.sent().length, 2, "then reminded");
      for (const text of [s.sent()[0], failed.output, told.output]) assertNeutral(s, text);
    });
  }

  for (const [name, problem, sql, file] of [
    ["a later generation is registered", "journal-other-generation",
      `INSERT INTO generations (generation, journal, installedMs) VALUES (${GENERATION + 1}, '${journalName(GENERATION + 1)}', 1)`, AUTHORITY_NAME],
    ["it is converted to WAL", "journal-wal", "PRAGMA journal_mode = WAL", DB_NAME],
  ]) {
    test(`a journal that changes while its alerts are read is never an all-clear: ${name}`, async t => {
      const s = setup(t);
      s.journal(() => {});
      // Another program changes the journal right after the alerts are read, before anything else is.
      const preload = path.join(s.base, "change.cjs");
      fs.writeFileSync(preload, `const { DatabaseSync } = require("node:sqlite");
const reader = require(${JSON.stringify(path.join(plugin, "reader.cjs"))}), openAlertReader = reader.openAlertReader;
reader.openAlertReader = directory => {
  const alerts = openAlertReader(directory), read = alerts.read;
  alerts.read = task => {
    const found = read.call(alerts, task);
    const db = new DatabaseSync(${JSON.stringify(path.join(s.directory, file))});
    try { db.exec(${JSON.stringify(sql)}); } finally { db.close(); }
    return found;
  };
  return alerts;
};`);
      const names = fs.readdirSync(s.directory);
      const told = await s.start([...s.here, "--dry-run"], { program: [], preload: ["--require", preload] });
      assert.equal(told.code, 3, told.output);
      assert.ok(told.output.includes(`"problem":"${problem}"`), told.output);
      assert.deepEqual(fs.readdirSync(s.directory), names, "reading adds no file");
    });
  }

  test("once the journal is back, alerts already announced stay announced and new ones are told", async t => {
    const s = setup(t);
    oneLoss(s);
    await s.run();
    damages["journal-absent"](s);
    assert.equal((await s.run()).code, 3);
    fs.renameSync(s.directory + "-away", s.directory);
    assert.equal((await s.run()).code, 0);
    assert.equal(s.sent().length, 2);
    s.journal(({ lose }) => lose("LostToo"));
    await s.run();
    assert.match(s.sent()[2], /2 alerts/);
  });

  test("a state file left by another journal silences neither its alerts nor its problems", async t => {
    const [a, b, c, d] = [setup(t), setup(t), setup(t), setup(t)];
    for (const s of [a, b]) {
      oneLoss(s);
      // As a build older than the generations left it: no identity in the journal, no authority beside it.
      s.exec("DROP TABLE journal_identity; PRAGMA user_version = 4");
      fs.rmSync(path.join(s.directory, AUTHORITY_NAME));
    }
    for (const [first, second, code] of [[a, b, 0], [c, d, 3]]) { // c and d have no journal at all
      assert.equal((await first.run()).code, code);
      assert.equal((await first.run()).code, code);
      assert.equal(first.sent().length, 1);
      fs.mkdirSync(path.dirname(second.state));
      fs.copyFileSync(first.state, second.state);
      assert.equal((await second.run()).code, code);
      assert.equal(second.sent().length, 1);
    }
  });

  test("a damaged or unusable state file is told as a check that was impossible", async t => {
    const s = setup(t);
    oneLoss(s);
    await s.run();
    fs.writeFileSync(s.state, '{"version":1,"announced":[');
    assert.equal((await s.run([], { mode: "fail" })).code, 5);
    assert.equal(fs.readFileSync(s.state, "utf8"), '{"version":1,"announced":[', "kept until the owner is told");
    assert.equal((await s.run()).code, 3);
    assert.match(s.sent()[1], /check impossible/);
    assert.equal(fs.readFileSync(s.state + ".corrupt", "utf8"), '{"version":1,"announced":[');
    assert.equal((await s.run()).code, 0);
    assert.match(s.sent()[2], /1 alert to check/, "what was announced is unknown, so it is told again");
    // Its folder cannot be created: nothing can be recorded, so every run speaks.
    const nowhere = ["--journal", s.directory, "--state", path.join(s.base, "sender.mjs", "state.json")];
    for (const count of [4, 5]) {
      assert.equal((await s.start(nowhere)).code, 3);
      assert.equal(s.sent().length, count);
    }
  });

  test("two runs at the same time send one message", async t => {
    const s = setup(t);
    oneLoss(s);
    const server = net.createServer().listen(0, "127.0.0.1");
    await once(server, "listening");
    const first = s.run([], { mode: "wait", port: server.address().port });
    const [socket] = await once(server, "connection"); // the first run is now sending
    try {
      const second = await s.run();
      assert.equal(second.code, 6, second.output);
      assert.equal(s.sent().length, 0);
    } finally {
      socket.end("go");
      server.close();
      await first;
    }
    assert.equal((await first).code, 0);
    assert.equal(s.sent().length, 1);
    assert.equal((await s.run()).code, 0, "the lock ended with its process");
    assert.equal(s.sent().length, 1);
  });

  test("--dry-run shows the message, starts nothing and writes nothing", async t => {
    const s = setup(t);
    oneLoss(s);
    const before = fingerprint(s.base);
    const shown = await s.run(["--dry-run", "--lang", "fr", "--mail-to", "owner@example.invalid"]);
    assert.equal(shown.code, 0, shown.output);
    assert.match(shown.output, /Le journal de sauvegarde a 1 alerte ouverte à vérifier\./);
    assert.deepEqual(fingerprint(s.base), before);
    // SQLite creates files beside a database in WAL mode as soon as it is read.
    for (const [file, statements] of [[AUTHORITY_NAME, "PRAGMA journal_mode = WAL"], [DB_NAME, "PRAGMA journal_mode = WAL"], [DB_NAME, "PRAGMA user_version = 99"]]) {
      s.exec(statements, file);
      const wal = fingerprint(s.base);
      assert.equal((await s.run(["--dry-run"])).code, 3);
      assert.deepEqual(fingerprint(s.base), wal);
    }
    s.exec("PRAGMA journal_mode = DELETE");
    s.exec("PRAGMA journal_mode = DELETE", AUTHORITY_NAME);
    const impossible = await s.run(["--dry-run"], { program: [] });
    assert.equal(impossible.code, 3);
    assert.match(impossible.output, /check impossible/);
  });

  test("--test-message is marked as a test, is a mail with --mail-to, and changes no state", async t => {
    const s = setup(t);
    const mail = ["--mail-to", "owner@example.invalid", "--lang", "fr"];
    assert.equal((await s.start(["--test-message", ...mail])).code, 0);
    const [headers, ...body] = s.sent()[0].split("\n\n");
    assert.match(headers, /^To: owner@example\.invalid\nSubject: =\?UTF-8\?B\?([^?]+)\?=\nMIME-Version: 1\.0\n/);
    assert.match(Buffer.from(/\?B\?([^?]+)/.exec(headers)[1], "base64").toString(), /^TEST - /);
    assert.match(body.join("\n\n"), /message d’essai/);
    assert.ok(!fs.existsSync(path.dirname(s.state)));
    assert.equal((await s.start(["--test-message"], { mode: "fail" })).code, 4);
    assert.equal((await s.start(["--test-message", "--mail-to", "a@example.invalid\nBcc: b@example.invalid"])).code, 2);
  });

  test("a mistyped command line is refused without repeating it", async t => {
    const s = setup(t);
    for (const extra of [path.join(s.vault, "Note.md"), `--${CANARY}=1`]) {
      const refused = await s.start([...s.here, extra]);
      assert.equal(refused.code, 2);
      assertNeutral(s, refused.output);
    }
  });

  test("the state file is refused in the vault and in the journal's storage", async t => {
    const s = setup(t);
    oneLoss(s);
    const plain = path.join(s.vault, "Folder");
    for (const state of [path.join(plain, "state.json"), path.join(s.directory, "state.json"), path.join(s.root, "state.json")]) {
      assert.equal((await s.start(["--journal", s.directory, "--state", state])).code, 2, state);
      assert.ok(!fs.existsSync(state));
    }
    // Without its .obsidian folder, the vault is still the one the journal's folder is named after.
    fs.rmSync(path.join(s.vault, ".obsidian"), { recursive: true });
    assert.equal((await s.start(["--journal", s.directory, "--state", path.join(plain, "state.json")])).code, 2);
    assert.equal(s.sent().length, 0);
  });
});

/** The receipt that obsidian-sync-heartbeat.mjs keeps. No journal is needed to watch it. */
function syncSetup(t) {
  const s = setup(t);
  const receipt = path.join(s.base, "sync", "receipt.json");
  fs.mkdirSync(path.dirname(receipt));
  const ago = minutes => new Date(Date.now() - minutes * 60_000).toISOString();
  const success = minutes => ({ startedAt: ago(minutes + 1), completedAt: ago(minutes) });
  const args = ["--sync-receipt", receipt, "--state", s.state];
  return {
    ...s, receipt, ago, success, args,
    write(state, minutes = 0, more = {}) {
      const pull = success(minutes); // a success is dated like its receipt
      fs.writeFileSync(receipt, JSON.stringify({ version: 3, vaultBinding: "a".repeat(64), clientBinding: "b".repeat(64), vaultRoot: null,
        heartbeatAt: pull.completedAt, state, lastSuccessfulPull: state === "ok" ? pull : null, ...more }));
    },
    watch: (options = [], sending) => s.start([...args, ...options], sending),
    /** Moves every date of the state into the past, as if nothing had run for these minutes. */
    pass(minutes) {
      const earlier = at => new Date(Date.parse(at) - minutes * 60_000).toISOString();
      fs.writeFileSync(s.state, fs.readFileSync(s.state, "utf8").replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, earlier));
    },
  };
}

describe("notify-save-journal-alerts --sync-receipt", { concurrency: 3 }, () => {
  const refuse = s => s.write("error", 0, { refusal: `${CANARY}_added_later` });

  test("a safety refusal, even with an unknown code, is told at once, once, then reminded", async t => {
    const s = syncSetup(t);
    refuse(s);
    const first = await s.watch();
    assert.equal(first.code, 0, first.output);
    assert.equal(s.sent().length, 1);
    assert.match(s.sent()[0], /^Sync: refused for safety\n\n/);
    const second = await s.watch();
    assert.equal(second.code, 0, second.output);
    assert.equal(s.sent().length, 1, "told once");
    s.pass(24 * 60);
    refuse(s);
    await s.watch();
    assert.equal(s.sent().length, 2, "then reminded");
    for (const text of [s.sent()[0], first.output, second.output, fs.readFileSync(s.state, "utf8").replace(/[\da-f]{64}/g, "")]) {
      assertNeutral(s, text);
      assert.ok(!text.includes("added_later"), "the code is free text for this command");
    }
  });

  test("an error without refusal is told only once it lasts, whatever the receipt shows in between", async t => {
    const s = syncSetup(t);
    s.write("error");
    await s.watch();
    s.pass(10);
    s.write("running");
    await s.watch();
    s.pass(10);
    s.write("error");
    await s.watch();
    assert.equal(s.sent().length, 0, "20 minutes");
    s.pass(11);
    s.write("running");
    await s.watch(["--sync-error-minutes", "60"]);
    assert.equal(s.sent().length, 0, "a longer delay");
    const told = await s.watch();
    assert.equal(told.code, 0, told.output);
    assert.match(s.sent()[0], /^Sync: failing for more than 30 minutes\n/);
    refuse(s);
    await s.watch();
    assert.match(s.sent()[1], /refused for safety/, "a refusal is news even then");
  });

  test("two isolated errors with a successful pass between them are not one long error", async t => {
    const s = syncSetup(t);
    s.write("error");
    await s.watch();
    for (const minutes of [14, 14, 14]) {
      s.pass(minutes);
      s.write("error", 0, { lastSuccessfulPull: { startedAt: s.ago(6), completedAt: s.ago(5) } });
      await s.watch();
    }
    assert.equal(s.sent().length, 0);
  });

  for (const [name, code, prepare] of [
    ["an old success", 0, s => s.write("ok", 16)],
    ["a pass that never ends", 0, s => s.write("running", 16)],
    ["an old error", 0, s => s.write("error", 16)],
    ["no receipt", 3, () => {}],
    ["a receipt cut short", 3, s => fs.writeFileSync(s.receipt, `{"version":3,"heartbeatAt":"${CANARY}`)],
    ["a state nobody knows", 3, s => s.write(CANARY)],
    ["a receipt from the future", 3, s => s.write("ok", -60)],
  ]) {
    test(`a launcher that may have stopped is told: ${name}`, async t => {
      const s = syncSetup(t);
      prepare(s);
      const told = await s.watch();
      assert.equal(told.code, code, told.output);
      assert.equal(s.sent().length, 1, told.output);
      assert.match(s.sent()[0], /^Sync: no recent sign\n/);
      for (const text of [s.sent()[0], told.output]) assertNeutral(s, text);
      assert.equal((await s.watch()).code, code);
      assert.equal(s.sent().length, 1, "told once");
    });
  }

  test("a recent success, or an old one within the chosen delay, says nothing", async t => {
    const s = syncSetup(t);
    s.write("ok", 14);
    assert.equal((await s.watch()).code, 0);
    s.write("ok", 50);
    assert.equal((await s.watch(["--sync-stale-minutes", "60"])).code, 0);
    assert.equal(s.sent().length, 0);
  });

  test("the return to normal is told once, and only after an announced block", async t => {
    const s = syncSetup(t);
    s.write("error");
    await s.watch();
    s.write("ok");
    await s.watch();
    assert.equal(s.sent().length, 0, "nothing had been announced");
    refuse(s);
    await s.watch();
    s.write("running");
    await s.watch();
    assert.equal(s.sent().length, 1, "a pass that started has not succeeded");
    s.write("ok");
    assert.equal((await s.watch([], { mode: "fail" })).code, 4);
    await s.watch();
    assert.equal(s.sent().length, 2, "sent again after a failed delivery");
    assert.match(s.sent()[1], /^Sync: working again\n/);
    await s.watch();
    assert.equal(s.sent().length, 2);
    refuse(s);
    await s.watch();
    assert.match(s.sent()[2], /refused for safety/, "a new block is told at once");
  });

  for (const [name, state, minutes, success, more] of [
    ["none", "ok", 0, () => null],
    ["one before the block", "ok", 0, s => s.success(10)],
    ["one in the future", "ok", 0, s => s.success(-10)],
    ["one in the future, while a pass runs", "running", 0, s => s.success(-10)],
    ["one in the future, like its receipt", "ok", -10, s => s.success(-10)],
    ["one that ended after its receipt was written", "running", 3, s => s.success(1)],
    ["one that ended before it started", "ok", 0, s => ({ startedAt: s.ago(1), completedAt: s.ago(2) })],
    ["one of a client that is not named", "ok", 0, s => s.success(1), { clientBinding: null }],
  ]) {
    test(`only a success after the announced block proves the return to normal: ${name}`, async t => {
      const s = syncSetup(t);
      refuse(s);
      await s.watch();
      s.pass(5);
      s.write(state, minutes, { lastSuccessfulPull: success(s), ...more });
      assert.equal((await s.watch()).code, 0);
      assert.equal(s.sent().length, 1);
      s.write("ok");
      await s.watch();
      assert.match(s.sent()[1], /^Sync: working again\n/);
    });
  }

  test("a success dated in the future hides no lasting error, and proves nothing once that date is past", async t => {
    const s = syncSetup(t);
    const future = Date.now() + 60 * 60_000;
    let before = 0;
    for (const minutes of [0, 10, 20, 30, 40, 50, 70]) {
      if (minutes) s.pass(minutes - before);
      before = minutes;
      const at = new Date(future - minutes * 60_000).toISOString();
      s.write(minutes === 70 ? "running" : "error", 0, { lastSuccessfulPull: { startedAt: at, completedAt: at } });
      await s.watch(["--sync-error-minutes", "35"]);
      assert.equal(s.sent().length, minutes > 30 ? 1 : 0, `${minutes} minutes`);
    }
    assert.match(s.sent()[0], /^Sync: failing/);
  });

  test("a clock set back neither hides a refusal nor holds back the return to normal", async t => {
    const s = syncSetup(t);
    refuse(s);
    await s.watch();
    s.pass(-600);
    refuse(s);
    await s.watch();
    assert.equal(s.sent().length, 2);
    s.pass(-600);
    s.write("ok");
    await s.watch();
    s.write("ok");
    await s.watch();
    assert.match(s.sent()[2] ?? "", /^Sync: working again\n/);
  });

  for (const [name, other] of [
    ["another folder", { vaultBinding: "d".repeat(64) }],
    ["another remote vault in the same folder", { clientBinding: "d".repeat(64) }],
  ]) test(`${name} proves nothing about the first vault, and its own refusal is told at once`, async t => {
    const s = syncSetup(t);
    refuse(s);
    await s.watch();
    fs.rmSync(s.receipt);
    await s.watch();
    assert.equal(s.sent().length, 2, "refused, then no recent sign");
    s.write("ok", 0, other);
    await s.watch();
    assert.equal(s.sent().length, 2, "no return to normal");
    s.write("error", 0, { ...other, refusal: "any" });
    await s.watch();
    assert.match(s.sent()[2] ?? "", /refused for safety/);
    assert.ok(!fs.readFileSync(s.state, "utf8").includes("d".repeat(64)), "only a digest is kept");
  });

  test("an error that names no client is not another vault", async t => {
    const s = syncSetup(t);
    refuse(s);
    await s.watch();
    s.write("error", 0, { clientBinding: null });
    await s.watch();
    s.write("ok");
    await s.watch();
    assert.match(s.sent()[1] ?? "", /^Sync: working again\n/);
  });

  test("a message that never leaves is tried at every run, however long that lasts", async t => {
    const s = syncSetup(t);
    s.write("ok");
    await s.watch();
    for (let minutes = 16; minutes <= 46; minutes += 10) {
      s.pass(minutes === 16 ? 14 : 10);
      s.write("ok", minutes);
      const failed = await s.watch([], { mode: "fail" });
      assert.equal(failed.code, 4, `${minutes} minutes: ${failed.output}`);
    }
    await s.watch();
    assert.equal(s.sent().length, 1);
  });

  test("after the computer slept, the launcher first gets its delay again, once", async t => {
    const s = syncSetup(t);
    s.write("running");
    await s.watch();
    s.pass(600);
    fs.rmSync(s.receipt);
    const waiting = await s.watch();
    assert.equal(waiting.code, 0, "3 would mean that the owner was told");
    assert.match(waiting.output, /"sync":"waiting"/);
    assert.equal(s.sent().length, 0, "it wakes up at the same time as this check");
    s.pass(16); // also what a schedule slower than the delay looks like
    assert.equal((await s.watch()).code, 3);
    assert.match(s.sent()[0], /no recent sign/);
  });

  test("the journal and the receipt are watched together or apart, from one state file", async t => {
    const s = syncSetup(t);
    oneLoss(s);
    refuse(s);
    await s.run();
    assert.deepEqual(Object.keys(s.readState()), ["version", "journal", "announced", "announcedAt", "problem"], "the format without the option");
    const both = await s.run(["--sync-receipt", s.receipt]);
    assert.equal(both.code, 0, both.output);
    assert.equal(s.sent().length, 2, "the state of before is still read");
    assert.match(s.sent()[1], /refused for safety/);
    s.journal(({ lose }) => lose("LostToo"));
    await s.run();
    assert.match(s.sent()[2], /2 alerts/);
    await s.watch();
    await s.run(["--sync-receipt", s.receipt]);
    assert.equal(s.sent().length, 3, "neither forgets what the other announced");
    fs.renameSync(s.directory, s.directory + "-away");
    s.write("ok");
    assert.equal((await s.run(["--sync-receipt", s.receipt])).code, 3);
    assert.match(s.sent()[3], /^Save journal: check impossible/);
    assert.match(s.sent()[4], /^Sync: working again/, "a journal problem does not hide the receipt");
  });

  test("a damaged or unusable state file is told, and hides no block", async t => {
    const s = syncSetup(t);
    fs.mkdirSync(path.dirname(s.state));
    s.write("ok");
    for (const damaged of ["{", JSON.stringify({ version: 1, journal: "a".repeat(64), announced: [], announcedAt: null, problem: null, sync: {} })]) {
      const before = s.sent().length;
      fs.writeFileSync(s.state, damaged);
      assert.equal((await s.watch([], { mode: "fail" })).code, 5);
      assert.equal(fs.readFileSync(s.state, "utf8"), damaged, "kept until the owner is told");
      assert.equal((await s.watch()).code, 3);
      assert.match(s.sent()[before], /^Sync: check impossible/);
      assert.equal(fs.readFileSync(s.state + ".corrupt", "utf8"), damaged);
      assert.equal((await s.watch()).code, 0);
      assert.equal(s.sent().length, before + 1);
    }
    // Watched with a journal, whose message is the one that tells it.
    fs.writeFileSync(s.state, "{");
    assert.equal((await s.run(["--sync-receipt", s.receipt], { mode: "fail" })).code, 5);
    assert.equal(fs.readFileSync(s.state, "utf8"), "{", "Sync being well does not set it aside");
    refuse(s);
    const nowhere = ["--sync-receipt", s.receipt, "--state", path.join(s.base, "sender.mjs", "state.json")];
    assert.equal((await s.start(nowhere)).code, 3);
    assert.match(s.sent()[2], /refused for safety/);
  });

  test("--dry-run and --test-message speak of Sync and write nothing", async t => {
    const s = syncSetup(t);
    refuse(s);
    const before = fingerprint(s.base);
    const shown = await s.watch(["--dry-run", "--lang", "fr"], { program: [] });
    assert.equal(shown.code, 0, shown.output);
    assert.match(shown.output, /refusée par sécurité/);
    assert.deepEqual(fingerprint(s.base), before);
    assert.equal((await s.watch(["--test-message"])).code, 0);
    assert.match(s.sent()[0], /^TEST - Sync: /);
    assert.ok(!fs.existsSync(path.dirname(s.state)));
  });

  test("a state file that would overwrite the receipt or sit in a vault is refused, and so is watching nothing", async t => {
    const s = syncSetup(t);
    s.write("ok");
    const before = fingerprint(s.base);
    for (const args of [
      ["--sync-receipt", s.receipt, "--state", s.receipt],
      ["--sync-receipt", s.receipt + ".lock", "--state", s.receipt],
      ["--sync-receipt", s.receipt, "--state", path.join(s.vault, "Folder", "state.json")],
      ["--sync-receipt", "receipt.json", "--state", s.state],
      ["--sync-receipt", s.receipt],
      ["--state", s.state],
      [...s.args, "--sync-stale-minutes", "0"],
    ]) assert.equal((await s.start(args)).code, 2, args.join(" "));
    assert.deepEqual(fingerprint(s.base), before);
  });
});
