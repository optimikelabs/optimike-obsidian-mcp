import { BaseErrorCode, McpError } from "../types-global/errors.js";

export function canonicalTimeZone(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  try { return new Intl.DateTimeFormat("en", { timeZone: value.trim() }).resolvedOptions().timeZone; }
  catch { return undefined; }
}

let warnedLegacy = false;

export function vaultTimeZone(
  primary = process.env.OPTIMIKE_VAULT_TIMEZONE,
  legacy = process.env.OPERON_TIMEZONE,
): string | undefined {
  const zone = canonicalTimeZone(primary);
  const old = canonicalTimeZone(legacy);
  if ((primary?.trim() && !zone) || (legacy?.trim() && !old) || (zone && old && zone !== old)) {
    throw new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, "The vault time zone is invalid or its settings disagree.",
      { reasonCode: "vault_timezone_conflict" });
  }
  if (old && !warnedLegacy) {
    warnedLegacy = true;
    process.emitWarning("OPERON_TIMEZONE is deprecated. Configure OPTIMIKE_VAULT_TIMEZONE for the vault.", {
      code: "OPTIMIKE_LEGACY_VAULT_TIMEZONE",
    });
  }
  return zone ?? old;
}
