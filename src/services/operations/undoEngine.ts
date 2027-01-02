import type { ObsidianRestApiService } from "../obsidianRestAPI/service.js";
import { requestContextService } from "../../utils/index.js";
import { BaseErrorCode, McpError } from "../../types-global/errors.js";
import type { NamesTaken } from "./namesTaken.js";

/** What undo needs from the governed operations: each one keeps its own plan, checks, journal and proof. */
export type UndoReceipt = {
  planRef: string;
  phase: string;
  outcome: string | null;
  refusal?: { reasonCode: string };
  graph_postflight?: string;
  /** Moves: the Bridge is still executing this very operation. */
  running?: boolean;
  /** Moves: the files Obsidian will rewrite, and the note itself. */
  affectedPaths?: string[];
};
export type NoteText = { content: string; sha256: string };
export type UndoOperation = {
  plan(key: string): Promise<UndoReceipt>;
  apply(planRef: string, key: string): Promise<UndoReceipt>;
};
export interface UndoEngine {
  /** Bridge status; throws when Obsidian does not answer. */
  status(): Promise<unknown>;
  dateKeys(status: unknown): string[];
  /** What an active date plugin would leave of this text after writing its header again; empty when it changes only its dates. */
  pluginForms(path: string, text: string): Promise<string[]>;
  /** What Obsidian itself leaves of this text after writing its header again, as it does to repair a link there; empty when nothing changes. */
  rewrittenForms(text: string): Promise<string[]>;
  /** `undefined` when no note is at this path. */
  read(path: string): Promise<NoteText | undefined>;
  restoreText(input: { path: string; text: string; expectedSha256: string }): UndoOperation;
  move(from: string, to: string): UndoOperation;
  /** Refuses when the deletion would seal another text than `text`, the one just checked. */
  trash(path: string, text: string): UndoOperation;
  recreate(path: string, text: string, dateKeys: readonly string[]): UndoOperation;
  /** Status of any operation of the four families, reconciled with Obsidian. */
  operationStatus(planRef: string): Promise<UndoReceipt>;
  /** Folders a move created for its destination. */
  createdFolders(planRef: string): Promise<string[]>;
  /**
   * Asked when the vault does not show the effect. Any answer means that the Bridge guarantees that no attempt can still
   * produce one: `none`, there was none; `unknown`, Obsidian was restarted since; `ended`, a request did arrive, and is over.
   */
  effectOver(planRef: string): Promise<"none" | "unknown" | "ended" | undefined>;
  /** Read-only checks of Obsidian itself. Throw its refusal. */
  /** `paths`: the note and every file whose links Obsidian would look at or rewrite. `free` stands for `to` while a note of the group holds it. */
  checkMove(from: string, free: string, to: string, names: NamesTaken): Promise<{ paths: string[]; others: string[] }>;
  checkRecreate(path: string): Promise<void>;
  checkTrash(path: string): Promise<{ backlinks: string[] }>;
  /** The note each link path leads to from `source`; `undefined` when this Bridge cannot tell. */
  resolveLinks(source: string, links: readonly string[]): Promise<Array<string | null> | undefined>;
}

export const reasonOf = (error: unknown): string | undefined => {
  const reason = error instanceof McpError ? error.details?.reasonCode ?? error.details?.reason : undefined;
  return typeof reason === "string" ? reason : undefined;
};
export const isUnavailable = (error: unknown): boolean => error instanceof McpError &&
  [BaseErrorCode.SERVICE_UNAVAILABLE, BaseErrorCode.TIMEOUT].includes(error.code);

/** Asks the Bridge, when it offers it, how Obsidian resolves links written in a note. */
export async function resolveLinksThroughBridge(rest: ObsidianRestApiService, status: unknown, source: string,
  links: readonly string[]): Promise<Array<string | null> | undefined> {
  if ((status as { noteLinks?: { resolve?: unknown } } | null)?.noteLinks?.resolve !== true) return undefined;
  // One request holds two hundred links.
  if (links.length > 200) {
    const first = await resolveLinksThroughBridge(rest, status, source, links.slice(0, 200)), others = first && await resolveLinksThroughBridge(rest, status, source, links.slice(200));
    return others && [...first, ...others];
  }
  const answer = await rest.resolveNoteLinks({ contractVersion: 1, path: source, links: [...links] },
    requestContextService.createRequestContext({ operation: "ResolveNoteLinks" })) as { path?: unknown; targets?: unknown };
  return answer?.path === source && Array.isArray(answer.targets) && answer.targets.length === links.length &&
    answer.targets.every((target) => target === null || typeof target === "string") ? answer.targets : undefined;
}
