import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "dist", "setup", "cli.js");

/** A whole disposable user profile: the command must find nothing outside it. */
function profile(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "optimike setup é-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const appData = path.join(home, "AppData", "Roaming");
  const obsidian =
    process.platform === "win32" ? path.join(appData, "obsidian")
    : process.platform === "darwin" ? path.join(home, "Library", "Application Support", "obsidian")
    : path.join(home, ".config", "obsidian");
  const vault = path.join(home, "Mes notes");
  const files = {
    [path.join(vault, "Journal été.md")]: "à moi\n",
    [path.join(vault, ".obsidian", "community-plugins.json")]: '["calendar"]',
    [path.join(obsidian, "obsidian.json")]: JSON.stringify({ vaults: { aaaabbbbccccdddd: { path: vault, ts: 1 } } }),
    [path.join(home, ".claude.json")]: '{\n  "projects": {},\n  "mcpServers": {\n    "autre": { "command": "x", "args": ["é"] }\n  }\n}\n',
    [path.join(home, ".codex", "config.toml")]: 'model = "m" # garde\r\n\r\n[mcp_servers.autre]\r\ncommand = "x"',
  };
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  const env = { ...process.env, HOME: home, USERPROFILE: home, APPDATA: appData, LOCALAPPDATA: path.join(home, "AppData", "Local"), CODEX_HOME: path.join(home, ".codex"), OPTIMIKE_OBSIDIAN_COMMAND: path.join(home, "absent.mjs"), npm_config_offline: "true" };
  for (const name of ["CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME", "XDG_STATE_HOME"]) delete env[name];
  return { home, vault, env, claude: path.join(home, ".claude.json"), codex: path.join(home, ".codex", "config.toml") };
}

const run = (env, ...args) => spawnSync(process.execPath, [cli, ...args], { env, encoding: "utf8" });
const result = (run_) => /^RESULT: (\S+)$/mu.exec(run_.stdout)?.[1];

function snapshot(directory) {
  return fs
    .readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .sort()
    .map((file) => `${file} ${createHash("sha256").update(fs.readFileSync(file)).digest("hex")}`);
}

/** Runs a snippet of the compiled modules inside the disposable profile. */
function inProfile(env, body) {
  const url = (name) => JSON.stringify(new URL(`file:///${path.join(root, "dist", "setup", name).replaceAll("\\", "/").replace(/^\//u, "")}`).href);
  const script = `
    const clients = await import(${url("clients.js")}); const files = await import(${url("files.js")});
    const paths = await import(${url("paths.js")}); const backend = await import(${url("backend.js")});
    const { Reporter } = await import(${url("report.js")}); const fs = await import("node:fs"); const path = await import("node:path");
    const report = new Reporter(false); console.log = () => {};
    const server = { command: "node", args: [paths.launcherPath()] };
    const out = await (async () => { ${body} })().catch((error) => ({ stop: error.code ?? error.message }));
    process.stdout.write(JSON.stringify(out ?? null));`;
  return JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script], { env, encoding: "utf8" }));
}

test("without an answer the command lists the vaults and changes nothing, nor does a dry run", (t) => {
  // The bundle is only present in a packaged copy.
  const { home, env } = profile(t);
  const before = snapshot(home);
  const first = run(env, "setup");
  assert.equal(result(first), "CHOOSE_VAULT");
  assert.match(first.stdout, /1\. .*Mes notes/u);
  const complete = fs.existsSync(path.join(root, "bridge-bundle", "bridge-bundle.json"));
  for (const choice of [["--vault", "1", "--writes", "on"], ["--practice"]]) {
    assert.equal(result(run(env, "setup", ...choice, "--dry-run")), complete ? "DRY_RUN" : "PACKAGE_INCOMPLETE");
  }
  assert.deepEqual(snapshot(home), before);
});

test("connecting then disconnecting gives every configuration back byte for byte", (t) => {
  const { env, claude, codex } = profile(t);
  const before = [fs.readFileSync(claude, "utf8"), fs.readFileSync(codex, "utf8")];
  const connected = inProfile(env, `
    const records = [];
    for (const target of clients.detectClients()) await clients.connectClient(target, server, records, false, report);
    const once = records.map((record) => fs.readFileSync(record.file, "utf8"));
    const lost = [];
    for (const target of clients.detectClients()) await clients.connectClient(target, server, lost, false, report);
    const twice = records.map((record) => fs.readFileSync(record.file, "utf8"));
    for (const record of lost) clients.disconnectClient(record);
    return { once, twice };`);
  assert.deepEqual(connected.twice, connected.once, "a second run changes nothing, and finds its own entries again");
  assert.ok(connected.once[0].includes('"autre": { "command": "x", "args": ["é"] }'), "the neighbour keeps its bytes");
  assert.deepEqual(Object.keys(JSON.parse(connected.once[0]).mcpServers), ["autre", "optimike-obsidian"]);
  assert.ok(connected.once[1].startsWith(before[1]), "every Codex byte stays in place");
  assert.deepEqual([fs.readFileSync(claude, "utf8"), fs.readFileSync(codex, "utf8")], before);
});

test("a configuration that cannot be edited safely is left untouched", (t) => {
  const cases = [
    ["claude", '{ "mcpServers": { ', "CONFIG_INVALID"],
    ["claude", '{ "mcpServers": { "optimike-obsidian": { "command": "mine" } } }', "EXISTING_ENTRY"],
    ["codex", 'mcp_servers = { a = { command = "x" } }\n', "CONFIG_UNSUPPORTED"],
    ["codex", '[mcp_servers."optimike-obsidian"]\ncommand = "mine"\n', "EXISTING_ENTRY"],
  ];
  for (const [name, text, code] of cases) {
    const own = profile(t);
    fs.writeFileSync(own[name], text);
    const outcome = inProfile(own.env, `
      const target = clients.detectClients().find((candidate) => candidate.file === ${JSON.stringify(own[name])});
      await clients.connectClient(target, server, [], false, report);`);
    assert.equal(outcome.stop, code);
    assert.equal(fs.readFileSync(own[name], "utf8"), text);
  }
});

test("a replaced manual entry comes back on uninstall, and an entry rewritten by the user stays", (t) => {
  const { env, claude } = profile(t);
  const mine = { command: "mine" };
  fs.writeFileSync(claude, JSON.stringify({ mcpServers: { "optimike-obsidian": mine } }));
  const entry = () => JSON.parse(fs.readFileSync(claude, "utf8")).mcpServers["optimike-obsidian"];
  const connect = `const records = []; await clients.connectClient({ id: "claude-code", file: ${JSON.stringify(claude)} }, server, records, true, report);`;
  inProfile(env, `${connect} clients.disconnectClient(records[0]);`);
  assert.deepEqual(entry(), mine);
  inProfile(env, `${connect} fs.writeFileSync(${JSON.stringify(claude)}, JSON.stringify({ mcpServers: { "optimike-obsidian": { command: "newer" } } })); clients.disconnectClient(records[0]);`);
  assert.deepEqual(entry(), { command: "newer" });
});

test("the key of Local REST API stays in its own file, and its settings come back", (t) => {
  const { home, vault, env } = profile(t);
  const file = path.join(vault, ".obsidian", "plugins", "obsidian-local-rest-api", "data.json");
  const before = '{\n  "apiKey": "clé-secrète-de-test",\n  "port": 27124,\n  "autre": [1, 2]\n}';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, before);
  fs.writeFileSync(path.join(path.dirname(file), "manifest.json"), '{"version":"5.6.0"}');
  const bundle = path.join(home, "paquet", "bridge-bundle", "bridge-bundle.json");
  fs.mkdirSync(path.dirname(bundle), { recursive: true });
  fs.writeFileSync(bundle, '{"bundle":{"version":"0","sourceCommit":"0"},"bridges":[]}');
  const url = (name) => JSON.stringify(new URL(`file:///${path.join(root, "dist", "setup", name).replaceAll("\\", "/").replace(/^\//u, "")}`).href);
  const outcome = inProfile(env, `
    const { planVault } = await import(${url("plugins.js")}); const { readLocalRest } = await import(${url("localRest.js")});
    const record = { path: ${JSON.stringify(vault)}, practice: false, enabled: [], created: [] };
    for (const change of await planVault(${JSON.stringify(path.join(home, "paquet"))}, record, undefined)) await change.run();
    const { key, http } = readLocalRest(record.path);
    return { kept: key === "clé-secrète-de-test", http, before: record.localRestBefore, again: (await planVault(${JSON.stringify(path.join(home, "paquet"))}, record, undefined)).length };`);
  assert.deepEqual([outcome.kept, outcome.http, outcome.again, outcome.before.enableInsecureServer], [true, true, 0, null]);
  const holders = snapshot(home).map((line) => line.replace(/ [0-9a-f]{64}$/u, "")).filter((name) => fs.readFileSync(name, "utf8").includes("clé-secrète-de-test"));
  assert.deepEqual(holders, [file]);
});

test("text added after the Codex block survives its removal on its own line", (t) => {
  const { env, codex } = profile(t);
  inProfile(env, `const records = []; await clients.connectClient({ id: "codex", file: ${JSON.stringify(codex)} }, server, records, false, report);
    fs.appendFileSync(${JSON.stringify(codex)}, "[profiles.a]\\r\\nx = 1\\r\\n"); clients.disconnectClient(records[0]);`);
  assert.match(fs.readFileSync(codex, "utf8"), /command = "x"\r?\n\[profiles\.a\]\r\nx = 1\r\n$/u);
});

test("a process that is not ours is never stopped, even when it holds the port and the recorded PID", async (t) => {
  const { env } = profile(t);
  const other = spawn(process.execPath, ["-e", 'const s=require("net").createServer().listen(0,"127.0.0.1",()=>console.log(s.address().port))'], { stdio: ["ignore", "pipe", "ignore"] });
  t.after(() => other.kill());
  const port = Number(await new Promise((resolve) => other.stdout.once("data", (data) => resolve(String(data)))));
  const outcome = inProfile(env, `
    fs.mkdirSync(paths.installRoot(), { recursive: true });
    fs.writeFileSync(path.join(paths.installRoot(), "backend.json"), JSON.stringify({ pid: ${other.pid} }));
    await backend.stopBackend(${port});`);
  assert.equal(outcome.stop, "SERVER_STILL_RUNNING");
  assert.equal(other.exitCode, null);
});

test("a session opened before an update starts the current server, with the settings on disk", async (t) => {
  const { home, env } = profile(t);
  const marker = path.join(home, "started.json");
  const entry = path.join(home, "server.mjs");
  fs.writeFileSync(entry, `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify(process.argv[1]));`);
  const proxy = spawnSync(process.execPath, [path.join(root, "dist", "stdio-proxy.js")], {
    env: { ...env, MCP_BACKEND_ENTRY: entry, MCP_HTTP_PORT: "3199", MCP_PROXY_START_TIMEOUT_MS: "3000", OBSIDIAN_API_KEY: "test", OBSIDIAN_VAULT: home },
    input: `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } })}\n`,
    encoding: "utf8",
    timeout: 20_000,
  });
  assert.ok(fs.existsSync(marker), proxy.stderr.slice(-500));
  const vault = path.join(home, "Mes notes");
  const rest = path.join(vault, ".obsidian", "plugins", "obsidian-local-rest-api", "data.json");
  fs.mkdirSync(path.dirname(rest), { recursive: true });
  fs.writeFileSync(rest, JSON.stringify({ apiKey: "k", enableInsecureServer: true, insecurePort: 27199 }));
  const mode = inProfile({ ...env, MCP_WRITE_MODE: "guarded" }, `
    const { serverEnvironment } = await import(${JSON.stringify(new URL(`file:///${path.join(root, "dist", "setup", "launch.js").replaceAll("\\", "/").replace(/^\//u, "")}`).href)});
    return serverEnvironment({ vault: ${JSON.stringify(vault)}, writeMode: "readonly", backendPort: 3199 }).MCP_WRITE_MODE;`);
  assert.equal(mode, "readonly");
});
