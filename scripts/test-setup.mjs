import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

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
    const vault = ${JSON.stringify(path.join(env.HOME, "Mes notes"))};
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
    for (const target of clients.detectClients()) await clients.connectClient(target, server, vault, records, false, report);
    const once = records.map((record) => fs.readFileSync(record.file, "utf8"));
    const lost = [];
    for (const target of clients.detectClients()) await clients.connectClient(target, server, vault, lost, false, report);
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
      await clients.connectClient(target, server, vault, [], false, report);`);
    assert.equal(outcome.stop, code);
    assert.equal(fs.readFileSync(own[name], "utf8"), text);
  }
});

test("a replaced manual entry comes back on uninstall, and an entry rewritten by the user stays", (t) => {
  const { env, claude } = profile(t);
  const mine = { command: "mine" };
  fs.writeFileSync(claude, JSON.stringify({ mcpServers: { "optimike-obsidian": mine } }));
  const entry = () => JSON.parse(fs.readFileSync(claude, "utf8")).mcpServers["optimike-obsidian"];
  const connect = `const records = []; await clients.connectClient({ id: "claude-code", file: ${JSON.stringify(claude)} }, server, vault, records, true, report);`;
  inProfile(env, `${connect} clients.disconnectClient(records[0]);`);
  assert.deepEqual(entry(), mine);
  inProfile(env, `${connect} fs.writeFileSync(${JSON.stringify(claude)}, JSON.stringify({ mcpServers: { "optimike-obsidian": { command: "newer" } } })); clients.disconnectClient(records[0]);`);
  assert.deepEqual(entry(), { command: "newer" });
});

test("a server set by hand for another vault stays; when its name is taken, the loss is said before anything changes", (t) => {
  const { home, env, claude, codex } = profile(t);
  const other = path.join(home, "Archives");
  const [GUIDE, README] = ["optimike-obsidian", "optimike-obsidian-mcp-stdio"];
  const entry = (folder) => ({ command: "node", args: ["C:/outils/stdio-proxy.js"], env: { ...(folder !== undefined && { OBSIDIAN_VAULT: folder }) } });
  const block = (name, folder) => `\n[mcp_servers.${name}]\ncommand = "node"\n\n[mcp_servers.${name}.env]\nOBSIDIAN_VAULT = ${JSON.stringify(folder)}\n`;
  const empty = [fs.readFileSync(claude, "utf8"), fs.readFileSync(codex, "utf8")];
  const set = (servers, toml = "") => { fs.writeFileSync(claude, JSON.stringify({ mcpServers: servers })); fs.writeFileSync(codex, empty[1] + toml); };
  const stopped = (...args) => { const before = snapshot(home), outcome = run(env, "setup", "--vault", "1", ...args); assert.deepEqual(snapshot(home), before); return [result(outcome) === "EXISTING_ENTRY", outcome.stdout.includes(other) && /no longer reaches/u.test(outcome.stdout)]; };

  set({ [README]: entry(other) }, block(README, other));
  assert.deepEqual(stopped("--dry-run"), [false, false], "the other name, the other vault: not in the way");
  for (const [servers, toml, lost] of [[{ [GUIDE]: entry(other) }, "", true], [{}, block(GUIDE, other), true], [{ [GUIDE]: entry() }, "", false], [{ [README]: entry("") }, "", false], [{ [README]: entry(env.HOME + "/Mes notes") }, "", false], [{}, block(README, path.join(home, "Mes notes")), false]]) {
    set(servers, toml);
    assert.deepEqual(stopped(), [true, lost], JSON.stringify([servers, toml]));
  }

  // Replaced, then removed: what was replaced comes back, and nothing the person removed meanwhile.
  const file = JSON.stringify(claude);
  const connect = (replace) => `await clients.connectClient({ id: "claude-code", file: ${file} }, server, vault, records, ${replace}, report);`;
  const names = `Object.keys(JSON.parse(fs.readFileSync(${file}, "utf8")).mcpServers)`;
  const mine = { [GUIDE]: entry(other), [README]: entry(other) };
  set(mine);
  const seen = inProfile(env, `const records = []; ${connect(true)} const kept = ${names};
    files.editFile(${file}, undefined, (text) => files.setJson(text, ${file}, ["mcpServers", "${README}"], undefined)); clients.disconnectClient(records[0]); return kept;`);
  assert.deepEqual(seen, [GUIDE, README]);
  assert.deepEqual(JSON.parse(fs.readFileSync(claude, "utf8")).mcpServers, { [GUIDE]: mine[GUIDE] });
  // Two replacements, one after the other: both come back.
  set({ [GUIDE]: entry() });
  inProfile(env, `const records = []; ${connect(true)} files.editFile(${file}, undefined, (text) => files.setJson(text, ${file}, ["mcpServers", "${README}"], ${JSON.stringify(entry())})); ${connect(true)} clients.disconnectClient(records[0]);`);
  assert.deepEqual(JSON.parse(fs.readFileSync(claude, "utf8")).mcpServers, { [GUIDE]: entry(), [README]: entry() });
  // Codex reads two different tables: both stay.
  set({}, block(README, other));
  inProfile(env, `const records = []; await clients.connectClient({ id: "codex", file: ${JSON.stringify(codex)} }, server, vault, records, false, report);`);
  assert.ok(fs.readFileSync(codex, "utf8").startsWith(empty[1] + block(README, other)));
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

test("the way back from --replace is saved before the entry changes", (t) => {
  const { env, claude } = profile(t);
  const original = JSON.stringify({ mcpServers: { "optimike-obsidian": { command: "mine" } } });
  fs.writeFileSync(claude, original);
  const cut = inProfile(env, `
    const records = []; const file = ${JSON.stringify(claude)}; let saved; let untouched;
    const save = () => { saved ??= JSON.stringify(records); untouched ??= fs.readFileSync(file, "utf8"); };
    await clients.connectClient({ id: "claude-code", file }, server, vault, records, true, report, save);
    // The run stops here: only what was saved before the change is left.
    clients.disconnectClient(JSON.parse(saved)[0]);
    return { untouched };`);
  assert.equal(cut.untouched, original);
  assert.deepEqual(JSON.parse(fs.readFileSync(claude, "utf8")), JSON.parse(original));
});

test("help is printed, with or without a command, and starts nothing", (t) => {
  const { home, env } = profile(t);
  const before = snapshot(home);
  for (const args of [["--help"], ["-h"], ["help"], ["setup", "--help"]]) {
    const shown = run(env, ...args);
    assert.deepEqual([shown.status, shown.stdout.startsWith("Usage: ")], [0, true], args.join(" "));
  }
  assert.deepEqual(snapshot(home), before);
});

test("npm missing beside Node.js is said as such, not as a network problem", (t) => {
  const { home, env } = profile(t);
  const alone = path.join(home, "node alone");
  fs.mkdirSync(alone);
  fs.writeFileSync(path.join(alone, "node.exe"), "");
  const versions = JSON.stringify(pathToFileURL(path.join(root, "dist", "setup", "versions.js")).href);
  const body = `process.execPath = ${JSON.stringify(path.join(alone, "node.exe"))}; await (await import(${versions})).installVersion();`;
  assert.deepEqual(inProfile({ ...env, npm_execpath: "", PATH: alone, Path: alone }, body), { stop: "NPM_NOT_FOUND" });
});

test("text added after the Codex block survives its removal on its own line", (t) => {
  const { env, codex } = profile(t);
  inProfile(env, `const records = []; await clients.connectClient({ id: "codex", file: ${JSON.stringify(codex)} }, server, vault, records, false, report);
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
  assert.equal(outcome?.stop, undefined, "nothing of ours is left on this port");
  assert.equal(other.exitCode, null);
});

test("a server that closed its port is not stopped until its process is gone: it is asked once, and never forced", (t) => {
  const { env } = profile(t);
  const outcome = inProfile(env, `
    const { spawn } = await import("node:child_process"); const { portAnswers } = await import(${JSON.stringify(new URL(`file:///${path.join(root, "dist", "setup", "ports.js").replaceAll("\\", "/").replace(/^\//u, "")}`).href)});
    fs.mkdirSync(paths.installRoot(), { recursive: true });
    const file = (name) => path.join(paths.installRoot(), name); const kill = process.kill.bind(process); let asked = 0;
    // Like a server with an open connection: the port closes at once, the process stays until "leave" exists. Windows has no such signal.
    const noted = [], started = []; let leaves = false; // some time after it was asked
    process.kill = (pid, signal) => signal === "SIGTERM" ? (asked += 1, noted.push(JSON.parse(fs.readFileSync(file("backend-stopping.json"), "utf8")).pid === pid), fs.writeFileSync(file("asked"), ""), leaves && setTimeout(() => fs.writeFileSync(file("leave"), ""), 1500), true) : kill(pid, signal);
    // running() asks the system: on a busy computer Node announces the end of a child some time after it is gone.
    const start = async () => {
      for (const name of ["asked", "leave"]) fs.rmSync(file(name), { force: true });
      const child = spawn(process.execPath, ["-e", 'const fs=require("fs"),s=require("net").createServer().listen(0,"127.0.0.1",()=>console.log(s.address().port));setInterval(()=>{if(fs.existsSync(process.argv[2]+"/asked"))s.close();if(fs.existsSync(process.argv[2]+"/leave"))process.exit()},50)', paths.serverEntryPath(), paths.installRoot()], { stdio: ["ignore", "pipe", "ignore"] });
      started.push(child);
      const port = Number(await new Promise((resolve) => child.stdout.once("data", (data) => resolve(String(data)))));
      fs.writeFileSync(file("backend.json"), JSON.stringify({ pid: child.pid }));
      return { port, pid: child.pid, running: () => { try { return kill(child.pid, 0); } catch { return false; } } };
    };
    // When a check fails, the servers left must not keep the test waiting.
    try {
    const held = await start(); const seen = [];
    for (let count = 0; count < 2; count += 1) seen.push(await backend.stopBackend(held.port, 1).then(() => "stopped", (error) => error.code + " " + /quit every AI application/u.test(error.next)), await portAnswers(held.port), held.running(), asked);
    fs.writeFileSync(file("leave"), "");
    seen.push(await backend.stopBackend(held.port, 5).then(() => "stopped"), held.running(), asked);
    const slow = await start(); leaves = true;
    seen.push(await backend.stopBackend(slow.port, 10).then(() => "stopped"), slow.running(), asked);
    // Asked to stop by something else, then an installer that died before it asked.
    const closing = await start(); fs.writeFileSync(file("asked"), "");
    while (await portAnswers(closing.port)) await new Promise((resolve) => setTimeout(resolve, 50));
    seen.push(await backend.stopBackend(closing.port, 1).then(() => "stopped", (error) => error.code), closing.running(), asked);
    fs.writeFileSync(file("leave"), ""); seen.push(await backend.stopBackend(closing.port, 5).then(() => "stopped"), closing.running());
    const cut = await start(); fs.writeFileSync(file("backend-stopping.json"), JSON.stringify({ pid: cut.pid })); fs.rmSync(file("backend.json"));
    seen.push(await backend.stopBackend(cut.port, 15).then(() => "stopped"), cut.running(), asked);
    return { noted, seen, left: fs.readdirSync(paths.installRoot()).filter((name) => name.startsWith("backend")) };
    } finally { for (const child of started) child.kill("SIGKILL"); }`);
  assert.deepEqual(outcome, { noted: [true, true, true], left: [], seen: [
    "SERVER_STILL_RUNNING true", false, true, 1,
    "SERVER_STILL_RUNNING true", false, true, 1,
    "stopped", false, 1,
    "stopped", false, 2,
    "SERVER_STILL_RUNNING", true, 2, "stopped", false,
    "stopped", false, 3,
  ] });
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
    return serverEnvironment({ vault: ${JSON.stringify(vault)}, writeMode: "readonly", backendPort: 3199, vaults: [] }).MCP_WRITE_MODE;`);
  assert.equal(mode, "readonly");
});

const manifests = (vault) => {
  const plugins = path.join(vault, ".obsidian", "plugins");
  for (const [id, version] of [["obsidian-local-rest-api", "5.6.0"], ["obsidian-atomic-write-bridge", "0.10.0"]]) {
    fs.mkdirSync(path.join(plugins, id), { recursive: true });
    fs.writeFileSync(path.join(plugins, id, "manifest.json"), JSON.stringify({ id, version }));
  }
  return plugins;
};
const emptyPackage = (home) => {
  const bundle = path.join(home, "paquet", "bridge-bundle", "bridge-bundle.json");
  fs.mkdirSync(path.dirname(bundle), { recursive: true });
  fs.writeFileSync(bundle, '{"bundle":{"version":"0","sourceCommit":"0"},"bridges":[]}');
  return path.join(home, "paquet");
};
const pluginsModule = JSON.stringify(new URL(`file:///${path.join(root, "dist", "setup", "plugins.js").replaceAll("\\", "/").replace(/^\//u, "")}`).href);

test("a manual Codex entry stops setup in every TOML spelling, before anything changes", (t) => {
  for (const text of [
    '[mcp_servers]\noptimike-obsidian = { command = "mine" }\n',
    '[mcp_servers]\noptimike-obsidian.command = "mine"\n',
    'mcp_servers.optimike-obsidian.command = "mine"\n',
    '["mcp_servers"."optimike-obsidian"]\ncommand = "mine"\n',
    '[mcp_servers.optimike-obsidian-mcp-stdio]\ncommand = "node"\n',
  ]) {
    const { home, env, codex } = profile(t);
    fs.writeFileSync(codex, text);
    const before = snapshot(home);
    assert.equal(result(run(env, "setup", "--vault", "1")), "EXISTING_ENTRY", text);
    assert.deepEqual(snapshot(home), before);
  }
});

test("another program's write during the flush is kept, and a full disk leaves no copy", (t) => {
  const { home, env, claude } = profile(t);
  fs.writeFileSync(claude, '{"projects":{"/a":{"mcpServers":{}}}}');
  const original = fs.readFileSync(claude, "utf8");
  const file = JSON.stringify(claude);
  const outcome = inProfile(env, `
    const target = { id: "claude-code", file: ${file} }; const records = []; const flush = fs.default.fsyncSync; let once = true;
    await clients.connectClient(target, server, vault, records, false, report); clients.disconnectClient(records[0]);
    const back = fs.readFileSync(${file}, "utf8");
    fs.default.fsyncSync = (handle) => { flush(handle); if (once) { once = false; fs.writeFileSync(${file}, '{"theirs":1}'); } };
    files.editFile(${file}, undefined, (text) => files.setJson(text, ${file}, ["ours"], 1));
    const both = JSON.parse(fs.readFileSync(${file}, "utf8"));
    fs.default.fsyncSync = () => { throw Object.assign(new Error("full"), { code: "ENOSPC" }); };
    let stop; try { files.editFile(${file}, undefined, () => "{}"); } catch (error) { stop = error.code; }
    return { back, both, stop };`);
  assert.deepEqual(outcome, { back: original, both: { theirs: 1, ours: 1 }, stop: "ENOSPC" });
  assert.deepEqual(fs.readdirSync(home).filter((name) => name.includes(".optimike-")), []);
});

test("uninstall gives a manual installation its write switches back and keeps its old plugin files", (t) => {
  const { home, vault, env } = profile(t);
  const plugins = manifests(vault);
  const switches = path.join(plugins, "obsidian-atomic-write-bridge", "data.json");
  const enabled = path.join(vault, ".obsidian", "community-plugins.json");
  fs.writeFileSync(switches, '{"allowWrites":true}');
  const saved = inProfile(env, `
    const { planVault } = await import(${pluginsModule}); const installed = paths.installRoot();
    const record = { path: ${JSON.stringify(vault)}, practice: false, enabled: [], created: [] }; const seen = [];
    const changes = await planVault(${JSON.stringify(emptyPackage(home))}, record, true);
    fs.writeFileSync(${JSON.stringify(enabled)}, '["calendar","later"]');
    for (const change of changes) await change.run(() => seen.push(fs.readFileSync(${JSON.stringify(enabled)}, "utf8").includes("bases")));
    fs.mkdirSync(path.join(installed, "bridge-backups"), { recursive: true }); fs.writeFileSync(path.join(installed, "bridge-backups", "old.js"), "old");
    fs.writeFileSync(path.join(installed, "install.json"), JSON.stringify({ schemaVersion: 1, stateBase: "", current: { version: "0", directory: "x" }, vault: record.path, writeMode: "guarded", backendPort: 3198, vaults: [record], clients: [] }));
    return { seen, on: JSON.parse(fs.readFileSync(${JSON.stringify(switches)}, "utf8")) };`);
  assert.deepEqual(saved.on, { allowWrites: true, allowNoteCreates: true });
  assert.deepEqual(saved.seen, [false, false, true], "the record is saved before each change");
  assert.ok(JSON.parse(fs.readFileSync(enabled, "utf8")).includes("later"), "a plugin enabled meanwhile stays enabled");
  assert.equal(result(run(env, "uninstall")), "UNINSTALLED");
  assert.deepEqual(JSON.parse(fs.readFileSync(switches, "utf8")), { allowWrites: true });
  assert.deepEqual(JSON.parse(fs.readFileSync(enabled, "utf8")), ["calendar", "later"]);
  assert.ok(snapshot(home).some((line) => /bridge-backups-\d+.old\.js /u.test(line)));
});

test("one run at a time, and a lock left by a dead run does not block", (t) => {
  const { home, vault, env } = profile(t);
  const state = path.join(env.LOCALAPPDATA, "optimike-obsidian-mcp");
  fs.mkdirSync(state, { recursive: true });
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  fs.writeFileSync(path.join(state, "setup.lock"), String(process.pid));
  assert.equal(result(run(env, "setup")), "ALREADY_RUNNING");
  fs.writeFileSync(path.join(state, "setup.lock"), String(dead));
  assert.equal(result(run(env, "setup")), "CHOOSE_VAULT");
  const lock = path.join(manifests(vault), ".optimike-bridge-install.lock");
  fs.writeFileSync(lock, JSON.stringify({ schemaVersion: 1, transactionId: "11111111-1111-4111-8111-111111111111", pid: dead, startedAt: new Date().toISOString() }));
  inProfile(env, `const { installBridges } = await import(${pluginsModule}); await installBridges(${JSON.stringify(emptyPackage(home))}, ${JSON.stringify(vault)});`);
  assert.equal(fs.existsSync(lock), false);
});

test("a port held on every address is not free, and Homebrew's node@22 gets its stable path", (t) => {
  const { home, env } = profile(t);
  const node = path.join(fs.realpathSync(home), "Cellar", "node@22", "22.20.0", "bin", "node");
  fs.mkdirSync(path.dirname(node), { recursive: true });
  fs.writeFileSync(node, "");
  fs.mkdirSync(path.join(home, "opt"));
  fs.symlinkSync(path.join(home, "Cellar", "node@22", "22.20.0"), path.join(home, "opt", "node@22"), "junction");
  const outcome = inProfile(env, `
    const net = await import("node:net"); const { portIsFree } = await import(${pluginsModule.replace("plugins.js", "ports.js")});
    const other = net.createServer(); await new Promise((resolve) => other.listen(0, "0.0.0.0", resolve));
    const free = await portIsFree(other.address().port); other.close();
    Object.defineProperty(process, "execPath", { value: ${JSON.stringify(node)} });
    return { free, node: paths.stableNodePath() };`);
  assert.equal(outcome.free, false);
  if (process.platform !== "win32") assert.equal(outcome.node, path.join(fs.realpathSync(home), "opt", "node@22", "bin", "node"));
});

test("our own server is recognized under an accented path without a UTF-8 locale", async (t) => {
  const { env } = profile(t);
  for (const name of ["LANG", "LC_ALL", "LC_CTYPE"]) delete env[name];
  const taken = inProfile(env, `
    const { spawn } = await import("node:child_process"); const { once } = await import("node:events");
    fs.mkdirSync(paths.installRoot(), { recursive: true });
    fs.writeFileSync(paths.serverEntryPath(), 'import net from "node:net"; const s = net.createServer().listen(0, "127.0.0.1", () => console.log(s.address().port));');
    const ours = spawn(process.execPath, [paths.serverEntryPath()], { stdio: ["ignore", "pipe", "ignore"] });
    try { return await backend.portTakenByAnother(Number(String((await once(ours.stdout, "data"))[0]))); } finally { ours.kill(); }`);
  assert.equal(taken, false);
});
