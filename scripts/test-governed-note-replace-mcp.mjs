import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import http from "node:http";
import { nativeFormatFixture } from "./fixtures/native-frontmatter-format.mjs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
const modern = process.env.MCP_TEST_PROTOCOL_ERA === "modern";
const { Client } = await import(
  modern
    ? "@modelcontextprotocol/client"
    : "@modelcontextprotocol/sdk/client/index.js"
);
const { StdioClientTransport } = await import(
  modern
    ? "@modelcontextprotocol/client/stdio"
    : "@modelcontextprotocol/sdk/client/stdio.js"
);
const { TEXT_PATCH_REFUSAL_MESSAGES } = await import("../dist/services/textPatchRefusals.js");

const TOOL_NAMES = [
  "obsidian_note_replace_apply",
  "obsidian_note_replace_plan",
  "obsidian_note_replace_recover",
  "obsidian_note_replace_status",
];
const FIXTURE_PATH = "Fixture/Governed Note.md";
const PROTECTED_LINE = "création: 2026-08-13";
const INITIAL_CONTENT = `---\n${PROTECTED_LINE}\nstatut: actif\n---\nbefore\n`;
const DEFAULT_BINDING = sha256("governed-note-replace-fixture-vault");
const SECRET = "sealed-next-content-MUST-NOT-LEAK-47f5108a";
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const PUBLIC_MESSAGES = {
  VALIDATION_ERROR: "The request could not be validated.",
  FORBIDDEN: "This request is not authorized.",
  CONFLICT: "The request conflicts with the current resource state.",
};
const DATE_REFUSAL_MESSAGES = {
  atomic_write_creation_property_missing: "La date de création est absente ou sa préparation indisponible. Demandez au propriétaire du coffre de la faire ajouter par le gestionnaire de dates, puis relancez le plan.",
  unsupported_date_property_configuration: "Un plugin de dates actif utilise un réglage que ce serveur ne sait pas vérifier après une écriture. Demandez au propriétaire du coffre de revoir ce réglage (nom de propriété, format de date, fuseau, délai) ou de désactiver le plugin, puis relancez le plan. Ne réessayez pas avant.",
};

function defaultJournalPath(baseUrl) {
  const env = { ...process.env };
  delete env.MCP_OBSIDIAN_NOTE_REPLACE_JOURNAL_PATH;
  Object.assign(env, {
    NODE_ENV: "test",
    OBSIDIAN_RUNTIME_MODE: "live",
    OBSIDIAN_API_KEY: "fixture-api-key",
    OBSIDIAN_BASE_URL: baseUrl,
    XDG_STATE_HOME: path.join(process.cwd(), ".tmp", "profile-state"),
    // Windows prefers LOCALAPPDATA: empty it so the default path really comes from XDG_STATE_HOME.
    LOCALAPPDATA: "",
  });
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      "import { config } from './dist/config/index.js'; console.log(config.obsidianNoteReplaceJournalPath);",
    ],
    { cwd: process.cwd(), env, encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim().split(/\r?\n/u).at(-1);
}

function sha256(content) {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function json(res, status, payload) {
  const responseBody = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(responseBody),
  });
  res.end(responseBody);
}

async function requestBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

class FakeObsidianAtomicWriteServer {
  constructor() {
    this.server = http.createServer((req, res) => {
      void this.handle(req, res).catch((error) => {
        if (!res.headersSent) {
          json(res, 500, {
            ok: false,
            error: { code: "fixture_error", message: String(error) },
          });
        } else {
          res.destroy(error instanceof Error ? error : undefined);
        }
      });
    });
    this.reset();
  }

  reset(content = INITIAL_CONTENT) {
    this.content = content;
    this.bindingFingerprint = DEFAULT_BINDING;
    this.writeEnabled = true;
    this.failBeforeWriteNext = false;
    this.loseResponseAfterWriteNext = false;
    this.blockedCas = undefined;
    this.hangingCas = undefined;
    this.vaultReadsUnavailable = false;
    this.dateProtection = undefined;
    this.unsupportedDateProtection = undefined;
    this.settlement = undefined;
  }

  async listen() {
    await new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", () => {
        this.server.off("error", reject);
        resolve();
      });
    });
    const address = this.server.address();
    assert.ok(address && typeof address === "object");
    this.baseUrl = `http://127.0.0.1:${address.port}`;
  }

  async close() {
    this.server.closeAllConnections?.();
    await new Promise((resolve) => this.server.close(() => resolve()));
  }

  blockNextCas() {
    let enteredResolve;
    let releaseResolve;
    const entered = new Promise((resolve) => {
      enteredResolve = resolve;
    });
    const released = new Promise((resolve) => {
      releaseResolve = resolve;
    });
    const gate = {
      entered: () => enteredResolve(),
      released,
      release: () => releaseResolve(),
    };
    this.blockedCas = gate;
    return { entered, release: gate.release };
  }

  hangNextCas() {
    let enteredResolve;
    const entered = new Promise((resolve) => {
      enteredResolve = resolve;
    });
    this.hangingCas = { entered: () => enteredResolve() };
    return entered;
  }

  async handle(req, res) {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/") {
      json(res, 200, {
        service: "Obsidian Local REST API",
        authenticated: true,
        versions: { obsidian: "fixture", self: "5.0.2" },
      });
      return;
    }
    if (
      req.method === "GET" &&
      url.pathname === "/extensions/obsidian-atomic-write-bridge/status"
    ) {
      json(res, 200, {
        ok: true,
        contractVersion: 1,
        plugin: { id: "obsidian-atomic-write-bridge", version: this.legacyBridge ? "0.10.0" : "0.10.1" },
        frontmatterFormat: { contractVersion: 1, supported: true },
        backend: {
          kind: "obsidian-vault-process",
          bindingFingerprint: this.bindingFingerprint,
          atomicCas: true,
          writeEnabled: this.writeEnabled,
        },
        limits: { markdownOnly: true },
        ...(this.dateProtection || this.unsupportedDateProtection
          ? {
              protection: {
                contractVersion: 1,
                frontmatterDateProperties: {
                  integrations: this.dateProtection ?? [],
                  ...(this.unsupportedDateProtection
                    ? {
                        unsupportedIntegrations: this.unsupportedDateProtection,
                      }
                    : {}),
                },
              },
            }
          : {}),
        ...(this.settlement ? { settlement: this.settlement } : {}),
      });
      return;
    }
    if (req.method === "POST" && url.pathname === "/extensions/obsidian-atomic-write-bridge/notes/prepare-date") {
      json(res, 422, { error: { reasonCode: "atomic_write_creation_property_missing" } });
      return;
    }
    if (req.method === "POST" && url.pathname === "/extensions/obsidian-atomic-write-bridge/frontmatter/format") {
      const { yaml } = await requestBody(req);
      json(res, 200, await nativeFormatFixture(this.bindingFingerprint).inspectFrontmatterFormat(yaml));
      return;
    }
    if (
      req.method === "POST" &&
      url.pathname === "/extensions/obsidian-atomic-write-bridge/notes/read"
    ) {
      const payload = await requestBody(req);
      if (payload.path !== FIXTURE_PATH) {
        json(res, 404, {
          ok: false,
          contractVersion: 1,
          error: { code: "note_not_found", message: "Fixture note not found." },
        });
        return;
      }
      this.readRequests += 1;
      const content = this.legacyBridge ? this.content.replace(/^\uFEFF/u, "") : this.content;
      json(res, 200, {
        ok: true,
        contractVersion: 1,
        path: FIXTURE_PATH,
        content,
        sha256: sha256(content),
        size: Buffer.byteLength(content, "utf8"),
        bindingFingerprint: this.bindingFingerprint,
      });
      return;
    }
    if (
      req.method === "GET" &&
      decodeURIComponent(url.pathname) === `/vault/${FIXTURE_PATH}`
    ) {
      this.vaultReadRequests += 1;
      if (this.vaultReadsUnavailable) {
        json(res, 503, {
          errorCode: 503,
          message: "Fixture REST read is temporarily unavailable.",
        });
        return;
      }
      // Local REST's JSON projection drops the BOM; the raw vault route sends bytes.
      if (req.headers.accept === "text/markdown") {
        res.writeHead(200, { "Content-Type": "text/markdown; charset=utf-8" });
        res.end(Buffer.from(this.content, "utf8"));
        return;
      }
      json(res, 200, {
        content: this.content.replace(/^\uFEFF/u, ""),
        frontmatter: {},
        path: FIXTURE_PATH,
        stat: {
          ctime: 1,
          mtime: Date.now(),
          size: Buffer.byteLength(this.content, "utf8"),
        },
        tags: [],
      });
      return;
    }
    if (
      req.method === "POST" &&
      url.pathname === "/extensions/obsidian-atomic-write-bridge/notes/cas"
    ) {
      const payload = await requestBody(req);
      this.casRequests += 1;
      if (!this.writeEnabled) {
        json(res, 403, {
          ok: false,
          contractVersion: 1,
          error: {
            code: "writes_disabled",
            message: "Atomic note writes are disabled in the bridge settings.",
          },
        });
        return;
      }
      if (payload.path !== FIXTURE_PATH) {
        json(res, 404, {
          ok: false,
          contractVersion: 1,
          error: { code: "note_not_found", message: "Fixture note not found." },
        });
        return;
      }
      if (payload.bindingFingerprint !== this.bindingFingerprint) {
        json(res, 409, {
          ok: false,
          contractVersion: 1,
          error: {
            code: "binding_conflict",
            message: "Fixture backend binding changed.",
          },
        });
        return;
      }
      if (this.failBeforeWriteNext) {
        this.failBeforeWriteNext = false;
        req.socket.destroy();
        return;
      }
      if (this.blockedCas) {
        const gate = this.blockedCas;
        this.blockedCas = undefined;
        gate.entered();
        await gate.released;
      }
      if (this.hangingCas) {
        const gate = this.hangingCas;
        this.hangingCas = undefined;
        gate.entered();
        await new Promise(() => {});
        return;
      }
      const beforeSha256 = sha256(this.content);
      if (beforeSha256 !== payload.expectedSha256) {
        json(res, 409, {
          ok: false,
          contractVersion: 1,
          error: {
            code: "hash_conflict",
            message: "The note changed after the plan was created.",
            details: { actualSha256: beforeSha256 },
          },
        });
        return;
      }
      this.content = payload.nextContent;
      this.successfulWrites += 1;
      if (this.loseResponseAfterWriteNext) {
        this.loseResponseAfterWriteNext = false;
        req.socket.destroy();
        return;
      }
      json(res, 200, {
        ok: true,
        contractVersion: 1,
        path: FIXTURE_PATH,
        beforeSha256,
        afterSha256: sha256(this.content),
        size: Buffer.byteLength(this.content, "utf8"),
        bindingFingerprint: this.bindingFingerprint,
      });
      return;
    }
    json(res, 404, {
      ok: false,
      error: { code: "fixture_not_found", message: url.pathname },
    });
  }

  content = INITIAL_CONTENT;
  bindingFingerprint = DEFAULT_BINDING;
  writeEnabled = true;
  readRequests = 0;
  casRequests = 0;
  successfulWrites = 0;
  vaultReadRequests = 0;
  failBeforeWriteNext = false;
  loseResponseAfterWriteNext = false;
  blockedCas = undefined;
  hangingCas = undefined;
  vaultReadsUnavailable = false;
  baseUrl = "";
}

function nextContent(label, extra = "") {
  return `---\n${PROTECTED_LINE}\nstatut: actif\n---\n${label}\n${extra}`;
}

function textBlocks(result) {
  return result.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

function parseResult(result) {
  const text = textBlocks(result);
  return JSON.parse(text || "null");
}

function listFiles(directory) {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const target = path.join(directory, entry.name);
    return entry.isDirectory() ? listFiles(target) : [target];
  });
}

function assertNoSecret(value, label) {
  const serialized = typeof value === "string" ? value : JSON.stringify(value);
  assert.equal(
    serialized.includes(SECRET),
    false,
    `${label} leaked sealed nextContent`,
  );
}

function assertPublicError(payload, code, forbiddenMarker, label) {
  assert.equal(payload.error.code, code, `${label} error code`);
  if (payload.error.details?.reasonCode === "write_mode_readonly") assert.match(payload.error.message, /MCP_WRITE_MODE is readonly/u);
  else
  assert.equal(
    payload.error.message,
    DATE_REFUSAL_MESSAGES[payload.error.details?.reasonCode] ??
      TEXT_PATCH_REFUSAL_MESSAGES[payload.error.details?.reasonCode] ??
      PUBLIC_MESSAGES[code],
    `${label} catalog message`,
  );
  const requestId = payload.requestId ?? payload.error.details?.requestId;
  assert.match(requestId ?? "", UUID, `${label} request id`);
  assert.equal(
    payload.error.details?.requestId,
    requestId,
    `${label} request id details`,
  );
  assert.doesNotMatch(
    JSON.stringify({ ...payload, error: { ...payload.error, details: { ...payload.error.details, reasonCode: undefined } } }),
    new RegExp(forbiddenMarker, "u"),
    `${label} leaked marker`,
  );
  for (const field of ["reasonCode", "phase", "outcome"]) {
    if (field in (payload.error.details ?? {})) {
      const value = payload.error.details[field];
      assert.equal(typeof value, "string");
      if (
        field === "reasonCode" &&
        value !== "atomic_write_creation_property_missing"
      )
        assert.match(value, /^[A-Za-z][A-Za-z0-9_]+$/u);
      if (field === "phase")
        assert.ok(
          ["planned", "applying", "recovering", "terminal"].includes(value),
        );
      if (field === "outcome")
        assert.ok(
          [
            "committed",
            "compensated",
            "conflict",
            "rejected",
            "failed",
            "outcome_unknown",
          ].includes(value),
        );
    }
  }
}

function assertNoJournalPath(value, label) {
  const serialized = typeof value === "string" ? value : JSON.stringify(value);
  assert.equal(
    serialized.includes(journalPath),
    false,
    `${label} leaked the private journal path`,
  );
}

const testRootParent = path.join(process.cwd(), ".tmp");
mkdirSync(testRootParent, { recursive: true });
const testRoot = mkdtempSync(
  path.join(testRootParent, "governed-note-replace-mcp-"),
);
const vaultPath = path.join(testRoot, "vault");
const logsPath = path.join(testRoot, "logs");
const journalPath = path.join(testRoot, "note-replace.sqlite");
const cachePath = path.join(testRoot, "shared-cache.sqlite");
mkdirSync(vaultPath, { recursive: true });
mkdirSync(logsPath, { recursive: true });

const fake = new FakeObsidianAtomicWriteServer();
await fake.listen();
assert.notEqual(
  defaultJournalPath("http://127.0.0.1:27123"),
  defaultJournalPath("http://127.0.0.1:27233"),
  "different configured backends must not share the default journal",
);
const observed = [];
const stderrs = [];

function childEnv(writeMode = "full", runtimeMode = "live", overrides = {}) {
  const env = {
    NODE_ENV: "test",
    MCP_TRANSPORT_TYPE: "stdio",
    MCP_PROTOCOL_MODE: modern ? "dual" : "legacy",
    MCP_LOG_LEVEL: "debug",
    LOGS_DIR: logsPath,
    MCP_WRITE_MODE: writeMode,
    MCP_GUARDED_MAX_WRITE_CHARS: "100000",
    MCP_PROTECTED_FRONTMATTER_KEYS: "création,modification",
    MCP_OBSIDIAN_NOTE_REPLACE_JOURNAL_PATH: journalPath,
    MCP_OBSIDIAN_BASE_FORMULA_JOURNAL_PATH: path.join(
      testRoot,
      "base-formula.sqlite",
    ),
    MCP_OBSIDIAN_NOTE_REPLACE_EXECUTION_LEASE_MS: "1000",
    OBSIDIAN_RUNTIME_MODE: runtimeMode,
    OBSIDIAN_BASE_URL: fake.baseUrl,
    OBSIDIAN_VERIFY_SSL: "false",
    OBSIDIAN_ENABLE_CACHE: "true",
    OBSIDIAN_SHARED_CACHE_DB_PATH: cachePath,
    OBSIDIAN_STARTUP_BLOCKING: "true",
    OBSIDIAN_STARTUP_MAX_RETRIES: "1",
    OBSIDIAN_STARTUP_RETRY_DELAY_MS: "10",
    SEMANTIC_SEARCH_PREWARM: "false",
    ENABLE_QUERY_EMBEDDING: "false",
    SMART_SEARCH_MODE: "files",
    OPERON_MUTATIONS_ENABLED: "false",
  };
  if (runtimeMode === "live" || runtimeMode === "hybrid") {
    env.OBSIDIAN_API_KEY = "fixture-api-key";
  } else {
    env.OBSIDIAN_VAULT = vaultPath;
  }
  return { ...env, ...overrides };
}

async function startClient(
  writeMode = "full",
  runtimeMode = "live",
  overrides = {},
) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["dist/index.js"],
    cwd: process.cwd(),
    env: childEnv(writeMode, runtimeMode, overrides),
    stderr: "pipe",
  });
  // The transport may return from close just after signalling the process.
  // Wait for the process's close event before reusing or deleting its SQLite files.
  const childClosed = new Promise((resolve) => { transport.onclose = resolve; });
  let stderr = "";
  transport.stderr?.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });
  const client = new Client(
    { name: "governed-note-replace-integration", version: "1.0.0" },
    {
      capabilities: {},
      ...(modern
        ? { versionNegotiation: { mode: { pin: "2026-07-28" } } }
        : {}),
    },
  );
  await client.connect(transport);
  if (modern) assert.equal(client.getProtocolEra(), "modern");
  return {
    client,
    transport,
    async close() {
      await client.close();
      await childClosed;
      stderrs.push(stderr);
    },
    stderr: () => stderr,
  };
}

async function call(session, name, args, expectedError = false) {
  const result = await session.client.callTool({ name, arguments: { responseMode: "detailed", ...args } });
  observed.push(JSON.stringify(result));
  assert.equal(Boolean(result.isError), expectedError, `${name} error status`);
  return { result, payload: parseResult(result) };
}

function assertTerminal(receipt, outcome = "committed") {
  assert.equal(receipt.phase, "terminal");
  assert.equal(receipt.outcome, outcome);
  if (outcome === "committed") {
    assert.equal(receipt.postflight.status, "verified");
    assert.equal(receipt.recoveryAllowed, false);
    assert.equal(receipt.applyAllowed, false);
  }
}

let session;
try {
  const headless = await startClient("readonly", "headless-readonly");
  const headlessTools = await headless.client.listTools();
  assert.deepEqual(
    headlessTools.tools
      .map((tool) => tool.name)
      .filter((name) => name.startsWith("obsidian_note_replace_")),
    [],
  );
  await headless.close();

  const hybrid = await startClient("readonly", "hybrid");
  const hybridTools = await hybrid.client.listTools();
  assert.deepEqual(
    hybridTools.tools
      .map((tool) => tool.name)
      .filter((name) => name.startsWith("obsidian_note_replace_"))
      .sort(),
    TOOL_NAMES,
  );
  await hybrid.close();

  session = await startClient("full", "live");
  {
    const response = await call(session, "obsidian_note_replace_plan", {
      path: FIXTURE_PATH,
      nextContent: `---\n${PROTECTED_LINE}\nstatut: 'actif'\n---\nPRIVATE-FORMAT-BODY\n`,
      idempotencyKey: "noncanonical-replacement",
    });
    assert.equal(response.payload.phase, "planned");
    assert.equal(response.payload.frontmatterFormat.normalization.applied, false);
    assert.doesNotMatch(JSON.stringify(response.result), /PRIVATE-FORMAT-BODY/);
  }
  const listed = await session.client.listTools();
  const cockpitTool = listed.tools.find(
    (tool) => tool.name === "obsidian_list_pending_operations",
  );
  assert.ok(
    cockpitTool,
    "live standard profile must expose the readonly operation cockpit",
  );
  assert.deepEqual(cockpitTool.annotations, {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  });
  for (const genericName of [
    "operation_plan",
    "operation_apply",
    "operation_status",
    "operation_recover",
  ]) {
    assert.equal(
      listed.tools.some((tool) => tool.name === genericName),
      false,
      `${genericName} must remain internal`,
    );
  }
  const governed = listed.tools
    .filter((tool) => tool.name.startsWith("obsidian_note_replace_"))
    .sort((left, right) => left.name.localeCompare(right.name));
  assert.deepEqual(
    governed.map((tool) => tool.name),
    TOOL_NAMES,
  );
  const byName = new Map(governed.map((tool) => [tool.name, tool]));
  assert.deepEqual(byName.get("obsidian_note_replace_plan")?.annotations, {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  });
  assert.deepEqual(byName.get("obsidian_note_replace_status")?.annotations, {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  });
  for (const name of [
    "obsidian_note_replace_apply",
    "obsidian_note_replace_recover",
  ]) {
    assert.deepEqual(byName.get(name)?.annotations, {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    });
  }
  assert.deepEqual(
    [
      ...(byName.get("obsidian_note_replace_plan")?.inputSchema.required ?? []),
    ].sort(),
    ["idempotencyKey", "nextContent", "path"],
  );
  assert.deepEqual(
    [
      ...(byName.get("obsidian_note_replace_apply")?.inputSchema.required ??
        []),
    ].sort(),
    ["idempotencyKey", "planRef"],
  );
  assert.deepEqual(
    [
      ...(byName.get("obsidian_note_replace_status")?.inputSchema.required ??
        []),
    ].sort(),
    ["planRef"],
  );
  assert.deepEqual(
    [
      ...(byName.get("obsidian_note_replace_recover")?.inputSchema.required ??
        []),
    ].sort(),
    ["idempotencyKey", "planRef"],
  );
  assert.deepEqual(
    Object.keys(
      byName.get("obsidian_note_replace_apply")?.inputSchema.properties ?? {},
    ).sort(),
    ["completionMode", "diagnostics", "idempotencyKey", "planRef", "responseMode"],
  );
  assert.deepEqual(
    Object.keys(
      byName.get("obsidian_note_replace_recover")?.inputSchema.properties ?? {},
    ).sort(),
    ["completionMode", "diagnostics", "idempotencyKey", "planRef", "responseMode"],
  );

  fake.reset();
  const protectedAttempt = await call(
    session,
    "obsidian_note_replace_plan",
    {
      path: FIXTURE_PATH,
      nextContent: "---\ncréation: 2099-01-01\nstatut: actif\n---\nforbidden\n",
      idempotencyKey: "protected-frontmatter",
    },
    true,
  );
  assertPublicError(
    protectedAttempt.payload,
    "FORBIDDEN",
    "protected frontmatter",
    "protected frontmatter",
  );
  assert.equal(fake.casRequests, 0);

  fake.reset("---\rcréation: 2026-08-13\rstatut: actif\r---\rbefore\r");
  const bareCrSourceAttempt = await call(
    session,
    "obsidian_note_replace_plan",
    {
      path: FIXTURE_PATH,
      nextContent: "---\rcréation: 2026-08-13\rstatut: actif\r---\rafter\r",
      idempotencyKey: "unsupported-bare-cr-source",
    },
    true,
  );
  assertPublicError(
    bareCrSourceAttempt.payload,
    "VALIDATION_ERROR",
    "création|before|after",
    "bare CR source",
  );
  assert.equal(fake.casRequests, 0);

  fake.reset(`\uFEFF${INITIAL_CONTENT}`);
  const bomRead = await call(session, "obsidian_read_note", { filePath: FIXTURE_PATH });
  assert.equal(bomRead.payload.content, fake.content, "the MCP read preserves the UTF-8 BOM");
  assert.equal(bomRead.payload.sha256, sha256(fake.content));
  const bomRequest = {
    path: FIXTURE_PATH,
    nextContent: INITIAL_CONTENT.replace("before", "after"),
    idempotencyKey: "protected-bom-source",
  };
  const bomConflict = await call(session, "obsidian_note_replace_plan", {
    ...bomRequest,
    expectedBeforeSha256: sha256(INITIAL_CONTENT),
  }, true);
  assert.equal(bomConflict.payload.error.code, "CONFLICT", "hashing as if the BOM were stripped must conflict");
  assert.equal(bomConflict.payload.error.details.observedSha256, bomRead.payload.sha256,
    "the read and the Bridge hash agree on the BOM-bearing bytes");
  const protectedBomSource = await call(session, "obsidian_note_replace_plan", {
    ...bomRequest,
    nextContent: bomRequest.nextContent.replace(PROTECTED_LINE, "création: 2000-01-01"),
    expectedBeforeSha256: bomRead.payload.sha256,
  }, true);
  assert.equal(protectedBomSource.payload.error.code, "FORBIDDEN",
    "a leading BOM must not hide protected YAML");
  assert.equal(fake.casRequests, 0);

  fake.reset();
  const bareCrTargetAttempt = await call(
    session,
    "obsidian_note_replace_plan",
    {
      path: FIXTURE_PATH,
      nextContent: "---\rcréation: 2026-08-13\rstatut: actif\r---\rafter\r",
      idempotencyKey: "unsupported-bare-cr-target",
    },
    true,
  );
  assertPublicError(
    bareCrTargetAttempt.payload,
    "VALIDATION_ERROR",
    "création|after",
    "bare CR target",
  );
  assert.equal(fake.casRequests, 0);

  const bomTargetAttempt = await call(
    session,
    "obsidian_note_replace_plan",
    {
      path: FIXTURE_PATH,
      nextContent: `\uFEFF${INITIAL_CONTENT.replace("before", "after")}`,
      idempotencyKey: "unsupported-bom-target",
    },
    true,
  );
  assertPublicError(
    bomTargetAttempt.payload,
    "VALIDATION_ERROR",
    "création|after",
    "BOM target",
  );
  assert.equal(fake.casRequests, 0);

  fake.reset(
    "---\nbornAt: 2026-08-13\nchangedAt: 2026-08-17T10:00\nviewedAt: 2026-08-17T09:00\nstatut: actif\n---\nbefore\n",
  );
  fake.dateProtection = [
    {
      pluginId: "update-time-on-edit",
      createdPropertyName: "bornAt",
      modifiedPropertyName: "changedAt",
      viewedPropertyName: "viewedAt",
    },
  ];
  fake.settlement = {
    contractVersion: 1,
    modifiedTimeFrontmatter: {
      integrations: [
        {
          pluginId: "update-time-on-edit",
          propertyName: "changedAt",
          settlementObservationDelayMs: 250,
        },
      ],
      utcOffsetMinutes: 0,
    },
  };
  const customCreatedAttempt = await call(
    session,
    "obsidian_note_replace_plan",
    {
      path: FIXTURE_PATH,
      nextContent:
        "---\nbornAt: 2099-01-01\nchangedAt: 2026-08-17T10:00\nviewedAt: 2026-08-17T09:00\nstatut: actif\n---\nforbidden\n",
      idempotencyKey: "dynamic-protected-created-frontmatter",
    },
    true,
  );
  assertPublicError(
    customCreatedAttempt.payload,
    "FORBIDDEN",
    "protected frontmatter",
    "custom created protection",
  );
  assert.equal(fake.casRequests, 0);

  const customModifiedAttempt = await call(
    session,
    "obsidian_note_replace_plan",
    {
      path: FIXTURE_PATH,
      nextContent:
        "---\nbornAt: 2026-08-13\nchangedAt: 2099-01-01T00:00\nviewedAt: 2026-08-17T09:00\nstatut: actif\n---\nforbidden\n",
      idempotencyKey: "dynamic-protected-modified-frontmatter",
    },
    true,
  );
  assertPublicError(
    customModifiedAttempt.payload,
    "FORBIDDEN",
    "protected frontmatter",
    "custom modified protection",
  );
  assert.equal(fake.casRequests, 0);

  const customViewedAttempt = await call(
    session,
    "obsidian_note_replace_plan",
    {
      path: FIXTURE_PATH,
      nextContent:
        "---\nbornAt: 2026-08-13\nchangedAt: 2026-08-17T10:00\nviewedAt: 2099-01-01T00:00\nstatut: actif\n---\nforbidden\n",
      idempotencyKey: "dynamic-protected-viewed-frontmatter",
    },
    true,
  );
  assertPublicError(
    customViewedAttempt.payload,
    "FORBIDDEN",
    "protected frontmatter",
    "custom viewed protection",
  );
  assert.equal(fake.casRequests, 0);

  // A modified key claimed by one integration is not settleable if another
  // supported integration uses the same normalized key for creation or view.
  // This must fail before any CAS request, regardless of plugin ownership or
  // casing of the configured property names.
  fake.reset("---\nchangedAt: 2026-08-17T10:00\n---\nbefore\n");
  fake.dateProtection = [
    {
      pluginId: "update-time-on-edit",
      modifiedPropertyName: "changedAt",
    },
    {
      pluginId: "frontmatter-date-manager",
      createdPropertyName: "CHANGEDAT",
    },
  ];
  fake.settlement = {
    contractVersion: 1,
    modifiedTimeFrontmatter: {
      integrations: [
        {
          pluginId: "update-time-on-edit",
          propertyName: "changedAt",
          settlementObservationDelayMs: 250,
        },
      ],
      utcOffsetMinutes: 0,
    },
  };
  const crossIntegrationCreatedCollision = await call(
    session,
    "obsidian_note_replace_plan",
    {
      path: FIXTURE_PATH,
      nextContent: "---\nchangedAt: 2026-08-17T10:00\n---\nafter\n",
      idempotencyKey: "cross-integration-created-settlement-collision",
    },
    true,
  );
  assertPublicError(
    crossIntegrationCreatedCollision.payload,
    "FORBIDDEN",
    "unambiguous modified-time settlement role binding",
    "cross-integration created settlement collision",
  );
  assert.equal(fake.casRequests, 0);

  fake.reset("---\nchangedAt: 2026-08-17T10:00\n---\nbefore\n");
  fake.dateProtection = [
    {
      pluginId: "update-time-on-edit",
      modifiedPropertyName: "ChangedAt",
    },
    {
      pluginId: "frontmatter-date-manager",
      viewedPropertyName: "CHANGEDAT",
    },
  ];
  fake.settlement = {
    contractVersion: 1,
    modifiedTimeFrontmatter: {
      integrations: [
        {
          pluginId: "update-time-on-edit",
          propertyName: "changedAT",
          settlementObservationDelayMs: 250,
        },
      ],
      utcOffsetMinutes: 0,
    },
  };
  const crossIntegrationViewedCollision = await call(
    session,
    "obsidian_note_replace_plan",
    {
      path: FIXTURE_PATH,
      nextContent: "---\nchangedAt: 2026-08-17T10:00\n---\nafter\n",
      idempotencyKey: "cross-integration-viewed-settlement-collision",
    },
    true,
  );
  assertPublicError(
    crossIntegrationViewedCollision.payload,
    "FORBIDDEN",
    "unambiguous modified-time settlement role binding",
    "cross-integration viewed settlement collision",
  );
  assert.equal(fake.casRequests, 0);

  fake.reset(
    "---\nbornAt: 2026-08-13\nchangedAt: 2026-08-17T10:00\n---\nbefore\n",
  );
  fake.dateProtection = [
    {
      pluginId: "update-time-on-edit",
      modifiedPropertyName: "changedAt",
    },
    {
      pluginId: "frontmatter-date-manager",
      createdPropertyName: "bornAt",
    },
  ];
  fake.settlement = {
    contractVersion: 1,
    modifiedTimeFrontmatter: {
      integrations: [
        {
          pluginId: "update-time-on-edit",
          propertyName: "changedAt",
          settlementObservationDelayMs: 250,
        },
      ],
      utcOffsetMinutes: 0,
    },
  };
  const unrelatedDateRolePlan = await call(
    session,
    "obsidian_note_replace_plan",
    {
      path: FIXTURE_PATH,
      nextContent:
        "---\nbornAt: 2026-08-13\nchangedAt: 2026-08-17T10:00\n---\nafter\n",
      idempotencyKey: "unrelated-date-role-settlement",
    },
  );
  assert.ok(unrelatedDateRolePlan.payload.planRef);
  assert.equal(fake.casRequests, 0);

  fake.reset("---\nstatut: actif\n---\nbefore\n");
  fake.dateProtection = [
    {
      pluginId: "update-time",
      createdPropertyName: "bornAt",
    },
  ];
  const missingCreatedAttempt = await call(
    session,
    "obsidian_note_replace_plan",
    {
      path: FIXTURE_PATH,
      nextContent: "---\nstatut: actif\n---\nafter\n",
      idempotencyKey: "dynamic-missing-created-frontmatter",
    },
    true,
  );
  assertPublicError(
    missingCreatedAttempt.payload,
    "VALIDATION_ERROR",
    "creation-date properties to exist",
    "missing creation date",
  );
  assert.equal(
    missingCreatedAttempt.payload.error.details.reasonCode,
    "atomic_write_creation_property_missing",
  );
  assert.doesNotMatch(
    JSON.stringify(missingCreatedAttempt.payload),
    /bornAt|missingCreatedProperties/,
  );
  assert.equal(fake.casRequests, 0);

  fake.reset("---\nchangedAt: 2026-08-17T10:00\n---\nbefore\n");
  fake.dateProtection = [
    {
      pluginId: "frontmatter-date-manager",
      modifiedPropertyName: "changedAt",
    },
  ];
  const unsupportedSettlementAttempt = await call(
    session,
    "obsidian_note_replace_plan",
    {
      path: FIXTURE_PATH,
      nextContent: "---\nchangedAt: 2026-08-17T10:00\n---\nafter\n",
      idempotencyKey: "dynamic-unsupported-modified-settlement",
    },
    true,
  );
  assertPublicError(
    unsupportedSettlementAttempt.payload,
    "FORBIDDEN",
    "cannot safely settle",
    "unsupported settlement",
  );
  assert.equal(fake.casRequests, 0);

  fake.reset("---\nstatut: actif\n---\nbefore\n");
  fake.unsupportedDateProtection = [
    {
      pluginId: "frontmatter-date-manager",
      activeRoles: ["viewed"],
    },
    {
      pluginId: "update-time",
      activeRoles: ["created", "modified"],
    },
  ];
  const unrepresentableDateConfigurationAttempt = await call(
    session,
    "obsidian_note_replace_plan",
    {
      path: FIXTURE_PATH,
      nextContent: "---\nstatut: actif\n---\nafter\n",
      idempotencyKey: "dynamic-unrepresentable-date-configuration",
    },
    true,
  );
  assertPublicError(
    unrepresentableDateConfigurationAttempt.payload,
    "FORBIDDEN",
    "cannot safely represent active date-property settings|frontmatter-date-manager",
    "unrepresentable date configuration",
  );
  assert.equal(fake.casRequests, 0);

  fake.reset("---\nstatut: actif\n---\nbefore\n");
  const unsupportedConfigurationChangedPlan = await call(
    session,
    "obsidian_note_replace_plan",
    {
      path: FIXTURE_PATH,
      nextContent: "---\nstatut: actif\n---\nafter\n",
      idempotencyKey: "dynamic-unsupported-date-config-before-apply",
    },
  );
  fake.unsupportedDateProtection = [
    {
      pluginId: "frontmatter-date-manager",
      activeRoles: ["viewed"],
    },
  ];
  const casBeforeUnsupportedConfigurationChange = fake.casRequests;
  const unsupportedConfigurationChangedApply = await call(
    session,
    "obsidian_note_replace_apply",
    {
      completionMode: "verified",
      planRef: unsupportedConfigurationChangedPlan.payload.planRef,
      idempotencyKey: "dynamic-unsupported-date-config-before-apply",
    },
  );
  assertTerminal(unsupportedConfigurationChangedApply.payload, "rejected");
  assert.equal(fake.casRequests, casBeforeUnsupportedConfigurationChange);

  fake.reset("---\ncustomDate: 2026-08-17T10:00\nstatut: actif\n---\nbefore\n");
  const protectionChangedPlan = await call(
    session,
    "obsidian_note_replace_plan",
    {
      path: FIXTURE_PATH,
      nextContent:
        "---\ncustomDate: 2099-01-01T00:00\nstatut: actif\n---\nafter\n",
      idempotencyKey: "dynamic-protection-changed-before-apply",
    },
  );
  fake.dateProtection = [
    {
      pluginId: "frontmatter-date-manager",
      modifiedPropertyName: "customDate",
    },
  ];
  const casBeforeProtectionChange = fake.casRequests;
  const protectionChangedApply = await call(
    session,
    "obsidian_note_replace_apply",
    {
      completionMode: "verified",
      planRef: protectionChangedPlan.payload.planRef,
      idempotencyKey: "dynamic-protection-changed-before-apply",
    },
  );
  assertTerminal(protectionChangedApply.payload, "rejected");
  assert.equal(fake.casRequests, casBeforeProtectionChange);

  fake.reset();

  const invalidMarkdown = await call(
    session,
    "obsidian_note_replace_plan",
    {
      path: FIXTURE_PATH,
      nextContent: nextContent("invalid", "```unclosed"),
      idempotencyKey: "invalid-markdown",
    },
    true,
  );
  assertPublicError(
    invalidMarkdown.payload,
    "VALIDATION_ERROR",
    "not valid",
    "invalid markdown",
  );

  const invalidSecretFrontmatter = await call(
    session,
    "obsidian_note_replace_plan",
    {
      path: FIXTURE_PATH,
      nextContent: `---\ncréation: 2026-08-13\nprivate: [${SECRET}\n---\nbody\n`,
      idempotencyKey: "invalid-secret-frontmatter",
    },
    true,
  );
  assertPublicError(
    invalidSecretFrontmatter.payload,
    "VALIDATION_ERROR",
    "not valid|cannot be compared safely",
    "invalid frontmatter",
  );
  assertNoSecret(invalidSecretFrontmatter.result, "invalid frontmatter error");

  fake.reset();
  const secretContent = nextContent("nominal", `${SECRET}\n`);
  const firstPlan = await call(session, "obsidian_note_replace_plan", {
    path: FIXTURE_PATH,
    nextContent: secretContent,
    idempotencyKey: "nominal-secret",
  });
  const planReplay = await call(session, "obsidian_note_replace_plan", {
    path: FIXTURE_PATH,
    nextContent: secretContent,
    idempotencyKey: "nominal-secret",
  });
  assert.equal(planReplay.payload.operationId, firstPlan.payload.operationId);
  assert.equal(planReplay.payload.planDigest, firstPlan.payload.planDigest);
  assertNoSecret(firstPlan.result, "plan receipt");
  const pendingNominal = await call(
    session,
    "obsidian_list_pending_operations",
    { limit: 100 },
  );
  const pendingNominalItem = pendingNominal.payload.operations.find(
    (item) => item.planRef === firstPlan.payload.planRef,
  );
  assert.deepEqual(
    {
      operationKind: pendingNominalItem?.operationKind,
      state: pendingNominalItem?.state,
      nextAction: pendingNominalItem?.nextAction,
    },
    {
      operationKind: "obsidian.note.replace",
      state: "planned",
      nextAction: "apply",
    },
  );
  assertNoSecret(pendingNominal.result, "pending-operation cockpit");
  assert.equal(
    JSON.stringify(pendingNominal.result).includes(FIXTURE_PATH),
    false,
  );
  assert.equal(
    JSON.stringify(pendingNominal.result).includes("nominal-secret"),
    false,
  );
  const rebound = await call(
    session,
    "obsidian_note_replace_plan",
    {
      path: FIXTURE_PATH,
      nextContent: nextContent("different"),
      idempotencyKey: "nominal-secret",
    },
    true,
  );
  assertPublicError(
    rebound.payload,
    "CONFLICT",
    "different note replacement",
    "idempotency rebound",
  );

  const casBeforeNominal = fake.casRequests;
  const writesBeforeNominal = fake.successfulWrites;
  const nominal = await call(session, "obsidian_note_replace_apply", {
    planRef: firstPlan.payload.planRef,
    idempotencyKey: "nominal-secret",
  });
  assertTerminal(nominal.payload);
  const afterNominal = await call(session, "obsidian_list_pending_operations", {
    limit: 100,
  });
  assert.equal(
    afterNominal.payload.operations.some(
      (item) => item.planRef === firstPlan.payload.planRef,
    ),
    false,
    "stable terminal operations must disappear from the cockpit",
  );
  assert.equal(fake.content, secretContent);
  assert.ok(
    fake.vaultReadRequests >= 1,
    "a committed replacement must proactively refresh the shared cache",
  );
  const cacheDb = new DatabaseSync(cachePath, { readOnly: true });
  try {
    const cached = cacheDb
      .prepare("SELECT content FROM file_cache WHERE path = ?")
      .get(`/${FIXTURE_PATH}`);
    assert.equal(cached?.content, secretContent);
  } finally {
    cacheDb.close();
  }
  assert.equal(fake.casRequests - casBeforeNominal, 1);
  assert.equal(fake.successfulWrites - writesBeforeNominal, 1);
  const nominalStatus = await call(session, "obsidian_note_replace_status", {
    planRef: firstPlan.payload.planRef,
  });
  assertTerminal(nominalStatus.payload);
  assert.equal(nominalStatus.payload.planDigest, nominal.payload.planDigest);
  const nominalReplay = await call(session, "obsidian_note_replace_apply", {
    planRef: firstPlan.payload.planRef,
    idempotencyKey: "nominal-secret",
  });
  assertTerminal(nominalReplay.payload);
  assert.equal(fake.casRequests - casBeforeNominal, 1);

  await session.close();
  session = await startClient("readonly", "live");
  assert.equal(
    (await session.client.listTools()).tools.some(
      (tool) => tool.name === "obsidian_list_pending_operations",
    ),
    true,
    "readonly write mode must retain the readonly operation cockpit",
  );
  const terminalReplayCas = fake.casRequests;
  const readonlyApplyReplay = await call(
    session,
    "obsidian_note_replace_apply",
    {
      completionMode: "verified",
      planRef: firstPlan.payload.planRef,
      idempotencyKey: "nominal-secret",
    },
  );
  assertTerminal(readonlyApplyReplay.payload);
  const readonlyRecoverReplay = await call(
    session,
    "obsidian_note_replace_recover",
    {
      planRef: firstPlan.payload.planRef,
      idempotencyKey: "nominal-secret",
    },
  );
  assertTerminal(readonlyRecoverReplay.payload);
  assert.equal(
    fake.casRequests,
    terminalReplayCas,
    "terminal receipt replay in readonly mode must not attempt a CAS",
  );
  await session.close();

  fake.reset();
  session = await startClient("full", "live", {
    MCP_PROTECTED_FRONTMATTER_KEYS: "fixture-key-not-present",
  });
  const emptyPlan = await call(session, "obsidian_note_replace_plan", {
    path: FIXTURE_PATH,
    nextContent: "",
    idempotencyKey: "empty-note-cache-refresh",
  });
  const emptyCommit = await call(session, "obsidian_note_replace_apply", {
    planRef: emptyPlan.payload.planRef,
    idempotencyKey: "empty-note-cache-refresh",
  });
  assertTerminal(emptyCommit.payload);
  assert.equal(fake.content, "");
  const emptyCacheDb = new DatabaseSync(cachePath, { readOnly: true });
  try {
    const cached = emptyCacheDb
      .prepare("SELECT content FROM file_cache WHERE path = ?")
      .get(`/${FIXTURE_PATH}`);
    assert.equal(cached?.content, "");
  } finally {
    emptyCacheDb.close();
  }
  fake.vaultReadsUnavailable = true;
  const emptyFallback = await call(session, "obsidian_read_note", {
    filePath: FIXTURE_PATH,
    format: "markdown",
  });
  assert.equal(emptyFallback.payload.content, "");
  await session.close();

  session = await startClient("full", "live");

  // Reproduce the older Bridge's BOM-stripping read with the real CAS input.
  {
    const source = "\uFEFF" + INITIAL_CONTENT.replace(/\n/g, "\r\n");
    fake.reset(source);
    fake.legacyBridge = true;
    const read = await call(session, "obsidian_read_note", { filePath: FIXTURE_PATH });
    assert.equal(read.payload.sha256, sha256(source));
    const requestsBefore = [fake.readRequests, fake.casRequests];
    const nextContent = INITIAL_CONTENT.replace("before", "après");
    const plans = [
      ["obsidian_note_replace_plan", { nextContent, expectedBeforeSha256: read.payload.sha256 }],
      ["obsidian_note_replace_plan", { nextContent }],
      ["obsidian_text_patch_plan", { operations: [{ op: "replace_literal", search: "before", replacement: "après" }] }],
      ["obsidian_frontmatter_patch_plan", { operations: [{ op: "set", key: "statut", value: "révisé" }] }],
    ];
    for (const [index, [tool, args]] of plans.entries()) {
      const result = await call(session, tool, {
        path: FIXTURE_PATH,
        idempotencyKey: "old-bridge-" + index,
        ...args,
      }, true);
      assert.equal(result.payload.error.code, "SERVICE_UNAVAILABLE");
      assert.equal(result.payload.error.details.reasonCode, "note_write_bridge_upgrade_required");
      assert.equal(result.payload.error.details.mutationMayHaveApplied, false);
      assert.match(result.payload.error.message, /Atomic Write Bridge.*0\.10\.1/u);
      assert.equal(result.payload.planRef, undefined);
      assert.deepEqual([fake.readRequests, fake.casRequests], requestsBefore);
      assert.equal(fake.content, source);
    }
    fake.legacyBridge = false;
  }

  // A downgraded Bridge refuses these previously sealed plans before a CAS.
  for (const [family, args] of [
    ["note_replace", { nextContent: "\uFEFF" + INITIAL_CONTENT.replace("before", "après") }],
    ["text_patch", { operations: [{ op: "replace_literal", search: "before", replacement: "après" }] }],
    ["frontmatter_patch", { operations: [{ op: "set", key: "statut", value: "révisé" }] }],
  ]) {
    const source = "\uFEFF" + INITIAL_CONTENT;
    fake.reset(source);
    const idempotencyKey = "downgraded-bridge-" + family;
    const plan = await call(session, "obsidian_" + family + "_plan", {
      path: FIXTURE_PATH, idempotencyKey, ...args,
    });
    const { planRef } = plan.payload;
    const requestsBefore = [fake.readRequests, fake.casRequests];
    fake.legacyBridge = true;
    try {
      const result = await call(session, "obsidian_" + family + "_apply", {
        planRef, idempotencyKey, completionMode: "verified",
      });
      assertTerminal(result.payload, "rejected");
      assert.equal(result.payload.refusal.reasonCode, "note_write_bridge_upgrade_required");
      assert.equal(result.payload.refusal.mutationMayHaveApplied, false);
      assert.match(result.payload.refusal.message, /Atomic Write Bridge.*0\.10\.1/u);
      assert.equal(result.payload.applyAllowed, false);
      assert.equal(result.payload.recoveryAllowed, false);
      const status = await call(session, "obsidian_" + family + "_status", {
        planRef, responseMode: "compact",
      });
      assert.deepEqual(status.payload.refusal, result.payload.refusal);
      assert.deepEqual([fake.readRequests, fake.casRequests], requestsBefore);
      assert.equal(fake.content, source);
    } finally {
      fake.legacyBridge = false;
    }
  }

  for (const [variant, bom, eol] of [
    ["bom-crlf", "\uFEFF", "\r\n"],
    ["bom-lf", "\uFEFF", "\n"],
    ["crlf", "", "\r\n"],
    ["lf", "", "\n"],
  ]) {
    const source = bom + INITIAL_CONTENT.replace(/\n/g, eol);
    const expectedBytes = Buffer.from(source, "utf8");
    fake.reset(source);
    const read = await call(session, "obsidian_read_note", { filePath: FIXTURE_PATH, format: "json" });
    assert.deepEqual(Buffer.from(read.payload.content.content, "utf8"), expectedBytes, variant);
    assert.equal(read.payload.sha256, sha256(expectedBytes), variant);
    const casBefore = fake.casRequests;
    const writesBefore = fake.successfulWrites;
    const idempotencyKey = "strict-source-" + variant;
    const nextContent = read.payload.content.content.replace("before", "après");
    const plan = await call(session, "obsidian_note_replace_plan", {
      path: FIXTURE_PATH,
      nextContent,
      idempotencyKey,
      expectedBeforeSha256: read.payload.sha256,
    });
    assert.equal(plan.payload.beforeProof.details.sha256, read.payload.sha256, variant);
    const apply = await call(session, "obsidian_note_replace_apply", {
      planRef: plan.payload.planRef,
      idempotencyKey,
      completionMode: "verified",
    });
    assertTerminal(apply.payload);
    assert.equal(fake.casRequests - casBefore, 1, variant);
    assert.equal(fake.successfulWrites - writesBefore, 1, variant);
    const after = await call(session, "obsidian_read_note", { filePath: FIXTURE_PATH });
    assert.equal(after.payload.sha256, sha256(nextContent), variant);
    assert.deepEqual(Buffer.from(after.payload.content, "utf8"), Buffer.from(nextContent, "utf8"), variant);
    assert.equal(fake.content, nextContent, variant);
  }

  {
    const source = "\uFEFF" + INITIAL_CONTENT.replace(/\n/g, "\r\n");
    const fixtures = [
      ["text", [{ op: "replace_literal", search: "before", replacement: "après" }], "before", "après"],
      ["frontmatter", [{ op: "set", key: "statut", value: "révisé" }], "statut: actif", "statut: révisé"],
    ];
    for (const [family, operations, from, to] of fixtures) {
      fake.reset(source);
      const read = await call(session, "obsidian_read_note", { filePath: FIXTURE_PATH });
      const expected = read.payload.content.replace(from, to);
      const idempotencyKey = "bom-projection-" + family;
      const casBefore = fake.casRequests;
      const plan = await call(session, "obsidian_" + family + "_patch_plan", {
        path: FIXTURE_PATH, operations, idempotencyKey,
      });
      assert.equal(plan.payload.phase, "planned");
      assert.equal(fake.casRequests, casBefore);
      const applied = await call(session, "obsidian_" + family + "_patch_apply", {
        planRef: plan.payload.planRef, idempotencyKey, completionMode: "verified",
      });
      assertTerminal(applied.payload);
      assert.equal(fake.casRequests, casBefore + 1);
      const reread = await call(session, "obsidian_read_note", { filePath: FIXTURE_PATH });
      assert.equal(reread.payload.content, expected);
      assert.equal(reread.payload.sha256, sha256(Buffer.from(expected)));
      assert.equal(fake.content, expected);
    }

    // The original recipe supplies a BOM-free whole replacement explicitly.
    fake.reset(source);
    const read = await call(session, "obsidian_read_note", { filePath: FIXTURE_PATH });
    const nextContent = INITIAL_CONTENT.replace("before", "après");
    const idempotencyKey = "explicitly-remove-bom";
    const plan = await call(session, "obsidian_note_replace_plan", {
      path: FIXTURE_PATH, nextContent, idempotencyKey, expectedBeforeSha256: read.payload.sha256,
    });
    const applied = await call(session, "obsidian_note_replace_apply", {
      planRef: plan.payload.planRef, idempotencyKey, completionMode: "verified",
    });
    assertTerminal(applied.payload);
    assert.equal(fake.content, nextContent);
  }

  // Half of an emoji cannot be written as it is: refused before any plan. The two halves together pass.
  fake.reset();
  for (const [half, nextText] of [["high", "x\ud83d y"], ["low", "x\ude00 y"], ["reversed", "\ude00\ud83d"]]) {
    const before = fake.content, refused = await call(session, "obsidian_note_replace_plan", {
      path: FIXTURE_PATH, nextContent: nextContent("half") + nextText, idempotencyKey: `half-emoji-${half}`,
    }, true);
    assert.equal(refused.payload.error.details.reasonCode, "note_content_not_well_formed", JSON.stringify(refused.payload));
    assert.equal(refused.payload.error.details.mutationMayHaveApplied, false);
    assert.equal(fake.content, before);
  }
  await call(session, "obsidian_note_replace_plan", { path: FIXTURE_PATH, nextContent: nextContent("half") + "x\ud83d\ude00 y", idempotencyKey: "whole-emoji" });

  fake.reset();
  const readA = await call(session, "obsidian_read_note", {
    filePath: FIXTURE_PATH,
    format: "json",
  });
  const shaA = sha256(readA.payload.content.content);
  const editB = nextContent("third-party-edit");
  fake.content = editB;
  const staleBeforePlan = await call(session, "obsidian_note_replace_plan", {
    path: FIXTURE_PATH,
    nextContent: nextContent("based-on-a"),
    idempotencyKey: "stale-before-plan",
    expectedBeforeSha256: shaA,
  }, true);
  assert.equal(staleBeforePlan.payload.error.code, "CONFLICT", "an edit after read and before plan must refuse the stale replacement");
  assert.equal(staleBeforePlan.payload.error.details.reasonCode, "note_replace_base_changed");
  assert.equal(staleBeforePlan.payload.error.details.observedSha256, sha256(editB));
  assert.equal(staleBeforePlan.payload.error.details.mutationMayHaveApplied, false);
  assert.equal(fake.content, editB);
  assert.equal(readA.payload.sha256, shaA, "the read hash must cover the returned UTF-8 content");

  const staleBeforePlanRetry = await call(session, "obsidian_note_replace_plan", {
    path: FIXTURE_PATH,
    nextContent: nextContent("based-on-b"),
    idempotencyKey: "stale-before-plan",
    expectedBeforeSha256: sha256(editB),
  });
  assert.equal(staleBeforePlanRetry.payload.beforeProof.details.sha256, sha256(editB), "the refused request must not have sealed a plan or bound the key");

  fake.reset();
  const staleRequest = {
    path: FIXTURE_PATH,
    nextContent: nextContent("stale-target"),
    idempotencyKey: "stale-target",
    expectedBeforeSha256: readA.payload.sha256,
  };
  const stalePlan = await call(session, "obsidian_note_replace_plan", staleRequest);
  fake.content = editB;
  const staleReplay = await call(session, "obsidian_note_replace_plan", staleRequest);
  assert.equal(staleReplay.payload.planRef, stalePlan.payload.planRef, "same-base retries replay the sealed plan even after a later edit");
  const differentBase = await call(session, "obsidian_note_replace_plan", {
    ...staleRequest,
    expectedBeforeSha256: sha256(editB),
  }, true);
  assert.equal(differentBase.payload.error.code, "CONFLICT", "the same key cannot be rebound to a different expected base");
  const staleWrites = fake.successfulWrites;
  const stale = await call(session, "obsidian_note_replace_apply", {
    planRef: stalePlan.payload.planRef,
    idempotencyKey: "stale-target",
  });
  assertTerminal(stale.payload, "conflict");
  assert.equal(stale.payload.refusal?.reasonCode, "content_changed_since_plan");
  assert.equal(fake.successfulWrites, staleWrites);
  assert.equal(fake.content, editB, "apply preserves an edit made after planning");

  // A wrapper preflight refusal has not sent a CAS and must not wait for
  // an automation window belonging to a write that never happened.
  fake.reset(INITIAL_CONTENT.replace("statut:", "modification: 2026-08-17T10:00\nstatut:"));
  fake.dateProtection = [{ pluginId: "frontmatter-date-manager", createdPropertyName: "création", modifiedPropertyName: "modification" }];
  fake.settlement = { contractVersion: 1, modifiedTimeFrontmatter: { integrations: [{ pluginId: "frontmatter-date-manager", propertyName: "modification", settlementObservationDelayMs: 37250 }], utcOffsetMinutes: 0 } };
  const noDispatchPlan = await call(session, "obsidian_note_replace_plan", { path: FIXTURE_PATH, nextContent: fake.content.replace("before", "intended"), idempotencyKey: "pre-dispatch-conflict-with-date-window" });
  fake.content = fake.content.replace("before", "concurrent edit");
  const noDispatchCas = fake.casRequests;
  const noDispatchResult = await call(session, "obsidian_note_replace_apply", { planRef: noDispatchPlan.payload.planRef, idempotencyKey: "pre-dispatch-conflict-with-date-window", completionMode: "deferred" });
  assertTerminal(noDispatchResult.payload, "conflict");
  assert.equal(noDispatchResult.payload.refusal?.reasonCode, "content_changed_since_plan");
  assert.equal(noDispatchResult.payload.postflight.checkAfter, undefined);
  assert.equal(fake.casRequests, noDispatchCas);
  assert.ok(fake.content.includes("concurrent edit"));

  fake.reset();
  const bindingPlan = await call(session, "obsidian_note_replace_plan", {
    path: FIXTURE_PATH,
    nextContent: nextContent("wrong-backend"),
    idempotencyKey: "wrong-backend",
  });
  fake.bindingFingerprint = sha256("different-fixture-vault");
  const bindingCas = fake.casRequests;
  const binding = await call(session, "obsidian_note_replace_apply", {
    planRef: bindingPlan.payload.planRef,
    idempotencyKey: "wrong-backend",
  });
  assertTerminal(binding.payload, "rejected");
  assert.equal(fake.casRequests, bindingCas);
  fake.bindingFingerprint = DEFAULT_BINDING;

  fake.reset();
  const winnerPlan = await call(session, "obsidian_note_replace_plan", {
    path: FIXTURE_PATH,
    nextContent: nextContent("winner"),
    idempotencyKey: "two-plan-winner",
  });
  const loserPlan = await call(session, "obsidian_note_replace_plan", {
    path: FIXTURE_PATH,
    nextContent: nextContent("loser"),
    idempotencyKey: "two-plan-loser",
  });
  const blockedWinner = fake.blockNextCas();
  const writesBeforeRace = fake.successfulWrites;
  const winnerPromise = call(session, "obsidian_note_replace_apply", {
    planRef: winnerPlan.payload.planRef,
    idempotencyKey: "two-plan-winner",
  });
  await blockedWinner.entered;
  const loser = await call(session, "obsidian_note_replace_apply", {
    planRef: loserPlan.payload.planRef,
    idempotencyKey: "two-plan-loser",
  });
  blockedWinner.release();
  const winner = await winnerPromise;
  assertTerminal(loser.payload, "committed");
  assertTerminal(winner.payload, "conflict");
  assert.equal(fake.successfulWrites - writesBeforeRace, 1);
  assert.equal(fake.content, nextContent("loser"));

  fake.reset();
  const gatePlan = await call(session, "obsidian_note_replace_plan", {
    path: FIXTURE_PATH,
    nextContent: nextContent("gate-closed"),
    idempotencyKey: "gate-closed",
  });
  fake.writeEnabled = false;
  const gateCas = fake.casRequests;
  const gateResult = await call(session, "obsidian_note_replace_apply", {
    planRef: gatePlan.payload.planRef,
    idempotencyKey: "gate-closed",
  }, true);
  assert.equal(gateResult.payload.error.details.reasonCode, "note_writes_disabled");
  assert.equal(fake.casRequests, gateCas);
  assert.equal(fake.content, INITIAL_CONTENT);
  fake.writeEnabled = true;

  fake.reset();
  const concurrentPlan = await call(session, "obsidian_note_replace_plan", {
    path: FIXTURE_PATH,
    nextContent: nextContent("concurrent-apply"),
    idempotencyKey: "concurrent-apply-mcp",
  });
  const blockApply = fake.blockNextCas();
  const concurrentCasBefore = fake.casRequests;
  const concurrentWritesBefore = fake.successfulWrites;
  const firstApplyPromise = call(session, "obsidian_note_replace_apply", {
    planRef: concurrentPlan.payload.planRef,
    idempotencyKey: "concurrent-apply-mcp",
  });
  await blockApply.entered;
  const secondApply = await call(session, "obsidian_note_replace_apply", {
    planRef: concurrentPlan.payload.planRef,
    idempotencyKey: "concurrent-apply-mcp",
  });
  assert.equal(secondApply.payload.phase, "applying");
  assert.equal(secondApply.payload.outcome, null);
  assert.equal(fake.casRequests - concurrentCasBefore, 1);
  blockApply.release();
  const firstApply = await firstApplyPromise;
  assertTerminal(firstApply.payload);
  assert.equal(fake.successfulWrites - concurrentWritesBefore, 1);

  fake.reset();
  fake.loseResponseAfterWriteNext = true;
  const lostPlan = await call(session, "obsidian_note_replace_plan", {
    path: FIXTURE_PATH,
    nextContent: nextContent("lost-response"),
    idempotencyKey: "lost-response-mcp",
  });
  const lost = await call(session, "obsidian_note_replace_apply", {
    planRef: lostPlan.payload.planRef,
    idempotencyKey: "lost-response-mcp",
  });
  assertTerminal(lost.payload);
  const lostStatus = await call(session, "obsidian_note_replace_status", {
    planRef: lostPlan.payload.planRef,
  });
  assertTerminal(lostStatus.payload);
  assert.equal(lostStatus.payload.planDigest, lost.payload.planDigest);
  assert.equal(fake.content, nextContent("lost-response"));

  fake.reset();
  const interruptedPlan = await call(session, "obsidian_note_replace_plan", {
    path: FIXTURE_PATH,
    nextContent: nextContent("recovered-after-restart"),
    idempotencyKey: "restart-recovery-mcp",
  });
  const enteredHang = fake.hangNextCas();
  const interruptedApply = call(session, "obsidian_note_replace_apply", {
    planRef: interruptedPlan.payload.planRef,
    idempotencyKey: "restart-recovery-mcp",
  }).catch(() => undefined);
  await enteredHang;
  await session.close();
  await interruptedApply;
  await new Promise((resolve) => setTimeout(resolve, 1_200));
  session = await startClient("full", "live");
  const interruptedStatus = await call(
    session,
    "obsidian_note_replace_status",
    { planRef: interruptedPlan.payload.planRef },
  );
  assertTerminal(interruptedStatus.payload, "outcome_unknown");
  assert.equal(interruptedStatus.payload.recoveryAllowed, true);
  const recovered = await call(session, "obsidian_note_replace_recover", {
    planRef: interruptedPlan.payload.planRef,
    idempotencyKey: "restart-recovery-mcp",
  });
  assertTerminal(recovered.payload);
  assert.equal(fake.content, nextContent("recovered-after-restart"));

  fake.reset();
  fake.failBeforeWriteNext = true;
  const recoverPlan = await call(session, "obsidian_note_replace_plan", {
    path: FIXTURE_PATH,
    nextContent: nextContent("concurrent-recover"),
    idempotencyKey: "concurrent-recover-mcp",
  });
  const unknown = await call(session, "obsidian_note_replace_apply", {
    planRef: recoverPlan.payload.planRef,
    idempotencyKey: "concurrent-recover-mcp",
  });
  assertTerminal(unknown.payload, "outcome_unknown");
  assert.equal(unknown.payload.recoveryAllowed, true);
  const blockRecover = fake.blockNextCas();
  const recoverWritesBefore = fake.successfulWrites;
  const firstRecoverPromise = call(session, "obsidian_note_replace_recover", {
    planRef: recoverPlan.payload.planRef,
    idempotencyKey: "concurrent-recover-mcp",
  });
  await blockRecover.entered;
  const secondRecover = await call(session, "obsidian_note_replace_recover", {
    planRef: recoverPlan.payload.planRef,
    idempotencyKey: "concurrent-recover-mcp",
  });
  assert.equal(secondRecover.payload.phase, "applying");
  assert.equal(secondRecover.payload.outcome, null);
  blockRecover.release();
  const firstRecover = await firstRecoverPromise;
  assertTerminal(firstRecover.payload);
  assert.equal(fake.successfulWrites - recoverWritesBefore, 1);

  fake.reset();
  const policyPlan = await call(session, "obsidian_note_replace_plan", {
    path: FIXTURE_PATH,
    nextContent: nextContent("policy-revalidated"),
    idempotencyKey: "policy-revalidated",
  });
  await session.close();
  session = await startClient("readonly", "live");
  const policyCasBefore = fake.casRequests;
  const blockedApply = await call(
    session,
    "obsidian_note_replace_apply",
    {
      completionMode: "verified",
      planRef: policyPlan.payload.planRef,
      idempotencyKey: "policy-revalidated",
    },
    true,
  );
  assertPublicError(
    blockedApply.payload,
    "FORBIDDEN",
    "read-only mode",
    "read-only apply policy",
  );
  const blockedPlan = await call(
    session,
    "obsidian_note_replace_plan",
    {
      path: FIXTURE_PATH,
      nextContent: nextContent("readonly-plan"),
      idempotencyKey: "readonly-plan",
    },
    true,
  );
  assertPublicError(
    blockedPlan.payload,
    "FORBIDDEN",
    "read-only mode",
    "read-only plan policy",
  );
  assert.equal(fake.casRequests, policyCasBefore);
  await session.close();
  session = await startClient("full", "live");
  const afterPolicyRestore = await call(
    session,
    "obsidian_note_replace_apply",
    {
      completionMode: "verified",
      planRef: policyPlan.payload.planRef,
      idempotencyKey: "policy-revalidated",
    },
  );
  assertTerminal(afterPolicyRestore.payload);

  const statusCasBefore = fake.casRequests;
  await call(session, "obsidian_note_replace_status", {
    planRef: policyPlan.payload.planRef,
  });
  assert.equal(fake.casRequests, statusCasBefore);

  for (const result of observed) {
    assertNoSecret(result, "MCP response");
    assertNoJournalPath(result, "MCP response");
  }
  for (const stderr of [...stderrs, session.stderr()]) {
    assertNoSecret(stderr, "MCP stderr");
    assertNoJournalPath(stderr, "MCP stderr");
  }
  for (const file of listFiles(logsPath)) {
    const log = readFileSync(file, "utf8");
    assertNoSecret(log, `log ${file}`);
    assertNoJournalPath(log, `log ${file}`);
  }

  console.log(
    "PASS: real stdio MCP client exercised the governed note-replacement tools, exact-plan replay/recovery, process restart, protected frontmatter, policy revalidation, convergence and concurrent single-writer guarantees.",
  );
} finally {
  if (session) await session.close();
  await fake.close();
  rmSync(testRoot, { recursive: true, force: true });
}
