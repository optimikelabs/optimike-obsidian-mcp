/**
 * The installer against a stand-in for Obsidian: consent to write, update to
 * a version with other plugins, broken versions that come back, and rollback.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { computer, FOREIGN, FOREIGN_ANSWER, NAME, noteForLong, OPEN, WRITE } from "./fixtures/setup-computer.mjs";

const json = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));

test("notes that have just arrived do not make the vault look like another one, and another vault never passes", async (t) => {
  const { home, vault, env, publish, run, expect } = await computer(t);
  const put = (name, text, folder = vault) => { fs.mkdirSync(folder, { recursive: true }); fs.writeFileSync(path.join(folder, name), text); };
  const late = (seconds, ...names) => put("late.json", JSON.stringify(Object.fromEntries(names.map((name) => [name, Date.now() + seconds * 1000]))), home);
  const first = publish("1.0.0"), other = path.join(home, "other vault");
  expect(await run(first, "setup", "--vault", "1"), "INSTALLED", 0);
  const check = (cli = first) => run(cli, "update");

  noteForLong(home, env);
  for (const name of ["Arrivée 1.md", "Arrivée 2.md", ".cachée.md"]) put(name, "new\n");
  late(600, "Arrivée 1.md", "Arrivée 2.md");
  const some = await check();
  expect(some, "UP_TO_DATE", 0);
  assert.match(some.stdout, /it reads the vault Mes notes \(2 note\(s\) that have just arrived are not shown by Obsidian yet\)/u);

  // Same name, other text: a copied vault with the same key.
  put("Note.md", "theirs\n", other);
  const twin = await check();
  expect(twin, "PROOF_FAILED", 1);
  fs.rmSync(path.join(other, "Note.md"));
  put("Autre.md", "theirs\n", other);
  late(0);
  const wrong = await check(publish("1.1.0"));
  expect(wrong, "ROLLED_BACK", 5);
  assert.match(wrong.stdout, /Version 1\.0\.0 does not pass its own check: The server reads another vault: .*Mes notes/u, "the reason is said before the update");
  fs.rmSync(other, { recursive: true });

  // Nothing but new notes: they are waited for, and the reason is the right one when they do not come.
  delete env.NODE_OPTIONS;
  late(1.5, "Note.md", "Arrivée 1.md", "Arrivée 2.md");
  expect(await check(first), "UP_TO_DATE", 0);
  late(600, "Note.md", "Arrivée 1.md", "Arrivée 2.md");
  const none = await check(first);
  expect(none, "PROOF_FAILED", 1);
  assert.match(none.stdout, /Obsidian does not show the notes that have just arrived/u);
  assert.doesNotMatch(none.stdout, /reads another vault/u);
});

test("consent, update with other plugins, broken versions, rollback and removal", async (t) => {
  const { home, plugins, app, claude, env, publish, run, expect, state, allowed, pluginVersion, vault } = await computer(t);
  const first = publish("1.0.0");

  await t.test("--practice does not open an existing folder of that name to writing", async () => {
    const link = path.join(home, "Optimike Practice Vault");
    fs.symlinkSync(vault, link, "junction");
    expect(await run(first, "setup", "--practice"), "INSTALLED", 0);
    assert.deepEqual([allowed(), state().writeMode, state().vaults[0].practice], [false, "readonly", false]);
    expect(await run(first, "uninstall"), "UNINSTALLED", 0);
    fs.rmSync(link);
  });
  await t.test("--writes on only asks: without an answer everything stays read-only", async () => {
    expect(await run(first, "setup", "--vault", "1", "--writes", "on"), "WAITING_FOR_WRITE_ANSWER", 3);
    assert.deepEqual([allowed(), state().writeMode, app.request() !== undefined], [false, "readonly", true]);
  });
  await t.test("a refusal is reported once, and allows nothing", async () => {
    app.click("Keep read-only");
    const { asked } = app;
    const outcome = await run(first, "setup", "--writes", "on");
    expect(outcome, "INSTALLED_READ_ONLY", 0);
    assert.match(outcome.stdout, /do not ask again/u);
    assert.deepEqual([allowed(), state().writeMode, state().vaults[0].writeRequest, app.asked], [false, "readonly", undefined, asked]);
  });
  const readonly = (why) => assert.deepEqual([state().writeMode, app.request() === undefined ? "gone" : "asked"], ["readonly", "asked"], why);
  await t.test("a vault copied from a computer where writing was on: Obsidian still asks, and a refusal changes nothing", async () => {
    app.switches(OPEN);
    fs.writeFileSync(path.join(plugins, WRITE, FOREIGN), FOREIGN_ANSWER);
    // Computers that share one file name: the answer of the other one is in place of ours.
    fs.writeFileSync(path.join(plugins, WRITE, "write-request.json"), FOREIGN_ANSWER);
    expect(await run(first, "setup", "--writes", "on"), "WAITING_FOR_WRITE_ANSWER", 3);
    fs.rmSync(path.join(plugins, WRITE, "write-request.json"), { force: true });
    readonly();
    app.click("Keep read-only");
    expect(await run(first, "setup", "--writes", "on"), "INSTALLED_READ_ONLY", 0);
    const file = path.join(plugins, WRITE, "data.json");
    assert.deepEqual([fs.readFileSync(file, "utf8"), state().writeMode], [OPEN, "readonly"]);
    assert.ok(fs.existsSync(path.join(plugins, WRITE, FOREIGN)), "another computer's question is left alone");
  });
  await t.test("data.json arriving by sync during the wait is not an answer", async () => {
    app.switches("{}");
    app.answer = () => app.switches(OPEN);
    expect(await run(first, "setup", "--writes", "on"), "WAITING_FOR_WRITE_ANSWER", 3);
    readonly();
  });
  await t.test("a question that disappears is asked again once, and is never called a refusal", async () => {
    app.switches("{}");
    app.answer = () => fs.rmSync(app.request());
    const before = app.asked;
    const outcome = await run(first, "setup", "--writes", "on");
    expect(outcome, "WAITING_FOR_WRITE_ANSWER", 3);
    assert.match(outcome.stdout, /disappeared .*this is not a refusal/u);
    assert.doesNotMatch(outcome.stdout, /do not ask again/u);
    assert.deepEqual([app.asked - before, state().writeMode], [2, "readonly"]);
  });
  await t.test("an answer that could not be saved is not a refusal: the same question comes back", async () => {
    app.switches("{}");
    // A full disk: the switches are saved, the answer is cut.
    app.answer = () => { app.answer = undefined; app.switches(OPEN); fs.writeFileSync(app.request(), '{"schemaVersion":1,"id'); };
    const outcome = await run(first, "setup", "--writes", "on");
    expect(outcome, "WAITING_FOR_WRITE_ANSWER", 3);
    readonly();
  });
  await t.test("a click after the end of the wait turns writing on, and nobody is asked twice", async () => {
    app.switches("{}");
    app.click("Allow");
    const { asked } = app;
    expect(await run(first, "setup", "--writes", "on"), "INSTALLED", 0);
    assert.deepEqual([allowed(), state().writeMode, app.request()], [true, "full", undefined]);
    for (const args of [["setup"], ["setup", "--writes", "on"], ["update"]]) expect(await run(first, ...args), args[0] === "update" ? "UP_TO_DATE" : "INSTALLED", 0);
    assert.deepEqual([app.asked, state().writeMode], [asked, "full"]);
  });
  await t.test("back to read-only with the switches left on: writing needs one new click, and only one", async () => {
    expect(await run(first, "setup", "--writes", "off"), "INSTALLED", 0);
    app.switches(OPEN);
    app.answer = "Allow";
    const before = app.asked;
    for (let count = 0; count < 2; count += 1) expect(await run(first, "setup", "--writes", "on"), "INSTALLED", 0);
    assert.deepEqual([app.asked - before, state().writeMode], [1, "full"]);
  });
  await t.test("writing turned off in the settings of Obsidian stays off, and the last line says so", async () => {
    const switches = path.join(plugins, WRITE, "data.json");
    const before = fs.readFileSync(switches);
    fs.writeFileSync(switches, '{"allowWrites":false,"allowNoteCreates":false}');
    const outcome = await run(first, "setup");
    expect(outcome, "INSTALLED", 0);
    assert.match(outcome.stdout, /^NEXT: .*Writing is turned off in the settings/mu);
    assert.equal(allowed(), false);
    fs.writeFileSync(switches, before);
  });
  await t.test("one single switch left on is said open, never \"cannot change it\", and its name is not among the closed ones", async () => {
    const switches = path.join(plugins, WRITE, "data.json");
    const before = fs.readFileSync(switches);
    const kept = state();
    const file = path.join(env.LOCALAPPDATA, NAME, "install", "install.json");
    const ALL = [
      ["allowWrites", "edit", "editing", "Allow note edits", "Autoriser les écritures atomiques"],
      ["allowNoteCreates", "create", "creating", "Allow note creation", "Autoriser la création exclusive de notes"],
      ["allowNativeMoves", "move", "moving", "Allow note moves and renames", "Autoriser les déplacements natifs gouvernés"],
    ];
    for (const [key, verb, noun, ...labels] of ALL) {
      fs.writeFileSync(switches, JSON.stringify({ [key]: true }));
      const outcome = await run(first, "setup");
      expect(outcome, "INSTALLED", 0);
      const line = /^NEXT: .*$/mu.exec(outcome.stdout)[0];
      assert.doesNotMatch(outcome.stdout, /cannot change it|writing is turned off/iu, key);
      const others = ALL.filter(([other]) => other !== key);
      assert.ok(line.includes(`The AI can now ${verb} notes in this vault. Still closed: ${others.map(([, , closed]) => closed).join(" and ")} notes.`), line);
      for (const [, , , ...closed] of others) for (const label of closed) assert.ok(line.includes(`"${label}"`), label);
      for (const label of labels) assert.ok(!line.includes(label), label);
      assert.ok(outcome.stdout.includes(ALL.map(([, , name]) => `${name} ${name === noun ? "on" : "off"}`).join(", ")), outcome.stdout);
      assert.deepEqual(JSON.parse(fs.readFileSync(switches, "utf8")), { [key]: true });
    }
    // Guarded: the server itself refuses to move, so this switch alone opens nothing.
    fs.writeFileSync(file, JSON.stringify({ ...kept, writeMode: "guarded" }));
    assert.match((await run(first, "setup")).stdout, /^NEXT: .*cannot change it/mu);
    fs.writeFileSync(file, JSON.stringify(kept));
    fs.writeFileSync(switches, before);
  });

  // Not a port the installer chooses: another test file, run at the same time, may have its own server there.
  const usePort = (backendPort) => fs.writeFileSync(path.join(env.LOCALAPPDATA, NAME, "install", "install.json"), JSON.stringify({ ...state(), backendPort }));
  await t.test("an old server held by an open application stops the update before any plugin changes, and blames no version", async (t) => {
    const install = path.join(env.LOCALAPPDATA, NAME, "install");
    const [requested, leave, hook] = ["asked", "leave", "hook.mjs"].map((name) => path.join(home, name));
    // The signal, as Unix delivers it: the port closes, the process stays.
    fs.writeFileSync(hook, `import fs from "node:fs"; const kill = process.kill.bind(process);
      process.kill = (pid, signal) => signal === "SIGTERM" ? (fs.writeFileSync(${JSON.stringify(requested)}, ""), true) : kill(pid, signal);`);
    const held = spawn(process.execPath, ["-e", `const fs = require("fs"), server = require("http").createServer((_, response) => response.end('{"endpoint":"/mcp","transport":"streamable-http"}')).listen(0, "127.0.0.1", () => console.log(server.address().port));
      setInterval(() => { if (fs.existsSync(${JSON.stringify(requested)})) server.close(); if (fs.existsSync(${JSON.stringify(leave)})) process.exit(); }, 50)`, path.join(install, "server.mjs")], { stdio: ["ignore", "pipe", "inherit"] });
    t.after(() => held.kill());
    usePort(Number(await new Promise((resolve) => held.stdout.once("data", resolve))));
    fs.writeFileSync(path.join(install, "backend.json"), JSON.stringify({ pid: held.pid }));
    const [before, reloads] = [state(), app.reloads];
    env.NODE_OPTIONS = `--import=${pathToFileURL(hook).href}`;
    const cli = publish("1.0.1");
    const outcome = await run(cli, "update").finally(() => delete env.NODE_OPTIONS);
    expect(outcome, "SERVER_STILL_RUNNING", 3);
    assert.match(outcome.stdout, /quit every AI application/u);
    assert.deepEqual([state(), pluginVersion(), app.reloads, held.exitCode], [before, "1.0.0", reloads, null]);
    fs.writeFileSync(leave, "");
    expect(await run(cli, "update"), "UPDATED", 0);
    assert.deepEqual([state().current.version, held.exitCode], ["1.0.1", 0]);
    expect(await run(cli, "rollback"), "ROLLED_BACK", 0);
  });

  const asked = app.asked;
  await t.test("an update replaces server and plugins, asks nothing, and leaves a port taken by another program", async (t) => {
    const other = net.createServer((socket) => socket.destroy());
    const backendPort = await listen(other);
    t.after(() => other.close());
    usePort(backendPort);
    const outcome = await run(publish("1.1.0"), "update");
    expect(outcome, "UPDATED", 0);
    assert.deepEqual([state().current.version, state().previous.version, pluginVersion(), app.running[WRITE]], ["1.1.0", "1.0.0", "1.1.0", "1.1.0"]);
    assert.notEqual(state().backendPort, backendPort);
    assert.ok(allowed(), "writing stays allowed");
  });
  for (const [version, broken, reason] of [
    ["1.2.0", { plugin: "throw 1;" }, /obsidian-atomic-write-bridge 1\.2\.0, delivered with version 1\.2\.0, does not start in this vault/u],
    ["1.3.0", { server: "yes" }, /The server did not start\. .*broken on purpose/u],
  ]) {
    await t.test(`version ${version} is broken: 1.1.0 comes back whole, with a reason`, async () => {
      const outcome = await run(publish(version, broken), "update");
      expect(outcome, "ROLLED_BACK", 5);
      assert.match(outcome.stdout, reason);
      assert.deepEqual([state().current.version, state().pendingUpdate, pluginVersion(), app.running[WRITE]], ["1.1.0", undefined, "1.1.0", "1.1.0"]);
    });
  }
  await t.test("rollback puts the previous server and plugins back", async () => {
    expect(await run(first, "rollback"), "ROLLED_BACK", 0);
    assert.deepEqual([state().current.version, state().previous.version, pluginVersion(), app.running[WRITE]], ["1.0.0", "1.1.0", "1.0.0", "1.0.0"]);
    assert.equal(app.asked, asked, "neither an update nor a rollback asks to write again");
  });
  const requests = () => fs.readdirSync(path.join(plugins, WRITE)).filter((name) => name.startsWith("write-request"));
  await t.test("a question left open is withdrawn by --writes off, even after this computer was renamed, and by a rollback", async () => {
    app.answer = undefined;
    const pending = async () => {
      expect(await run(first, "setup", "--writes", "off"), "INSTALLED", 0);
      expect(await run(first, "setup", "--writes", "on"), "WAITING_FOR_WRITE_ANSWER", 3);
      assert.equal(requests().length, 2, "ours, and the one of another computer");
    };
    await pending();
    fs.renameSync(app.request(), path.join(plugins, WRITE, "write-request-fedcba9876543210.json"));
    expect(await run(first, "setup", "--writes", "off"), "INSTALLED", 0);
    assert.deepEqual(requests(), [FOREIGN]);
    await pending();
    for (const version of ["1.1.0", "1.0.0"]) {
      expect(await run(first, "rollback"), "ROLLED_BACK", 0);
      assert.deepEqual([state().current.version, requests(), state().vaults[0].writeRequest, state().writeMode], [version, [FOREIGN], undefined, "readonly"]);
    }
  });
  await t.test("an update, a rollback or a simple setup never opens more than the installation had", async () => {
    app.switches('{"allowWrites":true,"allowNoteCreates":true,"allowNativeMoves":true,"allowNoteDeletes":true}');
    const file = path.join(env.LOCALAPPDATA, NAME, "install", "install.json");
    const before = app.asked;
    for (const [mode, version] of [["readonly", "1.4.0"], ["guarded", "1.4.1"]]) {
      fs.writeFileSync(file, JSON.stringify({ ...state(), writeMode: mode }));
      const cli = publish(version);
      for (const [command, result] of [["update", "UPDATED"], ["setup", "INSTALLED"], ["rollback", "ROLLED_BACK"]]) {
        const outcome = await run(cli, command);
        expect(outcome, result, 0);
        assert.equal(state().writeMode, mode, command);
        if (command === "setup") assert.match(outcome.stdout, mode === "guarded" ? /can now edit and create notes in this vault\. This installation does not let the AI move notes\..*--writes on/u : /can read this vault and cannot change it/u);
      }
    }
    assert.equal(app.asked, before);
    // Guarded had a lock of its own: only a new answer removes it.
    app.answer = "Keep read-only";
    expect(await run(first, "setup", "--writes", "on"), "INSTALLED_READ_ONLY", 0);
    assert.deepEqual([app.asked - before, state().writeMode], [1, "readonly"]);
  });
  await t.test("the last line says what is open, what stays closed, and where the person opens it", async () => {
    const last = async (extra) => {
      app.answer = () => { app.click("Allow"); app.switches(JSON.stringify({ allowWrites: true, allowNoteCreates: true, ...extra })); };
      expect(await run(first, "setup", "--writes", "off"), "INSTALLED", 0);
      const outcome = await run(first, "setup", "--writes", "on");
      expect(outcome, "INSTALLED", 0);
      assert.equal(state().writeMode, "full");
      return /^NEXT: .*$/mu.exec(outcome.stdout)[0];
    };
    // Only undoing a creation uses the deletion setting: it is named there, and nothing asks to turn it on.
    for (const allowNoteDeletes of [false, true]) {
      const closed = await last({ allowNoteDeletes });
      assert.match(closed, /can now edit and create notes in this vault\. Still closed: moving notes\. Only the user opens this/u);
      for (const name of ["Allow note moves and renames", "Autoriser les déplacements natifs gouvernés"]) assert.ok(closed.includes(`"${name}"`), name);
      const open = await last({ allowNoteDeletes, allowNativeMoves: true });
      assert.doesNotMatch(open, /Still closed|Allow note moves/u);
      for (const line of [closed, open]) {
        assert.match(line, /This installation does not delete the user's notes\. Undoing a creation moves the note the AI just created to the trash, if "Allow note deletion" is on\.$/u);
        assert.equal(line.split("Allow note deletion").length, 2);
        assert.doesNotMatch(line, /suppressions/u);
      }
    }
    app.answer = undefined;
  });
  await t.test("Obsidian accepts a connection and closes it at once: the command still says what to do", async () => {
    app.shut = () => true;
    for (const command of ["setup", "update"]) {
      const outcome = await run(first, command);
      expect(outcome, "WAITING_FOR_OBSIDIAN", 3);
      assert.match(outcome.stdout, /^NEXT: Ask the user to look at Obsidian/mu);
    }
    app.shut = () => false;
  });
  await t.test("--writes off needs no answer, and removal gives every file back, even when Obsidian closes the connection before its reload", async () => {
    expect(await run(first, "setup", "--writes", "off"), "INSTALLED", 0);
    assert.deepEqual([allowed(), state().writeMode], [false, "readonly"]);
    const { reloads } = app;
    app.shut = () => !json(path.join(vault, ".obsidian", "community-plugins.json")).includes(WRITE);
    expect(await run(first, "uninstall"), "UNINSTALLED", 0);
    assert.equal(app.reloads, reloads);
    assert.equal(fs.readFileSync(claude, "utf8"), '{ "mcpServers": {} }');
    assert.deepEqual(fs.readdirSync(plugins), ["obsidian-local-rest-api"]);
  });
});
