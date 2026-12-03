import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { syncVaultBinding } from "../dist/services/syncVaultBinding.js";

async function start(extra) {
  const transport = new StdioClientTransport({ command: process.execPath,
    args: [fileURLToPath(new URL("../dist/index.js", import.meta.url))], stderr: "ignore",
    env: { ...process.env, MCP_TRANSPORT_TYPE: "stdio", ...extra } });
  const client = new Client({ name: "e1-crash-reader", version: "1" });
  await client.connect(transport);
  return { client, pid: transport.pid };
}
async function call(client, name, args) {
  const res = await client.callTool({ name, arguments: args });
  assert.ok(!res.isError, res.content?.[0]?.text);
  return JSON.parse(res.content[0].text);
}

export async function crashPublication(vault, s, nextContent) {
  const idempotencyKey = "crash-" + randomUUID();
  const marker = path.join(path.dirname(vault), idempotencyKey);
  const iso = age => new Date(Date.now() - age).toISOString();
  await writeFile(process.env.OBSIDIAN_SYNC_HEARTBEAT_FILE, JSON.stringify({
    version: 3, vaultBinding: await syncVaultBinding(vault), clientBinding: "c".repeat(64), state: "ok",
    heartbeatAt: iso(1000), lastSuccessfulPull: { startedAt: iso(3000), completedAt: iso(2000) },
  }));
  const holder = await start({ OPTIMIKE_TEST_HEADLESS_PUBLISH_PAUSE: "after_exchange:" + marker });
  let worker, pending, plan;
  try {
    plan = await call(holder.client, "obsidian_note_replace_plan", { path: s.name, idempotencyKey, nextContent,
      expectedBeforeSha256: createHash("sha256").update(s.saved).digest("hex") });
    let outcome;
    pending = call(holder.client, "obsidian_note_replace_apply", { planRef: plan.planRef, idempotencyKey })
      .then(reply => { outcome = reply; }, error => { outcome = String(error); });
    const deadline = Date.now() + 20000;
    while (!worker) {
      if (outcome !== undefined || Date.now() >= deadline) throw Error("exchange marker not reached: " + JSON.stringify(outcome));
      try { worker = Number(await readFile(marker, "utf8")); }
      catch (e) { if (e.code !== "ENOENT") throw e; }
      if (!worker) await delay(15);
    }
    process.kill(holder.pid, "SIGKILL");
    process.kill(worker, "SIGKILL");
  } finally {
    await holder.client.close();
    await rm(marker, { force: true });
    await pending;
  }
  const resumed = await start({});
  try {
    const status = await call(resumed.client, "obsidian_note_replace_status", { planRef: plan.planRef });
    assert.ok(status, "status response on restarted server");
  } finally { await resumed.client.close(); }
}
