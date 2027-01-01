import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { load } from "js-yaml";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { nativeFormatFixture } from "./fixtures/native-frontmatter-format.mjs";
const root = mkdtempSync(path.join(os.tmpdir(), "creation-date-test-"));
Object.assign(process.env, {
  NODE_ENV: "test",
  MCP_WRITE_MODE: "guarded",
  OBSIDIAN_RUNTIME_MODE: "live",
  OBSIDIAN_API_KEY: "test",
  MCP_PROTECTED_FRONTMATTER_KEYS: "création,modification",
  MCP_OBSIDIAN_NOTE_REPLACE_JOURNAL_PATH: path.join(root, "journal.sqlite"),
});
const { createGovernedNoteReplaceRuntime } = await import(
  "../dist/mcp-server/tools/governedNoteReplaceTools/runtime.js"
);
const { GovernedTextPatchRuntime } = await import(
  "../dist/services/textPatchProjectionRuntime.js"
);
const { GovernedFrontmatterRuntime } = await import(
  "../dist/services/frontmatterProjectionRuntime.js"
);
const { governedResponse } = await import(
  "../dist/services/governedResponse.js"
);
const { preparationPlanRejection } = await import("../dist/services/obsidianFrontmatterFormat.js");
const { publicMcpToolErrorPayload } = await import(
  "../dist/utils/internal/errorHandler.js"
);
const { McpError, BaseErrorCode } = await import("../dist/types-global/errors.js");
const hash = (value) => createHash("sha256").update(value).digest("hex");
const initial = "---\r\nstatut: actif\r\n---\r\nneedle\r\n";
const nonCanonical = initial.replace("statut: actif", "statut: 'actif'");
const binding = hash("test-vault");
let createdKey = "création",
  modifiedKey = "modification",
  failPreparation = false;
let managed = true;
let formatAvailable = true;
let injectPreparationDrift = false;
let targetPath = "Test.md";
let preparedDate = "";
let overridePreparedDate;
let preparationGate;
let headerOnly = false; // Obsidian's own frontmatter write: LF between the two "---", the rest of the note untouched.
let content = initial,
  active = true,
  preparations = 0,
  writes = 0;
const read = () => ({
  ok: true,
  contractVersion: 1,
  path: targetPath,
  content,
  dateManagement: { managed },
  sha256: hash(content),
  size: Buffer.byteLength(content),
  bindingFingerprint: binding,
});
const fake = {
  async getAtomicWriteStatus() {
    return {
      ok: true,
      contractVersion: 1,
      datePreparation: { contractVersion: 1, supported: true, fileStatProvenance: { contractVersion: 1 } },
      frontmatterFormat: { contractVersion: 1, supported: formatAvailable },
      taskToggle: { contractVersion: 1, supported: true },
      plugin: { id: "atomic", version: "0.10.1" },
      backend: {
        kind: "obsidian-vault-process",
        bindingFingerprint: binding,
        atomicCas: true,
        writeEnabled: true,
      },
      limits: { markdownOnly: true },
      protection: {
        contractVersion: 1,
        frontmatterDateProperties: {
          integrations: active
            ? [
                {
                  pluginId: "frontmatter-date-manager",
                  createdPropertyName: createdKey,
                  modifiedPropertyName: modifiedKey,
                },
              ]
            : [],
          unsupportedIntegrations: [],
        },
      },
      settlement: {
        contractVersion: 1,
        modifiedTimeFrontmatter: {
          integrations: active
            ? [
                {
                  pluginId: "frontmatter-date-manager",
                  propertyName: modifiedKey,
                  settlementObservationDelayMs: 0,
                },
              ]
            : [],
          utcOffsetMinutes: 0,
        },
      },
    };
  },
  async readAtomicWriteNote() {
    return read();
  },
  async previewAtomicTaskToggle({ line }) {
    return { contractVersion: 1, bindingFingerprint: binding, lines: [line.replace("[ ]", "[x]")] };
  },
  async inspectAtomicFrontmatterFormat({ yaml }) { return nativeFormatFixture(binding).inspectFrontmatterFormat(yaml); },
  async prepareAtomicWriteDate(request) {
    preparations++;
    if (!active) throw new McpError(BaseErrorCode.VALIDATION_ERROR, "missing", { reasonCode: "atomic_write_creation_property_missing" });
    if (failPreparation) throw Error("technical fixture failure");
    if (preparationGate) { preparationGate.enter(); await preparationGate.wait; preparationGate = undefined; }
    assert.equal(request.expectedSha256, hash(content));
    const lineEndingsNormalized = !headerOnly && content.includes("\r\n");
    // Synthetic FDM: the file was created and last modified now (UTC fixture offset).
    const statMs = Date.now();
    preparedDate = overridePreparedDate ?? new Date(statMs).toISOString().slice(0, 16);
    content = (headerOnly ? content.replace(/(?<=^---\r\n)[^]*?(?=^---)/mu, (yaml) => yaml.replace(/\r\n/g, "\n")) : content.replace(/\r\n/g, "\n"))
      .replace(
        /^statut: (?:actif|'actif')$/mu,
        `statut: actif\n${createdKey}: ${preparedDate}\n${modifiedKey}: ${preparedDate}`,
      );
    if (injectPreparationDrift) content = content.replace("statut: actif", "statut: dérive");
    return {
      ...read(),
      datePreparation: {
        kind: "date-manager-before-plan",
        ...(lineEndingsNormalized ? { lineEndingsNormalized: true } : {}),
        message: "Note datée par le gestionnaire de dates avant le plan.",
        fileStat: { contractVersion: 1, ctimeMs: statMs, mtimeMs: statMs, ctimeUtcOffsetMinutes: 0, mtimeUtcOffsetMinutes: 0, observedAtMs: statMs },
      },
    };
  },
  async replaceAtomicWriteNote(request) {
    if (request.expectedSha256 !== hash(content)) throw Error("conflict");
    writes++;
    const beforeSha256 = hash(content);
    content = request.nextContent;
    return {
      ok: true,
      contractVersion: 1,
      path: request.path,
      beforeSha256,
      afterSha256: hash(content),
      size: Buffer.byteLength(content),
      bindingFingerprint: binding,
    };
  },
};
const runtime = createGovernedNoteReplaceRuntime(fake);
const text = new GovernedTextPatchRuntime(runtime);
const frontmatter = new GovernedFrontmatterRuntime(runtime);
try {
  const strictRequest = {
    path: targetPath,
    nextContent: initial.replace(/\r\n/g, "\n").replace("needle", "replacement"),
    idempotencyKey: "strict-date-preparation-refusal",
    expectedBeforeSha256: hash(initial),
  };
  await assert.rejects(runtime.planPublicDirect(strictRequest), error => {
    const { error: refusal } = publicMcpToolErrorPayload(error, {
      operation: "obsidian_note_replace_plan",
      toolName: "obsidian_note_replace_plan",
      params: strictRequest,
    });
    assert.equal(refusal.code, "CONFLICT");
    assert.equal(refusal.details.reasonCode, "note_replace_date_preparation_required");
    assert.equal(refusal.details.mutationMayHaveApplied, false);
    assert.match(refusal.message, /gestionnaire de dates.*relisez-la avec obsidian_read_note/u);
    return true;
  },
    "strict replacement must refuse even a matching base when date preparation would modify it");
  assert.equal(preparations, 0);
  assert.equal(content, initial);
  assert.equal(runtime.findPlanByIdempotencyKey(strictRequest.idempotencyKey), undefined);

  // BOM notes can be patched after dating. An undated source must never reach
  // the editor-based preparation, which can remove its encoding marker.
  content = "\uFEFF" + initial;
  const bomSource = content;
  for (const plan of [
    () => runtime.planPublicDirect({
      path: targetPath, nextContent: strictRequest.nextContent,
      idempotencyKey: "undated-bom-replace",
    }),
    () => text.plan({
      path: targetPath,
      operations: [{ op: "replace_literal", search: "needle", replacement: "replacement" }],
      idempotencyKey: "undated-bom-text",
    }),
    () => frontmatter.plan({
      path: targetPath,
      operations: [{ op: "set", key: "statut", value: "révisé" }],
      idempotencyKey: "undated-bom-frontmatter",
    }),
  ]) {
    await assert.rejects(plan, error => error.details?.reasonCode === "atomic_write_creation_property_missing");
    assert.equal(preparations, 0);
    assert.equal(content, bomSource);
  }
  await assert.rejects(runtime.readForProjection(targetPath), error =>
    error.details?.reasonCode === "markdown_bom_base_projection_unsupported");
  assert.equal(preparations, 0);
  assert.equal(content, bomSource);

  content = "---\n{}\n---\nneedle\n";
  await assert.rejects(text.plan({ path: targetPath, operations: [{ op: "append_body", text: "blocked" }], idempotencyKey: "empty-mapping" }), error => error.details?.reasonCode === "frontmatter_empty_mapping_date_management");
  assert.equal(preparations, 0);
  assert.equal(content, "---\n{}\n---\nneedle\n");
  content = initial;
  formatAvailable = false;
  await assert.rejects(text.plan({ path: "Test.md", operations: [{ op: "append_body", text: "blocked" }], idempotencyKey: "missing-format" }));
  assert.equal(preparations, 0);
  assert.equal(content, initial);
  formatAvailable = true;
  content = nonCanonical;
  const planned = await text.plan({
    path: "Test.md",
    operations: [
      { op: "replace_literal", search: "needle", replacement: "accepted" },
    ],
    idempotencyKey: "dated",
  });
  assert.equal(planned.phase, "planned");
  assert.equal(preparations, 1);
  assert.equal(writes, 0);
  assert.match(content, /needle/);
  assert.equal(planned.datePreparation.kind, "date-manager-before-plan");
  assert.equal(planned.datePreparation.lineEndingsNormalized, true);
  assert.equal(planned.datePreparation.frontmatterNormalization.applied, true);
  assert.equal(planned.datePreparation.frontmatterNormalization.reason, "date_preparation");
  assert.equal(planned.datePreparation.frontmatterNormalization.sourceSha256, hash(nonCanonical));
  assert.equal(planned.datePreparation.frontmatterNormalization.preparedSha256, hash(content));
  assert.match(
    planned.datePreparation.message,
    /fins de ligne normalisées par Obsidian pendant la datation/,
  );
  assert(!content.includes("\r"));
  assert.equal(
    runtime.inspect("obsidian-note-replace:v1:" + planned.operationId)
      .beforeSha256,
    hash(content),
  );
  const compact = await governedResponse(
    "obsidian_text_patch_plan",
    { responseMode: "compact" },
    async () => planned,
  );
  assert.deepEqual(compact.datePreparation, planned.datePreparation);
  const committed = await text.apply(planned.planRef, "dated", "verified");
  assert.equal(committed.outcome, "committed");
  assert.equal(committed.postflight.status, "verified");
  assert.deepEqual(committed.datePreparation, planned.datePreparation);
  assert.deepEqual(
    (await text.status(planned.planRef)).datePreparation,
    planned.datePreparation,
  );
  const after = content;
  await text.apply(planned.planRef, "dated", "verified");
  assert.equal(content, after);
  assert.equal(writes, 1);
  assert.equal(
    (await text.status(planned.planRef)).datePreparation.kind,
    "date-manager-before-plan",
  );
  // A CRLF note dated without an editor: only the lines between the two "---" become LF, and the plan says so.
  for (const source of [initial, nonCanonical]) {
    content = source;
    headerOnly = true;
    const key = `dated-header-only-${hash(source)}`;
    const headerDated = await text.plan({ path: "Test.md", operations: [{ op: "replace_literal", search: "needle", replacement: "accepted" }], idempotencyKey: key });
    headerOnly = false;
    assert.equal(headerDated.datePreparation.frontmatterNormalization.lineEndings, "LF");
    assert.deepEqual(headerDated.datePreparation.frontmatterNormalization.reformattedProperties,
      source === initial ? [] : [{ before: "statut: 'actif'", after: "statut: actif" }]);
    assert.equal((await text.apply(headerDated.planRef, key, "verified")).outcome, "committed");
    assert.match(content, /^---\r\nstatut: actif\ncréation: \S+\nmodification: \S+\n---\r\naccepted\r\n$/u);
  }
  preparations = 1;
  writes = 1;
  content = after;
  // G1 conflict remains sealed against the dated state.
  const conflict = await text.plan({
    path: "Test.md",
    operations: [{ op: "append_body", text: "trace" }],
    idempotencyKey: "conflict",
  });
  content += "human edit\n";
  const human = content;
  assert.equal(
    (await text.apply(conflict.planRef, "conflict", "verified")).outcome,
    "conflict",
  );
  assert.equal(content, human);
  assert.equal(preparations, 1);
  // Without a manager nothing would date the note: the plan needs and prepares no date.
  content = initial;
  active = false;
  const undated = await text.plan({
    path: "Test.md",
    operations: [{ op: "append_body", text: "undated" }],
    idempotencyKey: "no-manager",
  });
  assert.equal(undated.phase, "planned");
  assert.equal(undated.datePreparation, undefined);
  assert.equal(content, initial);
  // A manager enabled before apply would date the note after the write: nothing is sent.
  active = true;
  assert.notEqual((await text.apply(undated.planRef, "no-manager", "verified")).outcome, "committed");
  assert.equal(content, initial);
  assert.equal(writes, 1);
  assert.equal(preparations, 1);
  // Whole-note callers also continue while preserving only manager-produced dates.
  active = true;
  const canonicalDirect = initial.replace("statut: actif\r\n", "statut: actif\n").replace("needle", "direct");
  const direct = await runtime.planPublicDirect({
    path: "Test.md",
    nextContent: canonicalDirect,
    idempotencyKey: "direct",
  });
  assert.equal(direct.phase, "planned");
  assert.equal(direct.datePreparation.kind, "date-manager-before-plan");
  assert.equal(
    (await runtime.applyPublicDirectPlan(direct.planRef, "direct", "verified"))
      .outcome,
    "committed",
  );
  const beforeReplay = preparations;
  assert.equal(
    (
      await runtime.planPublicDirect({
        path: "Test.md",
        nextContent: canonicalDirect,
        idempotencyKey: "direct",
      })
    ).operationId,
    direct.operationId,
  );
  assert.equal(preparations, beforeReplay);
  await assert.rejects(
    runtime.planPublicDirect({
      path: "Test.md",
      nextContent: content.replace(preparedDate, "2099-01-01T10:00"),
      idempotencyKey: "protected",
    }),
    /protected frontmatter/,
  );
  content = initial;
  createdKey = "bornAt";
  modifiedKey = "changedAt";
  const custom = await frontmatter.plan({
    path: "Test.md",
    operations: [{ op: "set", key: "statut", value: "maturation" }],
    idempotencyKey: "custom-dates",
  });
  assert.equal(custom.datePreparation.kind, "date-manager-before-plan");
  assert.match(content, /bornAt: \d{4}/);
  assert(!content.includes("création:"));
  const customCommit = await frontmatter.apply(
    custom.planRef,
    "custom-dates",
    "verified",
  );
  assert.equal(customCommit.outcome, "committed");
  assert.equal(customCommit.postflight.status, "verified");
  assert.equal(load(content.split("---")[1]).statut, "maturation");
  for (const kind of ["template", "excluded-folder"]) {
    content = initial;
    managed = false;
    const callsBefore = preparations;
    const p = await text.plan({
      path: "Test.md",
      operations: [{ op: "append_body", text: "accepted " + kind }],
      idempotencyKey: kind,
    });
    assert.equal(p.datePreparation.kind, "outside-date-management");
    assert.equal(preparations, callsBefore);
    const r = await text.apply(p.planRef, kind, "verified");
    assert.equal(r.outcome, "committed");
    assert.equal(r.postflight.status, "verified");
    assert(!content.includes("bornAt:") && !content.includes("création:"));
    const stale = await text.plan({
      path: "Test.md",
      operations: [{ op: "append_body", text: "stale" }],
      idempotencyKey: kind + "-stale",
    });
    content += "human edit";
    const humanEdit = content;
    assert.equal(
      (await text.apply(stale.planRef, kind + "-stale", "verified")).outcome,
      "conflict",
    );
    assert.equal(content, humanEdit);
  }
  // The source date is protected: its spelling stays as it is when another property changes.
  content = "---\ncréation: \"2026-10-21\"\nstatut: 'actif'\n---\nbody\n";
  const quotedDate = await frontmatter.plan({ path: "Test.md", operations: [{ op: "set", key: "statut", value: "clos" }], idempotencyKey: "quoted-protected-date" });
  assert.equal(quotedDate.frontmatterFormat.normalization.applied, false);
  assert.equal((await frontmatter.apply(quotedDate.planRef, "quoted-protected-date", "verified")).outcome, "committed");
  assert.equal(content, "---\ncréation: \"2026-10-21\"\nstatut: clos\n---\nbody\n");
  managed = true;
  createdKey = "création";
  modifiedKey = "modification";
  targetPath = "Concurrent.md";
  content = initial;
  let entered;
  let release;
  const dispatched = new Promise(resolve => { entered = resolve; });
  preparationGate = { enter: entered, wait: new Promise(resolve => { release = resolve; }) };
  const beforeConcurrent = preparations;
  const first = text.plan({ path: targetPath, operations: [{ op: "append_body", text: "one" }], idempotencyKey: "concurrent-a" });
  await dispatched;
  await assert.rejects(text.plan({ path: targetPath, operations: [{ op: "append_body", text: "two" }], idempotencyKey: "concurrent-b" }), /a pu modifier ou normaliser/);
  assert.equal(preparations, beforeConcurrent + 1);
  release();
  const firstPlan = await first;
  assert.equal((await text.plan({ path: targetPath, operations: [{ op: "append_body", text: "one" }], idempotencyKey: "concurrent-a" })).planRef, firstPlan.planRef);
  assert.equal(preparations, beforeConcurrent + 1);
  targetPath = "FailedPlan.md";
  content = nonCanonical;
  await assert.rejects(text.plan({ path: targetPath, operations: [{ op: "replace_literal", search: "missing", replacement: "secret" }], idempotencyKey: "failure-after-preparation" }), error => {
    const response = preparationPlanRejection(error);
    assert.equal(response.error.reasonCode, "date_preparation_completed_plan_unverified");
    assert.equal(response.datePreparation.frontmatterNormalization.applied, true);
    assert.doesNotMatch(JSON.stringify(response), /secret|needle/);
    return true;
  });
  const afterFailurePrepCount = preparations;
  const afterFailure = await text.plan({ path: targetPath, operations: [{ op: "replace_literal", search: "needle", replacement: "okay" }], idempotencyKey: "after-failed-plan" });
  assert.equal(afterFailure.phase, "planned");
  assert.equal(preparations, afterFailurePrepCount);
  targetPath = "FailedPlanWire.md";
  content = nonCanonical;
  const { McpServer, InMemoryTransport } = await import("@modelcontextprotocol/server");
  const { Client } = await import("@modelcontextprotocol/client");
  const { registerGovernedTextPatchTools } = await import("../dist/mcp-server/tools/governedTextPatchTools/registration.js");
  const server = new McpServer({ name: "date-preparation-fixture", version: "1" });
  const client = new Client({ name: "date-preparation-client", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await registerGovernedTextPatchTools(server, runtime);
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const wire = await client.callTool({ name: "obsidian_text_patch_plan", arguments: { path: targetPath,
      operations: [{ op: "replace_literal", search: "missing", replacement: "PRIVATE_BODY" }], idempotencyKey: "wire-preparation-failed" } });
    assert.equal(wire.isError, true);
    const result = JSON.parse(wire.content[0].text);
    assert.equal(result.error.reasonCode, "date_preparation_completed_plan_unverified");
    assert.equal(result.datePreparation.frontmatterNormalization.applied, true);
    assert.doesNotMatch(JSON.stringify(wire), /PRIVATE_BODY|needle/);
  } finally { await client.close(); await server.close(); }
  targetPath = "WrongDate.md";
  content = initial;
  overridePreparedDate = "2099-01-01T10:00";
  await assert.rejects(text.plan({ path: targetPath, operations: [{ op: "append_body", text: "blocked" }], idempotencyKey: "date-outside-window" }), /a pu modifier ou normaliser/);
  assert.match(content, /2099-01-01T10:00/);
  overridePreparedDate = undefined;
  // Dating moves the lines the caller read: a `line` that chose between twins must be read again, never ticked elsewhere.
  targetPath = "Twins.md";
  content = "---\nstatut: actif\n---\n- [ ] Same\n- [ ] Same\n- [ ] Same\n";
  const tick = (line, idempotencyKey) => text.plan({ path: targetPath, operations: [{ op: "complete_task", text: "Same", line }], idempotencyKey });
  await assert.rejects(tick(6, "twin-undated"), (error) =>
    preparationPlanRejection(error)?.error.reasonCode === "date_preparation_completed_plan_unverified");
  const third = await tick(content.split("\n").lastIndexOf("- [ ] Same") + 1, "twin-reread");
  await text.apply(third.planRef, "twin-reread", "verified");
  assert.match(content, /---\n- \[ \] Same\n- \[ \] Same\n- \[x\] Same\n$/u);
  content = initial;
  targetPath = "Test2.md";
  injectPreparationDrift = true;
  await assert.rejects(text.plan({ path: targetPath, operations: [{ op: "append_body", text: "blocked" }], idempotencyKey: "preparation-drift" }), error => {
    const wire = publicMcpToolErrorPayload(error, { operation: "test", toolName: "obsidian_text_patch_plan", params: {} });
    return wire.error.details.reasonCode === "date_preparation_unverified" && wire.error.details.mutationMayHaveApplied === true;
  });
  assert.match(content, /statut: dérive/);
  targetPath = "Test.md";
  content = initial;
  injectPreparationDrift = false;
  failPreparation = true;
  const callsBeforeFailure = preparations;
  await assert.rejects(text.plan({ path: targetPath, operations: [{ op: "append_body", text: "blocked" }], idempotencyKey: "manager-failed" }), /a pu modifier ou normaliser/);
  assert.equal(preparations, callsBeforeFailure + 1);
  runtime.close();
  const reopened = createGovernedNoteReplaceRuntime(fake);
  try {
    const resumed = new GovernedTextPatchRuntime(reopened);
    failPreparation = false;
    await assert.rejects(resumed.plan({ path: targetPath, operations: [{ op: "append_body", text: "blocked" }], idempotencyKey: "new-key-must-not-replay" }), /a pu modifier ou normaliser/);
    assert.equal(preparations, callsBeforeFailure + 1);
  } finally { reopened.close(); }
  console.log(
    "PASS: FDM preparation, dated source sealing, compact/durable receipt, verified commit, replay, G1 conflict, undated edit without a manager, direct replacement, date protection.",
  );
} finally {
  runtime.close();
  rmSync(root, { recursive: true, force: true });
}
