import type { TFile, Vault } from "obsidian";

/** Preserve the UTF-8 BOM that Vault.read can omit but Vault.process sees. */
export async function readNoteUtf8(vault: Vault, file: TFile): Promise<string> {
  return Buffer.from(await vault.readBinary(file)).toString("utf8");
}
