import type { AxiosError, AxiosResponse } from "axios";

/**
 * Closed, content-free reasons why Obsidian could not serve a call at all. Each
 * message says what a person can check; none quotes an address, a key or a path.
 * They say nothing about an earlier request of the same call, so they never
 * claim that nothing was written.
 */
export const OBSIDIAN_CONNECTION_MESSAGES = {
  // "Retry later." becomes "Follow nextAction." when this call may have written.
  local_rest_unreachable:
    "The server could not connect to Obsidian. Ask the person to check that Obsidian is open on this vault, that the Local REST API plugin is enabled, that its non-encrypted (HTTP) server is turned on in the plugin settings (it is off by default) if OBSIDIAN_BASE_URL starts with http://, and that OBSIDIAN_BASE_URL has the address and port shown there. Retry later.",
  local_rest_unauthorized:
    "Obsidian answered, but Local REST API refused the API key. Ask the person to copy the key from the Local REST API settings of the open vault into OBSIDIAN_API_KEY, then restart this MCP server.",
  bridge_unavailable:
    "Obsidian answered, but the Bridge plugin this tool needs did not. Ask the person to check that it is installed, enabled and up to date in Obsidian's community plugins: Atomic Write Bridge for notes, Canvases and new files, Bases Bridge for Bases, Operon Bridge for tasks. If Obsidian has just started, its plugins can take a few seconds to load.",
} as const;

export type ObsidianConnectionReason = keyof typeof OBSIDIAN_CONNECTION_MESSAGES;

export function isObsidianConnectionReason(value: unknown): value is ObsidianConnectionReason {
  return typeof value === "string" && Object.hasOwn(OBSIDIAN_CONNECTION_MESSAGES, value);
}

/**
 * The connection was never opened, so this request was not delivered. A reset, a
 * hang-up or a timeout is left out: the request may have reached Obsidian.
 */
const NOT_CONNECTED = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH"]);
const BRIDGE_ROUTE = /^\/(?:extensions|bases)(?:[/?]|$)/u;

/**
 * What a refusal of Local REST API itself means. It numbers its own refusals in
 * `errorCode`; a Bridge, a proxy or another program on this port does not.
 */
export function obsidianAnswerReason(
  { status, data, config }: Pick<AxiosResponse<unknown>, "status" | "data"> & { config?: { url?: string } },
): ObsidianConnectionReason | undefined {
  const fromLocalRest = data !== null && typeof data === "object" && "errorCode" in data && typeof data.errorCode === "number";
  if (!fromLocalRest) return undefined;
  if (status === 401) return "local_rest_unauthorized";
  return status === 404 && BRIDGE_ROUTE.test(config?.url ?? "") ? "bridge_unavailable" : undefined;
}

/** Why a raw request to Local REST API or a Bridge could not be served, if that is known. */
export function obsidianConnectionReason(error: unknown): ObsidianConnectionReason | undefined {
  const { isAxiosError, code, config, response } = (error ?? {}) as Partial<AxiosError<unknown>>;
  if (!isAxiosError) return undefined;
  if (response) return obsidianAnswerReason({ status: response.status, data: response.data, config });
  return code && NOT_CONNECTED.has(code) ? "local_rest_unreachable" : undefined;
}
