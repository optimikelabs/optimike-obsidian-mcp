import { BaseErrorCode, McpError } from "../types-global/errors.js";

/** Local guard until the shared vault path identity is available. */
export function baseRowNfcCollisions(paths: Iterable<string>): ReadonlySet<string> {
  const spellings = new Map<string, string>();
  const collisions = new Set<string>();
  for (const path of paths) {
    const identity = path.normalize("NFC");
    const first = spellings.get(identity);
    if (first === undefined) spellings.set(identity, path);
    else if (path !== first) collisions.add(identity);
  }
  return collisions;
}

export function assertBaseRowNfcIdentity(path: string, collisions: ReadonlySet<string>): void {
  if (collisions.has(path.normalize("NFC"))) {
    throw new McpError(BaseErrorCode.CONFLICT, "A Base row path has multiple NFC-equivalent disk spellings.", {
      reasonCode: "path_normalization_collision",
    });
  }
}
