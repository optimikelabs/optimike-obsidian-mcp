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
