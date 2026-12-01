import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFile, realpath, rename, rm } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { promisify } from "node:util";
import { jsonLine, writeSynced } from "./semantic-index/generation.mjs";
import { syncVaultBinding } from "../dist/services/syncVaultBinding.js";

async function main() {
  const { values } = parseArgs({ options: {
    vault: { type: "string" },
    heartbeat: { type: "string" },
    "ob-cli": { type: "string" },
    "timeout-seconds": { type: "string", default: "300" },
  } });
  if (![values.vault, values.heartbeat, values["ob-cli"]].every(value => value && path.isAbsolute(value))) {
    throw Error("Pass absolute paths with --vault, --heartbeat, and --ob-cli");
  }
  const timeout = Number(values["timeout-seconds"]);
  if (!/^\d+$/u.test(values["timeout-seconds"]) || timeout < 1 || timeout > 86_400) {
    throw Error("--timeout-seconds must be an integer from 1 to 86400");
  }
  const vault = await realpath(values.vault);
  const vaultBinding = await syncVaultBinding(vault);
  const cli = await realpath(values["ob-cli"]);
  const directory = await realpath(path.dirname(values.heartbeat));
  const filename = path.join(directory, path.basename(values.heartbeat));
  const relative = path.relative(vault, filename);
  if (!relative || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep))) {
    throw Error("The heartbeat must be outside the vault");
  }

  const inspect = async signal => {
    try {
      const { stdout } = await promisify(execFile)(process.execPath,
        [cli, "sync-status", "--path", vault, "--json"],
        { maxBuffer: 16 * 1024, windowsHide: true, signal });
      const { vaultId, vaultPath, syncMode, configDir } = JSON.parse(stdout);
      if (typeof vaultId !== "string" || !/^[a-f0-9]{32}$/iu.test(vaultId) ||
          typeof vaultPath !== "string" || !path.isAbsolute(vaultPath) ||
          path.relative(vault, await realpath(vaultPath)) !== "" ||
          !["bidirectional", "pull-only"].includes(syncMode) || typeof configDir !== "string") return null;
      return createHash("sha256").update(JSON.stringify({ vaultBinding, vaultId, syncMode, configDir })).digest("hex");
    } catch { return null; }
  };
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(timeout * 1000)]);
  const clientBinding = await inspect(signal);
  let lastSuccessfulPull = null;
  try {
    const previous = JSON.parse(await readFile(filename, "utf8"));
    if (previous.version === 3 && previous.vaultBinding === vaultBinding && previous.clientBinding === clientBinding)
      lastSuccessfulPull = previous.lastSuccessfulPull ?? null;
  } catch {
    // A missing or invalid prior receipt leaves freshness unknown.
  }
  async function publish(state, heartbeatAt) {
    const pending = path.join(directory, ".sync-heartbeat-" + randomUUID());
    try {
      await writeSynced(pending, jsonLine({ version: 3, vaultBinding, clientBinding, heartbeatAt, state, lastSuccessfulPull }));
      await rename(pending, filename);
    } finally {
      await rm(pending, { force: true });
    }
  }
  const startedAt = new Date().toISOString();
  if (!clientBinding) {
    await publish("error", startedAt);
    throw Error("The Sync client configuration does not bind to the served vault");
  }
  await publish("running", startedAt);
  const stop = () => controller.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  let exitCode;
  try {
    exitCode = await new Promise(resolve => {
      const child = spawn(process.execPath, [cli, "sync", "--path", vault], {
        stdio: "ignore", windowsHide: true, signal, killSignal: "SIGKILL",
      });
      let failed = false;
      child.on("error", () => { failed = true; });
      child.once("close", code => resolve(failed || signal.aborted ? null : code));
    });
    if (exitCode === 0 && await inspect(signal) !== clientBinding) exitCode = null;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
  const completedAt = new Date().toISOString();
  if (exitCode === 0) lastSuccessfulPull = { startedAt, completedAt };
  await publish(exitCode === 0 ? "ok" : "error", completedAt);
  if (exitCode !== 0) throw Error("Obsidian Sync did not complete successfully");
}

main().catch(error => {
  console.error("Sync heartbeat:", error.code ?? error.message);
  process.exitCode = 1;
});
