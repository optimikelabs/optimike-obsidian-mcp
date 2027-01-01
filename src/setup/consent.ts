import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { readIfPresent, writeAtomic } from "./files.js";
import { pluginDirectory } from "./localRest.js";
import { runCommand } from "./obsidian.js";
import { EXIT, SetupStop } from "./report.js";
import type { VaultRecord } from "./state.js";
import { readWriteRequest, REVIEW_WRITE_REQUEST_COMMAND, sameQuestion, WRITE_REQUEST_LIFETIME_MS, writeRequest, writeRequestFile, type WriteAnswer } from "./writeRequest.js";

export const WRITE_BRIDGE = "obsidian-atomic-write-bridge";
export const WRITE_SWITCHES = ["allowWrites", "allowNoteCreates"];
export const writeBridgeSettings = (vault: string): string => path.join(pluginDirectory(vault, WRITE_BRIDGE), "data.json");
/** What each switch opens, with the words of the settings screen. Not deletion: only undoing a creation uses it. */
const CHANGES = [
  { key: "allowWrites", verb: "edit", noun: "editing", english: "Allow note edits", french: "Autoriser les écritures atomiques" },
  { key: "allowNoteCreates", verb: "create", noun: "creating", english: "Allow note creation", french: "Autoriser la création exclusive de notes" },
  { key: "allowNativeMoves", verb: "move", noun: "moving", english: "Allow note moves and renames", french: "Autoriser les déplacements natifs gouvernés" },
] as const;
const requestFile = (vault: string): string => path.join(pluginDirectory(vault, WRITE_BRIDGE), writeRequestFile(vault));

function switches(vault: string, keys: readonly string[] = WRITE_SWITCHES): Record<string, unknown> {
  try {
    const settings = JSON.parse(readIfPresent(writeBridgeSettings(vault))?.toString("utf8") ?? "{}") as Record<string, unknown> | null;
    return Object.fromEntries(keys.map((key) => [key, settings?.[key] ?? null]));
  } catch {
    // Damaged, or Obsidian is writing it at this very moment: not an agreement.
    return {};
  }
}

/** The switches of the plugin. They say what it accepts now, not who turned them on: they may be copied or synced. */
export const vaultAllowsWrites = (vault: string): boolean => {
  const current = switches(vault);
  return WRITE_SWITCHES.every((key) => current[key] === true);
};

const list = (words: string[]): string => words.join(", ").replace(/, (?=[^,]*$)/u, " and ");

/** The settings of the plugin, one by one. */
export function switchPositions(vault: string): string {
  const current = switches(vault, CHANGES.map(({ key }) => key));
  return CHANGES.map(({ key, noun }) => `${noun} ${current[key] === true ? "on" : "off"}`).join(", ");
}

/** For the end of the installation, when the server may write: what the AI can do now, what stays closed, and where to open it. */
export function whatIsOpen(vault: string, writeMode: "guarded" | "full"): string {
  const current = switches(vault, CHANGES.map(({ key }) => key));
  // A guarded server refuses to move notes, whatever this switch says.
  const byServer = CHANGES.filter(({ key }) => writeMode === "guarded" && key === "allowNativeMoves");
  const decided = CHANGES.filter((change) => !byServer.includes(change));
  const open = decided.filter(({ key }) => current[key] === true);
  const closed = decided.filter(({ key }) => current[key] !== true);
  if (open.length === 0) {
    return "Writing is turned off in the settings of the plugin in Obsidian: the AI can read this vault and cannot change it. Only the user turns it on again.";
  }
  const names = (language: "english" | "french"): string => closed.map((change) => `"${change[language]}"`).join(", ");
  return `The AI can now ${list(open.map(({ verb }) => verb))} notes in this vault.` +
    (closed.length === 0 ? "" : ` Still closed: ${list(closed.map(({ noun }) => noun))} notes. Only the user opens this, in Obsidian: Settings → Community plugins → Optimike Atomic Write Bridge → ${names("english")} (in French: Paramètres → Modules complémentaires → Optimike Atomic Write Bridge → ${names("french")}).`) +
    (byServer.length === 0 ? "" : " This installation does not let the AI move notes. If the user wants to decide this in Obsidian: npx -y optimike-obsidian-mcp@latest setup --writes on. Obsidian then asks them again.") +
    " This installation does not delete the user's notes. Undoing a creation moves the note the AI just created to the trash, if \"Allow note deletion\" is on.";
}

/** Removes our request, also under the name it had before this computer was renamed; those of other computers stay. */
export function withdrawWriteRequest(record: VaultRecord): void {
  fs.rmSync(requestFile(record.path), { force: true });
  const directory = pluginDirectory(record.path, WRITE_BRIDGE);
  const id = record.writeRequest?.id;
  if (id && fs.existsSync(directory)) {
    for (const name of fs.readdirSync(directory).filter((entry) => /^write-request-[0-9a-f]{16}\.json$/u.test(entry))) {
      const file = path.join(directory, name);
      if (readIfPresent(file)?.includes(`"${id}"`)) fs.rmSync(file, { force: true });
    }
  }
  delete record.writeRequest;
}

/** How long a request must be missing: a sync tool or a plugin may be rewriting the file. */
const LOST_AFTER_MS = 1000;

/**
 * Has the plugin ask the person, and returns what they answered to this very request.
 * A request that disappears is not an answer: it is put back once, then the run stops.
 * Nothing here can turn writing on or open a folder. The caller saves the answer, then withdraws the request.
 * With `reopen`, the question is about these closed folders; an answer about anything else is not one.
 */
export async function askInObsidian(record: VaultRecord, seconds: number, save: () => void, reopen?: string[]): Promise<WriteAnswer> {
  const vault = record.path;
  if (record.writeRequest && !sameQuestion(record.writeRequest.reopen, reopen)) withdrawWriteRequest(record);
  const file = requestFile(vault);
  const deadline = Date.now() + seconds * 1000;
  const ask = (): void => {
    const asked = record.writeRequest;
    if (!reopen && !vaultAllowsWrites(vault)) record.writesBefore ??= switches(vault);
    // The same question put back keeps its identifier: an answer being given stays valid.
    if (!asked || Date.now() - asked.askedAt >= WRITE_REQUEST_LIFETIME_MS) {
      withdrawWriteRequest(record);
      record.writeRequest = { id: randomUUID(), askedAt: Date.now(), ...(reopen && { reopen }) };
    }
    save();
    writeAtomic(file, writeRequest(record.writeRequest!.id, vault, record.writeRequest!.askedAt, undefined, reopen));
  };
  let lostAt: number | undefined;
  for (let questions = 0; ; ) {
    const found = readWriteRequest(file, vault);
    const answer = found && found.id === record.writeRequest?.id && sameQuestion(found.reopen, reopen) ? (found.answer ?? "waiting") : undefined;
    if (answer === "refused") return answer;
    // Turned off again since that click: the click is void, and only a new one counts.
    const isVoid = answer === "allowed" && !reopen && !vaultAllowsWrites(vault);
    if (answer === "allowed" && !isVoid) return answer;
    if (answer === "waiting") lostAt = undefined;
    else lostAt ??= Date.now();
    const lost = lostAt !== undefined && (questions === 0 || Date.now() - lostAt >= LOST_AFTER_MS);
    if (lost && questions === 2) break;
    if (lost) {
      if (isVoid) delete record.writeRequest;
      ask();
      lostAt = undefined;
    }
    if (lost || questions === 0) {
      questions += 1;
      await runCommand(vault, `${WRITE_BRIDGE}:${REVIEW_WRITE_REQUEST_COMMAND}`);
    }
    if (Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  const [code, now] = reopen
    ? ["WAITING_FOR_FOLDER_ANSWER", "These folders are still closed to the AI."]
    : ["WAITING_FOR_WRITE_ANSWER", "The server is installed and can only read."];
  if (lostAt !== undefined) {
    throw new SetupStop(
      code!,
      `${now} The question to the user disappeared from the vault before they answered: this is not a refusal.`,
      "Tell the user that a sync tool or another program may be removing it. Then run the same command again, once: it asks again. If this message comes back, stop and show it to them.",
      EXIT.needsAction,
    );
  }
  throw new SetupStop(
    code!,
    `${now} Obsidian is asking the user whether the AI may ${reopen ? "see them again" : "also write in this vault"}.`,
    `Ask the user to look at Obsidian: a window asks "${reopen ? "Open these folders to your AI again?" : "Let your AI write in this vault?"}". They choose "Allow" or "${reopen ? "Keep closed" : "Keep read-only"}" themselves. Then run the same command again. Do not answer in their place.`,
    EXIT.needsAction,
  );
}
