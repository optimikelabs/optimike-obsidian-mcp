import fs from "node:fs";
import type { Modal } from "obsidian";
import { readWriteRequest, sameQuestion, writeRequest, type WriteAnswer, type WriteRequest } from "../../../src/setup/writeRequest.js";

type Host = {
  /** Read each time: its name follows the name of the computer. */
  readonly file: string;
  vault: string;
  allowed: () => boolean;
  /** The person already turned moves on with their own switch: the click makes them usable by the AI. */
  movesOpen: () => boolean;
  /** Turns on the two switches of the settings screen and saves them; throws when they are not saved. */
  allow: () => Promise<void>;
  window: () => Modal;
  notice: (text: string) => void;
  text: (english: string, french: string) => string;
};

/** The installed server has no other use for that switch. */
const UNDO_EN = "Undoing a creation moves the note your AI just created to the trash, if “Allow note deletion” is on.";
const UNDO_FR = "Annuler une création met à la corbeille la note que votre IA vient de créer, si « Autoriser les suppressions gouvernées de notes » est activé.";

/**
 * Shows a pending `setup --writes on` or `--reopen-folders` to the person, and leaves their
 * answer in place of the request. Only a click on "Allow" turns writing on, or opens a folder.
 */
export function createWriteRequestWindow(host: Host) {
  let shown: { modal: Modal; id: string; reopen?: string[] } | null = null;
  const waiting = (): WriteRequest | undefined => {
    const request = readWriteRequest(host.file, host.vault);
    return request && !request.answer ? request : undefined;
  };
  /** Closed without an answer. */
  const dismiss = (): void => {
    const modal = shown?.modal;
    shown = null;
    modal?.close();
  };

  const answer = async (choice: WriteAnswer): Promise<void> => {
    const asked = shown;
    if (!asked) return;
    shown = null;
    asked.modal.close();
    // Withdrawn, replaced or expired while the window was open.
    const request = waiting();
    if (request?.id !== asked.id || !sameQuestion(request.reopen, asked.reopen)) {
      if (choice === "allowed") host.notice(host.text(
        "This request is no longer valid, so nothing changes. Ask your AI to run the command again.",
        "Cette demande n’est plus valable : rien ne change. Demandez à votre IA de relancer la commande.",
      ));
      return;
    }
    try {
      if (choice === "allowed" && !asked.reopen) await host.allow();
      // Last: the installer believes this answer, not the switches.
      fs.writeFileSync(host.file, writeRequest(asked.id, host.vault, Date.now(), choice, asked.reopen));
    } catch {
      // No answer was left: the installer goes on waiting, or asks again.
      if (asked.reopen) host.notice(host.text(
        "Your answer could not be saved, so these folders stay closed. Check the free space and the rights of the vault folder, then ask your AI to run the command again.",
        "Votre réponse n’a pas pu être enregistrée : ces dossiers restent fermés. Vérifiez l’espace libre et les droits du dossier du coffre, puis demandez à votre IA de relancer la commande.",
      ));
      else host.notice(host.text(
        "Your answer could not be saved, so your AI is not allowed to write. Check the free space and the rights of the vault folder, then ask your AI to run the command again.",
        "Votre réponse n’a pas pu être enregistrée : votre IA n’est pas autorisée à écrire. Vérifiez l’espace libre et les droits du dossier du coffre, puis demandez à votre IA de relancer la commande.",
      ));
    }
  };

  return {
    pending: (): boolean => waiting() !== undefined,
    review(): void {
      const request = waiting();
      if (!request) {
        // Damaged or too old: void for good. An answer stays until the installer reads it.
        if (!readWriteRequest(host.file, host.vault)) fs.rmSync(host.file, { force: true });
        return;
      }
      const { id, reopen } = request;
      if (shown && sameQuestion(shown.reopen, reopen)) {
        shown.id = id;
        return;
      }
      // Another question: a click must answer the text the person reads.
      dismiss();
      const modal = host.window();
      shown = { modal, id, reopen };
      const t = host.text;
      if (reopen) askToReopen(modal, reopen, t);
      else askToWrite(modal, t);
      const buttons = modal.contentEl.createDiv({ cls: "modal-button-container" });
      // The refusal first: someone typing Tab, then Enter, does not allow anything.
      const refuse = buttons.createEl("button", { text: reopen ? t("Keep closed", "Garder fermés") : t("Keep read-only", "Garder la lecture seule") });
      const allow = buttons.createEl("button", { text: t("Allow", "Autoriser") });
      refuse.addEventListener("click", () => void answer("refused"));
      allow.addEventListener("click", () => void answer("allowed"));
      // Escape, the cross and a click outside are a refusal too. An older window no longer answers.
      modal.onClose = () => void (shown?.modal === modal && answer("refused"));
      // The window may open while the person types, and Obsidian focuses the first element that
      // accepts it: the text, where Enter and Space do nothing. Tab then reaches the buttons.
      modal.contentEl.tabIndex = 0;
      modal.open();
      modal.contentEl.focus();
    },
    /** The plugin stops: nobody answered, so the request stays for its next start. */
    dispose: dismiss,
  };

  function askToReopen(modal: Modal, folders: string[], t: Host["text"]): void {
    modal.titleEl.setText(t("Open these folders to your AI again?", "Rouvrir ces dossiers à votre IA ?"));
    modal.contentEl.createEl("p", { text: t(
      "These folders are closed to your AI. If you allow it, it can read their notes again, and change them where you allowed writing:",
      "Ces dossiers sont fermés à votre IA. Si vous l’autorisez, elle pourra de nouveau lire leurs notes, et les modifier là où vous avez autorisé l’écriture :",
    ) });
    for (const folder of folders) modal.contentEl.createEl("p", { text: `• ${folder}` });
    modal.contentEl.createEl("p", { text: t("Allow it only if you asked for it.", "Autorisez seulement si vous l’avez demandé.") });
  }

  function askToWrite(modal: Modal, t: Host["text"]): void {
    modal.titleEl.setText(t("Let your AI write in this vault?", "Laisser votre IA écrire dans ce coffre ?"));
    modal.contentEl.createEl("p", { text: host.movesOpen() ? t(
      "If you allow it, your AI can change, create and move notes in this vault: “Allow note moves and renames” is already on in the settings of Optimike Atomic Write Bridge. This installation does not delete your notes. " + UNDO_EN,
      "Si vous l’autorisez, votre IA pourra modifier, créer et déplacer des notes dans ce coffre : « Autoriser les déplacements natifs gouvernés » est déjà activé dans les réglages d’Optimike Atomic Write Bridge. Cette installation ne supprime pas vos notes. " + UNDO_FR,
    ) : t(
      "If you allow it, your AI can change and create notes in this vault. This does not allow it to move notes, and this installation does not delete your notes. " + UNDO_EN,
      "Si vous l’autorisez, votre IA pourra modifier et créer des notes dans ce coffre. Cela ne lui permet pas de déplacer des notes, et cette installation ne supprime pas vos notes. " + UNDO_FR,
    ) });
    if (host.allowed()) modal.contentEl.createEl("p", { text: t(
      "The write settings of this vault are already on, but this installation is still read-only. If you keep it that way, nothing changes.",
      "Les réglages d’écriture de ce coffre sont déjà activés, mais cette installation est encore en lecture seule. Si vous la gardez ainsi, rien ne change.",
    ) });
    modal.contentEl.createEl("p", { text: t(
      "Allow it only if you asked for it. You can stop it at any time in the settings of Optimike Atomic Write Bridge.",
      "Autorisez seulement si vous l’avez demandé. Vous pourrez l’arrêter à tout moment dans les réglages d’Optimike Atomic Write Bridge.",
    ) });
  }
}
