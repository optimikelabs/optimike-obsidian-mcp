// Config-free access to the running reconciler. Operation receipts read it, so
// importing this module must never load or validate the server configuration.
import type { OperationReconciliation } from "./ledger.js";
import type { SyncReconciler } from "./reconciler.js";

let active: SyncReconciler | undefined;

export function setActiveSyncReconciler(reconciler: SyncReconciler | undefined): void {
  active = reconciler;
}

export function activeSyncReconciler(): SyncReconciler | undefined {
  return active;
}

export function operationReconciliation(operationId: string): OperationReconciliation | undefined {
  try { return active?.operation(operationId); } catch { return undefined; }
}
