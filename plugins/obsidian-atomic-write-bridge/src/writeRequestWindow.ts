import fs from "node:fs";
import type { Modal } from "obsidian";
import { readWriteRequest, writeRequest, type WriteAnswer } from "../../../src/setup/writeRequest.js";

type Host = {
  /** Read each time: its name follows the name of the computer. */
  readonly file: string;
  vault: string;
  allowed: () => boolean;
  /** Changes the person has already opened with their own switches: the click makes them usable by the AI. */
  open: () => { moves: boolean; deletes: boolean };
  /** Turns on the two switches of the settings screen and saves them; throws when they are not saved. */
  allow: () => Promise<void>;
  window: () => Modal;
  notice: (text: string) => void;
  text: (english: string, french: string) => string;
};

/**
 * Shows a pending `setup --writes on` to the person, and leaves their answer in
 * place of the request. Only a click on "Allow" turns writing on.
 */
export function createWriteRequestWindow(host: Host) {
  let shown: { modal: Modal; id: string } | null = null;
  const waiting = (): string | undefined => {
    const request = readWriteRequest(host.file, host.vault);
    return request && !request.answer ? request.id : undefined;
  };

  const answer = async (choice: WriteAnswer): Promise<void> => {
    const asked = shown;
    if (!asked) return;
    shown = null;
    asked.modal.close();
    // Withdrawn, replaced or expired while the window was open.
    if (waiting() !== asked.id) {
      if (choice === "allowed") host.notice(host.text(
        "This request is no longer valid, so nothing changes. Ask your AI to run the command again.",
        "Cette demande n’est plus valable : rien ne change. Demandez à votre IA de relancer la commande.",
      ));
      return;
    }
    try {
      if (choice === "allowed") await host.allow();
      // Last: the installer believes this answer, not the switches.
      fs.writeFileSync(host.file, writeRequest(asked.id, host.vault, Date.now(), choice));
    } catch {
      // No answer was left: the installer goes on waiting, or asks again.
      host.notice(host.text(
        "Your answer could not be saved, so your AI is not allowed to write. Check the free space and the rights of the vault folder, then ask your AI to run the command again.",
        "Votre réponse n’a pas pu être enregistrée : votre IA n’est pas autorisée à écrire. Vérifiez l’espace libre et les droits du dossier du coffre, puis demandez à votre IA de relancer la commande.",
      ));
    }
  };

  return {
    pending: (): boolean => waiting() !== undefined,
    review(): void {
      const id = waiting();
      if (!id) {
        // Damaged or too old: void for good. An answer stays until the installer reads it.
        if (!readWriteRequest(host.file, host.vault)) fs.rmSync(host.file, { force: true });
        return;
      }
      if (shown) {
        shown.id = id;
        return;
      }
      const modal = host.window();
      shown = { modal, id };
      const t = host.text;
      modal.titleEl.setText(t("Let your AI write in this vault?", "Laisser votre IA écrire dans ce coffre ?"));
      const { moves, deletes } = host.open();
      modal.contentEl.createEl("p", { text: moves && deletes ? t(
        "If you allow it, your AI can change, create, move and delete notes in this vault: “Allow note moves and renames” and “Allow note deletion” are already on in the settings of Optimike Atomic Write Bridge.",
        "Si vous l’autorisez, votre IA pourra modifier, créer, déplacer et supprimer des notes dans ce coffre : « Autoriser les déplacements natifs gouvernés » et « Autoriser les suppressions gouvernées de notes » sont déjà activés dans les réglages d’Optimike Atomic Write Bridge.",
      ) : moves ? t(
        "If you allow it, your AI can change, create and move notes in this vault: “Allow note moves and renames” is already on in the settings of Optimike Atomic Write Bridge. This does not allow it to delete notes.",
        "Si vous l’autorisez, votre IA pourra modifier, créer et déplacer des notes dans ce coffre : « Autoriser les déplacements natifs gouvernés » est déjà activé dans les réglages d’Optimike Atomic Write Bridge. Cela ne lui permet pas de supprimer des notes.",
      ) : deletes ? t(
        "If you allow it, your AI can change, create and delete notes in this vault: “Allow note deletion” is already on in the settings of Optimike Atomic Write Bridge. This does not allow it to move notes.",
        "Si vous l’autorisez, votre IA pourra modifier, créer et supprimer des notes dans ce coffre : « Autoriser les suppressions gouvernées de notes » est déjà activé dans les réglages d’Optimike Atomic Write Bridge. Cela ne lui permet pas de déplacer des notes.",
      ) : t(
        "If you allow it, your AI can change and create notes in this vault. This does not allow it to move or delete notes.",
        "Si vous l’autorisez, votre IA pourra modifier et créer des notes dans ce coffre. Cela ne lui permet ni de déplacer ni de supprimer des notes.",
      ) });
      if (host.allowed()) modal.contentEl.createEl("p", { text: t(
        "The write settings of this vault are already on, but this installation is still read-only. If you keep it that way, nothing changes.",
        "Les réglages d’écriture de ce coffre sont déjà activés, mais cette installation est encore en lecture seule. Si vous la gardez ainsi, rien ne change.",
      ) });
      modal.contentEl.createEl("p", { text: t(
        "Allow it only if you asked for it. You can stop it at any time in the settings of Optimike Atomic Write Bridge.",
        "Autorisez seulement si vous l’avez demandé. Vous pourrez l’arrêter à tout moment dans les réglages d’Optimike Atomic Write Bridge.",
      ) });
      const buttons = modal.contentEl.createDiv({ cls: "modal-button-container" });
      // Read-only first: someone typing Tab, then Enter, does not allow anything.
      const refuse = buttons.createEl("button", { text: t("Keep read-only", "Garder la lecture seule") });
      const allow = buttons.createEl("button", { text: t("Allow", "Autoriser") });
      refuse.addEventListener("click", () => void answer("refused"));
      allow.addEventListener("click", () => void answer("allowed"));
      // Escape, the cross and a click outside are a refusal too.
      modal.onClose = () => void answer("refused");
      // The window may open while the person types, and Obsidian focuses the first element that
      // accepts it: the text, where Enter and Space do nothing. Tab then reaches the buttons.
      modal.contentEl.tabIndex = 0;
      modal.open();
      modal.contentEl.focus();
    },
    /** The plugin stops: nobody answered, so the request stays for its next start. */
    dispose(): void {
      const modal = shown?.modal;
      shown = null;
      modal?.close();
    },
  };
}
