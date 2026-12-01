import type { HeadlessMarkdownPlanner, HeadlessPublicationOutcome } from "./headlessMarkdownPlanner.js";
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

function settle(journal: ObsidianNoteReplaceJournal, plan: ObsidianNoteReplacePlan, outcome: HeadlessPublicationOutcome) {
  if (outcome.status === "pending") return plan;
  if (outcome.status === "committed") {
    return orReload(journal, plan, () => journal.commitAfterVerifiedProof(plan.operationId, ["applying", "outcome_unknown"],
      outcome.proof));
  }
  if (outcome.status === plan.status) return plan;
  return orReload(journal, plan, () => journal.transition(plan.operationId, [plan.status], outcome.status, outcome.reason,
    plan.status === "applying" ? plan.executionOwner?.attemptId : undefined));
}

/** Status of an applying or interrupted publication: settle it from the
 * authority journal and the observed note, never by writing again. */
export async function reconcileHeadlessMarkdown(
  journal: ObsidianNoteReplaceJournal, planner: HeadlessMarkdownPlanner, plan: ObsidianNoteReplacePlan,
): Promise<ObsidianNoteReplacePlan> {
  if (plan.status !== "applying" && plan.status !== "outcome_unknown") return plan;
  return settle(journal, plan, await planner.reconcile(plan, plan.status === "outcome_unknown"));
}

/** Apply one sealed headless Markdown plan. A refused seal names its reason
 * and leaves the note untouched; only a verified publication commits. */
export async function applyHeadlessMarkdown(
  journal: ObsidianNoteReplaceJournal, planner: HeadlessMarkdownPlanner, plan: ObsidianNoteReplacePlan,
): Promise<ObsidianNoteReplacePlan> {
  if (plan.status !== "planned") return reconcileHeadlessMarkdown(journal, planner, plan);
  const admitted = await planner.publicationRefusal(plan);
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
