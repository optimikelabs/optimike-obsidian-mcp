import { PUBLICATION_SCOPE_MESSAGE } from "./headlessPublicationScope.js";
import type { HeadlessMarkdownPlanner, HeadlessPublicationOutcome } from "./headlessMarkdownPlanner.js";
import { REMOVAL_RACE_DETECTION_UNAVAILABLE } from "./filesystemAtomicExchange.js";
import {
  AT_SEALED_PATH, CLEANUP_PENDING, DISPLACEMENT_SEARCH_INCOMPLETE, DISPLACEMENT_UNRESOLVED,
  HEADLESS_TRANSIENT_FILESYSTEM_ERROR, isPublicationDisplacement, OUTSIDE_PUBLICATION_SCOPE, OUTSIDE_SCOPE_CLEANUP_PENDING, SYNC_RUNNING_RETRY,
} from "./headlessMarkdownPublication.js";
import { HEADLESS_RECOVERY_DATABASE_BLOCKED } from "./headlessOperationJournal.js";
import {
  ObsidianNoteReplaceConcurrencyError, type ObsidianNoteReplaceJournal, type ObsidianNoteReplacePlan,
} from "./obsidianNoteReplaceJournal.js";

const SEAL_CONFLICTS = new Set(["seal", "basis", "target_missing"]);

function orReload(journal: ObsidianNoteReplaceJournal, plan: ObsidianNoteReplacePlan,
  work: () => ObsidianNoteReplacePlan): ObsidianNoteReplacePlan {
  try { return work(); } catch (error) {
    if (!(error instanceof ObsidianNoteReplaceConcurrencyError)) throw error;
    return journal.get(plan.operationId) ?? plan;
  }
}

/** A plan refused only because Sync is running stays `planned`. The returned
 * copy carries the retry reason for this receipt; nothing is persisted. */
function retryLater(plan: ObsidianNoteReplacePlan): ObsidianNoteReplacePlan {
  return { ...plan, failure: SYNC_RUNNING_RETRY };
}

function settle(journal: ObsidianNoteReplaceJournal, plan: ObsidianNoteReplacePlan, outcome: HeadlessPublicationOutcome) {
  if (outcome.status === "pending") return plan;
  if (outcome.status === "retry") {
    return retryLater(orReload(journal, plan, () => journal.transition(plan.operationId, ["applying"], "planned", undefined,
      plan.executionOwner?.attemptId)));
  }
  if (outcome.status === "committed") {
    return orReload(journal, plan, () => journal.commitAfterVerifiedProof(plan.operationId, ["applying", "outcome_unknown"],
      outcome.proof));
  }
  if (plan.status === "outcome_unknown" && outcome.status === "outcome_unknown"
    && (outcome.reason === HEADLESS_TRANSIENT_FILESYSTEM_ERROR || outcome.reason === HEADLESS_RECOVERY_DATABASE_BLOCKED)) {
    return { ...plan, failure: outcome.reason };
  }
  const observedVaultPath = "observedVaultPath" in outcome ? outcome.observedVaultPath : undefined;
  // A settled plan has discarded its content. A move can change the
  // diagnostic, but the operation remains terminal and unconfirmed.
  const status = plan.status === "failed" && outcome.status === "outcome_unknown" && isPublicationDisplacement(outcome.reason)
    ? "failed" : outcome.status;
  if (status === plan.status && plan.failure === outcome.reason && plan.observedVaultPath === observedVaultPath) return plan;
  return orReload(journal, plan, () => journal.transition(plan.operationId, [plan.status], status, outcome.reason,
    plan.status === "applying" ? plan.executionOwner?.attemptId : undefined, observedVaultPath));
}

/** Strip saved paths when a receipt has no observation from this call. */
export function withoutPublicationObservation(plan: ObsidianNoteReplacePlan): ObsidianNoteReplacePlan {
  return plan.observedVaultPath ? { ...plan, observedVaultPath: undefined,
    failure: plan.failure === OUTSIDE_SCOPE_CLEANUP_PENDING ? CLEANUP_PENDING
      : isPublicationDisplacement(plan.failure) ? DISPLACEMENT_UNRESOLVED : plan.failure } : plan;
}

/** Status of an applying or interrupted publication: settle it from the
 * authority journal and the observed note, never by writing again. */
export async function reconcileHeadlessMarkdown(
  journal: ObsidianNoteReplaceJournal, planner: HeadlessMarkdownPlanner, plan: ObsidianNoteReplacePlan,
): Promise<ObsidianNoteReplacePlan> {
  if (plan.status !== "applying" && plan.status !== "outcome_unknown" &&
    !(plan.status === "failed" && isPublicationDisplacement(plan.failure))) return plan;
  const outcome = await planner.reconcile(plan, plan.status === "outcome_unknown");
  const updated = settle(journal, plan, outcome);
  // A worker failure or a concurrent plan update can leave only an older
  // observation in the plan journal. Never return it as this call's finding.
  return "observedVaultPath" in outcome && updated.observedVaultPath === outcome.observedVaultPath
    ? updated : withoutPublicationObservation(updated);
}

/** Apply one sealed headless Markdown plan. A refused seal names its reason
 * and leaves the note untouched; only a verified publication commits. */
export async function applyHeadlessMarkdown(
  journal: ObsidianNoteReplaceJournal, planner: HeadlessMarkdownPlanner, plan: ObsidianNoteReplacePlan,
): Promise<ObsidianNoteReplacePlan> {
  if (plan.status !== "planned") return reconcileHeadlessMarkdown(journal, planner, plan);
  const admitted = await planner.publicationRefusal(plan);
  if ("refusal" in admitted && admitted.refusal === "sync_running") return retryLater(plan);
  if ("refusal" in admitted) {
    return orReload(journal, plan, () => journal.transition(plan.operationId, ["planned"],
      SEAL_CONFLICTS.has(admitted.refusal) ? "conflict" : "rejected", "headless_markdown_seal_" + admitted.refusal));
  }
  let applying: ObsidianNoteReplacePlan;
  try { applying = journal.transition(plan.operationId, ["planned"], "applying"); } catch (error) {
    if (!(error instanceof ObsidianNoteReplaceConcurrencyError)) throw error;
    return journal.get(plan.operationId) ?? plan;
  }
  return settle(journal, applying, await planner.publish(applying, admitted.command));
}

export function headlessMarkdownRefusal(plan: Pick<ObsidianNoteReplacePlan, "headlessMarkdown" | "status" | "failure" | "observedVaultPath">) {
  if (plan.headlessMarkdown && plan.status === "planned" && plan.failure === SYNC_RUNNING_RETRY) {
    return {
      reasonCode: SYNC_RUNNING_RETRY,
      message: "Sync was running, so the note was not changed. The plan stays valid: send the same apply again in a moment, without a new plan or validation.",
      mutationMayHaveApplied: false,
      retryable: true,
    };
  }
  if (plan.headlessMarkdown && plan.status === "outcome_unknown" && plan.failure === HEADLESS_TRANSIENT_FILESYSTEM_ERROR) {
    return {
      reasonCode: HEADLESS_TRANSIENT_FILESYSTEM_ERROR,
      message: "A filesystem error (access, or a reader that does not share deletion) interrupted the cleanup. No other writer is involved. The operation stays open: send recover, or status, again once the error is gone.",
      mutationMayHaveApplied: true,
      retryable: true,
    };
  }
  if (plan.headlessMarkdown && plan.status === "outcome_unknown" && plan.failure === HEADLESS_RECOVERY_DATABASE_BLOCKED) {
    return {
      reasonCode: HEADLESS_RECOVERY_DATABASE_BLOCKED,
      message: "The private recovery database could not be opened. Ask the operator to restore the private recovery directory and database as ordinary entries with owner-only permissions and no extra links, then request status.",
      mutationMayHaveApplied: true,
      retryable: false,
    };
  }
  if (plan.headlessMarkdown && plan.status === "outcome_unknown" &&
    (plan.failure === CLEANUP_PENDING || plan.failure === OUTSIDE_SCOPE_CLEANUP_PENDING)) {
    return { reasonCode: plan.failure, ...(plan.observedVaultPath && { observedVaultPath: plan.observedVaultPath }),
      message: plan.failure === OUTSIDE_SCOPE_CLEANUP_PENDING
        ? "The note's inode was found outside the publication scope. Its content was not verified. Request status to retry private link cleanup."
        : "The private publication link still needs cleanup. Request status to retry.",
      mutationMayHaveApplied: true, retryable: true };
  }
  if (plan.headlessMarkdown && (plan.status === "outcome_unknown" || plan.status === "failed") &&
    (plan.failure === DISPLACEMENT_UNRESOLVED || plan.failure === DISPLACEMENT_SEARCH_INCOMPLETE)) {
    return { reasonCode: plan.failure,
      message: plan.failure === DISPLACEMENT_SEARCH_INCOMPLETE
        ? "The location search reached its directory limit. Request status to continue from where it stopped."
        : "The note may have moved. Its location could not be verified. Request status to locate it.",
      mutationMayHaveApplied: true, retryable: true };
  }
  if (plan.headlessMarkdown && plan.status === "rejected" && plan.failure === REMOVAL_RACE_DETECTION_UNAVAILABLE) {
    return {
      reasonCode: REMOVAL_RACE_DETECTION_UNAVAILABLE,
      message: "This server cannot detect a file renamed onto a name the publication removes (macOS, or the optional native runtime is missing), so it does not publish without Obsidian. The note was not changed. Run the server on Linux or Windows with the native runtime installed (`npm install` keeps the optional `koffi` dependency), or apply the change through Obsidian Desktop.",
      mutationMayHaveApplied: false,
      retryable: false,
    };
  }
  if (!plan.headlessMarkdown || !plan.failure || !["conflict", "rejected", "failed"].includes(plan.status)) return undefined;
  const mutationMayHaveApplied = plan.status === "failed";
  return {
    reasonCode: plan.failure,
    ...(plan.observedVaultPath && { observedVaultPath: plan.observedVaultPath }),
    message: plan.failure === OUTSIDE_PUBLICATION_SCOPE
      ? "The note's inode was found outside the publication scope. Its content was not verified. The publication remains unconfirmed."
      : plan.failure === AT_SEALED_PATH
      ? "The note was found at the sealed path as the staged file, at the version recorded before publication. Its content was not read. The interrupted publication remains unconfirmed."
      : plan.failure === "headless_markdown_seal_publish_path_forbidden" ? PUBLICATION_SCOPE_MESSAGE : mutationMayHaveApplied
      ? "The publication could not be confirmed. The note may hold the sealed bytes. Read it before planning again."
      : "The sealed plan was not published. This plan did not change the note.",
    mutationMayHaveApplied,
  };
}
