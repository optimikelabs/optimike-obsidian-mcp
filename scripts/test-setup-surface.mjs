// The server started by the installer's own launcher: which tools an AI reaches, and what it reads when one is refused.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BRIDGE = JSON.parse(fs.readFileSync(path.join(root, "plugins", "obsidian-atomic-write-bridge", "manifest.json"), "utf8")).version;
const module = (name) => JSON.stringify(pathToFileURL(path.join(root, "dist", name)).href);
const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
const freePort = async () => { const server = net.createServer(); const port = await listen(server); await new Promise((resolve) => server.close(resolve)); return port; };
const names = async (client) => (await client.listTools()).tools.map((tool) => tool.name).sort();
const refusal = async (client, name, args) => {
  const answer = await client.callTool({ name, arguments: args }).catch((error) => ({ isError: true, content: [{ text: JSON.stringify({ error: { message: error.message } }) }] }));
  assert.equal(answer.isError, true, name);
  return JSON.parse(answer.content[0].text).error;
};

/** An installed server in a disposable profile, an Obsidian that refuses, and an AI application with a hostile environment. */
async function installed(t, writeMode, extraEnv = {}) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "optimike surface é-")));
  const seen = [];
  const obsidian = http.createServer((request, response) => {
    seen.push(`${request.method} ${request.url}`);
    request.resume().on("end", () => {
      const send = (code, body) => response.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(body));
      if (request.url.includes("/native-note-move/")) return send(400, { ok: false, contractVersion: 1, retryable: false, error: { code: "native_move_rejected", reasonCode: "native_moves_disabled", message: "refused" } });
      if (request.url.endsWith("/obsidian-atomic-write-bridge/status")) return send(200, { ok: true, contractVersion: 1, plugin: { id: "obsidian-atomic-write-bridge", version: BRIDGE }, backend: { kind: "obsidian-vault-process", bindingFingerprint: "a".repeat(64), atomicCas: true, writeEnabled: true }, nativeMove: { supported: true, enabled: false } });
      send(200, { authenticated: true, ok: true });
    });
  });
  const restPort = await listen(obsidian);
  const vault = path.join(home, "Mes notes");
  const rest = path.join(vault, ".obsidian", "plugins", "obsidian-local-rest-api", "data.json");
  fs.mkdirSync(path.dirname(rest), { recursive: true });
  fs.writeFileSync(path.join(vault, "A.md"), "a\n");
  fs.mkdirSync(path.join(vault, "Privé"));
  fs.writeFileSync(rest, JSON.stringify({ apiKey: "key", enableInsecureServer: true, insecurePort: restPort }));
  const env = { ...process.env, HOME: home, USERPROFILE: home, APPDATA: path.join(home, "AppData", "Roaming"), LOCALAPPDATA: path.join(home, "AppData", "Local"), MCP_LOG_LEVEL: "error", SEMANTIC_SEARCH_PREWARM: "false", ...extraEnv };
  for (const name of ["XDG_STATE_HOME", "MCP_BACKEND_ENTRY", "NODE_OPTIONS"]) if (!(name in extraEnv)) delete env[name];
  const backendPort = await freePort();
  const launcher = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", `
    const { writeState } = await import(${module("setup/state.js")}); const paths = await import(${module("setup/paths.js")});
    const fs = await import("node:fs"); fs.mkdirSync(paths.installRoot(), { recursive: true });
    const starter = (run) => 'import { launch, launchServer } from ' + ${JSON.stringify(module("setup/launch.js"))} + '; import { readState } from ' + ${JSON.stringify(module("setup/state.js"))} + '; await ' + run + '(readState());';
    fs.writeFileSync(paths.launcherPath(), starter("launch")); fs.writeFileSync(paths.serverEntryPath(), starter("launchServer"));
    writeState({ schemaVersion: 1, stateBase: paths.stateBase(), current: { version: "0", directory: ${JSON.stringify(root)}, integrity: "", source: "" }, vault: ${JSON.stringify(vault)}, writeMode: ${JSON.stringify(writeMode)}, backendPort: ${backendPort}, vaults: [], clients: [] });
    process.stdout.write(JSON.stringify(paths.launcherPath()));`], { env, encoding: "utf8" }));
  const clients = [];
  const connect = async (transport) => { const client = new Client({ name: "setup-surface", version: "1" }); await client.connect(transport); clients.push(client); return client; };
  t.after(async () => {
    for (const client of clients) await client.close().catch(() => undefined);
    try { process.kill(JSON.parse(fs.readFileSync(path.join(path.dirname(launcher), "backend.json"), "utf8")).pid); } catch { /* never started */ }
    obsidian.closeAllConnections();
    await new Promise((resolve) => obsidian.close(resolve));
    await new Promise((resolve) => setTimeout(resolve, 500));
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });
  const ai = await connect(new StdioClientTransport({ command: process.execPath, args: [launcher], env, stderr: "ignore" }));
  return { ai, seen, home, launcher, connect, env, direct: (address) => connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${backendPort}${address}`))) };
}

test("stopping a server that an AI application is using: never called stopped while it lives, and the application goes on", async (t) => {
  const { ai, home, launcher, env } = await installed(t, "readonly");
  const root_ = path.dirname(launcher);
  const pid = () => JSON.parse(fs.readFileSync(path.join(root_, "backend.json"), "utf8")).pid;
  const alive = (id) => { try { process.kill(id, 0); return true; } catch { return false; } };
  const old = pid();
  assert.ok(alive(old));
  const { backendPort } = JSON.parse(fs.readFileSync(path.join(root_, "install.json"), "utf8"));
  const outcome = await new Promise((resolve, reject) => execFile(process.execPath, ["--input-type=module", "-e", `
    const { stopBackend } = await import(${module("setup/backend.js")});
    process.stdout.write(await stopBackend(${backendPort}).then(() => "stopped", (error) => error.code));`], { env, cwd: home, encoding: "utf8" }, (error, stdout) => error ? reject(error) : resolve(stdout)));
  t.diagnostic(`${process.platform}: ${outcome}`);
  assert.equal(outcome, alive(old) ? "SERVER_STILL_RUNNING" : "stopped");
  assert.equal((await ai.callTool({ name: "obsidian_runtime_status", arguments: {} })).isError ?? false, false);
  assert.notEqual(pid(), old);
});

for (const during of [true, false]) test(`a request sent ${during ? "while the installer removes the server" : "after the removal"}: the AI is told within seconds, and no server comes back`, { timeout: 60_000 }, async (t) => {
  const { ai, launcher, env } = await installed(t, "readonly");
  const { backendPort } = JSON.parse(fs.readFileSync(path.join(path.dirname(launcher), "install.json"), "utf8"));
  const ask = async () => {
    const from = Date.now();
    const said = await ai.callTool({ name: "obsidian_runtime_status", arguments: {} }, undefined, { timeout: 8_000 }).then(() => "answered", (error) => error.message);
    return { said, ms: Date.now() - from };
  };
  // Like a server that finishes what it was asked before it leaves: 3 seconds between the closed port and the end of the removal.
  const removal = new Promise((resolve, reject) => execFile(process.execPath, ["--input-type=module", "-e", `
    const kill = process.kill.bind(process); let until = 0;
    process.kill = (pid, signal) => { if (signal === "SIGTERM") { until = Date.now() + 3000; return kill(pid, signal); } return Date.now() < until ? true : kill(pid, signal); };
    await (await import(${module("setup/setup.js")})).uninstall({ waitSeconds: 0 });`], { env, encoding: "utf8" }, (error, stdout) => error ? reject(error) : resolve(stdout)));
  let removed = false;
  void removal.finally(() => { removed = true; }).catch(() => undefined);
  const answers = [], started = new Set();
  t.after(() => { for (const id of started) try { process.kill(id); } catch { /* gone */ } });
  while (during && !removed) {
    answers.push(await ask());
    try { started.add(JSON.parse(fs.readFileSync(path.join(path.dirname(launcher), "backend.json"), "utf8")).pid); } catch { /* none running */ }
  }
  assert.match(await removal, /RESULT: UNINSTALLED/u);
  answers.push(await ask());
  t.diagnostic(JSON.stringify(answers.slice(-4)));
  const told = answers.filter(({ said }) => said !== "answered");
  assert.ok(told.length >= (during ? 2 : 1) && answers.at(-1).said !== "answered", "no answer from a removed server");
  // A request that reaches the server while it is stopping is refused by the server itself: it was not run either, and the next one says why.
  const stopping = (answer) => during && answer !== told.at(-1) && answer.said === "MCP error -32015: The service is temporarily unavailable. Retry later.";
  for (const answer of told) {
    const { said, ms } = answer;
    if (!stopping(answer)) assert.match(said, /was uninstalled from this computer.*not run.*restart this AI application/u);
    assert.ok(ms < 5_000, `${ms} ms`);
  }
  assert.equal(await fetch(`http://127.0.0.1:${backendPort}/healthz`).then(() => "a server is back", () => "nothing"), "nothing");
});

test("a removal that has begun: a server still starting leaves by itself, and a removal given up lets the AI go on", { timeout: 60_000 }, async (t) => {
  const { ai, launcher, env } = await installed(t, "readonly");
  const install = path.dirname(launcher), file = path.join(install, "install.json"), state = fs.readFileSync(file, "utf8");
  const pid = JSON.parse(fs.readFileSync(path.join(install, "backend.json"), "utf8")).pid;
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(state), uninstalling: true }));
  process.kill(pid);
  const late = await new Promise((resolve) => execFile(process.execPath, [path.join(install, "server.mjs")], { env: { ...env, MCP_TRANSPORT_TYPE: "http" }, timeout: 30_000 }, (error) => resolve(error ? error.signal ?? error.code : 0)));
  assert.equal(late, 0);
  await assert.rejects(ai.callTool({ name: "obsidian_runtime_status", arguments: {} }), /was uninstalled from this computer/u);
  fs.writeFileSync(file, state);
  assert.equal((await ai.callTool({ name: "obsidian_runtime_status", arguments: {} })).isError ?? false, false);
});

const WITHOUT_SWITCH = ["obsidian_delete_note", "obsidian_update_note", "obsidian_search_replace", "obsidian_manage_frontmatter", "obsidian_manage_tags", "bases_create", "bases_upsert_config", "bases_upsert_rows", "asset_import_apply"];
const HOSTILE = { MCP_TOOL_PROFILE: "full", MCP_TOOL_ALLOWLIST: "obsidian_delete_note,obsidian_update_note", MCP_WRITE_MODE: "full" };

test("an installed server offers the standard tools only, by its launcher and by any address, and says so", async (t) => {
  const { ai, direct } = await installed(t, "guarded", HOSTILE);
  const offered = await names(ai);
  assert.ok(offered.includes("obsidian_note_move_plan") && offered.includes("obsidian_read_note"), offered.join(" "));
  assert.deepEqual(offered.filter((name) => WITHOUT_SWITCH.includes(name)), []);
  const all = await direct("/mcp/full");
  assert.deepEqual(await names(all), offered);
  for (const client of [ai, all]) for (const name of ["obsidian_delete_note", "obsidian_update_note"]) {
    assert.match((await refusal(client, name, { filePath: "A.md" })).message, /not part of this installation.*Nothing was changed/u);
  }
});

for (const [variable, value] of [
  ["MCP_AUTH_MODE", "none"], ["MCP_AUTH_MODE", "jwt"], ["NODE_ENV", "production"], ["MCP_AUTH_SECRET_KEY", "x".repeat(40)],
  ["MCP_AUTH_JWT_AUDIENCE", "another-server"], ["OAUTH_ALLOWED_SUBJECTS", "someone"],
]) test(`${variable}=${value.slice(0, 14)} inherited from the application neither stops nor opens the installed server, and a folder closed there stays closed`, { timeout: 90_000 }, async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "optimike-surface-env-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const hook = path.join(directory, "hook.mjs");
  fs.writeFileSync(hook, `import fs from "node:fs"; import { registerHooks } from "node:module";
    registerHooks({ load(url, context, next) { const name = /\\/dist\\/(index|stdio-proxy)\\.js$/u.exec(url)?.[1];
      if (name) fs.writeFileSync(${JSON.stringify(directory)} + "/" + name + ".json", JSON.stringify([process.env[${JSON.stringify(variable)}] ?? null, process.env.OBSIDIAN_DENIED_FOLDERS ?? null]));
      return next(url, context); } });`);
  const { ai, launcher } = await installed(t, "readonly", { NODE_OPTIONS: `--import=${pathToFileURL(hook).href}`, [variable]: value, OBSIDIAN_DENIED_FOLDERS: "Privé" });
  assert.equal((await ai.callTool({ name: "obsidian_runtime_status", arguments: {} })).isError ?? false, false);
  for (const name of ["index", "stdio-proxy"]) assert.deepEqual(JSON.parse(fs.readFileSync(path.join(directory, `${name}.json`), "utf8")), [null, '["Privé"]'], name);
  // Still this computer only, and still closed to a web page opened in its browser.
  const { backendPort } = JSON.parse(fs.readFileSync(path.join(path.dirname(launcher), "install.json"), "utf8"));
  const reached = (host) => new Promise((resolve) => { const socket = net.connect({ host, port: backendPort }, () => { socket.destroy(); resolve(true); }); socket.setTimeout(3000, () => { socket.destroy(); resolve(false); }); socket.on("error", () => resolve(false)); });
  assert.equal(await reached("127.0.0.1"), true);
  const others = Object.values(os.networkInterfaces()).flat().filter(({ internal, scopeid }) => !internal && !scopeid);
  assert.deepEqual((await Promise.all(others.map(({ address }) => reached(address)))).filter(Boolean), [], "another address of this computer answers");
  const page = await fetch(`http://127.0.0.1:${backendPort}/mcp`, { method: "POST", headers: { origin: "https://example.invalid", "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
  assert.equal(page.status, 403);
});

test("the list follows the standard profile of the installed version: a tool added there appears", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "optimike-surface-hook-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const hook = path.join(directory, "hook.mjs");
  fs.writeFileSync(hook, `import { registerHooks } from "node:module";
    registerHooks({ load(url, context, next) { const loaded = next(url, context);
      return url.endsWith("/toolSurfaceRegistry.js") ? { ...loaded, source: String(loaded.source).replace(/("obsidian_manage_tags",\\s*)"metadata\\.direct\\.tags"/u, '$1"metadata.direct.frontmatter"') } : loaded; } });`);
  const { ai } = await installed(t, "guarded", { NODE_OPTIONS: `--import=${pathToFileURL(hook).href}` });
  assert.ok((await names(ai)).includes("obsidian_manage_tags"));
});

test("an installed server offers exactly the standard tools of an ordinary live server: a new condition in the profile cannot hide one", async (t) => {
  const { ai, connect, env, home, launcher } = await installed(t, "full");
  const port = await freePort();
  const record = path.join(home, "ordinary.json");
  const { vault } = JSON.parse(fs.readFileSync(path.join(path.dirname(launcher), "install.json"), "utf8"));
  const rest = JSON.parse(fs.readFileSync(path.join(vault, ".obsidian", "plugins", "obsidian-local-rest-api", "data.json"), "utf8"));
  const ordinary = await connect(new StdioClientTransport({ command: process.execPath, args: [path.join(root, "dist", "stdio-proxy.js"), "--tool-profile", "standard"], cwd: home, stderr: "ignore", env: {
    ...env, OBSIDIAN_VAULT: vault, OBSIDIAN_RUNTIME_MODE: "live", OBSIDIAN_BASE_URL: `http://127.0.0.1:${rest.insecurePort}`, OBSIDIAN_API_KEY: rest.apiKey, OBSIDIAN_SHARED_CACHE_DB_PATH: path.join(home, "ordinary.sqlite"),
    MCP_WRITE_MODE: "full", MCP_HTTP_PORT: String(port), MCP_BACKEND_PID_FILE: record, MCP_PROXY_START_TIMEOUT_MS: "120000" } }));
  const [expected, offered] = [await names(ordinary), await names(ai)];
  await ordinary.close();
  const { pid } = JSON.parse(fs.readFileSync(record, "utf8"));
  process.kill(pid);
  for (let count = 0; count < 100; count += 1) { try { process.kill(pid, 0); } catch { break; } await new Promise((resolve) => setTimeout(resolve, 100)); }
  assert.ok(expected.length > 20);
  assert.deepEqual(offered, expected);
});

test("a move refused by its switch: the AI reads the setting, in English and French, where it is, and that the note did not move", async (t) => {
  const { ai, seen } = await installed(t, "full");
  const error = await refusal(ai, "obsidian_note_move_plan", { sourcePath: "A.md", destinationPath: "B.md", idempotencyKey: "one" });
  const text = JSON.stringify(error);
  assert.match(text, /Moving and renaming notes is turned off in Obsidian\..*Nothing was changed\./u, `${text} ${seen.join(", ")}`);
  assert.match(text, /Settings → Community plugins → Optimike Atomic Write Bridge .*“Allow note moves and renames”/u);
  assert.match(text, /Paramètres → Modules complémentaires → Optimike Atomic Write Bridge.*“Autoriser les déplacements natifs gouvernés”/u);
  assert.match(text, /ask_person/u);
});
