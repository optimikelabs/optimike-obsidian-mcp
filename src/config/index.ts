import dotenv from "dotenv";
import { existsSync, mkdirSync, readFileSync, statSync } from "fs";
import { createHash } from "node:crypto";
import net from "node:net";
import os from "node:os";
import path, { dirname, join } from "path";
import { fileURLToPath } from "url";
import { z } from "zod/v3";
import { STALL_SECONDS } from "../services/upstreamSyncReceipt.js";
import { parseVaultExcludePatterns } from "../services/vaultExclusions.js";
import { assertSettingName, configureDeniedFolders, DeniedFoldersSettingError } from "../services/deniedFolders.js";
import { CREATE_PROTECTIONS } from "../services/operations/headlessCreateProtection.js";
import { parseVaultInstructionFileNames } from "../services/vaultInstructionsNames.js";
import { semanticGenerationBudget, SemanticGenerationBudgetError } from "../services/semanticGenerationBudget.js";
import {
  validateOAuthIssuerUrl,
  validateOAuthResourceUrl,
} from "../mcp-server/transports/auth/strategies/oauth/protectedResourceMetadata.js";

/** Vault path prefixes and OAuth subjects are comma- or newline-separated. */
function splitListEntries(raw = "") {
  return raw.split(/[\r\n,]+/u).filter(value => value.trim());
}

function headlessPublicationPrefixes(raw = "") {
  return splitListEntries(raw).map(value => value.trimStart().replace(/\\/gu, "/")
    .replace(/^\.\//u, "").replace(/\/+$/u, "").normalize("NFC"));
}

const restrictedShadow = process.env.MCP_SHADOW_INTERNAL_WORKER === "1" &&
  process.permission && !process.permission.has("fs.write");
if (!restrictedShadow) dotenv.config();

// --- Determine Project Root ---
/**
 * Finds the project root directory by searching upwards for package.json.
 * @param startDir The directory to start searching from.
 * @returns The absolute path to the project root, or throws an error if not found.
 */
const findProjectRoot = (startDir: string): string => {
  let currentDir = startDir;
  while (true) {
    const packageJsonPath = join(currentDir, "package.json");
    if (existsSync(packageJsonPath)) {
      return currentDir;
    }
    const parentDir = dirname(currentDir);
    if (parentDir === currentDir) {
      // Reached the root of the filesystem without finding package.json
      throw new Error(
        `Could not find project root (package.json) starting from ${startDir}`,
      );
    }
    currentDir = parentDir;
  }
};

let projectRoot: string;
try {
  // For ESM, __dirname is not available directly.
  const currentModuleDir = dirname(fileURLToPath(import.meta.url));
  projectRoot = findProjectRoot(currentModuleDir);
} catch {
  // Bootstrap diagnostics must never echo exception text: module paths and
  // process details can be embedded in filesystem errors.
  console.error("FATAL: Unable to determine the application root.");
  projectRoot = process.cwd();
  console.warn("Warning: Falling back to the process working directory.");
}
// --- End Determine Project Root ---

const pkgPath = join(projectRoot, "package.json");
let pkg = { name: "optimike-obsidian-mcp", version: "0.0.0" };

try {
  pkg = JSON.parse(readFileSync(pkgPath, "utf-8"));
} catch {
  if (process.stderr.isTTY) {
    console.error(
      "Warning: Could not read package.json for default config values. Using hardcoded defaults.",
    );
  }
}

/**
 * Zod schema for validating environment variables.
 * @private
 */
const blankAsAbsent = (value: unknown) => typeof value === "string" && value.trim() === "" ? undefined : value;

const RuntimeModeSchema = z
  .enum([
    "live",
    "hybrid",
    "headless-readonly",
    "headless-guarded",
    "headless-filesystem",
  ])
  .default("live");

const EnvSchema = z
  .object({
    MCP_SERVER_NAME: z.string().optional(),
    MCP_SERVER_VERSION: z.string().optional(),
    MCP_LOG_LEVEL: z.string().default("info"),
    // Rotation applies to each log family (combined plus one file per level).
    MCP_LOG_MAX_FILE_SIZE_MB: z.coerce
      .number()
      .int()
      .min(1)
      .max(1024)
      .default(8),
    MCP_LOG_MAX_FILES: z.coerce.number().int().min(1).max(200).default(10),
    // After a complete checkpoint SQLite truncates the shared cache's WAL file
    // back to this size (PRAGMA journal_size_limit); 0 keeps SQLite's default
    // of never truncating it.
    MCP_SQLITE_JOURNAL_SIZE_LIMIT_MB: z.coerce
      .number()
      .int()
      .min(0)
      .max(4096)
      .default(64),
    // Identical events of one request inside this window collapse into one
    // line carrying `suppressedRepeats`; 0 disables the collapse.
    MCP_LOG_DEDUPE_WINDOW_MS: z.coerce
      .number()
      .int()
      .min(0)
      .max(3_600_000)
      .default(300_000),
    LOGS_DIR: z.string().default(path.join(projectRoot, "logs")),
    NODE_ENV: z.string().default("development"),
    MCP_TRANSPORT_TYPE: z.enum(["stdio", "http"]).default("stdio"),
    MCP_HTTP_PORT: z.coerce.number().int().positive().default(3010),
    MCP_HTTP_HOST: z.string().default("127.0.0.1"),
    MCP_HTTP_CHATGPT_RESULT_COMPAT: z
      .enum(["off", "auto", "always"])
      .default("off"),
    MCP_ALLOWED_ORIGINS: z.string().optional(),
    MCP_AUTH_MODE: z.enum(["jwt", "oauth"]).optional(),
    MCP_AUTH_SECRET_KEY: z
      .string()
      .min(
        32,
        "MCP_AUTH_SECRET_KEY must be at least 32 characters long for security",
      )
      .optional(),
    MCP_AUTH_JWT_AUDIENCE: z.preprocess(
      (value) => (value === "" ? undefined : value),
      z
        .string()
        .min(1, "Configure a non-empty audience identifier.")
        .max(512, "Audience identifier must not exceed 512 characters.")
        .regex(
          /^\S+$/u,
          "Configure an audience identifier without whitespace.",
        )
        .refine(
          (value) => !/\p{Cc}/u.test(value),
          "Audience identifier must not contain control characters.",
        )
        .optional(),
    ),
    OAUTH_ISSUER_URL: z.string().url().optional(),
    OAUTH_AUDIENCE: z.string().optional(),
    OAUTH_JWKS_URI: z.string().url().optional(),
    OAUTH_RESOURCE_URL: z.string().optional(),
    // Present but without a usable entry stops startup: it never means "every account".
    OAUTH_ALLOWED_SUBJECTS: z.string().optional()
      .transform(raw => raw === undefined ? undefined : splitListEntries(raw).map(value => value.trim())),
    // --- Obsidian Specific Config ---
    OBSIDIAN_RUNTIME_MODE: RuntimeModeSchema,
    OBSIDIAN_HEADLESS_MARKDOWN_PLAN_FAMILIES: z.string().optional(),
    OBSIDIAN_HEADLESS_MARKDOWN_PLAN_ALLOWED_PATHS: z.string().optional(),
    OBSIDIAN_HEADLESS_MARKDOWN_APPLY_FAMILIES: z.string().optional(),
    OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES: z.string().optional().transform(headlessPublicationPrefixes),
    OBSIDIAN_HEADLESS_CREATE_PROTECTION: z.preprocess(value => value === "" ? undefined : value, z.enum(CREATE_PROTECTIONS).optional()),
    OBSIDIAN_HEADLESS_CREATE_STAGING_DIRECTORY: z.string().optional()
      .refine(value => value === undefined || value === "" || path.isAbsolute(value), "Use an absolute staging directory."),
    // Optional: keep a copy of every headless creation, before publication, in this device's save journal
    // (this repository's plugins/optimike-save-journal/store.cjs, never another module). Absent by default.
    OBSIDIAN_HEADLESS_CREATE_SAVE_JOURNAL_DIR: z.string().optional()
      .refine(value => !value?.trim() || path.isAbsolute(value.trim()), "Use an absolute save journal directory."),
    // Optional: the identity of the one vault where note replacements may be published without the test vault marker.
    // Empty by default. It is computed by a read-only command (docs/headless-server-profile.md), never guessed or shown.
    OBSIDIAN_HEADLESS_REPLACE_VAULT_IDENTITY: z.string().optional().transform(value => value?.trim() || undefined)
      .refine(value => value === undefined || /^[a-f0-9]{64}$/u.test(value),
        "OBSIDIAN_HEADLESS_REPLACE_VAULT_IDENTITY must be empty or the 64 lowercase hexadecimal digits the identity command prints."),
    OBSIDIAN_HEADLESS_NOTE_STAT_PROVENANCE: z.enum(["true", "false"]).default("false")
      .transform(value => value === "true"),
    OBSIDIAN_API_KEY: z.string().optional(),
    OBSIDIAN_BASE_URL: z.string().url().default("http://127.0.0.1:27123"),
    OBSIDIAN_VERIFY_SSL: z
      .string()
      .transform((val) => val.toLowerCase() === "true")
      .default("false"),
    OBSIDIAN_CACHE_EVENTS_ENABLED: z
      .enum(["true", "false"])
      .default("false")
      .transform((value) => value === "true"),
    OBSIDIAN_CACHE_REFRESH_INTERVAL_MIN: z.coerce
      .number()
      .int()
      .positive()
      .default(10),
    OBSIDIAN_ENABLE_CACHE: z
      .string()
      .transform((val) => val.toLowerCase() === "true")
      .default("true"),
    OBSIDIAN_HEADLESS_SEARCH: z.string().optional(),
    OBSIDIAN_API_SEARCH_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(30000),
    OBSIDIAN_CACHE_SOURCE: z
      .enum(["auto", "rest", "filesystem"])
      .default("auto"),
    OBSIDIAN_CACHE_CONCURRENCY: z.coerce.number().int().positive().default(8),
    OBSIDIAN_VAULT_EXCLUDE_PATTERNS: z.string().optional(),
    OBSIDIAN_DENIED_FOLDERS: z.string().optional(),
    OBSIDIAN_HEADLESS_LINK_INDEX: z.string().optional(),
    OBSIDIAN_HEADLESS_BASES_TARGET: z.string().optional(),
    OBSIDIAN_HEADLESS_BASES_SELECTION: z.string().optional(),
    OBSIDIAN_HEADLESS_BASES_DECLARED: z.string().optional(),
    OBSIDIAN_HEADLESS_DIRECT_READS: z.string().optional(),
    OBSIDIAN_HEADLESS_READ_PROVENANCE: z.string().optional(),
    OBSIDIAN_HEADLESS_OPERON_READS: z.string().optional(),
    OPERON_TIMEZONE: z.string().optional(),
    OBSIDIAN_SHARED_CACHE_DB_PATH: z.string().optional(),
    OBSIDIAN_CONTENT_HOT_CACHE_LIMIT: z.coerce
      .number()
      .int()
      .positive()
      .default(64),
    OBSIDIAN_STARTUP_MAX_RETRIES: z.coerce.number().int().positive().default(5),
    OBSIDIAN_STARTUP_RETRY_DELAY_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(3000),
    OBSIDIAN_STARTUP_BLOCKING: z
      .string()
      .transform((val) => val.toLowerCase() === "true")
      // A desktop MCP client can legitimately start before Obsidian. Keep the
      // transport alive by default and let live tools report a temporary
      // unavailable/degraded state until Local REST becomes reachable.
      .default("false"),
    MCP_EXTERNAL_ROOTS_FILE: z.string().optional(),
    // Read-only alerts of the save journal (obsidian_save_journal_alerts). The folder that holds the
    // journal of the Obsidian Desktop extension optimike-save-journal, on this machine. Without it the
    // tool is not registered. The reader module comes from this repository unless the operator names
    // another file; a module inside the vault is refused.
    MCP_SAVE_JOURNAL_DIR: z.string().optional(),
    MCP_SAVE_JOURNAL_READER_MODULE: z.string().optional(),
    // Vault agent instructions (AGENTS.md cascade). The mode is this server's
    // default; a client may choose another one per request (stdio proxy
    // header), never below the administrative minimum.
    MCP_VAULT_INSTRUCTIONS: z.enum(["off", "advise", "enforce"]).default("advise"),
    MCP_VAULT_INSTRUCTIONS_SOURCE: z.enum(["rest", "verified-local"]).default("rest"),
    MCP_VAULT_INSTRUCTIONS_MIN: z.enum(["off", "advise", "enforce"]).default("off"),
    MCP_VAULT_INSTRUCTIONS_HTTP_READER_SCOPE: z
      .enum(["session", "identity"])
      .default("session"),
    MCP_VAULT_INSTRUCTIONS_FILES: z
      .string()
      .default("AGENTS.md")
      .superRefine((raw, ctx) => {
        if (parseVaultInstructionFileNames(raw) === undefined) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message:
              "MCP_VAULT_INSTRUCTIONS_FILES must list 1 to 8 plain Markdown file names (ending in .md) separated by commas.",
          });
        }
      }),
    MCP_VAULT_INSTRUCTIONS_JOURNAL_PATH: z.string().optional(),
    OBSIDIAN_READ_ONLY_FILES: z
      .string()
      .default("")
      .superRefine((raw, ctx) => {
        // "A.md; B.md" or "A.md B.md" would read as one name, and protect neither file.
        if (raw.trim() && (parseVaultInstructionFileNames(raw) === undefined || /\.md[^\S\r\n]*[^\s,.]/iu.test(raw))) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message:
              "OBSIDIAN_READ_ONLY_FILES must list 1 to 8 plain Markdown file names (ending in .md, without a folder) separated by commas, or be empty.",
          });
        }
      }),
    MCP_ASSET_FOLDER: z.string().min(1).max(800).optional(),
    MCP_ASSET_IMPORT_ENABLED: z.enum(["true", "false"]).default("false").transform(v => v === "true"),
    MCP_ASSET_CHATGPT_FILE_INGRESS_ENABLED: z
      .enum(["true", "false"])
      .default("false")
      .transform((value) => value === "true"),
    MCP_ASSET_CHATGPT_FILE_HOSTS: z.string().optional(),
    MCP_ASSET_WEBP_QUALITY: z.coerce.number().int().min(1).max(100).default(75),
    MCP_EXTERNAL_MOVE_ENABLED: z
      .string()
      .transform((val) => val.toLowerCase() === "true")
      .default("false"),
    MCP_EXTERNAL_MOVE_JOURNAL_PATH: z
      .string()
      .refine(
        (value) => path.isAbsolute(value),
        "MCP_EXTERNAL_MOVE_JOURNAL_PATH must be absolute.",
      )
      .optional(),
    MCP_OBSIDIAN_NOTE_REPLACE_JOURNAL_PATH: z
      .string()
      .refine(
        (value) => path.isAbsolute(value),
        "MCP_OBSIDIAN_NOTE_REPLACE_JOURNAL_PATH must be absolute.",
      )
      .optional(),
    MCP_OBSIDIAN_BASE_FORMULA_JOURNAL_PATH: z
      .string()
      .refine(
        (value) => path.isAbsolute(value),
        "MCP_OBSIDIAN_BASE_FORMULA_JOURNAL_PATH must be absolute.",
      )
      .optional(),
    MCP_OBSIDIAN_CANVAS_JOURNAL_PATH: z
      .string()
      .refine(
        (value) => path.isAbsolute(value),
        "MCP_OBSIDIAN_CANVAS_JOURNAL_PATH must be absolute.",
      )
      .optional(),
    MCP_OBSIDIAN_NOTE_REPLACE_EXECUTION_LEASE_MS: z.coerce
      .number()
      .int()
      .min(1_000)
      .max(300_000)
      .default(30_000),
    MCP_OBSIDIAN_PLANNED_RETENTION_DAYS: z.coerce.number().int().min(0).max(3650).default(30),
    // Previous texts kept for undo, outside the vault. 0 keeps none and erases those already kept: a setting left
    // empty must not mean 0.
    MCP_OBSIDIAN_UNDO_RETENTION_DAYS: z.preprocess(blankAsAbsent, z.coerce.number().int().min(0).max(3650).default(30)),
    MCP_OBSIDIAN_UNDO_MAX_MB: z.preprocess(blankAsAbsent, z.coerce.number().int().min(1).max(100_000).default(200)),
    MCP_OBSIDIAN_NOTE_REPLACE_PROFILE_ID: z
      .string()
      .regex(
        /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/u,
        "MCP_OBSIDIAN_NOTE_REPLACE_PROFILE_ID must be a stable lowercase logical identifier.",
      )
      .optional(),
    MCP_EXTERNAL_MOVE_PROFILE_ID: z
      .string()
      .regex(
        /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/u,
        "MCP_EXTERNAL_MOVE_PROFILE_ID must be a stable lowercase logical identifier.",
      )
      .optional(),
    // --- Public runtime safety ---
    MCP_WRITE_MODE: z.enum(["readonly", "guarded", "full"]).optional(),
    MCP_GUARDED_MAX_WRITE_CHARS: z.coerce
      .number()
      .int()
      .positive()
      .default(100000),
    MCP_GUARDED_MAX_BATCH_OPERATIONS: z.coerce
      .number()
      .int()
      .positive()
      .default(25),
    MCP_PROTECTED_FRONTMATTER_KEYS: z.string().default("création,modification"),
    OPERON_MUTATIONS_ENABLED: z
      .string()
      .transform((val) => val.toLowerCase() === "true")
      .default("false"),
    OPERON_MUTATION_ALLOWED_PATH_PREFIXES: z
      .string()
      .optional()
      .superRefine((raw, ctx) => {
        for (const value of splitListEntries(raw)) {
          const prefix = value
            .trim()
            .replace(/\\/gu, "/")
            .replace(/^\.\//u, "")
            .replace(/\/+$/u, "");
          if (!prefix) continue;
          if (
            /^(?:\/|[a-z]:\/)/iu.test(prefix) ||
            prefix
              .split("/")
              .some((segment) => segment === "." || segment === "..")
          ) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `Operon mutation prefix must be vault-relative without '..': ${value.trim()}`,
            });
          }
        }
      }),
    // --- Smart Connections Semantic Search ---
    SMART_SEARCH_MODE: z
      .enum(["plugin", "smartenv", "files"])
      .default("plugin"),
    SMART_ENV_DIR: z.string().optional(),
    ENABLE_QUERY_EMBEDDING: z
      .string()
      .transform((val) => val.toLowerCase() === "true")
      .default("true"),
    // Preferred: "auto" (aligns query embedder to vault embeddings)
    QUERY_EMBEDDER: z.string().default("auto"),
    // Strongest override: forces model regardless of vault detected model.
    QUERY_EMBEDDER_MODEL: z.string().optional(),
    QUERY_EMBEDDER_MODEL_HINT: z.string().optional(),
    // Ollama query embedding support (when vault embeddings were produced via Ollama / Smart Connections)
    OLLAMA_BASE_URL: z.string().optional(),
    // OpenAI query embedding support
    OPENAI_API_KEY: z.string().optional(),
    OPENAI_BASE_URL: z.string().optional(),
    OPENAI_EMBEDDING_DIMENSIONS: z.string().optional(),
    SMART_ENV_CACHE_TTL_MS: z.coerce
      .number()
      .int()
      .nonnegative()
      .default(60000),
    SEMANTIC_SEARCH_PREWARM: z
      .string()
      .transform((val) => val.toLowerCase() === "true")
      .default("true"),
    SEMANTIC_SEARCH_PREWARM_TEXT: z
      .string()
      .default("optimike semantic search warmup"),
    OBSIDIAN_VAULT: z.string().optional(),
    OBSIDIAN_SYNC_HEARTBEAT_FILE: z.string().optional(),
    OBSIDIAN_SYNC_WRITE_MAX_AGE_SECONDS: z.string().optional(),
    // Read by the hybrid search supervisor and worker; validated here so an
    // invalid value stops startup instead of surfacing at the first search.
    SMART_ENV_GENERATION_MAX_ROWS: z.string().optional(),
    OBSIDIAN_HEADLESS_HYBRID_SEARCH_HEAP_MB: z.string().optional(),
    // Seconds a headless primary search worker and the hybrid semantic worker
    // stay warm after their last search. Unset keeps 60; it can only lengthen it.
    OBSIDIAN_HEADLESS_SEARCH_IDLE_SECONDS: z.string().optional(),
    // Estimated MiB budget for retained compact ranked lexical indexes in the
    // headless primary search worker. Unset keeps 256.
    OBSIDIAN_HEADLESS_LEXICAL_CACHE_MAX_MB: z.string().optional(),
  })
  .superRefine((env, ctx) => {
    // Without a directory the replacement tools would silently be absent: an authorized vault must name them.
    if (env.OBSIDIAN_HEADLESS_REPLACE_VAULT_IDENTITY && env.OBSIDIAN_RUNTIME_MODE === "headless-filesystem"
      && env.OBSIDIAN_HEADLESS_MARKDOWN_APPLY_FAMILIES?.split(",").some(family => ["note-replace", "text-patch", "frontmatter-patch"].includes(family.trim()))
      && (!env.OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES.some(Boolean)
        || !env.OBSIDIAN_HEADLESS_MARKDOWN_PLAN_ALLOWED_PATHS?.split(",").some(entry => entry.trim()))) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["OBSIDIAN_HEADLESS_REPLACE_VAULT_IDENTITY", "directories"],
        message: "Name the allowed directories in OBSIDIAN_HEADLESS_MARKDOWN_PLAN_ALLOWED_PATHS and OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES before authorizing note replacements in a vault.",
      });
    }
    try {
      semanticGenerationBudget(env);
    } catch (error) {
      if (!(error instanceof SemanticGenerationBudgetError)) throw error;
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [error.setting], message: error.message });
    }
    const idle = env.OBSIDIAN_HEADLESS_SEARCH_IDLE_SECONDS;
    if (idle !== undefined && !(/^[0-9]{1,4}$/u.test(idle) && Number(idle) >= 60 && Number(idle) <= 3600)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["OBSIDIAN_HEADLESS_SEARCH_IDLE_SECONDS"],
        message: "OBSIDIAN_HEADLESS_SEARCH_IDLE_SECONDS must be an integer from 60 to 3600." });
    }
    if (env.OAUTH_RESOURCE_URL !== undefined) {
      try {
        validateOAuthResourceUrl(env.OAUTH_RESOURCE_URL, {
          allowLoopbackHttp: env.NODE_ENV !== "production",
        });
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["OAUTH_RESOURCE_URL"],
          message:
            "OAUTH_RESOURCE_URL must be an https:// URL (or http://127.0.0.1 / http://localhost / http://[::1] outside production) without credentials, query, fragment, non-root trailing slash, or unsafe path segments.",
        });
      }
    }
    if (
      env.MCP_AUTH_MODE === "oauth" &&
      env.OAUTH_RESOURCE_URL !== undefined &&
      env.OAUTH_ISSUER_URL !== undefined
    ) {
      try {
        validateOAuthIssuerUrl(env.OAUTH_ISSUER_URL, {
          allowLoopbackHttp: env.NODE_ENV !== "production",
        });
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["OAUTH_ISSUER_URL"],
          message:
            "OAUTH_ISSUER_URL must be an https:// URL (or http://127.0.0.1 / http://localhost / http://[::1] outside production) without credentials, query, or fragment when RFC 9728 Protected Resource Metadata is active.",
        });
      }
    }
    if (env.OAUTH_ALLOWED_SUBJECTS?.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["OAUTH_ALLOWED_SUBJECTS"],
        message:
          "OAUTH_ALLOWED_SUBJECTS is set but lists no account. List at least one token subject, or remove the variable to accept every account.",
      });
    } else if (
      env.OAUTH_ALLOWED_SUBJECTS &&
      env.MCP_TRANSPORT_TYPE === "http" &&
      env.MCP_AUTH_MODE !== "oauth"
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["OAUTH_ALLOWED_SUBJECTS"],
        message:
          "OAUTH_ALLOWED_SUBJECTS protects HTTP only when MCP_AUTH_MODE is 'oauth'. Set that mode, or remove the variable.",
      });
    }
    const lexicalCacheMb = env.OBSIDIAN_HEADLESS_LEXICAL_CACHE_MAX_MB;
    if (lexicalCacheMb !== undefined &&
        !(/^[0-9]{1,4}$/u.test(lexicalCacheMb) && Number(lexicalCacheMb) >= 16 && Number(lexicalCacheMb) <= 1024)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["OBSIDIAN_HEADLESS_LEXICAL_CACHE_MAX_MB"],
        message: "OBSIDIAN_HEADLESS_LEXICAL_CACHE_MAX_MB must be an integer from 16 to 1024." });
    }
    if (env.OBSIDIAN_RUNTIME_MODE === "headless-filesystem" &&
        env.OBSIDIAN_HEADLESS_MARKDOWN_APPLY_FAMILIES?.split(",").some(value => value.trim()) &&
        !env.OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES.every(prefix => prefix.split("/").every(part =>
          part && !part.startsWith(".") && !/[. ]$/u.test(part) && !/[:<>"|?*\x00-\x1f]/u.test(part)))) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES"],
        message: "Publication prefixes must name visible vault-relative directories." });
    }
    if (env.OBSIDIAN_RUNTIME_MODE === "live" && !env.OBSIDIAN_API_KEY) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["OBSIDIAN_API_KEY"],
        message: "OBSIDIAN_API_KEY is required in live mode",
      });
    }

    if (
      env.OBSIDIAN_RUNTIME_MODE.startsWith("headless") &&
      !env.OBSIDIAN_VAULT
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["OBSIDIAN_VAULT"],
        message: "OBSIDIAN_VAULT is required in headless modes",
      });
    }

    if (
      env.OBSIDIAN_RUNTIME_MODE === "hybrid" &&
      !env.OBSIDIAN_API_KEY &&
      !env.OBSIDIAN_VAULT
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["OBSIDIAN_VAULT"],
        message:
          "OBSIDIAN_VAULT is required in hybrid mode when OBSIDIAN_API_KEY is not configured",
      });
    }

    if (env.MCP_ASSET_IMPORT_ENABLED && !env.MCP_ASSET_FOLDER) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["MCP_ASSET_FOLDER"],
        message: "MCP_ASSET_FOLDER is required when asset import is enabled",
      });
    }

    if (env.MCP_ASSET_IMPORT_ENABLED && !env.OBSIDIAN_VAULT) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["OBSIDIAN_VAULT"],
        message: "OBSIDIAN_VAULT is required when asset import is enabled",
      });
    }

    if (
      env.MCP_ASSET_IMPORT_ENABLED &&
      !env.MCP_EXTERNAL_ROOTS_FILE &&
      !env.MCP_ASSET_CHATGPT_FILE_INGRESS_ENABLED
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["MCP_EXTERNAL_ROOTS_FILE"],
        message:
          "Asset import requires MCP_EXTERNAL_ROOTS_FILE or MCP_ASSET_CHATGPT_FILE_INGRESS_ENABLED=true",
      });
    }
    const assetFileHosts = (env.MCP_ASSET_CHATGPT_FILE_HOSTS ?? "")
      .split(/[\r\n,]+/u)
      .map((value) => value.trim().toLowerCase())
      .filter(Boolean);
    if (env.MCP_ASSET_CHATGPT_FILE_INGRESS_ENABLED && assetFileHosts.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["MCP_ASSET_CHATGPT_FILE_HOSTS"],
        message:
          "MCP_ASSET_CHATGPT_FILE_HOSTS is required when ChatGPT file ingress is enabled",
      });
    }
    for (const host of assetFileHosts) {
      let canonicalHost = "";
      try {
        canonicalHost = new URL(`https://${host}/`).hostname.toLowerCase();
      } catch {
        canonicalHost = "";
      }
      if (
        net.isIP(host) !== 0 ||
        canonicalHost !== host ||
        net.isIP(canonicalHost) !== 0 ||
        !/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(host)
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["MCP_ASSET_CHATGPT_FILE_HOSTS"],
          message:
            "MCP_ASSET_CHATGPT_FILE_HOSTS must contain exact DNS hostnames only; IP literals are not allowed",
        });
      }
    }
  })
  .transform((env, ctx) => {
    const raw = env.OBSIDIAN_SYNC_WRITE_MAX_AGE_SECONDS;
    let maximumAge: number | undefined;
    if (env.OBSIDIAN_RUNTIME_MODE === "headless-filesystem" && env.MCP_WRITE_MODE !== "readonly" && raw !== undefined) {
      maximumAge = Number(raw);
      if (!Number.isInteger(maximumAge) || maximumAge < 1 || maximumAge > STALL_SECONDS) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["OBSIDIAN_SYNC_WRITE_MAX_AGE_SECONDS"],
          message: "Expected a whole number of seconds between 1 and " + STALL_SECONDS,
        });
        return z.NEVER;
      }
    }
    return { ...env, OBSIDIAN_SYNC_WRITE_MAX_AGE_SECONDS: maximumAge };
  });

const parsedEnv = EnvSchema.safeParse(process.env);

if (!parsedEnv.success) {
  // Zod issue messages may contain caller-provided values (for example a
  // rejected path prefix). Keep the bootstrap output value-free.
  console.error("❌ Invalid environment configuration.");
  if (parsedEnv.error.issues.some(issue => issue.path[0] === "OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES")) {
    console.error("headless_publish_prefix_invalid: configure visible vault-relative agent directories.");
  }
  // Budget messages name the setting and its bounds, never the rejected value.
  for (const issue of parsedEnv.error.issues) {
    if (issue.path[0] === "SMART_ENV_GENERATION_MAX_ROWS" || issue.path[0] === "OBSIDIAN_HEADLESS_HYBRID_SEARCH_HEAP_MB")
      console.error("semantic_budget_invalid: " + issue.message);
    if (issue.path[0] === "OBSIDIAN_HEADLESS_REPLACE_VAULT_IDENTITY")
      console.error((issue.path[1] === "directories" ? "headless_replace_directories_unset: " : "headless_replace_vault_identity_invalid: ") + issue.message);
    if (issue.path[0] === "OBSIDIAN_READ_ONLY_FILES")
      console.error("read_only_files_invalid: " + issue.message);
    if (issue.path[0] === "OBSIDIAN_HEADLESS_SEARCH_IDLE_SECONDS")
      console.error("headless_search_idle_invalid: " + issue.message);
    if (issue.path[0] === "OAUTH_RESOURCE_URL")
      console.error("oauth_resource_url_invalid: " + issue.message);
    if (issue.path[0] === "OAUTH_ISSUER_URL")
      console.error(
        "oauth_issuer_url_invalid: " +
          (issue.code === z.ZodIssueCode.custom
            ? issue.message
            : "OAUTH_ISSUER_URL must be a valid URL."),
      );
    if (issue.path[0] === "OAUTH_ALLOWED_SUBJECTS")
      console.error("oauth_allowed_subjects_invalid: " + issue.message);
    if (issue.path[0] === "MCP_AUTH_JWT_AUDIENCE")
      console.error("jwt_audience_invalid: " + issue.message);
    if (issue.path[0] === "MCP_HTTP_CHATGPT_RESULT_COMPAT")
      console.error(
        "http_chatgpt_result_compat_invalid: MCP_HTTP_CHATGPT_RESULT_COMPAT must be off, auto, or always.",
      );
    if (issue.path[0] === "MCP_VAULT_INSTRUCTIONS_HTTP_READER_SCOPE")
      console.error(
        "vault_instructions_http_reader_scope_invalid: MCP_VAULT_INSTRUCTIONS_HTTP_READER_SCOPE must be session or identity.",
      );
    if (issue.path[0] === "OBSIDIAN_HEADLESS_LEXICAL_CACHE_MAX_MB")
      console.error("lexical_cache_budget_invalid: " + issue.message);
  }
  console.error(
    `❌ Environment validation failed for ${parsedEnv.error.issues.length} setting(s).`,
  );
  throw new Error("Invalid environment configuration.");
}

const env = parsedEnv.data;

/** A folder the owner meant to close must never stay open because of a typo. */
function readDeniedFolders() {
  try {
    assertSettingName(Object.keys(process.env));
    const denied = configureDeniedFolders(env.OBSIDIAN_DENIED_FOLDERS, env.OBSIDIAN_VAULT);
    if (env.MCP_ASSET_IMPORT_ENABLED && denied.denies(env.MCP_ASSET_FOLDER ?? "", true))
      throw new DeniedFoldersSettingError("OBSIDIAN_DENIED_FOLDERS: MCP_ASSET_FOLDER is inside a denied folder. Choose another folder for imported files.");
    return denied;
  } catch (error) {
    console.error("denied_folders_invalid: " + (error instanceof DeniedFoldersSettingError ? error.guidance : "OBSIDIAN_DENIED_FOLDERS could not be checked against the vault."));
    throw new Error("Invalid environment configuration.");
  }
}
const deniedFolders = readDeniedFolders();

const noteReplaceProfileId =
  env.MCP_OBSIDIAN_NOTE_REPLACE_PROFILE_ID ||
  createHash("sha256")
    .update(
      JSON.stringify({
        runtimeMode: env.OBSIDIAN_RUNTIME_MODE,
        baseUrl: env.OBSIDIAN_BASE_URL.replace(/\/+$/u, ""),
        vault: env.OBSIDIAN_VAULT
          ? process.platform === "win32"
            ? path.resolve(env.OBSIDIAN_VAULT).toLowerCase()
            : path.resolve(env.OBSIDIAN_VAULT)
          : null,
      }),
      "utf8",
    )
    .digest("hex")
    .slice(0, 16);

// --- Directory Ensurance Function ---
const ensureDirectory = (
  dirPath: string,
  rootDir: string,
  dirName: string,
): string | null => {
  const resolvedDirPath = path.isAbsolute(dirPath)
    ? dirPath
    : path.resolve(rootDir, dirPath);

  if (
    !resolvedDirPath.startsWith(rootDir + path.sep) &&
    resolvedDirPath !== rootDir
  ) {
    if (process.stderr.isTTY) {
      console.error(
        `Error: Configured ${dirName} directory is outside the allowed boundary.`,
      );
    }
    return null;
  }

  if (!existsSync(resolvedDirPath)) {
    try {
      mkdirSync(resolvedDirPath, { recursive: true });
    } catch {
      if (process.stderr.isTTY) {
        console.error(`Error creating the configured ${dirName} directory.`);
      }
      return null;
    }
  } else {
    try {
      if (!statSync(resolvedDirPath).isDirectory()) {
        if (process.stderr.isTTY) {
          console.error(
            `Error: Configured ${dirName} path is not a directory.`,
          );
        }
        return null;
      }
    } catch {
      if (process.stderr.isTTY) {
        console.error(`Error accessing the configured ${dirName} directory.`);
      }
      return null;
    }
  }
  return resolvedDirPath;
};
// --- End Directory Ensurance Function ---

const validatedLogsPath = restrictedShadow ? null : ensureDirectory(env.LOGS_DIR, projectRoot, "logs");

if (!restrictedShadow && !validatedLogsPath) {
  console.error(
    "FATAL: Logs directory configuration is invalid or could not be created. Please check permissions and path. Exiting.",
  );
  process.exit(1);
}

/**
 * Main application configuration object.
 */
export const config = {
  pkg,
  projectRoot,
  mcpServerName: env.MCP_SERVER_NAME || pkg.name,
  mcpServerVersion: env.MCP_SERVER_VERSION || pkg.version,
  logLevel: env.MCP_LOG_LEVEL,
  logsPath: validatedLogsPath,
  logMaxFileSizeBytes: env.MCP_LOG_MAX_FILE_SIZE_MB * 1024 * 1024,
  logMaxFiles: env.MCP_LOG_MAX_FILES,
  logDedupeWindowMs: env.MCP_LOG_DEDUPE_WINDOW_MS,
  sqliteJournalSizeLimitBytes: env.MCP_SQLITE_JOURNAL_SIZE_LIMIT_MB * 1024 * 1024,
  environment: env.NODE_ENV,
  mcpTransportType: env.MCP_TRANSPORT_TYPE,
  mcpHttpPort: env.MCP_HTTP_PORT,
  mcpHttpHost: env.MCP_HTTP_HOST,
  mcpHttpChatgptResultCompat: env.MCP_HTTP_CHATGPT_RESULT_COMPAT,
  mcpAllowedOrigins: env.MCP_ALLOWED_ORIGINS?.split(",")
    .map((origin) => origin.trim())
    .filter(Boolean),
  mcpAuthMode: env.MCP_AUTH_MODE,
  mcpAuthSecretKey: env.MCP_AUTH_SECRET_KEY,
  mcpAuthJwtAudience: env.MCP_AUTH_JWT_AUDIENCE,
  oauthIssuerUrl:
    env.MCP_AUTH_MODE === "oauth" &&
    env.OAUTH_RESOURCE_URL !== undefined &&
    env.OAUTH_ISSUER_URL !== undefined
      ? validateOAuthIssuerUrl(env.OAUTH_ISSUER_URL, {
          allowLoopbackHttp: env.NODE_ENV !== "production",
        })
      : env.OAUTH_ISSUER_URL,
  oauthAudience: env.OAUTH_AUDIENCE,
  oauthJwksUri: env.OAUTH_JWKS_URI,
  oauthAllowedSubjects: env.OAUTH_ALLOWED_SUBJECTS,
  oauthResourceUrl:
    env.OAUTH_RESOURCE_URL !== undefined
      ? validateOAuthResourceUrl(env.OAUTH_RESOURCE_URL, {
          allowLoopbackHttp: env.NODE_ENV !== "production",
        })
      : undefined,
  obsidianApiKey: env.OBSIDIAN_API_KEY,
  obsidianRuntimeMode: env.OBSIDIAN_RUNTIME_MODE,
  headlessMarkdownPlanFamilies: (env.OBSIDIAN_HEADLESS_MARKDOWN_PLAN_FAMILIES ?? "").split(",").map(value => value.trim()),
  headlessMarkdownApplyAllowedPathPrefixes: env.OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES,
  headlessMarkdownApplyFamilies: (env.OBSIDIAN_HEADLESS_MARKDOWN_APPLY_FAMILIES ?? "").split(",").map(value => value.trim()),
  headlessCreateProtection: env.OBSIDIAN_HEADLESS_CREATE_PROTECTION,
  headlessCreateStagingDirectory: env.OBSIDIAN_HEADLESS_CREATE_STAGING_DIRECTORY || undefined,
  headlessCreateSaveJournalDirectory: env.OBSIDIAN_HEADLESS_CREATE_SAVE_JOURNAL_DIR?.trim() || undefined,
  headlessReplaceVaultIdentity: env.OBSIDIAN_HEADLESS_REPLACE_VAULT_IDENTITY,
  headlessCreateSaveJournalModule: path.join(projectRoot, "plugins", "optimike-save-journal", "store.cjs"),
  headlessMarkdownPlanAllowedPaths: [...new Set((env.OBSIDIAN_HEADLESS_MARKDOWN_PLAN_ALLOWED_PATHS ?? "")
    .split(",").map(value => value.trim()).filter(value => value && value.split("/").every(part =>
      part && !part.startsWith(".") && !/[\\:\x00-\x1f]/u.test(part))))].sort(),
  obsidianHeadlessNoteStatProvenance: env.OBSIDIAN_RUNTIME_MODE.startsWith("headless-") &&
    env.OBSIDIAN_HEADLESS_NOTE_STAT_PROVENANCE,
  obsidianBaseUrl: env.OBSIDIAN_BASE_URL,
  obsidianVerifySsl: env.OBSIDIAN_VERIFY_SSL,
  obsidianCacheRefreshIntervalMin: env.OBSIDIAN_CACHE_REFRESH_INTERVAL_MIN,
  obsidianCacheEventsEnabled: env.OBSIDIAN_CACHE_EVENTS_ENABLED,
  obsidianEnableCache: env.OBSIDIAN_ENABLE_CACHE,
  obsidianHeadlessSearch: env.OBSIDIAN_HEADLESS_SEARCH === "true",
  obsidianHeadlessSearchIdleMs: Number(env.OBSIDIAN_HEADLESS_SEARCH_IDLE_SECONDS ?? 60) * 1000,
  obsidianHeadlessLexicalCacheMaxMb: Number(env.OBSIDIAN_HEADLESS_LEXICAL_CACHE_MAX_MB ?? 256),
  obsidianApiSearchTimeoutMs: env.OBSIDIAN_API_SEARCH_TIMEOUT_MS,
  obsidianCacheSource: env.OBSIDIAN_CACHE_SOURCE,
  obsidianHeadlessBasesTarget: env.OBSIDIAN_HEADLESS_BASES_TARGET === "true",
  obsidianHeadlessBasesSelection: env.OBSIDIAN_HEADLESS_BASES_SELECTION === "true",
  obsidianHeadlessBasesDeclared: env.OBSIDIAN_HEADLESS_BASES_DECLARED === "true",
  obsidianHeadlessLinkIndex: env.OBSIDIAN_HEADLESS_LINK_INDEX === "true",
  obsidianHeadlessDirectReads: env.OBSIDIAN_HEADLESS_DIRECT_READS === "true",
  obsidianHeadlessReadProvenance: env.OBSIDIAN_RUNTIME_MODE.startsWith("headless-") &&
    env.OBSIDIAN_HEADLESS_READ_PROVENANCE === "true",
  obsidianCacheConcurrency: env.OBSIDIAN_CACHE_CONCURRENCY,
  obsidianVaultExcludePatterns: [
    ...parseVaultExcludePatterns(env.OBSIDIAN_VAULT_EXCLUDE_PATTERNS),
    ...deniedFolders.excludePatterns,
  ],
  obsidianSharedCacheDbPath:
    env.OBSIDIAN_SHARED_CACHE_DB_PATH ||
    path.join(
      env.OBSIDIAN_VAULT ||
        env.SMART_ENV_DIR?.replace(/[/\\]\.smart-env(?:[/\\].*)?$/u, "") ||
        projectRoot,
      ".obsidian",
      "optimike-mcp",
      "shared-cache.sqlite",
    ),
  obsidianContentHotCacheLimit: env.OBSIDIAN_CONTENT_HOT_CACHE_LIMIT,
  obsidianStartupMaxRetries: env.OBSIDIAN_STARTUP_MAX_RETRIES,
  obsidianStartupRetryDelayMs: env.OBSIDIAN_STARTUP_RETRY_DELAY_MS,
  obsidianStartupBlocking: env.OBSIDIAN_STARTUP_BLOCKING,
  externalRootsFile: env.MCP_EXTERNAL_ROOTS_FILE,
  saveJournalDirectory: env.MCP_SAVE_JOURNAL_DIR?.trim() || undefined,
  saveJournalReaderModule: env.MCP_SAVE_JOURNAL_READER_MODULE?.trim() ||
    path.join(projectRoot, "plugins", "optimike-save-journal", "reader.cjs"),
  vaultInstructionsSource: env.MCP_VAULT_INSTRUCTIONS_SOURCE,
  vaultInstructionsMode: env.MCP_VAULT_INSTRUCTIONS,
  vaultInstructionsMinimumMode: env.MCP_VAULT_INSTRUCTIONS_MIN,
  vaultInstructionsHttpReaderScope: env.MCP_VAULT_INSTRUCTIONS_HTTP_READER_SCOPE,
  vaultInstructionsFiles: parseVaultInstructionFileNames(
    env.MCP_VAULT_INSTRUCTIONS_FILES,
  )!,
  // The names this server already treats as rules are protected with the listed ones: never one without the other.
  readOnlyFiles: env.OBSIDIAN_READ_ONLY_FILES.trim()
    ? [...new Set([
        ...parseVaultInstructionFileNames(env.OBSIDIAN_READ_ONLY_FILES)!,
        ...parseVaultInstructionFileNames(env.MCP_VAULT_INSTRUCTIONS_FILES)!,
      ])]
    : [],
  vaultInstructionsJournalPath:
    env.MCP_VAULT_INSTRUCTIONS_JOURNAL_PATH ||
    path.join(
      process.env.LOCALAPPDATA ||
        process.env.XDG_STATE_HOME ||
        path.join(os.homedir(), ".local", "state"),
      "optimike-obsidian-mcp",
      `vault-instructions-${noteReplaceProfileId}.sqlite`,
    ),
  vaultInstructionsVaultId: noteReplaceProfileId,
  assetFolder: env.MCP_ASSET_FOLDER,
  assetImportEnabled: env.MCP_ASSET_IMPORT_ENABLED,
  assetChatgptFileIngressEnabled: env.MCP_ASSET_CHATGPT_FILE_INGRESS_ENABLED,
  assetChatgptFileHosts: (env.MCP_ASSET_CHATGPT_FILE_HOSTS ?? "")
    .split(/[\r\n,]+/u)
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean),
  assetWebpQuality: env.MCP_ASSET_WEBP_QUALITY,
  externalMoveEnabled: env.MCP_EXTERNAL_MOVE_ENABLED,
  externalMoveProfileId: env.MCP_EXTERNAL_MOVE_PROFILE_ID,
  externalMoveJournalPath:
    env.MCP_EXTERNAL_MOVE_JOURNAL_PATH ||
    path.join(
      process.env.LOCALAPPDATA ||
        process.env.XDG_STATE_HOME ||
        path.join(os.homedir(), ".local", "state"),
      "optimike-obsidian-mcp",
      "external-moves.sqlite",
    ),
  obsidianNoteReplaceJournalPath:
    env.MCP_OBSIDIAN_NOTE_REPLACE_JOURNAL_PATH ||
    path.join(
      process.env.LOCALAPPDATA ||
        process.env.XDG_STATE_HOME ||
        path.join(os.homedir(), ".local", "state"),
      "optimike-obsidian-mcp",
      `obsidian-note-replace-${noteReplaceProfileId}.sqlite`,
    ),
  obsidianNoteReplaceExecutionLeaseMs:
    env.MCP_OBSIDIAN_NOTE_REPLACE_EXECUTION_LEASE_MS,
  obsidianPlannedRetentionMs: env.MCP_OBSIDIAN_PLANNED_RETENTION_DAYS * 24 * 60 * 60 * 1000,
  obsidianUndoRetentionDays: env.MCP_OBSIDIAN_UNDO_RETENTION_DAYS,
  obsidianUndoMaxBytes: env.MCP_OBSIDIAN_UNDO_MAX_MB * 1024 * 1024,
  obsidianBaseFormulaJournalPath:
    env.MCP_OBSIDIAN_BASE_FORMULA_JOURNAL_PATH ||
    path.join(
      process.env.LOCALAPPDATA ||
        process.env.XDG_STATE_HOME ||
        path.join(os.homedir(), ".local", "state"),
      "optimike-obsidian-mcp",
      `obsidian-base-formula-${noteReplaceProfileId}.sqlite`,
    ),
  obsidianCanvasJournalPath:
    env.MCP_OBSIDIAN_CANVAS_JOURNAL_PATH ||
    path.join(
      process.env.LOCALAPPDATA ||
        process.env.XDG_STATE_HOME ||
        path.join(os.homedir(), ".local", "state"),
      "optimike-obsidian-mcp",
      `obsidian-canvas-${noteReplaceProfileId}.sqlite`,
    ),
  mcpWriteMode:
    env.MCP_WRITE_MODE ||
    (env.OBSIDIAN_RUNTIME_MODE === "headless-guarded"
      ? "guarded"
      : env.OBSIDIAN_RUNTIME_MODE === "headless-filesystem"
        ? "guarded"
        : env.OBSIDIAN_RUNTIME_MODE === "headless-readonly"
          ? "readonly"
          : "full"),
  mcpGuardedMaxWriteChars: env.MCP_GUARDED_MAX_WRITE_CHARS,
  mcpGuardedMaxBatchOperations: env.MCP_GUARDED_MAX_BATCH_OPERATIONS,
  mcpProtectedFrontmatterKeys: env.MCP_PROTECTED_FRONTMATTER_KEYS.split(",")
    .map((key) => key.trim())
    .filter(Boolean),
  operonHeadlessReads: env.OBSIDIAN_HEADLESS_OPERON_READS === "true",
  operonTimeZone: env.OPERON_TIMEZONE || undefined,
  operonMutationsEnabled: env.OPERON_MUTATIONS_ENABLED,
  operonMutationAllowedPathPrefixes: splitListEntries(env.OPERON_MUTATION_ALLOWED_PATH_PREFIXES)
    .map((prefix) =>
      prefix
        .trim()
        .replace(/\\/gu, "/")
        .replace(/^\.\//u, "")
        .replace(/\/+$/u, ""),
    )
    .filter(Boolean),
  smartSearchMode: env.SMART_SEARCH_MODE,
  smartEnvDir: env.SMART_ENV_DIR,
  enableQueryEmbedding: env.ENABLE_QUERY_EMBEDDING,
  queryEmbedder: env.QUERY_EMBEDDER,
  queryEmbedderModel: env.QUERY_EMBEDDER_MODEL,
  queryEmbedderModelHint: env.QUERY_EMBEDDER_MODEL_HINT,
  ollamaBaseUrl: env.OLLAMA_BASE_URL,
  openaiApiKey: env.OPENAI_API_KEY,
  openaiBaseUrl: env.OPENAI_BASE_URL,
  openaiEmbeddingDimensions: env.OPENAI_EMBEDDING_DIMENSIONS,
  smartEnvCacheTtlMs: env.SMART_ENV_CACHE_TTL_MS,
  semanticSearchPrewarm: env.SEMANTIC_SEARCH_PREWARM,
  semanticSearchPrewarmText: env.SEMANTIC_SEARCH_PREWARM_TEXT,
  obsidianVaultPath: env.OBSIDIAN_VAULT,
  upstreamSyncHeartbeatFile: env.OBSIDIAN_SYNC_HEARTBEAT_FILE,
  upstreamSyncWriteMaxAgeSeconds: env.OBSIDIAN_SYNC_WRITE_MAX_AGE_SECONDS,
};

/**
 * Namespaces a durable external-move journal by backend/vault/root binding.
 * Reusing a base path across local profiles therefore cannot mix their plans.
 */
export function profileExternalMoveJournalPath(
  basePath: string,
  bindingFingerprint: string,
): string {
  if (basePath === ":memory:") return basePath;
  if (!/^[a-f0-9]{64}$/u.test(bindingFingerprint)) {
    throw new Error("External move binding fingerprint must be SHA-256.");
  }
  const parsed = path.parse(basePath);
  const extension = parsed.ext || ".sqlite";
  const stem = parsed.ext ? parsed.name : parsed.base;
  return path.join(
    parsed.dir,
    `${stem}.${bindingFingerprint.slice(0, 24)}${extension}`,
  );
}

/**
 * The configured logging level for the application.
 * Exported separately for convenience (e.g., logger initialization).
 * @type {string}
 */
export const logLevel = config.logLevel;

/**
 * The configured runtime environment for the application.
 * Exported separately for convenience.
 * @type {string}
 */
export const environment = config.environment;
