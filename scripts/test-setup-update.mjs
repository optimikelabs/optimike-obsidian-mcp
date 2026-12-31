/**
 * The installer against a stand-in for Obsidian: consent to write, update to
 * a version with other plugins, broken versions that come back, and rollback.
 * The command, its files, the plugin installer and npm's lookup are the real ones.
 */
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readWriteRequest } from "../dist/setup/writeRequest.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const NAME = "optimike-obsidian-mcp";
const WRITE = "obsidian-atomic-write-bridge";
const BRIDGES = ["optimike-operon-bridge", WRITE, "obsidian-bases-bridge"];
const OPEN = '{"allowWrites":true,"allowNoteCreates":true}';
/** What sync or a copied vault brings: another computer's question, answered there. */
const FOREIGN = "write-request-0123456789abcdef.json";
const FOREIGN_ANSWER = JSON.stringify({ schemaVersion: 1, id: "theirs", place: "0".repeat(64), askedAt: Date.now(), answer: "allowed" });
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const json = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));

/** Speaks just enough MCP for the installer's own check. */
const SERVER = `import fs from "node:fs"; import path from "node:path"; import { createInterface } from "node:readline";
const version = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
if (fs.existsSync(new URL("../broken", import.meta.url))) { console.error("broken on purpose"); process.exit(1); }
const vault = process.env.OBSIDIAN_VAULT; let content = "";
const tools = {
  obsidian_runtime_status: () => ({ runtime: { packageVersion: version, configuration: { writeMode: process.env.MCP_WRITE_MODE } } }),
  obsidian_list_notes: () => ({ notes: fs.readdirSync(vault) }),
  obsidian_note_create_plan: (args) => ((content = args.content), (tools.target = args.path), { applyAllowed: true, planRef: "p" }),
  obsidian_note_create_apply: () => (fs.writeFileSync(path.join(vault, tools.target), content), { outcome: "committed", postflight: { status: "verified" } }),
};
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line); if (id === undefined) return;
  const result = method === "initialize" ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "stand-in", version } }
    : method === "tools/call" ? { content: [{ type: "text", text: JSON.stringify(tools[params.name](params.arguments)) }] } : method === "tools/list" ? { tools: [] } : {};
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
}).on("close", () => process.exit(0));
`;

/** A package as npx leaves it, with its own plugin files. */
function release(home, version, { plugin = "", server = "" } = {}) {
  const tree = path.join(home, "_npx", version, "node_modules");
  const directory = path.join(tree, NAME);
  const put = (name, text) => {
    fs.mkdirSync(path.dirname(path.join(directory, name)), { recursive: true });
    fs.writeFileSync(path.join(directory, name), text);
    return { path: name.replace(/^bridge-bundle\//u, ""), sha256: sha256(text), size: Buffer.byteLength(text) };
  };
  fs.cpSync(path.join(root, "dist", "setup"), path.join(directory, "dist", "setup"), { recursive: true });
  // The launcher reads the list of standard tools there.
  for (const name of ["toolProfiles.js", "toolSurfaceRegistry.js"]) fs.cpSync(path.join(root, "dist", "mcp-server", name), path.join(directory, "dist", "mcp-server", name));
  put("package.json", JSON.stringify({ name: NAME, version, type: "module" }));
  put("dist/stdio-proxy.js", SERVER);
  if (server) put("broken", server);
  put("scripts/install-bridge-bundle.mjs", fs.readFileSync(path.join(root, "scripts", "install-bridge-bundle.mjs")));
  const bridges = BRIDGES.map((id) => ({ id, version, files: [
    put(`bridge-bundle/bridges/${id}/main.js`, `// ${id} ${version}\n${id === WRITE ? plugin : ""}`),
    put(`bridge-bundle/bridges/${id}/manifest.json`, JSON.stringify({ id, version, main: "main.js" })),
  ] }));
  const installers = ["mjs", "ps1"].map((type) => put(`bridge-bundle/install-bridge-bundle.${type}`, "x"));
  put("bridge-bundle/bridge-bundle.json", JSON.stringify({ schemaVersion: 1, installers, bridges, bundle: {
    name: "optimike-bridge-bundle", version, repository: "https://github.com/optimikelabs/optimike-obsidian-mcp", sourceCommit: "a".repeat(40), sourceCommittedAt: "2026-01-01T00:00:00Z" } }));
  const integrity = `sha512-${Buffer.from(version.padEnd(64, "0")).toString("base64")}`;
  fs.writeFileSync(path.join(tree, ".package-lock.json"), JSON.stringify({ packages: { [`node_modules/${NAME}`]: { integrity } } }));
  return { version, integrity, cli: path.join(directory, "dist", "setup", "cli.js") };
}

/** Obsidian open on one vault: loads plugin files on reload, and shows the write request to a person. */
async function openObsidian(t, vault) {
  const plugins = path.join(vault, ".obsidian", "plugins");
  const app = { asked: 0, reloads: 0, answer: undefined, running: {}, away: 0 };
  app.load = () => {
    app.running = {};
    for (const id of json(path.join(vault, ".obsidian", "community-plugins.json"))) {
      const main = path.join(plugins, id, "main.js");
      if (fs.existsSync(main) && !fs.readFileSync(main, "utf8").includes("throw")) app.running[id] = json(path.join(plugins, id, "manifest.json")).version;
    }
  };
  /** The question of this computer; the other names in this folder come from sync. */
  app.request = () => fs.readdirSync(path.join(plugins, WRITE)).filter((name) => /^write-request.*\.json$/u.test(name) && name !== FOREIGN).map((name) => path.join(plugins, WRITE, name))[0];
  app.switches = (text) => fs.writeFileSync(path.join(plugins, WRITE, "data.json"), text);
  /** What the plugin does after a click; its window has its own tests. */
  app.click = (choice) => {
    const file = app.request();
    assert.ok(readWriteRequest(file, vault), "the plugin accepts the request of the installer");
    if (choice === "Allow") app.switches(OPEN);
    fs.writeFileSync(file, JSON.stringify({ ...json(file), answer: choice === "Allow" ? "allowed" : "refused" }));
  };
  const server = http.createServer((request, response) => {
    if (Date.now() < app.away) return request.socket.destroy();
    const send = (code, body) => response.writeHead(code, { "content-type": "application/json", connection: "close" }).end(JSON.stringify(body));
    if (request.headers.authorization !== "Bearer key") return send(200, { authenticated: false });
    if (request.url === "/") return send(200, { authenticated: true });
    if (request.url === "/commands/app:reload/") { app.reloads += 1; app.load(); app.away = Date.now() + 400; }
    if (request.url === `/commands/${WRITE}:review-write-request/`) { app.asked += 1; const { answer } = app; if (answer) setTimeout(() => (typeof answer === "string" ? app.click(answer) : answer()), 200); }
    const id = /^\/extensions\/([^/]+)\/(?:atomic\/)?status$/u.exec(request.url)?.[1];
    if (id) return app.running[id] ? send(200, { ok: true, plugin: { id, version: app.running[id] } }) : send(404, {});
    send(204, {});
  });
  app.port = await listen(server);
  t.after(() => server.close());
  return app;
}

test("consent, update with other plugins, broken versions, rollback and removal", async (t) => {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "optimike update é-")));
  const modules = path.join(home, "node_modules");
  t.after(() => {
    // The link first: the clean-up must never enter the repository's own modules.
    fs.rmSync(modules, { force: true });
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  fs.symlinkSync(path.join(root, "node_modules"), modules, "junction");
  const vault = path.join(home, "Mes notes");
  const plugins = path.join(vault, ".obsidian", "plugins");
  const app = await openObsidian(t, vault);
  const appData = path.join(home, "AppData", "Roaming");
  const profile = process.platform === "win32" ? path.join(appData, "obsidian") : process.platform === "darwin" ? path.join(home, "Library", "Application Support", "obsidian") : path.join(home, ".config", "obsidian");
  const claude = path.join(home, ".claude.json");
  for (const [file, text] of Object.entries({
    [path.join(vault, "Note.md")]: "mine\n",
    [path.join(vault, ".obsidian", "community-plugins.json")]: '["obsidian-local-rest-api"]',
    [path.join(plugins, "obsidian-local-rest-api", "manifest.json")]: '{"version":"5.6.0"}',
    [path.join(plugins, "obsidian-local-rest-api", "main.js")]: "",
    [path.join(plugins, "obsidian-local-rest-api", "data.json")]: JSON.stringify({ apiKey: "key", enableInsecureServer: true, insecurePort: app.port }),
    [path.join(profile, "obsidian.json")]: JSON.stringify({ vaults: { aaaabbbbccccdddd: { path: vault, ts: 1 } } }),
    [claude]: '{ "mcpServers": {} }',
  })) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }

  const published = {};
  const registry = http.createServer((_request, response) =>
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ name: NAME, "dist-tags": {}, versions: published })));
  const registryPort = await listen(registry);
  t.after(() => registry.close());
  const publish = (...args) => {
    const made = release(home, ...args);
    published[made.version] = { name: NAME, version: made.version, dist: { integrity: made.integrity, tarball: "http://127.0.0.1:9/none.tgz" } };
    return made.cli;
  };
  const env = { ...process.env, HOME: home, USERPROFILE: home, APPDATA: appData, LOCALAPPDATA: path.join(home, "AppData", "Local"), CODEX_HOME: path.join(home, ".codex"), OPTIMIKE_OBSIDIAN_COMMAND: path.join(home, "absent.mjs"), npm_config_registry: `http://127.0.0.1:${registryPort}/`, npm_config_cache: path.join(home, "npm-cache"), npm_config_userconfig: path.join(home, "npmrc") };
  for (const name of ["CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "npm_config_offline"]) delete env[name];
  const run = (cli, ...args) => new Promise((resolve) => execFile(process.execPath, [cli, ...args, ...(args[0] === "uninstall" ? [] : ["--wait", "3"])], { env, encoding: "utf8" }, (error, stdout) =>
    resolve({ code: error?.code ?? 0, stdout, result: /^RESULT: (\S+)$/mu.exec(stdout)?.[1] })));
  const expect = (outcome, result, code) => assert.deepEqual([outcome.result, outcome.code], [result, code], outcome.stdout);
  const state = () => json(path.join(env.LOCALAPPDATA, NAME, "install", "install.json"));
  const allowed = () => { const file = path.join(plugins, WRITE, "data.json"); return fs.existsSync(file) && json(file).allowWrites === true; };
  const pluginVersion = () => /^\/\/ \S+ (\S+)/u.exec(fs.readFileSync(path.join(plugins, WRITE, "main.js"), "utf8"))[1];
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

  await t.test("an old server held by an open application stops the update before any plugin changes, and blames no version", async (t) => {
    const install = path.join(env.LOCALAPPDATA, NAME, "install");
    const [requested, leave, hook] = ["asked", "leave", "hook.mjs"].map((name) => path.join(home, name));
    // The signal, as Unix delivers it: the port closes, the process stays.
    fs.writeFileSync(hook, `import fs from "node:fs"; const kill = process.kill.bind(process);
      process.kill = (pid, signal) => signal === "SIGTERM" ? (fs.writeFileSync(${JSON.stringify(requested)}, ""), true) : kill(pid, signal);`);
    const held = spawn(process.execPath, ["-e", `const fs = require("fs"), server = require("http").createServer((_, response) => response.end('{"endpoint":"/mcp","transport":"streamable-http"}')).listen(${state().backendPort}, "127.0.0.1", () => console.log("up"));
      setInterval(() => { if (fs.existsSync(${JSON.stringify(requested)})) server.close(); if (fs.existsSync(${JSON.stringify(leave)})) process.exit(); }, 50)`, path.join(install, "server.mjs")], { stdio: ["ignore", "pipe", "inherit"] });
    t.after(() => held.kill());
    await new Promise((resolve) => held.stdout.once("data", resolve));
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
    const { backendPort } = state();
    await new Promise((resolve) => other.listen(backendPort, "127.0.0.1", resolve));
    t.after(() => other.close());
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
    // Deletion has no tool here: its setting must neither be advertised nor change the line.
    for (const allowNoteDeletes of [false, true]) {
      const closed = await last({ allowNoteDeletes });
      assert.match(closed, /can now edit and create notes in this vault\. Still closed: moving notes\. Only the user opens this/u);
      for (const name of ["Allow note moves and renames", "Autoriser les déplacements natifs gouvernés"]) assert.ok(closed.includes(`"${name}"`), name);
      const open = await last({ allowNoteDeletes, allowNativeMoves: true });
      assert.doesNotMatch(open, /Still closed|Allow note moves/u);
      for (const line of [closed, open]) {
        assert.match(line, /This installation does not delete the user's notes\.$/u);
        assert.doesNotMatch(line, /Allow note deletion|suppressions/u);
      }
    }
    app.answer = undefined;
  });
  await t.test("--writes off needs no answer, and removal gives every file back", async () => {
    expect(await run(first, "setup", "--writes", "off"), "INSTALLED", 0);
    assert.deepEqual([allowed(), state().writeMode], [false, "readonly"]);
    expect(await run(first, "uninstall"), "UNINSTALLED", 0);
    assert.equal(fs.readFileSync(claude, "utf8"), '{ "mcpServers": {} }');
    assert.deepEqual(fs.readdirSync(plugins), ["obsidian-local-rest-api"]);
  });
});
