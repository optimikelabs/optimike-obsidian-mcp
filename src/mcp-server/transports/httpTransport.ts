import {
  createMcpHandler,
  isLegacyRequest,
  SUPPORTED_PROTOCOL_VERSIONS,
  UnsupportedProtocolVersionError,
  type McpRequestContext,
} from "@modelcontextprotocol/server";
import { mcpProtocolMode } from "../protocolMode.js";
/**
 * @fileoverview Configures and starts the Streamable HTTP MCP transport using Hono.
 *
 * The HTTP boundary applies two independent protections:
 *
 * 1. a bounded pre-authentication source-address limiter;
 * 2. a bounded functional limiter keyed by verified authentication claims.
 *
 * Proxy headers are ignored unless the immediate peer belongs to the explicit
 * `MCP_TRUSTED_PROXIES` allowlist. MCP sessions are bound to both the verified
 * identity and the public tool profile that initialized them. Raw bearer tokens
 * are never used as keys or log fields.
 *
 * @module src/mcp-server/transports/httpTransport
 */

import { HttpBindings, serve, ServerType } from "@hono/node-server";
import {
  McpServer,
  WebStandardStreamableHTTPServerTransport,
  isInitializeRequest,
} from "@modelcontextprotocol/server";
import { Context, Hono, Next } from "hono";
import { cors } from "hono/cors";
import http from "http";
import { randomUUID } from "node:crypto";
import { config } from "../../config/index.js";
import { ExternalRootError } from "../../services/externalRootsService.js";
import {
  externalHandoffResponse,
  externalHandoffEndpoint,
  externalHandoffTicketHeader,
  externalTransferBroker,
} from "../../services/externalTransferBroker.js";
import type { ObsidianRestApiService } from "../../services/obsidianRestAPI/index.js";
import type { VaultCacheService } from "../../services/obsidianRestAPI/vaultCache/index.js";
import { BaseErrorCode, McpError } from "../../types-global/errors.js";
import {
  logger,
  RequestContext,
  requestContextService,
} from "../../utils/index.js";
import {
  installChatgptResultCompatTransport,
  transformModernChatgptResultResponse,
} from "./chatgptResultCompat.js";
import { installShadowTransport, modernShadowObserver } from "./shadowTransport.js";
import { withToolProfileContext } from "../toolProfileContext.js";
import { TOOL_PROFILE_IDS, type ToolProfileId } from "../toolProfiles.js";
import {
  rewriteProfiledMcpRequest,
  toolProfileFromInternalRequest,
} from "./httpToolProfileRouting.js";
import {
  buildOAuthWwwAuthenticateHeader,
  buildProtectedResourceMetadata,
  jwtAuthMiddleware,
  oauthMiddleware,
  protectedResourceMetadataRoutePaths,
  type AuthInfo,
} from "./auth/index.js";
import {
  createHttpBackpressureMiddleware,
  createHttpRequestBodyGuardMiddleware,
} from "./httpBackpressure.js";
import {
  createHttpObservability,
  HTTP_OBSERVABILITY_STALE_AFTER_MS,
  type LiveApiObservation,
} from "./httpObservability.js";
import {
  httpErrorHandler,
  InvalidHttpSessionError,
} from "./httpErrorHandler.js";
import {
  earlyJsonRpcErrorResponse,
  jsonRpcErrorResponse,
  jsonRpcIdFromBody,
} from "./httpJsonRpcError.js";
import {
  authenticatedIdentityLimiter,
  deriveVerifiedHttpIdentity,
  httpProtectionConfig,
  isLoopbackAddress,
  preAuthSourceLimiter,
  pseudonymizeClientAddress,
  type RateLimitDecision,
  resolveClientAddress,
} from "./httpProtection.js";
import { deniedFolders } from "../../services/deniedFolders.js";
import { DENIED_FOLDERS_STATEMENT_PATH } from "../../services/deniedFoldersPeer.js";
import { runningToolCalls } from "../../utils/internal/activeTool.js";
import { StartupFailure } from "../../utils/internal/startupFailure.js";
import {
  activeHttpUserAgent,
  getHttpRequestState,
  withActiveHttpRequestState,
  type HttpQuotaState,
  type VerifiedHttpIdentity,
} from "./httpRequestState.js";

const HTTP_PORT = config.mcpHttpPort;
const HTTP_HOST = config.mcpHttpHost;
const MCP_ENDPOINT_PATH = "/mcp";
const MAX_PORT_RETRIES = parsePortRetries();
const MAX_PORT = 65_535;
const httpRequestBodyGuardMiddleware = createHttpRequestBodyGuardMiddleware();
const httpBackpressureMiddleware = createHttpBackpressureMiddleware();
const LIVE_API_PROBE_MAX_INTERVAL_MS = 30_000;
const LIVE_API_PROBE_MIN_INTERVAL_MS = 250;

type HttpSession = {
  transport: WebStandardStreamableHTTPServerTransport;
  identityKey: string;
  identityPseudonym: string;
  toolProfile: ToolProfileId;
  createdAt: number;
  lastSeenAt: number;
  activeRequests: number;
  absoluteExpiryTimer?: ReturnType<typeof setTimeout>;
};

type SessionCapacityReservation = {
  release: () => void;
};

export function liveApiProbeIntervalMs(
  staleAfterMs = HTTP_OBSERVABILITY_STALE_AFTER_MS,
): number {
  return Math.max(
    LIVE_API_PROBE_MIN_INTERVAL_MS,
    Math.min(LIVE_API_PROBE_MAX_INTERVAL_MS, Math.floor(staleAfterMs / 2)),
  );
}

/** @internal Exported for the log-observability contract test. */
export function createLiveApiProbe(
  obsidianService: Pick<ObsidianRestApiService, "checkStatus"> | undefined,
  intervalMs = liveApiProbeIntervalMs(),
) {
  let observation: LiveApiObservation = {
    available: obsidianService ? null : false,
  };
  let probing = false;
  // The probe outlives every request, so it must not borrow the transport's
  // startup context: that replayed one request ID and timestamp for every
  // failed probe (thousands of identical log lines). Each availability episode
  // gets its own correlation ID; the logger collapses repeats within it.
  const newEpisodeContext = () =>
    requestContextService.createRequestContext({
      operation: "httpObservabilityLiveApiProbe",
      component: "HttpLiveApiProbe",
    });
  let episodeContext = newEpisodeContext();

  const probe = async () => {
    if (!obsidianService || probing) return;
    probing = true;
    const previouslyAvailable = observation.available;
    let available = false;
    try {
      const status = await obsidianService.checkStatus(episodeContext);
      available =
        status?.service === "Obsidian Local REST API" &&
        status.authenticated === true;
    } catch {
      available = false;
    } finally {
      observation = { available, observedAt: Date.now() };
      probing = false;
    }
    if (available && previouslyAvailable === false) {
      logger.notice("Live Obsidian API probe recovered.", {
        ...episodeContext,
        event: "live_api_probe_recovered",
      });
    } else if (!available && previouslyAvailable !== false) {
      logger.warning("Live Obsidian API probe became unavailable.", {
        ...episodeContext,
        event: "live_api_probe_unavailable",
      });
    }
    if (previouslyAvailable !== null && available !== previouslyAvailable) {
      episodeContext = newEpisodeContext();
    }
  };

  const timer = obsidianService
    ? setInterval(() => void probe(), intervalMs)
    : undefined;
  timer?.unref?.();
  if (obsidianService) void probe();

  return {
    getObservation: () => observation,
    stop: () => {
      if (timer) clearInterval(timer);
    },
  };
}

// The session store is intentionally process-local. Registered sessions plus
// initialization reservations are both bounded by MCP_HTTP_MAX_SESSIONS.
const transports = new Map<string, HttpSession>();
let pendingSessionInitializations = 0;

function parsePortRetries(): number {
  const raw = process.env.MCP_HTTP_PORT_RETRIES ?? "0";
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0 || value > 15) {
    throw new Error(
      "MCP_HTTP_PORT_RETRIES must be an integer between 0 and 15.",
    );
  }
  return value;
}

function originAllowed(origin: string): boolean {
  return (config.mcpAllowedOrigins ?? []).includes(origin);
}

function requestToolProfile(c: Context): ToolProfileId {
  return toolProfileFromInternalRequest(c.req.raw);
}

async function authMiddleware(
  c: Context<{ Bindings: HttpBindings }>,
  next: Next,
): Promise<void | Response> {
  return config.mcpAuthMode === "oauth"
    ? oauthMiddleware(c, next)
    : jwtAuthMiddleware(c, next);
}

function quotaState(
  scope: HttpQuotaState["scope"],
  decision: RateLimitDecision,
): HttpQuotaState {
  return {
    scope,
    limit: decision.limit,
    remaining: decision.remaining,
    resetAt: decision.resetAt,
    outcome: decision.outcome,
  };
}

async function rateLimitResponse(
  c: Context,
  scope: HttpQuotaState["scope"],
  decision: RateLimitDecision,
): Promise<Response> {
  const requestState = getHttpRequestState(c.req.raw);
  const preAuthRejection = scope !== "client-identity";
  if (preAuthRejection && c.req.method === "POST") {
    void c.req.raw.body
      ?.cancel("pre-authentication source rate limit")
      .catch(() => undefined);
  }
  c.header("Retry-After", String(decision.retryAfterSeconds));
  c.header("RateLimit-Limit", String(decision.limit));
  c.header("RateLimit-Remaining", String(decision.remaining));
  c.header("RateLimit-Reset", String(Math.ceil(decision.resetAt / 1000)));
  c.header("X-Optimike-Rate-Limit-Scope", scope);
  c.header("X-Request-Id", requestState.requestId);

  logger.warning(
    "HTTP request rejected by bounded rate limiting.",
    requestContextService.createRequestContext({
      requestId: requestState.requestId,
      operation: "httpRateLimitRejected",
      scope,
      outcome: decision.outcome,
      retryAfterSeconds: decision.retryAfterSeconds,
      clientIdentity: requestState.identity?.pseudonym,
      sourceAddress: requestState.clientAddress
        ? pseudonymizeClientAddress(requestState.clientAddress)
        : undefined,
    }),
  );

  return jsonRpcErrorResponse(
    c,
    new McpError(BaseErrorCode.RATE_LIMITED, "Rate limit rejected."),
    {
      operation: "httpRateLimitRejected",
      status: 429,
      details: { retryable: true },
    },
  );
}

async function preAuthRateLimitMiddleware(
  c: Context<{ Bindings: HttpBindings }>,
  next: Next,
): Promise<void | Response> {
  const requestState = getHttpRequestState(c.req.raw);
  const address = resolveClientAddress({
    remoteAddress: c.env.incoming.socket.remoteAddress,
    forwarded: c.req.header("forwarded"),
    xForwardedFor: c.req.header("x-forwarded-for"),
  });
  requestState.clientAddress = address.address;
  requestState.clientAddressSource = address.source;
  requestState.trustedProxyHeaders = address.trustedProxyHeaders;

  const loopback = isLoopbackAddress(address.address);
  const scope: HttpQuotaState["scope"] = loopback
    ? "loopback-source-ip"
    : "source-ip";
  const maxRequests =
    loopback && httpProtectionConfig.loopbackPolicy === "elevated"
      ? httpProtectionConfig.loopbackPreAuthMaxRequests
      : httpProtectionConfig.preAuthMaxRequests;
  const decision = preAuthSourceLimiter.check(
    pseudonymizeClientAddress(address.address),
    maxRequests,
  );
  requestState.quotas.push(quotaState(scope, decision));
  if (!decision.allowed) {
    return rateLimitResponse(c, scope, decision);
  }
  await next();
}

function attachVerifiedIdentity(
  c: Context<{ Bindings: HttpBindings }>,
): VerifiedHttpIdentity {
  const authInfo = c.env.incoming.auth as AuthInfo | undefined;
  if (!authInfo) {
    if (config.mcpAuthMode === "oauth") {
      getHttpRequestState(c.req.raw).wwwAuthenticate =
        buildOAuthWwwAuthenticateHeader({
          resourceUrl: config.oauthResourceUrl,
        });
    }
    throw new McpError(
      BaseErrorCode.UNAUTHORIZED,
      "A verified client identity is required for Streamable HTTP.",
    );
  }

  const requestState = getHttpRequestState(c.req.raw);
  const identity =
    requestState.identity ?? deriveVerifiedHttpIdentity(authInfo);
  requestState.authInfo = authInfo;
  requestState.identity = identity;
  return identity;
}

async function verifiedIdentityMiddleware(
  c: Context<{ Bindings: HttpBindings }>,
  next: Next,
): Promise<void> {
  attachVerifiedIdentity(c);
  await next();
}

async function authenticatedIdentityRateLimitMiddleware(
  c: Context<{ Bindings: HttpBindings }>,
  next: Next,
): Promise<void | Response> {
  const requestState = getHttpRequestState(c.req.raw);
  const identity = attachVerifiedIdentity(c);
  const decision = authenticatedIdentityLimiter.check(identity.key);
  requestState.quotas.push(quotaState("client-identity", decision));
  if (!decision.allowed) {
    return rateLimitResponse(c, "client-identity", decision);
  }
  await next();
}

async function requiredScopesMiddleware(
  c: Context<{ Bindings: HttpBindings }>,
  next: Next,
): Promise<void> {
  const requiredScopes = httpProtectionConfig.requiredScopes;
  if (requiredScopes.length === 0) {
    await next();
    return;
  }
  const authInfo = c.env.incoming.auth as AuthInfo | undefined;
  const isRealIdentity = Boolean(
    authInfo &&
      authInfo.token !== "dev-mode-placeholder-token" &&
      authInfo.clientId !== "dev-client-id" &&
      !authInfo.scopes.includes("dev-scope"),
  );
  const granted = new Set(authInfo?.scopes ?? []);
  const missing = requiredScopes.filter((scope) => !granted.has(scope));
  if (!isRealIdentity || missing.length > 0) {
    const state = getHttpRequestState(c.req.raw);
    if (config.mcpAuthMode === "oauth") {
      state.wwwAuthenticate = buildOAuthWwwAuthenticateHeader({
        resourceUrl: config.oauthResourceUrl,
        error: "insufficient_scope",
      });
    }
    logger.warning(
      "HTTP request rejected: token lacks required scopes.",
      requestContextService.createRequestContext({
        requestId: state.requestId,
        operation: "httpRequiredScopesRejected",
        clientIdentity: state.identity?.pseudonym,
        missingScopeCount: missing.length,
      }),
    );
    throw new McpError(BaseErrorCode.FORBIDDEN, "Insufficient permissions.");
  }
  await next();
}

function requireIdentity(c: Context): VerifiedHttpIdentity {
  const identity = getHttpRequestState(c.req.raw).identity;
  if (!identity) {
    throw new McpError(
      BaseErrorCode.UNAUTHORIZED,
      "Verified client identity is unavailable.",
    );
  }
  return identity;
}

function sessionExpired(session: HttpSession, now: number): boolean {
  const maxLifetimeExpired =
    now - session.createdAt >= httpProtectionConfig.sessionMaxLifetimeMs;
  if (maxLifetimeExpired) return true;
  return (
    session.activeRequests === 0 &&
    now - session.lastSeenAt >= httpProtectionConfig.sessionIdleTimeoutMs
  );
}

function closeExpiredSession(sessionId: string, session: HttpSession): boolean {
  if (transports.get(sessionId) !== session) return false;
  transports.delete(sessionId);
  if (session.absoluteExpiryTimer) {
    clearTimeout(session.absoluteExpiryTimer);
    session.absoluteExpiryTimer = undefined;
  }
  void session.transport.close().catch((error) => {
    logger.warning(
      "Expired HTTP session failed to close cleanly.",
      requestContextService.createRequestContext({
        operation: "expireHttpSession",
        clientIdentity: session.identityPseudonym,
        errorName: error instanceof Error ? error.name : "unknown",
      }),
    );
  });
  return true;
}

function expireStaleSessions(now = Date.now()): number {
  let expired = 0;
  for (const [sessionId, session] of transports) {
    if (!sessionExpired(session, now)) continue;
    if (closeExpiredSession(sessionId, session)) expired += 1;
  }
  if (expired > 0) {
    logger.info(
      "Expired abandoned HTTP sessions.",
      requestContextService.createRequestContext({
        operation: "expireHttpSessions",
        expiredSessionCount: expired,
        sessionCount: transports.size,
      }),
    );
  }
  return expired;
}

function reserveSessionCapacity(): SessionCapacityReservation | undefined {
  expireStaleSessions();
  if (
    transports.size + pendingSessionInitializations >=
    httpProtectionConfig.maxSessions
  ) {
    return undefined;
  }
  pendingSessionInitializations += 1;
  let active = true;
  return {
    release: () => {
      if (!active) return;
      active = false;
      pendingSessionInitializations = Math.max(
        0,
        pendingSessionInitializations - 1,
      );
    },
  };
}

function sessionForRequest(
  c: Context,
  sessionId: string | undefined,
): HttpSession | undefined {
  if (!sessionId) return undefined;
  const now = Date.now();
  expireStaleSessions(now);
  const session = transports.get(sessionId);
  if (!session) return undefined;
  const identity = requireIdentity(c);
  const requestedProfile = requestToolProfile(c);
  if (session.identityKey !== identity.key) {
    logger.warning(
      "HTTP session identity mismatch rejected.",
      requestContextService.createRequestContext({
        requestId: getHttpRequestState(c.req.raw).requestId,
        operation: "httpSessionIdentityMismatch",
        clientIdentity: identity.pseudonym,
      }),
    );
    throw new InvalidHttpSessionError();
  }
  if (session.toolProfile !== requestedProfile) {
    logger.warning(
      "HTTP session tool-profile mismatch rejected.",
      requestContextService.createRequestContext({
        requestId: getHttpRequestState(c.req.raw).requestId,
        operation: "httpSessionToolProfileMismatch",
        clientIdentity: identity.pseudonym,
        sessionToolProfile: session.toolProfile,
        requestedToolProfile: requestedProfile,
      }),
    );
    throw new InvalidHttpSessionError();
  }
  session.lastSeenAt = now;
  return session;
}

function finishSessionActivity(session: HttpSession): void {
  session.activeRequests = Math.max(0, session.activeRequests - 1);
  session.lastSeenAt = Date.now();
}

function wrapSessionResponse(
  session: HttpSession,
  response: Response,
): Response {
  if (!response.body) {
    finishSessionActivity(session);
    return response;
  }

  const reader = response.body.getReader();
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    finishSessionActivity(session);
  };
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const chunk = await reader.read();
        if (chunk.done) {
          finish();
          controller.close();
          return;
        }
        controller.enqueue(chunk.value);
      } catch (error) {
        finish();
        controller.error(error);
      }
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason);
      } finally {
        finish();
      }
    },
  });
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

async function handleWithSessionActivity(
  session: HttpSession,
  operation: () => Promise<Response>,
  alreadyActive = false,
): Promise<Response> {
  if (!alreadyActive) {
    session.activeRequests += 1;
    session.lastSeenAt = Date.now();
  }
  try {
    return wrapSessionResponse(session, await operation());
  } catch (error) {
    finishSessionActivity(session);
    throw error;
  }
}

function cancelledRequestId(body: unknown): string | number | undefined {
  const message = body as
    | { method?: unknown; params?: { requestId?: unknown } }
    | null;
  const id =
    message?.method === "notifications/cancelled"
      ? message.params?.requestId
      : undefined;
  return typeof id === "string" || typeof id === "number" ? id : undefined;
}

function sessionCapacityResponse(c: Context, body: unknown): Response {
  c.header("Retry-After", "1");
  return jsonRpcErrorResponse(
    c,
    new McpError(
      BaseErrorCode.SERVICE_UNAVAILABLE,
      "HTTP session capacity is temporarily exhausted.",
    ),
    {
      operation: "httpSessionCapacityRejected",
      id: jsonRpcIdFromBody(body),
      status: 503,
      details: { retryable: true },
    },
  );
}

let stopping = false;
/** Requests that get an answer. The GET stream of a session stays open as long as its client. */
let openRequests = 0;

function countOpenRequests(server: ServerType): void {
  server.on("request", (request: http.IncomingMessage, response: http.ServerResponse) => {
    if (request.method === "GET" && request.url?.startsWith(MCP_ENDPOINT_PATH)) return;
    openRequests += 1;
    response.once("close", () => {
      openRequests -= 1;
    });
  });
}

/** A request without a running tool call, such as a modern subscription, holds the stop for this long at most. */
const STOP_IDLE_REQUEST_MS = 1_000;

/**
 * Stops the HTTP server while clients are connected. `server.close()` alone
 * waits for every connection, and a relay or an application keeps its event
 * stream open for hours. New connections and requests are refused at once,
 * running calls get `graceMs` to answer, then every session and connection is
 * closed.
 */
export async function stopHttpTransport(
  server: ServerType,
  graceMs: number,
): Promise<{ interruptedToolCalls: number }> {
  stopping = true;
  const closed = new Promise<void>((resolve, reject) => {
    server.close((error?: Error) => (error ? reject(error) : resolve()));
  });
  const deadline = Date.now() + graceMs;
  let idleSince: number | undefined;
  while (Date.now() < deadline) {
    if (runningToolCalls() > 0) idleSince = undefined;
    else {
      idleSince ??= Date.now();
      if (openRequests === 0 || Date.now() - idleSince >= STOP_IDLE_REQUEST_MS) break;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const interruptedToolCalls = runningToolCalls();
  for (const [sessionId, session] of transports) closeExpiredSession(sessionId, session);
  if ("closeAllConnections" in server) server.closeAllConnections();
  await closed;
  return { interruptedToolCalls };
}

async function isPortInUse(
  port: number,
  host: string,
  parentContext: RequestContext,
): Promise<boolean> {
  requestContextService.createRequestContext({
    ...parentContext,
    operation: "isPortInUse",
    port,
    host,
  });
  return new Promise((resolve) => {
    const tempServer = http.createServer();
    tempServer
      .once("error", (err: NodeJS.ErrnoException) => {
        resolve(err.code === "EADDRINUSE");
      })
      .once("listening", () => {
        tempServer.close(() => resolve(false));
      })
      .listen(port, host);
  });
}

async function startHttpServerWithRetry(
  app: Hono<{ Bindings: HttpBindings }>,
  initialPort: number,
  host: string,
  maxRetries: number,
  parentContext: RequestContext,
): Promise<ServerType> {
  const startContext = requestContextService.createRequestContext({
    ...parentContext,
    operation: "startHttpServerWithRetry",
  });

  if (initialPort > MAX_PORT) {
    throw new StartupFailure(`MCP_HTTP_PORT must be between 1 and ${MAX_PORT}.`);
  }
  const lastPort = Math.min(initialPort + maxRetries, MAX_PORT);
  for (let currentPort = initialPort; currentPort <= lastPort; currentPort++) {
    const attemptContext = {
      ...startContext,
      port: currentPort,
      attempt: currentPort - initialPort + 1,
    };

    if (await isPortInUse(currentPort, host, attemptContext)) {
      logger.warning(`Port ${currentPort} is in use.`, attemptContext);
      continue;
    }

    try {
      const fetch: typeof app.fetch = async (request, env, executionCtx) => {
        // Never admitted, so never run: the client may send it again.
        if (stopping) {
          return earlyJsonRpcErrorResponse(
            request,
            new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, "The server is stopping."),
            { operation: "httpServerStopping", status: 503, details: { retryable: true, admission: "timeout" } },
          );
        }
        const routed = rewriteProfiledMcpRequest(request);
        const response = await (routed instanceof Response
          ? earlyJsonRpcErrorResponse(
              request,
              new McpError(
                BaseErrorCode.NOT_FOUND,
                "The requested tool profile was not found.",
              ),
              { operation: "rewriteProfiledMcpRequest", status: 404 },
            )
          : app.fetch(routed, env, executionCtx));
        const pathname = new URL(request.url).pathname;
        if (
          response.body &&
          (pathname === MCP_ENDPOINT_PATH ||
            pathname.startsWith(`${MCP_ENDPOINT_PATH}/`))
        ) {
          // Hono's Node adapter can buffer a short MCP response, then send its
          // unframed body with a chunked header. Keep MCP on the streaming path.
          const headers = new Headers(response.headers);
          headers.delete("content-length");
          headers.set("transfer-encoding", "chunked");
          return new Response(response.body, {
            status: response.status,
            statusText: response.statusText,
            headers,
          });
        }
        return response;
      };
      const serverInstance = serve(
        { fetch, port: currentPort, hostname: host },
        (_info: { address: string; port: number }) => {
          // Keep listener startup useful without exposing a bind URL or
          // server address to console/log transports.
          logger.info("HTTP transport listening.", {
            ...attemptContext,
            toolProfiles: [...TOOL_PROFILE_IDS],
          });
          if (process.stdout.isTTY) {
            console.log("\n🚀 MCP Server running.\n");
          }
        },
      );
      return serverInstance;
    } catch (err: any) {
      if (err.code !== "EADDRINUSE") throw err;
    }
  }
  throw new StartupFailure(
    `HTTP port ${initialPort}${
      lastPort > initialPort ? ` through ${lastPort}` : ""
    } is already in use. Stop the other process or change MCP_HTTP_PORT.`,
  );
}

export async function startHttpTransport(
  createServerInstanceFn: (context?: McpRequestContext) => Promise<McpServer>,
  parentContext: RequestContext,
  _obsidianService?: ObsidianRestApiService,
  _vaultCacheService?: VaultCacheService,
): Promise<ServerType> {
  const protocolMode = mcpProtocolMode();
  const observeModernShadow = modernShadowObserver();
  const modern =
    protocolMode === "dual"
      ? createMcpHandler(
          (context) => {
            if (!context.requestInfo)
              throw new Error("Modern HTTP request context is absent.");
            return withToolProfileContext(
              toolProfileFromInternalRequest(context.requestInfo),
              () => createServerInstanceFn(context),
            );
          },
          {
            legacy: "reject",
            onerror: () =>
              logger.warning(
                "Modern MCP request rejected or unavailable.",
                requestContextService.createRequestContext({
                  operation: "modernMcpHttp", // Never log caller metadata or SDK error text.
                }),
              ),
          },
        )
      : undefined;
  const app = new Hono<{ Bindings: HttpBindings }>();
  const transportContext = requestContextService.createRequestContext({
    ...parentContext,
    component: "HttpTransportSetup",
  });
  if (config.mcpAuthMode === "oauth") {
    // Logged here because the logger is not ready when oauthMiddleware loads.
    // Only `operation` and `enabled` stay readable in the log.
    logger.info("OAuth account allowlist state.", {
      ...transportContext,
      operation: "oauthAccountAllowlist",
      enabled: config.oauthAllowedSubjects !== undefined,
    });
  }
  const liveApiProbe = createLiveApiProbe(_obsidianService);
  const observability = createHttpObservability({
    vaultCacheService: _vaultCacheService,
    getLiveApiObservation: liveApiProbe.getObservation,
    writeMode: config.mcpWriteMode,
    getSessionStats: () => ({
      active: transports.size,
      pendingInitializations: pendingSessionInitializations,
      activeRequests: Array.from(transports.values()).reduce(
        (total, session) => total + session.activeRequests,
        0,
      ),
      maxSessions: httpProtectionConfig.maxSessions,
    }),
  });

  app.use("*", observability.requestLoggingMiddleware);

  app.use("*", async (c: Context, next: Next) => {
    const origin = c.req.header("origin");
    if (origin && !originAllowed(origin)) {
      return jsonRpcErrorResponse(
        c,
        new McpError(BaseErrorCode.FORBIDDEN, "Origin is not allowed."),
        { operation: "httpOriginDenied", status: 403 },
      );
    }
    await next();
  });

  app.use(
    "*",
    cors({
      origin: config.mcpAllowedOrigins || [],
      allowMethods: ["GET", "POST", "DELETE", "OPTIONS"],
      allowHeaders: [
        "Content-Type",
        "MCP-Protocol-Version",
        "Mcp-Method",
        "Mcp-Name",
        "Mcp-Session-Id",
        "Last-Event-ID",
        "Authorization",
        "X-Correlation-Id",
        "X-Incident-Id",
        externalHandoffTicketHeader,
      ],
      exposeHeaders: [
        "Content-Disposition",
        "Content-Length",
        "X-Artifact-SHA256",
        "Retry-After",
        "RateLimit-Limit",
        "RateLimit-Remaining",
        "RateLimit-Reset",
        "X-Optimike-Rate-Limit-Scope",
        "X-Optimike-Backpressure",
        "X-Optimike-Operation-Class",
        "X-Optimike-Queue-Wait-Ms",
        "X-Request-Id",
        ...(config.mcpAuthMode === "oauth" ? ["WWW-Authenticate"] : []),
      ],
      credentials: true,
    }),
  );

  app.use("*", async (c: Context, next: Next) => {
    c.res.headers.set("X-Content-Type-Options", "nosniff");
    c.res.headers.set("Referrer-Policy", "no-referrer");
    c.res.headers.set("X-Request-Id", getHttpRequestState(c.req.raw).requestId);
    await next();
  });

  app.get("/healthz", observability.livenessHandler);
  app.get("/readyz", observability.readinessHandler);
  if (
    config.mcpAuthMode === "oauth" &&
    config.oauthResourceUrl &&
    config.oauthIssuerUrl
  ) {
    const protectedResourceMetadata = buildProtectedResourceMetadata({
      resourceUrl: config.oauthResourceUrl,
      issuerUrl: config.oauthIssuerUrl,
      requiredScopes: httpProtectionConfig.requiredScopes,
      allowLoopbackHttp: config.environment !== "production",
    });
    const metadataHandler = (c: Context) => {
      c.header("Cache-Control", "public, max-age=300");
      return c.json(protectedResourceMetadata, 200);
    };
    for (const metadataPath of protectedResourceMetadataRoutePaths(
      config.oauthResourceUrl,
    )) {
      app.use(metadataPath, preAuthRateLimitMiddleware);
      app.get(metadataPath, metadataHandler);
    }
  }
  app.use("/statusz", preAuthRateLimitMiddleware);
  app.use("/statusz", authMiddleware);
  app.use("/statusz", authenticatedIdentityRateLimitMiddleware);
  app.use("/statusz", requiredScopesMiddleware);
  app.get("/statusz", observability.statusHandler);

  // Read by the stdio proxy before it answers for this server. Digests only,
  // and outside the caller's quota: the question is the proxy's, not the agent's.
  app.use(DENIED_FOLDERS_STATEMENT_PATH, preAuthRateLimitMiddleware);
  app.use(DENIED_FOLDERS_STATEMENT_PATH, authMiddleware);
  app.use(DENIED_FOLDERS_STATEMENT_PATH, requiredScopesMiddleware);
  app.get(DENIED_FOLDERS_STATEMENT_PATH, (c) => c.json({ statement: deniedFolders().statement ?? null }));

  app.use(MCP_ENDPOINT_PATH, preAuthRateLimitMiddleware);
  app.use(externalHandoffEndpoint, preAuthRateLimitMiddleware);
  app.use(MCP_ENDPOINT_PATH, httpRequestBodyGuardMiddleware);
  app.use(MCP_ENDPOINT_PATH, authMiddleware);
  app.use(externalHandoffEndpoint, authMiddleware);
  app.use(MCP_ENDPOINT_PATH, authenticatedIdentityRateLimitMiddleware);
  app.use(MCP_ENDPOINT_PATH, requiredScopesMiddleware);
  app.use(externalHandoffEndpoint, verifiedIdentityMiddleware);
  app.use(externalHandoffEndpoint, requiredScopesMiddleware);
  app.use(MCP_ENDPOINT_PATH, httpBackpressureMiddleware);
  app.use(externalHandoffEndpoint, httpBackpressureMiddleware);

  app.onError(httpErrorHandler);

  app.get(externalHandoffEndpoint, async (c: Context) => {
    const ticket = c.req.header(externalHandoffTicketHeader);
    const authInfo = c.env.incoming.auth as AuthInfo | undefined;
    const state = getHttpRequestState(c.req.raw);
    if (!ticket || !authInfo) {
      return jsonRpcErrorResponse(
        c,
        new McpError(
          BaseErrorCode.NOT_FOUND,
          "Artifact transfer is invalid or unavailable.",
        ),
        { operation: "consumeExternalHandoffTicket", status: 404 },
      );
    }

    try {
      const artifact = await externalTransferBroker.consume(ticket, authInfo);
      if (c.env.incoming.destroyed) {
        await artifact.release();
        throw new ExternalRootError(
          "not_found",
          "The HTTP client disconnected before artifact delivery.",
        );
      }
      return externalHandoffResponse(
        artifact,
        externalTransferBroker.transferTimeoutMs,
      );
    } catch (error) {
      logger.warning("HTTP artifact transfer denied or unavailable.", {
        ...transportContext,
        requestId: state.requestId,
        operation: "consumeExternalHandoffTicket",
        clientIdentity: state.identity?.pseudonym,
        errorCode:
          error instanceof ExternalRootError ? error.code : "non_verifiable",
      });
      return jsonRpcErrorResponse(
        c,
        new McpError(
          BaseErrorCode.NOT_FOUND,
          "Artifact transfer is invalid or unavailable.",
        ),
        { operation: "consumeExternalHandoffTicket", status: 404 },
      );
    }
  });

  app.post(MCP_ENDPOINT_PATH, async (c: Context) => {
    const state = getHttpRequestState(c.req.raw);
    const identity = requireIdentity(c);
    const toolProfile = requestToolProfile(c);
    const postContext = requestContextService.createRequestContext({
      ...transportContext,
      requestId: state.requestId,
      operation: "handlePost",
      clientIdentity: identity.pseudonym,
      toolProfile,
    });
    let body: unknown;
    try {
      body = await c.req.raw.clone().json();
    } catch {
      return jsonRpcErrorResponse(
        c,
        new McpError(
          BaseErrorCode.PARSING_ERROR,
          "The JSON-RPC request body is not valid JSON.",
        ),
        {
          operation: "httpJsonRpcParse",
          status: 400,
          protocolCode: -32700,
        },
      );
    }
    state.rpcId = jsonRpcIdFromBody(body);
    // The SDK owns era detection and all modern envelope/version validation.
    // Malformed modern claims never fall through to legacy session handling.
    if (modern && !(await isLegacyRequest(c.req.raw, body))) {
      // SDK 2.0.0 checks the other mirrored headers but does not reject an
      // absent version header on a body claiming the modern era. Close this
      // HTTP admission gap (2026-07-28, Request Metadata / Server Validation)
      // before dispatch. All envelope/discovery/negotiation remains SDK-owned;
      // old clients without this header still take the unchanged legacy leg.
      if (!c.req.raw.headers.has("mcp-protocol-version")) {
        return jsonRpcErrorResponse(
          c,
          new McpError(
            BaseErrorCode.VALIDATION_ERROR,
            "A required MCP request header is missing.",
          ),
          {
            operation: "modernMcpHeaderRequired",
            status: 400,
            protocolCode: -32020,
          },
        );
      }
      return withActiveHttpRequestState(c.req.raw, async () => {
        const dispatch = () => modern.fetch(c.req.raw, { authInfo: state.authInfo, parsedBody: body });
        const response = await (observeModernShadow
          ? observeModernShadow(body, c.req.raw.signal, dispatch)
          : dispatch());
        return transformModernChatgptResultResponse(response, {
          mode: config.mcpHttpChatgptResultCompat,
          requestBody: body,
          userAgent: c.req.header("user-agent"),
        });
      });
    }
    const sessionId = c.req.header("mcp-session-id");
    const session = sessionForRequest(c, sessionId);
    let transport = session?.transport;
    let initializationReservation: SessionCapacityReservation | undefined;
    let initializingTransport:
      | WebStandardStreamableHTTPServerTransport
      | undefined;
    let initializedSession: HttpSession | undefined;

    if (isInitializeRequest(body)) {
      if (transport) {
        logger.warning("Re-initializing existing session.", {
          ...postContext,
          sessionPresent: true,
        });
        await transport.close();
        transport = undefined;
      }

      initializationReservation = reserveSessionCapacity();
      if (!initializationReservation) {
        return sessionCapacityResponse(c, body);
      }

      const newTransport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (newId) => {
          const now = Date.now();
          initializationReservation?.release();
          const registeredSession: HttpSession = {
            transport: newTransport,
            identityKey: identity.key,
            identityPseudonym: identity.pseudonym,
            toolProfile,
            createdAt: now,
            lastSeenAt: now,
            activeRequests: 1,
          };
          initializedSession = registeredSession;
          transports.set(newId, registeredSession);
          registeredSession.absoluteExpiryTimer = setTimeout(() => {
            if (closeExpiredSession(newId, registeredSession)) {
              logger.info(
                "HTTP session reached its absolute lifetime.",
                requestContextService.createRequestContext({
                  operation: "expireHttpSessionMaxLifetime",
                  clientIdentity: identity.pseudonym,
                  toolProfile,
                  sessionCount: transports.size,
                }),
              );
            }
          }, httpProtectionConfig.sessionMaxLifetimeMs);
          registeredSession.absoluteExpiryTimer.unref?.();
          logger.info("HTTP session created.", {
            ...postContext,
            sessionCount: transports.size,
            pendingSessionInitializations,
          });
        },
      });
      initializingTransport = newTransport;

      newTransport.onclose = () => {
        initializationReservation?.release();
        const closedSessionId = newTransport.sessionId;
        const current = closedSessionId
          ? transports.get(closedSessionId)
          : undefined;
        if (initializedSession?.absoluteExpiryTimer) {
          clearTimeout(initializedSession.absoluteExpiryTimer);
          initializedSession.absoluteExpiryTimer = undefined;
        }
        if (closedSessionId && current?.transport === newTransport) {
          transports.delete(closedSessionId);
          logger.info("HTTP session closed.", {
            ...postContext,
            sessionCount: transports.size,
          });
        }
      };

      try {
        // The request state carries the client's vault-instructions choice,
        // which shapes the server instructions returned by this initialize.
        const server = await withActiveHttpRequestState(c.req.raw, () =>
          withToolProfileContext(toolProfile, () => createServerInstanceFn()),
        );
        const clientInfo =
          body && typeof body === "object" && "params" in body
            ? (body as { params?: { clientInfo?: { name?: unknown } } }).params?.clientInfo
            : undefined;
        installChatgptResultCompatTransport(newTransport, {
          mode: config.mcpHttpChatgptResultCompat,
          initialClientName:
            typeof clientInfo?.name === "string" ? clientInfo.name : undefined,
          initialUserAgent: c.req.header("user-agent"),
          getRequestUserAgent: activeHttpUserAgent,
        });
        installShadowTransport(newTransport);
        await server.connect(newTransport);
        transport = newTransport;
      } catch (error) {
        initializationReservation.release();
        await newTransport.close().catch(() => undefined);
        throw error;
      }
    } else if (!transport || !session) {
      throw new InvalidHttpSessionError();
    }

    try {
      if (initializedSession) {
        return await handleWithSessionActivity(
          initializedSession,
          () =>
            withActiveHttpRequestState(c.req.raw, () =>
              transport!.handleRequest(c.req.raw, {
                authInfo: c.env.incoming.auth,
                parsedBody: body,
              }),
            ),
          true,
        );
      }
      if (isInitializeRequest(body)) {
        const response = await withActiveHttpRequestState(c.req.raw, () =>
          transport.handleRequest(c.req.raw, {
            authInfo: c.env.incoming.auth,
            parsedBody: body,
          }),
        );
        if (!initializedSession) {
          await initializingTransport?.close().catch(() => undefined);
          throw new McpError(
            BaseErrorCode.INTERNAL_ERROR,
            "HTTP session initialization completed without a registered session.",
          );
        }
        return wrapSessionResponse(initializedSession, response);
      }
      const response = await handleWithSessionActivity(session!, () =>
        withActiveHttpRequestState(c.req.raw, () =>
          transport!.handleRequest(c.req.raw, {
            authInfo: c.env.incoming.auth,
            parsedBody: body,
          }),
        ),
      );
      // The SDK never answers a cancelled call, nor closes its reply stream,
      // which would hold the caller's admission slot for the whole session.
      const cancelled = cancelledRequestId(body);
      if (cancelled !== undefined) transport.closeSSEStream(cancelled);
      return response;
    } catch (error) {
      if (initializingTransport) {
        await initializingTransport.close().catch(() => undefined);
      }
      if (initializedSession && initializedSession.activeRequests > 0) {
        finishSessionActivity(initializedSession);
      }
      throw error;
    } finally {
      initializationReservation?.release();
    }
  });

  const handleSessionRequest = async (
    c: Context<{ Bindings: HttpBindings }>,
  ) => {
    // Reject explicit unknown versions before they can touch a legacy session.
    // SDK SUPPORTED_PROTOCOL_VERSIONS denotes its legacy era; modern is opt-in.
    const claimedVersion = c.req.header("mcp-protocol-version");
    if (modern && claimedVersion !== undefined && claimedVersion !== "2026-07-28" &&
      !SUPPORTED_PROTOCOL_VERSIONS.includes(claimedVersion)) {
      const error = new UnsupportedProtocolVersionError({
        supported: ["2026-07-28", ...SUPPORTED_PROTOCOL_VERSIONS],
        requested: /^\d{4}-\d{2}-\d{2}$/.test(claimedVersion) ? claimedVersion : "unknown",
      });
      c.header("Cache-Control", "no-store");
      return c.json({ jsonrpc: "2.0", id: null,
        error: { code: error.code, message: error.message, data: error.data } }, 400);
    }
    // The SDK classifies every bodyless GET/DELETE as legacy. An explicit
    // modern version still belongs on its strict leg, which emits 405 rather
    // than consulting our legacy session store.
    if (
      modern &&
      (c.req.header("mcp-protocol-version") === "2026-07-28" ||
        !(await isLegacyRequest(c.req.raw)))
    ) {
      return withActiveHttpRequestState(c.req.raw, () =>
        modern.fetch(c.req.raw, {
          authInfo: getHttpRequestState(c.req.raw).authInfo,
        }),
      );
    }
    const sessionId = c.req.header("mcp-session-id");
    const session = sessionForRequest(c, sessionId);

    if (!session) {
      throw new InvalidHttpSessionError();
    }

    return await handleWithSessionActivity(session, () =>
      withActiveHttpRequestState(c.req.raw, () =>
        session.transport.handleRequest(c.req.raw, {
          authInfo: c.env.incoming.auth,
        }),
      ),
    );
  };

  app.get(MCP_ENDPOINT_PATH, handleSessionRequest);
  app.delete(MCP_ENDPOINT_PATH, handleSessionRequest);

  const server = await startHttpServerWithRetry(
    app,
    HTTP_PORT,
    HTTP_HOST,
    MAX_PORT_RETRIES,
    transportContext,
  );
  countOpenRequests(server);
  const sessionCleanupTimer = setInterval(
    () => expireStaleSessions(),
    httpProtectionConfig.sessionCleanupIntervalMs,
  );
  sessionCleanupTimer.unref?.();
  server.once("close", () => clearInterval(sessionCleanupTimer));
  server.once("close", liveApiProbe.stop);
  server.once("close", () => {
    void modern?.close();
  });
  return server;
}
