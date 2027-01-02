/** Closed texts: this server could not write its own files. None quotes a path. */
export const DISK_FULL_MESSAGES = {
  disk_full:
    "The disk that holds this server's own files is full, so nothing was written in the vault. Ask the person to free some space, then plan again with a new idempotencyKey.",
  disk_full_after_write:
    "The disk that holds this server's own files is full, so the result of this write could not be recorded: it may have happened. Ask the person to free some space, then read the status of this operation before anything else.",
} as const;
