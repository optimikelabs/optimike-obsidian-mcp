import { NATIVE_MOVE_BASE_NEIGHBORS, type NativeMovePreflight, type WaitingLink } from "../nativeNoteMoveContract.js";
import { McpError } from "../../types-global/errors.js";
import { deniedFolderRefusal } from "../deniedFolders.js";
import { NATIVE_MOVE_REFUSALS } from "../nativeNoteMoveRefusals.js";
import type { NativeNoteMoveBackend } from "./nativeNoteMoveOperationAdapter.js";

const refuse = ([code, reasonCode, hint]: (typeof NATIVE_MOVE_REFUSALS)[keyof typeof NATIVE_MOVE_REFUSALS], blockingPath?: string): never => {
  throw new McpError(code, "This move would be refused once the earlier ones are done.", { reasonCode, hint, ...(blockingPath === undefined ? {} : { blockingPath }) });
};

export const neighborLimit = async (backend: Pick<NativeNoteMoveBackend, "maxNeighbors">): Promise<number> => await backend.maxNeighbors?.() ?? NATIVE_MOVE_BASE_NEIGHBORS;

export type MoveWarning = { code: "undo_will_be_refused"; reasonCode: "move_neighborhood_limit"; message: string; paths: string[] };
/**
 * Once moved, the links that waited for the new name lead to the note too: its way back has to write them again.
 * Closed notes are left out, and nothing is said of them: a plan leaves no trace, so an AI could try one name after another.
 */
const tooManyToUndo = (sealed: NativeMovePreflight, waiting: readonly WaitingLink[], limit: number) =>
  new Set([...sealed.notes, ...waiting].flatMap(({ path }) => path === null ? [] : [path])).size > limit + 1;

/**
 * The names the moves of one group take, in their order. The vault of the preview cannot show it: a link that leads nowhere
 * now leads to the first note that takes its name, and Obsidian writes it again when a second one takes it.
 */
export class NamesTaken {
  private readonly leads = new Map<string, string>();
  private readonly noWayBack: string[] = [];
  private limit = NATIVE_MOVE_BASE_NEIGHBORS;

  /** To show with the plan, so that the person knows before the move. Nothing when undo is off. */
  warnings(batch = false): { warnings?: MoveWarning[] } {
    const paths = this.noWayBack;
    return paths.length ? { warnings: [{ code: "undo_will_be_refused", reasonCode: "move_neighborhood_limit", paths,
      message: `Once moved, ${paths.length > 1 ? "each of these notes" : "this note"} cannot be taken back with obsidian_undo_plan${batch ? ", and neither can the whole batch" : ""}: more than ${this.limit} notes will link to it, with those whose link already asks for the new name. Tell the person before applying this plan, or choose another name.` }] } : {};
  }

  /** Every file this move rewrites once the earlier ones are done. Refused here when the move would be refused then. */
  async affectedBy(backend: Pick<NativeNoteMoveBackend, "waiting" | "cannotFollow" | "maxNeighbors">, sealed: NativeMovePreflight, destination: string): Promise<string[]> {
    const links = await backend.waiting?.(destination) ?? [], paths = sealed.notes.map((note) => note.path);
    this.limit = await neighborLimit(backend);
    // A link that spells the whole path of the note it leads to keeps it, whatever comes next.
    const again = links.filter(({ asked }) => ![undefined, asked].includes(this.leads.get(asked))).map((link) => link.path);
    // Only the first note to take a name gets the links that wait for it.
    if (tooManyToUndo(sealed, links.filter(({ asked }) => !this.leads.has(asked)), this.limit)) this.noWayBack.push(sealed.sourcePath);
    for (const { asked } of links) if (!this.leads.has(asked)) this.leads.set(asked, destination.toLowerCase());
    if (again.includes(null)) throw deniedFolderRefusal();
    if (again.length && !sealed.updateLinks) refuse(NATIVE_MOVE_REFUSALS.update_links_disabled_for_linked_note);
    const all = [...new Set([...paths, ...again as string[]])];
    if (all.length > this.limit + 1) refuse(NATIVE_MOVE_REFUSALS.move_neighborhood_limit);
    // The Bridge has read the files of this move only; it will read these ones at the move that rewrites them.
    for (const path of all.slice(new Set(paths).size)) {
      const reason = await backend.cannotFollow?.(path);
      if (reason) refuse(NATIVE_MOVE_REFUSALS[reason], path);
    }
    return all;
  }
}
