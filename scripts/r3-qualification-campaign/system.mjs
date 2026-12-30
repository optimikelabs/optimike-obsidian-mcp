// The system under judgement, driven from outside: the built server (dist/index.js) over MCP stdio, with its real write
// worker and the real save journal of the checkout. Nothing here judges anything.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const sha = bytes => createHash("sha256").update(bytes).digest("hex");

/** The directories of one tranche. Everything a tranche touches lives under `root`, except the server's logs (the server
 * only accepts a folder of its checkout) and its vault lock (~/.local/state/optimike-mcp/headless, by design). */
export function layout(root, repo) {
  const at = (...parts) => path.join(root, ...parts);
  return { root, vault: at("vault"), journal: at("save-journal"), state: at("state"), staging: at("staging"),
    receipt: at("receipt.json"), logs: path.join(repo, ".tmp", "r3-campaign-" + sha(Buffer.from(root)).slice(0, 16)), incoming: at("incoming"), registry: at("registry.jsonl"),
    blobs: at("expected"), rounds: at("rounds"), judged: at("judged") };
}

/** Notes under Agents/Brut keep the exact requested bytes; under Agents/Daté the server sets the date fields. */
export const RAW = "Agents/Brut", DATED = "Agents/Daté";
export const DATE_FIELDS = ["created_at", "updated_at"];

export async function prepareVault(repo, dirs) {
  for (const directory of [path.join(dirs.vault, RAW), path.join(dirs.vault, DATED), dirs.staging, dirs.state, dirs.journal,
    dirs.logs, dirs.incoming, dirs.blobs, dirs.rounds, dirs.judged]) mkdirSync(directory, { recursive: true, mode: 0o700 });
  const manager = path.join(dirs.vault, ".obsidian/plugins/frontmatter-date-manager");
  mkdirSync(manager, { recursive: true });
  writeFileSync(path.join(manager, "data.json"), JSON.stringify({ enableAutoUpdate: true, enableCreateTime: true,
    headerCreated: DATE_FIELDS[0], headerUpdated: DATE_FIELDS[1], dateFormat: "yyyy-MM-dd'T'HH:mm:ss", filterRules: RAW, hashTrackingMode: "both" }));
  writeFileSync(path.join(dirs.vault, ".obsidian/community-plugins.json"), '["frontmatter-date-manager"]');
  // The save journal excuses the normal update of the date fields it knows. Its README asks for this setting when they do
  // not have the default names.
  writeFileSync(path.join(dirs.journal, "settings.json"), JSON.stringify({ managedDateFields: DATE_FIELDS }));
  const { vaultIdentity } = await import(pathToFileURL(path.join(repo, "dist/services/operations/filesystemVaultIdentity.js")).href);
  writeFileSync(path.join(dirs.vault, ".optimike-headless-test-vault"), vaultIdentity(dirs.vault) + "\n");
}

/** The Sync heartbeat's receipt: a pull that has just ended. No Sync client runs in this campaign. */
export function freshReceipt(dirs) {
  const now = Date.now(), iso = epoch => new Date(epoch).toISOString();
  const file = dirs.receipt + ".new";
  writeFileSync(file, JSON.stringify({ version: 3, vaultBinding: sha(Buffer.from(dirs.vault, "utf8")), clientBinding: "a".repeat(64),
    heartbeatAt: iso(now - 1_000), state: "ok", lastSuccessfulPull: { startedAt: iso(now - 3_000), completedAt: iso(now - 2_000) } }));
  renameSync(file, dirs.receipt);
}

function environment(dirs, extra) {
  const inherited = Object.fromEntries(["PATH", "HOME", "USER", "LANG"].filter(name => process.env[name]).map(name => [name, process.env[name]]));
  return { ...inherited, NODE_ENV: "production", TZ: "UTC", OPTIMIKE_VAULT_TIMEZONE: "UTC",
    OBSIDIAN_RUNTIME_MODE: "headless-filesystem", OBSIDIAN_VAULT: dirs.vault, OBSIDIAN_ENABLE_CACHE: "false", OBSIDIAN_API_KEY: "",
    OBSIDIAN_BASE_URL: "http://127.0.0.1:9", OBSIDIAN_SYNC_HEARTBEAT_FILE: dirs.receipt, OBSIDIAN_SYNC_WRITE_MAX_AGE_SECONDS: "180",
    OBSIDIAN_HEADLESS_MARKDOWN_PLAN_FAMILIES: "note-create,note-replace", OBSIDIAN_HEADLESS_MARKDOWN_APPLY_FAMILIES: "note-create,note-replace",
    OBSIDIAN_HEADLESS_MARKDOWN_PLAN_ALLOWED_PATHS: "Agents", OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES: "Agents",
    OBSIDIAN_HEADLESS_CREATE_PROTECTION: "unprotected-lab", OBSIDIAN_HEADLESS_CREATE_STAGING_DIRECTORY: dirs.staging,
    OBSIDIAN_HEADLESS_CREATE_SAVE_JOURNAL_DIR: dirs.journal, MCP_WRITE_MODE: "guarded", MCP_VAULT_INSTRUCTIONS: "off",
    MCP_TOOL_PROFILE: "full", MCP_TRANSPORT_TYPE: "stdio", MCP_LOG_LEVEL: "error", LOGS_DIR: dirs.logs, SEMANTIC_SEARCH_PREWARM: "false",
    XDG_STATE_HOME: dirs.state, LOCALAPPDATA: dirs.state, ...extra };
}

/** One server process in its own process group. `command` replaces the server by a faulty one (calibration only). */
export async function startServer(repo, dirs, { command = [path.join(repo, "dist/index.js")], extra = {}, answerMs = 120_000 } = {}) {
  const child = spawn(process.execPath, command, { cwd: dirs.root, env: environment(dirs, extra), stdio: ["pipe", "pipe", "pipe"], detached: true });
  let diagnostics = "", buffer = "", next = 0;
  const waiting = new Map();
  const exited = new Promise(resolve => child.once("exit", resolve));
  child.stderr.on("data", chunk => { diagnostics = (diagnostics + chunk).slice(-8192); });
  child.stdin.on("error", () => {});
  const failAll = () => { for (const { reject } of waiting.values()) reject(new Error("server stopped")); waiting.clear(); };
  child.once("exit", failAll);
  child.once("error", failAll);
  child.stdout.setEncoding("utf8").on("data", chunk => {
    buffer += chunk;
    for (let end; (end = buffer.indexOf("\n")) >= 0;) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      const entry = waiting.get(message.id);
      if (entry && !message.method) { waiting.delete(message.id); message.error ? entry.reject(new Error(JSON.stringify(message.error))) : entry.resolve(message.result); }
    }
  });
  const send = message => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  const request = (method, params, timeoutMs = answerMs) => new Promise((resolve, reject) => {
    if (child.exitCode !== null || child.signalCode) return reject(new Error("server stopped"));
    const id = ++next;
    const timer = setTimeout(() => { waiting.delete(id); reject(new Error("no answer to " + method)); }, timeoutMs);
    const done = settle => value => { clearTimeout(timer); settle(value); };
    waiting.set(id, { resolve: done(resolve), reject: done(reject) });
    send({ id, method, params });
  });
  const killGroup = () => { try { process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ } };
  try {
    await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "r3-qualification-campaign", version: "1" } });
    send({ method: "notifications/initialized" });
  } catch (error) { killGroup(); await exited; throw new Error("the server did not start: " + error.message + "\n" + diagnostics); }
  return {
    pid: child.pid, diagnostics: () => diagnostics, exited, alive: () => child.exitCode === null && !child.signalCode,
    /** The tool's answer as data: { ok, body } or { lost } when the server stopped before it. */
    async call(name, args) {
      let result;
      try { result = await request("tools/call", { name, arguments: args }); } catch (error) { return { lost: error.message }; }
      const text = result.content?.[0]?.text ?? "";
      let body;
      try { body = JSON.parse(text); } catch { body = text; }
      return { ok: !result.isError, body };
    },
    /** SIGKILL to the server only, to its write worker only, or to both: only processes this function's caller started. */
    kill(target) {
      if (target === "group") return killGroup(), true;
      if (target === "server") return child.kill("SIGKILL");
      let children = [];
      try { children = readFileSync(`/proc/${child.pid}/task/${child.pid}/children`, "utf8").trim().split(/\s+/u).filter(Boolean).map(Number); } catch { /* gone */ }
      for (const pid of children) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
      return children.length > 0;
    },
    async stop() {
      child.stdin.end();
      const timer = setTimeout(killGroup, 5_000);
      await exited;
      clearTimeout(timer);
      killGroup();
    },
  };
}

export const reasonOf = answer => answer.body?.refusal?.reasonCode ?? answer.body?.error?.details?.reasonCode;
