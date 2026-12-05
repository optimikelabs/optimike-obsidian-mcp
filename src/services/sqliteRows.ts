import type { StatementSync } from "node:sqlite";

// Iterates a statement while keeping it referenced until its last row. Node 22.13 to 22.15
// finalize a statement that is only the receiver of a running iteration when the garbage
// collector runs ("statement has been finalized", then a crash of the process). The closure
// below holds the statement for as long as the iteration lives; measured on 22.13.1 and 22.15.0.
export function rowsOf<T>(statement: StatementSync): IterableIterator<T> {
  return (function* () {
    yield* statement.iterate() as unknown as Iterable<T>;
  })();
}
