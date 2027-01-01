import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  ObsidianNoteReplaceConcurrencyError,
  ObsidianNoteReplaceJournal,
  startExecutionLeaseHeartbeat,
} from "../dist/services/operations/obsidianNoteReplaceJournal.js";
import { requestLogMetadata } from "../dist/services/obsidianRestAPI/requestLogMetadata.js";
import { BaseErrorCode, McpError } from "../dist/types-global/errors.js";
import { hermeticApiKey } from "./test-support/hermetic-api-key.mjs";
// The adapter loads the configuration when imported (live mode needs a key): a hermetic key for that import only.
const restoreApiKey = hermeticApiKey("fixture-api-key");
const { ObsidianNoteReplaceOperationAdapter } = await import("../dist/services/operations/obsidianNoteReplaceOperationAdapter.js");
restoreApiKey();

function sha256(content) {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function spawnJournalCreateWorker(config) {
  const child = spawn(
    process.execPath,
    ["scripts/fixtures/obsidian-note-replace-create-worker.mjs"],
    {
      env: {
        ...process.env,
        OBSIDIAN_NOTE_REPLACE_CREATE_WORKER: JSON.stringify(config),
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  return {
    completion: new Promise((resolve, reject) => {
      child.once("error", reject);
      // "close", not "exit": stdout may still hold unread output when the
      // process exits, and JSON.parse then reads an empty string.
      child.once("close", (code) => {
        if (code !== 0) {
          reject(
            new Error(
              `Journal create worker exited with ${code}: ${stderr || stdout}`,
            ),
          );
          return;
        }
        resolve(JSON.parse(stdout));
      });
    }),
  };
}

function spawnJournalOpenWorker(config) {
  const child = spawn(
    process.execPath,
    ["scripts/fixtures/obsidian-note-replace-open-worker.mjs"],
    {
      env: {
        ...process.env,
        OBSIDIAN_NOTE_REPLACE_OPEN_WORKER: JSON.stringify(config),
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  return {
    completion: new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code) => {
        if (code !== 0) {
          reject(
            new Error(
              `Journal open worker exited with ${code}: ${stderr || stdout}`,
            ),
          );
          return;
        }
        resolve(JSON.parse(stdout));
      });
    }),
  };
}

function spawnJournalLockWorker(config) {
  const child = spawn(
    process.execPath,
    ["scripts/fixtures/obsidian-note-replace-lock-worker.mjs"],
    {
      env: {
        ...process.env,
        OBSIDIAN_NOTE_REPLACE_LOCK_WORKER: JSON.stringify(config),
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  return {
    completion: new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code) => {
        if (code !== 0) {
          reject(
            new Error(
              `Journal lock worker exited with ${code}: ${stderr || stdout}`,
            ),
          );
          return;
        }
        resolve(JSON.parse(stdout));
      });
    }),
  };
}

function sourceFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(absolute);
    if (
      entry.isFile() &&
      statSync(absolute).isFile() &&
      entry.name.endsWith(".ts")
    ) {
      return [absolute];
    }
    return [];
  });
}

function assertSqliteContentionPolicyPrecedesWal() {
  for (const file of sourceFiles(path.join(process.cwd(), "src"))) {
    const source = readFileSync(file, "utf8");
    let journalModeIndex = source.indexOf("PRAGMA journal_mode");
    while (journalModeIndex >= 0) {
      const connectionIndex = source.lastIndexOf(
        "new DatabaseSync",
        journalModeIndex,
      );
      const timeoutIndex = source.lastIndexOf(
        "PRAGMA busy_timeout",
        journalModeIndex,
      );
      assert.ok(
        connectionIndex >= 0 && timeoutIndex > connectionIndex,
        `${path.relative(process.cwd(), file)} must install busy_timeout immediately after opening SQLite and before WAL negotiation`,
      );
      journalModeIndex = source.indexOf(
        "PRAGMA journal_mode",
        journalModeIndex + 1,
      );
    }
  }
}

const WORKER_BARRIER_TIMEOUT_MS = Number(
  process.env.OBSIDIAN_NOTE_REPLACE_WORKER_BARRIER_TIMEOUT_MS ?? "15000",
);
if (
  !Number.isFinite(WORKER_BARRIER_TIMEOUT_MS) ||
  WORKER_BARRIER_TIMEOUT_MS < 1_000 ||
  WORKER_BARRIER_TIMEOUT_MS > 120_000
) {
  throw new Error(
    "OBSIDIAN_NOTE_REPLACE_WORKER_BARRIER_TIMEOUT_MS must be from 1000 to 120000.",
  );
}

async function waitForFiles(paths, timeoutMs = WORKER_BARRIER_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (!paths.every((candidate) => existsSync(candidate))) {
    if (Date.now() >= deadline) {
      throw new Error(
        `Timed out waiting for worker barriers: ${paths.join(", ")}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

class FakeAtomicWriteBackend {
  bindingFingerprint = sha256("fixture-vault-instance");
  path = "Fixture/Note.md";
  reportedPath = undefined;
  content = "before";
  replaceCalls = 0;
  failBeforeWriteOnce = false;
  rejectBeforeWriteOnce = false;
  loseResponseAfterWriteOnce = false;
  afterStatus = undefined;
  afterRead = undefined;
  beforeWrite = undefined;
  afterWriteBeforeReturn = undefined;
  settlement = undefined;
  protection = undefined;

  defaultProtection() {
    return {
      contractVersion: 1,
      frontmatterDateProperties: {
        integrations: (
          this.settlement?.modifiedTimeFrontmatter.integrations ?? []
        ).map((integration) => ({
          pluginId: integration.pluginId,
          modifiedPropertyName: integration.propertyName,
        })),
      },
    };
  }

  // An apply reads the status before it takes the plan, then again before the
  // CAS. This runs the hook on the second read.
  afterStatusBeforeCas(hook) {
    this.afterStatus = async () => {
      this.afterStatus = hook;
    };
  }

  async status() {
    const response = {
      ok: true,
      contractVersion: 1,
      plugin: { id: "obsidian-atomic-write-bridge", version: "0.2.0" },
      backend: {
        kind: "obsidian-vault-process",
        bindingFingerprint: this.bindingFingerprint,
        atomicCas: true,
        writeEnabled: true,
      },
      limits: { markdownOnly: true },
      ...(this.settlement ? { settlement: this.settlement } : {}),
      protection: this.protection ?? this.defaultProtection(),
    };
    if (this.afterStatus) {
      const afterStatus = this.afterStatus;
      this.afterStatus = undefined;
      await afterStatus();
    }
    return response;
  }

  async read(payload) {
    assert.equal(payload.path, this.path);
    const response = {
      ok: true,
      contractVersion: 1,
      path: this.reportedPath ?? this.path,
      content: this.content,
      sha256: sha256(this.content),
      size: Buffer.byteLength(this.content, "utf8"),
      bindingFingerprint: this.bindingFingerprint,
    };
    if (this.afterRead) {
      const afterRead = this.afterRead;
      this.afterRead = undefined;
      await afterRead();
    }
    return response;
  }

  async replace(payload) {
    this.replaceCalls += 1;
    if (this.rejectBeforeWriteOnce) {
      this.rejectBeforeWriteOnce = false;
      throw new McpError(
        BaseErrorCode.FORBIDDEN,
        "Atomic note writes are disabled in the bridge settings.",
      );
    }
    if (payload.bindingFingerprint !== this.bindingFingerprint) {
      throw new McpError(BaseErrorCode.CONFLICT, "Fixture binding conflict.");
    }
    if (this.failBeforeWriteOnce) {
      this.failBeforeWriteOnce = false;
      throw new McpError(
        BaseErrorCode.SERVICE_UNAVAILABLE,
        "Fixture lost the request before the write.",
      );
    }
    if (this.beforeWrite) {
      const beforeWrite = this.beforeWrite;
      this.beforeWrite = undefined;
      await beforeWrite();
    }
    const beforeSha256 = sha256(this.content);
    if (beforeSha256 !== payload.expectedSha256) {
      throw new McpError(BaseErrorCode.CONFLICT, "Fixture hash conflict.");
    }
    this.content = payload.nextContent;
    const afterSha256 = sha256(this.content);
    const size = Buffer.byteLength(this.content, "utf8");
    if (this.afterWriteBeforeReturn) {
      await this.afterWriteBeforeReturn();
      this.afterWriteBeforeReturn = undefined;
    }
    if (this.loseResponseAfterWriteOnce) {
      this.loseResponseAfterWriteOnce = false;
      throw new McpError(
        BaseErrorCode.SERVICE_UNAVAILABLE,
        "Fixture lost the response after the write.",
      );
    }
    return {
      ok: true,
      contractVersion: 1,
      path: this.path,
      beforeSha256,
      afterSha256,
      size,
      bindingFingerprint: this.bindingFingerprint,
    };
  }
}

const temporaryRoot = mkdtempSync(path.join(os.tmpdir(), "optimike-note-op-"));
const journals = [];

function fixture(name, options = {}) {
  const backend = new FakeAtomicWriteBackend();
  const databasePath = path.join(temporaryRoot, `${name}.sqlite`);
  const journal = new ObsidianNoteReplaceJournal(databasePath, {
    ...(options.now ? { now: options.now } : {}),
  });
  journals.push(journal);
  return {
    backend,
    databasePath,
    journal,
    adapter: new ObsidianNoteReplaceOperationAdapter(
      backend,
      journal,
      undefined,
      {
        ...(options.now ? { now: options.now } : {}),
        ...(options.sleep ? { sleep: options.sleep } : {}),
        modifiedTimeProtectedKeys: options.modifiedTimeProtectedKeys ?? [],
      },
    ),
  };
}

try {
  assertSqliteContentionPolicyPrecedesWal();

  {
    const restoreApiKeyAgain = hermeticApiKey("fixture-api-key");
    const { GovernedNoteReplaceRuntime } = await import(
      "../dist/mcp-server/tools/governedNoteReplaceTools/runtime.js"
    );
    restoreApiKeyAgain();
    let renewalCalls = 0;
    let journalClosed = false;
    const runtime = new GovernedNoteReplaceRuntime(
      {},
      {
        renewExecutionLease() {
          renewalCalls += 1;
          throw new Error("fixture SQLite busy timeout");
        },
        close() {
          journalClosed = true;
        },
      },
      {},
      5,
    );
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.ok(renewalCalls >= 1);
    runtime.close();
    assert.equal(journalClosed, true);
  }

  {
    // Another server holds the journal: the lease heartbeat tries again without ever stopping this server, and renews
    // the lease as soon as the journal is free.
    const databasePath = path.join(temporaryRoot, "heartbeat-lock.sqlite");
    const journal = new ObsidianNoteReplaceJournal(databasePath, { sqliteBusyTimeoutMs: 1_000 });
    const other = new DatabaseSync(databasePath);
    const failures = [];
    const lease = () => other.prepare("SELECT heartbeat_at FROM obsidian_note_replace_runtime_leases").get().heartbeat_at;
    let longest = 0, last = performance.now();
    const loop = setInterval(() => { const now = performance.now(); longest = Math.max(longest, now - last); last = now; }, 10);
    const stop = startExecutionLeaseHeartbeat(journal, 50, (error) => failures.push(error.message));
    try {
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      other.exec("BEGIN IMMEDIATE");
      const held = lease();
      longest = 0;
      await wait(1_800);
      assert.ok(longest < 700, `the event loop stopped for ${Math.round(longest)} ms while the journal was held`);
      assert.equal(lease(), held, "not renewed while the journal is held");
      assert.deepEqual(failures, ["database is locked"], "told once, after the usual busy timeout");
      other.exec("ROLLBACK");
      await wait(600);
      assert.notEqual(lease(), held, "renewed soon after");
      assert.equal(other.prepare("PRAGMA busy_timeout").get().timeout, 0);
      assert.equal(journal.db.prepare("PRAGMA busy_timeout").get().timeout, 1_000, "a requested write still waits");
    } finally {
      stop();
      clearInterval(loop);
      other.close();
      journal.close();
    }
  }

  {
    // A hidden folder (.obsidian/, .trash/…) is not a note: refused before any read or write.
    const { backend, adapter } = fixture("hidden-path");
    backend.path = ".obsidian/x.md";
    await assert.rejects(
      adapter.plan({ path: backend.path, nextContent: "after", idempotencyKey: "hidden-path" }),
      (error) => {
        assert.ok(error instanceof McpError);
        assert.equal(error.code, BaseErrorCode.FORBIDDEN);
        assert.equal(error.details?.reasonCode, "hidden_path_write_refused");
        return true;
      },
    );
    assert.equal(backend.content, "before");
    assert.equal(backend.replaceCalls, 0);
  }

  {
    const { backend, adapter } = fixture("commit-replay");
    const planned = await adapter.plan({
      path: backend.path,
      nextContent: "after",
      idempotencyKey: "commit-replay",
    });
    assert.equal(planned.phase, "planned");
    assert.equal(planned.applyAllowed, true);
    assert.equal(
      (await adapter.status(planned.planRef)).planDigest,
      planned.planDigest,
    );
    const committed = await adapter.apply(planned.planRef, "commit-replay");
    assert.equal(committed.outcome, "committed");
    assert.equal(committed.postflight.status, "verified");
    assert.equal(backend.content, "after");
    assert.equal(backend.replaceCalls, 1);
    const replay = await adapter.apply(planned.planRef, "commit-replay");
    assert.equal(replay.outcome, "committed");
    assert.equal(backend.replaceCalls, 1);
  }

  {
    const { backend, adapter } = fixture("strict-base-cas-conflict");
    const planned = await adapter.plan({
      path: backend.path,
      nextContent: "after",
      idempotencyKey: "strict-base-cas-conflict",
      expectedBeforeSha256: sha256(backend.content),
    });
    backend.beforeWrite = async () => {
      backend.content = "concurrent edit";
    };
    const result = await adapter.apply(planned.planRef, "strict-base-cas-conflict");
    assert.equal(result.outcome, "conflict");
    assert.equal(backend.replaceCalls, 1);
    assert.deepEqual(result.refusal, { reasonCode: "content_changed_since_plan", mutationMayHaveApplied: false,
      message: "The file changed since the preview, or someone is writing in it right now. Nothing was written. Read it again, then make a new preview with a new idempotencyKey." });
    assert.deepEqual((await adapter.status(planned.planRef)).refusal, result.refusal, "the status says the same");
    assert.equal(backend.content, "concurrent edit", "the effect-point CAS protects an edit that arrives after apply preflight");
  }

  {
    const { backend, adapter } = fixture("cas-conflict-after-proof");
    const planned = await adapter.plan({
      path: backend.path,
      nextContent: "committed by the expired executor",
      idempotencyKey: "cas-conflict-after-proof",
    });
    backend.beforeWrite = async () => {
      backend.content = "committed by the expired executor";
    };
    const result = await adapter.apply(
      planned.planRef,
      "cas-conflict-after-proof",
    );
    assert.equal(result.outcome, "committed");
    assert.equal(result.postflight.status, "verified");
    assert.equal(backend.replaceCalls, 1);
  }

  {
    const { backend, adapter } = fixture(
      "cas-conflict-reconciliation-unavailable",
    );
    const planned = await adapter.plan({
      path: backend.path,
      nextContent: "committed while reconciliation was unavailable",
      idempotencyKey: "cas-conflict-reconciliation-unavailable",
    });
    backend.beforeWrite = async () => {
      backend.content = "committed while reconciliation was unavailable";
    };
    backend.afterRead = async () => {
      throw new McpError(
        BaseErrorCode.SERVICE_UNAVAILABLE,
        "Fixture follow-up read unavailable.",
      );
    };
    const uncertain = await adapter.apply(
      planned.planRef,
      "cas-conflict-reconciliation-unavailable",
    );
    assert.equal(uncertain.outcome, "outcome_unknown");
    assert.equal(uncertain.recoveryAllowed, true);
    const reconciled = await adapter.status(planned.planRef);
    assert.equal(reconciled.outcome, "committed");
    assert.equal(reconciled.postflight.status, "verified");
  }

  {
    const { backend, adapter } = fixture(
      "recovery-cas-conflict-after-commit-and-drift",
    );
    backend.failBeforeWriteOnce = true;
    const planned = await adapter.plan({
      path: backend.path,
      nextContent: "committed by the expired executor before later drift",
      idempotencyKey: "recovery-cas-conflict-after-commit-and-drift",
    });
    const interrupted = await adapter.apply(
      planned.planRef,
      "recovery-cas-conflict-after-commit-and-drift",
    );
    assert.equal(interrupted.outcome, "outcome_unknown");
    backend.beforeWrite = async () => {
      backend.content = "committed by the expired executor before later drift";
      backend.content = "third-party edit after the expired executor committed";
    };
    const uncertain = await adapter.recover(
      planned.planRef,
      "recovery-cas-conflict-after-commit-and-drift",
    );
    assert.equal(uncertain.outcome, "outcome_unknown");
    assert.equal(uncertain.recoveryAllowed, true);
    assert.equal(
      backend.content,
      "third-party edit after the expired executor committed",
    );
  }

  {
    const { backend, adapter } = fixture("disabled-between-status-and-cas");
    const planned = await adapter.plan({
      path: backend.path,
      nextContent: "must not be written after disable",
      idempotencyKey: "disabled-between-status-and-cas",
    });
    backend.rejectBeforeWriteOnce = true;
    const result = await adapter.apply(
      planned.planRef,
      "disabled-between-status-and-cas",
    );
    assert.equal(result.outcome, "rejected");
    assert.equal(result.recoveryAllowed, false);
    assert.equal(backend.content, "before");
    assert.equal(backend.replaceCalls, 1);
  }

  {
    const { backend, adapter } = fixture("binding-conflict");
    const planned = await adapter.plan({
      path: backend.path,
      nextContent: "must not reach another vault",
      idempotencyKey: "binding-conflict",
    });
    backend.afterStatusBeforeCas(async () => {
      backend.bindingFingerprint = sha256("different-vault-instance");
    });
    const result = await adapter.apply(planned.planRef, "binding-conflict");
    assert.equal(result.outcome, "conflict");
    assert.equal(result.refusal, undefined, "another vault answered: reading the note again would not help");
    assert.equal(backend.content, "before");
    assert.equal(backend.replaceCalls, 1);
  }

  {
    const { backend, adapter } = fixture("lost-response");
    backend.loseResponseAfterWriteOnce = true;
    const planned = await adapter.plan({
      path: backend.path,
      nextContent: "written despite lost response",
      idempotencyKey: "lost-response",
    });
    const result = await adapter.apply(planned.planRef, "lost-response");
    assert.equal(result.outcome, "committed");
    assert.equal(result.postflight.status, "verified");
    assert.equal(backend.replaceCalls, 1);
  }

  {
    let now = Date.parse("2026-08-17T09:59:58.000Z");
    const clock = () => now;
    const { backend, adapter } = fixture("lost-response-modified-time", {
      now: clock,
      modifiedTimeProtectedKeys: ["création", "modification"],
    });
    backend.content =
      "---\ncréation: 2026-08-01T09:00\nmodification: 2026-08-17T09:59\nstatut: actif\n---\navant\n";
    backend.settlement = {
      contractVersion: 1,
      modifiedTimeFrontmatter: {
        integrations: [
          {
            pluginId: "frontmatter-date-manager",
            propertyName: "modification",
            settlementObservationDelayMs: 0,
          },
        ],
        utcOffsetMinutes: 0,
      },
    };
    const expected = backend.content.replace("avant", "après");
    const planned = await adapter.plan({
      path: backend.path,
      nextContent: expected,
      idempotencyKey: "lost-response-modified-time",
    });
    now = Date.parse("2026-08-17T10:00:00.000Z");
    backend.loseResponseAfterWriteOnce = true;
    backend.afterWriteBeforeReturn = async () => {
      backend.content = backend.content.replace(
        "modification: 2026-08-17T09:59",
        "modification: 2026-08-17T10:00",
      );
      now = Date.parse("2026-08-17T10:00:02.000Z");
    };
    const result = await adapter.apply(
      planned.planRef,
      "lost-response-modified-time",
    );
    assert.equal(result.outcome, "committed");
    assert.equal(result.postflight.status, "verified");
    assert.equal(
      result.afterProof.details.sha256,
      sha256(backend.content),
      "the receipt must prove the observed settled revision",
    );
    assert.equal(
      result.afterProof.details.sealedSha256,
      sha256(expected),
      "the receipt must retain the sealed target revision",
    );
    assert.equal(
      result.afterProof.details.settlementPropertyName,
      "modification",
    );
  }

  {
    let now = Date.parse("2026-08-17T10:00:00.000Z");
    let sleepCalls = 0;
    let backend;
    const clock = () => now;
    const sleep = async (milliseconds) => {
      sleepCalls += 1;
      assert.equal(milliseconds, 2_250);
      now += milliseconds;
      backend.content = backend.content.replace(
        "changedAt: 2026-08-17T09:59",
        "changedAt: 2026-08-17T10:00",
      );
    };
    const fixtureResult = fixture("successful-response-delayed-settlement", {
      now: clock,
      sleep,
    });
    backend = fixtureResult.backend;
    const { adapter } = fixtureResult;
    backend.content =
      "---\nchangedAt: 2026-08-17T09:59\nstatut: actif\n---\navant\n";
    backend.settlement = {
      contractVersion: 1,
      modifiedTimeFrontmatter: {
        integrations: [
          {
            pluginId: "update-time",
            propertyName: "changedAt",
            settlementObservationDelayMs: 2_250,
          },
        ],
        utcOffsetMinutes: 0,
      },
    };
    const expected = backend.content.replace("avant", "après");
    const planned = await adapter.plan({
      path: backend.path,
      nextContent: expected,
      idempotencyKey: "successful-response-delayed-settlement",
    });
    backend.afterStatusBeforeCas(async () => {
      now += 10_000;
    });
    const result = await adapter.apply(
      planned.planRef,
      "successful-response-delayed-settlement",
    );
    assert.equal(sleepCalls, 1);
    assert.equal(result.outcome, "committed");
    assert.equal(result.postflight.status, "verified");
    assert.equal(result.afterProof.details.sha256, sha256(backend.content));
    assert.equal(result.afterProof.details.sealedSha256, sha256(expected));
    assert.equal(result.afterProof.details.settlementPropertyName, "changedAt");
  }

  {
    let now = Date.parse("2026-08-17T09:59:58.000Z");
    const clock = () => now;
    const { backend, adapter } = fixture(
      "lost-response-modified-time-property-inserted",
      { now: clock },
    );
    backend.content = "---\nstatut: actif\n---\navant\n";
    backend.settlement = {
      contractVersion: 1,
      modifiedTimeFrontmatter: {
        integrations: [
          {
            pluginId: "update-time-on-edit",
            propertyName: "editedAt",
            settlementObservationDelayMs: 0,
          },
        ],
        utcOffsetMinutes: 0,
      },
    };
    const expected = backend.content.replace("avant", "après");
    const planned = await adapter.plan({
      path: backend.path,
      nextContent: expected,
      idempotencyKey: "lost-response-modified-time-property-inserted",
    });
    now = Date.parse("2026-08-17T10:00:00.000Z");
    backend.loseResponseAfterWriteOnce = true;
    backend.afterWriteBeforeReturn = async () => {
      backend.content = backend.content.replace(
        "statut: actif\n",
        "statut: actif\neditedAt: 2026-08-17T10:00:01\n",
      );
      now = Date.parse("2026-08-17T10:00:02.000Z");
    };
    const result = await adapter.apply(
      planned.planRef,
      "lost-response-modified-time-property-inserted",
    );
    assert.equal(result.outcome, "committed");
    assert.equal(result.postflight.status, "verified");
    assert.equal(result.afterProof.details.sha256, sha256(backend.content));
    assert.equal(result.afterProof.details.sealedSha256, sha256(expected));
    assert.notEqual(
      result.afterProof.details.sha256,
      result.afterProof.details.sealedSha256,
      "the observed settled revision must remain distinct from the sealed revision",
    );
    assert.equal(result.afterProof.details.settlementPropertyName, "editedAt");
  }

  {
    let now = Date.parse("2026-08-17T10:00:00.000Z");
    const clock = () => now;
    const { backend, adapter } = fixture(
      "inserted-modified-time-plus-real-drift",
      { now: clock },
    );
    backend.content = "---\nstatut: actif\n---\navant\n";
    backend.settlement = {
      contractVersion: 1,
      modifiedTimeFrontmatter: {
        integrations: [
          {
            pluginId: "frontmatter-date-manager",
            propertyName: "customModified",
            settlementObservationDelayMs: 0,
          },
        ],
        utcOffsetMinutes: 0,
      },
    };
    const expected = backend.content.replace("avant", "après");
    const planned = await adapter.plan({
      path: backend.path,
      nextContent: expected,
      idempotencyKey: "inserted-modified-time-plus-real-drift",
    });
    backend.loseResponseAfterWriteOnce = true;
    backend.afterWriteBeforeReturn = async () => {
      backend.content = backend.content.replace(
        "statut: actif\n",
        "statut: concurrent\ncustomModified: 2026-08-17T10:00\n",
      );
      now = Date.parse("2026-08-17T10:00:02.000Z");
    };
    const result = await adapter.apply(
      planned.planRef,
      "inserted-modified-time-plus-real-drift",
    );
    assert.equal(result.outcome, "outcome_unknown");
    assert.equal(result.recoveryAllowed, true);
  }

  {
    const { backend, adapter } = fixture("pre-cas-status-failure", {
      modifiedTimeProtectedKeys: ["changedAt"],
    });
    backend.content =
      "---\nchangedAt: 2026-08-17T09:59\nstatut: actif\n---\navant\n";
    backend.settlement = {
      contractVersion: 1,
      modifiedTimeFrontmatter: {
        integrations: [
          {
            pluginId: "update-time",
            propertyName: "changedAt",
            settlementObservationDelayMs: 2_250,
          },
        ],
        utcOffsetMinutes: 0,
      },
    };
    const planned = await adapter.plan({
      path: backend.path,
      nextContent: backend.content.replace("avant", "après"),
      idempotencyKey: "pre-cas-status-failure",
    });
    backend.afterStatus = async () => {
      throw new Error("status unavailable before CAS");
    };
    const result = await adapter.apply(
      planned.planRef,
      "pre-cas-status-failure",
    );
    assert.equal(result.outcome, "outcome_unknown");
    assert.equal(backend.replaceCalls, 0);
    assert.equal(backend.content.endsWith("avant\n"), true);
  }

  {
    let now = Date.parse("2026-08-17T10:00:00.000Z");
    let releaseSleep;
    let sleepEnteredResolve;
    const sleepEntered = new Promise((resolve) => {
      sleepEnteredResolve = resolve;
    });
    const sleepReleased = new Promise((resolve) => {
      releaseSleep = resolve;
    });
    let backend;
    const fixtureResult = fixture("status-cannot-preempt-settlement-wait", {
      now: () => now,
      sleep: async () => {
        sleepEnteredResolve();
        await sleepReleased;
        now += 2_250;
        backend.content = backend.content.replace(
          "changedAt: 2026-08-17T09:59",
          "changedAt: 2026-08-17T10:00",
        );
      },
    });
    backend = fixtureResult.backend;
    const { adapter } = fixtureResult;
    backend.content =
      "---\nchangedAt: 2026-08-17T09:59\nstatut: actif\n---\navant\n";
    backend.settlement = {
      contractVersion: 1,
      modifiedTimeFrontmatter: {
        integrations: [
          {
            pluginId: "update-time",
            propertyName: "changedAt",
            settlementObservationDelayMs: 2_250,
          },
        ],
        utcOffsetMinutes: 0,
      },
    };
    const planned = await adapter.plan({
      path: backend.path,
      nextContent: backend.content.replace("avant", "après"),
      idempotencyKey: "status-cannot-preempt-settlement-wait",
    });
    const applyPromise = adapter.apply(
      planned.planRef,
      "status-cannot-preempt-settlement-wait",
    );
    await sleepEntered;
    const observedSealedWhileWaiting = await adapter.status(planned.planRef);
    assert.equal(observedSealedWhileWaiting.phase, "applying");
    assert.equal(observedSealedWhileWaiting.outcome, null);
    backend.content = backend.content.replace(
      "changedAt: 2026-08-17T09:59",
      "changedAt: 2026-08-17T10:00",
    );
    const observedSettlementWhileWaiting = await adapter.status(
      planned.planRef,
    );
    assert.equal(observedSettlementWhileWaiting.phase, "applying");
    assert.equal(observedSettlementWhileWaiting.outcome, null);
    releaseSleep();
    const committed = await applyPromise;
    assert.equal(committed.outcome, "committed");
    assert.equal(committed.afterProof.details.sha256, sha256(backend.content));
  }

  {
    let now = Date.parse("2026-08-17T10:00:00.000Z");
    const clock = () => now;
    const { backend, adapter } = fixture("modified-time-plus-real-drift", {
      now: clock,
      modifiedTimeProtectedKeys: ["modification"],
    });
    backend.content =
      "---\nmodification: 2026-08-17T09:59\nstatut: actif\n---\navant\n";
    backend.settlement = {
      contractVersion: 1,
      modifiedTimeFrontmatter: {
        integrations: [
          {
            pluginId: "frontmatter-date-manager",
            propertyName: "modification",
            settlementObservationDelayMs: 0,
          },
        ],
        utcOffsetMinutes: 0,
      },
    };
    const expected = backend.content.replace("avant", "après");
    const planned = await adapter.plan({
      path: backend.path,
      nextContent: expected,
      idempotencyKey: "modified-time-plus-real-drift",
    });
    backend.loseResponseAfterWriteOnce = true;
    backend.afterWriteBeforeReturn = async () => {
      backend.content = backend.content
        .replace(
          "modification: 2026-08-17T09:59",
          "modification: 2026-08-17T10:00",
        )
        .replace("statut: actif", "statut: concurrent");
      now = Date.parse("2026-08-17T10:00:02.000Z");
    };
    const result = await adapter.apply(
      planned.planRef,
      "modified-time-plus-real-drift",
    );
    assert.equal(result.outcome, "outcome_unknown");
    assert.equal(result.recoveryAllowed, true);
  }

  {
    let now = Date.parse("2026-08-17T10:00:00.000Z");
    const clock = () => now;
    const { backend, adapter } = fixture("plugin-derived-modified-time-key", {
      now: clock,
      modifiedTimeProtectedKeys: ["création", "modification"],
    });
    backend.content =
      "---\nupdated: 2026-08-17T09:59\nstatut: actif\n---\navant\n";
    backend.settlement = {
      contractVersion: 1,
      modifiedTimeFrontmatter: {
        integrations: [
          {
            pluginId: "update-time",
            propertyName: "updated",
            settlementObservationDelayMs: 0,
          },
        ],
        utcOffsetMinutes: 0,
      },
    };
    const expected = backend.content.replace("avant", "après");
    const planned = await adapter.plan({
      path: backend.path,
      nextContent: expected,
      idempotencyKey: "plugin-derived-modified-time-key",
    });
    backend.loseResponseAfterWriteOnce = true;
    backend.afterWriteBeforeReturn = async () => {
      backend.content = backend.content.replace(
        "updated: 2026-08-17T09:59",
        "updated: 2026-08-17T10:00",
      );
      now = Date.parse("2026-08-17T10:00:02.000Z");
    };
    const result = await adapter.apply(
      planned.planRef,
      "plugin-derived-modified-time-key",
    );
    assert.equal(
      result.outcome,
      "committed",
      "a supported Bridge-advertised plugin key must be admitted without a duplicate MCP allowlist entry",
    );
  }

  {
    let now = Date.parse("2026-08-17T10:00:00.000Z");
    const clock = () => now;
    const { backend, adapter } = fixture("settlement-backend-binding-race", {
      now: clock,
      modifiedTimeProtectedKeys: ["modification"],
    });
    backend.content =
      "---\nmodification: 2026-08-17T09:59\nstatut: actif\n---\navant\n";
    backend.settlement = {
      contractVersion: 1,
      modifiedTimeFrontmatter: {
        integrations: [
          {
            pluginId: "frontmatter-date-manager",
            propertyName: "modification",
            settlementObservationDelayMs: 0,
          },
        ],
        utcOffsetMinutes: 0,
      },
    };
    const expected = backend.content.replace("avant", "après");
    const planned = await adapter.plan({
      path: backend.path,
      nextContent: expected,
      idempotencyKey: "settlement-backend-binding-race",
    });
    backend.afterStatusBeforeCas(async () => {
      backend.bindingFingerprint = sha256("replacement-vault-instance");
      backend.content = expected.replace(
        "modification: 2026-08-17T09:59",
        "modification: 2026-08-17T10:00",
      );
      now = Date.parse("2026-08-17T10:00:02.000Z");
    });
    const result = await adapter.apply(
      planned.planRef,
      "settlement-backend-binding-race",
    );
    assert.equal(
      result.outcome,
      "conflict",
      "settlement proof from a replacement backend must never commit the old plan",
    );
    assert.equal(result.afterProof, undefined);
  }

  {
    let now = Date.parse("2026-08-17T10:00:00.000Z");
    const clock = () => now;
    const { backend, adapter } = fixture("settlement-logical-target-race", {
      now: clock,
      modifiedTimeProtectedKeys: ["modification"],
    });
    backend.content =
      "---\nmodification: 2026-08-17T09:59\nstatut: actif\n---\navant\n";
    backend.settlement = {
      contractVersion: 1,
      modifiedTimeFrontmatter: {
        integrations: [
          {
            pluginId: "frontmatter-date-manager",
            propertyName: "modification",
            settlementObservationDelayMs: 0,
          },
        ],
        utcOffsetMinutes: 0,
      },
    };
    const expected = backend.content.replace("avant", "après");
    const planned = await adapter.plan({
      path: backend.path,
      nextContent: expected,
      idempotencyKey: "settlement-logical-target-race",
    });
    backend.failBeforeWriteOnce = true;
    backend.afterStatusBeforeCas(async () => {
      backend.reportedPath = "Other/Note.md";
      backend.content = expected.replace(
        "modification: 2026-08-17T09:59",
        "modification: 2026-08-17T10:00",
      );
      now = Date.parse("2026-08-17T10:00:02.000Z");
    });
    const result = await adapter.apply(
      planned.planRef,
      "settlement-logical-target-race",
    );
    assert.equal(
      result.outcome,
      "conflict",
      "settlement proof from another logical path must never commit the plan",
    );
    assert.equal(result.afterProof, undefined);
  }

  {
    const { backend, journal, adapter } = fixture(
      "recover-logical-target-race",
    );
    const planned = await adapter.plan({
      path: backend.path,
      nextContent: "after",
      idempotencyKey: "recover-logical-target-race",
    });
    const applying = journal.transition(
      planned.operationId,
      ["planned"],
      "applying",
    );
    journal.transition(
      planned.operationId,
      ["applying"],
      "outcome_unknown",
      "fixture interruption",
      applying.executionOwner.attemptId,
    );
    backend.afterRead = async () => {
      backend.reportedPath = "Other/Note.md";
    };
    const result = await adapter.recover(
      planned.planRef,
      "recover-logical-target-race",
    );
    assert.equal(result.outcome, "conflict");
    assert.equal(backend.replaceCalls, 0);
  }

  {
    const { backend, adapter } = fixture("missing-settlement-delay", {
      modifiedTimeProtectedKeys: ["modification"],
    });
    backend.content =
      "---\nmodification: 2026-08-17T09:59\nstatut: actif\n---\navant\n";
    backend.settlement = {
      contractVersion: 1,
      modifiedTimeFrontmatter: {
        integrations: [
          {
            pluginId: "frontmatter-date-manager",
            propertyName: "modification",
          },
        ],
        utcOffsetMinutes: 0,
      },
    };
    await assert.rejects(
      adapter.plan({
        path: backend.path,
        nextContent: backend.content.replace("avant", "après"),
        idempotencyKey: "missing-settlement-delay",
      }),
      (error) => {
        assert.ok(error instanceof McpError);
        assert.equal(error.code, BaseErrorCode.FORBIDDEN);
        assert.equal(
          error.details?.reason,
          "atomic_write_settlement_delay_missing",
        );
        return true;
      },
    );
    assert.equal(backend.replaceCalls, 0);
  }

  {
    const { backend, journal, adapter } = fixture(
      "sealed-missing-settlement-delay",
    );
    const nextContent = "legacy sealed target";
    const legacy = journal.create({
      idempotencyKey: "sealed-missing-settlement-delay",
      requestDigest: sha256("sealed-missing-settlement-delay"),
      path: backend.path,
      beforeSha256: sha256(backend.content),
      afterSha256: sha256(nextContent),
      nextContent,
      bindingFingerprint: backend.bindingFingerprint,
      modifiedTimeSettlementPolicy: {
        contractVersion: 1,
        integrations: [
          {
            pluginId: "frontmatter-date-manager",
            propertyName: "modification",
          },
        ],
        utcOffsetMinutes: 0,
      },
    });
    const applying = journal.transition(
      legacy.operationId,
      ["planned"],
      "applying",
    );
    journal.transition(
      legacy.operationId,
      ["applying"],
      "outcome_unknown",
      "legacy interrupted attempt",
      applying.executionOwner.attemptId,
    );
    const reference = `obsidian-note-replace:v1:${legacy.operationId}`;
    const observed = await adapter.status(reference);
    assert.equal(observed.outcome, "outcome_unknown");
    await assert.rejects(
      adapter.recover(reference, "sealed-missing-settlement-delay"),
      (error) => {
        assert.ok(error instanceof McpError);
        assert.equal(error.code, BaseErrorCode.FORBIDDEN);
        assert.equal(error.details?.reason, "sealed_settlement_delay_missing");
        return true;
      },
    );
    assert.equal(backend.replaceCalls, 0);
  }

  {
    const { backend, adapter } = fixture("malformed-settlement-property", {
      modifiedTimeProtectedKeys: ["modification"],
    });
    backend.settlement = {
      contractVersion: 1,
      modifiedTimeFrontmatter: {
        integrations: [
          {
            pluginId: "frontmatter-date-manager",
            propertyName: "modification:\nunsafe",
            settlementObservationDelayMs: 0,
          },
        ],
        utcOffsetMinutes: 0,
      },
    };
    await assert.rejects(
      adapter.plan({
        path: backend.path,
        nextContent: "replacement",
        idempotencyKey: "malformed-settlement-property",
      }),
      /invalid_string|Invalid string|validation/i,
    );
    assert.equal(backend.replaceCalls, 0);
  }

  for (const [name, integrations] of [
    [
      "settlement-role-viewed-only",
      [
        {
          pluginId: "frontmatter-date-manager",
          viewedPropertyName: "settlementModified",
        },
      ],
    ],
    [
      "settlement-role-created-only",
      [
        {
          pluginId: "frontmatter-date-manager",
          createdPropertyName: "settlementModified",
        },
      ],
    ],
    [
      "settlement-role-ambiguous",
      [
        {
          pluginId: "frontmatter-date-manager",
          modifiedPropertyName: "settlementModified",
          viewedPropertyName: "settlementModified",
        },
      ],
    ],
    [
      "settlement-role-plugin-mismatch",
      [
        {
          pluginId: "update-time",
          modifiedPropertyName: "settlementModified",
        },
      ],
    ],
  ]) {
    const { backend, adapter } = fixture(name);
    backend.settlement = {
      contractVersion: 1,
      modifiedTimeFrontmatter: {
        integrations: [
          {
            pluginId: "frontmatter-date-manager",
            propertyName: "settlementModified",
            settlementObservationDelayMs: 0,
          },
        ],
        utcOffsetMinutes: 0,
      },
    };
    backend.protection = {
      contractVersion: 1,
      frontmatterDateProperties: { integrations },
    };
    await assert.rejects(
      adapter.plan({
        path: backend.path,
        nextContent: "replacement",
        idempotencyKey: name,
      }),
      (error) => {
        assert.ok(error instanceof McpError);
        assert.equal(error.code, BaseErrorCode.FORBIDDEN);
        assert.equal(
          error.details?.reason,
          "atomic_write_settlement_role_binding_missing",
        );
        assert.equal(error.message.includes("settlementModified"), false);
        assert.equal(
          JSON.stringify(error.details).includes("settlementModified"),
          false,
        );
        return true;
      },
    );
    assert.equal(
      backend.replaceCalls,
      0,
      `${name} must fail before dispatching CAS`,
    );
  }

  {
    let now = Date.parse("2026-08-17T10:00:00.000Z");
    const { backend, adapter } = fixture(
      "settlement-role-cross-plugin-not-ambiguous",
      { now: () => now },
    );
    backend.content =
      "---\neditedAt: 2026-08-17T09:59\nstatut: actif\n---\navant\n";
    backend.settlement = {
      contractVersion: 1,
      modifiedTimeFrontmatter: {
        integrations: [
          {
            pluginId: "frontmatter-date-manager",
            propertyName: "editedAt",
            settlementObservationDelayMs: 0,
          },
        ],
        utcOffsetMinutes: 0,
      },
    };
    backend.protection = {
      contractVersion: 1,
      frontmatterDateProperties: {
        integrations: [
          {
            pluginId: "frontmatter-date-manager",
            modifiedPropertyName: "editedAt",
          },
          {
            pluginId: "update-time",
            viewedPropertyName: "editedAt",
          },
        ],
      },
    };
    const expected = backend.content.replace("avant", "après");
    await assert.rejects(
      adapter.plan({
        path: backend.path,
        nextContent: expected,
        idempotencyKey: "settlement-role-cross-plugin-not-ambiguous",
      }),
      (error) => {
        assert.ok(error instanceof McpError);
        assert.equal(error.code, BaseErrorCode.FORBIDDEN);
        assert.equal(
          error.details?.reason,
          "atomic_write_settlement_role_binding_missing",
        );
        assert.equal(error.message.includes("editedAt"), false);
        assert.equal(JSON.stringify(error.details).includes("editedAt"), false);
        return true;
      },
    );
    assert.equal(
      backend.replaceCalls,
      0,
      "cross-plugin role collisions must fail before dispatching CAS",
    );
  }

  {
    const now = Date.parse("2026-08-17T10:00:00.000Z");
    const { backend, adapter } = fixture("settlement-policy-changed", {
      now: () => now,
      modifiedTimeProtectedKeys: ["modification"],
    });
    backend.content =
      "---\nmodification: 2026-08-17T09:59\nstatut: actif\n---\navant\n";
    backend.settlement = {
      contractVersion: 1,
      modifiedTimeFrontmatter: {
        integrations: [
          {
            pluginId: "frontmatter-date-manager",
            propertyName: "modification",
            settlementObservationDelayMs: 0,
          },
        ],
        utcOffsetMinutes: 0,
      },
    };
    const planned = await adapter.plan({
      path: backend.path,
      nextContent: backend.content.replace("avant", "après"),
      idempotencyKey: "settlement-policy-changed",
    });
    backend.settlement.modifiedTimeFrontmatter.integrations = [];
    const result = await adapter.apply(
      planned.planRef,
      "settlement-policy-changed",
    );
    assert.equal(result.outcome, "rejected");
    assert.equal(backend.replaceCalls, 0);
    assert.equal(backend.content.endsWith("avant\n"), true);
  }

  {
    const { backend, adapter } = fixture(
      "settlement-policy-enabled-after-plan",
    );
    backend.content =
      "---\nmodification: 2026-08-17T09:59\nstatut: actif\n---\navant\n";
    const planned = await adapter.plan({
      path: backend.path,
      nextContent: backend.content.replace("avant", "après"),
      idempotencyKey: "settlement-policy-enabled-after-plan",
    });
    backend.settlement = {
      contractVersion: 1,
      modifiedTimeFrontmatter: {
        integrations: [
          {
            pluginId: "frontmatter-date-manager",
            propertyName: "modification",
            settlementObservationDelayMs: 2_250,
          },
        ],
        utcOffsetMinutes: 0,
      },
    };
    const result = await adapter.apply(
      planned.planRef,
      "settlement-policy-enabled-after-plan",
    );
    assert.equal(result.outcome, "rejected");
    assert.equal(backend.replaceCalls, 0);
    assert.equal(backend.content.endsWith("avant\n"), true);
  }

  {
    let now = Date.parse("2026-08-17T10:00:00.000Z");
    const clock = () => now;
    const { backend, databasePath, journal, adapter } = fixture(
      "restart-modified-time-settlement",
      {
        now: clock,
        modifiedTimeProtectedKeys: ["modification"],
      },
    );
    backend.content =
      "---\nmodification: 2026-08-17T09:59\nstatut: actif\n---\navant\n";
    backend.settlement = {
      contractVersion: 1,
      modifiedTimeFrontmatter: {
        integrations: [
          {
            pluginId: "frontmatter-date-manager",
            propertyName: "modification",
            settlementObservationDelayMs: 0,
          },
        ],
        utcOffsetMinutes: 0,
      },
    };
    const expected = backend.content.replace("avant", "après");
    const planned = await adapter.plan({
      path: backend.path,
      nextContent: expected,
      idempotencyKey: "restart-modified-time-settlement",
    });
    journal.transition(planned.operationId, ["planned"], "applying");
    backend.content = expected.replace(
      "modification: 2026-08-17T09:59",
      "modification: 2026-08-17T10:00",
    );
    now = Date.parse("2026-08-17T10:00:02.000Z");
    journal.close();
    const restartedJournal = new ObsidianNoteReplaceJournal(databasePath, {
      now: clock,
    });
    journals.push(restartedJournal);
    const restartedAdapter = new ObsidianNoteReplaceOperationAdapter(
      backend,
      restartedJournal,
      undefined,
      { now: clock, modifiedTimeProtectedKeys: ["modification"] },
    );
    const observed = await restartedAdapter.status(planned.planRef);
    assert.equal(observed.outcome, "outcome_unknown");
    const recovered = await restartedAdapter.recover(
      planned.planRef,
      "restart-modified-time-settlement",
    );
    assert.equal(recovered.outcome, "committed");
    assert.equal(recovered.afterProof.details.sha256, sha256(backend.content));
  }

  {
    let now = Date.parse("2026-08-17T10:00:00.000Z");
    const clock = () => now;
    const { backend, databasePath, journal, adapter } = fixture(
      "restart-inserted-modified-time-settlement-status",
      { now: clock },
    );
    backend.content = "---\nstatut: actif\n---\navant\n";
    backend.settlement = {
      contractVersion: 1,
      modifiedTimeFrontmatter: {
        integrations: [
          {
            pluginId: "update-time-on-edit",
            propertyName: "editedAt",
            settlementObservationDelayMs: 0,
          },
        ],
        utcOffsetMinutes: 0,
      },
    };
    const expected = backend.content.replace("avant", "après");
    const planned = await adapter.plan({
      path: backend.path,
      nextContent: expected,
      idempotencyKey: "restart-inserted-modified-time-settlement-status",
    });
    const applying = journal.transition(
      planned.operationId,
      ["planned"],
      "applying",
    );
    journal.beginModifiedTimeSettlementObservation(
      planned.operationId,
      ["applying"],
      applying.executionOwner.attemptId,
    );
    backend.content = expected.replace(
      "statut: actif\n",
      "statut: actif\neditedAt: 2026-08-17T10:00:01\n",
    );
    now = Date.parse("2026-08-17T10:00:02.000Z");
    journal.close();
    const restartedJournal = new ObsidianNoteReplaceJournal(databasePath, {
      now: clock,
    });
    journals.push(restartedJournal);
    const restartedAdapter = new ObsidianNoteReplaceOperationAdapter(
      backend,
      restartedJournal,
      undefined,
      { now: clock },
    );
    const observed = await restartedAdapter.status(planned.planRef);
    assert.equal(observed.outcome, "committed");
    assert.equal(observed.afterProof.details.sha256, sha256(backend.content));
    assert.equal(backend.replaceCalls, 0);
  }

  {
    let now = Date.parse("2026-08-17T10:00:00.000Z");
    const clock = () => now;
    const { backend, databasePath, journal, adapter } = fixture(
      "restart-inserted-modified-time-settlement-recover",
      { now: clock },
    );
    backend.content = "---\nstatut: actif\n---\navant\n";
    backend.settlement = {
      contractVersion: 1,
      modifiedTimeFrontmatter: {
        integrations: [
          {
            pluginId: "update-time-on-edit",
            propertyName: "editedAt",
            settlementObservationDelayMs: 0,
          },
        ],
        utcOffsetMinutes: 0,
      },
    };
    const expected = backend.content.replace("avant", "après");
    const planned = await adapter.plan({
      path: backend.path,
      nextContent: expected,
      idempotencyKey: "restart-inserted-modified-time-settlement-recover",
    });
    const applying = journal.transition(
      planned.operationId,
      ["planned"],
      "applying",
    );
    journal.beginModifiedTimeSettlementObservation(
      planned.operationId,
      ["applying"],
      applying.executionOwner.attemptId,
    );
    backend.content = expected.replace(
      "statut: actif\n",
      "statut: actif\neditedAt: 2026-08-17T10:00:01\n",
    );
    now = Date.parse("2026-08-17T10:00:02.000Z");
    journal.close();
    const restartedJournal = new ObsidianNoteReplaceJournal(databasePath, {
      now: clock,
    });
    journals.push(restartedJournal);
    const restartedAdapter = new ObsidianNoteReplaceOperationAdapter(
      backend,
      restartedJournal,
      undefined,
      { now: clock },
    );
    const recovered = await restartedAdapter.recover(
      planned.planRef,
      "restart-inserted-modified-time-settlement-recover",
    );
    assert.equal(recovered.outcome, "committed");
    assert.equal(recovered.afterProof.details.sha256, sha256(backend.content));
    assert.equal(backend.replaceCalls, 0);
  }

  {
    let now = Date.parse("2026-08-17T10:00:00.000Z");
    const clock = () => now;
    const { backend, databasePath, journal, adapter } = fixture(
      "restart-inserted-modified-time-plus-real-drift",
      { now: clock },
    );
    backend.content = "---\nstatut: actif\n---\navant\n";
    backend.settlement = {
      contractVersion: 1,
      modifiedTimeFrontmatter: {
        integrations: [
          {
            pluginId: "update-time-on-edit",
            propertyName: "editedAt",
            settlementObservationDelayMs: 0,
          },
        ],
        utcOffsetMinutes: 0,
      },
    };
    const expected = backend.content.replace("avant", "après");
    const planned = await adapter.plan({
      path: backend.path,
      nextContent: expected,
      idempotencyKey: "restart-inserted-modified-time-plus-real-drift",
    });
    const applying = journal.transition(
      planned.operationId,
      ["planned"],
      "applying",
    );
    journal.beginModifiedTimeSettlementObservation(
      planned.operationId,
      ["applying"],
      applying.executionOwner.attemptId,
    );
    backend.content = expected.replace(
      "statut: actif\n",
      "statut: concurrent\neditedAt: 2026-08-17T10:00:01\n",
    );
    now = Date.parse("2026-08-17T10:00:02.000Z");
    journal.close();
    const restartedJournal = new ObsidianNoteReplaceJournal(databasePath, {
      now: clock,
    });
    journals.push(restartedJournal);
    const restartedAdapter = new ObsidianNoteReplaceOperationAdapter(
      backend,
      restartedJournal,
      undefined,
      { now: clock },
    );
    const observed = await restartedAdapter.status(planned.planRef);
    assert.equal(observed.outcome, "outcome_unknown");
    const recovered = await restartedAdapter.recover(
      planned.planRef,
      "restart-inserted-modified-time-plus-real-drift",
    );
    assert.equal(recovered.outcome, "outcome_unknown");
    assert.equal(backend.replaceCalls, 0);
  }

  {
    const { backend, adapter } = fixture("lost-response-then-drift");
    backend.loseResponseAfterWriteOnce = true;
    backend.afterWriteBeforeReturn = async () => {
      backend.content = "third-party edit after successful hidden write";
    };
    const planned = await adapter.plan({
      path: backend.path,
      nextContent: "written before subsequent drift",
      idempotencyKey: "lost-response-then-drift",
    });
    const result = await adapter.apply(
      planned.planRef,
      "lost-response-then-drift",
    );
    assert.equal(result.outcome, "outcome_unknown");
    assert.equal(result.recoveryAllowed, true);
    assert.equal(
      backend.content,
      "third-party edit after successful hidden write",
    );
  }

  {
    const { backend, adapter } = fixture("concurrent-status");
    const planned = await adapter.plan({
      path: backend.path,
      nextContent: "committed during concurrent status",
      idempotencyKey: "concurrent-status",
    });
    backend.afterWriteBeforeReturn = async () => {
      const concurrent = await adapter.status(planned.planRef);
      assert.equal(concurrent.outcome, "committed");
    };
    const committed = await adapter.apply(planned.planRef, "concurrent-status");
    assert.equal(committed.outcome, "committed");
    assert.equal(backend.replaceCalls, 1);
  }

  {
    const databasePath = path.join(
      temporaryRoot,
      "observer-cannot-steal-owner.sqlite",
    );
    const backend = new FakeAtomicWriteBackend();
    const ownerJournal = new ObsidianNoteReplaceJournal(databasePath);
    const observerJournal = new ObsidianNoteReplaceJournal(databasePath);
    journals.push(ownerJournal, observerJournal);
    const owner = new ObsidianNoteReplaceOperationAdapter(
      backend,
      ownerJournal,
    );
    const observer = new ObsidianNoteReplaceOperationAdapter(
      backend,
      observerJournal,
    );
    const planned = await owner.plan({
      path: backend.path,
      nextContent: "committed before later third-party drift",
      idempotencyKey: "observer-cannot-steal-owner",
    });
    backend.afterWriteBeforeReturn = async () => {
      backend.content = "third-party edit after the successful CAS";
      const observed = await observer.status(planned.planRef);
      assert.equal(observed.phase, "applying");
      assert.equal(observed.outcome, null);
    };
    const committed = await owner.apply(
      planned.planRef,
      "observer-cannot-steal-owner",
    );
    assert.equal(committed.outcome, "committed");
    assert.equal(backend.content, "third-party edit after the successful CAS");
    assert.equal(
      observerJournal.get(committed.operationId).status,
      "committed",
    );
  }

  {
    const databasePath = path.join(
      temporaryRoot,
      "multiprocess-existing-locked-open.sqlite",
    );
    const initializedJournal = new ObsidianNoteReplaceJournal(databasePath);
    initializedJournal.close();
    const lockReadyPath = path.join(temporaryRoot, "locked-open.lock-ready");
    const releasePath = path.join(temporaryRoot, "locked-open.release");
    const lockWorker = spawnJournalLockWorker({
      databasePath,
      readyPath: lockReadyPath,
      releasePath,
    });
    await waitForFiles([lockReadyPath]);

    const openReadyPath = path.join(temporaryRoot, "locked-open.open-ready");
    const startPath = path.join(temporaryRoot, "locked-open.start");
    const openWorker = spawnJournalOpenWorker({
      databasePath,
      readyPath: openReadyPath,
      startPath,
      options: {
        sqliteBusyTimeoutMs: 100,
        startupRetryWindowMs: 1_000,
        startupRetryDelayMs: 10,
      },
    });
    await waitForFiles([openReadyPath]);
    writeFileSync(startPath, "go", "utf8");
    const releaseTimer = setTimeout(
      () => writeFileSync(releasePath, "release", "utf8"),
      250,
    );
    try {
      assert.equal((await openWorker.completion).ok, true);
      assert.equal((await lockWorker.completion).ok, true);
    } finally {
      clearTimeout(releaseTimer);
      if (!existsSync(releasePath)) {
        writeFileSync(releasePath, "release", "utf8");
      }
      await lockWorker.completion.catch(() => undefined);
    }
  }

  {
    const databasePath = path.join(
      temporaryRoot,
      "active-journal-lock-recovery.sqlite",
    );
    const activeJournal = new ObsidianNoteReplaceJournal(databasePath, {
      sqliteBusyTimeoutMs: 100,
    });
    journals.push(activeJournal);
    const lockReadyPath = path.join(temporaryRoot, "active.lock-ready");
    const releasePath = path.join(temporaryRoot, "active.release");
    const lockWorker = spawnJournalLockWorker({
      databasePath,
      readyPath: lockReadyPath,
      releasePath,
    });
    await waitForFiles([lockReadyPath]);
    const releaseTimer = setTimeout(
      () => writeFileSync(releasePath, "release", "utf8"),
      250,
    );
    try {
      assert.throws(() => activeJournal.renewExecutionLease(), /locked|busy/iu);
      assert.equal((await lockWorker.completion).ok, true);
      activeJournal.renewExecutionLease();
      const afterContention = activeJournal.create({
        idempotencyKey: "active-after-contention",
        requestDigest: sha256("active-after-contention-request"),
        path: "Fixture/ActiveAfterContention.md",
        beforeSha256: sha256("before"),
        afterSha256: sha256("after"),
        nextContent: "after",
        bindingFingerprint: sha256("fixture-vault-instance"),
      });
      assert.equal(afterContention.status, "planned");
    } finally {
      clearTimeout(releaseTimer);
      if (!existsSync(releasePath)) {
        writeFileSync(releasePath, "release", "utf8");
      }
      await lockWorker.completion.catch(() => undefined);
    }
  }

  {
    const databasePath = path.join(
      temporaryRoot,
      "failed-startup-closes-connection.sqlite",
    );
    const initializedJournal = new ObsidianNoteReplaceJournal(databasePath);
    initializedJournal.close();
    const lockReadyPath = path.join(temporaryRoot, "failed-start.lock-ready");
    const releasePath = path.join(temporaryRoot, "failed-start.release");
    const lockWorker = spawnJournalLockWorker({
      databasePath,
      readyPath: lockReadyPath,
      releasePath,
    });
    await waitForFiles([lockReadyPath]);
    try {
      assert.throws(
        () =>
          new ObsidianNoteReplaceJournal(databasePath, {
            sqliteBusyTimeoutMs: 50,
            startupRetryWindowMs: 150,
            startupRetryDelayMs: 10,
          }),
        /locked|busy/iu,
      );
    } finally {
      writeFileSync(releasePath, "release", "utf8");
      await lockWorker.completion.catch(() => undefined);
    }
    const reopened = new ObsidianNoteReplaceJournal(databasePath, {
      sqliteBusyTimeoutMs: 100,
    });
    reopened.close();
  }

  {
    const { backend, adapter } = fixture("concurrent-apply");
    let releaseWrite;
    let markWriteEntered;
    const writeEntered = new Promise((resolve) => {
      markWriteEntered = resolve;
    });
    const writeReleased = new Promise((resolve) => {
      releaseWrite = resolve;
    });
    backend.beforeWrite = async () => {
      markWriteEntered();
      await writeReleased;
    };
    const planned = await adapter.plan({
      path: backend.path,
      nextContent: "one write despite concurrent apply",
      idempotencyKey: "concurrent-apply",
    });
    const firstApply = adapter.apply(planned.planRef, "concurrent-apply");
    await writeEntered;
    const replay = await adapter.apply(planned.planRef, "concurrent-apply");
    assert.equal(replay.phase, "applying");
    assert.equal(replay.outcome, null);
    assert.equal(backend.replaceCalls, 1);
    releaseWrite();
    const committed = await firstApply;
    assert.equal(committed.outcome, "committed");
    assert.equal(backend.content, "one write despite concurrent apply");
    assert.equal(backend.replaceCalls, 1);
  }

  {
    const databasePath = path.join(
      temporaryRoot,
      "concurrent-stale-planned-apply.sqlite",
    );
    const backend = new FakeAtomicWriteBackend();
    const winnerJournal = new ObsidianNoteReplaceJournal(databasePath);
    const loserJournal = new ObsidianNoteReplaceJournal(databasePath);
    journals.push(winnerJournal, loserJournal);
    const winnerAdapter = new ObsidianNoteReplaceOperationAdapter(
      backend,
      winnerJournal,
    );
    const loserAdapter = new ObsidianNoteReplaceOperationAdapter(
      backend,
      loserJournal,
    );
    const planned = await winnerAdapter.plan({
      path: backend.path,
      nextContent: "one write after stale planned read",
      idempotencyKey: "concurrent-stale-planned-apply",
    });
    const stalePlanned = loserJournal.get(planned.operationId);
    assert.equal(stalePlanned.status, "planned");

    let releaseWrite;
    let markWriteEntered;
    const writeEntered = new Promise((resolve) => {
      markWriteEntered = resolve;
    });
    const writeReleased = new Promise((resolve) => {
      releaseWrite = resolve;
    });
    backend.beforeWrite = async () => {
      markWriteEntered();
      await writeReleased;
    };

    const winnerApply = winnerAdapter.apply(
      planned.planRef,
      "concurrent-stale-planned-apply",
    );
    await writeEntered;
    const liveGet = loserJournal.get.bind(loserJournal);
    let serveStalePlan = true;
    loserJournal.get = (operationId) => {
      if (serveStalePlan && operationId === planned.operationId) {
        serveStalePlan = false;
        return stalePlanned;
      }
      return liveGet(operationId);
    };
    const losingReplay = await loserAdapter.apply(
      planned.planRef,
      "concurrent-stale-planned-apply",
    );
    assert.equal(losingReplay.phase, "applying");
    assert.equal(losingReplay.outcome, null);
    assert.equal(backend.replaceCalls, 1);
    releaseWrite();
    const committed = await winnerApply;
    assert.equal(committed.outcome, "committed");
    assert.equal(backend.content, "one write after stale planned read");
    assert.equal(backend.replaceCalls, 1);
  }

  {
    const { backend, adapter } = fixture("concurrent-recover");
    let releaseWrite;
    let markWriteEntered;
    const writeEntered = new Promise((resolve) => {
      markWriteEntered = resolve;
    });
    const writeReleased = new Promise((resolve) => {
      releaseWrite = resolve;
    });
    backend.beforeWrite = async () => {
      markWriteEntered();
      await writeReleased;
    };
    const planned = await adapter.plan({
      path: backend.path,
      nextContent: "one write despite concurrent recovery",
      idempotencyKey: "concurrent-recover",
    });
    const firstApply = adapter.apply(planned.planRef, "concurrent-recover");
    await writeEntered;
    const recovery = await adapter.recover(
      planned.planRef,
      "concurrent-recover",
    );
    assert.equal(recovery.phase, "applying");
    assert.equal(recovery.outcome, null);
    assert.equal(backend.replaceCalls, 1);
    releaseWrite();
    const committed = await firstApply;
    assert.equal(committed.outcome, "committed");
    assert.equal(backend.replaceCalls, 1);
  }

  {
    const { backend, adapter } = fixture("recover-same-plan");
    backend.failBeforeWriteOnce = true;
    const planned = await adapter.plan({
      path: backend.path,
      nextContent: "recovered",
      idempotencyKey: "recover-same-plan",
    });
    const unknown = await adapter.apply(planned.planRef, "recover-same-plan");
    assert.equal(unknown.outcome, "outcome_unknown");
    assert.equal(unknown.recoveryAllowed, true);
    assert.equal(backend.content, "before");
    const recovered = await adapter.recover(
      planned.planRef,
      "recover-same-plan",
    );
    assert.equal(recovered.outcome, "committed");
    assert.equal(backend.content, "recovered");
    assert.equal(backend.replaceCalls, 2);
  }

  {
    const { backend, adapter } = fixture("concurrent-recovery-replay");
    backend.failBeforeWriteOnce = true;
    const planned = await adapter.plan({
      path: backend.path,
      nextContent: "one write despite concurrent recovery replay",
      idempotencyKey: "concurrent-recovery-replay",
    });
    const unknown = await adapter.apply(
      planned.planRef,
      "concurrent-recovery-replay",
    );
    assert.equal(unknown.outcome, "outcome_unknown");

    let releaseFirstRead;
    let markFirstReadEntered;
    const firstReadEntered = new Promise((resolve) => {
      markFirstReadEntered = resolve;
    });
    const firstReadReleased = new Promise((resolve) => {
      releaseFirstRead = resolve;
    });
    backend.afterRead = async () => {
      markFirstReadEntered();
      await firstReadReleased;
    };

    let releaseWrite;
    let markWriteEntered;
    const writeEntered = new Promise((resolve) => {
      markWriteEntered = resolve;
    });
    const writeReleased = new Promise((resolve) => {
      releaseWrite = resolve;
    });
    backend.beforeWrite = async () => {
      markWriteEntered();
      await writeReleased;
    };

    const losingRecovery = adapter.recover(
      planned.planRef,
      "concurrent-recovery-replay",
    );
    await firstReadEntered;
    const winningRecovery = adapter.recover(
      planned.planRef,
      "concurrent-recovery-replay",
    );
    await writeEntered;
    releaseFirstRead();
    const replay = await losingRecovery;
    assert.equal(replay.phase, "applying");
    assert.equal(replay.outcome, null);
    assert.equal(backend.replaceCalls, 2);
    releaseWrite();
    const committed = await winningRecovery;
    assert.equal(committed.outcome, "committed");
    assert.equal(
      backend.content,
      "one write despite concurrent recovery replay",
    );
    assert.equal(backend.replaceCalls, 2);
  }

  {
    const { backend, adapter } = fixture("recover-race-to-after");
    backend.failBeforeWriteOnce = true;
    const planned = await adapter.plan({
      path: backend.path,
      nextContent: "appeared between recovery reads",
      idempotencyKey: "recover-race-to-after",
    });
    const unknown = await adapter.apply(
      planned.planRef,
      "recover-race-to-after",
    );
    assert.equal(unknown.outcome, "outcome_unknown");
    backend.afterRead = async () => {
      backend.content = "appeared between recovery reads";
    };
    const recovered = await adapter.recover(
      planned.planRef,
      "recover-race-to-after",
    );
    assert.equal(recovered.outcome, "committed");
    assert.equal(backend.replaceCalls, 1);
  }

  {
    let now = Date.parse("2026-08-17T10:00:00.000Z");
    const clock = () => now;
    const { backend, adapter } = fixture(
      "recover-race-to-modified-time-settlement",
      {
        now: clock,
        modifiedTimeProtectedKeys: ["modification"],
      },
    );
    backend.content =
      "---\nmodification: 2026-08-17T09:59\nstatut: actif\n---\navant\n";
    backend.settlement = {
      contractVersion: 1,
      modifiedTimeFrontmatter: {
        integrations: [
          {
            pluginId: "frontmatter-date-manager",
            propertyName: "modification",
            settlementObservationDelayMs: 0,
          },
        ],
        utcOffsetMinutes: 0,
      },
    };
    const expected = backend.content.replace("avant", "après");
    const settled = expected.replace(
      "modification: 2026-08-17T09:59",
      "modification: 2026-08-17T10:00",
    );
    const planned = await adapter.plan({
      path: backend.path,
      nextContent: expected,
      idempotencyKey: "recover-race-to-modified-time-settlement",
    });
    backend.failBeforeWriteOnce = true;
    const unknown = await adapter.apply(
      planned.planRef,
      "recover-race-to-modified-time-settlement",
    );
    assert.equal(unknown.outcome, "outcome_unknown");
    backend.afterRead = async () => {
      backend.content = settled;
      now = Date.parse("2026-08-17T10:00:02.000Z");
    };
    const recovered = await adapter.recover(
      planned.planRef,
      "recover-race-to-modified-time-settlement",
    );
    assert.equal(recovered.outcome, "committed");
    assert.equal(recovered.afterProof.details.sha256, sha256(settled));
    assert.equal(recovered.afterProof.details.sealedSha256, sha256(expected));
    assert.equal(
      recovered.afterProof.details.settlementPropertyName,
      "modification",
    );
    assert.equal(
      backend.replaceCalls,
      1,
      "recovery must converge on the settled proof without replaying CAS",
    );
  }

  {
    const { backend, databasePath, journal, adapter } = fixture(
      "same-intent-winner-before-drift",
    );
    const winnerJournal = new ObsidianNoteReplaceJournal(databasePath);
    journals.push(winnerJournal);
    const idempotencyKey = "same-intent-winner-before-drift";
    const idempotencyIdentity = sha256("same canonical P1 intent");
    const originalLookup = journal.getByIdempotencyKey.bind(journal);
    let lookupCount = 0;
    journal.getByIdempotencyKey = (key) => {
      lookupCount += 1;
      if (lookupCount <= 2) return undefined;
      return originalLookup(key);
    };
    let winner;
    backend.afterStatus = async () => {
      winner = winnerJournal.create({
        idempotencyKey,
        requestDigest: sha256("winning compiled request"),
        idempotencyIdentity,
        path: backend.path,
        beforeSha256: sha256("before"),
        afterSha256: sha256("after"),
        nextContent: "after",
        bindingFingerprint: backend.bindingFingerprint,
      });
      backend.content = "drifted after the durable winner was admitted";
    };
    const replay = await adapter.plan({
      path: backend.path,
      nextContent: "after",
      idempotencyKey,
      idempotencyIdentity,
      expectedBeforeSha256: sha256("before"),
      expectedBindingFingerprint: backend.bindingFingerprint,
    });
    assert.equal(replay.operationId, winner.operationId);
    assert.equal(replay.idempotencyKey, idempotencyKey);
    assert.ok(
      lookupCount >= 3,
      "the planner must reload the durable winner after backend observation",
    );
  }

  {
    const { backend, adapter } = fixture("idempotency-binding");
    await adapter.plan({
      path: backend.path,
      nextContent: "first",
      idempotencyKey: "same-key",
    });
    backend.content = "changed after the plan was sealed";
    const replay = await adapter.plan({
      path: backend.path,
      nextContent: "first",
      idempotencyKey: "same-key",
    });
    assert.equal(replay.idempotencyKey, "same-key");
    await assert.rejects(
      adapter.plan({
        path: backend.path,
        nextContent: "different",
        idempotencyKey: "same-key",
      }),
      (error) => {
        assert.ok(error instanceof McpError);
        assert.equal(error.code, BaseErrorCode.CONFLICT);
        assert.equal(
          error.details?.reason,
          "note_replace_idempotency_conflict",
        );
        return true;
      },
    );
  }

  {
    const databasePath = path.join(
      temporaryRoot,
      "multiprocess-fresh-open.sqlite",
    );
    const startPath = path.join(temporaryRoot, "multiprocess-open.start");
    const readyPaths = Array.from({ length: 8 }, (_, index) =>
      path.join(temporaryRoot, `multiprocess-open-${index}.ready`),
    );
    const workers = readyPaths.map((readyPath) =>
      spawnJournalOpenWorker({ databasePath, readyPath, startPath }),
    );
    await waitForFiles(readyPaths);
    writeFileSync(startPath, "go", "utf8");
    const opened = await Promise.all(
      workers.map((worker) => worker.completion),
    );
    assert.equal(
      opened.every((result) => result.ok === true),
      true,
    );
  }

  {
    const databasePath = path.join(
      temporaryRoot,
      "multiprocess-idempotent-plan.sqlite",
    );
    const initializedJournal = new ObsidianNoteReplaceJournal(databasePath);
    initializedJournal.close();
    const startPath = path.join(temporaryRoot, "multiprocess-plan.start");
    const commonInput = {
      idempotencyKey: "multiprocess-same-key",
      path: "Fixture/Multiprocess.md",
      afterSha256: sha256("after"),
      nextContent: "after",
      bindingFingerprint: sha256("fixture-vault-instance"),
    };
    const inputs = [
      {
        ...commonInput,
        beforeSha256: sha256("before observed by process a"),
        requestDigest: sha256("request sealed by process a"),
      },
      {
        ...commonInput,
        beforeSha256: sha256("before observed by process b"),
        requestDigest: sha256("request sealed by process b"),
      },
    ];
    const readyPaths = [
      path.join(temporaryRoot, "multiprocess-plan-a.ready"),
      path.join(temporaryRoot, "multiprocess-plan-b.ready"),
    ];
    const workers = readyPaths.map((readyPath, index) =>
      spawnJournalCreateWorker({
        databasePath,
        readyPath,
        startPath,
        input: inputs[index],
      }),
    );
    await waitForFiles(readyPaths);
    writeFileSync(startPath, "go", "utf8");
    const [first, second] = await Promise.all(
      workers.map((worker) => worker.completion),
    );
    assert.equal(first.operationId, second.operationId);
    assert.equal(first.idempotencyKey, commonInput.idempotencyKey);
    assert.equal(first.path, commonInput.path);
    assert.equal(second.afterSha256, commonInput.afterSha256);
    assert.equal(first.requestDigest, second.requestDigest);
  }

  {
    const privateBody = "private vault content that must not be logged";
    const metadata = requestLogMetadata({
      method: "POST",
      url: "/extensions/obsidian-atomic-write-bridge/notes/cas",
      data: { nextContent: privateBody },
      headers: { Authorization: "Bearer private-token" },
    });
    const serialized = JSON.stringify(metadata);
    assert.equal(metadata.hasBody, true);
    assert.equal(serialized.includes(privateBody), false);
    assert.equal(serialized.includes("private-token"), false);
  }

  {
    const restartPath = path.join(temporaryRoot, "restart-interruption.sqlite");
    const firstJournal = new ObsidianNoteReplaceJournal(restartPath);
    const applying = firstJournal.create({
      idempotencyKey: "restart-interruption",
      requestDigest: sha256("restart-interruption-request"),
      path: "Fixture/Restart.md",
      beforeSha256: sha256("before"),
      afterSha256: sha256("after"),
      nextContent: "retained exact recovery content",
      bindingFingerprint: sha256("fixture-vault-instance"),
    });
    firstJournal.transition(applying.operationId, ["planned"], "applying");
    firstJournal.close();
    const restartedJournal = new ObsidianNoteReplaceJournal(restartPath);
    journals.push(restartedJournal);
    const interrupted = restartedJournal.get(applying.operationId);
    assert.equal(interrupted.status, "outcome_unknown");
    assert.equal(interrupted.nextContent, "retained exact recovery content");
    assert.match(
      interrupted.failure,
      /process restarted|owning runtime closed/u,
    );
  }

  {
    const sharedPath = path.join(temporaryRoot, "live-owner.sqlite");
    let leaseNow = Date.parse("2026-08-13T00:00:00.000Z");
    const leaseOptions = {
      now: () => leaseNow,
      executionLeaseMs: 1_000,
      executionSweepIntervalMs: 100,
    };
    const ownerJournal = new ObsidianNoteReplaceJournal(
      sharedPath,
      leaseOptions,
    );
    journals.push(ownerJournal);
    const applying = ownerJournal.create({
      idempotencyKey: "live-owner",
      requestDigest: sha256("live-owner-request"),
      path: "Fixture/LiveOwner.md",
      beforeSha256: sha256("before"),
      afterSha256: sha256("after"),
      nextContent: "content owned by the live executor",
      bindingFingerprint: sha256("fixture-vault-instance"),
    });
    const originalExecution = ownerJournal.transition(
      applying.operationId,
      ["planned"],
      "applying",
    );
    const observerJournal = new ObsidianNoteReplaceJournal(
      sharedPath,
      leaseOptions,
    );
    journals.push(observerJournal);
    assert.equal(observerJournal.get(applying.operationId).status, "applying");
    // A restarted process can reuse the same OS PID (for example PID 1 in a
    // container). Only expiry of the previous instance lease proves that its
    // executor disappeared.
    leaseNow += 2_000;
    const interrupted = observerJournal.get(applying.operationId);
    assert.equal(interrupted.status, "outcome_unknown");
    assert.match(interrupted.failure, /process restarted/u);
    observerJournal.renewExecutionLease();
    const recoveredExecution = observerJournal.transition(
      applying.operationId,
      ["outcome_unknown"],
      "applying",
    );
    assert.notEqual(
      recoveredExecution.executionOwner.instanceId,
      originalExecution.executionOwner.instanceId,
    );
    assert.notEqual(
      recoveredExecution.executionOwner.attemptId,
      originalExecution.executionOwner.attemptId,
    );
    assert.throws(
      () =>
        ownerJournal.transition(
          applying.operationId,
          ["applying"],
          "conflict",
          "stale executor must not terminalize the recovered owner",
          originalExecution.executionOwner.attemptId,
        ),
      ObsidianNoteReplaceConcurrencyError,
    );
    assert.equal(
      observerJournal.get(applying.operationId).executionOwner.instanceId,
      recoveredExecution.executionOwner.instanceId,
    );
    ownerJournal.close();
    observerJournal.close();
  }

  {
    const sharedPath = path.join(
      temporaryRoot,
      "same-runtime-attempt-fence.sqlite",
    );
    let leaseNow = Date.parse("2026-08-13T00:00:00.000Z");
    const journal = new ObsidianNoteReplaceJournal(sharedPath, {
      now: () => leaseNow,
      executionLeaseMs: 1_000,
      executionSweepIntervalMs: 100,
    });
    journals.push(journal);
    const planned = journal.create({
      idempotencyKey: "same-runtime-attempt-fence",
      requestDigest: sha256("same-runtime-attempt-fence-request"),
      path: "Fixture/SameRuntimeAttempt.md",
      beforeSha256: sha256("before"),
      afterSha256: sha256("after"),
      nextContent: "content protected by an attempt fence",
      bindingFingerprint: sha256("fixture-vault-instance"),
    });
    const originalAttempt = journal.transition(
      planned.operationId,
      ["planned"],
      "applying",
    );
    leaseNow += 2_000;
    assert.equal(journal.get(planned.operationId).status, "outcome_unknown");
    journal.renewExecutionLease();
    const recoveredAttempt = journal.transition(
      planned.operationId,
      ["outcome_unknown"],
      "applying",
    );
    assert.equal(
      recoveredAttempt.executionOwner.instanceId,
      originalAttempt.executionOwner.instanceId,
    );
    assert.notEqual(
      recoveredAttempt.executionOwner.attemptId,
      originalAttempt.executionOwner.attemptId,
    );
    assert.throws(
      () =>
        journal.transition(
          planned.operationId,
          ["applying"],
          "conflict",
          "a delayed callback from the expired attempt must be fenced",
          originalAttempt.executionOwner.attemptId,
        ),
      ObsidianNoteReplaceConcurrencyError,
    );
    assert.equal(
      journal.get(planned.operationId).executionOwner.attemptId,
      recoveredAttempt.executionOwner.attemptId,
    );
  }

  {
    const sharedPath = path.join(temporaryRoot, "owner-lease-policy.sqlite");
    let leaseNow = Date.parse("2026-08-13T00:00:00.000Z");
    const ownerJournal = new ObsidianNoteReplaceJournal(sharedPath, {
      now: () => leaseNow,
      executionLeaseMs: 30_000,
      executionSweepIntervalMs: 100,
    });
    journals.push(ownerJournal);
    const applying = ownerJournal.create({
      idempotencyKey: "owner-lease-policy",
      requestDigest: sha256("owner-lease-policy-request"),
      path: "Fixture/OwnerLease.md",
      beforeSha256: sha256("before"),
      afterSha256: sha256("after"),
      nextContent: "owned under the owner's lease policy",
      bindingFingerprint: sha256("fixture-vault-instance"),
    });
    ownerJournal.transition(applying.operationId, ["planned"], "applying");
    leaseNow += 2_000;
    const shortLeaseObserver = new ObsidianNoteReplaceJournal(sharedPath, {
      now: () => leaseNow,
      executionLeaseMs: 1_000,
      executionSweepIntervalMs: 100,
    });
    journals.push(shortLeaseObserver);
    assert.equal(
      shortLeaseObserver.get(applying.operationId).status,
      "applying",
    );
    leaseNow += 29_000;
    assert.equal(
      shortLeaseObserver.get(applying.operationId).status,
      "outcome_unknown",
    );
    ownerJournal.close();
    shortLeaseObserver.close();
  }

  {
    let now = Date.parse("2026-08-13T00:00:00.000Z");
    const retentionPath = path.join(temporaryRoot, "retention.sqlite");
    const sensitiveTerminalContent =
      "sensitive-terminal-content-4ec0d4b4-erase-from-wal";
    const journal = new ObsidianNoteReplaceJournal(retentionPath, {
      now: () => now,
      terminalRetentionMs: 1_000,
      purgeIntervalMs: 100,
    });
    journals.push(journal);
    const terminal = journal.create({
      idempotencyKey: "retention-terminal",
      requestDigest: sha256("retention-request"),
      path: "Fixture/Retention.md",
      beforeSha256: sha256("before"),
      afterSha256: sha256("after"),
      nextContent: sensitiveTerminalContent,
      bindingFingerprint: sha256("fixture-vault-instance"),
    });
    const terminalApplying = journal.transition(
      terminal.operationId,
      ["planned"],
      "applying",
    );
    const committed = journal.transition(
      terminal.operationId,
      ["applying"],
      "committed",
      undefined,
      terminalApplying.executionOwner.attemptId,
    );
    assert.equal(committed.nextContent, "");
    for (const persistedPath of [retentionPath, `${retentionPath}-wal`]) {
      if (!existsSync(persistedPath)) continue;
      assert.equal(
        readFileSync(persistedPath).includes(
          Buffer.from(sensitiveTerminalContent, "utf8"),
        ),
        false,
      );
    }
    now += 2_000;
    journal.create({
      idempotencyKey: "retention-trigger",
      requestDigest: sha256("retention-trigger"),
      path: "Fixture/Trigger.md",
      beforeSha256: sha256("before"),
      afterSha256: sha256("next"),
      nextContent: "next",
      bindingFingerprint: sha256("fixture-vault-instance"),
    });
    assert.equal(journal.get(terminal.operationId), undefined);
  }

  console.log(
    "Obsidian note replacement operation fixture passed: plan/apply/status/recover, backend binding, atomic conflict, concurrent replay, SQLite startup/contention recovery, live-owner isolation, redacted logging/WAL, and lost-response reconciliation.",
  );
} finally {
  for (const journal of journals) journal.close();
  rmSync(temporaryRoot, { recursive: true, force: true });
}
