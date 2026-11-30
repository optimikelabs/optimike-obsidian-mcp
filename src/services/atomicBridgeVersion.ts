import { BaseErrorCode, McpError } from "../types-global/errors.js";

/** Only stable, well-formed bridge versions at or above the audited release qualify. */
function bridgeVersionAtLeast(version: unknown, minimumMinor: number, minimumPatch: number): boolean {
  if (typeof version !== "string") return false;
  const parts = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\+[0-9A-Za-z.-]+)?$/u.exec(version);
  if (!parts) return false;
  const [major, minor, patch] = parts.slice(1).map(Number);
  if (![major, minor, patch].every(Number.isSafeInteger)) return false;
  return major > 0 || minor > minimumMinor || (minor === minimumMinor && patch >= minimumPatch);
}

export function supportedAtomicBridgeVersion(version: unknown): boolean {
  return bridgeVersionAtLeast(version, 8, 4);
}

export function supportsNoteBomBridgeVersion(version: unknown): boolean {
  return bridgeVersionAtLeast(version, 10, 1);
}

export const NOTE_WRITE_BRIDGE_UPGRADE_REQUIRED = "note_write_bridge_upgrade_required";

export function requireNoteBomBridgeVersion(status: { plugin?: { version?: unknown } }): void {
  if (!supportsNoteBomBridgeVersion(status?.plugin?.version)) {
    throw new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, "Governed note writes require Atomic Write Bridge 0.10.1 or later.", {
      reasonCode: NOTE_WRITE_BRIDGE_UPGRADE_REQUIRED,
      mutationMayHaveApplied: false,
    });
  }
}

export function requireAtomicBridgeVersion<T extends { plugin?: { version?: unknown } }>(status: T): T {
  if (!supportedAtomicBridgeVersion(status?.plugin?.version)) {
    throw new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, "Atomic Write Bridge 0.8.4 or later is required.", { reasonCode: "atomic_bridge_version_unsupported" });
  }
  return status;
}
