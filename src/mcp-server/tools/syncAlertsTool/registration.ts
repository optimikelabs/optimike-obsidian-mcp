import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod/v3";
import { READ_ONLY_TOOL_ANNOTATIONS } from "../../toolAnnotations.js";
import { mcpSchema } from "../../mcpSchema.js";
import { activeSyncReconciler, syncReconcilerStatus } from "../../../services/syncReconciler/index.js";
import type { SyncReconciler } from "../../../services/syncReconciler/reconciler.js";

export const SyncAlertsInputSchema = z.object({
  state: z.enum(["open", "closed", "all"]).default("open")
    .describe("open (default): alerts still open. closed: alerts the reconciler closed. all: both."),
  limit: z.number().int().min(1).max(200).default(50).describe("Alerts per page (oldest change first)."),
  cursor: z.string().min(1).max(200).optional()
    .describe("nextCursor of the previous page, with the same state: continues the walk with no duplicate and no gap, even after a restart."),
}).strict();

type AlertsCursor = { v: 1; s: "open" | "closed" | "all"; a: number };

/** The cursor is data, not a server session: the paging key of the last alert served, and the filter it belongs to. */
function encodeCursor(cursor: AlertsCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

function decodeCursor(value: string, state: AlertsCursor["s"]): number {
  let parsed: unknown;
  try { parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")); } catch { parsed = undefined; }
  const cursor = parsed as Partial<AlertsCursor> | undefined;
  if (!cursor || cursor.v !== 1 || !Number.isSafeInteger(cursor.a) || (cursor.a as number) < 0 || !["open", "closed", "all"].includes(String(cursor.s))) {
    throw new Error("invalid_alerts_cursor: pass the nextCursor of a previous page unchanged");
  }
  if (cursor.s !== state) throw new Error(`alerts_cursor_state_mismatch: this cursor walks state "${cursor.s}", not "${state}"`);
  return cursor.a as number;
}

const MAX_LINES = 20;

/**
 * The Sync reconciler's alerts, each with its stable identifier (the same as in its alert note). `recorded`: the alert
 * is in the ledger; `note.state` says whether its note was written (`open`, `closed`), not yet (`none`), or removed by a
 * person (`gone`). Nothing here says that an alert was read. Pages follow a paging key (open alerts in the order they
 * opened, closed ones in the order they closed): `nextCursor` continues the walk; alerts that open or close meanwhile
 * come later in it (a reopened alert comes again), and never hide another one. null: nothing follows.
 */
export function syncAlertsView(reconciler: SyncReconciler | undefined, input: z.input<typeof SyncAlertsInputSchema>) {
  const params = SyncAlertsInputSchema.parse(input);
  if (!reconciler) return { reconciler: syncReconcilerStatus(), alerts: [], nextCursor: null };
  const after = params.cursor === undefined ? 0 : decodeCursor(params.cursor, params.state);
  const status = reconciler.status();
  const proposals = new Map(reconciler.proposals("open").map(p => [p.path, p.id]));
  const incidents = new Map(reconciler.alerts("open")
    .filter(a => a.grouping === 2 || a.grouping === 4).map(a => [a.grouping - 1, a.alertId]));
  const page = reconciler.alertsPage(params.state, after, params.limit);
  const alerts = page.rows.map(alert => ({
    alertId: alert.alertId,
    state: alert.state,
    ...(alert.grouping === 2 || alert.grouping === 4
      ? { scope: "vault", affected: alert.finding.affected ?? [] } : { path: alert.path }),
    ...(alert.grouping === 1 || alert.grouping === 3
      ? { groupedIn: alert.state === "open" ? incidents.get(alert.grouping) ?? null : null } : {}),
    ...(alert.localLoss ? { localLoss: true } : {}),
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
    proposalId: alert.state === "open" && alert.grouping !== 2 && alert.grouping !== 4 ? proposals.get(alert.path) ?? null : null,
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
    nextCursor: page.last === null ? null : encodeCursor({ v: 1, s: params.state, a: page.last }),
  };
}

export function registerSyncAlertsTool(server: McpServer): void {
  server.registerTool(
    "obsidian_sync_alerts",
    {
      description:
        "Lists the Sync reconciler's alerts (losses and unverified checks on notes the server wrote), open by default, closed on request. Each alert has a stable alertId, the same as in its alert note; note.state tells whether that note was written. Pages: pass nextCursor back as cursor until it is null to read every alert. Read-only: nothing is repaired or acknowledged.",
      inputSchema: mcpSchema(SyncAlertsInputSchema.shape),
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
    },
    async (params: z.input<typeof SyncAlertsInputSchema>) => ({
      content: [{ type: "text", text: JSON.stringify(syncAlertsView(activeSyncReconciler(), params), null, 2) }],
      isError: false,
    }),
  );
}
