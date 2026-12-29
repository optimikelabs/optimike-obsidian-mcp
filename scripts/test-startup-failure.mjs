import { isolatedStateDirectory, isolatedStateEnv } from "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import test from "node:test";

// A server that cannot start must say why on stderr. Stdout stays reserved for
// MCP messages, and secrets never appear.
const secret = "startup-secret-0123456789abcdef0123456789";
const vault = path.join(isolatedStateDirectory, "vault");
fs.mkdirSync(vault);

async function start(name, overrides = {}) {
  const root = path.join(isolatedStateDirectory, name);
  fs.mkdirSync(root, { recursive: true });
  const child = spawn(process.execPath, ["dist/index.js"], {
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      ...isolatedStateEnv(),
      OBSIDIAN_RUNTIME_MODE: "headless-readonly", OBSIDIAN_VAULT: vault, OBSIDIAN_API_KEY: secret,
      OBSIDIAN_ENABLE_CACHE: "true", OBSIDIAN_CACHE_SOURCE: "filesystem",
      OBSIDIAN_SHARED_CACHE_DB_PATH: path.join(root, "cache.sqlite"),
      MCP_TRANSPORT_TYPE: "stdio", MCP_AUTH_SECRET_KEY: secret, MCP_LOG_LEVEL: "error",
      ...overrides,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const watchdog = setTimeout(() => child.kill(), 60_000);
  let stdout = "", stderr = "";
  child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  const [code] = await once(child, "close");
  clearTimeout(watchdog);
  assert.equal(code, 1, stderr);
  assert.equal(stdout, "");
  assert.ok(!stderr.includes(secret), "no secret on stderr");
  return stderr;
}

test("an unopenable cache names its path and the cause", async () => {
  const cache = path.join(isolatedStateDirectory, "cache-is-a-directory");
  fs.mkdirSync(cache);
  const stderr = await start("unopenable", { OBSIDIAN_SHARED_CACHE_DB_PATH: cache });
  assert.ok(stderr.includes(cache), stderr);
  assert.match(stderr, /unable to open database file/u);
  assert.match(stderr, /OBSIDIAN_SHARED_CACHE_DB_PATH/u);
});

test("a read-only cache names its path and the cause", async () => {
  const cache = path.join(isolatedStateDirectory, "read-only.sqlite");
  fs.writeFileSync(cache, "", { mode: 0o444 });
  try {
    const stderr = await start("read-only", { OBSIDIAN_SHARED_CACHE_DB_PATH: cache });
    assert.ok(stderr.includes(cache), stderr);
    assert.match(stderr, /readonly database/u);
  } finally {
    fs.chmodSync(cache, 0o644);
  }
});

test("an unwritable write journal names the failed step and the cause", async () => {
  const file = path.join(isolatedStateDirectory, "state-is-a-file");
  fs.writeFileSync(file, "");
  const stderr = await start("journal", {
    OBSIDIAN_RUNTIME_MODE: "live", OBSIDIAN_CACHE_SOURCE: "rest", OBSIDIAN_STARTUP_BLOCKING: "false",
    OBSIDIAN_BASE_URL: "http://127.0.0.1:9", LOCALAPPDATA: file, XDG_STATE_HOME: file,
  });
  assert.match(stderr, /journal/u);
  assert.match(stderr, /ENOTDIR|EEXIST|ENOENT/u);
});

test("an occupied HTTP port is named", async () => {
  const blocker = net.createServer().listen(0, "127.0.0.1");
  await once(blocker, "listening");
  try {
    const { port } = blocker.address();
    const stderr = await start("port", {
      MCP_TRANSPORT_TYPE: "http", MCP_HTTP_HOST: "127.0.0.1", MCP_HTTP_PORT: String(port),
    });
    assert.ok(stderr.includes(String(port)), stderr);
    assert.match(stderr, /already in use/u);
  } finally {
    blocker.close();
  }
});

test("an HTTP address this machine does not have is reported by its error code", async () => {
  const stderr = await start("address", {
    MCP_TRANSPORT_TYPE: "http", MCP_HTTP_HOST: "192.0.2.1", MCP_HTTP_PORT: "39555",
  });
  assert.match(stderr, /EADDRNOTAVAIL/u);
});
