#!/usr/bin/env node

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

const sentinel = "P0-CONFIG-PRIVATE-MARKER-4f71";
const baseEnv = {
  ...process.env,
  OBSIDIAN_RUNTIME_MODE: "headless-readonly",
  OBSIDIAN_VAULT: process.cwd(),
  OBSIDIAN_CACHE_SOURCE: "filesystem",
  OBSIDIAN_ENABLE_CACHE: "false",
  MCP_WRITE_MODE: "readonly",
  SEMANTIC_SEARCH_PREWARM: "false",
  MCP_TRUST_PROXY: "false",
  MCP_TRUSTED_PROXIES: "",
};

function importWithEnvironment(modulePath, overrides, expectedMessage) {
  const env = { ...baseEnv, ...overrides };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[key];
  }
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `await import(${JSON.stringify(modulePath)})`,
    ],
    {
      cwd: process.cwd(),
      env,
      encoding: "utf8",
    },
  );
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  assert.notEqual(result.status, 0, `${modulePath} must reject invalid config`);
  assert.match(output, expectedMessage);
  assert.doesNotMatch(output, new RegExp(sentinel, "u"));
  return output;
}

const protectionModule = "./dist/mcp-server/transports/httpProtection.js";
for (const invalidEnvironment of [
  { MCP_TRUSTED_PROXIES: sentinel },
  { MCP_TRUST_PROXY: sentinel },
  { MCP_HTTP_LOOPBACK_POLICY: sentinel },
  { MCP_HTTP_PREAUTH_RATE_LIMIT_MAX: sentinel },
  { MCP_HTTP_IDENTITY_HASH_KEY: sentinel },
  { MCP_AUTH_REQUIRED_SCOPES: `${sentinel} invalid!scope` },
  { MCP_AUTH_REQUIRED_SCOPES: "   " },
  { MCP_AUTH_REQUIRED_SCOPES: "dev-scope" },
]) {
  importWithEnvironment(
    protectionModule,
    invalidEnvironment,
    /Invalid HTTP protection configuration\./u,
  );
}

importWithEnvironment(
  "./dist/mcp-server/transports/httpObservability.js",
  { MCP_OBSERVABILITY_STALE_AFTER_MS: sentinel },
  /Invalid HTTP observability configuration\./u,
);

importWithEnvironment(
  "./dist/config/index.js",
  { OAUTH_RESOURCE_URL: `http://example.com/${sentinel}` },
  /Invalid environment configuration\./u,
);

importWithEnvironment(
  "./dist/config/index.js",
  { MCP_HTTP_CHATGPT_RESULT_COMPAT: sentinel },
  /http_chatgpt_result_compat_invalid:/u,
);

importWithEnvironment(
  "./dist/config/index.js",
  { MCP_VAULT_INSTRUCTIONS_HTTP_READER_SCOPE: sentinel },
  /vault_instructions_http_reader_scope_invalid:/u,
);

importWithEnvironment(
  "./dist/config/index.js",
  {
    MCP_AUTH_MODE: "oauth",
    OAUTH_RESOURCE_URL: "https://mcp.example.com/mcp",
    OAUTH_ISSUER_URL: `http://idp.example.com/${sentinel}`,
  },
  /Invalid environment configuration\./u,
);

for (const invalidJwtAudience of [
  { MCP_AUTH_JWT_AUDIENCE: "   " },
  { MCP_AUTH_JWT_AUDIENCE: `group ${sentinel}` },
  { MCP_AUTH_JWT_AUDIENCE: `${sentinel}\nline` },
  { MCP_AUTH_JWT_AUDIENCE: `${sentinel}\u0085nextline` },
  { MCP_AUTH_JWT_AUDIENCE: `${sentinel}${"a".repeat(512)}` },
]) {
  importWithEnvironment(
    "./dist/config/index.js",
    invalidJwtAudience,
    /jwt_audience_invalid:/u,
  );
}

const jwtAudienceMissingSecretOutput = importWithEnvironment(
  "./dist/mcp-server/transports/auth/strategies/jwt/jwtMiddleware.js",
  {
    NODE_ENV: "development",
    MCP_TRANSPORT_TYPE: "http",
    MCP_AUTH_MODE: "jwt",
    MCP_AUTH_JWT_AUDIENCE: `urn:optimike-mcp:${sentinel}`,
    MCP_AUTH_SECRET_KEY: undefined,
  },
  /MCP_AUTH_SECRET_KEY must be set when MCP_AUTH_JWT_AUDIENCE is configured\./u,
);
assert.doesNotMatch(
  jwtAudienceMissingSecretOutput,
  /shared development identity/u,
);

console.log("HTTP startup configuration errors are value-free.");
