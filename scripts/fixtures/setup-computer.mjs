/**
 * A disposable computer for the installer, with a stand-in for Obsidian.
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
import { fileURLToPath, pathToFileURL } from "node:url";
import { readWriteRequest } from "../../dist/setup/writeRequest.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const NAME = "optimike-obsidian-mcp";
export const WRITE = "obsidian-atomic-write-bridge";
const BRIDGES = ["optimike-operon-bridge", WRITE, "obsidian-bases-bridge"];
export const OPEN = '{"allowWrites":true,"allowNoteCreates":true}';
/** What sync or a copied vault brings: another computer's question, answered there. */
export const FOREIGN = "write-request-0123456789abcdef.json";
export const FOREIGN_ANSWER = JSON.stringify({ schemaVersion: 1, id: "theirs", place: "0".repeat(64), askedAt: Date.now(), answer: "allowed" });
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const json = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));

/** Speaks just enough MCP for the installer's own check. */
const SERVER = `import fs from "node:fs"; import path from "node:path"; import { createInterface } from "node:readline";
const version = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
if (fs.existsSync(new URL("../broken", import.meta.url))) { console.error("broken on purpose"); process.exit(1); }
const vault = process.env.OBSIDIAN_VAULT; let content = "";
// What Obsidian shows, beside the vault: late.json gives the time each note becomes visible, other vault answers instead of this one.
const beside = (name) => path.join(path.dirname(vault), name), shown = () => fs.existsSync(beside("other vault")) ? beside("other vault") : vault;
const late = () => fs.existsSync(beside("late.json")) ? JSON.parse(fs.readFileSync(beside("late.json"), "utf8")) : {};
const tools = {
  obsidian_runtime_status: () => ({ runtime: { packageVersion: version, configuration: { writeMode: process.env.MCP_WRITE_MODE } }, ...(process.env.OBSIDIAN_DENIED_FOLDERS && { deniedFolders: { closedFolderCount: JSON.parse(process.env.OBSIDIAN_DENIED_FOLDERS).length } }) }),
  obsidian_list_notes: () => ({ notes: fs.readdirSync(shown()).filter((name) => !name.startsWith(".") && !(late()[name] > Date.now())) }),
  obsidian_read_note: (args) => ({ content: fs.readFileSync(path.join(shown(), args.filePath), "utf8") }),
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

/** No program can choose the time a file reached the disk: with this, Note.md has been there for long. */
export function noteForLong(home, env) {
  const hook = path.join(home, "stat.mjs");
  fs.writeFileSync(hook, 'import fs from "node:fs"; const stat = fs.statSync; fs.statSync = (file, ...more) => { const found = stat(file, ...more); return found && String(file).endsWith("Note.md") ? Object.assign(found, { ctimeMs: 1, birthtimeMs: 1 }) : found; };');
  env.NODE_OPTIONS = `--import=${pathToFileURL(hook).href}`;
}

/** Not fs.cpSync: on Windows, Node 22 writes to a misspelled folder when the path holds an accent, then stops without a word. */
function copy(from, to) {
  if (!fs.statSync(from).isDirectory()) { fs.mkdirSync(path.dirname(to), { recursive: true }); return fs.copyFileSync(from, to); }
  fs.mkdirSync(to, { recursive: true });
  for (const name of fs.readdirSync(from)) copy(path.join(from, name), path.join(to, name));
}

/** A package as npx leaves it, with its own plugin files. `real`: with the server of this repository instead of the stand-in. */
function release(home, version, { plugin = "", server = "", real = false } = {}) {
  const tree = path.join(home, "_npx", version, "node_modules");
  const directory = path.join(tree, NAME);
  const put = (name, text) => {
    fs.mkdirSync(path.dirname(path.join(directory, name)), { recursive: true });
    fs.writeFileSync(path.join(directory, name), text);
    return { path: name.replace(/^bridge-bundle\//u, ""), sha256: sha256(text), size: Buffer.byteLength(text) };
  };
  copy(path.join(root, "dist", "setup"), path.join(directory, "dist", "setup"));
  // The launcher reads the list of standard tools there.
  for (const name of ["toolProfiles.js", "toolSurfaceRegistry.js"]) copy(path.join(root, "dist", "mcp-server", name), path.join(directory, "dist", "mcp-server", name));
  copy(path.join(root, "llms-install.md"), path.join(directory, "llms-install.md"));
  // And the rule of the closed folders there.
  for (const name of ["services/deniedFolders.js", "services/vaultPathIdentity.js", "types-global/errors.js"]) copy(path.join(root, "dist", name), path.join(directory, "dist", name));
  put("package.json", JSON.stringify({ name: NAME, version, type: "module" }));
  if (real) copy(path.join(root, "dist"), path.join(directory, "dist"));
  else put("dist/stdio-proxy.js", SERVER);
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
  const app = { asked: 0, reloads: 0, answer: undefined, running: {}, away: 0, unseen: [] };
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
    if (choice === "Allow" && !json(file).reopen) app.switches(OPEN);
    fs.writeFileSync(file, JSON.stringify({ ...json(file), answer: choice === "Allow" ? "allowed" : "refused" }));
  };
  const server = http.createServer((request, response) => {
    if (Date.now() < app.away) return request.socket.destroy();
    const send = (code, body) => response.writeHead(code, { "content-type": "application/json", connection: "close" }).end(JSON.stringify(body));
    if (request.headers.authorization !== "Bearer key") return send(200, { authenticated: false });
    if (request.url === "/") return send(200, { authenticated: true });
    if (request.url === "/commands/app:reload/") { app.reloads += 1; app.load(); app.away = Date.now() + 400; }
    if (request.url === `/commands/${WRITE}:review-write-request/`) { app.asked += 1; const { answer } = app; if (answer) setTimeout(() => (typeof answer === "string" ? app.click(answer) : answer()), 200); }
    // What the real server reads.
    const note = /^\/vault\/(.*)$/u.exec(decodeURIComponent(request.url.split("?")[0]))?.[1];
    if (note !== undefined && request.method === "GET") {
      const file = path.join(vault, note);
      if (!fs.existsSync(file)) return send(404, {});
      if (fs.statSync(file).isDirectory()) return send(200, { files: fs.readdirSync(file, { withFileTypes: true }).filter(({ name }) => !name.startsWith(".") && !app.unseen.includes(name)).map((entry) => entry.name + (entry.isDirectory() ? "/" : "")) });
      const content = fs.readFileSync(file, "utf8"), { ctimeMs: ctime, mtimeMs: mtime, size } = fs.statSync(file);
      if (/note\+json/u.test(request.headers.accept ?? "")) return send(200, { path: note, content, frontmatter: {}, tags: [], stat: { ctime, mtime, size } });
      return response.writeHead(200, { "content-type": "text/markdown", connection: "close" }).end(content);
    }
    const id = /^\/extensions\/([^/]+)\/(?:atomic\/)?status$/u.exec(request.url)?.[1];
    if (id) return app.running[id] ? send(200, { ok: true, plugin: { id, version: app.running[id] } }) : send(404, {});
    send(204, {});
  });
  /** While this answers true, the port accepts a connection and closes it at once. */
  app.shut = () => false;
  server.on("connection", (socket) => { if (app.shut()) socket.destroy(); });
  app.port = await listen(server);
  t.after(() => server.close());
  return app;
}

/** One vault, one registry, one profile; `publish` adds a version and returns its command. */
export async function computer(t) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "optimike update é-")));
  const modules = path.join(home, "node_modules");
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
  // After the two servers: a clean-up that fails must not leave them holding the test run.
  t.after(async () => {
    // The link first: the clean-up must never enter the repository's own modules.
    fs.rmSync(modules, { force: true });
    // Windows keeps the files of a stopped program for a moment, and the retries of rmSync do not wait there.
    for (let left = 40; ; left -= 1) {
      try { return fs.rmSync(home, { recursive: true, force: true }); } catch (error) { if (left === 0) throw error; }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  });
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
  return { home, vault, plugins, app, claude, env, publish, run, expect, state, allowed, pluginVersion };
}
