#!/usr/bin/env node

import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { nativeFormatFixture } from "./fixtures/native-frontmatter-format.mjs";

// Keep this test focused on the P4 projection. The fake below is the smallest
// useful Atomic Write/Note Replace seam: the production compiler, projection
// runtime, quartet registrations, MCP SDK validation, and public error mapper
// all remain real.
process.env.MCP_WRITE_MODE = "guarded";
process.env.MCP_PROTECTED_FRONTMATTER_KEYS = "création,modification";
process.env.MCP_GUARDED_MAX_WRITE_CHARS = "100";
process.env.NODE_ENV = "test";
process.env.OBSIDIAN_RUNTIME_MODE = "live";
process.env.OBSIDIAN_API_KEY = "test-key";
process.env.OBSIDIAN_BASE_URL = "http://127.0.0.1:27123";
process.env.OBSIDIAN_VERIFY_SSL = "false";
mkdirSync(path.join(process.cwd(), ".tmp"), { recursive: true });
const testRoot = mkdtempSync(
  path.join(process.cwd(), ".tmp", "text-patch-test-"),
);
process.env.MCP_OBSIDIAN_NOTE_REPLACE_JOURNAL_PATH = path.join(
  testRoot,
  "governed-text-patch.sqlite",
);

const { InMemoryTransport } = await import("@modelcontextprotocol/server");
const { Client } = await import("@modelcontextprotocol/client");
const { McpServer } = await import("@modelcontextprotocol/server");
const { registerGovernedTextPatchTools } = await import(
  "../src/mcp-server/tools/governedTextPatchTools/registration.ts"
).catch(
  async () =>
    import("../dist/mcp-server/tools/governedTextPatchTools/registration.js"),
);
const { CONTENT_CHANGED, undoCaptureRefusal } = await import("../dist/services/operations/undoRecorder.js");
const { GovernedTextPatchRuntime } = await import(
  "../src/services/textPatchProjectionRuntime.ts"
).catch(async () => import("../dist/services/textPatchProjectionRuntime.js"));
const { inspectNativeFrontmatter, frontmatterEnvelope } = await import("../dist/services/obsidianFrontmatterFormat.js");
const { requestTaskToggle } = await import("../dist/services/taskToggleBackend.js");
const { nativeFrontmatterPatchKeys } = await import("../dist/services/frontmatterPatchCompiler.js");

const FIXTURE_PATH = "Fixture/Governed Text Patch.md";
const PROTECTED = "création: 2026-08-13";
const INITIAL = `---\n${PROTECTED}\nstatut: actif\n---\nalpha\nneedle\nomega\n`;
const SECRET = "sealed-text-patch-MUST-NOT-LEAK-9d2f";
const PUBLIC_MESSAGES = {
  VALIDATION_ERROR: "The request could not be validated.",
  FORBIDDEN: "This request is not authorized.",
  CONFLICT: "The request conflicts with the current resource state.",
  NOT_FOUND: "The requested resource was not found.",
};
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

function sha256(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function body(label) {
  return `---\n${PROTECTED}\nstatut: actif\n---\n${label}\n`;
}

function childRef(id) {
  return `obsidian-note-replace:v1:${id}`;
}

function parseId(reference) {
  return reference.slice(reference.lastIndexOf(":") + 1);
}

class FakeGovernedNoteReplaceRuntime {
  constructor() {
    this.reset();
  }

  // With Obsidian, every family applies.
  applies() {
    return true;
  }

  reset(content = INITIAL) {
    this.content = content;
    this.cachedContent = content;
    this.bindingFingerprint = sha256("fake-atomic-write-vault");
    this.plans = new Map();
    this.byKey = new Map();
    this.casRequests = 0;
    this.successfulWrites = 0;
    this.liveReads = 0;
    this.failBeforeWriteNext = false;
    this.loseResponseAfterWriteNext = false;
    this.blocked = undefined;
  }

  async readForProjection(target) {
    assert.equal(target, FIXTURE_PATH);
    this.liveReads += 1;
    if (this.onNextProjectionRead) {
      const hook = this.onNextProjectionRead;
      this.onNextProjectionRead = undefined;
      await hook();
    }
    return {
      path: target,
      content: this.content,
      sha256: sha256(this.content),
      bindingFingerprint: this.bindingFingerprint,
    };
  }

  // What the vault answers: this suite proves the way through MCP; the Bridge and native runs prove the click.
  async toggleTask(target, { line, done }, bindingFingerprint) {
    assert.equal(target, FIXTURE_PATH);
    return requestTaskToggle({
      status: async () => ({ taskToggle: this.taskToggle }),
      toggleTask: async () => ({ contractVersion: 1, bindingFingerprint: this.bindingFingerprint, ...this.taskAnswer?.(line, done) }),
    }, { path: target, line, done, bindingFingerprint });
  }

  async inspectFrontmatter(content, binding) {
    return inspectNativeFrontmatter(nativeFormatFixture(this.bindingFingerprint), content, binding);
  }

  async renderFrontmatterEntries(content, operations, binding) {
    const result = {};
    for (const entry of nativeFrontmatterPatchKeys(content, operations)) {
      const formatted = await this.inspectFrontmatter(`---\n${JSON.stringify({ [entry.key]: entry.value })}\n---\n`, binding);
      result[entry.normalized] = frontmatterEnvelope(formatted.content).yaml;
    }
    return result;
  }

  async applyPreflightMatches(reference) {
    const plan = this.required(reference);
    this.preflightReads = (this.preflightReads ?? 0) + 1;
    return (
      sha256(this.content) === plan.beforeSha256 &&
      plan.bindingFingerprint === this.bindingFingerprint
    );
  }

  findPlanByIdempotencyKey(key) {
    const plan = this.byKey.get(key);
    return plan && this.view(plan);
  }

  inspect(reference) {
    const plan = this.plans.get(parseId(reference));
    if (!plan) throw new Error("unknown fake plan");
    return this.view(plan);
  }

  async plan(input) {
    const id = randomUUID();
    const plan = {
      operationId: id,
      idempotencyKey: input.idempotencyKey,
      idempotencyIdentity: input.idempotencyIdentity,
      path: input.path,
      beforeSha256: input.expectedBeforeSha256 ?? sha256(this.content),
      afterSha256: sha256(input.nextContent),
      bindingFingerprint:
        input.expectedBindingFingerprint ?? this.bindingFingerprint,
      nextContent: input.nextContent,
      projection: input.projection,
      frontmatterFormat: input.frontmatterFormat,
      status: "planned",
    };
    this.plans.set(id, plan);
    this.byKey.set(input.idempotencyKey, plan);
    return this.receipt(plan);
  }

  async apply(reference, idempotencyKey) {
    const plan = this.required(reference, idempotencyKey);
    if (
      plan.status === "committed" ||
      plan.status === "conflict" ||
      plan.status === "rejected"
    ) {
      return this.receipt(plan);
    }
    if (plan.status === "applying" || plan.status === "outcome_unknown") {
      return this.receipt(plan);
    }
    plan.status = "applying";
    if (this.failBeforeWriteNext) {
      this.failBeforeWriteNext = false;
      plan.status = "outcome_unknown";
      return this.receipt(plan);
    }
    if (this.blocked) {
      const gate = this.blocked;
      this.blocked = undefined;
      gate.entered();
      await gate.released;
    }
    this.casRequests += 1;
    if (sha256(this.content) !== plan.beforeSha256) {
      plan.status = "conflict";
      return this.receipt(plan);
    }
    this.content = plan.nextContent;
    this.cachedContent = this.content;
    this.successfulWrites += 1;
    plan.status = "committed";
    // The write committed, but the caller loses the response. Status must
    // reconcile the durable receipt without issuing a second CAS.
    if (this.loseResponseAfterWriteNext) {
      this.loseResponseAfterWriteNext = false;
      throw new Error("simulated lost Atomic Write response");
    }
    return this.receipt(plan);
  }

  async status(reference) {
    return this.receipt(this.required(reference));
  }

  async recover(reference, idempotencyKey) {
    const plan = this.required(reference, idempotencyKey);
    if (plan.status === "outcome_unknown") {
      if (sha256(this.content) === plan.beforeSha256) {
        this.casRequests += 1;
        this.content = plan.nextContent;
        this.cachedContent = this.content;
        this.successfulWrites += 1;
        plan.status = "committed";
      } else if (sha256(this.content) === plan.afterSha256) {
        plan.status = "committed";
      } else {
        plan.status = "conflict";
      }
    }
    return this.receipt(plan);
  }

  blockNextCas() {
    let enteredResolve;
    let releaseResolve;
    const entered = new Promise((resolve) => (enteredResolve = resolve));
    const released = new Promise((resolve) => (releaseResolve = resolve));
    this.blocked = {
      entered: () => enteredResolve(),
      released,
      release: () => releaseResolve(),
    };
    return {
      entered,
      release: () => this.blocked?.release() ?? releaseResolve(),
    };
  }

  required(reference, expectedKey) {
    const plan = this.plans.get(parseId(reference));
    if (
      !plan ||
      (expectedKey !== undefined && plan.idempotencyKey !== expectedKey)
    ) {
      throw new Error("unknown or mismatched fake plan");
    }
    return plan;
  }

  view(plan) {
    return {
      operationId: plan.operationId,
      idempotencyKey: plan.idempotencyKey,
      idempotencyIdentity: plan.idempotencyIdentity,
      path: plan.path,
      beforeSha256: plan.beforeSha256,
      afterSha256: plan.afterSha256,
      bindingFingerprint: plan.bindingFingerprint,
      status: plan.status,
      projection: structuredClone(plan.projection),
      frontmatterFormat: plan.frontmatterFormat,
    };
  }

  receipt(plan) {
    const phase =
      plan.status === "planned"
        ? "planned"
        : plan.status === "applying"
          ? "applying"
          : "terminal";
    const recoverable =
      plan.status === "applying" || plan.status === "outcome_unknown";
    return {
      contractVersion: 1,
      operationId: plan.operationId,
      idempotencyKey: plan.idempotencyKey,
      operationKind: "obsidian.note.replace",
      planRef: childRef(plan.operationId),
      planDigest: sha256(`${plan.operationId}:${plan.afterSha256}`),
      phase,
      outcome:
        plan.status === "planned" || plan.status === "applying"
          ? null
          : plan.status,
      backend: {
        kind: "fake-atomic-write",
        bindingFingerprint: plan.bindingFingerprint,
      },
      target: { kind: "vault-markdown-note", logicalRef: plan.path },
      ...undoCaptureRefusal({ status: plan.status, failure: CONTENT_CHANGED }),
      beforeProof: { kind: "sha256", digest: plan.beforeSha256 },
      ...(plan.status === "committed"
        ? { afterProof: { kind: "sha256", digest: plan.afterSha256 } }
        : {}),
      postflight: {
        status:
          plan.status === "committed"
            ? "verified"
            : plan.status === "applying"
              ? "pending"
              : phase === "terminal"
                ? "unverified"
                : "not_started",
      },
      frontmatterFormat: plan.frontmatterFormat,
      admittedAt: "2026-08-31T00:00:00.000Z",
      updatedAt: "2026-08-31T00:00:00.000Z",
      recoveryAllowed: recoverable,
      applyAllowed: plan.status === "planned",
    };
  }
}

async function startClient(noteRuntime, capabilities = {}, onElicit) {
  const server = new McpServer({
    name: "governed-text-patch-test",
    version: "1.0.0",
  });
  await registerGovernedTextPatchTools(server, noteRuntime);
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client(
    { name: "governed-text-patch-test-client", version: "1.0.0" },
    { capabilities },
  );
  if (onElicit) client.setRequestHandler("elicitation/create", onElicit);
  await client.connect(clientTransport);
  return { client, close: () => client.close().catch(() => undefined) };
}

const observed = [];
function parseResult(result) {
  const text = result.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n");
  return JSON.parse(text || "null");
}
async function call(session, name, args, expectedError = false) {
  try {
    const result = await session.client.callTool({ name, arguments: { responseMode: "detailed", ...args } });
    observed.push(JSON.stringify(result));
    assert.equal(
      Boolean(result.isError),
      expectedError,
      `${name} error status`,
    );
    return { result, payload: parseResult(result) };
  } catch (error) {
    assert.equal(expectedError, true, `${name} unexpected transport error`);
    const text = String(error);
    observed.push(text);
    return { result: error, payload: { transportError: text } };
  }
}
function assertPublicError(payload, code, label) {
  assert.ok(
    payload.error,
    `${label} did not return an MCP error: ${JSON.stringify(payload)}`,
  );
  assert.equal(payload.error.code, code, `${label} code`);
  assert.equal(
    payload.error.message,
    PUBLIC_MESSAGES[code],
    `${label} public message`,
  );
  const requestId = payload.requestId ?? payload.error.details?.requestId;
  assert.match(requestId ?? "", UUID, `${label} request id`);
  assert.equal(
    payload.error.details?.requestId,
    requestId,
    `${label} request id details`,
  );
}

const { TEXT_PATCH_REFUSAL_CODES, TEXT_PATCH_REFUSAL_MESSAGES, textPatchRefusalWithoutTools } = await import("../dist/services/textPatchRefusals.js");
const { mentionsHiddenTool } = await import("../dist/mcp-server/toolExposureGuidance.js");
// No refusal sends the AI to a tool it does not have, whatever its profile.
for (const code of TEXT_PATCH_REFUSAL_CODES) {
  assert.equal(textPatchRefusalWithoutTools(code, () => true), undefined, `${code} keeps its usual text`);
  const message = textPatchRefusalWithoutTools(code, () => false)?.message ?? TEXT_PATCH_REFUSAL_MESSAGES[code];
  assert.equal(mentionsHiddenTool(message, new Set()), false, `${code} names a tool that is not listed`);
}
// A compiler refusal names its closed reason and the matching action (06/11/2026:
// a replace_literal on a task line came back as a bare "could not be validated").
function assertTextPatchRefusal(payload, reasonCode, label) {
  assertPublicErrorShape(payload, "VALIDATION_ERROR", label);
  assert.equal(payload.error.details?.reasonCode, reasonCode, `${label} reasonCode`);
  assert.equal(
    payload.error.message,
    TEXT_PATCH_REFUSAL_MESSAGES[reasonCode] ?? PUBLIC_MESSAGES.VALIDATION_ERROR,
    `${label} action message`,
  );
  assert.doesNotMatch(JSON.stringify(payload), /do not touch|statut: actif|needle|introduced|prefix/u, `${label} echoes no patch text`);
}
function assertPublicErrorShape(payload, code, label) {
  assert.ok(payload.error, `${label} did not return an MCP error: ${JSON.stringify(payload)}`);
  assert.equal(payload.error.code, code, `${label} code`);
  const requestId = payload.requestId ?? payload.error.details?.requestId;
  assert.match(requestId ?? "", UUID, `${label} request id`);
}

const fake = new FakeGovernedNoteReplaceRuntime();
const first = await startClient(fake);
const second = await startClient(fake);
try {
  const listed = await first.client.listTools();
  const tools = listed.tools
    .filter((tool) => tool.name.startsWith("obsidian_text_patch_"))
    .sort((a, b) => a.name.localeCompare(b.name));
  assert.deepEqual(
    tools.map((tool) => tool.name),
    [
      "obsidian_text_patch_apply",
      "obsidian_text_patch_plan",
      "obsidian_text_patch_recover",
      "obsidian_text_patch_status",
    ],
  );
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  assert.deepEqual(byName.get("obsidian_text_patch_plan")?.annotations, {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  });
  assert.deepEqual(byName.get("obsidian_text_patch_status")?.annotations, {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  });
  for (const name of [
    "obsidian_text_patch_apply",
    "obsidian_text_patch_recover",
  ])
    assert.deepEqual(byName.get(name)?.annotations, {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    });

  // The guarded write limit is expressed in JavaScript string characters, as
  // it is for the governed note-replace runtime. This fixture is intentionally
  // below the 100-character limit but above it in UTF-8 bytes.
  fake.reset(body("needle"));
  const multibyte = await call(first, "obsidian_text_patch_plan", {
    path: FIXTURE_PATH,
    operations: [
      { op: "replace_literal", search: "needle", replacement: "é".repeat(30) },
    ],
    idempotencyKey: "multibyte-under-character-limit",
  });
  assert.equal(multibyte.payload.phase, "planned");
  assert.ok(multibyte.payload.projection.proof.nextContentSha256);
  const multibyteContent = body("é".repeat(30));
  assert.ok(multibyteContent.length <= 100);
  assert.ok(Buffer.byteLength(multibyteContent, "utf8") > 100);

  const overCharacters = await call(
    first,
    "obsidian_text_patch_plan",
    {
      path: FIXTURE_PATH,
      operations: [
        {
          op: "replace_literal",
          search: "needle",
          replacement: "x".repeat(101),
        },
      ],
      idempotencyKey: "over-character-limit",
    },
    true,
  );
  assertPublicError(overCharacters.payload, "FORBIDDEN", "character limit");

  fake.reset(`---\n${PROTECTED}\nstatut: 'actif' # ancien\ntags: [un, deux]\n---\nneedle\n`);
  const legacy = await call(first, "obsidian_text_patch_plan", { path: FIXTURE_PATH,
    operations: [{ op: "replace_literal", search: "needle", replacement: "nouveau" }], idempotencyKey: "legacy-normalization" });
  assert.equal(legacy.payload.frontmatterFormat.normalization.applied, false);
  assert.equal(fake.casRequests, 0);
  const legacyResult = await call(first, "obsidian_text_patch_apply", { planRef: legacy.payload.planRef, idempotencyKey: "legacy-normalization" });
  assert.equal(legacyResult.payload.outcome, "committed");
  assert.equal(fake.content, `---\n${PROTECTED}\nstatut: 'actif' # ancien\ntags: [un, deux]\n---\nnouveau\n`);
  assert.equal((await call(first, "obsidian_text_patch_status", { planRef: legacy.payload.planRef, responseMode: "compact" })).payload.frontmatterFormat.normalization.applied, false);

  fake.reset(`---\r\n${PROTECTED}\r\nstatut: 'actif'\r\n---\r\nneedle\r\n`);
  const crlf = await call(first, "obsidian_text_patch_plan", { path: FIXTURE_PATH,
    operations: [{ op: "replace_literal", search: "needle", replacement: "été" }],
    frontmatterOperations: [{ op: "set", key: "tags", value: ["un", "deux"] }], idempotencyKey: "crlf-native" });
  assert.equal(crlf.payload.frontmatterFormat.normalization.applied, false);
  assert.equal((await call(first, "obsidian_text_patch_apply", { planRef: crlf.payload.planRef, idempotencyKey: "crlf-native" })).payload.outcome, "committed");
  assert.equal(fake.content, `---\r\n${PROTECTED}\r\nstatut: 'actif'\r\ntags:\r\n  - un\r\n  - deux\r\n---\r\nété\r\n`);

  // Lines sent with plain line feeds are found in a CRLF note, and none is written alone.
  fake.reset(`---\r\n${PROTECTED}\r\n---\r\nneedle\r\nnext\r\nlast\r\n`);
  const lines = await call(first, "obsidian_text_patch_plan", { path: FIXTURE_PATH,
    operations: [{ op: "replace_literal", search: "needle\nnext", replacement: "one\ntwo" }], idempotencyKey: "crlf-lines" });
  assert.equal(lines.payload.phase, "planned", JSON.stringify(lines.payload));
  assert.equal((await call(first, "obsidian_text_patch_apply", { planRef: lines.payload.planRef, idempotencyKey: "crlf-lines" })).payload.outcome, "committed");
  assert.equal(fake.content, `---\r\n${PROTECTED}\r\n---\r\none\r\ntwo\r\nlast\r\n`);

  fake.reset();
  const operations = [
    { op: "prepend_body", text: "prefix\n" },
    { op: "replace_literal", search: "needle", replacement: "target" },
    { op: "append_body", text: "suffix\n" },
  ];
  const plan = await call(first, "obsidian_text_patch_plan", {
    path: FIXTURE_PATH,
    operations,
    idempotencyKey: "nominal",
  });
  assert.equal(plan.payload.phase, "planned");
  assert.equal(plan.payload.operationKind, "obsidian.text.patch");
  assert.equal(plan.payload.projection.proof.operationCount, 3);
  assert.equal(Object.hasOwn(plan.payload.projection, "intentDigest"), false);
  assert.equal(
    Object.hasOwn(plan.payload.projection.proof, "patchDigest"),
    false,
  );
  assert.equal(fake.casRequests, 0);
  assert.equal(JSON.stringify(plan.payload).includes("prefix"), false);
  const replay = await call(first, "obsidian_text_patch_plan", {
    path: FIXTURE_PATH,
    operations: [
      operations[0],
      { ...operations[1], occurrence: "unique" },
      operations[2],
    ],
    idempotencyKey: "nominal",
  });
  assert.equal(replay.payload.operationId, plan.payload.operationId);
  const plannedStatus = await call(first, "obsidian_text_patch_status", {
    planRef: plan.payload.planRef,
  });
  assert.equal(plannedStatus.payload.phase, "planned");
  assert.equal(Object.hasOwn(plannedStatus.payload, "idempotencyKey"), false);
  assert.equal(
    JSON.stringify(plannedStatus.payload).includes("prefix\\n"),
    false,
  );
  const rebound = await call(
    first,
    "obsidian_text_patch_plan",
    {
      path: FIXTURE_PATH,
      operations: [
        { op: "replace_literal", search: "needle", replacement: "different" },
      ],
      idempotencyKey: "nominal",
    },
    true,
  );
  assertPublicError(rebound.payload, "CONFLICT", "same key/different intent");
  const wrongKey = await call(
    first,
    "obsidian_text_patch_apply",
    { planRef: plan.payload.planRef, idempotencyKey: "wrong-key" },
    true,
  );
  assertPublicError(wrongKey.payload, "CONFLICT", "apply key binding");
  const applied = await call(first, "obsidian_text_patch_apply", {
    planRef: plan.payload.planRef,
    idempotencyKey: "nominal",
  });
  assert.equal(applied.payload.outcome, "committed");
  assert.equal(
    fake.content,
    `---\n${PROTECTED}\nstatut: actif\n---\nprefix\nalpha\ntarget\nomega\nsuffix\n`,
  );
  const writes = fake.successfulWrites;
  await call(first, "obsidian_text_patch_apply", {
    planRef: plan.payload.planRef,
    idempotencyKey: "nominal",
  });
  assert.equal(fake.successfulWrites, writes);

  fake.reset(
    `---\n${PROTECTED}\nstatut: actif\n---\n- [ ] do not touch\nbody\n`,
  );
  for (const [label, args] of [
    [
      "frontmatter",
      {
        path: FIXTURE_PATH,
        operations: [
          {
            op: "replace_literal",
            search: "statut: actif",
            replacement: "statut: nope",
          },
        ],
        idempotencyKey: "reject-frontmatter",
      },
    ],
    [
      "task",
      {
        path: FIXTURE_PATH,
        operations: [
          {
            op: "replace_literal",
            search: "- [ ] do not touch",
            replacement: "done",
          },
        ],
        idempotencyKey: "reject-task",
      },
    ],
    [
      "path",
      {
        path: "../outside.md",
        operations: [{ op: "append_body", text: "x" }],
        idempotencyKey: "reject-path",
      },
    ],
    [
      "regex",
      {
        path: FIXTURE_PATH,
        operations: [
          {
            op: "replace_literal",
            search: { pattern: "body", marker: SECRET },
            replacement: "x",
          },
        ],
        idempotencyKey: "reject-regex",
      },
    ],
  ]) {
    const rejected = await call(first, "obsidian_text_patch_plan", args, true);
    if (label === "regex") {
      assert.equal(rejected.payload.transportError.includes(SECRET), false);
    } else {
      assertTextPatchRefusal(rejected.payload, {
        frontmatter: "literal_not_found",
        task: "task_line_touched",
        path: "text_patch_path_invalid",
      }[label], label);
    }
  }
  for (const [label, content, operations] of [
    [
      "bare CR frontmatter source",
      "---\rtitle: unsafe\r---\rneedle\r",
      [{ op: "replace_literal", search: "needle", replacement: "patched" }],
    ],
    [
      "bare CR task source",
      "- [ ] real task\rneedle\r",
      [{ op: "replace_literal", search: "[ ]", replacement: "[x]" }],
    ],
    [
      "introduced bare CR",
      body("needle"),
      [{ op: "append_body", text: "\rintroduced" }],
    ],
    [
      "BOM prepended",
      "needle\n",
      [{ op: "prepend_body", text: "\uFEFFprefix\n" }],
    ],
  ]) {
    fake.reset(content);
    const rejected = await call(
      first,
      "obsidian_text_patch_plan",
      {
        path: FIXTURE_PATH,
        operations,
        idempotencyKey: `encoding-${label.toLowerCase().replace(/[^a-z0-9]+/gu, "-")}`,
      },
      true,
    );
    assertTextPatchRefusal(rejected.payload, {
      "bare CR frontmatter source": "markdown_line_ending_unsupported",
      "bare CR task source": "markdown_line_ending_unsupported",
      "introduced bare CR": "markdown_line_ending_unsupported",
      "BOM prepended": "markdown_bom_unsupported",
    }[label], label);
    assert.equal(fake.casRequests, 0, `${label} fails before CAS`);
  }
  // Tick a task: the plan shows the lines, and nothing else returns them.
  const TASK = "Water plants 🔁 every day";
  fake.reset(body(`- [ ] ${TASK}`));
  fake.taskToggle = { contractVersion: 1, supported: true };
  fake.taskAnswer = (line) => ({ lines: ["- [ ] next", line.replace("[ ]", "[x]")] });
  const taskArgs = { path: FIXTURE_PATH, operations: [{ op: "complete_task", text: "Water plants" }], idempotencyKey: "tick-task" };
  const shown = [{ operationIndex: 0, line: 5, before: `- [ ] ${TASK}`, after: ["- [ ] next", `- [x] ${TASK}`] }];
  for (const responseMode of ["compact", "detailed"]) {
    const planned = await call(first, "obsidian_text_patch_plan", { ...taskArgs, responseMode });
    assert.deepEqual(planned.payload.taskChanges, shown, `the ${responseMode} plan shows the task lines`);
    taskArgs.planRef = planned.payload.planRef;
  }
  assert.equal(fake.content, body(`- [ ] ${TASK}`), "planning writes nothing");
  const taskRef = { planRef: taskArgs.planRef, idempotencyKey: taskArgs.idempotencyKey };
  delete taskArgs.planRef;
  const appliedTask = await call(first, "obsidian_text_patch_apply", taskRef);
  assert.equal(fake.content, body(`- [ ] next\n- [x] ${TASK}`));
  const taskStatus = await call(first, "obsidian_text_patch_status", { planRef: taskRef.planRef });
  assert.equal(taskStatus.payload.outcome, "committed");
  for (const { payload } of [appliedTask, taskStatus]) assert.doesNotMatch(JSON.stringify(payload), /Water plants/u);

  // Each refusal says what to do. A choice between twins needs their place, not their text.
  let refusals = 0;
  const refuseTask = async (content, operation, reasonCode) => {
    fake.reset(content);
    const { payload } = await call(first, "obsidian_text_patch_plan",
      { path: FIXTURE_PATH, operations: [{ op: "complete_task", ...operation }], idempotencyKey: `tick-refused-${refusals += 1}` }, true);
    assertTextPatchRefusal(payload, reasonCode, reasonCode);
    assert.equal(fake.plans.size, 0, `${reasonCode} seals no plan`);
    return payload.error.details;
  };
  const twins = await refuseTask(body("- [ ] Same\n## Later\n- [ ] Same"), { text: "Same" }, "task_ambiguous");
  assert.deepEqual(twins.taskCandidates, [{ line: 5, heading: null, ticked: false }, { line: 7, heading: "Later", ticked: false }]);
  assert.equal(twins.taskCandidateCount, 2);
  await refuseTask(body("- [ ] Ship {{operonId:: 01ABC}}"), { text: "Ship" }, "operon_task_refused");
  for (const refusal of ["tasks_plugin_required", "task_already_in_state", "task_requires_obsidian"]) {
    fake.taskAnswer = () => ({ refusal });
    await refuseTask(body(`- [ ] ${TASK}`), { text: TASK }, refusal);
  }
  fake.taskToggle = undefined; // a Bridge that came before this route
  await refuseTask(body(`- [ ] ${TASK}`), { text: TASK }, "task_toggle_bridge_upgrade_required");

  fake.reset(INITIAL);
  const runtimeForCompilerBoundary = new GovernedTextPatchRuntime(fake);
  await assert.rejects(
    runtimeForCompilerBoundary.plan({
      path: FIXTURE_PATH,
      operations: [
        { op: "replace_literal", search: /body/u, replacement: "x" },
      ],
      idempotencyKey: "reject-regex-direct",
    }),
    /Regular expressions are not supported/u,
    "compiler rejects regular expressions before CAS",
  );
  assert.equal(fake.casRequests, 0, "boundary rejects happen before CAS");

  fake.reset("");
  const emptyNotePlan = await call(first, "obsidian_text_patch_plan", {
    path: FIXTURE_PATH,
    operations: [{ op: "append_body", text: "content from zero bytes" }],
    idempotencyKey: "existing-empty-note",
  });
  assert.equal(emptyNotePlan.payload.phase, "planned");
  assert.equal(fake.casRequests, 0, "planning an empty note performs no CAS");
  const emptyNoteCommit = await call(first, "obsidian_text_patch_apply", {
    planRef: emptyNotePlan.payload.planRef,
    idempotencyKey: "existing-empty-note",
  });
  assert.equal(emptyNoteCommit.payload.outcome, "committed");
  assert.equal(fake.content, "content from zero bytes");

  fake.reset();
  const raceRuntime = new GovernedTextPatchRuntime(fake);
  const raceInput = {
    path: FIXTURE_PATH,
    operations: [
      { op: "replace_literal", search: "needle", replacement: "race-winner" },
    ],
    idempotencyKey: "plan-read-race",
  };
  let durableRaceWinner;
  fake.onNextProjectionRead = async () => {
    durableRaceWinner = await raceRuntime.plan(raceInput);
    fake.content = body("third-party-without-target");
  };
  const raceReplay = await raceRuntime.plan(raceInput);
  assert.equal(
    raceReplay.operationId,
    durableRaceWinner.operationId,
    "a compiler failure after a concurrent same-key winner must replay the durable winner",
  );
  assert.equal(fake.plans.size, 1);

  fake.reset();
  const stalePlan = await call(first, "obsidian_text_patch_plan", {
    path: FIXTURE_PATH,
    operations: [
      { op: "replace_literal", search: "needle", replacement: "stale" },
    ],
    idempotencyKey: "stale",
  });
  fake.content = body("third-party\nneedle");
  const stale = await call(first, "obsidian_text_patch_apply", {
    planRef: stalePlan.payload.planRef,
    idempotencyKey: "stale",
  });
  assert.equal(stale.payload.outcome, "conflict");
  assert.equal(stale.payload.refusal?.reasonCode, "content_changed_since_plan");
  assert.equal(fake.successfulWrites, 0);

  fake.reset();
  const clientA = await call(first, "obsidian_text_patch_plan", {
    path: FIXTURE_PATH,
    operations: [
      { op: "replace_literal", search: "needle", replacement: "client-a" },
    ],
    idempotencyKey: "client-a",
  });
  const clientB = await call(second, "obsidian_text_patch_plan", {
    path: FIXTURE_PATH,
    operations: [
      { op: "replace_literal", search: "needle", replacement: "client-b" },
    ],
    idempotencyKey: "client-b",
  });
  const gate = fake.blockNextCas();
  const firstApply = call(first, "obsidian_text_patch_apply", {
    planRef: clientA.payload.planRef,
    idempotencyKey: "client-a",
  });
  await gate.entered;
  const loser = await call(second, "obsidian_text_patch_apply", {
    planRef: clientB.payload.planRef,
    idempotencyKey: "client-b",
  });
  gate.release();
  const winner = await firstApply;
  assert.deepEqual(
    new Set([winner.payload.outcome, loser.payload.outcome]),
    new Set(["committed", "conflict"]),
  );
  assert.equal(fake.successfulWrites, 1);

  fake.reset();
  const concurrent = await call(first, "obsidian_text_patch_plan", {
    path: FIXTURE_PATH,
    operations: [
      { op: "replace_literal", search: "needle", replacement: "once" },
    ],
    idempotencyKey: "concurrent",
  });
  const concurrentGate = fake.blockNextCas();
  const inFlight = call(first, "obsidian_text_patch_apply", {
    planRef: concurrent.payload.planRef,
    idempotencyKey: "concurrent",
  });
  await concurrentGate.entered;
  const observing = await call(second, "obsidian_text_patch_apply", {
    planRef: concurrent.payload.planRef,
    idempotencyKey: "concurrent",
  });
  assert.equal(observing.payload.phase, "applying");
  concurrentGate.release();
  assert.equal((await inFlight).payload.outcome, "committed");
  assert.equal(fake.successfulWrites, 1);

  fake.reset();
  fake.loseResponseAfterWriteNext = true;
  const lostPlan = await call(first, "obsidian_text_patch_plan", {
    path: FIXTURE_PATH,
    operations: [
      { op: "replace_literal", search: "needle", replacement: "lost" },
    ],
    idempotencyKey: "lost",
  });
  const lost = await call(
    first,
    "obsidian_text_patch_apply",
    { planRef: lostPlan.payload.planRef, idempotencyKey: "lost" },
    true,
  );
  const lostStatus = await call(first, "obsidian_text_patch_status", {
    planRef: lostPlan.payload.planRef,
  });
  assert.equal(lostStatus.payload.outcome, "committed");
  assert.equal(fake.content.includes("lost"), true);

  fake.reset();
  fake.failBeforeWriteNext = true;
  const recoverPlan = await call(first, "obsidian_text_patch_plan", {
    path: FIXTURE_PATH,
    operations: [
      { op: "replace_literal", search: "needle", replacement: "recovered" },
    ],
    idempotencyKey: "recover",
  });
  const unknown = await call(first, "obsidian_text_patch_apply", {
    planRef: recoverPlan.payload.planRef,
    idempotencyKey: "recover",
  });
  assert.equal(unknown.payload.outcome, "outcome_unknown");
  assert.equal(
    (
      await call(first, "obsidian_text_patch_status", {
        planRef: recoverPlan.payload.planRef,
      })
    ).payload.outcome,
    "outcome_unknown",
  );
  assert.equal(
    (
      await call(first, "obsidian_text_patch_recover", {
        planRef: recoverPlan.payload.planRef,
        idempotencyKey: "recover",
      })
    ).payload.outcome,
    "committed",
  );
  assert.equal(fake.content.includes("recovered"), true);

  fake.reset(`---\n${PROTECTED}\nstatut: actif\n---\nremove-me`);
  const empty = await call(first, "obsidian_text_patch_plan", {
    path: FIXTURE_PATH,
    operations: [
      { op: "replace_literal", search: "remove-me", replacement: "" },
    ],
    idempotencyKey: "empty-body",
  });
  await call(first, "obsidian_text_patch_apply", {
    planRef: empty.payload.planRef,
    idempotencyKey: "empty-body",
  });
  assert.equal(fake.content, `---\n${PROTECTED}\nstatut: actif\n---\n`);

  // Seed the shared-cache analogue through a commit, then mutate only the live
  // Atomic Write read. Planning must find live-authority, never stale cached.
  fake.reset(body("seed"));
  const seed = await call(first, "obsidian_text_patch_plan", {
    path: FIXTURE_PATH,
    operations: [
      { op: "replace_literal", search: "seed", replacement: "cached" },
    ],
    idempotencyKey: "cache-seed",
  });
  await call(first, "obsidian_text_patch_apply", {
    planRef: seed.payload.planRef,
    idempotencyKey: "cache-seed",
  });
  fake.content = body("live-authority");
  assert.notEqual(
    fake.cachedContent,
    fake.content,
    "fixture cache is deliberately stale",
  );
  const live = await call(first, "obsidian_text_patch_plan", {
    path: FIXTURE_PATH,
    operations: [
      {
        op: "replace_literal",
        search: "live-authority",
        replacement: "read-live",
      },
    ],
    idempotencyKey: "live-authority",
  });
  assert.equal(live.payload.phase, "planned");
  assert.ok(
    fake.liveReads > 0,
    "projection planning uses the runtime note read",
  );

  const redacted = await call(
    first,
    "obsidian_text_patch_plan",
    {
      path: FIXTURE_PATH,
      operations: [
        { op: "replace_literal", search: "absent", replacement: SECRET },
      ],
      idempotencyKey: "redaction",
    },
    true,
  );
  assertTextPatchRefusal(redacted.payload, "literal_not_found", "redacted parameters");
  assert.equal(JSON.stringify(redacted.payload).includes(SECRET), false, "redacted parameters echo no replacement");
  // Compatible body + YAML changes use the same sealed child, not two writes.
  fake.reset();
  const combinedInput = { path: FIXTURE_PATH, operations: [{ op: "replace_literal", search: "needle", replacement: "révisé ✅" }], frontmatterOperations: [{ op: "set", key: "statut", value: "stable" }], idempotencyKey: "combined" };
  const combined = await call(first, "obsidian_text_patch_plan", { ...combinedInput, diagnostics: true });
  assert.equal(fake.successfulWrites, 0);
  assert.equal(combined.payload.projection.sourcePreservation, "byte-identical-outside-authorized-body-and-frontmatter-ranges");
  assert.equal(combined.payload.projection.frontmatterProof.bodySha256, combined.payload.projection.proof.afterBodySha256);
  assert.equal(combined.payload.projection.composition.intermediateContentSha256, combined.payload.projection.proof.nextContentSha256);
  assert.equal(combined.payload.projection.composition.frontmatterInput, "body-patch-output");
  assert.equal(combined.payload.diagnostics.scope, "current-server-call");
  const appliedCombined = await call(first, "obsidian_text_patch_apply", { planRef: combined.payload.planRef, idempotencyKey: "combined", responseMode: "compact" });
  assert.equal(appliedCombined.payload.outcome, "committed");
  assert.equal(fake.successfulWrites, 1);
  assert.equal(fake.content, INITIAL.replace("needle", "révisé ✅").replace("statut: actif", "statut: stable"));
  assert.equal(appliedCombined.payload.projection.proof, undefined);
  const detailedCombined = await call(first, appliedCombined.payload.detailedReceipt.tool, appliedCombined.payload.detailedReceipt.arguments);
  assert.equal(detailedCombined.payload.planDigest, appliedCombined.payload.planDigest);
  assert.ok(detailedCombined.payload.projection.frontmatterProof.authorizedRanges.length > 0);
  const replayCombined = await call(first, "obsidian_text_patch_plan", { ...combinedInput, responseMode: "compact" });
  assert.equal(replayCombined.payload.planRef, combined.payload.planRef);
  await call(first, "obsidian_text_patch_apply", { planRef: combined.payload.planRef, idempotencyKey: "combined" });
  assert.equal(fake.successfulWrites, 1);
  await call(first, "obsidian_text_patch_plan", { ...combinedInput, frontmatterOperations: [{ op: "set", key: "statut", value: "other" }] }, true);
  const compactStatus = await call(first, "obsidian_text_patch_status", { planRef: combined.payload.planRef, responseMode: "compact" });
  assert.equal(compactStatus.payload.idempotencyKey, undefined);
  await call(first, "obsidian_text_patch_plan", { ...combinedInput, idempotencyKey: "combined-protected", frontmatterOperations: [{ op: "set", key: "création", value: "changed" }] }, true);
  assert.equal(fake.successfulWrites, 1);
  fake.reset();
  const staleCombined = await call(first, "obsidian_text_patch_plan", { ...combinedInput, idempotencyKey: "combined-stale" });
  fake.content = INITIAL.replace("omega", "concurrent");
  const concurrentCombinedContent = fake.content;
  const staleResult = await call(first, "obsidian_text_patch_apply", { planRef: staleCombined.payload.planRef, idempotencyKey: "combined-stale", responseMode: "compact" });
  assert.equal(staleResult.payload.outcome, "conflict");
  assert.match(staleResult.payload.refusal?.message ?? "", /new preview with a new idempotencyKey/u, "the compact answer guides too");
  assert.equal(fake.content, concurrentCombinedContent);
  assert.equal(fake.successfulWrites, 0);
  // Opt-in apply confirmation (MCP_APPLY_CONFIRMATION=elicit, dual only).
  // This in-memory pair negotiates 2025-11-25, so each question travels as a
  // classic elicitation/create through the SDK shim. The 2026-07-28
  // input_required round and the stdio proxy relay are covered end to end
  // by test-apply-confirmation-relay.mjs.
  const { APPLY_CONFIRMATION_REFUSAL_MESSAGES } = await import("../dist/services/applyConfirmation.js");
  const asked = [];
  let answer = { action: "accept", content: {} };
  const confirming = await startClient(fake, { elicitation: { form: {} } }, async (request) => {
    asked.push(request.params);
    if (answer === "throw") throw new Error("HOST-FAILURE-MARKER");
    return answer;
  });
  const savedProtocolMode = process.env.MCP_PROTOCOL_MODE;
  const savedConfirmation = process.env.MCP_APPLY_CONFIRMATION;
  const confirmationPlan = async (key) => {
    const planned = await call(confirming, "obsidian_text_patch_plan", {
      path: FIXTURE_PATH,
      operations: [{ op: "append_body", text: "sealed-ok\n" }],
      idempotencyKey: key,
    });
    return { planRef: planned.payload.planRef, idempotencyKey: key };
  };
  const assertConfirmationRefusal = (payload, reasonCode, label) => {
    assert.equal(payload.error?.details?.reasonCode, reasonCode, `${label} reasonCode`);
    assert.equal(payload.error.message, APPLY_CONFIRMATION_REFUSAL_MESSAGES[reasonCode], `${label} message`);
    assert.equal(payload.error.details.mutationMayHaveApplied, false, `${label} states no write`);
  };
  try {
    // Catches: legacy serving reading the opt-in (legacy must stay unchanged).
    delete process.env.MCP_PROTOCOL_MODE;
    process.env.MCP_APPLY_CONFIRMATION = "elicit";
    fake.reset();
    const legacyMode = await confirmationPlan("confirm-legacy-mode");
    const legacyApplied = await call(confirming, "obsidian_text_patch_apply", legacyMode);
    assert.equal(legacyApplied.payload.outcome, "committed");
    assert.equal(legacyApplied.payload.confirmation, undefined);
    assert.equal(asked.length, 0, "legacy mode never asks");

    // Catches: asking a client that never declared form elicitation; its
    // flow must stay plan → apply exactly as before.
    process.env.MCP_PROTOCOL_MODE = "dual";
    fake.reset();
    const incapable = await confirmationPlan("confirm-no-capability");
    const incapableApplied = await call(first, "obsidian_text_patch_apply", incapable);
    assert.equal(incapableApplied.payload.outcome, "committed");
    assert.equal(incapableApplied.payload.confirmation, undefined);
    assert.equal(fake.successfulWrites, 1);
    assert.equal(asked.length, 0, "no capability, no question");
    assert.equal(fake.preflightReads ?? 0, 0, "no capability, no extra read");

    // Catches: a declined or dismissed question still writing, being
    // reported as success, or consuming the plan.
    fake.reset();
    const confirmed = await confirmationPlan("confirm-decline-then-accept");
    for (const [action, reasonCode] of [
      ["decline", "apply_confirmation_declined"],
      ["cancel", "apply_confirmation_cancelled"],
    ]) {
      answer = { action };
      const refused = await call(confirming, "obsidian_text_patch_apply", confirmed, true);
      assertConfirmationRefusal(refused.payload, reasonCode, action);
      assert.equal(fake.casRequests, 0, `${action} dispatches no CAS`);
      assert.equal(fake.content, INITIAL, `${action} leaves the note unchanged`);
      const afterRefusal = await call(confirming, "obsidian_text_patch_status", { planRef: confirmed.planRef });
      assert.equal(afterRefusal.payload.phase, "planned", `${action} leaves the plan applicable`);
      assert.equal(afterRefusal.payload.applyAllowed, true);
    }
    // Catches: a host error leaking its free text, writing, or consuming the plan.
    answer = "throw";
    const hostFailure = await call(confirming, "obsidian_text_patch_apply", confirmed, true);
    assertConfirmationRefusal(hostFailure.payload, "apply_confirmation_unavailable", "host error");
    assert.equal(JSON.stringify(hostFailure.payload).includes("HOST-FAILURE-MARKER"), false);
    assert.equal(fake.casRequests, 0);
    // The question names the target and this exact plan, not its sealed text.
    asked.pop();
    assert.equal(asked.length, 2);
    assert.equal(asked[0].mode, "form");
    assert.deepEqual(asked[0].requestedSchema, { type: "object", properties: {} });
    assert.ok(asked[0].message.includes(FIXTURE_PATH));
    assert.ok(asked[0].message.includes(confirmed.planRef));
    assert.ok(asked[0].message.includes("append_body"));
    assert.equal(asked[0].message.includes("sealed-ok"), false);

    // Catches: an accepted question writing anything but the sealed plan,
    // writing twice, or the receipt overstating who approved.
    answer = { action: "accept", content: {} };
    const accepted = await call(confirming, "obsidian_text_patch_apply", { ...confirmed, responseMode: "compact" });
    assert.equal(accepted.payload.outcome, "committed");
    assert.equal(accepted.payload.confirmation, "elicited");
    assert.equal(fake.casRequests, 1);
    assert.equal(fake.content, `${INITIAL}sealed-ok\n`);
    assert.equal(asked.length, 3);
    // Catches: replaying a committed plan asking (and writing) again.
    const replayed = await call(confirming, "obsidian_text_patch_apply", confirmed);
    assert.equal(replayed.payload.outcome, "committed");
    assert.equal(replayed.payload.confirmation, undefined);
    assert.equal(asked.length, 3, "a terminal plan is not asked again");
    assert.equal(fake.casRequests, 1);

    // Catches: asking to confirm a plan whose CAS predicate already fails.
    fake.reset();
    const stale = await confirmationPlan("confirm-stale");
    fake.content = INITIAL.replace("omega", "concurrent");
    const staleRefusal = await call(confirming, "obsidian_text_patch_apply", stale, true);
    assertConfirmationRefusal(staleRefusal.payload, "apply_confirmation_target_changed", "stale");
    assert.equal(asked.length, 3, "a stale plan is not asked");
    assert.equal(fake.casRequests, 0);

    // Catches: an unknown mode silently disabling the confirmation.
    process.env.MCP_APPLY_CONFIRMATION = "sometimes";
    fake.reset();
    const invalidMode = await confirmationPlan("confirm-invalid-mode");
    await call(confirming, "obsidian_text_patch_apply", invalidMode, true);
    assert.equal(fake.casRequests, 0, "an invalid mode fails closed");
  } finally {
    if (savedProtocolMode === undefined) delete process.env.MCP_PROTOCOL_MODE;
    else process.env.MCP_PROTOCOL_MODE = savedProtocolMode;
    if (savedConfirmation === undefined) delete process.env.MCP_APPLY_CONFIRMATION;
    else process.env.MCP_APPLY_CONFIRMATION = savedConfirmation;
    await confirming.close();
  }

  for (const result of observed)
    assert.equal(
      result.includes(SECRET),
      false,
      "sealed text leaked in MCP response",
    );
  console.log(
    "PASS: MCP quartet registration, guarded character-limit units, projection proof, no-write planning, exact replay/conflict fencing, body-only rejection, task lines shown by the plan only, stale and concurrent CAS, lost-response status, exact recovery, empty-body literal replacement, cache authority, opt-in apply confirmation (legacy/no-capability unchanged, decline/cancel/stale write nothing, accept writes once), and redaction.",
  );
} finally {
  await second.close();
  await first.close();
  rmSync(testRoot, { recursive: true, force: true });
}
