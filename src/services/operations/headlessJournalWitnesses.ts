import { lstatSync } from "node:fs";
import path from "node:path";
import { nativeNotePath } from "../nativeNoteMoveContract.js";
import { normalizeVaultPathIdentity } from "../vaultPathIdentity.js";
import type { ObsidianNoteReplacePlan } from "./obsidianNoteReplaceJournal.js";

export const filesystemOperationId = "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const operationIdPattern = new RegExp(`^${filesystemOperationId}$`, "u");

export function headlessWitnessNotePath(plan: ObsidianNoteReplacePlan): string {
  const logical = nativeNotePath(plan.path);
  const physical = nativeNotePath(plan.filesystem?.stagedDiskPath ?? logical);
  if (normalizeVaultPathIdentity(logical) !== normalizeVaultPathIdentity(physical)) {
    throw new Error("The recorded witness path does not match the sealed note.");
  }
  return physical;
}

export function headlessWitnesses(notePath: string, id: string) {
  if (!operationIdPattern.test(id)) throw new Error("Invalid headless operation id.");
  const parent = path.dirname(nativeNotePath(notePath));
  return [
    { area: "vault", name: path.join(parent, `.mcp-write-${id}.tmp`) },
    { area: "vault", name: path.join(parent, `.mcp-write-${id}.bak`) },
    { area: "state", name: `${id}.md` },
  ] as const;
}

export function headlessWitnessesAbsent(root: string, journal: string, plan: ObsidianNoteReplacePlan): boolean {
  try {
    return headlessWitnesses(headlessWitnessNotePath(plan), plan.operationId).every(({ area, name }) => {
      const filename = path.join(area === "vault" ? root : journal + ".removed", name);
      try { lstatSync(filename); return false; }
      catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
    });
  } catch { return false; }
}
