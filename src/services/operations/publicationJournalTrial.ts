/* Isolated integration experiment. Activation exists only under NODE_ENV=test.
 * No production configuration or capability claim is added by this prototype. */
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { ObsidianNoteReplacePlan } from "./obsidianNoteReplaceJournal.js";

type Status = { planId: string; sha256: string; size: number; preparedAt: string; state: string; copy: string; publishedSeq?: number };
/** The save journal's answer to a confirmation: confirmed, or the copy it keeps for the plan (if it could be read). */
export type TrialConfirmation = { confirmed: boolean; kept?: Status };
type Journal = {
  preparePublication(request: {planId:string; path:string; bytes:Buffer; sha256:string; baseSha256:null}): unknown;
  confirmPublication(request: {planId:string; bytes:Buffer|null}): Status;
  abandonPublication(request: {planId:string}): unknown;
  capacityStatus(): {saturated: boolean};
  preparedStatus(planId: string): Status | null;
  close(): void;
};
const require = createRequire(import.meta.url);
function trial(): Journal | undefined {
  const modulePath = process.env.NODE_ENV === "test" ? process.env.OPTIMIKE_TEST_R3_MODULE : undefined;
  if (!modulePath) return undefined;
  const root = process.env.OPTIMIKE_TEST_R3_ROOT;
  const vault = process.env.OBSIDIAN_VAULT;
  if (!root || !vault) throw new Error("The isolated R3 trial needs explicit vault and journal paths");
  return (require(modulePath) as {openJournal(config:{root:string;vault:string;syncRoots:string[]}): Journal})
    .openJournal({root,vault,syncRoots:[]});
}
function crash(point: string) {
  if (process.env.NODE_ENV === "test" && process.env.OPTIMIKE_TEST_R3_CRASH === point) process.kill(process.pid, "SIGKILL");
}
export function prepareTrialPublication(plan: ObsidianNoteReplacePlan): boolean {
  const journal = trial();
  if (!journal) return true;
  try {
    // A saturated journal (any cause, including one another connection persisted) gives no receipt to a
    // new plan, so no agent write starts. This read is only a quick answer: it may be stale, and the
    // journal itself refuses a new plan in its write transaction (preparePublication, JOURNAL_SATURATED).
    // A replay of a plan already kept stays accepted: the journal refuses one that names another request.
    if (journal.capacityStatus().saturated && !journal.preparedStatus(plan.operationId)) return false;
    journal.preparePublication({planId:plan.operationId,path:plan.path,bytes:Buffer.from(plan.nextContent,"utf8"),sha256:plan.afterSha256,baseSha256:null});
  } catch { return false; }
  finally { journal.close(); }
  crash("after_prepare");
  return true;
}
export async function confirmTrialPublication(plan: ObsidianNoteReplacePlan): Promise<TrialConfirmation> {
  const journal = trial();
  if (!journal) return { confirmed: true };
  try {
    crash("after_publication");
    // R2 has attested its effect; current file bytes are only the R3 reconciliation input.
    const bytes = await readFile(path.join(process.env.OBSIDIAN_VAULT!, ...plan.path.split("/")))
      .catch(error => { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; });
    const status = journal.confirmPublication({planId:plan.operationId,bytes});
    return { confirmed: status.state === "published" && status.copy === "intact", kept: status };
  } catch { return { confirmed: false }; }
  finally { journal.close(); }
}
export function abandonTrialPublication(plan: ObsidianNoteReplacePlan): void {
  const journal = trial();
  if (!journal) return;
  try { journal.abandonPublication({planId:plan.operationId}); }
  finally { journal.close(); }
}
