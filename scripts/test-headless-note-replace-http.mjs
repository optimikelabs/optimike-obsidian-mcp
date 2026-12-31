#!/usr/bin/env node
// Headless note replacement and targeted patches over Streamable HTTP + JWT, on synthetic vaults only.
//   node scripts/test-headless-note-replace-http.mjs [--only=H1,H5]
// The real server runs in headless-filesystem mode over HTTP with JWT on an ephemeral loopback port.
// The JWT secret is generated in memory for each run and is never written to disk.
// Over HTTP the tool profile comes from the route (/mcp is standard), not from MCP_TOOL_PROFILE: every
// profiled route must publish the whole note-replace lifecycle once the family is opted in, and nothing else
// that writes. Publication needs Linux (renameat2 exchange): elsewhere the Linux cases are reported as
// skipped, never as passed, and the cases that do not publish run on every platform.
import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, rmdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SignJWT } from "jose";

const argument = name => process.argv.find(value => value.startsWith(`--${name}=`))?.slice(name.length + 3);
const only = argument("only")?.split(",");
const linux = process.platform === "linux";
const { Client, StreamableHTTPClientTransport } = await import("@modelcontextprotocol/client");
const { syncVaultBinding } = await import("../dist/services/syncVaultBinding.js");
const { vaultIdentity } = await import("../dist/services/operations/filesystemVaultIdentity.js");

const repository = fileURLToPath(new URL("..", import.meta.url));
const scratch = await realpath(await mkdtemp(path.join(os.tmpdir(), "note-replace-http-")));
const vault = path.join(scratch, "vault");
const receipt = path.join(scratch, "receipt.json");
const staging = path.join(scratch, "staging");
const secret = randomBytes(48).toString("base64url");
const ROUTES = ["/mcp", "/mcp/standard", "/mcp/operational", "/mcp/full"];
const REPLACE = ["obsidian_note_replace_plan", "obsidian_note_replace_apply", "obsidian_note_replace_status", "obsidian_note_replace_recover"];
const PUBLISHED_PREFIXES = ["obsidian_note_replace_", "obsidian_note_create_"];
const WRITERS = ["obsidian_text_patch_apply", "obsidian_frontmatter_patch_apply", "obsidian_note_move_apply",
  "obsidian_note_delete_apply", "bases_create_apply", "bases_rows_patch_apply", "obsidian_canvas_create_apply",
  "asset_import_apply", "external_move_apply", "operon_create_task", "operon_update_task", "obsidian_update_note",
  "obsidian_search_replace", "obsidian_manage_frontmatter", "obsidian_admin_filesystem", "obsidian_delete_note",
  "obsidian_move_note", "bases_upsert_rows", "bases_upsert_config"];
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const outcomes = [];
const skippedOffLinux = [];

const publishing = { OBSIDIAN_HEADLESS_MARKDOWN_PLAN_FAMILIES: "note-create,note-replace",
  OBSIDIAN_HEADLESS_MARKDOWN_APPLY_FAMILIES: "note-create,note-replace" };
const patching = { OBSIDIAN_HEADLESS_MARKDOWN_PLAN_FAMILIES: "text-patch,frontmatter-patch",
  OBSIDIAN_HEADLESS_MARKDOWN_APPLY_FAMILIES: "text-patch,frontmatter-patch" };
const planningOnly = { OBSIDIAN_HEADLESS_MARKDOWN_PLAN_FAMILIES: "note-create,note-replace,text-patch,frontmatter-patch" };

async function unusedPort() {
  const probe = createServer();
  await new Promise((resolve, reject) => { probe.once("error", reject); probe.listen(0, "127.0.0.1", resolve); });
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  return port;
}

async function freshReceipt() {
  const now = Date.now();
  const iso = epoch => new Date(epoch).toISOString();
  await writeFile(receipt, JSON.stringify({ version: 3, vaultBinding: await syncVaultBinding(vault), clientBinding: "a".repeat(64),
    heartbeatAt: iso(now - 1_000), state: "ok", lastSuccessfulPull: { startedAt: iso(now - 3_000), completedAt: iso(now - 2_000) } }));
}

/** A real HTTP server; MCP_TOOL_PROFILE is set to `full` on purpose: over HTTP the route decides. */
async function server(families) {
  const port = await unusedPort();
  const logs = path.join(repository, ".tmp", `note-replace-http-${port}`);
  await mkdir(logs, { recursive: true });
  const variables = { ...process.env,
    OBSIDIAN_RUNTIME_MODE: "headless-filesystem", OBSIDIAN_VAULT: vault, OBSIDIAN_ENABLE_CACHE: "false",
    OBSIDIAN_CACHE_SOURCE: "filesystem", OBSIDIAN_API_KEY: "", OBSIDIAN_BASE_URL: "http://127.0.0.1:9",
    OBSIDIAN_SYNC_HEARTBEAT_FILE: receipt, OBSIDIAN_SYNC_WRITE_MAX_AGE_SECONDS: "180",
    OBSIDIAN_HEADLESS_MARKDOWN_PLAN_ALLOWED_PATHS: "Allowed", OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES: "Allowed",
    OBSIDIAN_HEADLESS_CREATE_PROTECTION: "unprotected-lab", OBSIDIAN_HEADLESS_CREATE_STAGING_DIRECTORY: staging,
    OBSIDIAN_HEADLESS_CREATE_SAVE_JOURNAL_DIR: path.join(scratch, "save-journal"),
    OPTIMIKE_VAULT_TIMEZONE: "UTC", TZ: "UTC", NODE_ENV: "test", MCP_WRITE_MODE: "guarded", MCP_VAULT_INSTRUCTIONS: "off",
    MCP_TOOL_PROFILE: "full", MCP_TRANSPORT_TYPE: "http", MCP_HTTP_HOST: "127.0.0.1", MCP_HTTP_PORT: String(port),
    MCP_HTTP_PORT_RETRIES: "0", MCP_AUTH_MODE: "jwt", MCP_AUTH_SECRET_KEY: secret, MCP_ALLOWED_ORIGINS: "",
    MCP_LOG_LEVEL: "error", LOGS_DIR: logs, SEMANTIC_SEARCH_PREWARM: "false", TMP: scratch, TEMP: scratch, TMPDIR: scratch,
    ...families };
  for (const name of Object.keys(variables)) if (/^OBSIDIAN_HEADLESS_MARKDOWN_(PLAN|APPLY)_FAMILIES$/u.test(name) && !(name in families)) delete variables[name];
  const child = spawn(process.execPath, [path.join(repository, "dist", "index.js")], { cwd: scratch, env: variables, stdio: ["ignore", "pipe", "pipe"] });
  let diagnostics = "";
  child.stdout.on("data", chunk => { diagnostics = (diagnostics + chunk).slice(-4000); });
  child.stderr.on("data", chunk => { diagnostics = (diagnostics + chunk).slice(-4000); });
  const base = `http://127.0.0.1:${port}`;
  const stop = async () => {
    if (child.exitCode === null) child.kill("SIGTERM");
    await Promise.race([new Promise(resolve => child.exitCode !== null ? resolve() : child.once("exit", resolve)), new Promise(resolve => setTimeout(resolve, 3_000))]);
    if (child.exitCode === null) child.kill("SIGKILL");
    await rm(logs, { recursive: true, force: true });
  };
  for (let attempt = 0; ; attempt++) {
    if (child.exitCode !== null || attempt > 600) { await stop(); throw new Error("the HTTP server did not start:\n" + diagnostics); }
    try { if ((await fetch(base + "/healthz")).ok) break; } catch { /* not listening yet */ }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  const token = await new SignJWT({ cid: "note-replace-http", scope: "mcp" }).setProtectedHeader({ alg: "HS256" })
    .setIssuedAt().setExpirationTime("10m").sign(new TextEncoder().encode(secret));
  const connect = async route => {
    const client = new Client({ name: "note-replace-http", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(base + route), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    return client;
  };
  return { base, connect, stop, diagnostics: () => diagnostics };
}

async function tools(instance, route) {
  const client = await instance.connect(route);
  try { return (await client.listTools()).tools; } finally { await client.close().catch(() => {}); }
}
async function call(client, name, args) {
  const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 120_000 });
  const text = result.content?.map(item => item.text ?? "").join("\n") ?? "";
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  return { error: Boolean(result.isError), body };
}
const reasonOf = result => result.body?.refusal?.reasonCode ?? result.body?.error?.details?.reasonCode;

async function hashVault() {
  const hash = createHash("sha256");
  const walk = async directory => {
    for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const candidate = path.join(directory, entry.name);
      hash.update((entry.isDirectory() ? "d:" : "f:") + path.relative(vault, candidate) + "\n");
      if (entry.isDirectory()) await walk(candidate); else hash.update(await readFile(candidate));
    }
  };
  await walk(vault);
  return hash.digest("hex");
}

async function check(name, needsLinux, run) {
  const id = name.split(" ")[0];
  if (only && !only.includes(id)) return;
  if (needsLinux && !linux) { skippedOffLinux.push(id); outcomes.push({ name, ok: true, skipped: true }); console.log("SKIPPED " + name); return; }
  try {
    await run();
    outcomes.push({ name, ok: true });
    console.log("PASS " + name);
  } catch (error) {
    outcomes.push({ name, ok: false });
    console.log("FAIL " + name + "\n" + (error.stack ?? error));
    process.exitCode = 1;
  }
}

try {
  await mkdir(path.join(vault, "Allowed"), { recursive: true });
  await mkdir(staging, { recursive: true, mode: 0o700 });
  // The date manager the planner requires; its filter leaves Allowed/ unmanaged, so the sealed bytes are
  // exactly the requested content.
  await mkdir(path.join(vault, ".obsidian/plugins/frontmatter-date-manager"), { recursive: true });
  await writeFile(path.join(vault, ".obsidian/plugins/frontmatter-date-manager/data.json"), JSON.stringify({
    enableAutoUpdate: true, enableCreateTime: true, headerCreated: "created_at", headerUpdated: "updated_at",
    dateFormat: "yyyy-MM-dd'T'HH:mm:ss", filterRules: "Allowed", hashTrackingMode: "both" }));
  await writeFile(path.join(vault, ".obsidian/community-plugins.json"), '["frontmatter-date-manager"]');
  await writeFile(path.join(vault, ".optimike-headless-test-vault"), vaultIdentity(vault) + "\n");
  await freshReceipt();

  await check("H0 closed by default: without the apply family no HTTP route publishes a writer of a sealed plan", false, async () => {
    for (const families of [{}, planningOnly]) {
      const instance = await server(families);
      try {
        for (const route of ROUTES) {
          const names = new Set((await tools(instance, route)).map(tool => tool.name));
          for (const name of ["obsidian_note_replace_apply", "obsidian_note_replace_recover", "obsidian_note_create_apply",
            "obsidian_text_patch_apply", "obsidian_text_patch_recover", "obsidian_frontmatter_patch_apply", "obsidian_frontmatter_patch_recover"]) {
            assert.ok(!names.has(name), `${route} ${JSON.stringify(families)} publishes ${name}`);
          }
        }
      } finally { await instance.stop(); }
    }
  });

  let publication;
  const publicationServer = async () => publication ??= await server(publishing);

  await check("H1 with note-replace in both family lists, every HTTP route publishes the whole note-replace lifecycle", true, async () => {
    const instance = await publicationServer();
    const catalogue = {};
    for (const route of ROUTES) {
      const names = catalogue[route] = (await tools(instance, route)).map(tool => tool.name).sort();
      for (const name of REPLACE) assert.ok(names.includes(name), `${route} does not publish ${name}`);
    }
    // R3 met D1 on /mcp: over HTTP the route selects the profile (standard), MCP_TOOL_PROFILE=full does not.
    assert.deepEqual(catalogue["/mcp"], catalogue["/mcp/standard"]);
    assert.ok(catalogue["/mcp/full"].length > catalogue["/mcp"].length, JSON.stringify(catalogue));
  });

  await check("H2 plan, apply then status over HTTP on the unqualified /mcp route commit the replacement", true, async () => {
    const instance = await publicationServer();
    const relative = "Allowed/H2.md", before = "Before H2.\n", after = "After H2 over HTTP.\n";
    await writeFile(path.join(vault, relative), before);
    await freshReceipt();
    const client = await instance.connect("/mcp");
    try {
      const idempotencyKey = `note-replace-http-${process.pid}`;
      const plan = await call(client, "obsidian_note_replace_plan", { path: relative, idempotencyKey, nextContent: after, expectedBeforeSha256: sha(before) });
      assert.ok(!plan.error && plan.body.planRef, JSON.stringify(plan.body));
      const applied = await call(client, "obsidian_note_replace_apply", { planRef: plan.body.planRef, idempotencyKey });
      assert.equal(applied.body.outcome, "committed", JSON.stringify(applied.body));
      const settled = await call(client, "obsidian_note_replace_status", { planRef: plan.body.planRef });
      assert.equal(settled.body.outcome, "committed", JSON.stringify(settled.body));
      // Read back by the judge from the disk: without a cache, this writer has no read route of its own.
      assert.equal(await readFile(path.join(vault, relative), "utf8"), after);
    } finally { await client.close().catch(() => {}); }
  });

  await check("H3 in the publication session no route publishes another writer, and a direct call is refused without effect", true, async () => {
    const instance = await publicationServer();
    for (const route of ROUTES) {
      for (const tool of await tools(instance, route)) {
        assert.ok(tool.annotations?.readOnlyHint === true || PUBLISHED_PREFIXES.some(prefix => tool.name.startsWith(prefix)),
          `${route} publishes the writer ${tool.name}`);
      }
    }
    const client = await instance.connect("/mcp/full");
    try {
      const before = await hashVault();
      for (const name of WRITERS) {
        const result = await call(client, name, {});
        assert.ok(result.error, name + " " + JSON.stringify(result.body).slice(0, 400));
        assert.equal(reasonOf(result), "headless_publication_create_only", name + " " + JSON.stringify(result.body).slice(0, 400));
        assert.doesNotMatch(JSON.stringify(result.body), /creates new Markdown notes|Only new Markdown notes/u, name);
      }
      assert.equal(await hashVault(), before, "a refused writer changed the vault");
      // The capability manifest compiles the same surface statically: it must accept the published lifecycle.
      const runtime = await call(client, "obsidian_runtime_status", {});
      assert.ok(!runtime.error, JSON.stringify(runtime.body).slice(0, 800));
    } finally { await client.close().catch(() => {}); }
  });

  if (publication) await publication.stop();

  await check("H4 without the marker, the vault's identity in the server's configuration publishes the lifecycle, and no public route shows it", true, async () => {
    const marker = path.join(vault, ".optimike-headless-test-vault"), identity = vaultIdentity(vault);
    await rm(marker);
    try {
      for (const [setting, published] of [["", false], [identity, true]]) {
        const instance = await server({ ...publishing, OBSIDIAN_HEADLESS_REPLACE_VAULT_IDENTITY: setting });
        try {
          const names = new Set((await tools(instance, "/mcp")).map(tool => tool.name));
          for (const name of ["obsidian_note_replace_apply", "obsidian_note_replace_recover"]) assert.equal(names.has(name), published, `${name} with ${published ? "the" : "no"} identity`);
          const client = await instance.connect("/mcp/full");
          try {
            const answers = [JSON.stringify((await call(client, "obsidian_runtime_status", {})).body), await (await fetch(instance.base + "/healthz")).text(), instance.diagnostics()];
            for (const answer of answers) assert.ok(!answer.includes(identity), "the identity is shown");
          } finally { await client.close().catch(() => {}); }
        } finally { await instance.stop(); }
      }
    } finally { await writeFile(marker, identity + "\n"); }
  });

  await check("H5 with the two patch families named, every route publishes their lifecycle and no other writer, and each commits over HTTP", true, async () => {
    const instance = await server(patching);
    try {
      for (const route of ROUTES) {
        const published = await tools(instance, route), names = published.map(tool => tool.name);
        for (const family of ["text_patch", "frontmatter_patch"]) for (const role of ["plan", "apply", "status", "recover"]) {
          assert.ok(names.includes(`obsidian_${family}_${role}`), `${route} does not publish obsidian_${family}_${role}`);
        }
        for (const tool of published) assert.ok(tool.annotations?.readOnlyHint === true || /^obsidian_(text|frontmatter)_patch_/u.test(tool.name),
          `${route} publishes the writer ${tool.name}`);
      }
      const client = await instance.connect("/mcp");
      try {
        const body = { op: "replace_literal", search: "Target.", replacement: "Changed." }, key = { op: "set", key: "label", value: "changed" };
        const before = "---\nlabel: old\nkept:   1\n---\nTarget.\r\nNo final break";
        const inBody = before.replace("Target.", "Changed."), inKey = text => text.replace("label: old", 'label: "changed"');
        for (const [name, tool, input, after] of [["text", "obsidian_text_patch", { operations: [body] }, inBody],
          ["frontmatter", "obsidian_frontmatter_patch", { operations: [key] }, inKey(before)],
          ["composed", "obsidian_text_patch", { operations: [body], frontmatterOperations: [key] }, inKey(inBody)]]) {
          const relative = `Allowed/H5-${name}.md`, idempotencyKey = `patch-http-${process.pid}-${name}`;
          await writeFile(path.join(vault, relative), before);
          await freshReceipt();
          const plan = await call(client, tool + "_plan", { path: relative, idempotencyKey, ...input });
          assert.ok(!plan.error && plan.body.planRef, JSON.stringify(plan.body));
          for (let attempt = 0; attempt < 2; attempt++) {
            const applied = await call(client, tool + "_apply", { planRef: plan.body.planRef, idempotencyKey });
            assert.equal(applied.body.outcome, "committed", JSON.stringify(applied.body));
          }
          assert.equal((await call(client, tool + "_status", { planRef: plan.body.planRef })).body.outcome, "committed");
          assert.equal(await readFile(path.join(vault, relative), "utf8"), after, name);
        }
        const replaced = await call(client, "obsidian_note_replace_apply", {});
        assert.ok(replaced.error, "note-replace is not published with the patches");
      } finally { await client.close().catch(() => {}); }
      // The same call without the token, or with another secret's token, never reaches a tool.
      const forged = await new SignJWT({ cid: "forged", scope: "mcp" }).setProtectedHeader({ alg: "HS256" }).setIssuedAt().setExpirationTime("10m").sign(randomBytes(48));
      for (const headers of [{}, { Authorization: "Bearer " + forged }]) {
        const unchanged = await hashVault();
        const answer = await fetch(instance.base + "/mcp", { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "obsidian_text_patch_apply", arguments: { planRef: "x", idempotencyKey: "x" } } }) });
        assert.equal(answer.status, 401, await answer.text());
        assert.equal(await hashVault(), unchanged);
      }
    } finally { await instance.stop(); }
  });

  await check("H6 one patch family named publishes that family alone, and the other one's direct call is refused without effect", true, async () => {
    for (const [family, own, other] of [["text-patch", "obsidian_text_patch", "obsidian_frontmatter_patch"], ["frontmatter-patch", "obsidian_frontmatter_patch", "obsidian_text_patch"]]) {
      const instance = await server({ ...patching, OBSIDIAN_HEADLESS_MARKDOWN_APPLY_FAMILIES: family });
      try {
        const names = new Set((await tools(instance, "/mcp")).map(tool => tool.name));
        for (const role of ["apply", "recover"]) assert.deepEqual([names.has(`${own}_${role}`), names.has(`${other}_${role}`)], [true, false], `${family} ${role}`);
        const client = await instance.connect("/mcp/full"), before = await hashVault();
        try {
          const refused = await call(client, other + "_apply", {});
          assert.ok(refused.error && reasonOf(refused) === "headless_publication_create_only", JSON.stringify(refused.body).slice(0, 400));
          assert.equal(await hashVault(), before);
        } finally { await client.close().catch(() => {}); }
      } finally { await instance.stop(); }
    }
  });
} finally {
  await rm(scratch, { recursive: true, force: true });
  await rmdir(path.join(repository, ".tmp")).catch(() => {}); // only when no other test still logs there
}

const failed = outcomes.filter(outcome => !outcome.ok).length;
const passed = outcomes.filter(outcome => outcome.ok && !outcome.skipped).length;
console.log(`${passed} passed, ${failed} failed` + (skippedOffLinux.length ? `, skipped off Linux: ${skippedOffLinux.join(", ")}` : ""));
if (!outcomes.length) { console.log("FAIL no case selected"); process.exitCode = 1; }
