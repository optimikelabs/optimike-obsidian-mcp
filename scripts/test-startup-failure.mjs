import { isolatedStateDirectory, isolatedStateEnv } from "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

// A server that cannot start must say why on stderr. Stdout stays reserved for
// MCP messages, and secrets never appear.
const secret = "startup-secret-0123456789abcdef0123456789";
const privatePath = path.join(isolatedStateDirectory, "private-directory-marker");
// Faults of the host, injected in the real server process. `running` waits for
// the last handler the entrypoint registers, so the server is up.
const faults = path.join(isolatedStateDirectory, "faults.mjs");
fs.writeFileSync(faults, `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const { FAULT, FAULT_PATH, FAULT_SECRET } = process.env;
const running = effect => process.on("newListener", event => {
  if (event === "unhandledRejection") setImmediate(effect);
});
const hostile = () => Object.assign(new Error("open '" + FAULT_PATH + "' Authorization: Bearer " + FAULT_SECRET), {
  code: "ERR_SQLITE_ERROR", errcode: 14, errstr: "Authorization: Bearer " + FAULT_SECRET,
});
if (FAULT === "exception") running(() => { throw hostile(); });
if (FAULT === "rejection") running(() => { Promise.reject(Object.assign(hostile(), { code: FAULT_SECRET, errcode: 9999 })); });
if (FAULT === "signal") running(() => process.emit("SIGTERM"));
if (FAULT === "EACCES" || FAULT === "ENAMETOOLONG") {
  const lstat = fs.lstatSync;
  fs.lstatSync = (file, ...rest) => {
    if (String(file).startsWith(FAULT_PATH)) {
      throw Object.assign(new Error(FAULT + ": lstat '" + file + "'"), { code: FAULT, path: file });
    }
    return lstat(file, ...rest);
  };
  syncBuiltinESMExports();
}
`);
const vault = path.join(isolatedStateDirectory, "vault");
fs.mkdirSync(vault);

async function start(name, overrides = {}, expectedCode = 1) {
  const root = path.join(isolatedStateDirectory, name);
  fs.mkdirSync(root, { recursive: true });
  const child = spawn(process.execPath, ["--import", pathToFileURL(faults).href, "dist/index.js"], {
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      ...isolatedStateEnv(),
      OBSIDIAN_RUNTIME_MODE: "headless-readonly", OBSIDIAN_VAULT: vault, OBSIDIAN_API_KEY: secret,
      OBSIDIAN_ENABLE_CACHE: "true", OBSIDIAN_CACHE_SOURCE: "filesystem",
      OBSIDIAN_SHARED_CACHE_DB_PATH: path.join(root, "cache.sqlite"),
      MCP_TRANSPORT_TYPE: "stdio", MCP_AUTH_SECRET_KEY: secret, MCP_LOG_LEVEL: "error",
      FAULT_PATH: privatePath, FAULT_SECRET: secret, ...overrides,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const watchdog = setTimeout(() => child.kill(), 60_000);
  let stdout = "", stderr = "";
  child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  const [code] = await once(child, "close");
  clearTimeout(watchdog);
  for (const [name, output] of Object.entries({ stdout, stderr })) {
    for (const hidden of [secret, "Bearer", privatePath, "    at "]) {
      assert.ok(!output.includes(hidden), `${name} shows ${JSON.stringify(hidden)}:\n${output}`);
    }
  }
  assert.equal(code, expectedCode, stderr);
  assert.equal(stdout, "");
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

const creation = {
  OBSIDIAN_RUNTIME_MODE: "headless-filesystem", OBSIDIAN_ENABLE_CACHE: "false", MCP_WRITE_MODE: "guarded",
  OBSIDIAN_SYNC_WRITE_MAX_AGE_SECONDS: "180",
  OBSIDIAN_HEADLESS_MARKDOWN_PLAN_FAMILIES: "note-create", OBSIDIAN_HEADLESS_MARKDOWN_PLAN_ALLOWED_PATHS: "Allowed",
  OBSIDIAN_HEADLESS_MARKDOWN_APPLY_FAMILIES: "note-create", OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES: "Allowed",
  OBSIDIAN_HEADLESS_CREATE_PROTECTION: "unprotected-lab", OBSIDIAN_HEADLESS_CREATE_STAGING_DIRECTORY: privatePath,
};

test("a refused creation setting keeps its instruction", async () => {
  const stderr = await start("creation-refusal", { ...creation, OBSIDIAN_HEADLESS_CREATE_PROTECTION: "" });
  assert.match(stderr, /headless_create_protection_unset/u);
  assert.match(stderr, /Set OBSIDIAN_HEADLESS_CREATE_PROTECTION before creating notes/u);
});

for (const code of ["EACCES", "ENAMETOOLONG"]) {
  test(`a system error during the creation check shows ${code}, not its path`, async () => {
    const stderr = await start(`creation-${code}`, { ...creation, FAULT: code });
    assert.match(stderr, /Note creation without Obsidian/u);
    assert.match(stderr, new RegExp(code, "u"));
  });
}

test("an uncaught exception exits with 1 after a clean shutdown and hides the error's own text", async () => {
  const stderr = await start("exception", { FAULT: "exception", OBSIDIAN_ENABLE_CACHE: "false" });
  assert.match(stderr, /uncaught exception: unable to open database file/u);
});

test("an unhandled rejection exits with 1 after a clean shutdown and hides unknown codes", async () => {
  const stderr = await start("rejection", { FAULT: "rejection", OBSIDIAN_ENABLE_CACHE: "false" });
  assert.match(stderr, /unhandled rejection: unexpected error/u);
});

test("a normal signal still exits with 0", async () => {
  const stderr = await start("signal", { FAULT: "signal", OBSIDIAN_ENABLE_CACHE: "false" }, 0);
  assert.doesNotMatch(stderr, /Server stopped/u);
});

test("an HTTP port above 65535 names the setting", async () => {
  const stderr = await start("port-range", { MCP_TRANSPORT_TYPE: "http", MCP_HTTP_HOST: "127.0.0.1", MCP_HTTP_PORT: "65536" });
  assert.match(stderr, /MCP_HTTP_PORT must be between 1 and 65535/u);
});
