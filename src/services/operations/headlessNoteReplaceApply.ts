import path from "node:path";
import { BaseErrorCode, McpError } from "../../types-global/errors.js";
import { isReadOnlyFile, READ_ONLY_FILE, READ_ONLY_FILE_MESSAGE } from "../readOnlyFiles.js";
import { config } from "../../config/index.js";
import type { HeadlessMarkdownPlanner } from "./headlessMarkdownPlanner.js";
import { headlessPatchOutdated, isHeadlessReplacement } from "./headlessMarkdownPlanPolicy.js";
import { abandonTrialPublication, confirmTrialPublication, REPLACEMENT_TOOLS } from "./publicationJournalTrial.js";
import { orReload, SAVE_JOURNAL_PREPARED_COPY } from "./headlessNoteCreateApply.js";
import { CHANGED_AFTER_EXCHANGE, DATED_ATTEMPT_STOPPED, DISPLACED_FILE_MISSING, DISPLACED_VERSION_KEPT, DISPLACED_VERSION_ON_DISK, EFFECT_UNPROVEN, PREVIOUS_UNSETTLED, STAGE_UNIDENTIFIED_KEPT } from "./filesystemWriteEffect.js";
import { stagingNameOf, VAULT_UNMARKED, VAULT_UNMARKED_MESSAGE } from "./headlessReplacePublication.js";
import type { FilesystemWriteResult } from "./headlessWriteAuthority.js";
import {
  ObsidianNoteReplaceConcurrencyError, type ObsidianNoteReplaceJournal, type ObsidianNoteReplacePlan,
} from "./obsidianNoteReplaceJournal.js";

/* Published change of an existing note without Obsidian (note-replace, text-patch and frontmatter-patch, each off by
 * default): a patch is sealed as the complete next note, so it is published as a replacement of it. The worker
 * refuses before any effect unless the Linux exchange, a fresh Sync receipt and the save journal are there;
 * the save journal keeps both versions first. Only a verified effect confirmed by the save journal commits. */

export const HEADLESS_NOTE_REPLACE_PROOF = "headless-note-replace";
const SYNC_RUNNING_RETRY = "headless_markdown_sync_running_retry";
const NOT_STARTED_RETRY = "publication_not_started_retry";
const PATCH_OUTDATED = "headless_markdown_plan_outdated";
const SEAL_CONFLICTS = new Set(["headless_markdown_seal_seal", "headless_markdown_seal_basis", "headless_markdown_seal_dates",
  "headless_operation_file_changed"]);

/** Every move is decided on `plan`, the revision read: any change since refuses it, and the plan is read again. */
function move(journal: ObsidianNoteReplaceJournal, plan: ObsidianNoteReplacePlan,
  next: "planned" | "conflict" | "rejected" | "outcome_unknown", reason?: string) {
  if (plan.status === next && plan.failure === reason) return plan;
  return orReload(journal, plan, () => journal.transition(plan.operationId, [plan.status], next, reason,
    plan.status === "applying" ? plan.executionOwner?.attemptId : undefined, undefined, undefined, plan));
}

/** A verified effect commits only once the save journal confirms it; otherwise the plan stays unknown, and the
 * journal keeps its exact bytes as a publication to verify. */
async function confirm(journal: ObsidianNoteReplaceJournal, planner: HeadlessMarkdownPlanner, plan: ObsidianNoteReplacePlan) {
  const confirmation = await confirmTrialPublication(plan);
  if (!confirmation.confirmed) {
    const kept = confirmation.kept;
    return orReload(journal, plan, () => journal.transition(plan.operationId, [plan.status], "outcome_unknown",
      "save_journal_publication_pending", plan.status === "applying" ? plan.executionOwner?.attemptId : undefined,
      kept && { kind: SAVE_JOURNAL_PREPARED_COPY, digest: kept.sha256,
        details: { planId: kept.planId, size: kept.size, preparedAt: kept.preparedAt, state: kept.state, copy: kept.copy } },
      undefined, plan));
  }
  return orReload(journal, plan, () => commitPublished(journal, planner, plan, HEADLESS_NOTE_REPLACE_PROOF,
    { saveJournalPlanId: confirmation.kept?.planId ?? null, saveJournalSha256: confirmation.kept?.sha256 ?? null }));
}

/** The receipt of a published plan comes from its effect: the bytes and dates its worker recorded under the lock. */
export function commitPublished(journal: ObsidianNoteReplaceJournal, planner: HeadlessMarkdownPlanner, plan: ObsidianNoteReplacePlan,
  kind: string, details: Record<string, string | number | boolean | null>) {
  const dated = planner.appliedDates(plan);
  const settled = dated && { nextContent: dated.content, afterSha256: dated.sha256,
    headlessDates: { sealedSha256: plan.afterSha256, stampedAt: dated.stampedAt, dateRewrite: dated.dateRewrite } };
  return journal.commitAfterVerifiedProof(plan.operationId, ["applying", "outcome_unknown"],
    { kind, digest: settled?.afterSha256 ?? plan.afterSha256, details }, plan, settled);
}

function record(journal: ObsidianNoteReplaceJournal, planner: HeadlessMarkdownPlanner, plan: ObsidianNoteReplacePlan,
  result: FilesystemWriteResult) {
  if (result.phase === "committed") return confirm(journal, planner, plan);
  if (result.phase === "conflict") return move(journal, plan, "conflict", result.reason ?? "aborted_external_change");
  // Abandoned (a stop before the exchange, settled by recovery): the note keeps the version it had.
  try { abandonTrialPublication(plan); } catch { return move(journal, plan, "outcome_unknown", "save_journal_publication_pending"); }
  return move(journal, plan, "rejected", result.reason ?? "publication_not_started");
}

/** The file kept next to the note, named from the plan: the worker's images that named it are erased at settlement. */
const keptFileOf = (plan: Pick<ObsidianNoteReplacePlan, "path" | "operationId">) =>
  path.posix.join(path.posix.dirname(plan.path), stagingNameOf(plan.operationId));
/** This plan's exchange displaced a version the save journal has not recorded yet: its worker row stays to settle. */
const unrecorded = (error: unknown, plan: ObsidianNoteReplacePlan) => error instanceof McpError
  && error.details?.reasonCode === DISPLACED_VERSION_ON_DISK && error.details.filePath === keptFileOf(plan);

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
    const reason = admitted.refusal === READ_ONLY_FILE ? READ_ONLY_FILE : "headless_markdown_seal_" + admitted.refusal;
    return move(journal, plan, SEAL_CONFLICTS.has(reason) ? "conflict" : "rejected", reason);
  }
  // The worker's row exists (planned) before the plan says applying: from then on a missing row is a lost journal,
  // never a proof that no effect started. The plan stays as sealed: its worker dates it under the vault lock.
  const command = planner.reserveReplacement(admitted.command);
  let applying: ObsidianNoteReplacePlan;
  try {
    applying = journal.transition(plan.operationId, ["planned"], "applying", undefined, undefined, undefined, { saveJournalPrepared: true }, plan);
  } catch (error) {
    if (!(error instanceof ObsidianNoteReplaceConcurrencyError)) throw error;
    return journal.get(plan.operationId) ?? plan;
  }
  try {
    return await record(journal, planner, applying, await planner.replaceNote(command));
  } catch (error) {
    // Only the worker's own answer, given under the lock before any effect, proves that nothing was written.
    if (!(error instanceof McpError && error.details?.mutationMayHaveApplied === false)) {
      return move(journal, applying, "outcome_unknown", unrecorded(error, applying) ? DISPLACED_VERSION_ON_DISK : "publication_unverified");
    }
    const reason = typeof error.details?.reasonCode === "string" && /^[a-z][a-z0-9_]{0,95}$/u.test(error.details.reasonCode)
      ? error.details.reasonCode : "publication_not_started";
    if (reason === SYNC_RUNNING_RETRY) {
      const planned = move(journal, applying, "planned");
      return { ...planned, failure: SYNC_RUNNING_RETRY };
    }
    // A recover fenced the row after this attempt was reserved. The worker refused under the lock on a planned, undated
    // row: nothing was dated or written. This attempt's own revision goes back to apply (the next apply reserves the new
    // epoch); if the plan moved since (a recover gave it back, another apply took it), the revision check refuses and
    // the plan is read again. Never left applying with no worker, even when the fence came from a stale read.
    if (reason === "headless_replacement_superseded") {
      const planned = move(journal, applying, "planned");
      return planned.status === "planned" ? { ...planned, failure: NOT_STARTED_RETRY } : planned;
    }
    // Refused before any effect: a copy the save journal may have kept is settled, never left to verify.
    try { abandonTrialPublication(applying); } catch { /* none was kept, or the journal cannot open: no receipt */ }
    return move(journal, applying, SEAL_CONFLICTS.has(reason) ? "conflict" : "rejected", reason);
  }
}

/** Recover, a governed write: the worker settles an interrupted replacement under the vault lock, with the save journal,
 * as at activation, never writing the note again. A plan left unknown whose row is still planned is decided under the
 * lock too: given back to apply only when no attempt was dated (the row is then fenced), rejected otherwise. */
export async function recoverHeadlessNoteReplace(journal: ObsidianNoteReplaceJournal, planner: HeadlessMarkdownPlanner,
  plan: ObsidianNoteReplacePlan): Promise<ObsidianNoteReplacePlan> {
  if (plan.status !== "applying" && plan.status !== "outcome_unknown") return plan;
  try { await planner.recoverReplacements(); } catch (error) {
    return plan.status === "outcome_unknown" && unrecorded(error, plan) ? move(journal, plan, "outcome_unknown", DISPLACED_VERSION_ON_DISK) : plan;
  }
  plan = journal.get(plan.operationId) ?? plan;
  if (plan.status !== "outcome_unknown") return reconcileHeadlessNoteReplace(journal, planner, plan);
  let result: FilesystemWriteResult;
  try { result = await planner.fenceReplacement(plan); } catch { return plan; }
  if (result.phase !== "idle") return record(journal, planner, plan, result);
  const planned = move(journal, plan, "planned");
  return planned.status === "planned" ? { ...planned, failure: NOT_STARTED_RETRY } : planned;
}

/** Status reads only: it records a worker row that is already terminal, which nothing changes again. */
export async function reconcileHeadlessNoteReplace(journal: ObsidianNoteReplaceJournal, planner: HeadlessMarkdownPlanner,
  plan: ObsidianNoteReplacePlan): Promise<ObsidianNoteReplacePlan> {
  if (plan.status !== "applying" && plan.status !== "outcome_unknown") return plan;
  let row;
  try { row = planner.replacementRow(plan); } catch { return plan; }
  if (row?.phase === "committed" || row?.phase === "conflict" || row?.phase === "abandoned") {
    return record(journal, planner, plan, { operationId: row.id, phase: row.phase, ...(row.reason ? { reason: row.reason } : {}) });
  }
  return plan;
}

const MESSAGES: Record<string, string> = {
  [READ_ONLY_FILE]: READ_ONLY_FILE_MESSAGE,
  [SYNC_RUNNING_RETRY]: "Sync was running, so the note was not changed. The plan stays valid: send the same apply again in a moment.",
  [NOT_STARTED_RETRY]: "Recover proved, under the vault lock, that the interrupted replacement never started: the note was not changed and the plan stays valid. Send the same apply again.",
  [DATED_ATTEMPT_STOPPED]: "The replacement stopped after its dates were set and before any write, so the note was not changed. A plan is dated once: plan the replacement again.",
  [PATCH_OUTDATED]: "This patch was planned by an earlier version of the server, which could not publish it, so it cannot be applied. The note was not changed. Plan the same change again with a new idempotencyKey.",
  headless_markdown_seal_dates: "The dates this plan was sealed with cannot be written: they are no longer due, the note's properties cannot be edited around them, or an earlier version of the server planned a creation date for a note that has none. The note was not changed. Read the note, then plan the same change again with a new idempotencyKey.",
  save_journal_required: "This replacement needs the save journal (OBSIDIAN_HEADLESS_CREATE_SAVE_JOURNAL_DIR) to keep both versions first. The note was not changed.",
  save_journal_prepare_refused: "The save journal could not keep both versions of the note (absent, full, misplaced, closed for maintenance or another generation), so the note was not changed.",
  headless_atomic_exchange_unavailable: "This server cannot atomically exchange an existing note (Linux renameat2 is required), so the note was not changed.",
  headless_before_image_capacity: "The note exceeds the 2 MiB recovery limit, so it was not changed.",
  [VAULT_UNMARKED]: VAULT_UNMARKED_MESSAGE,
  [DISPLACED_VERSION_KEPT]: "Another version of the note was saved while it was being replaced, so the operation is not committed. That version is kept, exactly, in the save journal and in keptFile next to the note. If the note no longer holds it, obsidian_save_journal_alerts lists it as a loss until a person closes that alert. Check the note and that file before any other change.",
  [DISPLACED_VERSION_ON_DISK]: "Another version of the note was saved while it was being replaced, so the operation is not committed. The save journal has not recorded that version: treat keptFile next to the note as its only copy, and do not change or remove it. While the outcome is unknown, no other replacement starts: once the save journal works again, obsidian_note_replace_recover, the next replacement or a restart of the server records that version and opens its alert.",
  [DISPLACED_FILE_MISSING]: "The note holds this replacement, but the file that held the version it took out of the note was removed by someone else before the server settled it, so the operation is not committed. If another version of the note was saved just before the replacement, that file held it, and the save journal may not have it. Look for the file where it was moved, in a trash or in the Sync history before any other change. Nothing was written again.",
  [PREVIOUS_UNSETTLED]: "An earlier replacement took another version of a note out of it, and the save journal has not recorded that version yet, so this note was not changed. Once the save journal works again, plan this replacement again: its apply settles the earlier one first.",
  publication_unverified: "The replacement was interrupted and may have changed the note. Status only reads it. obsidian_note_replace_recover settles it with the same planRef and idempotencyKey, from the worker's journal and the save journal, without writing the note again; a server publishes that tool only while note replacements are enabled on it.",
  [CHANGED_AFTER_EXCHANGE]: "The replacement was published, then the note changed again before it was settled, so the operation is not committed. The note holds the later version; the replaced version stays restorable in the save journal. Nothing was written again.",
  [EFFECT_UNPROVEN]: "The replacement was interrupted around its exchange and nothing proves whether it changed the note. Nothing was written again. Compare the note with the versions the save journal keeps before any other change.",
  [STAGE_UNIDENTIFIED_KEPT]: "The replacement stopped before its exchange, so this plan did not change the note. keptFile, next to the note, holds bytes that are not part of the sealed replacement: they may be another version of the note. That file is kept and was offered to the save journal. Check it before any other change, and do not remove it unchecked.",
  save_journal_publication_pending: "The save journal could not confirm this replacement: another version may have replaced the note before confirmation. Nothing was written again. The exact bytes stay in the save journal, which lists the plan as a publication to verify.",
};

const KEPT = new Set([DISPLACED_VERSION_KEPT, DISPLACED_VERSION_ON_DISK, STAGE_UNIDENTIFIED_KEPT]);
/** The only conflicts decided with a proof that this plan never changed the note: a seal refused before the worker's
 * row left `planned`, or a change found before the exchange (no durable staged mark). Every other conflict keeps the
 * mutation uncertain. A rejection is only ever recorded with such a proof. */
const NO_EFFECT_CONFLICTS = new Set([...SEAL_CONFLICTS, DATED_ATTEMPT_STOPPED, "aborted_external_change", STAGE_UNIDENTIFIED_KEPT]);

/** The refusal of a check made before any effect while Sync runs: the plan stays valid, the same apply is sent again. */
export function headlessSyncRunning(): McpError {
  return new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, MESSAGES[SYNC_RUNNING_RETRY]!,
    { reasonCode: SYNC_RUNNING_RETRY, mutationMayHaveApplied: false, retryable: true });
}

/** The same check when the Sync evidence is stale, in error or no longer the one the seal admits: the note was not
 * compared, and the plan is left as it is. */
export function headlessSyncBlocked(): McpError {
  return new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, "Fresh Sync evidence that admits this plan is required, so the note was not changed. The plan is unchanged: once Sync has completed a new pull, send the same apply again. If it is refused again, plan the change again.",
    { reasonCode: "upstream_sync_write_blocked", mutationMayHaveApplied: false, retryable: false });
}

/** A sealed plan whose dates its application would refuse: its status says so before any apply. */
export function headlessSealedDatesRefusal() {
  const reasonCode = "headless_markdown_seal_dates";
  return { reasonCode, message: MESSAGES[reasonCode]!, mutationMayHaveApplied: false as const, retryable: false };
}

/** Public refusal of a headless replacement or patch receipt, if any. */
export function headlessNoteReplaceRefusal(plan: Pick<ObsidianNoteReplacePlan, "headlessMarkdown" | "status" | "failure" | "path" | "operationId">) {
  const family = plan.headlessMarkdown?.family;
  if (!isHeadlessReplacement(family)) return undefined;
  if (plan.status === "planned" && isReadOnlyFile(plan.path)) {
    return { reasonCode: READ_ONLY_FILE, message: READ_ONLY_FILE_MESSAGE, mutationMayHaveApplied: false, retryable: false };
  }
  if (plan.status === "planned" && headlessPatchOutdated(plan.headlessMarkdown)) {
    return { reasonCode: PATCH_OUTDATED, message: MESSAGES[PATCH_OUTDATED]!, mutationMayHaveApplied: false, retryable: false };
  }
  if (!plan.failure) return undefined;
  // The messages name the recover tool of the plan's own family: another family's tool does not know its planRef.
  const messageOf = (reason: string) => MESSAGES[reason]?.replaceAll("obsidian_note_replace_recover", REPLACEMENT_TOOLS[family] + "_recover");
  const failure = /^[a-z][a-z0-9_]{0,95}$/u.test(plan.failure) ? plan.failure : "publication_unverified";
  if (plan.status === "planned") {
    return failure === SYNC_RUNNING_RETRY || failure === NOT_STARTED_RETRY ? { reasonCode: failure, message: messageOf(failure)!, mutationMayHaveApplied: false, retryable: true } : undefined;
  }
  const keptFile = KEPT.has(failure) ? keptFileOf(plan) : undefined;
  if (plan.status === "outcome_unknown") {
    return { reasonCode: failure, message: messageOf(failure) ?? messageOf("publication_unverified")!, mutationMayHaveApplied: true, retryable: true, ...(keptFile ? { keptFile } : {}) };
  }
  if (plan.status !== "conflict" && plan.status !== "rejected") return undefined;
  const mutationMayHaveApplied = plan.status === "conflict" && !NO_EFFECT_CONFLICTS.has(failure);
  return { reasonCode: failure, mutationMayHaveApplied,
    message: messageOf(failure) ?? (mutationMayHaveApplied
      ? "The replacement is not committed and may have changed the note. Nothing was written again. Compare the note with the versions the save journal keeps."
      : "The sealed replacement was not published. This plan did not change the note."), ...(keptFile ? { keptFile } : {}) };
}
