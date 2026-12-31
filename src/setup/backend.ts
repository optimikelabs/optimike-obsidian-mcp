import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { readIfPresent } from "./files.js";
import { backendPidFile } from "./launch.js";
import { serverEntryPath } from "./paths.js";
import { portAnswers, portIsFree } from "./ports.js";
import { SetupStop } from "./report.js";

const run = promisify(execFile);

/** Not 3010: a server installed by hand keeps its usual port. */
export async function chooseBackendPort(): Promise<number> {
  for (let port = 3110; port < 3160; port += 1) if (await portIsFree(port)) return port;
  throw new SetupStop("NO_FREE_PORT", "No free local port was found between 3110 and 3160.", "Tell the user and stop.");
}

const output = async (command: string, args: string[]): Promise<string> => {
  try {
    return (await run(command, args, { windowsHide: true })).stdout.trim();
  } catch {
    return "";
  }
};
const powershell = (script: string): Promise<string> =>
  output(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), [
    "-NoProfile", "-NonInteractive", "-Command", script,
  ]);

async function commandLine(pid: number): Promise<string> {
  if (process.platform === "win32") return powershell(`(Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}').CommandLine`);
  if (process.platform === "linux") return readIfPresent(`/proc/${pid}/cmdline`)?.toString("utf8").replaceAll("\0", " ") ?? "";
  return output("/bin/ps", ["-o", "args=", "-p", String(pid)]);
}

async function listener(port: number): Promise<number> {
  const text =
    process.platform === "win32"
      ? await powershell(`(Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue).OwningProcess | Select-Object -First 1`)
      : await output(process.platform === "darwin" ? "/usr/sbin/lsof" : "lsof", ["-ti", `tcp:${port}`, "-sTCP:LISTEN"]);
  return Number(text.split(/\s/u)[0]);
}

/** Stops the server started from our own install directory. Any other process is left alone. */
export async function stopBackend(port: number): Promise<void> {
  if (!(await portAnswers(port))) return;
  let recorded = 0;
  try {
    recorded = Number((JSON.parse(readIfPresent(backendPidFile())?.toString("utf8") ?? "{}") as { pid?: number }).pid);
  } catch {
    // Ask the port instead.
  }
  for (const pid of [recorded, await listener(port)]) {
    if (!Number.isSafeInteger(pid) || pid <= 1) continue;
    const line = (await commandLine(pid)).toLowerCase();
    if (!line.includes(serverEntryPath().toLowerCase())) continue;
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // Already gone.
    }
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (!(await portAnswers(port))) {
        fs.rmSync(backendPidFile(), { force: true });
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw new SetupStop(
    "SERVER_STILL_RUNNING",
    `The previous server on port ${port} could not be identified or stopped safely.`,
    "Ask the user to restart the computer, then run the same command again. Do not kill processes yourself.",
    3,
  );
}
