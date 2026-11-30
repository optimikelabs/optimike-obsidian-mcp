/** Check a closed, ordered history of observations from one test vault.
 * A mismatch can equally mean missing observer coverage. Sync events must
 * come from the external writer or observer, never be guessed from a mismatch. */
export function verifyVaultWriteHistory(history) {
  const current = new Map();
  const operations = new Map();
  const errors = [];
  for (const [index, event] of history.entries()) {
    const report = (reason, path) => errors.push({ event: index + 1, reason, ...(path && { path }) });
    if (event.type === "initial" || event.type === "external") {
      current.set(event.path, event.sha256);
      continue;
    }
    if (event.type === "observe") {
      if (!current.has(event.path) || current.get(event.path) !== event.sha256) {
        report("unexplained_content_or_missing_observation", event.path);
      }
      continue;
    }
    if (event.type === "crash") continue;
    const op = operations.get(event.id);
    if (event.type === "requested" && !op) {
      operations.set(event.id, { edits: event.edits, state: event.type });
    } else if (!op || op.state !== "requested") {
      report("missing_request_or_duplicate_outcome");
    } else if (["confirmed", "failed", "uncertain"].includes(event.type)) {
      if (event.type === "confirmed") {
        for (const edit of op.edits) {
          if (!current.has(edit.path) || current.get(edit.path) !== edit.beforeSha256) report("confirmed_without_cas", edit.path);
        }
        for (const edit of op.edits) current.set(edit.path, edit.afterSha256);
      }
      op.state = event.type;
    } else report("unknown_event");
  }
  for (const op of operations.values()) {
    if (op.state === "requested") errors.push({ reason: "missing_outcome" });
  }
  return errors;
}
