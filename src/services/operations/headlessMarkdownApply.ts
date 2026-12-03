import type { HeadlessMarkdownPlanner, HeadlessPublicationOutcome } from "./headlessMarkdownPlanner.js";
import { REMOVAL_RACE_DETECTION_UNAVAILABLE } from "./filesystemAtomicExchange.js";
import { HEADLESS_TRANSIENT_FILESYSTEM_ERROR, SYNC_RUNNING_RETRY } from "./headlessMarkdownPublication.js";
import {
  ObsidianNoteReplaceConcurrencyError, type ObsidianNoteReplaceJournal, type ObsidianNoteReplacePlan,
} from "./obsidianNoteReplaceJournal.js";

const SEAL_CONFLICTS = new Set(["seal", "basis", "target_missing"]);
/** Reasons an open publication names on its receipt while it stays open. */
const OPEN_REASONS = new Set([HEADLESS_TRANSIENT_FILESYSTEM_ERROR, REMOVAL_RACE_DETECTION_UNAVAILABLE]);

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
    // A late confirmation replaces an unconfirmed outcome.
    if (plan.status === "failed") {
      return orReload(journal, plan, () => journal.transition(plan.operationId, ["failed"], "committed"));
    }
    return orReload(journal, plan, () => journal.commitAfterVerifiedProof(plan.operationId, ["applying", "outcome_unknown"],
      outcome.proof));
  }
  if (outcome.status === plan.status) {
    // Still unknown after a cleanup error: the returned copy names it; nothing is persisted.
    return outcome.status === "outcome_unknown" && OPEN_REASONS.has(outcome.reason)
      ? { ...plan, failure: outcome.reason } : plan;
  }
  return orReload(journal, plan, () => journal.transition(plan.operationId, [plan.status], outcome.status, outcome.reason,
    plan.status === "applying" ? plan.executionOwner?.attemptId : undefined));
}

/** Status of an applying or interrupted publication: settle it from the
 * authority journal and the observed note, never by writing again. */
export async function reconcileHeadlessMarkdown(
  journal: ObsidianNoteReplaceJournal, planner: HeadlessMarkdownPlanner, plan: ObsidianNoteReplacePlan, recovery = false,
): Promise<ObsidianNoteReplacePlan> {
  // With recovery, a failed publication can have been confirmed later.
  if (plan.status !== "applying" && plan.status !== "outcome_unknown" && !(recovery && plan.status === "failed")) return plan;
  return settle(journal, plan, await planner.reconcile(plan, plan.status === "outcome_unknown", recovery));
}

/** Explicit recovery of an interrupted or unconfirmed publication. A live
 * attempt (applying) is only reconciled. */
export async function recoverHeadlessMarkdown(
  journal: ObsidianNoteReplaceJournal, planner: HeadlessMarkdownPlanner, plan: ObsidianNoteReplacePlan,
): Promise<ObsidianNoteReplacePlan> {
  if (plan.status !== "outcome_unknown" && plan.status !== "failed") return reconcileHeadlessMarkdown(journal, planner, plan, true);
  const outcome = await planner.recover(plan);
  // A running Sync leaves the interrupted publication as it was: nothing is persisted.
  if (outcome.status === "retry") return retryLater(plan);
  return settle(journal, plan, outcome);
}

/** Apply one sealed headless Markdown plan. A refused seal names its reason
 * and leaves the note untouched; only a verified publication commits. */
export async function applyHeadlessMarkdown(
  journal: ObsidianNoteReplaceJournal, planner: HeadlessMarkdownPlanner, plan: ObsidianNoteReplacePlan, recovery = false,
): Promise<ObsidianNoteReplacePlan> {
  // Sent again on a started plan, apply only observes, like status: with
  // recovery, settling a held publication is left to recover.
  if (plan.status !== "planned") return reconcileHeadlessMarkdown(journal, planner, plan, recovery);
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

export function headlessMarkdownRefusal(plan: Pick<ObsidianNoteReplacePlan, "headlessMarkdown" | "status" | "failure">) {
  if (plan.headlessMarkdown && (plan.status === "planned" || plan.status === "outcome_unknown") && plan.failure === SYNC_RUNNING_RETRY) {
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
  if (plan.headlessMarkdown && plan.status === "outcome_unknown" && plan.failure === REMOVAL_RACE_DETECTION_UNAVAILABLE) {
    return {
      reasonCode: REMOVAL_RACE_DETECTION_UNAVAILABLE,
      message: "This server cannot detect a file renamed onto a name the cleanup removes (macOS, or the optional native runtime is missing), so it neither removes the leftover files nor settles the publication. The note may hold the sealed bytes. The operation stays open: send status again from a server on Linux or Windows with the native runtime installed.",
      mutationMayHaveApplied: true,
      retryable: true,
    };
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
    message: mutationMayHaveApplied
      ? "The publication could not be confirmed. The note may hold the sealed bytes. Read it before planning again."
      : "The sealed plan was not published. This plan did not change the note.",
    mutationMayHaveApplied,
  };
}
