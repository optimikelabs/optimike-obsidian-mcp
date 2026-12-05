import type { SQLInputValue, SQLOutputValue, StatementSync } from "node:sqlite";

// Iterates a statement while keeping it referenced until its last row. Node 22.13 to 22.15
// finalize a statement whose iteration is still running once the optimized code no longer keeps
// it: a temporary receiver, but also a local variable that is not used after the loop starts
// ("statement has been finalized", or a crash of the process). The generator below holds the
// statement for as long as the iteration lives. Measured on 22.13.1, 22.14.0 and 22.15.0;
// 22.16.0 keeps the statement.
export function rowsOf<T = Record<string, SQLOutputValue>>(
  statement: StatementSync,
  ...parameters: SQLInputValue[]
): IterableIterator<T> {
  return (function* () {
    yield* statement.iterate(...parameters) as unknown as Iterable<T>;
  })();
}
