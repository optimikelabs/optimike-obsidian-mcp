/**
 * @fileoverview RFC 9728 OAuth 2.0 Protected Resource Metadata helpers and
 * RFC 6750 / RFC 9728 WWW-Authenticate challenge formatting.
 *
 * Pure module with no runtime config side effects so it can be imported during
 * startup environment validation without circular dependencies.
 *
 * @module src/mcp-server/transports/auth/strategies/oauth/protectedResourceMetadata
 */

export const OAUTH_PROTECTED_RESOURCE_WELL_KNOWN_PATH =
  "/.well-known/oauth-protected-resource" as const;

export const OAUTH_PROTECTED_RESOURCE_MCP_WELL_KNOWN_PATH =
  "/.well-known/oauth-protected-resource/mcp" as const;

export type OAuthChallengeErrorCode = "invalid_token" | "insufficient_scope";

export type ProtectedResourceMetadata = {
  resource: string;
  authorization_servers: [string];
  bearer_methods_supported: ["header"];
  scopes_supported?: string[];
};

const MAX_OAUTH_URL_LENGTH = 2048;
const FORBIDDEN_URL_CHARS = /[\x00-\x1f\x7f\s"\\]/u;
const SAFE_RESOURCE_PATH_SEGMENT = /^[A-Za-z0-9._~-]+$/u;
const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

function isLoopbackHostname(hostname: string): boolean {
  return LOOPBACK_HOSTNAMES.has(hostname.toLowerCase());
}

function validateStrictOAuthUrl(
  raw: string,
  settingName: "OAUTH_RESOURCE_URL" | "OAUTH_ISSUER_URL",
  options: {
    allowLoopbackHttp?: boolean;
    strictResourcePath?: boolean;
    preserveRaw?: boolean;
  } = {},
): string {
  const invalid = () => new Error(`Invalid ${settingName} configuration.`);

  if (
    typeof raw !== "string" ||
    raw.length === 0 ||
    raw.length > MAX_OAUTH_URL_LENGTH ||
    raw !== raw.trim() ||
    FORBIDDEN_URL_CHARS.test(raw) ||
    raw.includes("#") ||
    raw.includes("?")
  ) {
    throw invalid();
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw invalid();
  }

  if (
    !raw.toLowerCase().startsWith(`${parsed.protocol}//`) ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.hash !== "" ||
    parsed.search !== "" ||
    !parsed.hostname
  ) {
    throw invalid();
  }

  const isHttps = parsed.protocol === "https:";
  const isAllowedLoopbackHttp =
    parsed.protocol === "http:" &&
    options.allowLoopbackHttp === true &&
    isLoopbackHostname(parsed.hostname);

  if (!isHttps && !isAllowedLoopbackHttp) {
    throw invalid();
  }

  const afterScheme = raw.slice(parsed.protocol.length + 2);
  const slashIndex = afterScheme.indexOf("/");
  const authority =
    slashIndex === -1 ? afterScheme : afterScheme.slice(0, slashIndex);
  if (authority.includes("@")) {
    throw invalid();
  }
  if (slashIndex !== -1) {
    const rawPath = afterScheme.slice(slashIndex);
    if (rawPath.includes("//") || rawPath !== parsed.pathname) {
      throw invalid();
    }
    if (options.strictResourcePath && rawPath !== "/") {
      if (rawPath.endsWith("/")) {
        throw invalid();
      }
      for (const segment of rawPath.slice(1).split("/")) {
        if (
          !SAFE_RESOURCE_PATH_SEGMENT.test(segment) ||
          segment === "." ||
          segment === ".."
        ) {
          throw invalid();
        }
      }
    }
  }

  if (options.preserveRaw) {
    return raw;
  }
  if (parsed.pathname === "/" && !raw.endsWith("/")) {
    return parsed.origin;
  }
  return `${parsed.origin}${parsed.pathname}`;
}

/**
 * Strictly validates an RFC 9728 protected resource identifier URL.
 *
 * Rules:
 * - Non-empty string, no leading/trailing whitespace, control characters,
 *   double quotes, or backslashes (safe for quoted-string header emission).
 * - `https://` scheme; `http://` is accepted only for loopback hosts
 *   (`localhost`, `127.0.0.1`, `[::1]`) when `allowLoopbackHttp` is true.
 * - No credentials, no query string, no fragment, no non-root trailing slash,
 *   and every path segment must match `^[A-Za-z0-9._~-]+$` (rejecting Hono
 *   routing syntax such as `:` and `*` as well as dot-segments).
 */
export function validateOAuthResourceUrl(
  raw: string,
  options: { allowLoopbackHttp?: boolean } = {},
): string {
  return validateStrictOAuthUrl(raw, "OAUTH_RESOURCE_URL", {
    ...options,
    strictResourcePath: true,
  });
}

/**
 * Strictly validates an OAuth 2.0 / OIDC issuer identifier URL when advertised
 * through RFC 9728 Protected Resource Metadata, preserving the exact configured
 * string (including hostname case and explicit default port) for exact `iss`
 * claim matching and metadata publication.
 *
 * Rules:
 * - Non-empty string, no leading/trailing whitespace, control characters,
 *   double quotes, or backslashes.
 * - `https://` scheme; `http://` is accepted only for loopback hosts
 *   (`localhost`, `127.0.0.1`, `[::1]`) when `allowLoopbackHttp` is true.
 * - No credentials, no query string, no fragment, and no non-canonical or
 *   dot-segment paths.
 */
export function validateOAuthIssuerUrl(
  raw: string,
  options: { allowLoopbackHttp?: boolean } = {},
): string {
  return validateStrictOAuthUrl(raw, "OAUTH_ISSUER_URL", {
    ...options,
    strictResourcePath: false,
    preserveRaw: true,
  });
}

/**
 * Computes the RFC 9728 Section 3.1 well-known metadata path for a validated
 * resource URL.
 */
export function protectedResourceMetadataPath(resourceUrl: string): string {
  const parsed = new URL(resourceUrl);
  const strippedPath = parsed.pathname.replace(/\/+$/u, "");
  return strippedPath
    ? `${OAUTH_PROTECTED_RESOURCE_WELL_KNOWN_PATH}${strippedPath}`
    : OAUTH_PROTECTED_RESOURCE_WELL_KNOWN_PATH;
}

/**
 * Computes the full RFC 9728 protected resource metadata URL advertised in
 * `WWW-Authenticate: Bearer resource_metadata="..."`.
 */
export function protectedResourceMetadataUrl(resourceUrl: string): string {
  const parsed = new URL(resourceUrl);
  return `${parsed.origin}${protectedResourceMetadataPath(resourceUrl)}`;
}

/**
 * Returns the deduplicated read-only well-known route paths to expose when
 * RFC 9728 metadata is active: root, `/mcp`, and the resource-specific path
 * when configured with another path suffix (for example `/mcp/operational`).
 */
export function protectedResourceMetadataRoutePaths(
  resourceUrl: string,
): readonly string[] {
  return [
    ...new Set<string>([
      OAUTH_PROTECTED_RESOURCE_WELL_KNOWN_PATH,
      OAUTH_PROTECTED_RESOURCE_MCP_WELL_KNOWN_PATH,
      protectedResourceMetadataPath(resourceUrl),
    ]),
  ];
}

/**
 * Builds the public RFC 9728 Protected Resource Metadata document.
 * Contains only standardized public OAuth discovery fields.
 */
export function buildProtectedResourceMetadata(input: {
  resourceUrl: string;
  issuerUrl: string;
  requiredScopes?: readonly string[];
  allowLoopbackHttp?: boolean;
}): ProtectedResourceMetadata {
  const resource = validateOAuthResourceUrl(input.resourceUrl, {
    allowLoopbackHttp: input.allowLoopbackHttp,
  });
  const issuer = validateOAuthIssuerUrl(input.issuerUrl, {
    allowLoopbackHttp: input.allowLoopbackHttp,
  });
  const metadata: ProtectedResourceMetadata = {
    resource,
    authorization_servers: [issuer],
    bearer_methods_supported: ["header"],
  };
  if (input.requiredScopes && input.requiredScopes.length > 0) {
    metadata.scopes_supported = [...input.requiredScopes];
  }
  return metadata;
}

/**
 * Formats an RFC 6750 / RFC 9728 `WWW-Authenticate` Bearer challenge header
 * without echoing caller input, secrets, or internal paths. RFC 6750 section 3
 * requires at least one parameter, hence the neutral realm when no other applies.
 */
export function buildOAuthWwwAuthenticateHeader(input: {
  resourceUrl?: string;
  error?: OAuthChallengeErrorCode;
}): string {
  const params: string[] = [];
  if (input.resourceUrl) {
    params.push(
      `resource_metadata="${protectedResourceMetadataUrl(input.resourceUrl)}"`,
    );
  }
  if (input.error) {
    params.push(`error="${input.error}"`);
  }
  return `Bearer ${params.join(", ") || 'realm="mcp"'}`;
}
