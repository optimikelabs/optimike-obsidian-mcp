/**
 * Folders closed to the AI by the installer, against a stand-in for Obsidian: closing is immediate,
 * opening again needs an answer there, and no update, rollback or removal opens one.
 */
import { isolatedStateDirectory } from "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { computer, NAME, noteForLong, WRITE } from "./fixtures/setup-computer.mjs";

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

test("a server set by hand is replaced whole: one server left, its closed folders kept, and it comes back on removal", async (t) => {
  const { vault, claude, home, state, run, expect, publish, next } = await installed(t, "--dry-run");
  const project = path.join(home, "Projet");
  fs.mkdirSync(project);
  const byHand = (env = {}) => ({ command: "node", args: ["C:/outils/optimike-obsidian-mcp/dist/stdio-proxy.js"], env: { OBSIDIAN_VAULT: vault, MCP_WRITE_MODE: "full", ...env } });
  const closing = byHand({ OBSIDIAN_DENIED_FOLDERS: "journal intime" });
  const servers = () => JSON.parse(fs.readFileSync(claude, "utf8")).mcpServers;
  const cli = publish("1.0.1");
  // The name of Getting started, the name of the README, and both.
  for (const names of [["optimike-obsidian"], ["optimike-obsidian-mcp-stdio"], ["optimike-obsidian", "optimike-obsidian-mcp-stdio"]]) {
    const before = { autre: { command: "x" }, ...Object.fromEntries(names.map((name) => [name, closing])) };
    fs.writeFileSync(claude, JSON.stringify({ mcpServers: before }));
    expect(await run(cli, "setup", "--vault", "1"), "EXISTING_ENTRY", 2);
    assert.deepEqual(servers(), before, "nothing changes without an answer");
    const replaced = await run(cli, "setup", "--vault", "1", "--replace");
    expect(replaced, "INSTALLED", 0);
    assert.deepEqual(Object.keys(servers()).sort(), ["autre", "optimike-obsidian"]);
    assert.deepEqual(state().vaults[0].deniedFolders, ["Journal intime"], "a folder closed by hand stays closed");
    assert.match(next(replaced), /Closed to the AI: "Journal intime"/u);
    assert.doesNotMatch(next(replaced), /set by hand stays/u);
    assert.match(next(replaced), /must be restarted once .*Until that restart, a session open with a server set by hand keeps it, and its rights/u);
    expect(await run(cli, "setup"), "INSTALLED", 0);
    expect(await run(cli, "uninstall"), "UNINSTALLED", 0);
    assert.deepEqual(servers(), before);
  }

  // A list that cannot be understood stops the run: it must not open what the person believes closed.
  fs.writeFileSync(claude, JSON.stringify({ mcpServers: { "optimike-obsidian": byHand({ OBSIDIAN_DENIED_FOLDERS: "Journal intme" }) } }));
  expect(await run(cli, "setup", "--vault", "1", "--replace"), "DENIED_FOLDER_INVALID", 2);
  assert.equal(servers()["optimike-obsidian"].env.MCP_WRITE_MODE, "full");

  // What stays is said, with its place: another name, a project of Claude Code, the file of a project. Not the server of another vault.
  fs.writeFileSync(path.join(project, ".mcp.json"), JSON.stringify({ mcpServers: { "optimike-obsidian": byHand() } }));
  fs.writeFileSync(claude, JSON.stringify({
    mcpServers: { notes: byHand(), ailleurs: byHand({ OBSIDIAN_VAULT: home }) },
    projects: { [project]: { mcpServers: { "optimike-obsidian-mcp-stdio": byHand() } } },
  }));
  const beside = next(await run(cli, "setup", "--vault", "1"));
  assert.match(beside, /set by hand stays beside this one: "notes" in .*"optimike-obsidian-mcp-stdio" in .*, project .*"optimike-obsidian" in .*\.mcp\.json\. It keeps its own rights/u);
  assert.doesNotMatch(beside, /ailleurs/u);
  assert.ok(servers().notes, "and it is left alone");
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

const NOTE = "Note.md", DIARY = "Journal intime/Secret.md", HEALTH = "Clients/Santé/Secret.md";
const RESTART = /restart their AI applications now, this one included: the list of closed folders changed/u;
/** Which of these notes the session reads; every other answer is the refusal of a closed folder. */
const reads = async (call) => {
  const open = [];
  for (const filePath of [NOTE, DIARY, HEALTH]) {
    const refusal = await call("obsidian_read_note", { filePath });
    if (refusal) assert.match(refusal, /"denied_folder"/u, filePath);
    else open.push(filePath);
  }
  return open;
};
const mustRestart = async (call) => {
  for (const [name, args] of [["obsidian_read_note", { filePath: NOTE }], ["obsidian_read_note", { filePath: DIARY }], ["obsidian_runtime_status", {}]]) {
    const refusal = await call(name, args);
    assert.match(refusal, /"denied_folders_mismatch"/u, name);
    assert.match(refusal, /Nothing was sent to the vault\. Ask the person to restart this AI application/u);
    assert.doesNotMatch(refusal, /OBSIDIAN_DENIED_FOLDERS|MCP_|Journal|Clients|Secret/u);
  }
};

/** An installation with the real server, and AI sessions that stay open while the command runs. */
async function withSessions(t, folders, work) {
  const { first, env, ...pc } = await installed(t, ...folders);
  pc.expect(first, "INSTALLED", 0);
  const root = path.join(env.LOCALAPPDATA, NAME, "install");
  // A port of its own before the real server comes: other test files use the first ones of the installer meanwhile.
  const port = await new Promise((resolve) => { const probe = net.createServer().listen(0, "127.0.0.1", () => { const free = probe.address().port; probe.close(() => resolve(free)); }); });
  fs.writeFileSync(path.join(root, "install.json"), JSON.stringify({ ...pc.state(), backendPort: port }));
  const cli = pc.publish("1.1.0", { real: true });
  const clients = [];
  // In the test itself: the clean-up of the computer comes first among the hooks, and these programs hold its files.
  const leave = async () => {
    for (const client of clients) await client.close().catch(() => undefined);
    let pid;
    try { ({ pid } = JSON.parse(fs.readFileSync(path.join(root, "backend.json"), "utf8"))); process.kill(pid); } catch { /* already gone */ }
    for (let count = 0; pid && count < 100; count += 1) { try { process.kill(pid, 0); } catch { break; } await new Promise((resolve) => setTimeout(resolve, 100)); }
  };
  try {
    pc.expect(await pc.run(cli, "update"), "UPDATED", 0);
    assert.equal(pc.state().backendPort, port);
    const session = async () => {
      const client = new Client({ name: "open-session", version: "1" });
      await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(root, "launch.mjs")], env, stderr: "ignore" }));
      clients.push(client);
      return async (name, args = {}) => { const answer = await client.callTool({ name, arguments: args }); return answer.isError ? answer.content[0].text : ""; };
    };
    await work({ ...pc, env, cli, session });
    // The real servers kept their journals on this computer of the test, and nowhere else.
    assert.ok(fs.readdirSync(path.join(env.LOCALAPPDATA, NAME)).some((name) => name.endsWith(".sqlite")), "journals beside the installation");
    assert.equal(fs.existsSync(path.join(isolatedStateDirectory, NAME)), false, "none where this process keeps its own state");
  } finally { await leave(); }
}

test("the check of the real server: a note Obsidian does not show yet is said, and does not fail", { timeout: 180_000 }, (t) =>
  withSessions(t, [], async ({ home, env, vault, app, cli, run, expect }) => {
    fs.writeFileSync(path.join(vault, NOTE), "---\nclé: é\n---\r\nmine\r\n");
    fs.writeFileSync(path.join(vault, "Arrivée.md"), "new\n");
    app.unseen = ["Arrivée.md"];
    noteForLong(home, env);
    const checked = await run(cli, "update").finally(() => delete env.NODE_OPTIONS);
    expect(checked, "UP_TO_DATE", 0);
    assert.match(checked.stdout, /\(1 note\(s\) that have just arrived are not shown by Obsidian yet\)/u);
  }));

test("AI sessions already open: a first folder closes under them and they go on; one more makes them ask for a restart", { timeout: 180_000 }, (t) =>
  withSessions(t, [], async ({ cli, run, expect, next, app, session }) => {
    const before = await session();
    assert.deepEqual(await reads(before), [NOTE, DIARY, HEALTH]);
    const one = await run(cli, "setup", "--denied-folders", "Journal intime");
    expect(one, "INSTALLED", 0);
    assert.doesNotMatch(next(one), RESTART);
    assert.deepEqual(await reads(before), [NOTE, HEALTH], "the open session goes on, and the folder is closed for it");

    const between = await session();
    assert.deepEqual(await reads(between), [NOTE, HEALTH]);
    // Obsidian closed meanwhile: the run that finishes says it, even if it closes nothing more itself.
    app.away = Date.now() + 60_000;
    const waiting = await run(cli, "setup", "--denied-folders", "Clients/Santé");
    assert.notEqual(waiting.code, 0, waiting.stdout);
    app.away = 0;
    const two = await run(cli, "setup", "--denied-folders", "Clients/Santé");
    expect(two, "INSTALLED", 0);
    assert.match(next(two), RESTART);
    await mustRestart(between);
    assert.deepEqual(await reads(before), [NOTE]);
    assert.deepEqual(await reads(await session()), [NOTE], "restarting is enough");
    assert.doesNotMatch(next(await run(cli, "setup")), RESTART, "said once");
  }));

test("AI sessions already open: asked without a pause during an update and a rollback, they wait and are answered, and never speak of a removal", { timeout: 180_000 }, (t) =>
  withSessions(t, [], async ({ cli, run, expect, publish, session }) => {
    const open = await session(), newer = publish("1.2.0", { real: true });
    const refused = [];
    let asked = 0, busy = true;
    const asking = (async () => { for (; busy; asked += 1) await open("obsidian_runtime_status").catch((error) => refused.push(error.message)); })();
    try {
      expect(await run(newer, "update"), "UPDATED", 0);
      expect(await run(cli, "rollback"), "ROLLED_BACK", 0);
    } finally { busy = false; await asking; }
    t.diagnostic(`${asked} requests, ${refused.length} refused`);
    assert.deepEqual(refused, []);
  }));

test("AI sessions already open: after a removal they say so, and after a new installation they go on, or say to restart when the port changed", { timeout: 180_000 }, (t) =>
  withSessions(t, [], async ({ cli, run, expect, state, session }) => {
    const again = async () => {
      const open = await session(), { backendPort } = state();
      assert.deepEqual(await reads(open), [NOTE, DIARY, HEALTH]);
      expect(await run(cli, "uninstall"), "UNINSTALLED", 0);
      await assert.rejects(open("obsidian_runtime_status"), /was uninstalled from this computer.*restart this AI application/u);
      expect(await run(cli, "setup", "--vault", "1"), "INSTALLED", 0);
      const moved = state().backendPort !== backendPort;
      if (moved) await assert.rejects(open("obsidian_runtime_status"), /moved to another port.*restart this AI application/u);
      else assert.deepEqual(await reads(open), [NOTE, DIARY, HEALTH], "without a restart");
      return moved;
    };
    // The port of this test is not one the installer chooses; its own comes back the second time, unless another program takes it meanwhile.
    assert.equal(await again(), true);
    t.diagnostic(`second installation: ${await again() ? "another port" : "same port"}`);
  }));

test("AI sessions already open: opening a folder again makes them ask for a restart, a refusal changes nothing for them", { timeout: 180_000 }, (t) =>
  withSessions(t, ["--denied-folders", "Journal intime", "--denied-folders", "Clients/Santé"], async ({ cli, run, expect, next, app, session }) => {
    const open = await session();
    app.answer = "Keep closed";
    const kept = await run(cli, "setup", "--reopen-folders", "Journal intime");
    expect(kept, "FOLDERS_KEPT_CLOSED", 0);
    assert.doesNotMatch(next(kept), RESTART);
    assert.deepEqual(await reads(open), [NOTE]);
    app.answer = "Allow";
    for (const [folder, now] of [["Journal intime", [NOTE, DIARY]], ["Clients/Santé", [NOTE, DIARY, HEALTH]]]) {
      const known = await session();
      const reopened = await run(cli, "setup", "--reopen-folders", folder);
      expect(reopened, "INSTALLED", 0);
      assert.match(next(reopened), RESTART);
      await mustRestart(known);
      assert.deepEqual(await reads(await session()), now, "restarting is enough");
    }
  }));
