import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { nativeFormatFixture } from "./fixtures/native-frontmatter-format.mjs";
import { McpServer, InMemoryTransport } from "@modelcontextprotocol/server";
import { Client } from "@modelcontextprotocol/client";

process.env.NODE_ENV = "test";
process.env.OBSIDIAN_RUNTIME_MODE = "live";
process.env.OBSIDIAN_API_KEY = "hermetic-not-a-secret";
process.env.MCP_WRITE_MODE = "readonly";
const { registerNoteCreateTools } = await import(
  "../dist/mcp-server/tools/noteCreateTools/index.js"
);
const { NoteCreateOperationAdapter } = await import(
  "../dist/services/operations/noteCreateOperationAdapter.js"
);
const { ObsidianNoteReplaceJournal } = await import(
  "../dist/services/operations/obsidianNoteReplaceJournal.js"
);
const { createPolicyDigest, noteCreateHash } = await import(
  "../dist/services/noteCreateContract.js"
);
const { OperationCockpit } = await import(
  "../dist/services/operationCockpit.js"
);
const { selectAvailableToolProfileNames } = await import(
  "../dist/mcp-server/toolProfiles.js"
);
const root = mkdtempSync(path.join(os.tmpdir(), "m4-surface-"));
const journal = new ObsidianNoteReplaceJournal(path.join(root, "plans.sqlite"));
const policy = { version: 1, utcOffsetMinutes: 0, fields: [] },
  policyDigest = createPolicyDigest(policy),
  bindingFingerprint = "a".repeat(64);
const files = new Map();
let writes = 0;
const backend = {
  ...nativeFormatFixture(bindingFingerprint),
  async preflight(path) {
    return {
      contractVersion: 1,
      path,
      bindingFingerprint,
      absent: true,
      enabled: true,
      policy,
      policyDigest,
    };
  },
  async create(r) {
    writes++;
    assert.equal(files.has(r.path), false);
    files.set(r.path, r.content);
    const { content, ...ids } = r;
    return { ...ids, outcome: "created", reason: "exclusive_create_fsynced" };
  },
  async inspect(path) {
    const content = files.get(path);
    return {
      contractVersion: 1,
      path,
      bindingFingerprint,
      exists: content !== undefined,
      ...(content !== undefined
        ? { content, sha256: noteCreateHash(content) }
        : {}),
    };
  },
};
const client = new Client({ name: "m4-hermetic", version: "1" });
const server = new McpServer({ name: "m4-hermetic", version: "1" });
const [ct, st] = InMemoryTransport.createLinkedPair();
try {
  await assert.rejects(
    new NoteCreateOperationAdapter(backend, journal).plan({
      path: "A.md",
      content: "private",
      idempotencyKey: "no",
    }),
    /read-only/,
  );
  const runtime = new NoteCreateOperationAdapter(
    backend,
    journal,
    Date.now,
    () => {},
  );
  registerNoteCreateTools(server, runtime);
  await server.connect(st);
  await client.connect(ct);
  const tools = (await client.listTools()).tools,
    names = tools.map((t) => t.name).sort();
  assert.deepEqual(names, [
    "obsidian_note_create_apply",
    "obsidian_note_create_plan",
    "obsidian_note_create_status",
  ]);
  assert.equal(
    tools.find((t) => t.name.endsWith("status")).annotations.readOnlyHint,
    true,
  );
  assert.equal(
    tools.find((t) => t.name.endsWith("apply")).annotations.destructiveHint,
    false,
  );
  const applyTool = tools.find(
    (t) => t.name === "obsidian_note_create_apply",
  );
  assert.match(
    applyTool.description,
    /same idempotencyKey supplied to obsidian_note_create_plan/,
  );
  assert.match(
    applyTool.inputSchema.properties.idempotencyKey.description,
    /Reuse the exact idempotencyKey from obsidian_note_create_plan/,
  );
  // Same optional completion contract as the other governed applies.
  assert.deepEqual(applyTool.inputSchema.properties.completionMode.enum, ["deferred", "verified"]);
  assert.match(applyTool.inputSchema.properties.completionMode.description, /^Default deferred: .*postflight\.checkAfter/u);
  assert.ok(!(applyTool.inputSchema.required ?? []).includes("completionMode"));
  assert.equal(
    tools.find((t) => t.name.endsWith("plan")).annotations.readOnlyHint,
    false,
  );
  assert.deepEqual(
    selectAvailableToolProfileNames({
      profile: "standard",
      availableNames: names.slice(1),
    }),
    [],
  );
  assert.deepEqual(
    selectAvailableToolProfileNames({
      profile: "standard",
      availableNames: names,
    }),
    names,
  );
  assert.deepEqual(
    selectAvailableToolProfileNames({
      profile: "tasks",
      availableNames: names,
    }),
    [],
  );
  const call = (name, args) => client.callTool({ name, arguments: args });
  const value = (response) =>
    JSON.parse(
      response.content
        .filter((c) => c.type === "text")
        .map((c) => c.text)
        .join("\n"),
    );
  const nonCanonical = await call("obsidian_note_create_plan", {
    path: "Canonical.md", content: "---\nstatut: 'actif'\n---\nPRIVATE-BODY\n", idempotencyKey: "format-refusal",
  });
  assert.equal(nonCanonical.isError, true);
  assert.equal(value(nonCanonical).reason, "frontmatter_not_obsidian_canonical");
  assert.equal(value(nonCanonical).expectedFrontmatter, "---\nstatut: actif\n---");
  assert.doesNotMatch(JSON.stringify(nonCanonical), /PRIVATE-BODY|plans\.sqlite/);
  assert.equal(writes, 0);
  const p = value(
    await call("obsidian_note_create_plan", {
      path: "A.md",
      content: "PRIVATE-SENTINEL",
      idempotencyKey: "once",
    }),
  );
  assert.equal(writes, 0);
  const invalidMode = await call("obsidian_note_create_apply", {
    planRef: p.planRef,
    idempotencyKey: "once",
    completionMode: "eventually",
  }).catch((error) => ({ isError: true, content: [{ type: "text", text: String(error) }] }));
  assert.equal(invalidMode.isError, true, "an unknown completionMode is refused");
  assert.equal(writes, 0, "a refused completionMode never reaches the Bridge");
  const result = await call("obsidian_note_create_apply", {
    planRef: p.planRef,
    idempotencyKey: "once",
    completionMode: "verified",
  });
  assert.equal(value(result).outcome, "committed");
  assert.deepEqual(value(result).postflight, { status: "verified" });
  assert.doesNotMatch(
    JSON.stringify(result),
    /PRIVATE-SENTINEL|plans\.sqlite|bindingFingerprint/,
  );
  await call("obsidian_note_create_apply", {
    planRef: p.planRef,
    idempotencyKey: "once",
    completionMode: "deferred",
  });
  await call("obsidian_note_create_status", { planRef: p.planRef });
  assert.equal(writes, 1);
  const wrong = await call("obsidian_note_create_status", {
    planRef: p.planRef.replace("create", "move"),
  });
  assert.equal(wrong.isError, true);
  assert.doesNotMatch(JSON.stringify(wrong), /PRIVATE-SENTINEL|plans\.sqlite/);
  const unknown = await runtime.plan({
    path: "B.md",
    content: "B",
    idempotencyKey: "unknown",
  });
  const claim = journal.transition(
    unknown.operationId,
    ["planned"],
    "applying",
  );
  journal.transition(
    unknown.operationId,
    ["applying"],
    "outcome_unknown",
    undefined,
    claim.executionOwner.attemptId,
  );
  const cockpit = new OperationCockpit([
    {
      listPendingOperationRows(args) {
        return journal.listPendingOperationRows({
          ...args,
          fallbackOperationKind: "obsidian.note.replace",
          admittedProjectionKinds: ["obsidian.note.create"],
          allowUnprojectedFallback: false,
        });
      },
    },
  ]);
  assert.equal(cockpit.list().operations[0].nextAction, "status");
  assert.equal(
    cockpit.list().operations[0].operationKind,
    "obsidian.note.create",
  );
  // Real MCP forwarding test for completionMode (deferred vs verified) with an active date policy.
  {
    let now = Date.parse("2026-09-20T10:00:00Z");
    const dateSleeps = [], dateFiles = new Map();
    const datePolicy = {
      version: 1,
      utcOffsetMinutes: 0,
      fields: [{ pluginId: "update-time", role: "modified", propertyName: "updated", delayMs: 2250 }],
    };
    const datePolicyDigest = createPolicyDigest(datePolicy);
    const dateJournal = new ObsidianNoteReplaceJournal(path.join(root, "dates.sqlite"), { now: () => now });
    const dateBackend = {
      ...nativeFormatFixture(bindingFingerprint),
      async preflight(target) {
        return {
          contractVersion: 1, path: target, bindingFingerprint,
          absent: true, enabled: true, policy: datePolicy, policyDigest: datePolicyDigest,
        };
      },
      async create(r) {
        const stamp = new Date(now + 1000).toISOString().slice(0, 19);
        const settled = r.content.replace("title: Test", `title: Test\nupdated: ${stamp}`);
        dateFiles.set(r.path, settled);
        const { content, ...ids } = r;
        return { ...ids, outcome: "created", reason: "exclusive_create_fsynced" };
      },
      async inspect(target) {
        const content = dateFiles.get(target);
        return {
          contractVersion: 1, path: target, bindingFingerprint, exists: content !== undefined,
          ...(content !== undefined ? { content, sha256: noteCreateHash(content) } : {}),
        };
      },
    };
    const dateRuntime = new NoteCreateOperationAdapter(
      dateBackend, dateJournal, () => now, () => {}, undefined,
      async (ms) => { dateSleeps.push(ms); now += ms; },
    );
    const dateClient = new Client({ name: "m4-dates-surface", version: "1" });
    const dateServer = new McpServer({ name: "m4-dates-surface", version: "1" });
    const [dct, dst] = InMemoryTransport.createLinkedPair();
    try {
      registerNoteCreateTools(dateServer, dateRuntime);
      await dateServer.connect(dst);
      await dateClient.connect(dct);
      const dcall = (name, args) => dateClient.callTool({ name, arguments: args });
      const body = "---\ntitle: Test\n---\nPRIVATE-DATE-BODY\n";

      // Default (deferred) returns pending + checkAfter without sleeping; status certifies at checkAfter.
      const pDef = value(await dcall("obsidian_note_create_plan", {
        path: "Deferred.md", content: body, idempotencyKey: "surface-deferred",
      }));
      const rDef = value(await dcall("obsidian_note_create_apply", {
        planRef: pDef.planRef, idempotencyKey: "surface-deferred",
      }));
      assert.equal(rDef.phase, "applying");
      assert.equal(rDef.outcome, null);
      assert.equal(rDef.nextAction, "status");
      assert.deepEqual(rDef.postflight, {
        reason: "modified_time_settlement",
        checkAfter: new Date(now + 2250).toISOString(),
        status: "pending",
      });
      assert.deepEqual(dateSleeps, [], "MCP deferred apply must not wait");
      now += 2250;
      const sDef = value(await dcall("obsidian_note_create_status", { planRef: pDef.planRef }));
      assert.equal(sDef.outcome, "committed");
      assert.deepEqual(sDef.postflight, { status: "verified" });

      // Explicit completionMode: "verified" must be forwarded by the MCP handler and wait the sealed window.
      const pVer = value(await dcall("obsidian_note_create_plan", {
        path: "Verified.md", content: body, idempotencyKey: "surface-verified",
      }));
      const rVer = value(await dcall("obsidian_note_create_apply", {
        planRef: pVer.planRef, idempotencyKey: "surface-verified", completionMode: "verified",
      }));
      assert.equal(rVer.phase, "terminal");
      assert.equal(rVer.outcome, "committed");
      assert.equal(rVer.nextAction, "none");
      assert.deepEqual(rVer.postflight, { status: "verified" });
      assert.deepEqual(dateSleeps, [2250], "MCP verified apply must forward completionMode and wait");
      assert.doesNotMatch(JSON.stringify(rVer), /PRIVATE-DATE-BODY|dates\.sqlite|bindingFingerprint/);
    } finally {
      await dateClient.close();
      await dateServer.close();
      dateJournal.close();
    }
  }
  console.log(
    "PASS: M4 real MCP protocol, readonly policy, three-tool profile, no destructive overwrite claim, redaction, completionMode forwarding and cockpit status-only reconciliation",
  );
} finally {
  await client.close();
  await server.close();
  journal.close();
  rmSync(root, { recursive: true, force: true });
}
