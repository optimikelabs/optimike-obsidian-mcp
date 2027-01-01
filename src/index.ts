#!/usr/bin/env node

// Imports MUST be at the top level
import { ServerType } from "@hono/node-server";
import { McpServer } from "@modelcontextprotocol/server";
import type { StdioServerHandle } from "@modelcontextprotocol/server/stdio";
import { config, environment } from "./config/index.js"; // This loads .env via dotenv.config()
import { readOnlyFilesWarning } from "./services/readOnlyFiles.js";
import { disableOnnxRuntimeTelemetry } from "./services/semanticEncoderProfile.js";

disableOnnxRuntimeTelemetry();
import { stopHttpTransport } from "./mcp-server/transports/httpTransport.js";
import { answersSent, applicationGone } from "./mcp-server/transports/stdioStop.js";
import { closeShadow, initializeShadow } from "./mcp-server/transports/shadowTransport.js";
import { initializeAndStartServer } from "./mcp-server/server.js";
import { requestContextService, retryWithDelay } from "./utils/index.js";
import { logger, McpLogLevel } from "./utils/internal/logger.js"; // Import logger instance early
import { runningToolCalls } from "./utils/internal/activeTool.js";
import { failureCause, reportFatal, StartupFailure } from "./utils/internal/startupFailure.js";
import { installationGone, recordBackendProcess } from "./setup/backendRecord.js";
// Import Services
import { deniedFolders } from "./services/deniedFolders.js";
import { ObsidianRestApiService } from "./services/obsidianRestAPI/index.js";
import { VaultCacheService } from "./services/obsidianRestAPI/vaultCache/index.js"; // Import VaultCacheService
import { prewarmSemanticSearch } from "./mcp-server/tools/semanticSearchTool/registration.js";
import {
  createGovernedNoteReplaceRuntime,
  type GovernedNoteReplaceRuntime,
} from "./mcp-server/tools/governedNoteReplaceTools/index.js";
import {
  createGovernedBaseFormulaRuntime,
  type GovernedBaseFormulaRuntime,
} from "./services/baseFormulaProjectionRuntime.js";
import {
  createGovernedCanvasRuntime,
  type GovernedCanvasRuntime,
} from "./services/canvasProjectionRuntime.js";

/**
 * The main MCP server instance (only stored globally for stdio shutdown).
 * @type {McpServer | undefined}
 */
let server: McpServer | StdioServerHandle | undefined;
/**
 * The main HTTP server instance (only stored globally for http shutdown).
 * @type {ServerType | undefined}
 */
let httpServerInstance: ServerType | undefined;
/**
 * Shared Obsidian REST API service instance.
 * @type {ObsidianRestApiService | undefined}
 */
let obsidianService: ObsidianRestApiService | undefined;
/**
 * Shared Vault Cache service instance.
 * @type {VaultCacheService | undefined}
 */
let vaultCacheService: VaultCacheService | undefined;
/**
 * Process-wide governed note-replacement runtime shared by stdio or every
 * Streamable HTTP MCP session.
 */
let governedNoteReplaceRuntime: GovernedNoteReplaceRuntime | undefined;
let governedBaseFormulaRuntime: GovernedBaseFormulaRuntime | undefined;
let governedCanvasRuntime: GovernedCanvasRuntime | undefined;

let shutdownExitCode = 0;
let shutdownRun: Promise<void> | undefined;

/** Time given to running calls, most of all a write. */
const STOP_GRACE_MS = 7_000;
/** `docker stop` kills the process after 10 seconds. */
const STOP_LIMIT_MS = 9_000;

/**
 * Gracefully shuts down the main MCP server.
 * Handles process termination signals (SIGTERM, SIGINT) and critical errors.
 *
 * @param signal - The signal or event name that triggered the shutdown (e.g., "SIGTERM", "uncaughtException").
 * @param code - Exit code after a clean shutdown: 0 for a signal, 1 for a fatal error, so a supervisor restarts it.
 */
const shutdown = (signal: string, code: 0 | 1): Promise<void> => {
  // A fatal error during a normal shutdown still counts as a failure.
  if (code) shutdownExitCode = code;
  // A second signal joins the shutdown in progress.
  return (shutdownRun ??= runShutdown(signal));
};

const runShutdown = async (signal: string) => {
  setTimeout(() => {
    logger.warning(`Shutdown exceeded ${STOP_LIMIT_MS} ms; exiting.`);
    process.exit(shutdownExitCode);
  }, STOP_LIMIT_MS);
  // Define context for the shutdown operation
  const shutdownContext = requestContextService.createRequestContext({
    operation: "Shutdown",
    signal,
  });

  logger.info(
    `Received ${signal}. Starting graceful shutdown...`,
    shutdownContext,
  );

  try {
    // Stop cache refresh timer first
    if (config.obsidianEnableCache && vaultCacheService) {
      vaultCacheService.stopPeriodicRefresh();
    }

    // Close the main MCP server (only relevant for stdio)
    if (server) {
      logger.info("Closing main MCP server (stdio)...", shutdownContext);
      await answersSent(STOP_GRACE_MS, runningToolCalls);
      await server.close();
      logger.info(
        "Main MCP server (stdio) closed successfully",
        shutdownContext,
      );
    }

    // Close the main HTTP server instance (if it exists)
    if (httpServerInstance) {
      logger.info("Closing main HTTP server...", shutdownContext);
      const { interruptedToolCalls } = await stopHttpTransport(httpServerInstance, STOP_GRACE_MS);
      if (interruptedToolCalls > 0) {
        logger.warning("The server stopped before running tool calls ended.", {
          ...shutdownContext,
          interruptedToolCalls,
        });
      }
      logger.info("Main HTTP server closed successfully", shutdownContext);
    }

    if (!server && !httpServerInstance) {
      logger.warning(
        "No server instance (Stdio or HTTP) found to close during shutdown.",
        shutdownContext,
      );
    }

    if (governedNoteReplaceRuntime) {
      logger.info(
        "Closing governed note-replacement runtime...",
        shutdownContext,
      );
      governedNoteReplaceRuntime.close();
      governedNoteReplaceRuntime = undefined;
      logger.info(
        "Governed note-replacement runtime closed successfully",
        shutdownContext,
      );
    }
    if (governedBaseFormulaRuntime) {
      logger.info("Closing governed Base formula runtime...", shutdownContext);
      governedBaseFormulaRuntime.close();
      governedBaseFormulaRuntime = undefined;
    }
    if (governedCanvasRuntime) {
      logger.info("Closing governed Canvas runtime...", shutdownContext);
      governedCanvasRuntime.close();
      governedCanvasRuntime = undefined;
    }

    const shadow = closeShadow();
    if (shadow) await shadow;
    await vaultCacheService?.close();
    logger.flushSuppressed();
    logger.info("Graceful shutdown completed successfully", shutdownContext);
    process.exit(shutdownExitCode);
  } catch (error) {
    // Handle any errors during shutdown
    logger.error(
      "Critical error during shutdown",
      error instanceof Error ? error : undefined,
      {
        ...shutdownContext, // Spread the existing RequestContext
        // error field is handled by logger.error's second argument
      },
    );
    process.exit(1); // Exit with error code if shutdown fails
  }
};

/**
 * Initializes and starts the main MCP server.
 * Sets up request context, initializes the server instance, starts the transport,
 * and registers signal handlers for graceful shutdown and error handling.
 */
const start = async () => {
  // --- Logger Initialization (Moved here AFTER config/dotenv is loaded) ---
  const validMcpLogLevels: McpLogLevel[] = [
    "debug",
    "info",
    "notice",
    "warning",
    "error",
    "crit",
    "alert",
    "emerg",
  ];
  // Read level from config (which read from env var or default)
  const initialLogLevelConfig = config.logLevel;
  // Validate the configured log level
  let validatedMcpLogLevel: McpLogLevel = "info"; // Default to 'info'
  if (validMcpLogLevels.includes(initialLogLevelConfig as McpLogLevel)) {
    validatedMcpLogLevel = initialLogLevelConfig as McpLogLevel;
  } else {
    // Use console.warn here as logger isn't initialized yet
    console.warn(
      'Invalid MCP_LOG_LEVEL provided via config/env. Defaulting to "info".',
    );
  }
  // Initialize the logger with the validated MCP level and wait for it to complete.
  await logger.initialize(validatedMcpLogLevel);
  // Log initialization message using the logger itself (will go to file/console)
  logger.info(
    `Logger initialized by start(). MCP logging level: ${validatedMcpLogLevel}`,
  );
  // --- End Logger Initialization ---

  // Log that config is loaded (this was previously done earlier)
  logger.debug(
    "Configuration loaded successfully",
    requestContextService.createRequestContext({
      configLoaded: true,
      configSummary: {
        serverName: config.mcpServerName,
        transport: config.mcpTransportType,
        logLevel: config.logLevel,
      },
    }),
  );

  // Create application-level request context using the service instance
  // Use the validated transport type from the config object
  const transportType = config.mcpTransportType;
  const startupContext = requestContextService.createRequestContext({
    operation: `ServerStartup_${transportType}`, // Include transport in operation name
    appName: config.mcpServerName,
    appVersion: config.mcpServerVersion,
    environment: environment,
  });

  logger.info(
    `Starting ${config.mcpServerName} v${config.mcpServerVersion} (Transport: ${transportType})...`,
    startupContext,
  );

  const readOnlyWarning = readOnlyFilesWarning();
  if (readOnlyWarning) {
    // On stderr too: the log level can hide a warning, and the owner would believe the files protected.
    process.stderr.write(readOnlyWarning + "\n");
    logger.warning(readOnlyWarning, startupContext);
  }
  const protection = deniedFolders().summary?.protection;
  if (protection) {
    console.error(protection);
    logger.info(protection, startupContext);
  }

  let step = "Starting the Obsidian connection";
  try {
    // --- Instantiate Shared Services ---
    logger.debug("Instantiating shared services...", startupContext);
    const isHeadlessReadonly =
      config.obsidianRuntimeMode === "headless-readonly";
    const shouldInitializeObsidianRest =
      config.obsidianRuntimeMode === "live" ||
      (config.obsidianRuntimeMode === "hybrid" && !!config.obsidianApiKey);
    if (!shouldInitializeObsidianRest) {
      logger.info(
        "Skipping Obsidian REST API service initialization for runtime mode without API credentials.",
        { ...startupContext, runtimeMode: config.obsidianRuntimeMode },
      );
    } else {
      obsidianService = new ObsidianRestApiService(); // Instantiate Obsidian Service
    }

    // --- Perform Initial Obsidian API Status Check ---
    const runInitialObsidianStatusCheck = async () => {
      logger.info(
        "Performing initial Obsidian API status check with retries...",
        startupContext,
      );

      const status = await retryWithDelay(
        async () => {
          if (!obsidianService) {
            throw new Error("Obsidian service not initialized.");
          }
          const checkStatusContext = {
            ...startupContext,
            operation: "checkStatusAttempt",
          };
          const currentStatus =
            await obsidianService.checkStatus(checkStatusContext);
          if (
            currentStatus?.service !== "Obsidian Local REST API" ||
            !currentStatus?.authenticated
          ) {
            throw new Error(
              `Obsidian API status check failed or indicates authentication issue. Status: ${JSON.stringify(
                currentStatus,
              )}`,
            );
          }
          return currentStatus;
        },
        {
          operationName: "initialObsidianApiCheck",
          context: startupContext,
          maxRetries: config.obsidianStartupMaxRetries,
          delayMs: config.obsidianStartupRetryDelayMs,
        },
      );

      logger.info("Obsidian API status check successful.", {
        ...startupContext,
        obsidianVersion: status.versions.obsidian,
        pluginVersion: status.versions.self,
      });
      return status;
    };

    const shouldRunObsidianStatusCheck = !!obsidianService;
    const startupBlocking =
      config.obsidianRuntimeMode === "hybrid"
        ? false
        : config.obsidianStartupBlocking;

    if (!shouldRunObsidianStatusCheck) {
      logger.info(
        "Skipping initial Obsidian API status check because Obsidian REST is unavailable for this runtime mode.",
        { ...startupContext, runtimeMode: config.obsidianRuntimeMode },
      );
    } else if (startupBlocking) {
      step = "Checking Obsidian Local REST API (OBSIDIAN_BASE_URL, OBSIDIAN_API_KEY)";
      try {
        await runInitialObsidianStatusCheck();
      } catch (statusError) {
        logger.error(
          "Critical error during initial Obsidian API status check after multiple retries. Check OBSIDIAN_BASE_URL, OBSIDIAN_API_KEY, and plugin status.",
          {
            ...startupContext,
            error:
              statusError instanceof Error
                ? statusError.message
                : String(statusError),
            stack: statusError instanceof Error ? statusError.stack : undefined,
          },
        );
        throw statusError;
      }
    } else {
      logger.warning(
        "Initial Obsidian API status check is non-blocking (OBSIDIAN_STARTUP_BLOCKING=false). Server startup continues while health check runs in background.",
        startupContext,
      );
      runInitialObsidianStatusCheck().catch((statusError) => {
        logger.warning(
          "Background initial Obsidian API status check failed. Obsidian tools may fail temporarily until connectivity is restored.",
          {
            ...startupContext,
            error:
              statusError instanceof Error
                ? statusError.message
                : String(statusError),
          },
        );
      });
    }
    // --- End Status Check ---

    if (config.obsidianEnableCache) {
      step = "Opening the shared cache";
      try {
        vaultCacheService = new VaultCacheService(obsidianService); // REST service is optional in headless-readonly.
      } catch (error) {
        throw new StartupFailure(
          `${failureCause(error)}. Cache database: ${config.obsidianSharedCacheDbPath}. ` +
          "The server needs write access to this file and its folder (OBSIDIAN_SHARED_CACHE_DB_PATH).",
          { cause: error },
        );
      }
      logger.info(
        "Vault cache is enabled and service is instantiated.",
        startupContext,
      );
    } else {
      logger.info("Vault cache is disabled by configuration.", startupContext);
    }
    step = "Opening the governed write journals";
    governedNoteReplaceRuntime = createGovernedNoteReplaceRuntime(
      obsidianService,
      vaultCacheService,
    );
    const undoLine = governedNoteReplaceRuntime?.undoRecorder?.startupLine;
    if (undoLine) process.stderr.write(`${undoLine}\n`);
    step = "Note creation without Obsidian is not configured correctly";
    await governedNoteReplaceRuntime?.checkStartup();
    step = "Opening the governed write journals";
    governedBaseFormulaRuntime =
      createGovernedBaseFormulaRuntime(obsidianService);
    governedCanvasRuntime = createGovernedCanvasRuntime(obsidianService);
    logger.info(
      governedNoteReplaceRuntime
        ? "Governed note-replacement runtime is enabled and process-shared."
        : "Governed note-replacement runtime is unavailable without a shared live Obsidian REST service.",
      startupContext,
    );
    logger.info("Shared services instantiated.", startupContext);
    // --- End Service Instantiation ---

    // Initialize the server instance and start the selected transport
    logger.debug(
      "Initializing and starting MCP server transport",
      startupContext,
    );

    step = `Starting the ${transportType} transport`;
    // Start the server transport. Services are instantiated here and passed down.
    // For stdio, this returns the McpServer instance.
    // For http, it returns the http.Server instance.
    const shadow = initializeShadow();
    if (shadow) await shadow;
    const serverOrHttpInstance = await initializeAndStartServer(
      obsidianService,
      vaultCacheService,
      governedNoteReplaceRuntime,
      governedBaseFormulaRuntime,
      governedCanvasRuntime,
    );

    if (
      transportType === "stdio" &&
      serverOrHttpInstance &&
      typeof serverOrHttpInstance.close === "function"
    ) {
      server = serverOrHttpInstance as McpServer | StdioServerHandle; // Retain serving-handle ownership for shutdown
      logger.debug(
        "Stored McpServer instance for stdio transport.",
        startupContext,
      );
    } else if (transportType === "http" && serverOrHttpInstance) {
      // The instance is of ServerType (http.Server or https.Server)
      httpServerInstance = serverOrHttpInstance as ServerType; // Store ServerType for http transport
      // Was starting, with no port to show yet, when `uninstall` stopped the server.
      if (installationGone() === "removed") process.exit(0);
      recordBackendProcess(process.env.MCP_BACKEND_PID_FILE);
      logger.debug(
        "Stored http.Server instance for http transport.",
        startupContext,
      );
    } else if (transportType === "http") {
      // This case should ideally not be reached if startHttpTransport always returns an http.Server
      logger.warning(
        "HTTP transport selected, but initializeAndStartServer did not return an http.Server instance.",
        startupContext,
      );
    }

    // If initializeAndStartServer failed, it would have thrown an error,
    // and execution would jump to the outer catch block.

    governedNoteReplaceRuntime?.startUnsettledObserver();

    logger.info(
      `${config.mcpServerName} is running with ${transportType} transport`,
      {
        ...startupContext,
        startTime: new Date().toISOString(),
      },
    );

    // --- Trigger Background Cache Build ---
    if (config.obsidianEnableCache && vaultCacheService) {
      // Start building the cache, but don't wait for it to finish.
      // The server will be operational while the cache builds.
      // Tools needing the cache should check its readiness state.
      logger.info("Triggering background vault cache build...", startupContext);
      // No 'await' here - run in background
      vaultCacheService
        .buildVaultCache()
        .then(() => {
          // Once the initial build is done, start the periodic refresh
          vaultCacheService?.startPeriodicRefresh();
        })
        .catch((cacheBuildError) => {
          // Log errors during the background build process
          logger.error("Error occurred during background vault cache build", {
            ...startupContext, // Use startup context for correlation
            operation: "BackgroundCacheBuild",
            error:
              cacheBuildError instanceof Error
                ? cacheBuildError.message
                : String(cacheBuildError),
            stack:
              cacheBuildError instanceof Error
                ? cacheBuildError.stack
                : undefined,
          });
        });
    }
    // --- End Cache Build Trigger ---

    if (config.semanticSearchPrewarm) {
      logger.info(
        "Triggering background semantic search prewarm...",
        startupContext,
      );
      prewarmSemanticSearch()
        .then((result) => {
          logger.info("Semantic search prewarm completed.", {
            ...startupContext,
            semanticPrewarm: result,
          });
        })
        .catch((prewarmError) => {
          logger.warning("Background semantic search prewarm failed.", {
            ...startupContext,
            error:
              prewarmError instanceof Error
                ? prewarmError.message
                : String(prewarmError),
            stack:
              prewarmError instanceof Error ? prewarmError.stack : undefined,
          });
        });
    } else {
      logger.info(
        "Semantic search prewarm is disabled by configuration.",
        startupContext,
      );
    }

    // --- Signal and Error Handling Setup ---

    // Handle process signals for graceful shutdown
    process.on("SIGTERM", () => shutdown("SIGTERM", 0));
    process.on("SIGINT", () => shutdown("SIGINT", 0));
    void applicationGone.then(() => shutdown("the end of its application", 0));

    // Handle uncaught exceptions
    process.on("uncaughtException", async (error) => {
      const errorContext = {
        ...startupContext, // Include base context for correlation
        event: "uncaughtException",
        error: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
      };
      logger.error(
        "Uncaught exception detected. Initiating shutdown...",
        errorContext,
      );
      reportFatal("Server stopped by an uncaught exception", error);
      // Attempt graceful shutdown; shutdown() handles its own errors.
      await shutdown("uncaughtException", 1);
      // The exit code is 1 whether or not the cleanup succeeds.
      // If shutdown itself throws unexpectedly *before* exiting, this process might terminate abruptly,
      // but the core shutdown logic is handled within shutdown().
    });

    // Handle unhandled promise rejections
    process.on("unhandledRejection", async (reason: unknown) => {
      const rejectionContext = {
        ...startupContext, // Include base context for correlation
        event: "unhandledRejection",
        reason: reason instanceof Error ? reason.message : String(reason),
        stack: reason instanceof Error ? reason.stack : undefined,
      };
      logger.error(
        "Unhandled promise rejection detected. Initiating shutdown...",
        rejectionContext,
      );
      reportFatal("Server stopped by an unhandled rejection", reason);
      // Attempt graceful shutdown; shutdown() handles its own errors.
      await shutdown("unhandledRejection", 1);
      // Similar logic as uncaughtException: shutdown handles its exit codes.
    });
  } catch (error) {
    // Handle critical startup errors (already logged by ErrorHandler or caught above)
    // The file log may not be flushed before the exit, so stderr carries the cause.
    reportFatal(`Server startup failed. ${step}`, error);
    logger.error("Critical error during startup, exiting.", {
      ...startupContext,
      finalErrorContext: "Startup Failure",
      error: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
    });
    governedNoteReplaceRuntime?.close();
    governedNoteReplaceRuntime = undefined;
    governedBaseFormulaRuntime?.close();
    governedBaseFormulaRuntime = undefined;
    governedCanvasRuntime?.close();
    governedCanvasRuntime = undefined;
    process.exit(1);
  }
};

// --- Async IIFE to allow top-level await ---
// This remains necessary because start() is async
(async () => {
  // Start the application
  await start();
})(); // End async IIFE
