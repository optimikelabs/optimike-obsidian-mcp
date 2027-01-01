#!/usr/bin/env node

import { configuredSkillRegistry, installSkillsExtension } from "./mcp-server/resources/skillsExtension.js";
import type { McpRequestContext } from "@modelcontextprotocol/server";
import { chatgptCompatibleResult } from "./mcp-server/transports/chatgptResultCompat.js";
import { proxyMutationFailure } from "./utils/proxyMutationFailure.js";

import "./config/toolProfileCli.js";
import { serveDualStdio } from "./mcp-server/transports/dualStdio.js";
import { answersSent, applicationGone, createStdioTransport, followAnswers } from "./mcp-server/transports/stdioStop.js";
import { installLegacyToolCatalog } from "./mcp-server/legacyToolCatalog.js";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import type { StdioServerHandle } from "@modelcontextprotocol/server/stdio";
import { mcpProtocolMode } from "./mcp-server/protocolMode.js";
import {
  READER_CONTEXT_HEADER,
  VAULT_INSTRUCTIONS_MODE_HEADER,
} from "./mcp-server/transports/httpRequestState.js";
import {
  Server,
  SdkHttpError,
  type CallToolResult,
  isInputRequiredResult,
} from "@modelcontextprotocol/server";
import {
  APPLY_CONFIRMATION_TIMEOUT_MS,
  applyConfirmationMode,
  applyConfirmationRefusalResult,
  applyConfirmationRelay,
  relayableConfirmationQuestion,
} from "./mcp-server/applyConfirmation.js";
import { APPLY_CONFIRMATION_INPUT_KEY } from "./services/applyConfirmation.js";
import {
  Client,
  DEFAULT_REQUEST_TIMEOUT_MSEC,
  ProtocolError,
  ProtocolErrorCode,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import {
  ExternalHandoffSchema,
  ExternalListSchema,
  ExternalMoveApplySchema,
  ExternalMovePlanSchema,
  ExternalMoveRollbackSchema,
  ExternalMoveStatusSchema,
  ExternalReadSchema,
  ExternalReferencesScanSchema,
  ExternalStatSchema,
  externalRootsResult,
} from "./mcp-server/tools/externalRootsTools/registration.js";
import {
  compileToolProfileNames,
  OPERON_FILESYSTEM_READ_META,
  selectAvailableToolProfileNames,
  type ToolProfileId,
} from "./mcp-server/toolProfiles.js";
import {
  resolveToolAllowlist,
  resolveToolProfile,
  TOOL_ALLOWLIST_ACTIVE_META,
  TOOL_ALLOWLIST_PROFILES_META,
} from "./mcp-server/toolProfileRuntime.js";
import {
  restrictCapabilityManifest,
  type CapabilityManifest,
} from "./services/capabilityManifest.js";
import { projectToolDescriptions } from "./mcp-server/toolExposureGuidance.js";
import {
  classifyUnavailableTool,
  readToolCallSurface,
  TOOL_CALL_SURFACE_META,
  toolCallRefusal,
  type ToolCallSurface,
} from "./mcp-server/toolCallRefusals.js";
import {
  projectVaultInstructionsResult,
  projectVaultInstructionsText,
  vaultInstructionsToolRole,
} from "./mcp-server/vaultInstructionsGate.js";
import { publicationToolRefusal } from "./mcp-server/toolErrorBoundary.js";
import { refusalForListedTools } from "./mcp-server/refusalToolNames.js";
import { configuredHeadlessMarkdownPlans, configuredHeadlessMarkdownPublications, headlessPublicationSession } from "./services/operations/headlessMarkdownPlanPolicy.js";
import { config, profileExternalMoveJournalPath } from "./config/index.js";
import { ensureLocalBackendRunning } from "./runtime/localBackend.js";
import { installationGone, InstallationGoneError } from "./setup/backendRecord.js";
import { deniedFolders, DeniedFoldersSettingError } from "./services/deniedFolders.js";
import { publicMcpToolErrorPayload } from "./utils/internal/errorHandler.js";
import { DENIED_FOLDERS_STATEMENT_PATH, DeniedFoldersPeer } from "./services/deniedFoldersPeer.js";
import {
  ExternalRootError,
  ExternalRootsService,
  externalMoveMutationUnavailableError,
  moveMutationStatus,
} from "./services/externalRootsService.js";
import {
  attestVaultFilesystemTarget,
  BackendVaultTargetUnverifiedError,
  BackendVaultAdapter,
} from "./services/externalReferences/backendVaultAdapter.js";
import type { ExternalMoveBindingIdentity } from "./services/externalReferences/backendVaultAdapter.js";
import {
  ExternalMoveCoordinator,
  projectExternalMovePlanForUnavailableDestructiveSession,
} from "./services/externalReferences/externalMoveCoordinator.js";
import {
  ExternalMoveJournal,
  isExternalMoveJournalObservationConsistent,
} from "./services/externalReferences/externalMoveJournal.js";
import type {
  ExternalMoveJournalObservation,
  ExternalMovePlan,
  ExternalMovePlanStatus,
} from "./services/externalReferences/externalMoveJournal.js";
import {
  safelyReadUntrustedErrorField,
  safelySnapshotUntrustedErrorArray,
} from "./utils/security/safeErrorField.js";

type PackageInfo = { name?: string; version?: string };
type BackendClient = {
  client: Client;
  transport: StreamableHTTPClientTransport;
};
type BackendConnection = BackendClient & {
  generation: number;
  sessionId: string;
  era: "legacy" | "modern";
  inFlight: number;
  retired: boolean;
  retiredTimer?: NodeJS.Timeout;
  closePromise?: Promise<void>;
};
type BackendFailureKind = "application" | "network" | "session-invalid";
type NetworkReplayPolicy = boolean | { toolName: string };
type BackendRetryOptions<T> = {
  signal?: AbortSignal;
  /** Only calls with an explicit readOnlyHint may be replayed after a network loss. */
  replayNetworkFailure: NetworkReplayPolicy;
  onSuccess?: (result: { generation: number; value: T }) => void;
};

class BackendOperationError extends Error {
  constructor(
    readonly generation: number,
    readonly originalError: unknown,
    readonly networkReplayAuthorized: boolean,
    readonly era: "legacy" | "modern",
  ) {
    super("Backend operation failed");
  }
}

class BackendGenerationChangedError extends Error {}

class BackendToolNotExposedError extends Error {}

class BackendReplayNotAuthorizedError extends Error {}

const packageInfo = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf-8"),
) as PackageInfo;

const packageName = packageInfo.name ?? "optimike-obsidian-mcp";
const packageVersion = packageInfo.version ?? "0.0.0";
const projectRoot = path.dirname(
  fileURLToPath(new URL("../package.json", import.meta.url)),
);

const host = process.env.MCP_HTTP_HOST || "127.0.0.1";
const port = Number(process.env.MCP_HTTP_PORT || "3010");
// The proxy applies its own per-client profile. Its shared backend therefore
// uses the explicit full-profile endpoint because /mcp defaults to standard.
const backendUrl = new URL(`http://${host}:${port}/mcp/full`);
const healthUrl = new URL(`http://${host}:${port}/healthz`);
const backendBearerToken = process.env.MCP_BACKEND_BEARER_TOKEN?.trim();
const deniedFoldersPeer = new DeniedFoldersPeer(
  new URL(DENIED_FOLDERS_STATEMENT_PATH, backendUrl),
  backendBearerToken ? { Authorization: `Bearer ${backendBearerToken}` } : {},
);
// This client's vault-instructions choice travels to the shared backend as a
// per-request header; it is never inherited by a backend this proxy starts.
// The configuration module has already validated the value.
const clientVaultInstructionsMode = process.env.MCP_VAULT_INSTRUCTIONS?.trim() || undefined;
// Opaque per-process reader context so two agents sharing one credential do
// not share their instruction reads on a session-less (modern) backend.
const proxyReaderContext = randomUUID().replace(/-/gu, "");
const toolProfile: ToolProfileId = resolveToolProfile();
const toolAllowlist = resolveToolAllowlist();
const FAIL_CLOSED_EXTERNAL_MOVE_MUTATION_TOOLS = new Set([
  "external_move_apply",
  "external_move_rollback",
] as const);
// A profile that excludes these local endpoints can refuse them without a
// backend request. Including them still requires actual catalogue visibility.
const staticallyVisibleLocalExternalMoveMutationTools = new Set(
  compileToolProfileNames({
    profile: toolProfile,
    registrationMode: "headless-readonly",
  }),
);

function isLocalFailClosedExternalMoveMutationTool(
  toolName: string,
): toolName is "external_move_apply" | "external_move_rollback" {
  return FAIL_CLOSED_EXTERNAL_MOVE_MUTATION_TOOLS.has(
    toolName as "external_move_apply" | "external_move_rollback",
  );
}

let proxyServer: Server | undefined;
let stdioServingHandle: StdioServerHandle | undefined;

let backend: BackendConnection | undefined;
let backendGeneration = 0;
let initialConnectionPromise: Promise<BackendConnection> | undefined;
let reconnectPromise: Promise<BackendConnection> | undefined;
let allowedToolNames: Set<string> | undefined;
let backendToolNames: Set<string> | undefined;
let backendToolCallSurface: ToolCallSurface | undefined;
let backendEnforcesToolAllowlist = false;
let readOnlyToolNames: Set<string> | undefined;
let toolMetadataGeneration: number | undefined;
const retiredConnections = new Set<BackendConnection>();
let externalRootsService: ExternalRootsService | undefined;
let externalMoveCoordinator: ExternalMoveCoordinator | undefined;
let externalMoveBindingIdentity: ExternalMoveBindingIdentity | undefined;
let externalMoveUnavailableReason:
  | "not_requested"
  | "profile_required"
  | "target_unverified"
  | "backend_attestation_unavailable" = "not_requested";

function boundedDurationFromEnvironment(
  name: string,
  fallbackMs: number,
): number {
  const configured = Number(process.env[name] ?? fallbackMs);
  return Number.isFinite(configured) &&
    configured >= 1_000 &&
    configured <= 300_000
    ? Math.floor(configured)
    : fallbackMs;
}

// Longer than one backend call, so a live call reaches its own timeout first.
const retiredDrainTimeoutMs = boundedDurationFromEnvironment(
  "MCP_PROXY_RETIRED_DRAIN_TIMEOUT_MS",
  DEFAULT_REQUEST_TIMEOUT_MSEC + 5_000,
);

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort((left, right) => left.localeCompare(right))
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function rootConfigFingerprint(filePath: string): string {
  const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
  return createHash("sha256")
    .update("optimike.external-move.roots.v1\0", "utf8")
    .update(canonicalJson(parsed), "utf8")
    .digest("hex");
}

function disabledExternalRoots(): Promise<never> {
  return Promise.reject(
    new ExternalRootError(
      "configuration_invalid",
      "External roots are disabled. Configure MCP_EXTERNAL_ROOTS_FILE to enable them.",
    ),
  );
}

function unavailableExternalMove(): Promise<never> {
  return Promise.reject(
    new ExternalRootError(
      "configuration_invalid",
      "External move is unavailable because its destructive target could not be verified.",
    ),
  );
}

function disabledExternalMoveMutation(): Promise<never> {
  return Promise.reject(externalMoveMutationUnavailableError());
}

function unknownExternalMovePlan(): Promise<never> {
  return Promise.reject(
    new ExternalRootError("not_found", "Unknown external move plan."),
  );
}

const EXTERNAL_MOVE_JOURNAL_SUFFIXES = ["", "-wal"] as const;

function removePrivateJournalSnapshot(directory: string): void {
  try {
    rmSync(directory, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 50,
    });
  } catch {
    throw new Error("Private external move status snapshot cleanup failed.");
  }
}

function externalMoveJournalSnapshotSignature(
  journalPath: string,
): Array<{ suffix: string; size: string; mtimeNs: string }> {
  return EXTERNAL_MOVE_JOURNAL_SUFFIXES.flatMap((suffix) => {
    const filePath = `${journalPath}${suffix}`;
    if (!existsSync(filePath)) return [];
    const metadata = statSync(filePath, { bigint: true });
    return [
      {
        suffix,
        size: metadata.size.toString(),
        mtimeNs: metadata.mtimeNs.toString(),
      },
    ];
  });
}

function sha256File(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

/**
 * Copies a stable DB/WAL generation outside the repository before SQLite
 * opens it. SQLite rebuilds a private SHM and may checkpoint the private copy,
 * but never touches the operator's durable journal merely to serve status.
 */
function snapshotExternalMoveJournal(journalPath: string): {
  directory: string;
  databasePath: string;
} {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const directory = mkdtempSync(
      path.join(os.tmpdir(), "optimike-external-status-"),
    );
    try {
      chmodSync(directory, 0o700);
    } catch {
      // Windows ACLs remain authoritative when POSIX modes are unavailable.
    }
    const databasePath = path.join(directory, path.basename(journalPath));
    try {
      const before = externalMoveJournalSnapshotSignature(journalPath);
      if (!before.some((item) => item.suffix === "")) {
        throw new Error("The external move journal is absent.");
      }
      for (const { suffix } of before) {
        const copiedPath = `${databasePath}${suffix}`;
        copyFileSync(`${journalPath}${suffix}`, copiedPath);
        try {
          chmodSync(copiedPath, 0o600);
        } catch {
          // Windows ACLs remain authoritative when POSIX modes are unavailable.
        }
      }
      const afterCopy = externalMoveJournalSnapshotSignature(journalPath);
      const copiedGenerationIsStable =
        JSON.stringify(afterCopy) === JSON.stringify(before) &&
        afterCopy.every(
          ({ suffix }) =>
            sha256File(`${journalPath}${suffix}`) ===
            sha256File(`${databasePath}${suffix}`),
        ) &&
        JSON.stringify(externalMoveJournalSnapshotSignature(journalPath)) ===
          JSON.stringify(afterCopy);
      if (copiedGenerationIsStable) return { directory, databasePath };
    } catch {
      // A concurrent writer may rotate or append the WAL during the copy.
      // Retry from a fresh private directory; never open an unstable snapshot.
    }
    removePrivateJournalSnapshot(directory);
  }
  throw new Error("The external move journal changed during status snapshot.");
}

function readExternalMovePlanFromJournal(
  journalPath: string,
  planId: string,
): ExternalMovePlan | undefined {
  if (!existsSync(journalPath)) return undefined;
  let db: DatabaseSync | undefined;
  let snapshotDirectory: string | undefined;
  try {
    const snapshot = snapshotExternalMoveJournal(journalPath);
    snapshotDirectory = snapshot.directory;
    db = new DatabaseSync(snapshot.databasePath);
    db.exec("PRAGMA busy_timeout=5000");
    db.exec("PRAGMA query_only=ON");
    const row = db
      .prepare(
        `SELECT plan_id, idempotency_key, status, payload_json, updated_at
         FROM external_move_plans WHERE plan_id = ?`,
      )
      .get(planId) as
      | {
          plan_id?: unknown;
          idempotency_key?: unknown;
          status?: unknown;
          payload_json?: unknown;
          updated_at?: unknown;
        }
      | undefined;
    if (
      typeof row?.plan_id !== "string" ||
      typeof row.idempotency_key !== "string" ||
      typeof row.status !== "string" ||
      typeof row.payload_json !== "string" ||
      typeof row.updated_at !== "string"
    ) {
      return undefined;
    }
    const parsed = JSON.parse(row.payload_json) as unknown;
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const observed: ExternalMoveJournalObservation = {
      plan: parsed as ExternalMovePlan,
      planId: row.plan_id,
      idempotencyKey: row.idempotency_key,
      status: row.status as ExternalMovePlanStatus,
      rawPayload: row.payload_json,
      updatedAt: row.updated_at,
    };
    return isExternalMoveJournalObservationConsistent(observed)
      ? observed.plan
      : undefined;
  } catch {
    return undefined;
  } finally {
    try {
      db?.close();
    } catch {
      // Cleanup of the sensitive private copy remains mandatory even if the
      // temporary SQLite handle itself reports a close failure.
    } finally {
      if (snapshotDirectory) {
        removePrivateJournalSnapshot(snapshotDirectory);
      }
    }
  }
}

function escapeRegularExpression(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/**
 * Returns only already-existing durable journal paths. Current journals are
 * namespaced by the first 24 hex characters of their private binding digest;
 * older pre-attestation journals used the configured base filename directly.
 * Discovery never creates or opens a writable database.
 */
function externalMoveJournalCandidates(): string[] {
  const basePath = config.externalMoveJournalPath;
  if (basePath === ":memory:") return [];
  const parsed = path.parse(basePath);
  const directory = parsed.dir || ".";
  const extension = parsed.ext || ".sqlite";
  const stem = parsed.ext ? parsed.name : parsed.base;
  const profiledName = new RegExp(
    `^${escapeRegularExpression(stem)}\\.[a-f0-9]{24}${escapeRegularExpression(extension)}$`,
    "u",
  );
  let profiledPaths: string[] = [];
  try {
    profiledPaths = readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isFile() && profiledName.test(entry.name))
      .map((entry) => path.join(directory, entry.name))
      .sort((left, right) => left.localeCompare(right));
  } catch {
    // The journal directory may not exist yet. Status remains read-only and
    // must not create it merely to report that no receipt is available.
  }
  return [...new Set([basePath, ...profiledPaths])];
}

/**
 * Reads legacy and current profiled journals without constructing a new
 * destructive binding. A duplicate plan ID across journals is ambiguous and
 * therefore fails closed instead of selecting an arbitrary vault/profile.
 */
function getStoredExternalMovePlan(
  planId: string,
): ExternalMovePlan | undefined {
  let match: ExternalMovePlan | undefined;
  for (const journalPath of externalMoveJournalCandidates()) {
    const candidate = readExternalMovePlanFromJournal(journalPath, planId);
    if (!candidate) continue;
    if (match) return undefined;
    match = candidate;
  }
  return match;
}

function invalidExternalArguments(toolName: string): {
  content: Array<{ type: "text"; text: string }>;
  isError: true;
} {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(
          {
            error: "path_invalid",
            message: `Invalid ${toolName} arguments.`,
            nextAction: "fix_request",
            retryable: false,
            mutationMayHaveApplied: false,
          },
          null,
          2,
        ),
      },
    ],
    isError: true,
  };
}

const NETWORK_ERROR_CODES = new Set([
  "ECONNABORTED",
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPIPE",
  "ETIMEDOUT",
  "UND_ERR_ABORTED",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET",
]);
const SESSION_INVALID_MESSAGES = new Set([
  "Invalid or expired session ID.",
  "Session not found or expired.",
]);
const HTTP_ADMISSION_ERROR_CODE = -32015;
const MAX_HTTP_ADMISSION_ERROR_BODY_BYTES = 8 * 1024;
const HTTP_ADMISSION_MESSAGE =
  "The service is temporarily unavailable. Retry later.";
// A cancelled admission is final (retryable: false); the backend says so.
const HTTP_ADMISSION_CANCELLED_MESSAGE =
  "The request was cancelled before the server admitted it; it was not run.";
function httpAdmissionMessage(admission: HttpAdmissionReason): string {
  return admission === "cancelled"
    ? HTTP_ADMISSION_CANCELLED_MESSAGE
    : HTTP_ADMISSION_MESSAGE;
}
const HTTP_ADMISSION_REASONS = new Set<HttpAdmissionReason>([
  "queue-full",
  "identity-queue-full",
  "timeout",
  "cancelled",
]);
const HTTP_ADMISSION_REQUEST_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

type HttpAdmissionReason =
  | "queue-full"
  | "identity-queue-full"
  | "timeout"
  | "cancelled";
type HttpAdmissionError = {
  applicationCode: "SERVICE_UNAVAILABLE";
  admission: HttpAdmissionReason;
  retryable: boolean;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactlyKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
): boolean {
  const observed = Object.keys(value);
  return (
    observed.length === keys.length &&
    observed.every((key) => keys.includes(key))
  );
}

/**
 * Only the server-owned HTTP admission envelope is safe to project through
 * stdio. Its request correlation id and any future HTTP-only fields remain on
 * the HTTP boundary; all other application failures stay status-only.
 */
function httpErrorResponseText(error: SdkHttpError): string | undefined {
  let text: unknown;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(error.data, "text");
    text = descriptor && "value" in descriptor ? descriptor.value : undefined;
  } catch {
    return undefined;
  }
  return typeof text === "string" &&
    Buffer.byteLength(text, "utf8") <= MAX_HTTP_ADMISSION_ERROR_BODY_BYTES
    ? text
    : undefined;
}

function parseHttpAdmissionError(
  error: unknown,
): HttpAdmissionError | undefined {
  if (!(error instanceof SdkHttpError) || error.status !== 503) {
    return undefined;
  }
  const responseBody = httpErrorResponseText(error);
  if (responseBody === undefined) return undefined;
  try {
    const body = JSON.parse(responseBody) as unknown;
    if (
      !isRecord(body) ||
      !hasExactlyKeys(body, ["jsonrpc", "error", "id"]) ||
      body.jsonrpc !== "2.0" ||
      !(
        body.id === null ||
        typeof body.id === "string" ||
        (typeof body.id === "number" && Number.isFinite(body.id))
      ) ||
      !isRecord(body.error) ||
      !hasExactlyKeys(body.error, ["code", "message", "data"]) ||
      body.error.code !== HTTP_ADMISSION_ERROR_CODE ||
      !isRecord(body.error.data) ||
      !hasExactlyKeys(body.error.data, [
        "applicationCode",
        "admission",
        "retryable",
        "requestId",
      ]) ||
      body.error.data.applicationCode !== "SERVICE_UNAVAILABLE" ||
      typeof body.error.data.admission !== "string" ||
      !HTTP_ADMISSION_REASONS.has(
        body.error.data.admission as HttpAdmissionReason,
      ) ||
      // A backend from before the cancelled-admission message still sends
      // the generic one for a cancellation; accept both for that reason only.
      (body.error.message !==
        httpAdmissionMessage(body.error.data.admission as HttpAdmissionReason) &&
        !(body.error.data.admission === "cancelled" &&
          body.error.message === HTTP_ADMISSION_MESSAGE)) ||
      typeof body.error.data.retryable !== "boolean" ||
      body.error.data.retryable !==
        (body.error.data.admission !== "cancelled") ||
      typeof body.error.data.requestId !== "string" ||
      !HTTP_ADMISSION_REQUEST_ID.test(body.error.data.requestId)
    ) {
      return undefined;
    }
    return {
      applicationCode: "SERVICE_UNAVAILABLE",
      admission: body.error.data.admission as HttpAdmissionReason,
      retryable: body.error.data.retryable,
    };
  } catch {
    return undefined;
  }
}

function errorHasNetworkCause(
  error: unknown,
  seen = new Set<unknown>(),
): boolean {
  if (typeof error !== "object" || error === null || seen.has(error)) {
    return false;
  }
  seen.add(error);
  const code = safelyReadUntrustedErrorField(error, "code");
  if (typeof code === "string" && NETWORK_ERROR_CODES.has(code)) {
    return true;
  }
  const errors = safelyReadUntrustedErrorField(error, "errors");
  const nestedErrors = safelySnapshotUntrustedErrorArray(errors);
  if (nestedErrors) {
    for (const nested of nestedErrors) {
      if (errorHasNetworkCause(nested, seen)) return true;
    }
  }
  return errorHasNetworkCause(
    safelyReadUntrustedErrorField(error, "cause"),
    seen,
  );
}

function streamableHttpApplicationMessage(
  error: SdkHttpError,
): string | undefined {
  const responseBody = httpErrorResponseText(error);
  if (responseBody === undefined) return undefined;
  try {
    const parsed = JSON.parse(responseBody) as {
      error?: { message?: unknown };
    };
    return typeof parsed.error?.message === "string"
      ? parsed.error.message
      : undefined;
  } catch {
    return responseBody;
  }
}

/** Server-owned pre-dispatch rejection; never infer replay safety from generic 404. */
function isPublicInvalidSession(error: SdkHttpError): boolean {
  if (error.status !== 404) return false;
  const text = httpErrorResponseText(error);
  if (text === undefined) return false;
  try {
    const body: unknown = JSON.parse(text);
    return (
      isRecord(body) &&
      body.jsonrpc === "2.0" &&
      hasExactlyKeys(body, ["jsonrpc", "error", "id"]) &&
      isRecord(body.error) &&
      body.error.code === -32012 &&
      hasExactlyKeys(body.error, ["code", "message", "data"]) &&
      isRecord(body.error.data) &&
      hasExactlyKeys(body.error.data, [
        "applicationCode",
        "transportReason",
        "requestId",
      ]) &&
      body.error.data.applicationCode === "NOT_FOUND" &&
      body.error.data.transportReason === "mcp_session_invalid" &&
      typeof body.error.data.requestId === "string" &&
      HTTP_ADMISSION_REQUEST_ID.test(body.error.data.requestId)
    );
  } catch {
    return false;
  }
}

function classifyBackendFailure(
  error: unknown,
  era: "legacy" | "modern" = "legacy",
): BackendFailureKind {
  // HTTP replies are application outcomes. Only the Streamable HTTP session
  // contract gives its exact 404 payload the special meaning that the handler
  // was not entered. A generic 404 can be an application/route outcome.
  if (error instanceof SdkHttpError) {
    return era === "legacy" &&
      error.status === 404 &&
      (isPublicInvalidSession(error) ||
        SESSION_INVALID_MESSAGES.has(
          streamableHttpApplicationMessage(error) ?? "",
        ))
      ? "session-invalid"
      : "application";
  }
  return errorHasNetworkCause(error) ? "network" : "application";
}

function redactedBackendFailureDetail(error: unknown): string {
  const rawCode = safelyReadUntrustedErrorField(error, "code");
  const safeCode =
    (typeof rawCode === "string" && /^[A-Z0-9_.-]{1,64}$/u.test(rawCode)) ||
    (typeof rawCode === "number" && Number.isInteger(rawCode))
      ? String(rawCode)
      : "unknown";
  return `kind=${classifyBackendFailure(error)}, code=${safeCode}, message=[REDACTED]`;
}

function backendOutcomeUnknownError(reconnectError?: unknown): Error {
  const reconnectDetail =
    reconnectError === undefined
      ? "reconnect=succeeded for future calls"
      : `reconnect=failed (${redactedBackendFailureDetail(reconnectError)})`;
  return new Error(
    `MCP backend_outcome_unknown: the network failed after a non-read-only call may have reached the backend; the proxy did not replay it. ${reconnectDetail}.`,
  );
}

function backendReplayNotAuthorizedError(): Error {
  return new Error(
    "MCP backend_outcome_unknown: the network failed and the replacement backend generation did not prove the tool read-only; the proxy did not replay it. reconnect=succeeded for future calls.",
  );
}

function backendOutcomeUnknownAfterRetryError(): Error {
  return new Error(
    "MCP backend_outcome_unknown: the network failed after the one permitted retry of a request that may have reached the backend; the proxy did not replay it again. reconnect=not-attempted after retry.",
  );
}

/**
 * Only a refusal can reject a call. A lost answer, a server failure (HTTP 5xx,
 * 499, internal error) or an unreadable answer can all follow a write that ran.
 */
function backendCallError(failure: unknown, originalError: unknown): Error {
  const refused =
    originalError instanceof SdkHttpError
      ? originalError.status < 499 ||
        parseHttpAdmissionError(originalError) !== undefined
      : originalError instanceof ProtocolError &&
        originalError.code !== ProtocolErrorCode.InternalError;
  return failure instanceof BackendOperationError &&
    !failure.networkReplayAuthorized &&
    !refused
    ? new Error(
        "MCP backend_outcome_unknown: a non-read-only call may have run and nothing proves that it was refused; the proxy did not replay it.",
      )
    : backendApplicationError(originalError);
}

/** The backend refused the request before running it: nothing changed. */
class BackendNotAdmittedError extends Error {
  readonly code = HTTP_ADMISSION_ERROR_CODE;

  constructor(readonly data: HttpAdmissionError) {
    super(httpAdmissionMessage(data.admission));
  }
}

function backendApplicationError(error: unknown): Error {
  const admission = parseHttpAdmissionError(error);
  if (admission) {
    // The server transport adds a JSON-RPC envelope around thrown errors. Keep
    // this local error message catalogued so clients receive it once, then
    // construct their normal SDK McpError from the structured response.
    return new BackendNotAdmittedError(admission);
  }
  const rawCode =
    error instanceof SdkHttpError
      ? error.status
      : safelyReadUntrustedErrorField(error, "code");
  const numericCode =
    typeof rawCode === "number"
      ? rawCode
      : typeof rawCode === "string" && /^[0-9]{3}$/u.test(rawCode)
        ? Number(rawCode)
        : undefined;
  const safeStatus =
    numericCode !== undefined &&
    Number.isInteger(numericCode) &&
    numericCode >= 100 &&
    numericCode <= 599
      ? String(numericCode)
      : "unknown";
  return new Error(`MCP backend rejected the request (status=${safeStatus}).`);
}

function backendUnreachableError(): Error {
  return new Error("MCP backend is unreachable after retry.");
}

function closeBackendConnection(
  connection: BackendConnection,
  reason: "drained" | "drain-timeout" | "shutdown",
): Promise<void> {
  if (connection.closePromise) return connection.closePromise;
  if (connection.retiredTimer) {
    clearTimeout(connection.retiredTimer);
    connection.retiredTimer = undefined;
  }
  connection.closePromise = Promise.allSettled([
    connection.client.close(),
    connection.transport.close(),
  ]).then((results) => {
    retiredConnections.delete(connection);
    const rejected = results.filter(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (rejected.length > 0) {
      console.error(
        `[${packageName}] backend generation ${connection.generation} closed after ${reason} with ${rejected.length} close error(s)`,
      );
    } else {
      console.error(
        `[${packageName}] backend generation ${connection.generation} closed after ${reason}`,
      );
    }
  });
  return connection.closePromise;
}

function closeRetiredBackend(connection: BackendConnection): void {
  if (!connection.retired || connection.inFlight !== 0) return;
  void closeBackendConnection(connection, "drained");
}

function retireBackend(connection: BackendConnection): void {
  if (connection.retired) return;
  connection.retired = true;
  retiredConnections.add(connection);
  connection.retiredTimer = setTimeout(() => {
    if (connection.closePromise) return;
    console.error(
      `[${packageName}] backend generation ${connection.generation} exceeded the ${retiredDrainTimeoutMs}ms retired drain; aborting ${connection.inFlight} in-flight call(s)`,
    );
    void closeBackendConnection(connection, "drain-timeout");
  }, retiredDrainTimeoutMs);
  connection.retiredTimer.unref?.();
  closeRetiredBackend(connection);
}

function withoutClientVaultInstructionsMode(
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const copy = { ...env };
  delete copy.MCP_VAULT_INSTRUCTIONS;
  return copy;
}

/**
 * The SDK only reports the end of a reply stream; a request whose answer was
 * still due would wait for its own timeout. Fail it as the network loss it is.
 * A stream that stays open, however slow, is left alone.
 */
function failRequestsOnReplyStreamEnd(
  transport: StreamableHTTPClientTransport,
): void {
  const answered = new Map<unknown, () => void>();
  const receive = transport.onmessage;
  transport.onmessage = (message) => {
    if (!("method" in message)) answered.get(message.id)?.();
    receive?.(message);
  };
  const send = transport.send.bind(transport);
  transport.send = async (message, options) => {
    if (Array.isArray(message) || !("method" in message && "id" in message) || options?.onRequestStreamEnd) {
      return send(message, options);
    }
    await new Promise<void>((resolve, reject) => {
      answered.set(message.id, resolve);
      options?.requestSignal?.addEventListener("abort", () => resolve(), { once: true });
      const onRequestStreamEnd = () =>
        reject(Object.assign(new Error("Backend reply stream ended without an answer."), { code: "UND_ERR_SOCKET" }));
      send(message, { ...options, onRequestStreamEnd }).catch(reject);
    }).finally(() => answered.delete(message.id));
  };
}

async function createBackendConnection(): Promise<BackendConnection> {
  await ensureLocalBackendRunning({
    serviceName: packageName,
    url: healthUrl,
    command: process.execPath,
    // Set by the installer: a session opened before an update must start the current server, not its own old one.
    args: [process.env.MCP_BACKEND_ENTRY || path.join(projectRoot, "dist/index.js")],
    cwd: projectRoot,
    env: {
      ...withoutClientVaultInstructionsMode(process.env),
      MCP_TRANSPORT_TYPE: "http",
      // One shared backend must never inherit a per-agent stdio profile.
      // Per-client exposure is enforced by this proxy; the backend stays full.
      MCP_TOOL_PROFILE: "full",
    },
    startupTimeoutMs: Number(process.env.MCP_PROXY_START_TIMEOUT_MS || "20000"),
    spawnIfUnavailable:
      process.env.MCP_PROXY_REQUIRE_EXISTING_BACKEND?.toLowerCase() !== "true",
    assertExpected: () => {
      const gone = installationGone(port);
      if (gone) throw new InstallationGoneError(gone);
    },
  });

  if (process.env.MCP_AUTH_MODE && !backendBearerToken) {
    throw new Error(
      "MCP_BACKEND_BEARER_TOKEN is required by the stdio proxy when the shared HTTP backend uses JWT or OAuth authentication. Provision one verified credential per agent for isolated quotas.",
    );
  }

  const transport = new StreamableHTTPClientTransport(backendUrl, {
    requestInit: {
      headers: {
        ...(backendBearerToken
          ? { Authorization: `Bearer ${backendBearerToken}` }
          : {}),
        ...(clientVaultInstructionsMode
          ? { [VAULT_INSTRUCTIONS_MODE_HEADER]: clientVaultInstructionsMode }
          : {}),
        [READER_CONTEXT_HEADER]: proxyReaderContext,
      },
    },
  });
  const client = new Client(
    { name: `${packageName}-stdio-proxy`, version: packageVersion },
    {
      capabilities: {},
      versionNegotiation: {
        mode: mcpProtocolMode() === "dual" ? "auto" : "legacy",
      },
    },
  );
  await client.connect(transport);
  failRequestsOnReplyStreamEnd(transport);
  const era = client.getProtocolEra();
  if (era !== "legacy" && era !== "modern") {
    await client.close();
    throw new Error("Backend protocol era could not be verified.");
  }
  return {
    client,
    transport,
    generation: ++backendGeneration,
    sessionId: randomUUID(), // Optimike generation binding, not Mcp-Session-Id.
    era,
    inFlight: 0,
    retired: false,
  };
}

async function ensureBackendConnected(): Promise<BackendConnection> {
  if (backend) return backend;
  initialConnectionPromise ??= createBackendConnection().then((connection) => {
    backend ??= connection;
    if (backend !== connection) retireBackend(connection);
    return backend;
  });
  try {
    return await initialConnectionPromise;
  } finally {
    initialConnectionPromise = undefined;
  }
}

async function reconnectBackend(
  failedGeneration: number,
): Promise<BackendConnection> {
  if (backend && backend.generation !== failedGeneration) return backend;
  if (!backend) return ensureBackendConnected();
  reconnectPromise ??= (async () => {
    const failedConnection = backend;
    if (!failedConnection || failedConnection.generation !== failedGeneration) {
      return ensureBackendConnected();
    }
    const replacement = await createBackendConnection();
    if (backend !== failedConnection) {
      retireBackend(replacement);
      return backend ?? ensureBackendConnected();
    }
    backend = replacement;
    allowedToolNames = undefined;
    backendToolNames = undefined;
    backendToolCallSurface = undefined;
    backendEnforcesToolAllowlist = false;
    readOnlyToolNames = undefined;
    toolMetadataGeneration = undefined;
    retireBackend(failedConnection);
    return replacement;
  })();
  try {
    return await reconnectPromise;
  } finally {
    reconnectPromise = undefined;
  }
}

async function withBackendLease<T>(
  operation: (client: Client) => Promise<T>,
  options: {
    expectedGeneration?: number;
    networkReplayAuthorized: boolean;
  },
): Promise<{ generation: number; value: T }> {
  const connection = await ensureBackendConnected();
  if (
    options.expectedGeneration !== undefined &&
    connection.generation !== options.expectedGeneration
  ) {
    throw new BackendGenerationChangedError();
  }
  connection.inFlight += 1;
  try {
    return {
      generation: connection.generation,
      value: await operation(connection.client),
    };
  } catch (error) {
    throw new BackendOperationError(
      connection.generation,
      error,
      options.networkReplayAuthorized,
      connection.era,
    );
  } finally {
    connection.inFlight -= 1;
    closeRetiredBackend(connection);
  }
}

async function toolReplayProof(
  toolName: string,
): Promise<{ generation: number; readOnly: boolean }> {
  if (!readOnlyToolNames || toolMetadataGeneration !== backend?.generation) {
    await filteredBackendTools();
  }
  if (
    toolMetadataGeneration === undefined ||
    toolMetadataGeneration !== backend?.generation
  ) {
    throw new Error(
      "Backend changed generation while resolving tool replay metadata; refusing automatic replay.",
    );
  }
  if (!allowedToolNames?.has(toolName)) throw new BackendToolNotExposedError();
  return {
    generation: toolMetadataGeneration,
    readOnly: readOnlyToolNames?.has(toolName) ?? false,
  };
}

async function withGenerationBoundToolLease<T>(
  toolName: string,
  operation: (client: Client) => Promise<T>,
  requireReadOnly: boolean,
): Promise<{ generation: number; value: T }> {
  // A concurrent reconnect may rotate the active backend between metadata
  // resolution and lease acquisition. Retry only that pre-execution binding;
  // never carry an annotation proof across generations.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const proof = await toolReplayProof(toolName);
    if (requireReadOnly && !proof.readOnly) {
      throw new BackendReplayNotAuthorizedError();
    }
    try {
      return await withBackendLease(operation, {
        expectedGeneration: proof.generation,
        networkReplayAuthorized: proof.readOnly,
      });
    } catch (error) {
      if (error instanceof BackendGenerationChangedError) continue;
      throw error;
    }
  }
  throw new Error(
    "Backend changed generation repeatedly while binding tool replay metadata; refusing automatic replay.",
  );
}

async function withBackendRetry<T>(
  operationName: string,
  operation: (client: Client) => Promise<T>,
  options: BackendRetryOptions<T>,
): Promise<T> {
  const replayPolicy = options.replayNetworkFailure;
  options.signal?.throwIfAborted();
  const execute = (requireReadOnly: boolean) => {
    if (typeof replayPolicy === "boolean") {
      return withBackendLease(operation, {
        networkReplayAuthorized: replayPolicy,
      });
    }
    return withGenerationBoundToolLease(
      replayPolicy.toolName,
      operation,
      requireReadOnly,
    );
  };
  try {
    const result = await execute(false);
    options.onSuccess?.(result);
    return result.value;
  } catch (error) {
    options.signal?.throwIfAborted();
    if (error instanceof BackendToolNotExposedError) throw error;
    const failedGeneration =
      error instanceof BackendOperationError ? error.generation : undefined;
    const originalError =
      error instanceof BackendOperationError ? error.originalError : error;
    const networkReplayAuthorized =
      error instanceof BackendOperationError
        ? error.networkReplayAuthorized
        : false;
    const failureKind = classifyBackendFailure(
      originalError,
      error instanceof BackendOperationError ? error.era : "legacy",
    );
    if (failureKind === "application") {
      throw backendCallError(error, originalError);
    }

    console.error(
      `[${packageName}] ${operationName} failed against backend (${redactedBackendFailureDetail(originalError)}); reconnecting once`,
    );

    if (failedGeneration === undefined) throw backendUnreachableError();

    try {
      await reconnectBackend(failedGeneration);
    } catch (retryError) {
      if (failureKind === "network" && !networkReplayAuthorized) {
        throw backendOutcomeUnknownError(retryError);
      }
      throw retryError instanceof InstallationGoneError ? retryError : backendUnreachableError();
    }

    options.signal?.throwIfAborted();

    if (failureKind === "network" && !networkReplayAuthorized) {
      throw backendOutcomeUnknownError();
    }

    try {
      const retried = await execute(failureKind === "network");
      options.onSuccess?.(retried);
      return retried.value;
    } catch (retryError) {
      options.signal?.throwIfAborted();
      if (retryError instanceof BackendToolNotExposedError) throw retryError;
      if (retryError instanceof BackendReplayNotAuthorizedError) {
        throw backendReplayNotAuthorizedError();
      }
      const retryOriginal =
        retryError instanceof BackendOperationError
          ? retryError.originalError
          : retryError;
      const retryFailureKind = classifyBackendFailure(
        retryOriginal,
        retryError instanceof BackendOperationError ? retryError.era : "legacy",
      );
      if (retryFailureKind === "application") {
        throw backendCallError(retryError, retryOriginal);
      }
      if (
        retryError instanceof BackendOperationError &&
        retryFailureKind === "network" &&
        !retryError.networkReplayAuthorized
      ) {
        throw backendOutcomeUnknownAfterRetryError();
      }
      throw backendUnreachableError();
    }
  }
}

/** Reserved request metadata belongs to each hop, not to the upstream client. */
function backendParams<T extends { _meta?: Record<string, unknown> }>(
  params: T,
): T {
  if (!params._meta) return params;
  const metadata = Object.fromEntries(
    Object.entries(params._meta).filter(
      ([key]) => !key.startsWith("io.modelcontextprotocol/"),
    ),
  );
  return { ...params, _meta: metadata };
}

async function filteredBackendTools(
  params?: Record<string, unknown>,
  staleRefreshesRemaining = 1,
) {
  let resultGeneration: number | undefined;
  const result = await withBackendRetry(
    "listTools",
    (client) => client.listTools(params ? backendParams(params) : undefined),
    {
      replayNetworkFailure: true,
      onSuccess: ({ generation }) => {
        resultGeneration = generation;
      },
    },
  );
  if (resultGeneration === undefined) {
    throw new Error(
      "Backend tools/list completed without a connection generation.",
    );
  }
  if (backend?.generation !== resultGeneration) {
    if (staleRefreshesRemaining <= 0) {
      throw new Error(
        "Backend changed generation while tools/list was in flight; refusing to expose stale tool metadata.",
      );
    }
    return filteredBackendTools(params, staleRefreshesRemaining - 1);
  }
  const { _meta, ...catalogue } = result;
  const {
    [TOOL_ALLOWLIST_PROFILES_META]: memberships,
    [TOOL_CALL_SURFACE_META]: callSurface,
    ...publicMeta
  } = _meta ?? {};
  const nameSelectedUpstream = memberships && typeof memberships === "object" &&
    Object.hasOwn(memberships, toolProfile)
      ? (memberships as Record<string, unknown>)[toolProfile]
      : undefined;
  const availableNames = result.tools.map(({ name }) => name);
  const selectedByProfile = memberships === undefined
    ? selectAvailableToolProfileNames({
        profile: toolProfile,
        availableNames,
        operonFilesystemReads: result.tools.some((tool) => tool._meta?.[OPERON_FILESYSTEM_READ_META] === true),
        planningOnlyFamilies: configuredHeadlessMarkdownPlans(),
        publishingFamilies: configuredHeadlessMarkdownPublications(),
        publicationSession: headlessPublicationSession(),
      })
    : availableNames.filter((name) =>
        Array.isArray(nameSelectedUpstream) && nameSelectedUpstream.includes(name),
      );

  const selected = new Set(selectedByProfile.filter((name) => !toolAllowlist || toolAllowlist.has(name)));
  allowedToolNames = selected;
  backendToolNames = new Set(availableNames);
  backendToolCallSurface = readToolCallSurface(callSurface);
  backendEnforcesToolAllowlist = memberships !== undefined;
  readOnlyToolNames = new Set(
    result.tools
      .filter((tool) => tool.annotations?.readOnlyHint === true)
      .map((tool) => tool.name),
  );
  toolMetadataGeneration = resultGeneration;
  return {
    ...catalogue,
    ...(toolAllowlist || backendEnforcesToolAllowlist
      ? { _meta: { ...publicMeta, [TOOL_ALLOWLIST_ACTIVE_META]: true } }
      : Object.keys(publicMeta).length ? { _meta: publicMeta } : {}),
    tools: result.tools.filter((tool) => selected.has(tool.name)).map((tool) =>
      toolAllowlist || backendEnforcesToolAllowlist ? projectToolDescriptions(tool, selected) : tool,
    ),
  };
}

async function toolIsExposed(toolName: string): Promise<boolean> {
  const priorGeneration = toolMetadataGeneration;
  try {
    const { tools } = await filteredBackendTools();
    return tools.some(({ name }) => name === toolName);
  } catch (error) {
    // When the backend is offline, a previously advertised local move
    // mutation can still return its purely local, fail-closed refusal.
    if (!isLocalFailClosedExternalMoveMutationTool(toolName) ||
        priorGeneration === undefined || priorGeneration !== backend?.generation) throw error;
    return allowedToolNames?.has(toolName) ?? false;
  }
}

async function currentRestrictedProxyTools(): Promise<ReadonlySet<string> | undefined> {
  await filteredBackendTools();
  return toolAllowlist || backendEnforcesToolAllowlist ? allowedToolNames : undefined;
}

function restrictRuntimeStatusResult(result: CallToolResult, exposed: ReadonlySet<string>): CallToolResult {
  if (result.isError) return result;
  return {
    ...result,
    content: result.content.map((block) => {
      if (block.type !== "text") return block;
      let status: { capabilityManifest?: CapabilityManifest } | null;
      try {
        status = JSON.parse(block.text);
      } catch {
        return block;
      }
      if (!status?.capabilityManifest) return block;
      return {
        ...block,
        text: JSON.stringify({
          ...status,
          capabilityManifest: restrictCapabilityManifest(status.capabilityManifest, exposed),
        }, null, 2),
      };
    }),
  };
}

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  setTimeout(() => process.exit(0), 9_000);
  console.error(`[${packageName}] proxy shutdown on ${signal}`);
  await answersSent(7_000);
  const connections = new Set<BackendConnection>(retiredConnections);
  if (backend) connections.add(backend);
  await Promise.allSettled([
    stdioServingHandle?.close() ?? proxyServer?.close(),
    ...[...connections].map((connection) =>
      closeBackendConnection(connection, "shutdown"),
    ),
  ]);
  process.exit(0);
}

async function start() {
  // Fail closed on an unknown confirmation mode before serving (dual only).
  applyConfirmationMode();
  externalRootsService = process.env.MCP_EXTERNAL_ROOTS_FILE
    ? await ExternalRootsService.fromConfigFile(
        process.env.MCP_EXTERNAL_ROOTS_FILE,
      )
    : undefined;

  await ensureBackendConnected();
  await deniedFoldersPeer.assertStartable();
  const protection = deniedFolders().summary?.protection;
  if (protection) console.error(protection);
  if (externalRootsService) {
    externalRootsService.policy = () => deniedFoldersPeer.externalRoots();
    await deniedFoldersPeer.externalRoots();
  }
  // Cache local endpoint visibility while the backend is reachable so their
  // fail-closed response remains available if it goes offline before a call.
  if ([...FAIL_CLOSED_EXTERNAL_MOVE_MUTATION_TOOLS].some((name) =>
    staticallyVisibleLocalExternalMoveMutationTools.has(name) &&
    (!toolAllowlist || toolAllowlist.has(name)),
  )) {
    await filteredBackendTools().catch(() => undefined);
  }
  // Scan, plan and status remain diagnostic. Their binding and private SQLite
  // snapshot handling is retained, while native-handle-relative mutation is
  // unavailable on every platform.
  if (externalRootsService) {
    const moveRootsService = externalRootsService;
    const rootsFingerprint = rootConfigFingerprint(
      process.env.MCP_EXTERNAL_ROOTS_FILE!,
    );
    const expectedTargetAttestation =
      config.obsidianRuntimeMode === "headless-filesystem"
        ? attestVaultFilesystemTarget(config.obsidianVaultPath)
        : undefined;
    if (!config.externalMoveProfileId) {
      externalMoveUnavailableReason = "profile_required";
    } else if (!expectedTargetAttestation) {
      externalMoveUnavailableReason = "target_unverified";
    } else {
      try {
        const vault = new BackendVaultAdapter(
          async (name, args) => {
            let generation: number | undefined;
            const result = await withBackendRetry(
              `external reference backend adapter: ${name}`,
              (client) => client.callTool({ name, arguments: args }),
              {
                replayNetworkFailure: { toolName: name },
                onSuccess: ({ generation: completedGeneration }) => {
                  generation = completedGeneration;
                },
              },
            );
            const completedConnection = backend;
            return {
              result,
              generation,
              sessionId:
                generation === completedConnection?.generation
                  ? completedConnection?.sessionId
                  : undefined,
            };
          },
          {
            backendEndpoint: backendUrl.toString(),
            rootConfigFingerprint: rootsFingerprint,
            profileId: config.externalMoveProfileId,
            expectedTargetAttestation,
            getActiveBackendSession: () =>
              backend
                ? {
                    generation: backend.generation,
                    sessionId: backend.sessionId,
                  }
                : undefined,
          },
        );
        externalMoveBindingIdentity = await vault.getBindingIdentity();
        if (externalMoveBindingIdentity.verifiable) {
          const profiledJournalPath = profileExternalMoveJournalPath(
            config.externalMoveJournalPath,
            externalMoveBindingIdentity.bindingFingerprint,
          );
          externalMoveCoordinator = new ExternalMoveCoordinator(
            moveRootsService!,
            vault,
            () => new ExternalMoveJournal(profiledJournalPath),
          );
        } else {
          externalMoveUnavailableReason = "target_unverified";
        }
      } catch (error) {
        externalMoveUnavailableReason =
          error instanceof BackendVaultTargetUnverifiedError
            ? "target_unverified"
            : "backend_attestation_unavailable";
      }
    }
  }

  const createProxyServer = async (servingContext?: McpRequestContext) => {
    // Relay the backend's server instructions (vault agent instructions
    // pointers, computed for this client's mode) to the stdio client.
    let instructions = backend?.client.getInstructions();
    if (instructions?.includes("obsidian_read_note")) {
      const exposed = await currentRestrictedProxyTools();
      if (exposed) instructions = projectVaultInstructionsText(instructions, exposed);
    }
    const proxyServer = new Server(
      { name: `${packageName}-stdio-proxy`, version: packageVersion },
      {
        capabilities: { tools: { listChanged: true } },
        ...(instructions ? { instructions } : {}),
      },
    );
    installLegacyToolCatalog(proxyServer);
    const skills = await configuredSkillRegistry(
      externalRootsService, toolProfile, servingContext, currentRestrictedProxyTools,
    );
    if (skills) installSkillsExtension(proxyServer, skills);

    proxyServer.setRequestHandler("tools/list", async (request) =>
      filteredBackendTools(request.params),
    );

    proxyServer.setRequestHandler("tools/call", async (request, ctx) => {
      // Same order as the backend boundary: the publication admission
      // refusal precedes any other tool visibility check.
      if (headlessPublicationSession()) {
        const refusal = publicationToolRefusal(request.params.name);
        if (refusal) return refusal;
      }
      const { name } = request.params;
      const hiddenToolResult = () => {
        const reason = classifyUnavailableTool(name, backendToolNames?.has(name) ?? false, backendToolCallSurface);
        const modern = proxyServer.getNegotiatedProtocolVersion() === "2026-07-28";
        return toolCallRefusal(reason, modern, name, backendToolCallSurface);
      };
      if (toolAllowlist && !toolAllowlist.has(name)) {
        // Catalogue metadata is enough to classify the refusal. The local
        // allowlist still blocks the tool if the backend cannot be reached.
        if (!isLocalFailClosedExternalMoveMutationTool(name)) {
          await filteredBackendTools().catch(() => undefined);
        }
        return hiddenToolResult();
      }

      if (isLocalFailClosedExternalMoveMutationTool(request.params.name)) {
        if (
          !staticallyVisibleLocalExternalMoveMutationTools.has(request.params.name) ||
          !(await toolIsExposed(request.params.name))
        ) {
          return hiddenToolResult();
        }
        const parsed =
          request.params.name === "external_move_apply"
            ? ExternalMoveApplySchema.safeParse(request.params.arguments ?? {})
            : ExternalMoveRollbackSchema.safeParse(
                request.params.arguments ?? {},
              );
        if (!parsed.success) {
          return invalidExternalArguments(request.params.name);
        }
        return externalRootsResult(request.params.name, {}, () => disabledExternalMoveMutation())();
      }

      if (!(await toolIsExposed(request.params.name))) {
        return hiddenToolResult();
      }
      const mismatch = await deniedFoldersPeer.mismatch();
      if (mismatch) return { isError: true, content: [{ type: "text" as const, text: JSON.stringify(
        publicMcpToolErrorPayload(mismatch, { operation: "deniedFoldersPeer", toolName: name, params: {} }),
      ) }] };

      if (request.params.name === "external_runtime_status") {
        return externalRootsResult(request.params.name, {}, async () => ({
          enabled: Boolean(externalRootsService),
          mode: "read-only",
          localHandoffAllowed: true,
          externalMove: {
            available: false,
            ...moveMutationStatus(),
            transport: "stdio-only",
            requiresRootCapability: "move",
            identityVerified: Boolean(externalMoveCoordinator),
            planningAvailable: Boolean(externalMoveCoordinator),
            ...(externalMoveCoordinator
              ? {
                  identitySource:
                    externalMoveBindingIdentity?.vaultIdentitySource,
                }
              : {
                  // This is deliberately separate from mutationUnavailableReason:
                  // the native mutation primitive is unavailable everywhere,
                  // while planning/status can additionally be unavailable when
                  // this process cannot establish a redacted, verifiable
                  // binding. unavailableReason remains a compatibility alias
                  // for older clients; new callers must use the explicit
                  // planningUnavailableReason field.
                  planningUnavailableReason: externalMoveUnavailableReason,
                  unavailableReason: externalMoveUnavailableReason,
                }),
          },
          roots: externalRootsService
            ? await externalRootsService.listRoots()
            : [],
        }))();
      }

      if (request.params.name === "external_roots_list") {
        return externalRootsResult(request.params.name, {}, async () => ({
          roots: externalRootsService
            ? await externalRootsService.listRoots()
            : [],
        }))();
      }

      if (request.params.name === "external_list") {
        const parsed = ExternalListSchema.safeParse(
          request.params.arguments ?? {},
        );
        if (!parsed.success) {
          return invalidExternalArguments(request.params.name);
        }
        return externalRootsResult(request.params.name, {}, () =>
          externalRootsService
            ? externalRootsService.list(
                parsed.data.rootId,
                parsed.data.relativePath,
                parsed.data.depth,
                parsed.data.maxEntries,
              )
            : unavailableExternalMove(),
        )();
      }

      if (request.params.name === "external_stat") {
        const parsed = ExternalStatSchema.safeParse(
          request.params.arguments ?? {},
        );
        if (!parsed.success) {
          return invalidExternalArguments(request.params.name);
        }
        return externalRootsResult(request.params.name, {}, () =>
          externalRootsService
            ? externalRootsService.getStat(
                parsed.data.rootId,
                parsed.data.relativePath,
                parsed.data.includeHash,
              )
            : unavailableExternalMove(),
        )();
      }

      if (request.params.name === "external_read") {
        const parsed = ExternalReadSchema.safeParse(
          request.params.arguments ?? {},
        );
        if (!parsed.success) {
          return invalidExternalArguments(request.params.name);
        }
        return externalRootsResult(request.params.name, {}, () =>
          externalRootsService
            ? externalRootsService.readText(
                parsed.data.rootId,
                parsed.data.relativePath,
                parsed.data.maxChars,
              )
            : unavailableExternalMove(),
        )();
      }

      if (request.params.name === "external_handoff") {
        const parsed = ExternalHandoffSchema.safeParse(
          request.params.arguments ?? {},
        );
        if (!parsed.success) {
          return invalidExternalArguments(request.params.name);
        }

        return externalRootsResult(request.params.name, {}, () =>
          externalRootsService
            ? externalRootsService.handoff(
                parsed.data.rootId,
                parsed.data.relativePath,
                parsed.data.includeHash,
              )
            : unavailableExternalMove(),
        )();
      }

      if (request.params.name === "external_references_scan") {
        const parsed = ExternalReferencesScanSchema.safeParse(
          request.params.arguments ?? {},
        );
        if (!parsed.success) {
          return invalidExternalArguments(request.params.name);
        }
        return externalRootsResult(request.params.name, {}, () =>
          externalMoveCoordinator
            ? externalMoveCoordinator.scan(
                parsed.data.rootId,
                parsed.data.relativePath,
              )
            : unavailableExternalMove(),
        )();
      }

      if (request.params.name === "external_move_plan") {
        const parsed = ExternalMovePlanSchema.safeParse(
          request.params.arguments ?? {},
        );
        if (!parsed.success) {
          return invalidExternalArguments(request.params.name);
        }
        return externalRootsResult(request.params.name, {}, () =>
          externalMoveCoordinator
            ? externalMoveCoordinator.plan(parsed.data)
            : unavailableExternalMove(),
        )();
      }

      if (request.params.name === "external_move_status") {
        const parsed = ExternalMoveStatusSchema.safeParse(
          request.params.arguments ?? {},
        );
        if (!parsed.success) {
          return invalidExternalArguments(request.params.name);
        }
        return externalRootsResult(request.params.name, {}, async () => {
          if (
            config.externalMoveJournalPath === ":memory:" &&
            externalMoveCoordinator
          ) {
            // Made by this process, under its own setting: only the server's may have changed.
            await externalRootsService?.assertOpenPlan();
            return externalMoveCoordinator.status(parsed.data.planId);
          }
          const stored = getStoredExternalMovePlan(parsed.data.planId);
          if (!stored) return unknownExternalMovePlan();
          await externalRootsService?.assertOpenPlan(stored);
          const storedBinding = stored.bindingIdentity?.bindingFingerprint;
          if (
            externalMoveCoordinator &&
            typeof storedBinding === "string" &&
            storedBinding === externalMoveBindingIdentity?.bindingFingerprint
          ) {
            return externalMoveCoordinator.status(parsed.data.planId, stored);
          }
          // A journal may be readable after restart or from another binding, but
          // this process cannot authenticate the session that sealed it. Project
          // all actionable receipts as manual review without opening or changing
          // the durable journal.
          return projectExternalMovePlanForUnavailableDestructiveSession(
            stored,
          );
        })();
      }

      // Opt-in apply confirmation: declare form elicitation to a 2026-07-28
      // backend only when this upstream request declares it. A 2026-07-28
      // upstream gets the input_required round unchanged; a 2025-11-25
      // upstream is asked here with a classic elicitation/create. Answer
      // material that cannot be carried is refused, never dropped.
      const relay = applyConfirmationRelay(proxyServer, ctx);
      const refuse = (code: "apply_confirmation_invalid" | "apply_confirmation_unavailable") =>
        applyConfirmationRefusalResult(code, request.params.name, request.params.arguments);
      if (relay.kind === "refuse") return refuse("apply_confirmation_invalid");
      const relaying =
        relay.kind === "relay" && (await ensureBackendConnected()).era === "modern";
      if (relay.kind === "relay" && !relaying && relay.answering) {
        return refuse("apply_confirmation_invalid");
      }
      const searchSignal = request.params.name === "obsidian_global_search" ? ctx.mcpReq.signal : undefined;
      const callBackend = (params: typeof request.params) =>
        withBackendRetry(
          "callTool",
          async (client) => {
            // Capture exposure from the same backend generation as this call,
            // even if another request reconnects while the response is pending.
            const exposed = toolAllowlist || backendEnforcesToolAllowlist ? allowedToolNames : undefined;
            searchSignal?.throwIfAborted();
            const listed = allowedToolNames;
            const answer = await (relaying
              ? client.callTool(params, { allowInputRequired: true })
              : client.callTool(params, searchSignal && { signal: searchSignal }));
            const result = listed ? refusalForListedTools(answer, (tool) => listed.has(tool)) : answer;
            if (!exposed || isInputRequiredResult(result)) return result;
            if (request.params.name === "obsidian_runtime_status") return restrictRuntimeStatusResult(result, exposed);
            const role = vaultInstructionsToolRole(request.params.name);
            return role && role.kind !== "read-proof" ? projectVaultInstructionsResult(result, exposed) : result;
          },
          { replayNetworkFailure: { toolName: request.params.name }, signal: searchSignal },
        );
      try {
        const base = backendParams(request.params);
        let result = await callBackend(
          relay.kind === "relay" && relaying ? relay.params(base) : base,
        );
        if (isInputRequiredResult(result)) {
          if (relay.kind !== "relay" || relay.upstreamModern) return result;
          // 2025-11-25 upstream: one question, answered in this request.
          const question = relayableConfirmationQuestion(result);
          if (!question) return refuse("apply_confirmation_unavailable");
          let answer;
          try {
            answer = await ctx.mcpReq.elicitInput(question, {
              timeout: APPLY_CONFIRMATION_TIMEOUT_MS,
            });
          } catch {
            return refuse("apply_confirmation_unavailable");
          }
          if (!(await toolIsExposed(request.params.name))) return hiddenToolResult();
          result = await callBackend(
            relay.params(base, {
              inputResponses: { [APPLY_CONFIRMATION_INPUT_KEY]: answer },
              requestState: result.requestState,
            }),
          );
          if (isInputRequiredResult(result)) {
            return refuse("apply_confirmation_unavailable");
          }
        }
        return process.env.MCP_PROXY_CHATGPT_RESULT_COMPAT === "1"
          ? chatgptCompatibleResult(result)
          : result;
      } catch (error) {
        if (error instanceof BackendToolNotExposedError) return hiddenToolResult();
        // Proof that a governed write never ran. A call whose reply was lost is
        // never sent again, so this refusal cannot follow a write that ran.
        if (error instanceof BackendNotAdmittedError) throw error;
        // Do not imply that a lost response means a failed write, and never
        // copy arbitrary input or backend error text into the public result.
        const uncertain = proxyMutationFailure(request.params.name, request.params.arguments);
        if (uncertain) return uncertain;
        throw error;
      }
    });

    return proxyServer;
  };
  if (mcpProtocolMode() === "dual") {
    stdioServingHandle = serveDualStdio(createProxyServer, () =>
      console.error(`[${packageName}] proxy protocol request rejected.`),
    );
  } else {
    proxyServer = await createProxyServer();
    const transport = createStdioTransport();
    await proxyServer.connect(transport);
    followAnswers(transport);
  }
  console.error(
    `[${packageName}] stdio proxy connected with tool profile ${toolProfile}`,
  );
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
// The shared server stays: other applications use it.
void applicationGone.then(() => shutdown("the end of its application"));

start().catch((error: unknown) => {
  if (error instanceof DeniedFoldersSettingError) console.error(error.guidance);
  if (error instanceof InstallationGoneError) console.error(error.message);
  console.error(`[${packageName}] stdio proxy failed to start.`);
  process.exit(1);
});
