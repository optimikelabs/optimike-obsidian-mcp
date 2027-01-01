import { NATIVE_MOVE_MAX_NEIGHBORS, type NativeMovePreflight } from "../nativeNoteMoveContract.js";
import { McpError } from "../../types-global/errors.js";
import { deniedFolderRefusal } from "../deniedFolders.js";
import { NATIVE_MOVE_REFUSALS } from "../nativeNoteMoveRefusals.js";
import type { NativeNoteMoveBackend } from "./nativeNoteMoveOperationAdapter.js";

const refuse = ([code, reasonCode, hint]: (typeof NATIVE_MOVE_REFUSALS)[keyof typeof NATIVE_MOVE_REFUSALS]): never => {
  throw new McpError(code, "This move would be refused once the earlier ones are done.", { reasonCode, hint });
};

/**
 * The names the moves of one group take, in their order. The vault of the preview cannot show it: a link that leads nowhere
 * now leads to the first note that takes its name, and Obsidian writes it again when a second one takes it.
 */
export class NamesTaken {
  private readonly leads = new Map<string, string>();

  /** Every file this move rewrites once the earlier ones are done. Refused here when the move would be refused then. */
  async affectedBy(backend: Pick<NativeNoteMoveBackend, "waiting">, sealed: NativeMovePreflight, destination: string): Promise<string[]> {
    const links = await backend.waiting?.(destination) ?? [], paths = sealed.notes.map((note) => note.path);
    // A link that spells the whole path of the note it leads to keeps it, whatever comes next.
    const again = links.filter(({ asked }) => ![undefined, asked].includes(this.leads.get(asked))).map((link) => link.path);
    for (const { asked } of links) if (!this.leads.has(asked)) this.leads.set(asked, destination.toLowerCase());
    if (again.includes(null)) throw deniedFolderRefusal();
    if (again.length && !sealed.updateLinks) refuse(NATIVE_MOVE_REFUSALS.update_links_disabled_for_linked_note);
    const all = [...new Set([...paths, ...again as string[]])];
    return all.length > NATIVE_MOVE_MAX_NEIGHBORS + 1 ? refuse(NATIVE_MOVE_REFUSALS.move_neighborhood_limit) : all;
  }
}
