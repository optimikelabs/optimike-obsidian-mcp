import fs from "node:fs";
import path from "node:path";
import { PACKAGE_NAME, stateBase } from "./paths.js";
import { EXIT, SetupStop } from "./report.js";

export function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** No run lasts this long: an older lock belongs to a stopped run whose process number was reused. */
const STALE_MS = 30 * 60_000;

/** One run at a time: an AI whose terminal gave up may start a second one while the first still works. */
export async function withSetupLock<T>(run: () => Promise<T>): Promise<T> {
  // Outside the install directory, which uninstall deletes.
  const file = path.join(stateBase(), PACKAGE_NAME, "setup.lock");
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.writeFileSync(file, String(process.pid), { flag: "wx", mode: 0o600 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const age = Date.now() - (fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0);
      const owner = Number(fs.existsSync(file) ? fs.readFileSync(file, "utf8") : 0);
      // An empty file may be a run that is just starting.
      if (attempt > 2 || (age < STALE_MS && (owner > 0 ? processIsAlive(owner) : age < 5000))) {
        throw new SetupStop("ALREADY_RUNNING", "Another run of this command is still working.", "Wait two minutes for it to end, then run the same command again. Do not stop it.", EXIT.needsAction);
      }
      fs.rmSync(file, { force: true });
    }
  }
  try {
    return await run();
  } finally {
    fs.rmSync(file, { force: true });
  }
}
