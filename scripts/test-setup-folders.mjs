/**
 * Folders closed to the AI by the installer, against a stand-in for Obsidian: closing is immediate,
 * opening again needs an answer there, and no update, rollback or removal opens one.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { computer, NAME, WRITE } from "./fixtures/setup-computer.mjs";

/** An installation with `Journal intime` and `Clients/Santé` in its vault. */
async function installed(t, ...args) {
  const pc = await computer(t);
  for (const name of ["Journal intime", "Clients/Santé", "Clients, anciens"]) {
    fs.mkdirSync(path.join(pc.vault, name), { recursive: true });
    fs.writeFileSync(path.join(pc.vault, name, "Secret.md"), "secret\n");
  }
  const cli = pc.publish("1.0.0");
  const first = await pc.run(cli, "setup", "--vault", "1", ...args);
  const closed = () => pc.state().vaults[0].deniedFolders ?? [];
  const next = (outcome) => /^NEXT: .*$/mu.exec(outcome.stdout)?.[0] ?? "";
  /** What the launcher gives to the server, with what an AI application adds. */
  const given = (extra = {}) => JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", `
    const at = (name) => new URL(name, ${JSON.stringify(new URL("../dist/setup/", import.meta.url).href)}).href;
    const { serverEnvironment } = await import(at("launch.js")); const { readState } = await import(at("state.js"));
    process.stdout.write(serverEnvironment(readState()).OBSIDIAN_DENIED_FOLDERS);`], { env: { ...pc.env, ...extra }, encoding: "utf8" }) || "null");
  return { ...pc, cli, first, closed, next, given };
}

test("closing at the first installation, then one more; the names are checked, shown, and given to every application", async (t) => {
  const { cli, first, run, expect, closed, next, given, app, env, state } = await installed(t, "--denied-folders", "journal intime", "--denied-folders", "Clients, anciens");
  expect(first, "INSTALLED", 0);
  assert.deepEqual(closed(), ["Journal intime", "Clients, anciens"], "written as on the disk");
  assert.match(first.stdout, /folders closed to the AI: 2/u);
  assert.match(next(first), /Closed to the AI: "Journal intime", "Clients, anciens"\. .*another access to the disk\. Meanwhile Bases cannot be queried\./u);

  for (const [wrong, why] of [["Journal intme", /"Journal intme" is not a folder of this vault/u], ["../ailleurs", /must not contain/u], ["C:\\Windows", /written from the vault root/u],
    ["Journal*", /wildcards/u], [".", /whole vault/u], ["Note.md", /is not a folder/u], ["Journal intime, Clients/Santé", /is not a folder/u]]) {
    const outcome = await run(cli, "setup", "--denied-folders", "Clients/Santé", "--denied-folders", wrong);
    expect(outcome, "DENIED_FOLDER_INVALID", 2);
    assert.match(outcome.stdout, why);
    assert.doesNotMatch(outcome.stdout, /OBSIDIAN_DENIED_FOLDERS/u);
    assert.deepEqual(closed(), ["Journal intime", "Clients, anciens"], `nothing is closed beside "${wrong}"`);
  }
  for (const args of [["--denied-folders"], ["--denied-folders", ""], ["--denied-folders", "--writes", "on"]]) expect(await run(cli, "setup", ...args), "UNKNOWN_OPTION", 2);

  // Obsidian closed: the run stops and waits, the folder is closed all the same.
  const dry = await run(cli, "setup", "--denied-folders", "Clients/Santé", "--dry-run");
  assert.match(dry.stdout, /\[would\] Close to the AI: "Clients\/Santé"/u);
  assert.equal(closed().length, 2);
  app.away = Date.now() + 15_000;
  const waiting = await run(cli, "setup", "--denied-folders", "Clients/Santé");
  assert.notEqual(waiting.code, 0, waiting.stdout);
  assert.deepEqual(closed(), ["Journal intime", "Clients, anciens", "Clients/Santé"]);
  assert.equal(app.asked, 0, "closing asks nothing");

  assert.deepEqual(given(), closed());
  assert.deepEqual(given({ OBSIDIAN_DENIED_FOLDERS: "JOURNAL INTIME" }), closed(), "an inherited setting replaces nothing");
  assert.deepEqual(given({ OBSIDIAN_DENIED_FOLDERS: "Clients" }), [...closed(), "Clients"], "it adds");
  assert.throws(() => given({ OBSIDIAN_DENIED_FOLDERS: "Journal intme" }), /is not a folder of this vault/u);
  const guide = await run(cli, "guide");
  assert.match(guide.stdout, /version 1\.0\.0 is installed .*Folders closed to the AI: "Journal intime", "Clients, anciens", "Clients\/Santé"\./u);
  assert.equal(state().schemaVersion, 1);
  assert.ok(env.LOCALAPPDATA);
});

test("opening again needs an answer to this question in Obsidian, and nothing else counts", async (t) => {
  const { cli, run, expect, closed, app, state, given, allowed, next } = await installed(t, "--denied-folders", "Journal intime", "--denied-folders", "Clients/Santé");
  const reopen = (...names) => run(cli, "setup", ...names.flatMap((name) => ["--reopen-folders", name]));
  expect(await reopen("Clients"), "FOLDER_NOT_CLOSED", 2);
  expect(await run(cli, "setup", "--reopen-folders", "Journal intime", "--writes", "on"), "UNKNOWN_OPTION", 2);
  assert.equal(app.asked, 0);

  const waiting = await reopen("Journal intime");
  expect(waiting, "WAITING_FOR_FOLDER_ANSWER", 3);
  assert.match(waiting.stdout, /still closed to the AI/u);
  const request = JSON.parse(fs.readFileSync(app.request(), "utf8"));
  assert.deepEqual([request.schemaVersion, request.reopen], [2, ["Journal intime"]], "an older plugin drops this question instead of asking about writing");
  assert.deepEqual(closed(), ["Journal intime", "Clients/Santé"]);

  // The answer to one folder does not open another one, nor writing.
  app.click("Allow");
  app.answer = "Keep read-only";
  const other = await reopen("Clients/Santé");
  expect(other, "FOLDERS_KEPT_CLOSED", 0);
  assert.match(next(other), /Closed to the AI: "Journal intime", "Clients\/Santé".*do not ask again/u);
  assert.deepEqual([closed().length, state().vaults[0].writeRequest, app.request()], [2, undefined, undefined]);
  app.answer = undefined;
  expect(await reopen("Journal intime"), "WAITING_FOR_FOLDER_ANSWER", 3);
  app.click("Allow");
  expect(await run(cli, "setup", "--writes", "on"), "WAITING_FOR_WRITE_ANSWER", 3);
  assert.deepEqual([allowed(), state().writeMode, closed().length], [false, "readonly", 2], "a click about a folder never allows writing");
  app.click("Allow");
  expect(await reopen("Journal intime"), "WAITING_FOR_FOLDER_ANSWER", 3);
  assert.equal(closed().length, 2, "a click about writing opens no folder");

  // Changed on the disk while the window is open: the answer is about something else.
  const file = app.request();
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), reopen: ["Clients/Santé"], answer: "allowed" }));
  expect(await reopen("Journal intime"), "WAITING_FOR_FOLDER_ANSWER", 3);
  assert.equal(closed().length, 2);

  // Closing again withdraws an answer that no run has read.
  app.click("Allow");
  expect(await run(cli, "setup", "--denied-folders", "Journal intime"), "INSTALLED", 0);
  expect(await reopen("Journal intime"), "WAITING_FOR_FOLDER_ANSWER", 3);

  app.click("Allow");
  const open = await reopen("journal INTIME");
  expect(open, "INSTALLED", 0);
  assert.deepEqual([closed(), given(), app.request()], [["Clients/Santé"], ["Clients/Santé"], undefined]);
  assert.match(open.stdout, /folders closed to the AI: 1/u);
});

test("an update and a removal keep folders closed, a version that ignores them is refused, and a renamed folder is said", async (t) => {
  const { cli, run, expect, closed, app, vault, publish, state, given, next, plugins, env } = await installed(t, "--denied-folders", "Journal intime");
  const later = publish("1.1.0");
  const updated = await run(later, "update");
  expect(updated, "UPDATED", 0);
  assert.match(next(updated), /Closed to the AI: "Journal intime"/u);
  assert.deepEqual([state().current.version, closed(), given()], ["1.1.0", ["Journal intime"], ["Journal intime"]]);
  const back = await run(later, "rollback");
  expect(back, "ROLLED_BACK", 0);
  assert.deepEqual([state().current.version, closed()], ["1.0.0", ["Journal intime"]]);

  // `rollback` now goes to 1.1.0: make it a version from before closed folders.
  const marker = path.join(state().previous.directory, "dist", "setup", "closedFolders.js");
  const code = fs.readFileSync(marker);
  fs.rmSync(marker);
  for (const extra of [["--dry-run"], []]) {
    const refused = await run(cli, "rollback", ...extra);
    expect(refused, "ROLLBACK_WOULD_OPEN_FOLDERS", 2);
    assert.match(refused.stdout, /does not know closed folders.*"Journal intime".*Nothing was changed/u);
  }
  assert.equal(state().current.version, "1.0.0");
  fs.writeFileSync(marker, code);

  fs.renameSync(path.join(vault, "Journal intime"), path.join(vault, "Journal"));
  for (const command of ["setup", "update", "rollback"]) expect(await run(cli, command), "DENIED_FOLDER_MISSING", 2);
  app.answer = "Allow";
  expect(await run(cli, "setup", "--denied-folders", "Journal", "--reopen-folders", "Journal intime"), "INSTALLED", 0);
  assert.deepEqual(closed(), ["Journal"]);

  app.answer = undefined;
  const { asked } = app;
  const gone = await run(cli, "uninstall");
  expect(gone, "UNINSTALLED", 0);
  assert.match(gone.stdout, /names of the closed folders are kept/u);
  expect(await run(cli, "setup", "--vault", "1"), "INSTALLED", 0);
  assert.deepEqual([closed(), app.asked], [["Journal"], asked], "installing again does not open it");
  app.answer = "Allow";
  expect(await run(cli, "setup", "--reopen-folders", "Journal"), "INSTALLED", 0);
  expect(await run(cli, "uninstall"), "UNINSTALLED", 0);
  assert.equal(fs.existsSync(path.join(env.LOCALAPPDATA, NAME, "closed-folders.json")), false, "nothing is kept once everything is open");
  assert.equal(fs.existsSync(path.join(plugins, WRITE)), false);
});
