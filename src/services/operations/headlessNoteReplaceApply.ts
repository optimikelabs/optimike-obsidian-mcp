import path from "node:path";
import { McpError } from "../../types-global/errors.js";
import { config } from "../../config/index.js";
import type { HeadlessMarkdownPlanner } from "./headlessMarkdownPlanner.js";
import { abandonTrialPublication, confirmTrialPublication } from "./publicationJournalTrial.js";
import { SAVE_JOURNAL_PREPARED_COPY } from "./headlessNoteCreateApply.js";
import { DISPLACED_VERSION_KEPT, DISPLACED_VERSION_ON_DISK, STAGE_INCOMPLETE_KEPT } from "./filesystemWriteEffect.js";
import { stagingNameOf } from "./headlessReplacePublication.js";
import type { FilesystemWriteResult } from "./headlessWriteAuthority.js";
import {
  ObsidianNoteReplaceConcurrencyError, type ObsidianNoteReplaceJournal, type ObsidianNoteReplacePlan,
} from "./obsidianNoteReplaceJournal.js";

/* Published replacement of an existing note without Obsidian (note-replace, off by default). The worker
 * refuses before any effect unless the Linux exchange, a fresh Sync receipt and the save journal are there;
 * the save journal keeps both versions first. Only a verified effect confirmed by the save journal commits. */

export const HEADLESS_NOTE_REPLACE_PROOF = "headless-note-replace";
const SYNC_RUNNING_RETRY = "headless_markdown_sync_running_retry";
const SEAL_CONFLICTS = new Set(["headless_markdown_seal_seal", "headless_markdown_seal_basis", "headless_operation_file_changed"]);

/** This runtime is alive while it records an answer: its lease is renewed first, so that synchronous work after the
 * worker's answer (save journal, worker journal) cannot let the execution sweep erase that answer. */
function orReload(journal: ObsidianNoteReplaceJournal, plan: ObsidianNoteReplacePlan, work: () => ObsidianNoteReplacePlan) {
  try { journal.renewExecutionLease(); } catch { /* The sweep may then leave the plan unknown, never committed. */ }
  try { return work(); } catch (error) {
    if (!(error instanceof ObsidianNoteReplaceConcurrencyError)) throw error;
    return journal.get(plan.operationId) ?? plan;
  }
}

function move(journal: ObsidianNoteReplaceJournal, plan: ObsidianNoteReplacePlan,
  next: "planned" | "conflict" | "rejected" | "outcome_unknown", reason?: string) {
  if (plan.status === next && plan.failure === reason) return plan;
  return orReload(journal, plan, () => journal.transition(plan.operationId, [plan.status], next, reason,
    plan.status === "applying" ? plan.executionOwner?.attemptId : undefined));
}

/** A verified effect commits only once the save journal confirms it; otherwise the plan stays unknown, and the
 * journal keeps its exact bytes as a publication to verify. */
async function confirm(journal: ObsidianNoteReplaceJournal, plan: ObsidianNoteReplacePlan) {
  const confirmation = await confirmTrialPublication(plan);
  if (!confirmation.confirmed) {
    const kept = confirmation.kept;
    return orReload(journal, plan, () => journal.transition(plan.operationId, [plan.status], "outcome_unknown",
      "save_journal_publication_pending", plan.status === "applying" ? plan.executionOwner?.attemptId : undefined,
      kept && { kind: SAVE_JOURNAL_PREPARED_COPY, digest: kept.sha256,
        details: { planId: kept.planId, size: kept.size, preparedAt: kept.preparedAt, state: kept.state, copy: kept.copy } }));
  }
  return orReload(journal, plan, () => journal.commitAfterVerifiedProof(plan.operationId, ["applying", "outcome_unknown"],
    { kind: HEADLESS_NOTE_REPLACE_PROOF, digest: plan.afterSha256,
      details: { saveJournalPlanId: confirmation.kept?.planId ?? null, saveJournalSha256: confirmation.kept?.sha256 ?? null } }));
}

function record(journal: ObsidianNoteReplaceJournal, plan: ObsidianNoteReplacePlan, result: FilesystemWriteResult) {
  if (result.phase === "committed") return confirm(journal, plan);
  if (result.phase === "conflict") return move(journal, plan, "conflict", result.reason ?? "aborted_external_change");
  // Abandoned (a stop before the exchange, settled by recovery): the note keeps the version it had.
  try { abandonTrialPublication(plan); } catch { return move(journal, plan, "outcome_unknown", "save_journal_publication_pending"); }
  return move(journal, plan, "rejected", result.reason ?? "publication_not_started");
}

/** Apply one sealed replacement. A refusal before the effect leaves the note untouched. */
export async function applyHeadlessNoteReplace(journal: ObsidianNoteReplaceJournal, planner: HeadlessMarkdownPlanner,
  plan: ObsidianNoteReplacePlan): Promise<ObsidianNoteReplacePlan> {
  if (plan.status !== "planned") {
    // A stop before the effect (worker reservation still planned) gives the same plan back to apply.
    plan = await reconcileHeadlessNoteReplace(journal, planner, plan);
    if (plan.status !== "planned") return plan;
  }
  if (!config.headlessCreateSaveJournalDirectory) return move(journal, plan, "rejected", "save_journal_required");
  const admitted = await planner.replacementCommand(plan);
  if ("refusal" in admitted) {
    const reason = "headless_markdown_seal_" + admitted.refusal;
    return move(journal, plan, SEAL_CONFLICTS.has(reason) ? "conflict" : "rejected", reason);
  }
  let applying: ObsidianNoteReplacePlan;
  try {
    applying = journal.transition(plan.operationId, ["planned"], "applying", undefined, undefined, undefined, { saveJournalPrepared: true });
  } catch (error) {
    if (!(error instanceof ObsidianNoteReplaceConcurrencyError)) throw error;
    return journal.get(plan.operationId) ?? plan;
  }
  try {
    return await record(journal, applying, await planner.replaceNote(admitted.command));
  } catch (error) {
    // An answer other than a stopped worker, while the reservation is still planned, is a refusal before any effect.
    let noEffect = error instanceof McpError && error.details?.mutationMayHaveApplied === false;
    if (!noEffect && error instanceof McpError && error.details?.reasonCode !== "headless_vault_lock_worker_stopped") {
      try { noEffect = planner.replacementRow(applying)?.phase === "planned"; } catch { noEffect = false; }
    }
    if (!noEffect || !(error instanceof McpError)) {
      // A worker that stopped without answering may have reached any step: only status settles it.
      return move(journal, applying, "outcome_unknown", "publication_unverified");
    }
    const reason = typeof error.details?.reasonCode === "string" && /^[a-z][a-z0-9_]{0,95}$/u.test(error.details.reasonCode)
      ? error.details.reasonCode : "publication_not_started";
    if (reason === SYNC_RUNNING_RETRY) {
      const planned = move(journal, applying, "planned");
      return { ...planned, failure: SYNC_RUNNING_RETRY };
    }
    // Refused before any effect: a receipt the save journal may have kept is settled, never left to verify.
    try { abandonTrialPublication(applying); } catch { /* none was kept, or the journal cannot open: no receipt */ }
    return move(journal, applying, SEAL_CONFLICTS.has(reason) ? "conflict" : "rejected", reason);
  }
}

/** Recover, a governed write (status only reads): the worker's recovery settles an interrupted replacement now, under
 * the vault lock and with the save journal, as at activation. It never writes the note again. */
export async function recoverHeadlessNoteReplace(journal: ObsidianNoteReplaceJournal, planner: HeadlessMarkdownPlanner,
  plan: ObsidianNoteReplacePlan): Promise<ObsidianNoteReplacePlan> {
  plan = await reconcileHeadlessNoteReplace(journal, planner, plan);
  if (plan.status !== "applying" && plan.status !== "outcome_unknown") return plan;
  try { await planner.recoverReplacements(); } catch { return plan; }
  return reconcileHeadlessNoteReplace(journal, planner, plan);
}

/** Status: settle an applying or interrupted replacement from the worker's journal, never by writing again.
 * The effect itself is settled by the worker's recovery: at activation, or by recover. */
export async function reconcileHeadlessNoteReplace(journal: ObsidianNoteReplaceJournal, planner: HeadlessMarkdownPlanner,
  plan: ObsidianNoteReplacePlan): Promise<ObsidianNoteReplacePlan> {
  if (plan.status !== "applying" && plan.status !== "outcome_unknown") return plan;
  let row;
  try { row = planner.replacementRow(plan); } catch { return plan; }
  if (row?.phase === "committed" || row?.phase === "conflict" || row?.phase === "abandoned") {
    return record(journal, plan, { operationId: row.id, phase: row.phase, ...(row.reason ? { reason: row.reason } : {}) });
  }
  // No effect started (absent or planned reservation): an interrupted plan can be applied again.
  if (plan.status === "outcome_unknown" && (!row || row.phase === "planned")) return move(journal, plan, "planned");
  return plan;
}

const MESSAGES: Record<string, string> = {
  [SYNC_RUNNING_RETRY]: "Sync was running, so the note was not changed. The plan stays valid: send the same apply again in a moment.",
  save_journal_required: "This replacement needs the save journal (OBSIDIAN_HEADLESS_CREATE_SAVE_JOURNAL_DIR) to keep both versions first. The note was not changed.",
  save_journal_prepare_refused: "The save journal could not keep both versions of the note (absent, full, misplaced, closed for maintenance or another generation), so the note was not changed.",
  headless_atomic_exchange_unavailable: "This server cannot atomically exchange an existing note (Linux renameat2 is required), so the note was not changed.",
  headless_before_image_capacity: "The note exceeds the 2 MiB recovery limit, so it was not changed.",
  headless_replace_vault_unmarked: "Note replacements are published only in a test vault whose root holds .optimike-headless-test-vault with that vault's own identity, so the note was not changed.",
  [DISPLACED_VERSION_KEPT]: "Another version of the note was saved while it was being replaced, so the operation is not committed. That version is kept, exactly, in the save journal and in keptFile next to the note, and the save journal lists the plan as a publication to verify. Check the note and that file before any other change.",
  [DISPLACED_VERSION_ON_DISK]: "Another version of the note was saved while it was being replaced, so the operation is not committed. The save journal could not keep that version: its only copy is keptFile next to the note. Check the note and that file before any other change, and do not remove it.",
  [STAGE_INCOMPLETE_KEPT]: "The replacement stopped while its staging file was being written, before any exchange: it never changed the note. keptFile, next to the note, holds only part of the sealed bytes, not a version of the note; it is kept for inspection and can then be removed.",
  publication_unverified: "The replacement was interrupted and may have changed the note. Call obsidian_note_replace_recover with the same planRef and idempotencyKey: it settles the replacement from the worker's journal and the save journal without writing the note again. Status only reads it.",
  save_journal_publication_pending: "The save journal could not confirm this replacement: another version may have replaced the note before confirmation. Nothing was written again. The exact bytes stay in the save journal, which lists the plan as a publication to verify.",
};

/** Public refusal of a headless replacement receipt, if any. */
const KEPT = new Set([DISPLACED_VERSION_KEPT, DISPLACED_VERSION_ON_DISK, STAGE_INCOMPLETE_KEPT]);

export function headlessNoteReplaceRefusal(plan: Pick<ObsidianNoteReplacePlan, "headlessMarkdown" | "status" | "failure" | "path" | "operationId">) {
  if (plan.headlessMarkdown?.family !== "note-replace" || !plan.failure) return undefined;
  const failure = /^[a-z][a-z0-9_]{0,95}$/u.test(plan.failure) ? plan.failure : "publication_unverified";
  if (plan.status === "planned") {
    return failure === SYNC_RUNNING_RETRY ? { reasonCode: failure, message: MESSAGES[failure]!, mutationMayHaveApplied: false, retryable: true } : undefined;
  }
  if (plan.status === "outcome_unknown") {
    return { reasonCode: failure, message: MESSAGES[failure] ?? MESSAGES.publication_unverified!, mutationMayHaveApplied: true, retryable: true };
  }
  if (plan.status !== "conflict" && plan.status !== "rejected") return undefined;
  const mutationMayHaveApplied = failure === DISPLACED_VERSION_KEPT || failure === DISPLACED_VERSION_ON_DISK;
  // The file kept next to the note, named from the plan: the worker's images that named it are erased at settlement.
  const keptFile = KEPT.has(failure) ? path.posix.join(path.posix.dirname(plan.path), stagingNameOf(plan.operationId)) : undefined;
  return { reasonCode: failure, mutationMayHaveApplied,
    message: MESSAGES[failure] ?? "The sealed replacement was not published. This plan did not change the note.", ...(keptFile ? { keptFile } : {}) };
}
