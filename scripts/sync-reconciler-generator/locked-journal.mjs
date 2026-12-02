import { fork } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

if (process.send && process.argv[2] === "--hold") {
  const db = new DatabaseSync(process.argv[3]);
  db.exec("BEGIN IMMEDIATE");
  process.once("disconnect", () => { db.exec("ROLLBACK"); db.close(); });
  process.send("locked");
}

export async function whileLocked(file, observe) {
  const child = fork(fileURLToPath(import.meta.url), ["--hold", file], { execArgv: [], stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const exit = once(child, "exit");
  const watchdog = setTimeout(() => child.kill(), 15_000);
  try {
    const ready = await Promise.race([once(child, "message"), exit]);
    if (ready[0] !== "locked") throw Error("SQLite lock holder exited before acquiring its lock");
    await observe();
  } finally {
    if (child.connected) child.disconnect();
    try {
      const [code] = await exit;
      if (code !== 0) throw Error("SQLite lock holder failed");
    } finally { clearTimeout(watchdog); }
  }
}
