/**
 * @module ObsidianRestApiService
 * @description
 * This module provides the core implementation for the Obsidian REST API service.
 * It encapsulates the logic for making authenticated requests to the API endpoints.
 */

import {
  consumeVaultEventStream,
  type VaultCacheEvent,
  type VaultEventNotice,
} from "./eventStreams.js";
import axios, { AxiosError, AxiosInstance, AxiosRequestConfig } from "axios";
import http from "node:http";
import { Socket } from "node:net";
import https from "node:https"; // Import the https module for Agent configuration
import { config } from "../../config/index.js";
import { BaseErrorCode, McpError } from "../../types-global/errors.js";
import {
  ErrorHandler,
  logger,
  RequestContext,
  requestContextService,
} from "../../utils/index.js"; // Added requestContextService
import type { NoteCreateApply } from "../noteCreateContract.js";
import { VAULT_FILE_CREATE_PROFILES, type VaultFileCreateApply, type VaultFileCreateKind } from "../vaultFileCreateContract.js";
import type { NativeMoveApply, WaitingLink } from "../nativeNoteMoveContract.js";
import { NATIVE_MOVE_BLOCKING_REASONS, NATIVE_MOVE_BRIDGE_REASONS } from "../nativeNoteMoveRefusals.js";
import type { NoteDeleteApply } from "../noteDeleteContract.js";
import * as activeFileMethods from "./methods/activeFileMethods.js";
import * as atomicWriteMethods from "./methods/atomicWriteMethods.js";
import * as baseAtomicWriteMethods from "./methods/baseAtomicWriteMethods.js";
import * as basesEngineMethods from "./methods/basesEngineMethods.js";
import * as basesMethods from "./methods/basesMethods.js";
import * as commandMethods from "./methods/commandMethods.js";
import * as openMethods from "./methods/openMethods.js";
import * as patchMethods from "./methods/patchMethods.js";
import * as searchMethods from "./methods/searchMethods.js";
import * as vaultMethods from "./methods/vaultMethods.js";
import { requestLogMetadata } from "./requestLogMetadata.js";
import { obsidianConnectionReason } from "../obsidianConnectionRefusals.js";
import { encodeVaultPath } from "../../utils/obsidian/obsidianApiUtils.js";
import { assertVisibleVaultWritePath } from "../hiddenVaultPath.js";
import { deniedFolders } from "../deniedFolders.js";
import { guardObsidianRequest } from "../deniedFoldersRest.js";
import {
  ApiStatusResponse, // Import PatchOptions type
  AtomicWriteCasRequest,
  EffectFenceResolveRequest,
  EffectFenceResolveResponse,
  EffectFenceToken,
  AtomicWriteCasResponse,
  AtomicWriteReadRequest,
  AtomicWriteReadResponse,
  AtomicWriteStatusResponse,
  BaseAtomicCasRequest,
  BaseAtomicCasResponse,
  BaseAtomicReadRequest,
  BaseAtomicReadResponse,
  BaseAtomicStatusResponse,
  BaseConfigResponse,
  BaseConfigUpsertRequest,
  BaseConfigUpsertResponse,
  BaseCreateRequest,
  BaseCreateResponse,
  BaseQueryRequest,
  BaseQueryResponse,
  BaseSchemaResponse,
  BasesListResponse,
  BaseUpsertRequest,
  BaseUpsertResponse,
  ComplexSearchResult,
  NoteJson,
  NoteInspectRequest,
  NoteInspectResponse,
  NoteLinksRequest,
  NoteLinksResponse,
  NoteStat,
  ObsidianCommand,
  PatchOptions,
  PatchPayload,
  SimpleSearchResult,
} from "./types.js"; // Import types from the new file

const STRICT_SHA256 = /^[a-f0-9]{64}$/u;

function strictConflictActualSha256(payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return undefined;
  }
  const error = (payload as Record<string, unknown>).error;
  if (!error || typeof error !== "object" || Array.isArray(error)) {
    return undefined;
  }
  const errorRecord = error as Record<string, unknown>;
  if (errorRecord.code !== "hash_conflict") return undefined;
  const details = errorRecord.details;
  if (!details || typeof details !== "object" || Array.isArray(details)) {
    return undefined;
  }
  const actualSha256 = (details as Record<string, unknown>).actualSha256;
  return typeof actualSha256 === "string" && STRICT_SHA256.test(actualSha256)
    ? actualSha256
    : undefined;
}

/** Internal-only CAS conflict carrying one validated, content-free proof. */
export class ObsidianRestConflictError extends McpError {
  constructor(readonly actualSha256: string) {
    super(
      BaseErrorCode.CONFLICT,
      "Obsidian API reported a conflict (HTTP 409).",
      { actualSha256 },
    );
    this.name = "ObsidianRestConflictError";
    Object.setPrototypeOf(this, ObsidianRestConflictError.prototype);
  }
}

type TcpPeer = { address: string; port: number };
const leasePeers = new WeakMap<Socket, TcpPeer>();

// Windows can omit the peer endpoint from an established socket. Record a
// single numeric TCP dial on that exact socket, and only publish it on connect.
// Ambiguous dials and proxy streams without a witnessed peer cannot supply it.
function instructionsLeaseAgent(agent: http.Agent): http.Agent {
  const createConnection = agent.createConnection.bind(agent);
  agent.createConnection = (options, callback) => {
    const socket = createConnection(options, callback);
    if (socket instanceof Socket) {
      let attempts = 0;
      let peer: TcpPeer;
      socket.on("connectionAttempt", (address, port) => {
        attempts++;
        peer = { address, port };
      });
      socket.once("connect", () => {
        if (attempts === 1) leasePeers.set(socket, peer);
      });
    }
    return socket;
  };
  return agent;
}

function leaseAgents(maxSockets: number) {
  return {
    httpAgent: instructionsLeaseAgent(new http.Agent({ keepAlive: false, maxSockets })),
    httpsAgent: instructionsLeaseAgent(new https.Agent({
      rejectUnauthorized: config.obsidianVerifySsl, keepAlive: false, maxSockets,
    })),
  };
}

export class ObsidianRestApiService {
  private axiosInstance: AxiosInstance;
  private apiKey: string;
  private readonly instructionsLeaseAgents = leaseAgents(1);
  // The instructions lease keeps its only socket for as long as the vault stays open.
  private readonly searchLeaseAgents = leaseAgents(4);

  constructor() {
    const apiKey = config.obsidianApiKey; // Get from central config
    if (!apiKey) {
      // Config validation should prevent this, but double-check
      throw new McpError(
        BaseErrorCode.CONFIGURATION_ERROR,
        "Obsidian API Key is missing in configuration.",
        {},
      );
    }
    this.apiKey = apiKey;

    const httpsAgent = new https.Agent({
      rejectUnauthorized: config.obsidianVerifySsl,
    });

    this.axiosInstance = axios.create({
      baseURL: config.obsidianBaseUrl.replace(/\/$/, ""), // Remove trailing slash
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        Accept: "application/json", // Default accept type
      },
      timeout: 60000, // Increased timeout to 60 seconds (was 15000)
      httpsAgent,
    });

    logger.info("Obsidian REST API service initialized.", {
      ...requestContextService.createRequestContext({
        operation: "ObsidianServiceInit",
      }),
      verifySsl: config.obsidianVerifySsl,
    });
  }

  /** Every method of this service goes through the denied folders guard. */
  private _request<T = any>(
    requestConfig: AxiosRequestConfig,
    context: RequestContext,
    operationName: string,
  ): Promise<T> {
    return guardObsidianRequest<T>(requestConfig, request => this.sendRequest(request, context, operationName));
  }

  /**
   * Private helper to make requests and handle common errors.
   * @param config - Axios request configuration.
   * @param context - Request context for logging.
   * @param operationName - Name of the operation for logging context.
   * @returns The response data.
   * @throws {McpError} If the request fails.
   */
  private async sendRequest<T = any>(
    requestConfig: AxiosRequestConfig,
    context: RequestContext,
    operationName: string,
  ): Promise<T> {
    const operationContext = {
      ...context,
      operation: `ObsidianAPI_${operationName}`,
    };
    // Only the direct write tools write through `/vault/`: refuse a hidden
    // target as Local REST would resolve it ("..", percent-encoding), or any
    // traversal that escapes `/vault/`.
    const method = String(requestConfig.method ?? "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD" && typeof requestConfig.url === "string") {
      const rawUrl = requestConfig.url;
      const { pathname } = new URL(rawUrl, "http://127.0.0.1");
      if (/^\/vault(?:[/?\\#]|$)/u.test(rawUrl) && !pathname.startsWith("/vault/")) {
        throw new McpError(
          BaseErrorCode.FORBIDDEN,
          "Direct write tools refuse vault paths that traverse outside '/vault/'.",
          { reasonCode: "hidden_path_write_refused" },
        );
      }
      if (pathname.startsWith("/vault/")) {
        assertVisibleVaultWritePath(pathname.slice("/vault/".length).split("/").map(decodeURIComponent).join("/"));
      }
    }
    logger.debug("Making Obsidian API request.", {
      ...operationContext,
      ...requestLogMetadata(requestConfig),
    });

    let conflictActualSha256: string | undefined;
    let bridgeReasonCode: string | undefined;
    try {
      return await ErrorHandler.tryCatch(
        async () => {
          try {
            const response = await this.axiosInstance.request<T>(requestConfig);
            logger.debug("Obsidian API request succeeded.", {
              ...operationContext,
              ...requestLogMetadata(requestConfig, response.status),
            });
            // For HEAD requests, we need the headers, so return the whole response.
            // For other requests, returning response.data is fine.
            if (requestConfig.method === "HEAD") {
              return response as T;
            }
            return response.data;
          } catch (error) {
            const axiosError = error as AxiosError;
            let errorCode = BaseErrorCode.INTERNAL_ERROR;
            let errorMessage = "Obsidian API request failed.";
            const connectionReason = obsidianConnectionReason(axiosError);
            const connectionDetails = connectionReason ? { reasonCode: connectionReason } : {};
            const errorDetails = requestLogMetadata(
              requestConfig,
              axiosError.response?.status,
              axiosError,
            );

            if (axiosError.response) {
              // Only Bridge-defined codes may cross this boundary; never forward messages or paths.
              const bridgeReasons = new Set(["request_rejected", "invalid_frontmatter", "resource_not_found", "write_not_authorized", "backend_binding_changed", "resource_changed", "read_failed", "write_failed", "atomic_write_creation_property_missing", "date_preparation_failed", "note_create_target_exists", "note_create_disabled", "note_create_request_invalid", "note_create_failed", "file_create_target_exists", "file_create_disabled", "file_create_request_invalid", "file_create_failed", "file_create_parent_missing", "note_create_parent_missing", "effect_fence_refused", "date_preparation_fdm_pending", "date_preparation_sync_arriving", "date_preparation_unchanged", "note_has_backlinks", "trash_preference_permanent", "trash_preference_unavailable", "note_delete_disabled", "delete_backlink_limit", "note_not_found", "physical_path_unsupported", "invalid_note_path", ...NATIVE_MOVE_BRIDGE_REASONS]);
              const payload = axiosError.response.data as { error?: { reasonCode?: unknown; details?: { retryAt?: unknown }; blockingPath?: unknown } } | undefined;
              const reason = payload && typeof payload === "object" && payload.error && typeof payload.error === "object" ? payload.error.reasonCode : undefined;
              bridgeReasons.add("base_query_selection_unavailable");
              bridgeReasons.add("base_query_row_disappeared");
              bridgeReasons.add("base_view_not_found");
              bridgeReasonCode = typeof reason === "string" && bridgeReasons.has(reason) ? reason : undefined;
              // The error boundary below keeps retryAt only when it is a UTC instant.
              const retryAt = bridgeReasonCode === "date_preparation_sync_arriving" ? payload?.error?.details?.retryAt : undefined;
              // The file that stands in the way of a move is the only path a refusal may name.
              const blockingPath = bridgeReasonCode && NATIVE_MOVE_BLOCKING_REASONS.has(bridgeReasonCode) ? payload?.error?.blockingPath : undefined;
              const publicReason = bridgeReasonCode
                ? { reasonCode: bridgeReasonCode, ...(retryAt === undefined ? {} : { retryAt }), ...(typeof blockingPath === "string" ? { blockingPath } : {}) }
                : connectionDetails;
              // Handle specific HTTP status codes
              switch (axiosError.response.status) {
                case 400:
                  errorCode = BaseErrorCode.VALIDATION_ERROR;
                  errorMessage =
                    "Obsidian API rejected the request (HTTP 400).";
                  break;
                case 401:
                  errorCode = BaseErrorCode.UNAUTHORIZED;
                  errorMessage = "Obsidian API Unauthorized: Invalid API Key.";
                  break;
                case 403:
                  errorCode = BaseErrorCode.FORBIDDEN;
                  errorMessage = "Obsidian API Forbidden: Check permissions.";
                  break;
                case 404:
                  errorCode = BaseErrorCode.NOT_FOUND;
                  errorMessage =
                    "Obsidian API could not find the requested resource (HTTP 404).";
                  // Log 404s at debug level, as they might be expected (e.g., checking existence)
                  logger.debug(errorMessage, {
                    ...operationContext,
                    ...errorDetails,
                  });
                  throw new McpError(errorCode, errorMessage, { ...operationContext, ...publicReason });
                // NOTE: We throw immediately after logging debug for 404, skipping the general error log below.
                case 405:
                  errorCode = BaseErrorCode.VALIDATION_ERROR; // Method not allowed often implies incorrect usage
                  errorMessage =
                    "Obsidian API rejected this method (HTTP 405).";
                  break;
                case 409:
                  errorCode = BaseErrorCode.CONFLICT;
                  errorMessage = "Obsidian API reported a conflict (HTTP 409).";
                  conflictActualSha256 = strictConflictActualSha256(
                    axiosError.response.data,
                  );
                  break;
                case 412:
                  errorCode = BaseErrorCode.CONFLICT;
                  errorMessage =
                    "Obsidian API Precondition Failed: the note changed after it was read.";
                  break;
                case 422:
                  errorCode = BaseErrorCode.VALIDATION_ERROR;
                  errorMessage =
                    "Obsidian API could not process the request (HTTP 422).";
                  break;
                case 503:
                  errorCode = BaseErrorCode.SERVICE_UNAVAILABLE;
                  errorMessage = "Obsidian API Service Unavailable.";
                  break;
              }
              // General error logging for non-404 client/server errors handled above
              logger.error(errorMessage, {
                ...operationContext,
                ...errorDetails,
              });
              throw new McpError(errorCode, errorMessage, { ...operationContext, ...publicReason });
            } else if (axiosError.request) {
              // Preserve deadline expiry for bounded status probes.
              const boundedStatus = requestConfig.timeout !== undefined &&
                (operationName === "probeStatus" ||
                  operationName === "getAtomicWriteStatus" ||
                  operationName === "getBaseAtomicStatus");
              const timedOut = boundedStatus &&
                (axiosError.code === "ECONNABORTED" || axiosError.code === "ETIMEDOUT");
              errorCode = timedOut ? BaseErrorCode.TIMEOUT : BaseErrorCode.SERVICE_UNAVAILABLE;
              errorMessage = timedOut
                ? "Obsidian API status request exceeded its deadline."
                : "Obsidian API did not respond. Check that Obsidian and Local REST API are available.";
              logger.error(errorMessage, {
                ...operationContext,
                ...errorDetails,
              });
              throw new McpError(errorCode, errorMessage, { ...operationContext, ...connectionDetails });
            } else {
              // Other errors (e.g., setup issues)
              // Pass error object correctly if it's an Error instance
              logger.error(
                errorMessage,
                error instanceof Error ? error : undefined,
                {
                  ...operationContext,
                  ...errorDetails,
                  failureCategory: "request_setup",
                  errorClass: "request_setup",
                },
              );
              throw new McpError(errorCode, errorMessage, operationContext);
            }
          }
        },
        {
          operation: `ObsidianAPI_${operationName}_Wrapper`,
          context: context,
          input: requestLogMetadata(requestConfig),
          errorCode: BaseErrorCode.INTERNAL_ERROR, // Default if wrapper itself fails
        },
      );
    } catch (error) {
      if (
        conflictActualSha256 &&
        error instanceof McpError &&
        error.code === BaseErrorCode.CONFLICT
      ) {
        throw new ObsidianRestConflictError(conflictActualSha256);
      }
      // Preserve only the closed Bridge vocabulary for internal adapters; the
      // public error boundary applies its own allowlist before returning details.
      if (bridgeReasonCode && error instanceof McpError) {
        throw new McpError(error.code, error.message, { ...error.details, reasonCode: bridgeReasonCode });
      }
      throw error;
    }
  }

  // --- API Methods ---

  /**
   * Checks the status and authentication of the Obsidian Local REST API.
   * @param context - The request context for logging and correlation.
   * @returns {Promise<ApiStatusResponse>} - The status object from the API.
   */
  consumeVaultEvents(
    event: VaultCacheEvent,
    signal: AbortSignal,
    onReady: () => void,
    onEvent: (event: VaultEventNotice) => void,
  ): Promise<void> {
    return consumeVaultEventStream(
      this.axiosInstance,
      config.obsidianBaseUrl,
      event,
      signal,
      onReady,
      onEvent,
    );
  }

  async checkStatus(
    context: RequestContext,
    timeoutMs?: number,
  ): Promise<ApiStatusResponse> {
    // Note: This is the only endpoint that doesn't strictly require auth,
    // but sending the key helps check if it's valid.
    // This one is simple enough to keep inline or could be extracted too.
    return this._request<ApiStatusResponse>(
      {
        method: "GET",
        url: "/",
        timeout: timeoutMs,
      },
      context,
      "checkStatus",
    );
  }

  /** Diagnostic only. The bounded probe distinguishes expiry from failed connections. */
  async probeStatus(context: RequestContext, timeoutMs: number): Promise<ApiStatusResponse> {
    return this._request<ApiStatusResponse>(
      { method: "GET", url: "/", timeout: timeoutMs },
      context,
      "probeStatus",
    );
  }

  async getAtomicWriteStatus(
    context: RequestContext,
    timeoutMs?: number,
  ): Promise<AtomicWriteStatusResponse> {
    return atomicWriteMethods.getAtomicWriteStatus(
      this._request.bind(this),
      context,
      timeoutMs,
    );
  }

  async readAtomicWriteNote(
    payload: AtomicWriteReadRequest,
    context: RequestContext,
  ): Promise<AtomicWriteReadResponse> {
    return atomicWriteMethods.readAtomicWriteNote(
      this._request.bind(this),
      payload,
      context,
    );
  }

  inspectAtomicFrontmatterFormat(payload: { contractVersion: 1; yaml: string }, context: RequestContext): Promise<unknown> {
    return this._request({ method: "POST", url: "/extensions/obsidian-atomic-write-bridge/frontmatter/format", data: payload }, context, "inspectAtomicFrontmatterFormat");
  }

  /** The lines a click on this task gives in the open vault. Computes only. */
  previewAtomicTaskToggle(payload: { contractVersion: 1; path: string; line: string; done: boolean; bindingFingerprint: string }, context: RequestContext): Promise<unknown> {
    return this._request({ method: "POST", url: "/extensions/obsidian-atomic-write-bridge/tasks/toggle-preview", data: payload }, context, "previewAtomicTaskToggle");
  }

  /** Inspect or irreversibly revoke recorded write attempts at the Bridge effect point. */
  resolveAtomicWriteEffectFence(
    payload: EffectFenceResolveRequest,
    context: RequestContext,
  ): Promise<EffectFenceResolveResponse> {
    return this._request({ method: "POST", url: "/extensions/obsidian-atomic-write-bridge/effect-fence/resolve", data: payload }, context, "resolveAtomicWriteEffectFence");
  }

  /** Where Obsidian leads each link path written in a note. */
  resolveNoteLinks(payload: { contractVersion: 1; path: string; links: string[] }, context: RequestContext): Promise<unknown> {
    return this._request({ method: "POST", url: "/extensions/obsidian-atomic-write-bridge/notes/links/resolve", data: payload }, context, "resolveNoteLinks");
  }

  prepareAtomicWriteDate(
    payload: { contractVersion: 1; path: string; expectedSha256: string; bindingFingerprint: string; fence?: EffectFenceToken },
    context: RequestContext,
  ): Promise<AtomicWriteReadResponse> {
    return this._request({ method: "POST", url: "/extensions/obsidian-atomic-write-bridge/notes/prepare-date", data: payload, timeout: 65_000 }, context, "prepareAtomicWriteDate");
  }

  noteCreatePreflight(
    payload: { contractVersion: 1; path: string; restore?: true },
    context: RequestContext,
  ): Promise<unknown> {
    return this._request(
      {
        method: "POST",
        url: "/extensions/obsidian-atomic-write-bridge/note-create/preflight",
        data: payload,
      },
      context,
      "noteCreatePreflight",
    );
  }
  noteCreateApply(
    payload: NoteCreateApply,
    context: RequestContext,
  ): Promise<unknown> {
    return this._request(
      {
        method: "POST",
        url: "/extensions/obsidian-atomic-write-bridge/note-create/apply",
        data: payload,
      },
      context,
      "noteCreateApply",
    );
  }
  noteCreateInspect(
    payload: { contractVersion: 1; path: string },
    context: RequestContext,
  ): Promise<unknown> {
    return this._request(
      {
        method: "POST",
        url: "/extensions/obsidian-atomic-write-bridge/note-create/inspect",
        data: payload,
      },
      context,
      "noteCreateInspect",
    );
  }

  /** Governed Base/Canvas exclusive creation routes of the Atomic Write Bridge. */
  vaultFileCreate(
    kind: VaultFileCreateKind,
    step: "preflight" | "apply" | "inspect",
    payload: { contractVersion: 1; path: string } | VaultFileCreateApply,
    context: RequestContext,
  ): Promise<unknown> {
    return this._request(
      {
        method: "POST",
        url: `/extensions/obsidian-atomic-write-bridge/${VAULT_FILE_CREATE_PROFILES[kind].route}/${step}`,
        data: payload,
      },
      context,
      "vaultFileCreate",
    );
  }

  nativeNoteMovePreflight(
    payload: {
      contractVersion: 1;
      sourcePath: string;
      destinationPath: string;
      maxNeighbors?: number;
    },
    context: RequestContext,
  ): Promise<unknown> {
    return this._request(
      {
        method: "POST",
        url: "/extensions/obsidian-atomic-write-bridge/native-note-move/preflight",
        data: payload,
      },
      context,
      "nativeNoteMovePreflight",
    );
  }

  nativeNoteMoveWaiting(
    payload: { contractVersion: 1; destinationPath: string },
    context: RequestContext,
  ): Promise<{ links: WaitingLink[] }> {
    return this._request(
      {
        method: "POST",
        url: "/extensions/obsidian-atomic-write-bridge/native-note-move/waiting",
        data: payload,
      },
      context,
      "nativeNoteMoveWaiting",
    );
  }

  nativeNoteMoveApply(
    payload: NativeMoveApply,
    context: RequestContext,
  ): Promise<unknown> {
    return this._request(
      {
        method: "POST",
        url: "/extensions/obsidian-atomic-write-bridge/native-note-move/apply",
        data: payload,
      },
      context,
      "nativeNoteMoveApply",
    );
  }

  nativeNoteMoveStatus(
    payload: {
      contractVersion: 1;
      operationId: string;
      preconditionDigest: string;
    },
    context: RequestContext,
  ): Promise<unknown> {
    return this._request(
      {
        method: "POST",
        url: "/extensions/obsidian-atomic-write-bridge/native-note-move/status",
        data: payload,
      },
      context,
      "nativeNoteMoveStatus",
    );
  }

  noteDeletePreflight(
    payload: { contractVersion: 1; path: string; acknowledgeBacklinks: boolean },
    context: RequestContext,
  ): Promise<unknown> {
    return this._request(
      {
        method: "POST",
        url: "/extensions/obsidian-atomic-write-bridge/note-delete/preflight",
        data: payload,
      },
      context,
      "noteDeletePreflight",
    );
  }

  noteDeleteApply(
    payload: NoteDeleteApply,
    context: RequestContext,
  ): Promise<unknown> {
    return this._request(
      {
        method: "POST",
        url: "/extensions/obsidian-atomic-write-bridge/note-delete/apply",
        data: payload,
      },
      context,
      "noteDeleteApply",
    );
  }

  noteDeleteStatus(
    payload: {
      contractVersion: 1;
      operationId: string;
      preconditionDigest: string;
    },
    context: RequestContext,
  ): Promise<unknown> {
    return this._request(
      {
        method: "POST",
        url: "/extensions/obsidian-atomic-write-bridge/note-delete/status",
        data: payload,
      },
      context,
      "noteDeleteStatus",
    );
  }

  async readNoteLinks(
    payload: NoteLinksRequest,
    context: RequestContext,
  ): Promise<NoteLinksResponse> {
    return atomicWriteMethods.readNoteLinks(
      this._request.bind(this),
      payload,
      context,
    );
  }

  /** Vault-aware, read-only inspection of candidate Markdown inside Obsidian. */
  async inspectAtomicNote(
    payload: NoteInspectRequest,
    context: RequestContext,
    timeoutMs?: number,
  ): Promise<NoteInspectResponse> {
    return atomicWriteMethods.inspectAtomicNote(
      this._request.bind(this),
      payload,
      context,
      timeoutMs,
    );
  }

  async replaceAtomicWriteNote(
    payload: AtomicWriteCasRequest,
    context: RequestContext,
  ): Promise<AtomicWriteCasResponse> {
    return atomicWriteMethods.replaceAtomicWriteNote(
      this._request.bind(this),
      payload,
      context,
    );
  }

  async readAtomicWriteCanvas(
    payload: import("./types.js").CanvasAtomicReadRequest,
    context: RequestContext,
  ) {
    return atomicWriteMethods.readAtomicWriteCanvas(
      this._request.bind(this),
      payload,
      context,
    );
  }

  async replaceAtomicWriteCanvas(
    payload: import("./types.js").CanvasAtomicCasRequest,
    context: RequestContext,
  ) {
    return atomicWriteMethods.replaceAtomicWriteCanvas(
      this._request.bind(this),
      payload,
      context,
    );
  }

  async getBaseAtomicStatus(
    context: RequestContext,
    timeoutMs?: number,
  ): Promise<BaseAtomicStatusResponse> {
    return baseAtomicWriteMethods.getBaseAtomicStatus(
      this._request.bind(this),
      context,
      timeoutMs,
    );
  }

  async readAtomicBase(
    payload: BaseAtomicReadRequest,
    context: RequestContext,
  ): Promise<BaseAtomicReadResponse> {
    return baseAtomicWriteMethods.readAtomicBase(
      this._request.bind(this),
      payload,
      context,
    );
  }

  async replaceAtomicBase(
    payload: BaseAtomicCasRequest,
    context: RequestContext,
  ): Promise<BaseAtomicCasResponse> {
    return baseAtomicWriteMethods.replaceAtomicBase(
      this._request.bind(this),
      payload,
      context,
    );
  }

  // --- Vault Methods ---

  /** A read-only Desktop root proof, valid while its direct REST connection is alive. */
  attestInstructionsRoot(challenge: string, signal: AbortSignal) {
    return this.attestVaultRoot(challenge, signal, this.instructionsLeaseAgents);
  }

  /** Connections reused by the parallel note reads of one search, then closed. */
  openReadConnections(maxSockets: number): vaultMethods.ReadAgents & { close(): void } {
    const httpAgent = new http.Agent({ keepAlive: true, maxSockets });
    const httpsAgent = new https.Agent({ rejectUnauthorized: config.obsidianVerifySsl, keepAlive: true, maxSockets });
    return { httpAgent, httpsAgent, close() { httpAgent.destroy(); httpsAgent.destroy(); } };
  }

  /** The same proof of the mounted vault folder, held for one search. */
  attestSearchRoot(challenge: string, signal: AbortSignal) {
    return this.attestVaultRoot(challenge, signal, this.searchLeaseAgents);
  }

  private async attestVaultRoot(challenge: string, signal: AbortSignal, agents: ReturnType<typeof leaseAgents>) {
    const response = await this.axiosInstance.get<import("node:http").IncomingMessage>(
      "/extensions/obsidian-atomic-write-bridge/status", {
        headers: { "X-Optimike-Instructions-Challenge": challenge },
        // Never occupy a slot in the ordinary REST pool with this long-lived response.
        ...agents, validateStatus: () => true,
        signal, maxRedirects: 0, responseType: "stream", decompress: false, timeout: 0,
      },
    );
    const stream = response.data;
    const close = () => stream.destroy();
    stream.on("error", close);
    stream.once("data", close); // The proof is one header. A body invalidates it.
    const socket = stream.socket;
    const dial = leasePeers.get(socket);
    const peerAddress = socket?.remoteAddress || dial?.address;
    const peerPort = socket?.remotePort ?? dial?.port;
    if (response.status < 200 || response.status >= 300 || !socket?.localAddress ||
        !peerPort || socket.localAddress !== peerAddress ||
        (dial && (dial.address !== peerAddress || dial.port !== peerPort))) {
      close();
      throw new Error("The local REST connection did not provide a vault instructions lease.");
    }
    socket.unref();
    return {
      proof: response.headers["x-optimike-instructions-proof"],
      clientPort: socket.localPort, serverPort: peerPort,
      connected: () => !stream.destroyed && !stream.complete && !socket.destroyed,
      onClose: (callback: () => void) => { stream.once("close", callback); },
      close,
    };
  }

  /**
   * Reads one small file as raw text for the vault instructions check: no
   * JSON parsing whatever the Content-Type, at most `maxBytes` of body, and
   * cancelled by `signal`. Returns `not_found` for a 404 and `too_large`
   * when the body exceeds the bound; throws on any other failure. Logs
   * nothing about the path or the content.
   */
  async readVaultTextBounded(
    filePath: string,
    options: { maxBytes: number; signal?: AbortSignal; timeoutMs?: number },
  ): Promise<{ status: "ok"; body: unknown } | { status: "not_found" } | { status: "too_large" }> {
    deniedFolders().assertAllowed(filePath);
    try {
      const response = await this.axiosInstance.request<unknown>({
        method: "GET",
        url: `/vault${encodeVaultPath(filePath)}`,
        headers: { Accept: "text/markdown" },
        responseType: "text",
        responseEncoding: "utf8",
        transformResponse: [(data: unknown) => data],
        maxContentLength: options.maxBytes,
        maxRedirects: 0,
        signal: options.signal,
        timeout: options.timeoutMs ?? 2_500,
      });
      return { status: "ok", body: response.data };
    } catch (error) {
      const axiosError = error as AxiosError;
      if (axiosError?.response?.status === 404) return { status: "not_found" };
      if (/maxContentLength/u.test(String(axiosError?.message ?? ""))) {
        return { status: "too_large" };
      }
      throw new McpError(
        BaseErrorCode.SERVICE_UNAVAILABLE,
        "The file could not be read from the Obsidian API.",
        {},
      );
    }
  }

  /**
   * Gets the content of a specific file in the vault.
   * @param filePath - Vault-relative path to the file.
   * @param format - 'markdown' or 'json' (for NoteJson).
   * @param context - Request context.
   * @returns The file content (string) or NoteJson object.
   */
  async getFileContent(
    filePath: string,
    format: "markdown" | "json" = "markdown",
    context: RequestContext,
    options?: { preserveBom?: boolean; signal?: AbortSignal; agents?: vaultMethods.ReadAgents },
  ): Promise<string | NoteJson> {
    return vaultMethods.getFileContent(
      this._request.bind(this),
      filePath,
      format,
      context,
      options,
    );
  }

  /**
   * Updates (overwrites) the content of a file or creates it if it doesn't exist.
   * @param filePath - Vault-relative path to the file.
   * @param content - The new content for the file.
   * @param context - Request context.
   * @returns {Promise<void>} Resolves on success (204 No Content).
   */
  async updateFileContent(
    filePath: string,
    content: string,
    context: RequestContext,
  ): Promise<void> {
    return vaultMethods.updateFileContent(
      this._request.bind(this),
      filePath,
      content,
      context,
    );
  }

  /**
   * Appends content to the end of a file. Creates the file if it doesn't exist.
   * @param filePath - Vault-relative path to the file.
   * @param content - The content to append.
   * @param context - Request context.
   * @returns {Promise<void>} Resolves on success (204 No Content).
   */
  async appendFileContent(
    filePath: string,
    content: string,
    context: RequestContext,
  ): Promise<void> {
    return vaultMethods.appendFileContent(
      this._request.bind(this),
      filePath,
      content,
      context,
    );
  }

  /**
   * Deletes a specific file in the vault.
   * @param filePath - Vault-relative path to the file.
   * @param context - Request context.
   * @returns {Promise<void>} Resolves on success (204 No Content).
   */
  async deleteFile(filePath: string, context: RequestContext): Promise<void> {
    return vaultMethods.deleteFile(this._request.bind(this), filePath, context);
  }

  /**
   * Lists files within a specified directory in the vault.
   * @param dirPath - Vault-relative path to the directory. Use empty string "" or "/" for the root.
   * @param context - Request context.
   * @returns A list of file and directory names.
   */
  async listFiles(dirPath: string, context: RequestContext, signal?: AbortSignal): Promise<string[]> {
    return vaultMethods.listFiles(this._request.bind(this), dirPath, context, signal);
  }

  /**
   * Gets the metadata (stat) of a specific file using a lightweight HEAD request.
   * @param filePath - Vault-relative path to the file.
   * @param context - Request context.
   * @returns The file's metadata.
   */
  async getFileMetadata(
    filePath: string,
    context: RequestContext,
  ): Promise<NoteStat | null> {
    return vaultMethods.getFileMetadata(
      this._request.bind(this),
      filePath,
      context,
    );
  }

  // --- Search Methods ---

  /**
   * Performs a simple text search across the vault.
   * @param query - The text query string.
   * @param contextLength - Number of characters surrounding each match (default 100).
   * @param context - Request context.
   * @returns An array of search results.
   */
  async searchSimple(
    query: string,
    contextLength: number = 100,
    context: RequestContext,
    signal?: AbortSignal,
  ): Promise<SimpleSearchResult[]> {
    return searchMethods.searchSimple(
      this._request.bind(this),
      query,
      contextLength,
      context,
      signal,
    );
  }

  /**
   * Performs a complex search using Dataview DQL or JsonLogic.
   * @param query - The query string (DQL) or JSON object (JsonLogic).
   * @param contentType - The content type header indicating the query format.
   * @param context - Request context.
   * @returns An array of search results.
   */
  async searchComplex(
    query: string | object,
    contentType:
      | "application/vnd.olrapi.dataview.dql+txt"
      | "application/vnd.olrapi.jsonlogic+json",
    context: RequestContext,
  ): Promise<ComplexSearchResult[]> {
    return searchMethods.searchComplex(
      this._request.bind(this),
      query,
      contentType,
      context,
    );
  }

  // --- Bases Bridge Methods ---

  /**
   * Lists all `.base` files discovered by the Bases Bridge.
   */
  async listBases(context: RequestContext): Promise<BasesListResponse> {
    return basesMethods.listBases(this._request.bind(this), context);
  }

  /**
   * Retrieves schema information for a specific base.
   */
  async getBaseSchema(
    baseId: string,
    context: RequestContext,
  ): Promise<BaseSchemaResponse> {
    return basesMethods.getBaseSchema(
      this._request.bind(this),
      baseId,
      context,
    );
  }

  /**
   * Executes a query against the Bases Bridge.
   */
  async queryBase(
    baseId: string,
    payload: BaseQueryRequest,
    context: RequestContext,
  ): Promise<BaseQueryResponse> {
    return basesMethods.queryBase(
      this._request.bind(this),
      baseId,
      payload,
      context,
    );
  }

  /**
   * Executes a query specifically through the qualified Bases Bridge route.
   * Governed Base-row selection uses this instead of the legacy public alias.
   */
  async queryBaseQualified(
    baseId: string,
    payload: BaseQueryRequest,
    context: RequestContext,
  ): Promise<BaseQueryResponse> {
    return basesMethods.queryBaseQualified(
      this._request.bind(this),
      baseId,
      payload,
      context,
    );
  }

  /**
   * Performs a batch upsert against the Bases Bridge.
   */
  async upsertBaseRows(
    baseId: string,
    payload: BaseUpsertRequest,
    context: RequestContext,
  ): Promise<BaseUpsertResponse> {
    return basesMethods.upsertBaseRows(
      this._request.bind(this),
      baseId,
      payload,
      context,
    );
  }

  /**
   * Creates a new `.base` file or validates the payload without writing.
   */
  async createBase(
    payload: BaseCreateRequest,
    context: RequestContext,
  ): Promise<BaseCreateResponse> {
    return basesMethods.createBase(this._request.bind(this), payload, context);
  }

  /**
   * Retrieves the YAML/JSON configuration for a `.base` file.
   */
  async getBaseConfig(
    baseId: string,
    context: RequestContext,
  ): Promise<BaseConfigResponse> {
    return basesMethods.getBaseConfig(
      this._request.bind(this),
      baseId,
      context,
    );
  }

  /**
   * Updates or validates the configuration for a `.base` file.
   */
  async upsertBaseConfig(
    baseId: string,
    payload: BaseConfigUpsertRequest,
    context: RequestContext,
  ): Promise<BaseConfigUpsertResponse> {
    return basesMethods.upsertBaseConfig(
      this._request.bind(this),
      baseId,
      payload,
      context,
    );
  }

  /**
   * Evaluates a Base's formulas with Obsidian's Bases engine (Bases Bridge).
   * Unavailability is a result, never an exception.
   */
  async evaluateBaseEngine(
    payload: { path: string; yaml?: string; formulas?: string[] },
    context: RequestContext,
  ): Promise<basesEngineMethods.BaseEngineEvaluation> {
    return basesEngineMethods.evaluateBaseEngine(
      this._request.bind(this),
      payload,
      context,
    );
  }

  /** Reads the Bases function registry of the installed Obsidian. */
  async listBaseEngineFunctions(
    on: basesEngineMethods.BaseFunctionType | undefined,
    context: RequestContext,
  ): Promise<basesEngineMethods.BaseFunctionRegistry> {
    return basesEngineMethods.listBaseEngineFunctions(
      this._request.bind(this),
      on,
      context,
    );
  }

  // --- Command Methods ---

  /**
   * Executes a registered Obsidian command by its ID.
   * @param commandId - The ID of the command (e.g., "app:go-back").
   * @param context - Request context.
   * @returns {Promise<void>} Resolves on success (204 No Content).
   */
  async executeCommand(
    commandId: string,
    context: RequestContext,
  ): Promise<void> {
    return commandMethods.executeCommand(
      this._request.bind(this),
      commandId,
      context,
    );
  }

  /**
   * Lists all available Obsidian commands.
   * @param context - Request context.
   * @returns A list of available commands.
   */
  async listCommands(context: RequestContext): Promise<ObsidianCommand[]> {
    return commandMethods.listCommands(this._request.bind(this), context);
  }

  // --- Open Methods ---

  /**
   * Opens a specific file in Obsidian. Creates the file if it doesn't exist.
   * @param filePath - Vault-relative path to the file.
   * @param newLeaf - Whether to open the file in a new editor tab (leaf).
   * @param context - Request context.
   * @returns {Promise<void>} Resolves on success (200 OK, but no body expected).
   */
  async openFile(
    filePath: string,
    newLeaf: boolean = false,
    context: RequestContext,
  ): Promise<void> {
    return openMethods.openFile(
      this._request.bind(this),
      filePath,
      newLeaf,
      context,
    );
  }

  // --- Active File Methods ---

  /**
   * Gets the content of the currently active file in Obsidian.
   * @param format - 'markdown' or 'json' (for NoteJson).
   * @param context - Request context.
   * @returns The file content (string) or NoteJson object.
   */
  async getActiveFile(
    format: "markdown" | "json" = "markdown",
    context: RequestContext,
  ): Promise<string | NoteJson> {
    return activeFileMethods.getActiveFile(
      this._request.bind(this),
      format,
      context,
    );
  }

  /**
   * Updates (overwrites) the content of the currently active file.
   * @param content - The new content.
   * @param context - Request context.
   * @returns {Promise<void>} Resolves on success (204 No Content).
   */
  async updateActiveFile(
    content: string,
    context: RequestContext,
  ): Promise<void> {
    return activeFileMethods.updateActiveFile(
      this._request.bind(this),
      content,
      context,
    );
  }

  /**
   * Appends content to the end of the currently active file.
   * @param content - The content to append.
   * @param context - Request context.
   * @returns {Promise<void>} Resolves on success (204 No Content).
   */
  async appendActiveFile(
    content: string,
    context: RequestContext,
  ): Promise<void> {
    return activeFileMethods.appendActiveFile(
      this._request.bind(this),
      content,
      context,
    );
  }

  /**
   * Deletes the currently active file.
   * @param context - Request context.
   * @returns {Promise<void>} Resolves on success (204 No Content).
   */
  async deleteActiveFile(context: RequestContext): Promise<void> {
    return activeFileMethods.deleteActiveFile(
      this._request.bind(this),
      context,
    );
  }

  // --- Patch Methods ---

  /**
   * Patches a specific file in the vault using granular controls.
   * @param filePath - Vault-relative path to the file.
   * @param payload - The value to apply. Omit it for delete operations.
   * @param options - Patch operation details (operation, targetType, target, etc.).
   * @param context - Request context.
   * @returns {Promise<void>} Resolves on success (200 OK).
   */
  async patchFile(
    filePath: string,
    payload: PatchPayload,
    options: PatchOptions,
    context: RequestContext,
  ): Promise<void> {
    return patchMethods.patchFile(
      this._request.bind(this),
      filePath,
      payload,
      options,
      context,
    );
  }

  /**
   * Patches the currently active file in Obsidian using granular controls.
   * @param payload - The value to apply. Omit it for delete operations.
   * @param options - Patch operation details.
   * @param context - Request context.
   * @returns {Promise<void>} Resolves on success (200 OK).
   */
  async patchActiveFile(
    payload: PatchPayload,
    options: PatchOptions,
    context: RequestContext,
  ): Promise<void> {
    return patchMethods.patchActiveFile(
      this._request.bind(this),
      payload,
      options,
      context,
    );
  }
}
