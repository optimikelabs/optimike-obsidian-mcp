import { AsyncLocalStorage } from "node:async_hooks";

/** The tool call a write belongs to, as seen by the recorder of changes. */
export type ChangeTrace = {
  /** SHA-256 of the connection, never an identity. Undefined when it cannot be told apart from another one. */
  connection: string | undefined;
  /** Set by the recorder: the governed write described itself, the gate has nothing to add. */
  recorded: boolean;
};
/** The step of a run (an undo, a batch) that launched the write. */
export type RunTrace = { runId: string; index: number };

export const changeTrace = new AsyncLocalStorage<ChangeTrace>();
export const runTrace = new AsyncLocalStorage<RunTrace>();
