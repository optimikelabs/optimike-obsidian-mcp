import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { z } from "zod/v3";
import type { App } from "obsidian";
import { createNoteCreateRoutes } from "./noteCreateRoutes.js";
import { noteCreateHash } from "../../../src/services/noteCreateContract.js";
import { LegacyCreateInspection, LegacyCreateResult } from "./legacyWireSchemas.js";

// Frozen strict preflight wire contract from MCP tags v3.12.0 and v3.14.0.
const HASH = z.string().regex(/^[a-f0-9]{64}$/u);
const Policy = z.object({ version: z.literal(1), utcOffsetMinutes: z.number().int().min(-840).max(840),
  fields: z.array(z.object({ pluginId: z.enum(["update-time-on-edit", "frontmatter-date-manager", "update-time"]),
    propertyName: z.string().min(1).max(128), role: z.enum(["created", "modified"]), delayMs: z.number().int().min(0).max(240000),
  }).strict()).max(6) }).strict();
const LegacyPreflight = z.object({ contractVersion: z.literal(1), path: z.string().max(1024), bindingFingerprint: HASH,
  absent: z.literal(true), enabled: z.literal(true), policy: Policy, policyDigest: HASH }).strict();

test("M4 routes reject stale bindings with request identity and never create or suffix a conflicted target", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "create-routes-"));
  let enabled = true;
  const handlers = new Map<string, (req: any, res: any) => void>();
  const app = { vault: { adapter: { getBasePath: () => root }, getAbstractFileByPath: () => null } } as unknown as App;
  const routes = createNoteCreateRoutes(app, { binding: () => "a".repeat(64), enabled: () => enabled })!;
  routes.mount({ addRoute: url => ({ post: fn => { handlers.set(url, fn); } }) });
  function call(suffix: string, body: unknown) {
    let code = 0; let result: any;
    const res = { status: (n: number) => { code = n; return res; }, json: (v: unknown) => { result = v; } };
    handlers.get("/extensions/obsidian-atomic-write-bridge/note-create/" + suffix)!({ body }, res);
    return { code, result };
  }
  try {
    const p = call("preflight", { contractVersion: 1, path: "A.md" });
    assert.equal(p.code, 200);
    assert.equal(LegacyPreflight.safeParse(p.result).success, true, "v3.12/v3.14 strict preflight must accept the actual Bridge response");
    assert.notEqual(p.result.bindingFingerprint, "a".repeat(64));
    const request = { contractVersion: 1, operationId: randomUUID(), path: "A.md", content: "# A\n",
      contentSha256: noteCreateHash("# A\n"), bindingFingerprint: p.result.bindingFingerprint, policyDigest: p.result.policyDigest };
    const stale = call("apply", { ...request, bindingFingerprint: "b".repeat(64) });
    assert.equal(stale.result.outcome, "conflict");
    assert.equal(stale.result.bindingFingerprint, "b".repeat(64));
    assert.deepEqual(readdirSync(root), []);
    const created = call("apply", request).result;
    assert.equal(created.outcome, "created");
    assert.equal(LegacyCreateResult.safeParse(created).success, true);
    assert.equal(call("apply", request).result.outcome, "conflict");
    assert.deepEqual(readdirSync(root), ["A.md"]);
    (app as any).plugins = { plugins: { "frontmatter-date-manager": { settings: {
      enableAutoUpdate: true, enableCreateTime: true, enableModifiedTime: true, enableLastViewed: true,
      headerCreated: "created", headerUpdated: "updated", dateFormat: "yyyy-MM-dd'T'HH:mm",
    } } } };
    const found = call("inspect", { contractVersion: 1, path: "A.md" });
    assert.equal(LegacyCreateInspection.safeParse(found.result).success, true);
    assert.equal(found.result.content, "# A\n");
    assert.equal(found.result.sha256, request.contentSha256);
    assert.equal("policyDigest" in found.result, false);
    enabled = false;
    const rejected = call("apply", { ...request, operationId: randomUUID(), path: "B.md" });
    assert.equal(rejected.result.outcome, "conflict");
    assert.deepEqual(readdirSync(root), ["A.md"]);
    const disabled = call("preflight", { contractVersion: 1, path: "B.md" });
    assert.equal(disabled.code, 403);
    assert.equal(disabled.result.error.reasonCode, "note_create_disabled");
    enabled = true;
    (app as any).plugins = undefined;
    const existing = call("preflight", { contractVersion: 1, path: "A.md" });
    assert.equal(existing.code, 409);
    assert.equal(existing.result.error.reasonCode, "note_create_target_exists");
    const gone = call("inspect", { contractVersion: 1, path: "Moved/A.md" });
    assert.equal(gone.code, 200, "a note whose folder is gone is observed as absent");
    assert.equal(LegacyCreateInspection.safeParse(gone.result).success, true);
    assert.equal(gone.result.exists, false);
    assert.notEqual(call("preflight", { contractVersion: 1, path: "Moved/A.md" }).code, 200, "a creation still needs its folder");
    assert.equal(call("apply", { ...request, operationId: randomUUID(), path: "Moved/A.md" }).result.outcome, "conflict");
    assert.deepEqual(readdirSync(root), ["A.md"]);
    const invalid = call("apply", { ...request, path: "../private.md" });
    assert.equal(invalid.code, 400);
    assert.equal(invalid.result.error.reasonCode, "note_create_request_invalid");
    assert.equal(JSON.stringify(invalid.result).includes(root), false);
    assert.equal(JSON.stringify(invalid.result).includes("private.md"), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("restore gives a note back under its old name, never over another note or into a missing folder", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "create-restore-"));
  const handlers = new Map<string, (req: any, res: any) => void>();
  const app = { vault: { adapter: { getBasePath: () => root }, getAbstractFileByPath: () => null } } as unknown as App;
  const routes = createNoteCreateRoutes(app, { binding: () => "a".repeat(64), enabled: () => true })!;
  routes.mount({ addRoute: url => ({ post: fn => { handlers.set(url, fn); } }) });
  function call(suffix: string, body: unknown) {
    let code = 0; let result: any;
    const res = { status: (n: number) => { code = n; return res; }, json: (v: unknown) => { result = v; } };
    handlers.get("/extensions/obsidian-atomic-write-bridge/note-create/" + suffix)!({ body }, res);
    return { code, result };
  }
  // Reserved on Windows, and a text that a creation refuses: BOM, mixed line endings, unclosed properties.
  const name = "CON.md", content = "\uFEFF---\ntitle: a\r\nbroken";
  try {
    if (process.platform !== "win32") {
      assert.notEqual(call("preflight", { contractVersion: 1, path: name }).code, 200, "a creation still refuses this name");
      assert.equal(call("preflight", { contractVersion: 1, path: name, restore: true }).code, 200);
    }
    const p = call("preflight", { contractVersion: 1, path: "Old.md", restore: true });
    assert.equal(p.code, 200);
    const request = { contractVersion: 1, operationId: randomUUID(), path: "Old.md", content, contentSha256: noteCreateHash(content),
      bindingFingerprint: p.result.bindingFingerprint, policyDigest: p.result.policyDigest, restore: true };
    const { restore: _restore, ...creation } = request;
    assert.notEqual(call("apply", { ...creation, operationId: randomUUID() }).result.outcome, "created", "a creation still refuses this text");
    assert.deepEqual(readdirSync(root), []);
    assert.equal(call("apply", request).result.outcome, "created");
    assert.equal(readFileSync(path.join(root, "Old.md"), "utf8"), content, "the text comes back byte for byte");
    assert.equal(call("apply", { ...request, operationId: randomUUID() }).result.outcome, "conflict", "a note is never overwritten");
    assert.equal(call("preflight", { contractVersion: 1, path: "Old.md", restore: true }).result.error.reasonCode, "note_create_target_exists");
    assert.equal(call("preflight", { contractVersion: 1, path: "old.md", restore: true }).code === 200, false, "a name that differs by case only is taken");
    assert.equal(call("preflight", { contractVersion: 1, path: "Gone/Old.md", restore: true }).result.error.reasonCode, "note_create_parent_missing");
    assert.equal(call("preflight", { contractVersion: 1, path: "New.md", restore: false }).code, 400, "restore is true or absent");
    assert.deepEqual(readdirSync(root), ["Old.md"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
