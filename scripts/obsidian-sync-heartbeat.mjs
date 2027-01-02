import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, opendir, readFile, realpath, rename, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { promisify } from "node:util";
import { jsonLine, writeSynced } from "./semantic-index/generation.mjs";
import { syncVaultBinding } from "../dist/services/syncVaultBinding.js";
import { keepCursor, serverCopyRefusal } from "./obsidian-sync-server-copy.mjs";

async function main() {
  const { values } = parseArgs({ options: {
    vault: { type: "string" },
    heartbeat: { type: "string" },
    "ob-cli": { type: "string" },
    "timeout-seconds": { type: "string", default: "300" },
    "accept-vault-root": { type: "boolean", default: false },
    "server-copy": { type: "boolean", default: false },
    "max-changes": { type: "string" },
    "max-new-files": { type: "string" },
    "accept-changes": { type: "string" },
    "fresh-copy": { type: "boolean" },
  } });
  if (![values.vault, values.heartbeat, values["ob-cli"]].every(value => value && path.isAbsolute(value))) {
    throw Error("Pass absolute paths with --vault, --heartbeat, and --ob-cli");
  }
  const timeout = Number(values["timeout-seconds"]);
  if (!/^\d+$/u.test(values["timeout-seconds"]) || timeout < 1 || timeout > 86_400) {
    throw Error("--timeout-seconds must be an integer from 1 to 86400");
  }
  const copyOptions = ["max-changes", "max-new-files", "accept-changes", "fresh-copy"].filter(name => values[name] !== undefined);
  if (copyOptions.length && !values["server-copy"]) throw Error("--" + copyOptions.join(" and --") + " need --server-copy");
  const [limit, newLimit, accepted] = [values["max-changes"] ?? "5", values["max-new-files"] ?? "50", values["accept-changes"] ?? "0"].map(value => {
    if (!/^\d{1,6}$/u.test(value)) throw Error("--max-changes, --max-new-files and --accept-changes must be whole numbers");
    return Number(value);
  });
  const vault = await realpath(values.vault);
  const vaultBinding = await syncVaultBinding(vault);
  // Creation time tells a recreated folder from one that reuses its inode; 0 means unsupported.
  const { dev, ino, birthtimeNs } = await stat(vault, { bigint: true });
  const vaultRoot = createHash("sha256").update([dev, ino, ...birthtimeNs ? [birthtimeNs] : []].join(":")).digest("hex");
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
      const { vaultId, vaultPath, syncMode, configDir, excludedFolders, conflictStrategy, fileTypes, configs } = JSON.parse(stdout);
      if (typeof vaultId !== "string" || !/^[a-f0-9]{32}$/iu.test(vaultId) ||
          typeof vaultPath !== "string" || !path.isAbsolute(vaultPath) ||
          path.relative(vault, await realpath(vaultPath)) !== "" ||
          !["bidirectional", "pull-only"].includes(syncMode) || typeof configDir !== "string") return null;
      return { vaultId, syncMode, configDir, conflictStrategy, fileTypes, configs,
        excluded: Array.isArray(excludedFolders) ? excludedFolders : [], binding: createHash("sha256").update(JSON.stringify({ vaultBinding, vaultId, syncMode, configDir })).digest("hex") };
    } catch { return null; }
  };
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(timeout * 1000)]);
  const client = await inspect(signal);
  const clientBinding = client?.binding ?? null;
  let lastSuccessfulPull = null;
  // Root identity at the last successful pass, carried by every later receipt.
  let lastRoot = null;
  // ob met a conflict it settles by sending this copy's version over the other one, which it now holds as received.
  // Every later receipt says so, until a pass from a fresh copy succeeds.
  let conflictStopped = false;
  try {
    const previous = JSON.parse(await readFile(filename, "utf8"));
    if (previous.version === 3 && previous.vaultBinding === vaultBinding) {
      if (typeof previous.vaultRoot === "string") lastRoot = previous.vaultRoot;
      conflictStopped = previous.conflictStopped === true;
      if (previous.clientBinding === clientBinding) lastSuccessfulPull = previous.lastSuccessfulPull ?? null;
    }
  } catch {
    // A missing or invalid prior receipt leaves freshness unknown.
  }
  async function publish(state, heartbeatAt, refusal) {
    const pending = path.join(directory, ".sync-heartbeat-" + randomUUID());
    try {
      await writeSynced(pending, jsonLine({ version: 3, vaultBinding, clientBinding, vaultRoot: lastRoot, heartbeatAt, state, lastSuccessfulPull, ...conflictStopped && { conflictStopped }, ...refusal && { refusal } }));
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
  const rootChanged = lastRoot && lastRoot !== vaultRoot && !values["accept-vault-root"];
  // Only a bidirectional pass sends anything: pull-only keeps the ordinary guard.
  const serverCopy = values["server-copy"] && client.syncMode === "bidirectional";
  let refusal, detail;
  const fresh = values["fresh-copy"];
  if (values["server-copy"] && conflictStopped && !fresh) {
    refusal = "server_copy_conflict_stopped";
  } else if (fresh && !serverCopy) {
    [refusal, detail] = ["server_copy_not_fresh", "the sync mode is not bidirectional"];
  } else if (serverCopy) {
    // The server writes only while the receipt is "ok": stop it before the copy is read.
    await publish("running", startedAt);
    ({ refusal, detail } = rootChanged ? { refusal: "vault_root_changed" }
      : await serverCopyRefusal(vault, stateDirectory(client.vaultId), client, { limit, newLimit, accepted, fresh })
        .catch(error => error.refusal ? { refusal: error.refusal }
          : { refusal: UNREADABLE.includes(error.code) ? "vault_unreadable" : "sync_state_unknown", detail: cause(error) }) ?? {});
  } else {
    refusal = await guardRefusal(vault, client, rootChanged).catch(error => {
      detail = cause(error);
      return error.vaultUnreadable ? "vault_unreadable" : "sync_state_unknown";
    });
  }
  if (refusal) {
    await publish("error", startedAt, refusal);
    throw Error("Sync pass refused: " + refusal + (detail ? " (" + detail + ")" : ""));
  }
  await publish("running", startedAt);
  const stop = () => controller.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  let exitCode;
  let stopped;
  // ob can also exit with 0 when a signal stops it early: only "Fully synced" says that a pass is complete, and a
  // signal cancels it for good, whatever comes before or after.
  let complete = values["server-copy"] ? undefined : true;
  try {
    exitCode = await new Promise(resolve => {
      const child = spawn(process.execPath, [cli, "sync", "--path", vault], {
        stdio: ["ignore", ...Array(2).fill(values["server-copy"] ? "pipe" : "ignore")], windowsHide: true, signal, killSignal: "SIGKILL",
      });
      let failed = false;
      const stopConflict = () => {
        conflictStopped = true;
        stopped = "server_copy_conflict_stopped";
        child.kill("SIGKILL");
      };
      const announced = new Set();
      let sending;
      for (const output of [child.stdout, child.stderr]) {
        let line = "";
        output?.setEncoding("latin1").on("data", chunk => {
          line += chunk;
          // ob names each remote deletion just before it sends it, and a server copy expects none.
          if (/^Deleting remote (?:file|folder)/mu.test(line)) {
            stopped ??= "server_copy_deletion_stopped";
            child.kill("SIGKILL");
          }
          // It could not read one of two versions, or keeps this one without a conflict copy: it sends it next.
          if (/^(?:Merge failed|Rejected server change)/mu.test(line)) stopConflict();
          // It sends a file that also changed elsewhere since the pass began: it drops that version, or could not keep
          // both. A change it has applied, or kept as a conflict copy, is never followed by an upload of the same file.
          for (const whole of line.split("\n").slice(0, -1)) {
            const [, push, sent, done] = /^(?:Push: (.+) \((?:updated|deleted)\)|Uploading file (.+)|Upload complete (.+))$/u.exec(whole) ?? [];
            if (push) announced.add(push);
            if (sent || done) sending = sent;
            if (announced.has(sending)) stopConflict();
          }
          if (/^Fully synced\n/mu.test(line)) complete ??= true;
          if (/^Received signal to shut down/mu.test(line)) complete = false;
          line = line.slice(line.lastIndexOf("\n") + 1);
        });
      }
      child.on("error", () => { failed = true; });
      child.once("close", code => resolve(failed || stopped || !complete || signal.aborted ? null : code));
    });
    if (exitCode === 0 && (await inspect(signal))?.binding !== clientBinding) exitCode = null;
    if (exitCode === 0 && serverCopy) await keepCursor(stateDirectory(client.vaultId)).catch(() => { exitCode = null; });
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
  const completedAt = new Date().toISOString();
  if (exitCode === 0) {
    lastSuccessfulPull = { startedAt, completedAt };
    lastRoot = vaultRoot;
    if (fresh) conflictStopped = false;
  }
  await publish(exitCode === 0 ? "ok" : "error", completedAt, stopped);
  if (stopped) throw Error("Sync pass stopped: " + stopped);
  if (exitCode !== 0) throw Error("Obsidian Sync did not complete successfully");
}

const UNREADABLE = ["EACCES", "EPERM", "EIO"];

// What failed, for the log, by code only: a message can hold a path or a title.
function cause({ name, code, errcode, details }) {
  return [details?.reasonCode ?? code ?? name, details?.cause ?? errcode].filter(part => part !== undefined).join(" ");
}

// The state location of obsidian-headless 0.0.14, under the environment it inherits.
function stateDirectory(vaultId) {
  const home = process.platform === "linux"
    ? path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "obsidian-headless")
    : path.join(os.homedir(), ".obsidian-headless");
  return path.join(home, "sync", vaultId);
}

// Refuse a pass that obsidian-headless 0.0.14 could turn into remote deletions:
// it deletes on the server every file its state lists that is missing on disk.
async function guardRefusal(vault, { vaultId, excluded }, rootChanged) {
  if (rootChanged) return "vault_root_changed";
  // Only a failure to read the vault itself is vault_unreadable; any other is sync_state_unknown.
  const unreadable = error => { throw Object.assign(error, { vaultUnreadable: UNREADABLE.includes(error.code) }); };
  const state = stateDirectory(vaultId);
  if (!existsSync(path.join(state, "config.json"))) {
    for await (const entry of await opendir(vault).catch(unreadable)) if (!entry.name.startsWith(".")) return null;
    return "sync_state_unknown";
  }
  if (!existsSync(path.join(state, "state.db"))) return null;
  // Sample listed notes that 0.0.14 always syncs (data is JSON.stringify of the
  // server record, deleted flag included; cli.js l. 142) and check they are on disk.
  let database;
  const sample = [];
  try {
    database = new DatabaseSync(path.join(state, "state.db"), { readOnly: true });
    // An earlier ob that closes the state holds it for a moment.
    database.exec("PRAGMA busy_timeout = 2000");
    for (const { path: file } of database.prepare(`SELECT path FROM server_files WHERE json_valid(data)
      AND json_extract(data, '$.deleted') IS NOT 1 AND path NOT LIKE '.%'
      AND (path LIKE '%.md' OR path LIKE '%.canvas' OR path LIKE '%.base') ORDER BY random()`).iterate()) {
      if (!excluded.some(folder => file.startsWith(folder + "/")) && sample.push(file) >= 64) break;
    }
  } finally {
    database?.close();
  }
  let missing = 0;
  for (const file of sample) {
    await lstat(path.join(vault, ...file.split("/")))
      .catch(error => ["ENOENT", "ENOTDIR"].includes(error.code) ? missing++ : unreadable(error));
  }
  return sample.length && 2 * missing >= sample.length ? "vault_missing_synced_files" : null;
}

main().catch(error => {
  console.error("Sync heartbeat:", error.code ?? error.message);
  process.exitCode = 1;
});
