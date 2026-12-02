import { existsSync } from "node:fs";
import path from "node:path";
import { GovernedFrontmatterRuntime } from "../../../services/frontmatterProjectionRuntime.js";
import type { AlertNoteReceipt, AlertNoteWriter, AlertState } from "../../../services/syncReconciler/alerts.js";
import type { GovernedNoteReplaceRuntime } from "./runtime.js";

/**
 * Alert notes through the governed path: an exclusive creation keyed by the alert identifier, then frontmatter patches
 * of its state keyed by identifier and revision. A key already used returns its operation (plan, apply and receipt are
 * idempotent), so a retry never writes a second note. A frontmatter patch changes only the alert's keys: a person's
 * edits elsewhere in the note are kept.
 */
export function governedAlertNoteWriter(runtime: GovernedNoteReplaceRuntime, vaultRoot: string, folder: string): AlertNoteWriter | undefined {
  const create = runtime.noteCreate;
  if (!create) return undefined;
  const frontmatter = new GovernedFrontmatterRuntime(runtime);
  const committed = (receipt: { operationId?: string | null; outcome?: string | null }): AlertNoteReceipt => ({
    operationId: receipt.operationId ?? null, outcome: receipt.outcome === "committed" ? "committed" : "pending" });
  return {
    folder,
    async create(notePath, content, idempotencyKey) {
      // Governed creation never creates folders: the alert folder is the owner's choice and must exist.
      if (!existsSync(path.join(vaultRoot, folder))) throw new Error(`alert_folder_missing: create the folder "${folder}" in the vault`);
      const plan = await create.plan({ path: notePath, content, idempotencyKey });
      if (plan.outcome === "committed") return committed(plan);
      const applied = plan.phase === "planned" ? await create.apply(plan.planRef, idempotencyKey) : await create.status(plan.planRef);
      if (applied.outcome === "committed") return committed(applied);
      // A note already at this path bears this identifier in its name: it is this alert's note (a journal lost with it).
      if ((applied as { reasonCode?: string }).reasonCode === "headless_create_target_exists") return { operationId: applied.operationId, outcome: "committed" };
      return committed(applied);
    },
    async setState(notePath, state: AlertState, closedAtIso, idempotencyKey) {
      if (!existsSync(path.join(vaultRoot, notePath))) return { operationId: null, outcome: "missing" };
      const operations = state === "closed"
        ? [{ op: "set" as const, key: "sync_alert_state", value: "closed" }, { op: "set" as const, key: "sync_alert_closed_at", value: closedAtIso }]
        : [{ op: "set" as const, key: "sync_alert_state", value: "open" }, { op: "set" as const, key: "sync_alert_closed_at", value: "" }];
      const plan = await frontmatter.plan({ path: notePath, operations, idempotencyKey });
      if (plan.outcome === "committed") return committed(plan);
      const applied = plan.phase === "planned" ? await frontmatter.apply(plan.planRef, idempotencyKey, "verified") : await frontmatter.status(plan.planRef);
      return committed(applied);
    },
  };
}
