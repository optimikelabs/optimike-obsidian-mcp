import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { readIfPresent, writeAtomic } from "./files.js";
import { pluginDirectory } from "./localRest.js";
import { runCommand } from "./obsidian.js";
import { EXIT, SetupStop } from "./report.js";
import type { VaultRecord } from "./state.js";
import { readWriteRequest, REVIEW_WRITE_REQUEST_COMMAND, WRITE_REQUEST_FILE, WRITE_REQUEST_LIFETIME_MS, writeRequest } from "./writeRequest.js";

export const WRITE_BRIDGE = "obsidian-atomic-write-bridge";
export const WRITE_SWITCHES = ["allowWrites", "allowNoteCreates"];
export const writeBridgeSettings = (vault: string): string => path.join(pluginDirectory(vault, WRITE_BRIDGE), "data.json");
const requestFile = (vault: string): string => path.join(pluginDirectory(vault, WRITE_BRIDGE), WRITE_REQUEST_FILE);

function switches(vault: string): Record<string, unknown> {
  try {
    const settings = JSON.parse(readIfPresent(writeBridgeSettings(vault))?.toString("utf8") ?? "{}") as Record<string, unknown> | null;
    return Object.fromEntries(WRITE_SWITCHES.map((key) => [key, settings?.[key] ?? null]));
  } catch {
    // Damaged, or Obsidian is writing it at this very moment: not an agreement.
    return {};
  }
}

/** What the person has decided in Obsidian, by the window or by the settings screen. */
export const vaultAllowsWrites = (vault: string): boolean => {
  const current = switches(vault);
  return WRITE_SWITCHES.every((key) => current[key] === true);
};

export function withdrawWriteRequest(record: VaultRecord): void {
  fs.rmSync(requestFile(record.path), { force: true });
  delete record.writeRequest;
}

/** Has the plugin ask the person. Nothing here can turn writing on. */
export async function askInObsidian(record: VaultRecord, seconds: number, save: () => void): Promise<"allowed" | "refused"> {
  const vault = record.path;
  const file = requestFile(vault);
  const deadline = Date.now() + seconds * 1000;
  const settle = (answer: "allowed" | "refused"): "allowed" | "refused" => {
    withdrawWriteRequest(record);
    save();
    return answer;
  };
  const asked = record.writeRequest;
  const recent = asked !== undefined && Date.now() - asked.askedAt < WRITE_REQUEST_LIFETIME_MS;
  // Without a recent request of ours still waiting or just answered, ask anew.
  if (!recent || (fs.existsSync(file) && readWriteRequest(file, vault) !== asked.id)) {
    record.writesBefore ??= switches(vault);
    record.writeRequest = { id: randomUUID(), askedAt: Date.now() };
    save();
    writeAtomic(file, writeRequest(record.writeRequest.id, vault, record.writeRequest.askedAt));
  }
  await runCommand(vault, `${WRITE_BRIDGE}:${REVIEW_WRITE_REQUEST_COMMAND}`);
  for (;;) {
    // The plugin saves the switches first and removes the request last.
    const answered = !fs.existsSync(file);
    if (vaultAllowsWrites(vault)) return settle("allowed");
    if (answered) return settle("refused");
    if (Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new SetupStop(
    "WAITING_FOR_WRITE_ANSWER",
    "The server is installed and can only read. Obsidian is asking the user whether the AI may also write in this vault.",
    'Ask the user to look at Obsidian: a window asks "Let your AI write in this vault?". They choose "Allow" or "Keep read-only" themselves. Then run the same command again. Do not answer in their place.',
    EXIT.needsAction,
  );
}
