/**
 * What the AI starts. `launch.mjs`, written once in the install directory,
 * imports this module from the current version, so an update or a rollback
 * never edits an AI configuration again.
 */
import path from "node:path";
import { compileToolProfileNames } from "../mcp-server/toolProfiles.js";
import { startingClosedFolders } from "./closedFolders.js";
import { sha256 } from "./files.js";
import { readLocalRest } from "./localRest.js";
import { installRoot, serverEntryPath } from "./paths.js";
import { statePath, type InstallState } from "./state.js";

export const backendPidFile = (): string => path.join(installRoot(), "backend.json");

/**
 * The only tools of an installed server, whatever the address called or the environment of the AI application.
 * Older tools of the other profiles write without any switch in Obsidian; the shared server would still hold them.
 */
export const installedTools = (): readonly string[] =>
  compileToolProfileNames({
    profile: "standard",
    registrationMode: "live",
    availableStaticRequirements: ["vault-cache", "direct-vault-read", "save-journal"],
  });

export function serverEnvironment(state: InstallState): Record<string, string> {
  const rest = readLocalRest(state.vault);
  if (!rest?.key) {
    throw new Error(
      `Local REST API has no key yet for ${state.vault}. Open this vault in Obsidian, then restart the AI application.`,
    );
  }
  const root = installRoot();
  const closed = startingClosedFolders(state);
  return {
    OBSIDIAN_VAULT: state.vault,
    // Always set, and as a list: a comma may belong to a name.
    OBSIDIAN_DENIED_FOLDERS: closed.length > 0 ? JSON.stringify(closed) : "",
    OBSIDIAN_RUNTIME_MODE: "live",
    OBSIDIAN_BASE_URL: `http://127.0.0.1:${rest.port}`,
    OBSIDIAN_API_KEY: rest.key,
    OBSIDIAN_SHARED_CACHE_DB_PATH: path.join(root, "cache", `${sha256(state.vault).slice(0, 16)}.sqlite`),
    MCP_WRITE_MODE: state.writeMode,
    MCP_TOOL_PROFILE: "standard",
    MCP_TOOL_ALLOWLIST: installedTools().join(","),
    MCP_HTTP_HOST: "127.0.0.1",
    MCP_HTTP_PORT: String(state.backendPort),
    // A busy computer can take more than the default 20 seconds.
    MCP_PROXY_START_TIMEOUT_MS: "120000",
    MCP_BACKEND_ENTRY: serverEntryPath(),
    MCP_BACKEND_PID_FILE: backendPidFile(),
    MCP_INSTALL_STATE_FILE: statePath(),
    // Every AI application of this user shares one quota; 100 per 15 minutes stops a normal session.
    MCP_HTTP_IDENTITY_RATE_LIMIT_MAX: "1000",
  };
}

const ANOTHER_SERVER = ["NODE_ENV", "MCP_AUTH_MODE", "MCP_AUTH_SECRET_KEY", "MCP_AUTH_JWT_AUDIENCE", "OAUTH_ALLOWED_SUBJECTS"];

function enter(state: InstallState): void {
  // Some AI applications start servers with a reduced or redirected environment:
  // every client must reach the same journals and the same backend record.
  process.env[process.platform === "win32" ? "LOCALAPPDATA" : "XDG_STATE_HOME"] = state.stateBase;
  // Logs belong to the running version; a LOGS_DIR meant for another program stops the server.
  delete process.env.LOGS_DIR;
  // Meant for another server too: the relay has no token to give, so each of these only stops this one,
  // which answers on 127.0.0.1 alone. Other inherited settings stay.
  for (const name of ANOTHER_SERVER) delete process.env[name];
  Object.assign(process.env, serverEnvironment(state));
  // The server reads a .env file from its working directory: never the user's project.
  process.chdir(installRoot());
}

export async function launch(state: InstallState): Promise<void> {
  enter(state);
  await import("../stdio-proxy.js");
}

/** The state on disk wins over the environment of an AI session opened before an update or a write-mode change. */
export async function launchServer(state: InstallState): Promise<void> {
  enter(state);
  await import("../index.js");
}
