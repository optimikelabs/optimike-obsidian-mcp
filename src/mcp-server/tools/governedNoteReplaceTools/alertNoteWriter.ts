import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { GovernedFrontmatterRuntime } from "../../../services/frontmatterProjectionRuntime.js";
import type { AlertNoteReceipt, AlertNoteWriter, AlertState } from "../../../services/syncReconciler/alerts.js";
import type { GovernedNoteReplaceRuntime } from "./runtime.js";

const RUNNING = new Set(["planned", "applying", "outcome_unknown", null, undefined]);

/** A receipt's outcome: committed, still running (same key next time), or ended without a commit (key spent). */
function settled(receipt: { operationId?: string | null; outcome?: string | null; reasonCode?: string }): AlertNoteReceipt {
  if (receipt.outcome === "committed") return { operationId: receipt.operationId ?? null, outcome: "committed" };
  if (RUNNING.has(receipt.outcome)) return { operationId: receipt.operationId ?? null, outcome: "pending" };
  return { operationId: receipt.operationId ?? null, outcome: "failed", reason: receipt.reasonCode ?? String(receipt.outcome) };
}

/**
 * Alert notes through the governed path: an exclusive creation keyed by the alert identifier, then frontmatter patches
 * of its state keyed by identifier and revision. A key already used returns its operation (plan, apply and receipt are
 * idempotent), so a retry never writes a second note; a key that ended without a commit is reported `failed`, and the
 * reconciler moves to a new key. A frontmatter patch changes only the alert's keys: a person's edits are kept.
 */
export function governedAlertNoteWriter(runtime: GovernedNoteReplaceRuntime, vaultRoot: string, folder: string): AlertNoteWriter | undefined {
  const create = runtime.noteCreate;
  if (!create) return undefined;
  const frontmatter = new GovernedFrontmatterRuntime(runtime);
  return {
    folder,
    async create(notePath, content, idempotencyKey, alertId) {
      // Governed creation never creates folders: the alert folder is the owner's choice and must exist (no key is spent).
      if (!existsSync(path.join(vaultRoot, folder))) return { operationId: null, outcome: "pending", reason: `alert_folder_missing: create the folder "${folder}" in the vault` };
      // A note already at this path is this alert's note only if it bears its identifier (an earlier attempt whose
      // receipt was lost). Anything else stays a failure, visible and retried.
      const bearsIdentifier = () => {
        try { return new RegExp(`^sync_alert_id: "?${alertId}"?$`, "mu").test(readFileSync(path.join(vaultRoot, notePath), "utf8")); } catch { return false; }
      };
      let receipt;
      try {
        const plan = await create.plan({ path: notePath, content, idempotencyKey });
        receipt = plan.outcome === "committed" || plan.phase !== "planned" ? await create.status(plan.planRef) : await create.apply(plan.planRef, idempotencyKey);
      } catch (error) {
        // A new key meets the note an earlier attempt created: the plan refuses an existing target.
        if (bearsIdentifier()) return { operationId: null, outcome: "existing" };
        throw error;
      }
      const result = settled(receipt);
      if (result.outcome === "failed" && (receipt as { reasonCode?: string }).reasonCode === "headless_create_target_exists" && bearsIdentifier()) {
        return { operationId: null, outcome: "existing" };
      }
      return result;
    },
    async setState(notePath, state: AlertState, closedAtIso, idempotencyKey) {
      if (!existsSync(path.join(vaultRoot, notePath))) return { operationId: null, outcome: "missing" };
      const operations = state === "closed"
        ? [{ op: "set" as const, key: "sync_alert_state", value: "closed" }, { op: "set" as const, key: "sync_alert_closed_at", value: closedAtIso }]
        : [{ op: "set" as const, key: "sync_alert_state", value: "open" }, { op: "set" as const, key: "sync_alert_closed_at", value: "" }];
      const plan = await frontmatter.plan({ path: notePath, operations, idempotencyKey });
      const receipt = plan.outcome === "committed" || plan.phase !== "planned" ? await frontmatter.status(plan.planRef) : await frontmatter.apply(plan.planRef, idempotencyKey, "verified");
      return settled(receipt as { operationId?: string | null; outcome?: string | null; reasonCode?: string });
    },
  };
}
