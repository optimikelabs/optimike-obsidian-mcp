import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import type { OperationDurability } from "./contract.js";

export type ObservationWrite = {
  id: string;
  status: OperationDurability;
  reason?: string;
};

export type ObservationBatch = { pull: string; observedAt: string; rows: ObservationWrite[] };

if (!parentPort) throw new Error("A durability worker port is required.");
const port = parentPort;
const db = new DatabaseSync(workerData.databasePath as string);
db.exec("PRAGMA busy_timeout=0; PRAGMA synchronous=FULL");
const write = db.prepare(`INSERT INTO obsidian_upstream_observations
  (operation_id, checked_pass_at, status, evidence_pass_at, present_passes, evicted_at, reason, degraded_at)
  SELECT operation_id, ?, ?, ?, ?, ?, ?, ? FROM obsidian_upstream_images WHERE operation_id = ?
  ON CONFLICT(operation_id) DO UPDATE SET
    checked_pass_at = excluded.checked_pass_at,
    status = excluded.status,
    evidence_pass_at = coalesce(excluded.evidence_pass_at, obsidian_upstream_observations.evidence_pass_at),
    present_passes = obsidian_upstream_observations.present_passes + excluded.present_passes,
    evicted_at = excluded.evicted_at,
    reason = excluded.reason,
    degraded_at = coalesce(excluded.degraded_at, obsidian_upstream_observations.degraded_at)
  WHERE excluded.checked_pass_at > obsidian_upstream_observations.checked_pass_at
    AND obsidian_upstream_observations.evicted_at IS NULL`);

port.on("message", (batch: ObservationBatch) => {
  let began = false;
  try {
    db.exec("BEGIN IMMEDIATE");
    began = true;
    for (const { id, status, reason } of batch.rows) {
      write.run(batch.pull, status, status === "unknown" ? null : batch.pull,
        status === "present_after_sync_pass" ? 1 : 0,
        status === "evicted_upstream" ? batch.observedAt : null, reason ?? null,
        status === "degraded_after_sync_pass" ? batch.observedAt : null, id);
    }
    db.exec("COMMIT");
    port.postMessage(true);
  } catch (error) {
    if (began) db.exec("ROLLBACK");
    const code = (error as { errcode?: number }).errcode;
    // The scanner retries the same pass on its next tick if SQLite was busy.
    port.postMessage(code !== undefined && [5, 6].includes(code & 0xff));
  }
});
