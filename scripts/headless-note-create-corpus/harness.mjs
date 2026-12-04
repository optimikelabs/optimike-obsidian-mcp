// Reusable harness for the headless note-creation witness corpus.
// Communicates exclusively with the public MCP server surface (dist/index.js)
// via stdio transport, attaching scripts/test-support/vault-fs-audit.mjs via
// NODE_OPTIONS so both the server and forked lock workers are audited.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  appendImportToNodeOptions,
  buildVaultFsAuditEnv,
  evaluateVaultFsAuditLog,
} from "../test-support/vault-fs-audit.mjs";

export const DEFAULT_SERVER_ENTRY = fileURLToPath(
  new URL("../../dist/index.js", import.meta.url),
);

export function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export async function computeSyncVaultBinding(vaultRoot) {
  return createHash("sha256")
    .update(await realpath(vaultRoot), "utf8")
    .digest("hex");
}

export async function writeFreshSyncReceipt(receiptPath, vaultRoot, overrides = {}) {
  const now = Date.now();
  const iso = (offsetMs) => new Date(now - offsetMs).toISOString();
  const payload = {
    version: 3,
    vaultBinding: await computeSyncVaultBinding(vaultRoot),
    clientBinding: "a".repeat(64),
    heartbeatAt: iso(1000),
    state: "ok",
    lastSuccessfulPull: {
      startedAt: iso(3000),
      completedAt: iso(2000),
    },
    ...overrides,
  };
  await writeFile(receiptPath, JSON.stringify(payload), "utf8");
  return payload;
}

export async function createSyntheticFixture(workRoot, witnessId) {
  await mkdir(workRoot, { recursive: true });
  const root = await realpath(
    await mkdtemp(path.join(workRoot, `${witnessId}-`)),
  );
  const vault = path.join(root, "vault");
  const state = path.join(root, "state");
  const receipt = path.join(root, "sync-receipt.json");
  const auditLog = path.join(root, "vault-fs-audit.jsonl");

  await mkdir(path.join(vault, "Agents"), { recursive: true });
  await mkdir(path.join(vault, "AgentsOther"), { recursive: true });
  await mkdir(path.join(vault, "Human"), { recursive: true });
  await mkdir(path.join(vault, ".obsidian", "plugins", "frontmatter-date-manager"), { recursive: true });
  await mkdir(state, { recursive: true });

  // Headless governed writes require an unambiguous Frontmatter Date Manager
  // configuration. Excluding "Agents" via filterRules keeps created bytes
  // strictly identical to caller input without wall-clock date injection.
  await writeFile(
    path.join(vault, ".obsidian", "community-plugins.json"),
    JSON.stringify(["frontmatter-date-manager"]),
    "utf8",
  );
  await writeFile(
    path.join(vault, ".obsidian", "plugins", "frontmatter-date-manager", "data.json"),
    JSON.stringify({
      enableAutoUpdate: true,
      enableCreateTime: true,
      headerCreated: "created_at",
      headerUpdated: "updated_at",
      dateFormat: "yyyy-MM-dd'T'HH:mm:ss",
      filterRules: "Agents",
      hashTrackingMode: "both",
    }),
    "utf8",
  );

  const sentinels = [
    { rel: "Human/Sentinel.md", content: "# Human Sentinel\nDo not touch.\n" },
    { rel: "Agents/Sentinel.md", content: "# Agent Sentinel\nKeep every byte.\n" },
    { rel: "AgentsOther/Sentinel.md", content: "# Sibling Sentinel\nOutside prefix.\n" },
  ];

  const sentinelRecords = [];
  for (const item of sentinels) {
    const abs = path.join(vault, item.rel);
    await writeFile(abs, item.content, "utf8");
    const st = await lstat(abs, { bigint: true });
    sentinelRecords.push({
      rel: item.rel,
      abs,
      sha256: sha256(Buffer.from(item.content, "utf8")),
      ino: st.ino,
      dev: st.dev,
    });
  }

  await writeFreshSyncReceipt(receipt, vault);

  return {
    root,
    vault,
    state,
    receipt,
    auditLog,
    sentinels: sentinelRecords,
    async addForeignFile(rel, content) {
      const abs = path.join(vault, rel);
      await mkdir(path.dirname(abs), { recursive: true });
      await writeFile(abs, content, "utf8");
      const st = await lstat(abs, { bigint: true });
      const rec = {
        rel,
        abs,
        sha256: sha256(Buffer.from(content, "utf8")),
        ino: st.ino,
        dev: st.dev,
      };
      sentinelRecords.push(rec);
      return rec;
    },
    async verifySentinels() {
      for (const s of sentinelRecords) {
        let st;
        try {
          st = await lstat(s.abs, { bigint: true });
        } catch (err) {
          throw new Error(`Foreign file lost: ${s.rel} (${err.code ?? err.message})`);
        }
        assert.ok(st.isFile(), `Foreign file is no longer a regular file: ${s.rel}`);
        assert.equal(st.ino, s.ino, `Foreign file inode changed (replaced): ${s.rel}`);
        const actualSha = sha256(await readFile(s.abs));
        assert.equal(actualSha, s.sha256, `Foreign file bytes modified: ${s.rel}`);
      }
    },
    async findPrivateResidues(searchRoot = state) {
      const found = [];
      async function walk(dir) {
        let entries;
        try {
          entries = await readdir(dir, { withFileTypes: true });
        } catch (err) {
          if (err?.code === "ENOENT") return;
          throw err;
        }
        for (const entry of entries) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            await walk(full);
          } else if (
            /\.tmp$/iu.test(entry.name) ||
            /\.quarantine$/iu.test(entry.name) ||
            /^create-[0-9a-f]/iu.test(entry.name) ||
            /^\.optimike-/iu.test(entry.name)
          ) {
            found.push(full);
          }
        }
      }
      await walk(searchRoot);
      return found;
    },
    evaluateAudit(allowedPrefixes = ["Agents"], allowMkdir = false) {
      return evaluateVaultFsAuditLog(auditLog, {
        vaultRoot: vault,
        allowedPrefixes,
        allowMkdir,
      });
    },
    async cleanup() {
      // Restore writable permissions on POSIX before rm if a witness changed modes.
      if (process.platform !== "win32") {
        async function makeWritable(dir) {
          try {
            await chmod(dir, 0o700);
          } catch { /* ignore */ }
          let entries;
          try {
            entries = await readdir(dir, { withFileTypes: true });
          } catch {
            return;
          }
          for (const e of entries) {
            const p = path.join(dir, e.name);
            if (e.isDirectory()) await makeWritable(p);
          }
        }
        await makeWritable(root);
      }
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}

export function buildServerEnv(fixture, overrides = {}) {
  const stateDir = overrides.stateDir ?? fixture.state;
  const auditEnv = buildVaultFsAuditEnv(fixture.auditLog, "");
  const extraNodeOpts = overrides.NODE_OPTIONS
    ? appendImportToNodeOptions(overrides.NODE_OPTIONS)
    : auditEnv.NODE_OPTIONS;

  const env = {
    ...process.env,
    NODE_ENV: "test",
    MCP_TRANSPORT_TYPE: "stdio",
    MCP_TOOL_PROFILE: "full",
    MCP_WRITE_MODE: "guarded",
    MCP_LOG_LEVEL: "error",
    MCP_VAULT_INSTRUCTIONS: "off",
    TZ: "UTC",
    OPTIMIKE_VAULT_TIMEZONE: "UTC",
    OBSIDIAN_RUNTIME_MODE: "headless-filesystem",
    OBSIDIAN_VAULT: fixture.vault,
    OBSIDIAN_BASE_URL: "http://127.0.0.1:9",
    OBSIDIAN_API_KEY: "",
    OBSIDIAN_ENABLE_CACHE: "false",
    OBSIDIAN_CACHE_EVENTS_ENABLED: "false",
    SEMANTIC_SEARCH_PREWARM: "false",
    OBSIDIAN_HEADLESS_MARKDOWN_PLAN_FAMILIES: "note-create",
    OBSIDIAN_HEADLESS_MARKDOWN_APPLY_FAMILIES: "note-create",
    OBSIDIAN_HEADLESS_MARKDOWN_PLAN_ALLOWED_PATHS: "Agents",
    OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES: "Agents",
    OBSIDIAN_SYNC_HEARTBEAT_FILE: fixture.receipt,
    OBSIDIAN_SYNC_WRITE_MAX_AGE_SECONDS: "180",
    LOCALAPPDATA: stateDir,
    XDG_STATE_HOME: stateDir,
    ...auditEnv,
    NODE_OPTIONS: extraNodeOpts,
    ...overrides.env,
  };
  // Never inherit an unrelated pause/fault/fake-xdev setting from outer env unless explicitly supplied.
  if (!overrides.env?.OPTIMIKE_TEST_HEADLESS_PUBLISH_PAUSE) {
    delete env.OPTIMIKE_TEST_HEADLESS_PUBLISH_PAUSE;
  }
  if (!overrides.env?.OBSIDIAN_VAULT_FS_AUDIT_FAKE_XDEV_DIR) {
    delete env.OBSIDIAN_VAULT_FS_AUDIT_FAKE_XDEV_DIR;
  }
  return env;
}

export async function connectServer(fixture, serverEntry, overrides = {}) {
  const env = buildServerEnv(fixture, overrides);
  const stderrChunks = [];
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntry],
    cwd: fixture.root,
    stderr: "pipe",
    env,
  });
  if (transport.stderr) {
    transport.stderr.on("data", (chunk) => {
      stderrChunks.push(chunk.toString("utf8"));
    });
  }
  const client = new Client({ name: "r2-create-corpus", version: "1.0.0" });
  await client.connect(transport);

  return {
    client,
    transport,
    getStderr: () => stderrChunks.join(""),
    async listToolNames() {
      const res = await client.listTools();
      return new Set(res.tools.map((t) => t.name));
    },
    async callRaw(toolName, args = {}) {
      const res = await client.callTool({ name: toolName, arguments: args });
      const text = res.content?.[0]?.text ?? "";
      let body = null;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        body = { rawText: text };
      }
      return { isError: Boolean(res.isError), body, rawText: text };
    },
    async planCreate(relPath, content, idempotencyKey) {
      return this.callRaw("obsidian_note_create_plan", {
        path: relPath,
        content,
        idempotencyKey,
      });
    },
    async applyCreate(planRef, idempotencyKey) {
      return this.callRaw("obsidian_note_create_apply", {
        planRef,
        idempotencyKey,
      });
    },
    async statusCreate(planRef) {
      return this.callRaw("obsidian_note_create_status", { planRef });
    },
    async close() {
      try {
        await client.close();
      } catch { /* ignore */ }
    },
  };
}

/**
 * Probe whether the server process exits cleanly at startup (for config-refusal tests).
 * Returns `{ exited: true, code, stderr }` if the server exits within `waitMs`,
 * or `{ exited: false, stderr }` if it stays alive (meaning startup succeeded).
 */
export async function probeServerStartup(fixture, serverEntry, overrides = {}, waitMs = 15_000) {
  const env = buildServerEnv(fixture, overrides);
  const child = spawn(process.execPath, [serverEntry], {
    cwd: fixture.root,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  let stdout = "";
  child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
  child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });

  // Send a minimal MCP initialize request to detect live startup quickly if it doesn't exit.
  const initReq = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "startup-probe", version: "1" },
    },
  }) + "\n";

  let responded = false;
  child.stdout.on("data", () => {
    if (stdout.includes('"result"')) responded = true;
  });

  const result = await new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearInterval(poll);
      clearTimeout(timer);
      resolve(val);
    };
    child.once("exit", (code, signal) => {
      finish({ exited: true, code, signal, stderr, stdout });
    });
    try {
      child.stdin.write(initReq);
    } catch { /* process may already have exited */ }
    const poll = setInterval(() => {
      if (responded) finish({ exited: false, responded: true, stderr, stdout });
    }, 50);
    const timer = setTimeout(() => {
      finish({ exited: false, responded, stderr, stdout });
    }, waitMs);
  });

  if (!result.exited) {
    try { child.kill("SIGKILL"); } catch { /* ignore */ }
    await new Promise((resolve) => child.once("exit", resolve));
  }
  return result;
}

/**
 * Wait for a pause marker file written by `OPTIMIKE_TEST_HEADLESS_PUBLISH_PAUSE=<point>:<marker>`
 * to appear with a valid integer PID. Bounded watchdog prevents hanging forever if an
 * implementation does not implement a pause point.
 */
export async function waitForPauseMarker(markerPath, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const txt = (await readFile(markerPath, "utf8")).trim();
      const pid = Number.parseInt(txt, 10);
      if (Number.isInteger(pid) && pid > 0) return pid;
    } catch (err) {
      if (err?.code !== "ENOENT" && err?.code !== "EBUSY" && err?.code !== "EPERM") {
        throw err;
      }
    }
    await delay(20);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for pause marker: ${markerPath}`);
}

export async function releasePauseMarker(markerPath) {
  try {
    await unlink(markerPath);
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
}

export function killWorkerPid(pid) {
  process.kill(pid, "SIGKILL");
}

/**
 * On Windows NTFS, hold a file open with FileShare.Read (no Delete share) via a tiny
 * PowerShell child process so `unlink(filePath)` fails with EBUSY until released.
 */
export async function holdFileNoDeleteWindows(filePath) {
  const psScript = `
$path = $env:HOLD_TARGET_PATH
$stream = [System.IO.File]::Open($path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::Read)
[Console]::Out.WriteLine("READY")
[Console]::Out.Flush()
try {
  [Console]::In.ReadLine() | Out-Null
} finally {
  $stream.Dispose()
}
`;
  const child = spawn("pwsh", ["-NoProfile", "-Command", psScript], {
    env: { ...process.env, HOLD_TARGET_PATH: filePath },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
  await new Promise((resolve, reject) => {
    let out = "";
    const timer = setTimeout(() => reject(new Error(`Windows file lock helper timed out: ${stderr}`)), 10_000);
    child.stdout.on("data", (d) => {
      out += d.toString("utf8");
      if (out.includes("READY")) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Windows file lock helper exited early (${code}): ${stderr}`));
    });
  });

  return {
    async release() {
      try {
        child.stdin.write("release\n");
        child.stdin.end();
      } catch { /* ignore */ }
      await new Promise((resolve) => {
        const t = setTimeout(() => {
          try { child.kill("SIGKILL"); } catch { /* ignore */ }
          resolve();
        }, 5000);
        child.once("exit", () => {
          clearTimeout(t);
          resolve();
        });
      });
    },
  };
}

/** Determine whether a second real volume is available for W16. */
export async function resolveCrossVolumeTarget(workRoot, cliCrossVolumeDir) {
  const baseStat = await stat(workRoot, { bigint: true });
  if (cliCrossVolumeDir) {
    const target = path.resolve(cliCrossVolumeDir);
    await mkdir(target, { recursive: true });
    const otherStat = await stat(target, { bigint: true });
    if (otherStat.dev !== baseStat.dev) {
      const dir = await mkdtemp(path.join(target, "r2-xdev-state-"));
      return { mode: "real", stateDir: dir, cleanup: () => rm(dir, { recursive: true, force: true }) };
    }
  }
  if (process.platform === "linux") {
    try {
      const shmStat = await stat("/dev/shm", { bigint: true });
      if (shmStat.dev !== baseStat.dev) {
        const dir = await mkdtemp(path.join("/dev/shm", "r2-xdev-state-"));
        return { mode: "real(/dev/shm)", stateDir: dir, cleanup: () => rm(dir, { recursive: true, force: true }) };
      }
    } catch { /* fallback below */ }
  }
  // Fallback: stay strictly inside workRoot and emulate distinct st_dev + EXDEV via preload shim.
  const dir = await mkdtemp(path.join(workRoot, "r2-xdev-emulated-state-"));
  return {
    mode: "emulated(st_dev+EXDEV)",
    stateDir: dir,
    fakeXdevDir: dir,
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}
