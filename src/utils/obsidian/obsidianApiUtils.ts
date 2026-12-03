/**
 * @module ObsidianApiUtils
 * @description
 * Internal utilities for the Obsidian REST API service.
 */

/**
 * The path every Local REST vault request starts from: surrounding
 * whitespace (String.prototype.trim) and then leading and trailing slashes
 * removed. Shared with the direct reader, which must look up the same path.
 */
export function prepareVaultPath(filePath: string): string {
  return filePath.trim().replace(/^\/+|\/+$/g, "");
}

/**
 * Encodes a vault-relative file path correctly for API URLs.
 * Ensures path separators '/' are not encoded, but individual components are.
 * Handles leading slashes correctly.
 *
 * @param filePath - The raw vault-relative file path (e.g., "/Notes/My File.md" or "Notes/My File.md").
 * @returns The URL-encoded path suitable for appending to `/vault`.
 */
export function encodeVaultPath(filePath: string): string {
  // 1. Trim whitespace and remove any leading/trailing slashes for consistent processing.
  const trimmedPath = prepareVaultPath(filePath);

  // 2. If the original path was just '/' or empty, return an empty string (represents root for files).
  if (trimmedPath === "") {
    // For file operations, the API expects /vault/filename.md at the root,
    // so an empty encoded path segment is correct here.
    // For listFiles, we handle the root case separately.
    return "";
  }

  // 3. Split into components, encode each component, then rejoin with literal '/'.
  const encodedComponents = trimmedPath.split("/").map(encodeURIComponent);
  const encodedPath = encodedComponents.join("/");

  // 4. Prepend the leading slash.
  return `/${encodedPath}`;
}

/**
 * The decoded vault path Local REST looks up for a file request to
 * `/vault${encodeVaultPath(filePath)}`. encodeURIComponent keeps "." and "..",
 * so the HTTP client's URL parser resolves those segments; Local REST then
 * decodes each segment and drops one trailing slash. Returns "" for the vault
 * root (Local REST answers with a listing), and undefined for a request that
 * no longer reaches the `/vault/` route.
 */
export function localRestVaultLookupPath(filePath: string): string | undefined {
  const { pathname } = new URL(`/vault${encodeVaultPath(filePath)}`, "http://127.0.0.1");
  if (!pathname.startsWith("/vault/")) return undefined;
  const relative = pathname.slice("/vault/".length).split("/").map(decodeURIComponent).join("/");
  return relative.endsWith("/") ? relative.slice(0, -1) : relative;
}
