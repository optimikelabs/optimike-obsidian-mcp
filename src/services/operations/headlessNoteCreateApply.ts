import { BaseErrorCode, McpError } from "../../types-global/errors.js";
import { admitApplication, APPLY_IN_PROGRESS_MESSAGE, APPLY_IN_PROGRESS_RETRY, serializedApply, type HeadlessMarkdownPlanner } from "./headlessMarkdownPlanner.js";
import { prepareTrialPublication, confirmTrialPublication, abandonTrialPublicationIfKept } from "./publicationJournalTrial.js";
import { SYNC_RUNNING_RETRY, VERDICT } from "./headlessNoteCreate.js";
import type { OperationProof } from "./contract.js";
import type { NoteCreationCommand, NoteCreationResult } from "./headlessWriteAuthority.js";
import {
  attemptKey, ObsidianNoteReplaceConcurrencyError, type ObsidianNoteReplaceJournal, type ObsidianNoteReplacePlan,
} from "./obsidianNoteReplaceJournal.js";

export const HEADLESS_NOTE_CREATE_PROOF = "headless-note-create";
export const HEADLESS_NOTE_CREATE_PRIVATE_FILE = "headless-note-create-private-file";
/** The save journal's copy of an unconfirmed publication: plan, exact bytes' SHA-256, and the journal's state. */
export const SAVE_JOURNAL_PREPARED_COPY = "save-journal-prepared-copy";
/** effectProof kind of publication_other_name_unaccounted: a vault name of the
 * note's own file, not a private file to remove by hand. */
export const HEADLESS_NOTE_CREATE_OTHER_NAME = "headless-note-create-other-name";
/** The save journal's preparation failed without one of its own refusals, and a receipt may be durable. */
export const SAVE_JOURNAL_PREPARE_UNCERTAIN = "save_journal_prepare_uncertain";
const CONFLICTS = new Set(["headless_create_target_exists", "headless_markdown_plan_changed", "note_name_case_collision",
  "path_normalization_collision", "headless_markdown_seal_seal", "headless_markdown_seal_basis", "headless_markdown_seal_dates"]);

function orReload(journal: ObsidianNoteReplaceJournal, plan: ObsidianNoteReplacePlan, work: () => ObsidianNoteReplacePlan) {
  try { return work(); } catch (error) {
    if (!(error instanceof ObsidianNoteReplaceConcurrencyError)) throw error;
    return journal.get(plan.operationId) ?? plan;
  }
}

/** A refusal before admission, recorded only while the plan still holds the attempt it was decided on. */
export function refuseAttempt(journal: ObsidianNoteReplaceJournal, plan: ObsidianNoteReplacePlan,
  next: "conflict" | "rejected", reason: string) {
  try { return journal.transitionAttempt(plan.operationId, attemptKey(plan), ["planned"], next, reason); }
  catch (error) {
    if (!(error instanceof ObsidianNoteReplaceConcurrencyError)) throw error;
    return journal.get(plan.operationId) ?? plan;
  }
}

function move(journal: ObsidianNoteReplaceJournal, plan: ObsidianNoteReplacePlan,
  next: "planned" | "conflict" | "rejected" | "failed" | "outcome_unknown", reason: string, effectProof?: OperationProof) {
  if (plan.status === next && plan.failure === reason) return plan;
  return orReload(journal, plan, () => journal.transition(plan.operationId, [plan.status], next, reason,
    plan.status === "applying" ? plan.executionOwner?.attemptId : undefined, effectProof));
}

/** Record the worker's verdict in the plan journal. Only `committed` is success. */
async function record(journal: ObsidianNoteReplaceJournal, plan: ObsidianNoteReplacePlan, result: NoteCreationResult) {
  if (result.state === "pending") return move(journal, plan, "outcome_unknown", result.reason ?? "publication_unverified");
  if (result.state === "absent") return plan;
  const reason = result.reason ?? "publication_not_started";
  if (result.verdict === VERDICT.committed) {
    const confirmation = await confirmTrialPublication(plan);
    if (!confirmation.confirmed) {
      // Neither published nor abandoned: the save journal keeps the exact bytes, and status names them.
      const kept = confirmation.kept;
      return move(journal, plan, "outcome_unknown", "save_journal_publication_pending", kept && { kind: SAVE_JOURNAL_PREPARED_COPY,
        digest: kept.sha256, details: { planId: kept.planId, size: kept.size, preparedAt: kept.preparedAt, state: kept.state, copy: kept.copy } });
    }
    return orReload(journal, plan, () => journal.commitAfterVerifiedProof(plan.operationId, ["applying", "outcome_unknown"],
      { kind: HEADLESS_NOTE_CREATE_PROOF, digest: plan.afterSha256, details: { verdict: VERDICT.committed,
        // The copy the save journal keeps on this device, when one is configured: plan and exact bytes' SHA-256.
        ...(confirmation.kept && { saveJournalPlanId: confirmation.kept.planId, saveJournalSha256: confirmation.kept.sha256 }) } }));
  }
  if (result.verdict === VERDICT.notPublished) {
    if (!abandonTrialPublicationIfKept(plan)) return move(journal, plan, "outcome_unknown", "save_journal_publication_pending");
    return move(journal, plan, CONFLICTS.has(reason) ? "conflict" : "rejected", reason);
  }
  // What was left behind: the private file's name, its vault path if any, and its SHA-256.
  const left = result.privateFile && { kind: reason === "publication_other_name_unaccounted"
    ? HEADLESS_NOTE_CREATE_OTHER_NAME : HEADLESS_NOTE_CREATE_PRIVATE_FILE, digest: result.privateFile.sha256,
    details: { name: result.privateFile.name, path: result.privateFile.path } };
  return move(journal, plan, "failed", reason, left);
}

/** Apply one sealed creation. A refusal before the intent writes no file for it. The applies of one plan are
 * serialized in this runtime, and admitted across runtimes by the plan journal's attempt checks (admitApplication). */
export async function applyHeadlessNoteCreate(journal: ObsidianNoteReplaceJournal, planner: HeadlessMarkdownPlanner,
  plan: ObsidianNoteReplacePlan): Promise<ObsidianNoteReplacePlan> {
  if (plan.status !== "planned") return reconcileHeadlessNoteCreate(journal, planner, plan);
  return serializedApply(journal, plan.operationId, async () => {
    const current = journal.get(plan.operationId) ?? plan;
    if (current.status !== "planned") return reconcileHeadlessNoteCreate(journal, planner, current);
    return applyCreation(journal, planner, current);
  });
}

async function applyCreation(journal: ObsidianNoteReplaceJournal, planner: HeadlessMarkdownPlanner,
  plan: ObsidianNoteReplacePlan): Promise<ObsidianNoteReplacePlan> {
  // The bytes to publish are recorded on the plan (date values set by the attempt that publishes) before the save
  // journal keeps them and before the worker's intent, so status reasons on them, even after a stop.
  let kept = false;
  const admission = await admitApplication<NoteCreationCommand>(journal, planner, plan.operationId, {
    async command(candidate) {
      const admitted = await planner.creationCommand(candidate);
      return "refusal" in admitted ? { refusal: "headless_markdown_seal_" + admitted.refusal } : { value: admitted.command };
    },
    classify: reason => CONFLICTS.has(reason) ? "conflict" : "rejected",
    beforeAdmission(candidate) {
      const prepared = prepareTrialPublication(candidate);
      if (prepared.outcome === "refused") return refuseAttempt(journal, candidate, "rejected", "save_journal_prepare_refused");
      // A receipt may be durable: nothing starts now, and the plan stays applicable (the exact replay is accepted).
      if (prepared.outcome === "uncertain") return { ...candidate, failure: SAVE_JOURNAL_PREPARE_UNCERTAIN };
      kept = prepared.kept === true;
      return undefined;
    },
    // Another apply took the plan first. The copy kept for this attempt is abandoned only if the plan no longer holds
    // it: an apply that admitted the same attempt publishes these same bytes.
    lostAdmission(candidate) {
      const now = journal.get(candidate.operationId);
      if (now && attemptKey(now) !== attemptKey(candidate)) abandonTrialPublicationIfKept(candidate);
    },
    // A kept receipt is recorded on the plan with its start: status needs the journal's confirmation to commit it.
    marks: () => kept ? { saveJournalPrepared: true } : undefined,
  });
  if ("answer" in admission) return admission.answer;
  const applying = admission.admitted;
  const admitted = { command: admission.value };
  try {
    return await record(journal, applying, await planner.createNote(applying, admitted.command));
  } catch (error) {
    // A worker that stopped without answering may have reached any step, and
    // the vault may change before anyone looks: only status settles it.
    if (!(error instanceof McpError && error.details?.mutationMayHaveApplied === false)) {
      return move(journal, applying, "outcome_unknown", "publication_unverified");
    }
    const reason = typeof error.details?.reasonCode === "string"
      && /^[a-z][a-z0-9_]{0,95}$/u.test(error.details.reasonCode) ? error.details.reasonCode : "publication_not_started";
    let found: NoteCreationResult;
    // A refusal: without a record, the worker never reached its intent.
    try { found = await planner.reconcileNote(applying, false); }
    catch { return move(journal, applying, "outcome_unknown", "publication_unverified"); }
    if (found.state !== "absent") return record(journal, applying, found);
    if (reason === SYNC_RUNNING_RETRY) {
      // Nothing ran: the plan stays applicable. The retry reason belongs to this receipt only.
      const planned = orReload(journal, applying, () => journal.transition(applying.operationId, ["applying"], "planned", undefined,
        applying.executionOwner?.attemptId));
      return { ...planned, failure: SYNC_RUNNING_RETRY };
    }
    try { await planner.reconcileNote(applying, true); }
    catch { return move(journal, applying, "outcome_unknown", "publication_unverified"); }
    // Proven without effect: the prepared plan is settled, as for a verdict that nothing was published,
    // so the save journal does not keep it as a publication to verify.
    if (!abandonTrialPublicationIfKept(applying)) return move(journal, applying, "outcome_unknown", "save_journal_publication_pending");
    return move(journal, applying, CONFLICTS.has(reason) ? "conflict" : "rejected", reason);
  }
}

/** Status: settle an applying or interrupted creation, never by writing again. */
export async function reconcileHeadlessNoteCreate(journal: ObsidianNoteReplaceJournal, planner: HeadlessMarkdownPlanner,
  plan: ObsidianNoteReplacePlan): Promise<ObsidianNoteReplacePlan> {
  if (plan.status !== "applying" && plan.status !== "outcome_unknown") return plan;
  let result: NoteCreationResult;
  // An applying plan may still have a worker waiting for the lock: never fence it.
  try { result = await planner.reconcileNote(plan, plan.status === "outcome_unknown"); }
  catch { return plan; }
  return record(journal, plan, result);
}

const MESSAGES: Record<string, string> = {
  [APPLY_IN_PROGRESS_RETRY]: APPLY_IN_PROGRESS_MESSAGE,
  [SYNC_RUNNING_RETRY]: "Sync was running, so the note was not created. The plan stays valid: send the same apply again in a moment.",
  [SAVE_JOURNAL_PREPARE_UNCERTAIN]: "The save journal could not confirm that it kept this creation's exact bytes, and it may have kept them. Nothing was written to the vault. The plan stays valid: send the same apply again. It dates the note at its own time and the copy this attempt may have left is abandoned; if the journal is saturated, the exact copy it kept is replayed instead, the only publication it still accepts.",
  publication_private_cleanup_pending: "The note may exist, but the private staging file could not be removed yet (access denied or busy). Request status again.",
  publication_unverified: "The creation was interrupted. Request status: it settles the creation from the journal without writing again.",
  save_journal_publication_pending: "The save journal could not confirm this creation: another version may have replaced the note before confirmation, or the journal could not be read. Nothing was written again. The exact bytes of this creation stay in the save journal, which lists the plan as a publication to verify; effectProof, when present, gives the plan and their SHA-256. Compare the note with that copy, and request status again.",
  publication_moved_after_create: "Published, then moved: the note left its sealed path after creation; the server found its file under one other vault path, by its identity, and counted no other name. That path is not reported.",
  publication_directory_moved: "Published, then moved: a directory of the note was moved or replaced after creation, and the note's file has no other name. Its new location was not searched.",
  publication_modified_before_verification: "Published, then changed by another writer before it could be verified. The note was not removed.",
  publication_name_collision: "Published next to a name that Obsidian treats as the same note. Nothing was removed: resolve the duplicate by hand.",
  publication_unconfirmed: "The creation may have happened, then the note was removed or replaced, or it never happened. It may have reached other devices.",
  publication_removed_or_replaced: "The note was created, then removed, replaced or moved out of the vault before verification. It may have reached other devices.",
  publication_private_file_missing: "The private staging file left the private directory before the server could settle the creation, so it cannot prove where that file is, nor attribute a note. Read the path and the allowed directories before planning again.",
  publication_private_file_unexpected: "The file under the private staging name was replaced or had an unexpected second name outside the vault. It was kept; the outcome is unconfirmed.",
  publication_private_file_in_vault: "The private staging file is inside the vault, identified by its filesystem identity (device and inode) or, for a creation stopped before that identity was recorded, as a file holding the sealed bytes: effectProof gives its path and SHA-256. Nothing was removed from the vault: check that file, then remove it by hand.",
  publication_other_name_unaccounted: "The note's file has another name that the server could not account for (outside the vault, reached through a symbolic link, or missed by the vault search), so the creation is not confirmed. effectProof gives a vault path of that file found by its identity, if any, and its SHA-256. Nothing was removed: read the path before planning again.",
  publication_private_file_search_incomplete: "The private staging file is not where it was written, and a vault directory could not be read while looking for it there. Nothing is concluded yet: request status again once the vault can be read.",
  publication_private_file_not_removed: "The note was published, but its private staging file was moved away before it could be removed and still exists: effectProof gives its name and SHA-256. Find and remove that file by hand.",
  publication_private_file_other_name: "Nothing was linked by the server, but its private staging file was given another name before the server removed it, and that name may be in the vault: effectProof gives its SHA-256, and its path when a search found it. Find and remove that file by hand.",
  publication_private_file_unidentified: "The creation stopped before its private staging file was identified, so the server cannot prove where that file is, if it was written. Read the allowed directories before planning again.",
};

/** What a `conflict` or `rejected` answer proves, and only that: before any
 * link, the private file was never written, or it was removed and the kernel
 * reported no name left for it. Other changes in the vault are not covered. */
const NOT_PUBLISHED = "The server did not publish this creation: it made no link, and the private staging file it wrote, if any, has no name left (kernel link count 0 after its removal). This covers that file only, not other changes in the vault.";

/** Public refusal of a headless creation receipt, if any. */
export function headlessNoteCreateRefusal(plan: Pick<ObsidianNoteReplacePlan, "headlessMarkdown" | "status" | "failure">) {
  if (!plan.headlessMarkdown || !plan.failure) return undefined;
  // A plan interrupted by a restart carries a sentence, not a reason code.
  const failure = /^[a-z][a-z0-9_]{0,95}$/u.test(plan.failure) ? plan.failure : "publication_unverified";
  if (plan.status === "planned") {
    return failure === SYNC_RUNNING_RETRY || failure === SAVE_JOURNAL_PREPARE_UNCERTAIN || failure === APPLY_IN_PROGRESS_RETRY
      ? { reasonCode: failure, message: MESSAGES[failure]!, mutationMayHaveApplied: false, retryable: true }
      : undefined;
  }
  if (plan.status === "outcome_unknown") {
    return { reasonCode: failure, message: MESSAGES[failure] ?? MESSAGES.publication_unverified!,
      mutationMayHaveApplied: true, retryable: true };
  }
  if (!["conflict", "rejected", "failed"].includes(plan.status)) return undefined;
  const mutationMayHaveApplied = plan.status === "failed";
  return { reasonCode: failure, mutationMayHaveApplied,
    message: MESSAGES[failure] ?? (mutationMayHaveApplied
      ? "The creation could not be confirmed. Read the path before planning again."
      : NOT_PUBLISHED) };
}

export function unavailable(): never {
  throw new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, "Headless Markdown publication is unavailable.");
}
