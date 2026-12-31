/**
 * The installer against a stand-in for Obsidian: consent to write, update to
 * a version with other plugins, broken versions that come back, and rollback.
 * The command, its files, the plugin installer and npm's lookup are the real ones.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { readWriteRequest } from "../dist/setup/writeRequest.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const NAME = "optimike-obsidian-mcp";
const WRITE = "obsidian-atomic-write-bridge";
const BRIDGES = ["optimike-operon-bridge", WRITE, "obsidian-bases-bridge"];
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
  /** What the plugin does after a click; its window has its own tests. */
  app.click = (choice) => {
    const file = path.join(plugins, WRITE, "write-request.json");
    assert.ok(readWriteRequest(file, vault), "the plugin accepts the request of the installer");
    if (choice === "Allow") fs.writeFileSync(path.join(plugins, WRITE, "data.json"), '{"allowWrites":true,"allowNoteCreates":true}');
    fs.rmSync(file);
  };
  const server = http.createServer((request, response) => {
    if (Date.now() < app.away) return request.socket.destroy();
    const send = (code, body) => response.writeHead(code, { "content-type": "application/json", connection: "close" }).end(JSON.stringify(body));
    if (request.headers.authorization !== "Bearer key") return send(200, { authenticated: false });
    if (request.url === "/") return send(200, { authenticated: true });
    if (request.url === "/commands/app:reload/") { app.reloads += 1; app.load(); app.away = Date.now() + 400; }
    if (request.url === `/commands/${WRITE}:review-write-request/`) { app.asked += 1; if (app.answer) setTimeout(app.click, 200, app.answer); }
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
  const request = path.join(plugins, WRITE, "write-request.json");
  const first = publish("1.0.0");

  await t.test("--writes on only asks: without an answer everything stays read-only", async () => {
    expect(await run(first, "setup", "--vault", "1", "--writes", "on"), "WAITING_FOR_WRITE_ANSWER", 3);
    assert.deepEqual([allowed(), state().writeMode, fs.existsSync(request)], [false, "readonly", true]);
  });
  await t.test("a refusal is reported once, and allows nothing", async () => {
    app.click("Keep read-only");
    const outcome = await run(first, "setup", "--writes", "on");
    expect(outcome, "INSTALLED_READ_ONLY", 0);
    assert.match(outcome.stdout, /do not ask again/u);
    assert.deepEqual([allowed(), state().writeMode, state().vaults[0].writeRequest], [false, "readonly", undefined]);
  });
  await t.test("the click of the person turns writing on, and nobody is asked twice", async () => {
    app.answer = "Allow";
    expect(await run(first, "setup", "--writes", "on"), "INSTALLED", 0);
    assert.deepEqual([allowed(), state().writeMode, fs.existsSync(request)], [true, "guarded", false]);
    const asked = app.asked;
    expect(await run(first, "setup", "--writes", "on"), "INSTALLED", 0);
    assert.equal(app.asked, asked);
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
  await t.test("--writes off needs no answer, and removal gives every file back", async () => {
    expect(await run(first, "setup", "--writes", "off"), "INSTALLED", 0);
    assert.deepEqual([allowed(), state().writeMode], [false, "readonly"]);
    expect(await run(first, "uninstall"), "UNINSTALLED", 0);
    assert.equal(fs.readFileSync(claude, "utf8"), '{ "mcpServers": {} }');
    assert.deepEqual(fs.readdirSync(plugins), ["obsidian-local-rest-api"]);
  });
});
