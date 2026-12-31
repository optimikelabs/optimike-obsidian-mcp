// A new user follows the getting-started guide and edits ordinary notes.
// Catches a default setting that only works in the maintainer's own vault:
// the child gets the environment printed in the guide and nothing else, and the
// Bridge fixture reports date plugins through the Bridge's real detection code.
import { isolatedStateEnv } from "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { nativeFormatFixture } from "./fixtures/native-frontmatter-format.mjs";
import { getFrontmatterDateIntegrationContract } from "../plugins/obsidian-atomic-write-bridge/src/modifiedTimeIntegrations.ts";

const hash = (value) => createHash("sha256").update(value, "utf8").digest("hex");
const binding = hash("fresh-install-vault");
// Logs must stay inside the project directory.
const temporary = path.join(process.cwd(), ".tmp");
mkdirSync(temporary, { recursive: true });
const root = mkdtempSync(path.join(temporary, "fresh-install-"));
const vault = path.join(root, "vault");
mkdirSync(vault);
const read = (name) => readFileSync(path.join(vault, name), "utf8");
const write = (name, content) => writeFileSync(path.join(vault, name), content);

// Obsidian as the Bridge sees it: installed plugins only. None at first.
let plugins = {};
let reportDatePlugins = true;
let writes = 0;
const bridge = "/extensions/obsidian-atomic-write-bridge";
const reply = (res, status, value) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(value));
};
const server = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
  const { pathname } = new URL(req.url, "http://127.0.0.1");
  if (pathname === "/") return reply(res, 200, { service: "Obsidian Local REST API", authenticated: true, versions: { obsidian: "fixture", self: "5.0.2" } });
  if (pathname === `${bridge}/status`) {
    const dates = getFrontmatterDateIntegrationContract({ plugins: { plugins } });
    return reply(res, 200, {
      ok: true, contractVersion: 1, plugin: { id: "obsidian-atomic-write-bridge", version: "0.11.2" },
      backend: { kind: "obsidian-vault-process", bindingFingerprint: binding, atomicCas: true, writeEnabled: true },
      frontmatterFormat: { contractVersion: 1, supported: true },
      datePreparation: { contractVersion: 1, supported: true, fileStatProvenance: { contractVersion: 1 } },
      limits: { markdownOnly: true },
      settlement: { contractVersion: 1, modifiedTimeFrontmatter: { integrations: dates.settlementIntegrations, utcOffsetMinutes: 0 } },
      ...(reportDatePlugins ? { protection: { contractVersion: 1, frontmatterDateProperties: {
        integrations: dates.protectionIntegrations, unsupportedIntegrations: dates.unsupportedIntegrations } } } : {}),
    });
  }
  if (pathname === `${bridge}/frontmatter/format`) return reply(res, 200, await nativeFormatFixture(binding).inspectFrontmatterFormat(body.yaml));
  if (pathname === `${bridge}/notes/read`) {
    const content = read(body.path);
    return reply(res, 200, { ok: true, contractVersion: 1, path: body.path, content, sha256: hash(content),
      size: Buffer.byteLength(content), bindingFingerprint: binding, dateManagement: { managed: true } });
  }
  if (pathname === `${bridge}/notes/cas`) {
    const beforeSha256 = hash(read(body.path));
    if (beforeSha256 !== body.expectedSha256) return reply(res, 409, { ok: false, contractVersion: 1, error: { code: "hash_conflict" } });
    writes++;
    write(body.path, body.nextContent);
    return reply(res, 200, { ok: true, contractVersion: 1, path: body.path, beforeSha256, afterSha256: hash(body.nextContent),
      size: Buffer.byteLength(body.nextContent), bindingFingerprint: binding });
  }
  return reply(res, 404, { ok: false, error: { code: "not_found" } });
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

// The first JSON client block of the public guide, with its placeholders filled in.
const guide = readFileSync(new URL("../docs/getting-started.md", import.meta.url), "utf8");
const guideEnv = JSON.parse(/```json\n([\s\S]*?)```/u.exec(guide.replace(/\r\n/gu, "\n"))[1]).mcpServers["optimike-obsidian"].env;
assert.equal(Object.hasOwn(guideEnv, "MCP_PROTECTED_FRONTMATTER_KEYS"), false, "this test must run on the default protected keys");
const transport = new StdioClientTransport({
  command: process.execPath, args: ["dist/index.js"], cwd: process.cwd(), stderr: "ignore",
  env: { ...guideEnv, ...isolatedStateEnv(), MCP_TRANSPORT_TYPE: "stdio", LOGS_DIR: path.join(root, "logs"),
    OBSIDIAN_VAULT: vault, OBSIDIAN_BASE_URL: `http://127.0.0.1:${server.address().port}`, OBSIDIAN_API_KEY: "fixture-api-key" },
});
const closed = new Promise((resolve) => { transport.onclose = resolve; });
const client = new Client({ name: "fresh-install", version: "1.0.0" });
const call = async (name, args = {}) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);
let sequence = 0;
const edit = async (family, args) => {
  const idempotencyKey = `fresh-${++sequence}`;
  const plan = await call(`${family}_plan`, { ...args, idempotencyKey });
  return plan.planRef ? { plan, result: await call(`${family}_apply`, { planRef: plan.planRef, idempotencyKey }) } : { plan };
};
const patchBody = (name) => edit("obsidian_text_patch", { path: name, operations: [{ op: "replace_literal", search: "before", replacement: "after", occurrence: "unique" }] });
const setKey = (name, key, value) => edit("obsidian_frontmatter_patch", { path: name, operations: [{ op: "set", key, value }] });
const replace = (name, nextContent) => edit("obsidian_note_replace", { path: name, nextContent, expectedBeforeSha256: hash(read(name)) });
const noteWrite = async () => (await call("obsidian_runtime_status")).capabilityManifest.capabilities.find(({ id }) => id === "governed-note-write");

try {
  await client.connect(transport);
  const status = await noteWrite();
  assert.equal(status.state, "ready", JSON.stringify(status));

  const notes = {
    "no properties": "before\n",
    "properties without a date": "---\nstatus: open\n---\nbefore\n",
    "created": "---\nstatus: open\ncreated: 2026-01-02\n---\nbefore\n",
    "création": "---\nstatus: open\ncréation: 2026-01-02\n---\nbefore\n",
    "empty property block": "---\n---\nbefore\n",
  };
  for (const [kind, initial] of Object.entries(notes)) {
    const name = `${kind}.md`;
    const canonical = initial.replace("---\n---", "---\n{}\n---");
    const done = ({ plan, result }, expected, label) => {
      assert.equal(plan.planRef !== undefined, true, `${label}: ${JSON.stringify(plan)}`);
      assert.equal(result.outcome, "committed", label);
      assert.equal(result.postflight.status, "verified", label);
      assert.equal(read(name), expected, `${label}: only the requested change is written`);
      assert.equal(JSON.stringify([plan, result]).includes("datePreparation"), false, `${label}: no date is promised`);
    };
    write(name, initial);
    done(await patchBody(name), canonical.replace("before", "after"), `text patch, ${kind}`);
    write(name, initial);
    done(await replace(name, canonical.replace("before", "replaced")), canonical.replace("before", "replaced"), `replacement, ${kind}`);
    if (initial.includes("status:")) {
      write(name, initial);
      done(await setKey(name, "status", "done"), initial.replace("open", "done"), `property, ${kind}`);
    }
    // The protected dates stay out of reach, whether the note has them or not.
    write(name, initial);
    const before = writes;
    const forged = initial.startsWith("---") ? canonical.replace(/\ncréation:.*|\n\{\}/u, "").replace("---\n", "---\ncréation: 2020-01-01\n") : `---\ncréation: 2020-01-01\n---\n${initial}`;
    const attempts = [await replace(name, forged)];
    if (initial.includes("status:")) attempts.push(await setKey(name, "création", "2020-01-01"), await setKey(name, "modification", "2020-01-01"));
    for (const { plan } of attempts) assert.equal(plan.error?.details.reasonCode, "write_protected_frontmatter_key", `${kind}: ${JSON.stringify(plan)}`);
    assert.equal(writes, before);
    assert.equal(read(name), initial);
  }

  const refused = async (reasonCode, remedy) => {
    write("undated.md", notes["properties without a date"]);
    const before = writes;
    const { plan } = await patchBody("undated.md");
    assert.equal(plan.error?.details.reasonCode, reasonCode, JSON.stringify(plan));
    assert.match(plan.error.message, remedy);
    assert.equal(writes, before);
    assert.equal(read("undated.md"), notes["properties without a date"]);
  };
  // The Bridge does not say which date plugins are active: one could add its date after the write.
  reportDatePlugins = false;
  await refused("date_preparation_bridge_upgrade_required", /mettre à jour l'Atomic Write Bridge/u);
  reportDatePlugins = true;
  // An active date plugin whose settings cannot be verified after a write (property name, forced time zone):
  // refused before the plugin is asked to date the note, and the status says so.
  const settings = { enableAutoUpdate: true, enableCreateTime: true, headerCreated: "création", headerUpdated: "modification", dateFormat: "yyyy-MM-dd'T'HH:mm" };
  for (const unsupported of [{ headerCreated: "cree:le" }, { timezone: "Europe/Paris" }]) {
    plugins = { "frontmatter-date-manager": { settings: { ...settings, ...unsupported } } };
    await refused("unsupported_date_property_configuration", /plugin de dates actif/u);
    const blocked = await noteWrite();
    assert.deepEqual([blocked.state, blocked.reasonCode, blocked.nextAction], ["blocked", "unsupported_date_property_configuration", "review_date_plugin_settings"]);
  }
  // A date plugin turned on between plan and apply: nothing is sent, and the answer says so instead of "outcome unknown".
  for (const late of [{ timezone: "Europe/Paris" }, { enableModifiedTime: false }]) {
    plugins = {};
    write("late.md", notes["properties without a date"]);
    const idempotencyKey = `fresh-${++sequence}`;
    const { planRef } = await call("obsidian_text_patch_plan", { path: "late.md", idempotencyKey, operations: [{ op: "append_body", text: "late" }] });
    const before = writes;
    plugins = { "frontmatter-date-manager": { settings: { ...settings, ...late } } };
    const result = await call("obsidian_text_patch_apply", { planRef, idempotencyKey });
    assert.equal(writes, before);
    assert.equal(read("late.md"), notes["properties without a date"]);
    assert.equal(result.outcome, "rejected", JSON.stringify(result));
  }
  console.log("PASS: a fresh install edits ordinary notes with the settings of the public guide; protected dates and unverifiable date plugins stay refused.");
} finally {
  await client.close();
  await closed;
  server.close();
  server.closeAllConnections();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
