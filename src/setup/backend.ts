import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { readIfPresent, writeAtomic } from "./files.js";
import { backendPidFile } from "./launch.js";
import { installRoot, serverEntryPath } from "./paths.js";
import { portAnswers, portIsFree } from "./ports.js";
import { EXIT, SetupStop } from "./report.js";

const run = promisify(execFile);
export const SERVER_STILL_RUNNING = "SERVER_STILL_RUNNING";

/** Not 3010: a server installed by hand keeps its usual port. */
export async function chooseBackendPort(): Promise<number> {
  for (let port = 3110; port < 3160; port += 1) if (await portIsFree(port)) return port;
  throw new SetupStop("NO_FREE_PORT", "No free local port was found between 3110 and 3160.", "Tell the user and stop.");
}

const output = async (command: string, args: string[], env = process.env): Promise<string> => {
  try {
    return (await run(command, args, { windowsHide: true, env })).stdout.trim();
  } catch {
    return "";
  }
};
const powershell = (script: string): Promise<string> =>
  output(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), [
    // By default its output loses the accents of a path, and our own server is no longer recognized.
    "-NoProfile", "-NonInteractive", "-Command", `try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch {}; ${script}`,
  ]);

async function commandLine(pid: number): Promise<string> {
  if (process.platform === "win32") return powershell(`(Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}').CommandLine`);
  if (process.platform === "linux") return readIfPresent(`/proc/${pid}/cmdline`)?.toString("utf8").replaceAll("\0", " ") ?? "";
  // Without a UTF-8 locale, as in many AI applications, ps rewrites accented letters and hides our own path.
  return output("/bin/ps", ["-o", "args=", "-p", String(pid)], { ...process.env, LC_ALL: "en_US.UTF-8" });
}

async function listener(port: number): Promise<number> {
  const text =
    process.platform === "win32"
      ? await powershell(`(Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue).OwningProcess | Select-Object -First 1`)
      : await output(process.platform === "darwin" ? "/usr/sbin/lsof" : "lsof", ["-ti", `tcp:${port}`, "-sTCP:LISTEN"]);
  return Number(text.split(/\s/u)[0]);
}

const isOurs = async (pid: number): Promise<boolean | undefined> => {
  if (!Number.isSafeInteger(pid) || pid <= 1) return undefined;
  const line = await commandLine(pid);
  return line ? line.toLowerCase().includes(serverEntryPath().toLowerCase()) : undefined;
};

/** Another program took the port while our server was stopped: a new port is the only repair. */
export async function portTakenByAnother(port: number): Promise<boolean> {
  if (!(await portAnswers(port))) return false;
  // Asking the system which program listens takes seconds on Windows; our server says it at once.
  const alive = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(2000) })
    .then((response) => response.json() as Promise<{ endpoint?: string; transport?: string }>)
    .catch(() => undefined);
  return !(alive?.endpoint === "/mcp" && alive.transport === "streamable-http") && (await isOurs(await listener(port))) === false;
}

const recordedPid = (file: string): number => {
  try {
    return Number((JSON.parse(readIfPresent(file)?.toString("utf8") ?? "{}") as { pid?: number }).pid);
  } catch {
    return 0; // Ask the port instead.
  }
};
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};
/** The server already asked to stop, and not yet gone: the port no longer shows it. */
const stoppingFile = (): string => path.join(installRoot(), "backend-stopping.json");

/**
 * Stops the server started from our own install directory, and returns once its process is gone.
 * A closed port proves nothing: the server closes it first, then finishes what its clients asked.
 * On macOS and Linux it is asked once and never forced: a write may be in progress, and a second
 * request would cut it. Windows has no such request: there the process ends at once, and the journal
 * of the server is what tells, at its next start, whether a cut write was made.
 * Any other process is left alone.
 */
export async function stopBackend(port: number, seconds = 20): Promise<void> {
  const stopped = async (pid: number, ask: boolean): Promise<void> => {
    // Noted before the request: a run cut in between must not lose the process.
    writeAtomic(stoppingFile(), JSON.stringify({ pid }));
    if (ask) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        // Already gone.
      }
    }
    for (const end = Date.now() + seconds * 1000; alive(pid); ) {
      if (Date.now() > end) {
        throw new SetupStop(
          SERVER_STILL_RUNNING,
          `The previous server (process ${pid}) no longer accepts requests, but it is still running: an open AI application may be holding it.`,
          "Give the user this command, then ask them to quit every AI application that uses this server, the one of this conversation included, to run the command themselves in a terminal, and to reopen their applications afterwards. Do not kill processes yourself: a write may be in progress.",
          EXIT.needsAction,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    // A new server may have written its own record meanwhile.
    for (const file of [stoppingFile(), backendPidFile()]) if (recordedPid(file) === pid) fs.rmSync(file, { force: true });
  };

  const leaving = recordedPid(stoppingFile());
  // Still listening: noted, but never asked.
  if (leaving && alive(leaving) && (await isOurs(leaving))) await stopped(leaving, (await listener(port)) === leaving);
  else fs.rmSync(stoppingFile(), { force: true });
  if (!(await portAnswers(port))) {
    // Closing for another reason than this command: already asked, and still there.
    const closing = recordedPid(backendPidFile());
    if (closing && alive(closing) && (await isOurs(closing))) await stopped(closing, false);
    return;
  }
  for (const [index, find] of [() => recordedPid(backendPidFile()), () => listener(port)].entries()) {
    const pid = await find();
    const ours = await isOurs(pid);
    if (ours) return stopped(pid, true);
    // The port belongs to another program: nothing of ours is left to stop there.
    if (index === 1 && ours === false) return;
  }
  if (!(await portAnswers(port))) return;
  throw new SetupStop(
    SERVER_STILL_RUNNING,
    `The previous server on port ${port} could not be identified.`,
    "Ask the user to restart the computer, then run the same command again. Do not kill processes yourself.",
    EXIT.needsAction,
  );
}
