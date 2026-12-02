import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod/v3";
import { READ_ONLY_TOOL_ANNOTATIONS } from "../../toolAnnotations.js";
import { mcpSchema } from "../../mcpSchema.js";
import { activeSyncReconciler, syncReconcilerStatus } from "../../../services/syncReconciler/index.js";
import type { SyncReconciler } from "../../../services/syncReconciler/reconciler.js";

export const SyncAlertsInputSchema = z.object({
  state: z.enum(["open", "closed", "all"]).default("open")
    .describe("open (default): alerts still open. closed: alerts the reconciler closed. all: both."),
  limit: z.number().int().min(1).max(200).default(50).describe("Newest alerts first."),
}).strict();

const MAX_LINES = 20;

/**
 * The Sync reconciler's alerts, each with its stable identifier (the same as in its alert note). `recorded`: the alert
 * is in the ledger; `note.state` says whether its note was written (`open`, `closed`), not yet (`none`), or removed by a
 * person (`gone`). Nothing here says that an alert was read.
 */
export function syncAlertsView(reconciler: SyncReconciler | undefined, input: z.input<typeof SyncAlertsInputSchema>) {
  const params = SyncAlertsInputSchema.parse(input);
  if (!reconciler) return { reconciler: syncReconcilerStatus(), alerts: [] };
  const status = reconciler.status();
  const proposals = new Map(reconciler.proposals("open").map(p => [p.path, p.id]));
  const incident = reconciler.alerts("open").find(a => a.grouping === 2)?.alertId ?? null;
  const alerts = reconciler.alerts(params.state, params.limit).map(alert => ({
    alertId: alert.alertId,
    state: alert.state,
    ...(alert.grouping === 2 ? { scope: "vault", affected: alert.finding.affected ?? [] } : { path: alert.path }),
    // Grouped: a check that could not run, citing no line; the vault's incident note covers it.
    ...(alert.grouping === 1 ? { groupedIn: alert.state === "open" ? incident : null } : {}),
    kind: alert.kind,
    ...(alert.finding.reason ? { reason: alert.finding.reason } : {}),
    ...(alert.finding.certainty ? { certainty: alert.finding.certainty } : {}),
    missingLines: alert.finding.missingLines.slice(0, MAX_LINES),
    ...(alert.finding.missingLines.length > MAX_LINES ? { missingLinesOmitted: alert.finding.missingLines.length - MAX_LINES } : {}),
    revivedLines: alert.finding.revivedLines.slice(0, MAX_LINES),
    ...(alert.finding.lostUid !== undefined ? { lostVersion: { uid: alert.finding.lostUid, device: alert.finding.lostDevice ?? null } } : {}),
    ...(alert.finding.overwriterUid !== undefined ? { overwriterVersion: { uid: alert.finding.overwriterUid, device: alert.finding.overwriterDevice ?? null } } : {}),
    ...(alert.finding.operationId ? { operationId: alert.finding.operationId } : {}),
    recordedAt: new Date(alert.createdAtMs).toISOString(),
    closedAt: alert.closedAtMs === null ? null : new Date(alert.closedAtMs).toISOString(),
    proposalId: alert.state === "open" && alert.grouping !== 2 ? proposals.get(alert.path) ?? null : null,
    note: {
      path: alert.notePath,
      state: alert.noteState,
      writtenAt: alert.noteWrittenAtMs === null ? null : new Date(alert.noteWrittenAtMs).toISOString(),
      operationId: alert.noteOperationId,
      receipt: alert.noteReceipt,
      // ok: nothing pending or written; retrying: the last attempt failed; failing: three or more in a row.
      write: alert.noteFailures === 0 ? "ok" : alert.noteFailures >= 3 ? "failing" : "retrying",
      attempts: alert.noteAttempts,
      error: alert.noteError,
    },
  }));
  return {
    reconciler: { state: "running", openAlerts: status.openAlerts, alertNotesWritten: status.alertNotesWritten, alertNotes: status.alertNotes },
    alerts,
  };
}

export function registerSyncAlertsTool(server: McpServer): void {
  server.registerTool(
    "obsidian_sync_alerts",
    {
      description:
        "Lists the Sync reconciler's alerts (losses and unverified checks on notes the server wrote), open by default, closed on request. Each alert has a stable alertId, the same as in its alert note; note.state tells whether that note was written. Read-only: nothing is repaired or acknowledged.",
      inputSchema: mcpSchema(SyncAlertsInputSchema.shape),
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
    },
    async (params: z.input<typeof SyncAlertsInputSchema>) => ({
      content: [{ type: "text", text: JSON.stringify(syncAlertsView(activeSyncReconciler(), params), null, 2) }],
      isError: false,
    }),
  );
}
