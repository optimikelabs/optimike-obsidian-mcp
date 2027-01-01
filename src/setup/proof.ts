import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { stopBackend } from "./backend.js";
import { startingClosedFolders } from "./closedFolders.js";
import { switchPositions, vaultAllowsWrites, WRITE_BRIDGE } from "./consent.js";
import { pluginStatus } from "./obsidian.js";
import { launcherPath } from "./paths.js";
import { enabledPlugins, readBundle } from "./plugins.js";
import { SetupStop } from "./report.js";
import type { InstallState } from "./state.js";

export const FIRST_NOTE = "Optimike MCP - first note.md";
const FIRST_NOTE_TEXT = "This note was created and verified by Optimike Obsidian MCP during its installation.\n\nYou can delete it.\n";

/** The first start of a fresh copy can be slow on a busy computer, while an antivirus reads it. */
const PATIENT = { timeout: 150_000 };

const CHECKED = [WRITE_BRIDGE, "obsidian-bases-bridge"];

type Result = Record<string, unknown> & { error?: { code?: string; message?: string } };

function failed(what: string, detail: string): SetupStop {
  return new SetupStop("PROOF_FAILED", `${what} ${detail}`, "Read the message to the user. Run the same command once more; if it fails again, stop and show them this output.");
}

/** The server alone would not notice a plugin that stops while it loads, above all in read-only mode. */
async function pluginsRun(state: InstallState, seconds: number): Promise<string | undefined> {
  const enabled = enabledPlugins(state.vault);
  const expected = readBundle(state.current.directory).bridges.filter((bridge) => CHECKED.includes(bridge.id) && enabled.includes(bridge.id));
  for (const { id, version } of expected) {
    // Obsidian loads its plugins one after the other, after Local REST API answers.
    const deadline = Date.now() + seconds * 1000;
    let running = (await pluginStatus(state.vault, id))?.version;
    while (running !== version && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      running = (await pluginStatus(state.vault, id))?.version;
    }
    if (running !== version) {
      throw failed(`The Obsidian plugin ${id} ${version}, delivered with version ${state.current.version},`, running ? `is not the one running: ${running} answers.` : "does not start in this vault.");
    }
  }
  return expected.length > 0 ? `Obsidian runs the plugins: ${expected.map(({ id, version }) => `${id} ${version}`).join(", ")}` : undefined;
}

/** Obsidian was seen learning of a new note 2 to 20 seconds late. */
const ARRIVAL_SECONDS = 25;
const JUST_ARRIVED_MS = 10 * 60_000;

/**
 * Compares the vault on disk with the one that answers, by the notes that reached this disk first. Those Obsidian does
 * not know yet are waited for, then only tolerated beside an older one whose text is the same on both sides.
 */
async function readsThisVault(vault: string, seconds: number, call: (name: string, args: Record<string, unknown>) => Promise<Result>): Promise<string> {
  const start = Date.now();
  const notes = fs
    .readdirSync(vault, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md") && !entry.name.startsWith("."))
    .flatMap(({ name }) => {
      const found = fs.statSync(path.join(vault, name), { throwIfNoEntry: false });
      // Neither date comes with a copied or synchronized file: both say when it reached this disk, or changed there.
      return found ? [{ name, since: Math.max(found.ctimeMs, found.birthtimeMs) }] : [];
    })
    .sort((a, b) => a.since - b.since)
    .slice(0, 5);
  let missing: typeof notes;
  for (;;) {
    const listing = JSON.stringify(await call("obsidian_list_notes", { dirPath: "/", recursionDepth: 0, responseMode: "tree" })).normalize("NFC");
    missing = notes.filter(({ name }) => !listing.includes(JSON.stringify(name.normalize("NFC")).slice(1, -1)));
    if (missing.length === 0) return `it reads the vault ${path.basename(vault)}`;
    if (Date.now() - start > Math.min(seconds, ARRIVAL_SECONDS) * 1000) break;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  const settled = (note: { since: number }): boolean => start - note.since > JUST_ARRIVED_MS;
  const unknown = missing.filter(settled).length;
  if (unknown > 0) throw failed("The server reads another vault:", `it does not list ${unknown} note(s) present in ${vault}.`);
  const plain = (text: unknown): string => String(text).replace(/^\uFEFF/u, "").replaceAll("\r\n", "\n");
  for (const { name } of notes.filter(settled)) {
    if (plain((await call("obsidian_read_note", { filePath: name })).content) !== plain(fs.readFileSync(path.join(vault, name), "utf8"))) {
      throw failed("The server reads another vault:", `its note "${name}" is not the one of ${vault}.`);
    }
    return `it reads the vault ${path.basename(vault)} (${missing.length} note(s) that have just arrived are not shown by Obsidian yet)`;
  }
  throw failed("Obsidian does not show the notes that have just arrived:", `${missing.length} note(s) present in ${vault} for less than ten minutes, and no older one to prove that the server reads this vault. Obsidian may need a moment to see them.`);
}

/**
 * Starts the server through the same launcher as the AI applications and
 * checks what the user will rely on. Without `writeNote`, nothing is written.
 */
export async function prove(state: InstallState, writeNote: boolean, seconds = 45): Promise<string[]> {
  const plugins = await pluginsRun(state, seconds);
  const proofs: string[] = plugins ? [plugins] : [];
  const client = new Client({ name: "optimike-setup", version: state.current.version });
  let log = "";
  const transport = new StdioClientTransport({ command: process.execPath, args: [launcherPath()], stderr: "pipe" });
  transport.stderr?.on("data", (chunk: Buffer) => (log = (log + chunk.toString("utf8")).slice(-2000)));
  const call = async (name: string, args: Record<string, unknown>): Promise<Result> => {
    const answer = await client.callTool({ name, arguments: args }, PATIENT);
    const text = (answer.content as Array<{ text?: string }> | undefined)?.[0]?.text;
    const result = (answer.structuredContent ?? JSON.parse(text ?? "{}")) as Result;
    if (answer.isError || result.error) {
      throw failed(`${name} was refused:`, `${result.error?.code ?? ""} ${result.error?.message ?? text ?? ""}`.trim());
    }
    return result;
  };
  try {
    try {
      await client.connect(transport, PATIENT);
    } catch (error) {
      const reason = log.split("\n").filter((line) => line.trim() && !/Warning|--trace-warnings/u.test(line)).slice(-3).join(" ");
      throw failed("The server did not start.", reason || (error as Error).message);
    }
    type Runtime = { packageVersion?: string; configuration?: { writeMode?: string } } | undefined;
    let closedCount = 0;
    const ask = async (): Promise<Runtime> => {
      const status = await call("obsidian_runtime_status", {});
      closedCount = (status.deniedFolders as { closedFolderCount?: number } | undefined)?.closedFolderCount ?? 0;
      return status.runtime as Runtime;
    };
    const expected = startingClosedFolders(state).length;
    let runtime = await ask();
    // A server that was already starting when the state changed may have taken the port.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (runtime?.packageVersion === state.current.version && runtime.configuration?.writeMode === state.writeMode && closedCount === expected) break;
      await stopBackend(state.backendPort);
      runtime = await ask();
    }
    if (runtime?.packageVersion !== state.current.version) {
      throw failed("Another version answers:", `${runtime?.packageVersion} instead of ${state.current.version}.`);
    }
    if (runtime.configuration?.writeMode !== state.writeMode) {
      throw failed("Unexpected write mode:", `${runtime.configuration?.writeMode} instead of ${state.writeMode}.`);
    }
    if (closedCount !== expected) throw failed("The closed folders are not applied:", `the server closes ${closedCount} folder(s) instead of ${expected}.`);
    proofs.push(`server ${runtime.packageVersion} answers, write mode ${state.writeMode}${expected > 0 ? `, folders closed to the AI: ${expected}` : ""}`);

    proofs.push(await readsThisVault(state.vault, seconds, call));

    if (state.writeMode !== "readonly" && !vaultAllowsWrites(state.vault)) {
      // Their choice, made in the settings of the plugin: neither a failure nor ours to change.
      proofs.push(`the settings of the plugin in Obsidian stay as they are: ${switchPositions(state.vault)} (no note creation was tried)`);
    } else if (state.writeMode !== "readonly") {
      const exists = fs.existsSync(path.join(state.vault, FIRST_NOTE));
      const idempotencyKey = `setup-${randomUUID()}`;
      // A plan goes through the Obsidian plugin and changes nothing.
      const target = exists || !writeNote ? `Optimike MCP - check ${randomUUID().slice(0, 8)}.md` : FIRST_NOTE;
      const plan = await call("obsidian_note_create_plan", { path: target, content: FIRST_NOTE_TEXT, idempotencyKey });
      if (plan.applyAllowed !== true) throw failed("The plugin refuses to create a note:", JSON.stringify(plan.nextAction));
      if (target === FIRST_NOTE) {
        let receipt = await call("obsidian_note_create_apply", { planRef: plan.planRef, idempotencyKey });
        const settled = (): boolean =>
          receipt.outcome === "committed" && (receipt.postflight as { status?: string } | undefined)?.status === "verified";
        for (let attempt = 0; attempt < 10 && !settled(); attempt += 1) {
          await new Promise((resolve) => setTimeout(resolve, 1500));
          receipt = await call("obsidian_note_create_status", { planRef: plan.planRef });
        }
        if (!settled()) throw failed("The first note is not verified:", `outcome ${String(receipt.outcome)}.`);
        proofs.push(`note "${FIRST_NOTE}" created: committed and verified`);
      } else {
        proofs.push("the Obsidian plugin accepts a new note (checked without writing one)");
      }
    }
    return proofs;
  } catch (error) {
    throw error instanceof SetupStop ? error : failed("The check stopped:", (error as Error).message);
  } finally {
    await client.close().catch(() => undefined);
  }
}
