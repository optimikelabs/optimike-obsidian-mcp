// Comparator "purge": the headless journal sweep of governed writes (src/services/operations/headlessJournalSweep.ts,
// PR #255). It is detected but not driven yet: sweepHeadlessJournal(vault, journal, planDigest?) reads the rows and
// .bak files that real governed writes leave behind (FilesystemNoteBackend), and the corpus has no way to produce
// them without running those writes. Every purge witness is therefore documentary and reported "non couvert".
// To drive it: create the rows with the governed write path itself (as the #255 review's probes did), age them by
// 40 days, then call sweepHeadlessJournal in dry-run and apply, and compare kept .bak files and rows with `expect`.
import { existsSync } from "node:fs";
import path from "node:path";

export async function loadPurge(checkout) {
  const entry = path.join(checkout, "src", "services", "operations", "headlessJournalSweep.ts");
  return existsSync(entry) ? { entry } : null;
}
export function purgeApplies() { return false; }
export async function runPurge() { return null; }
export function judgePurge() { return { status: "non couvert", problems: [] }; }
