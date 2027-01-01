import fs from "node:fs";

/** Lets the installer stop the exact backend it owns, and nothing else. */
export function recordBackendProcess(file: string | undefined): void {
  if (!file) return;
  try {
    fs.writeFileSync(file, JSON.stringify({ pid: process.pid }), { mode: 0o600 });
  } catch {
    // The installer then finds the process through its port.
  }
}

/**
 * What became of this installation under an open AI session: removed by `uninstall`, or answering on another port.
 * An update never looks removed: the file is replaced whole, its absence counts when seen twice, and any other
 * trouble reading it says nothing.
 */
export function installationGone(port?: number, stateFile = process.env.MCP_INSTALL_STATE_FILE, again = false): "removed" | "moved" | undefined {
  if (!stateFile) return undefined;
  try {
    const state = JSON.parse(fs.readFileSync(stateFile, "utf8")) as { uninstalling?: unknown; backendPort?: unknown };
    if (state.uninstalling === true) return "removed";
    return port !== undefined && typeof state.backendPort === "number" && state.backendPort !== port ? "moved" : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
    if (again) return "removed";
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    return installationGone(port, stateFile, true);
  }
}

export class InstallationGoneError extends Error {
  constructor(what: "removed" | "moved") {
    super(what === "removed"
      ? "Optimike Obsidian MCP was uninstalled from this computer, so this request was not run. Ask the person to restart this AI application: its tools then leave the list."
      : "Optimike Obsidian MCP was installed again or moved to another port, so this request was not run. Ask the person to restart this AI application: it then finds the server.");
  }
}
