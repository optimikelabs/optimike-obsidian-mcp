import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod/v3";
import { READ_ONLY_TOOL_ANNOTATIONS } from "../../toolAnnotations.js";
import { mcpSchema } from "../../mcpSchema.js";
import { activeSyncReconciler, syncReconcilerStatus } from "../../../services/syncReconciler/index.js";
import type { SyncReconciler } from "../../../services/syncReconciler/reconciler.js";
import { INCIDENT_GROUPINGS, type AlertRow } from "../../../services/syncReconciler/alerts.js";

const alertState = z.enum(["open", "closed", "all"]);
const alertId = z.string().regex(/^sra-[0-9a-f]{24}$/u);

export const SyncAlertsInputSchema = z.object({
  state: alertState.default("open")
    .describe("List filter: open (default), closed, or all. An alertId lookup includes either state."),
  limit: z.number().int().min(1).max(200).default(50).describe("Alerts per list page, in the order they were first recorded."),
  alertId: alertId.optional().describe("Read only the alert with this sync_alert_id from its alert note. Follow nextCursor for all cited lines."),
  cursor: z.string().min(1).max(200).optional()
    .describe("Pass nextCursor unchanged with the same list state or the same alertId, even after a restart."),
}).strict();

const cursorPosition = z.number().int().positive().safe();
// `l` names the ledger that issued the cursor: positions mean nothing in another ledger.
const cursorSchema = z.union([
  z.object({ v: z.literal(3), l: cursorPosition, s: alertState, a: cursorPosition }).strict(),
  z.object({ v: z.literal(3), l: cursorPosition, id: alertId, a: cursorPosition }).strict(),
]);
type AlertsCursor = z.infer<typeof cursorSchema>;

function encodeCursor(cursor: AlertsCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

function decodeCursor(value: string, params: z.output<typeof SyncAlertsInputSchema>): AlertsCursor {
  let parsed: unknown;
  try { parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")); } catch { parsed = undefined; }
  const result = cursorSchema.safeParse(parsed);
  if (!result.success) {
    throw new Error("invalid_alerts_cursor: pass the latest nextCursor unchanged or restart without a cursor");
  }
  const cursor = result.data;
  const matches = "id" in cursor ? cursor.id === params.alertId : params.alertId === undefined && cursor.s === params.state;
  if (!matches) throw new Error("alerts_cursor_filter_mismatch: use the same list state or alertId as the previous page");
  return cursor;
}

const MAX_LINES = 20;

/**
 * The Sync reconciler's alerts, each with its stable identifier (the same as in its alert note). `recorded`: the alert
 * is in the ledger; `note.state` says whether its note was written (`open`, `closed`), not yet (`none`), or removed by a
 * person (`gone`). The listing walks immutable ledger keys. A lookup walks citation offsets in one alert.
 */
export function syncAlertsView(reconciler: SyncReconciler | undefined, input: z.input<typeof SyncAlertsInputSchema>) {
  const params = SyncAlertsInputSchema.parse(input);
  const cursor = params.cursor === undefined ? undefined : decodeCursor(params.cursor, params);
  if (!reconciler) return { reconciler: syncReconcilerStatus(), alerts: [], nextCursor: null };
  const ledger = reconciler.alertLedgerId();
  if (cursor && cursor.l !== ledger) {
    throw new Error("alerts_cursor_ledger_mismatch: this cursor was issued by another alert ledger; restart without a cursor");
  }
  const after = cursor?.a ?? 0;
  const lineStart = params.alertId ? after : 0;
  const lineEnd = lineStart + MAX_LINES;
  let rows: AlertRow[];
  let nextCursor: string | null = null;
  if (params.alertId) {
    const alert = reconciler.alert(params.alertId);
    rows = alert ? [alert] : [];
    if (alert && Math.max(alert.finding.missingLines.length, alert.finding.revivedLines.length) > lineEnd) {
      nextCursor = encodeCursor({ v: 3, l: ledger, id: params.alertId, a: lineEnd });
    }
  } else {
    const page = reconciler.alertsPage(params.state, after, params.limit);
    rows = page.rows;
    if (page.last !== null) nextCursor = encodeCursor({ v: 3, l: ledger, s: params.state, a: page.last });
  }

  const status = reconciler.status();
  const proposals = new Map(reconciler.proposals("open").map(p => [p.path, p.id]));
  // The shared projection of list and lookup rows: a member's open incident (history outage 1 -> 2, Sync delay 3 -> 4).
  const incidents = new Map(rows.some(a => (a.grouping === 1 || a.grouping === 3) && a.state === "open")
    ? reconciler.alerts("open").filter(a => a.grouping === 2 || a.grouping === 4).map(a => [a.grouping - 1, a.alertId]) : []);
  const vault = (alert: AlertRow) => INCIDENT_GROUPINGS.includes(alert.grouping);
  const alerts = rows.map(alert => ({
    alertId: alert.alertId,
    state: alert.state,
    ...(vault(alert) ? { scope: "vault", affected: alert.finding.affected ?? [] } : { path: alert.path }),
    // Grouped: a failed history read with no cited lines or operation, or lines Sync has not received yet (rule 1); the
    // incident note covers it.
    ...(alert.grouping === 1 || alert.grouping === 3 ? { groupedIn: alert.state === "open" ? incidents.get(alert.grouping) ?? null : null } : {}),
    // A disappearance (rule 2): `realLoss` when the bytes prove it (its note is written at detection), `localLoss` when
    // the server's copy lost a line in its place, `syncLoss` when Sync lost it (held in place, then no longer).
    ...(alert.grouping === 5 ? { disappearance: true } : {}),
    ...(alert.provenLoss ? { realLoss: true } : {}),
    ...(alert.localLoss ? { localLoss: true } : {}),
    ...(alert.syncLoss ? { syncLoss: true } : {}),
    kind: alert.kind,
    // A disappearance cited by several kinds of alert: one identifier, one note, every kind listed.
    ...(alert.finding.constats ? { constats: alert.finding.constats } : {}),
    ...(alert.finding.reason ? { reason: alert.finding.reason } : {}),
    ...(alert.finding.certainty ? { certainty: alert.finding.certainty } : {}),
    missingLines: alert.finding.missingLines.slice(lineStart, lineEnd),
    ...(!params.alertId && alert.finding.missingLines.length > MAX_LINES
      ? { missingLinesOmitted: alert.finding.missingLines.length - MAX_LINES } : {}),
    revivedLines: alert.finding.revivedLines.slice(lineStart, lineEnd),
    ...(alert.finding.lostUid !== undefined ? { lostVersion: { uid: alert.finding.lostUid, device: alert.finding.lostDevice ?? null } } : {}),
    ...(alert.finding.overwriterUid !== undefined ? { overwriterVersion: { uid: alert.finding.overwriterUid, device: alert.finding.overwriterDevice ?? null } } : {}),
    ...(alert.finding.operationId ? { operationId: alert.finding.operationId } : {}),
    recordedAt: new Date(alert.createdAtMs).toISOString(),
    closedAt: alert.closedAtMs === null ? null : new Date(alert.closedAtMs).toISOString(),
    proposalId: alert.state === "open" && !vault(alert) ? proposals.get(alert.path) ?? null : null,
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
    nextCursor,
  };
}

export function registerSyncAlertsTool(server: McpServer): void {
  server.registerTool(
    "obsidian_sync_alerts",
    {
      description:
        "Lists Sync reconciler alerts (losses and unverified checks on notes the server wrote), open by default, closed on request. Use the alertId from an alert note to read that alert and its cited lines. For either listing or lookup, pass nextCursor back as cursor until it is null. note.state reports whether the alert note was written. Read-only: nothing is repaired or acknowledged.",
      inputSchema: mcpSchema(SyncAlertsInputSchema.shape),
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
    },
    async (params: z.input<typeof SyncAlertsInputSchema>) => ({
      content: [{ type: "text", text: JSON.stringify(syncAlertsView(activeSyncReconciler(), params), null, 2) }],
      isError: false,
    }),
  );
}
