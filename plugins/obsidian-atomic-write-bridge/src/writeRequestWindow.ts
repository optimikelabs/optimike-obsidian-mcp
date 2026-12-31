import fs from "node:fs";
import type { Modal } from "obsidian";
import { readWriteRequest } from "../../../src/setup/writeRequest.js";

type Host = {
  file: string;
  vault: string;
  allowed: () => boolean;
  /** Turns on the two switches of the settings screen and saves them. */
  allow: () => Promise<void>;
  window: () => Modal;
  notice: (text: string) => void;
  text: (english: string, french: string) => string;
};

/**
 * Shows a pending `setup --writes on` to the person. Only a click on "Allow"
 * turns writing on; every other end leaves the vault read-only.
 */
export function createWriteRequestWindow(host: Host) {
  let shown: { modal: Modal; id: string } | null = null;
  const forget = (): void => fs.rmSync(host.file, { force: true });

  const answer = async (allow: boolean): Promise<void> => {
    const asked = shown;
    if (!asked) return;
    shown = null;
    asked.modal.close();
    try {
      if (!allow) return;
      // Withdrawn, replaced or expired while the window was open.
      if (readWriteRequest(host.file, host.vault) !== asked.id) {
        host.notice(host.text(
          "This request is no longer valid, so the vault stays read-only. Ask your AI to run the command again.",
          "Cette demande n’est plus valable : le coffre reste en lecture seule. Demandez à votre IA de relancer la commande.",
        ));
        return;
      }
      await host.allow();
    } finally {
      // Last: the installer reads the switches once the request is gone.
      forget();
    }
  };

  return {
    pending: (): boolean => fs.existsSync(host.file),
    review(): void {
      if (!fs.existsSync(host.file)) return;
      const id = readWriteRequest(host.file, host.vault);
      if (!id || host.allowed()) return forget();
      if (shown) {
        shown.id = id;
        return;
      }
      const modal = host.window();
      shown = { modal, id };
      const t = host.text;
      modal.titleEl.setText(t("Let your AI write in this vault?", "Laisser votre IA écrire dans ce coffre ?"));
      modal.contentEl.createEl("p", { text: t(
        "If you allow it, your AI can change and create notes in this vault. Moving and deleting notes stay off.",
        "Si vous l’autorisez, votre IA pourra modifier et créer des notes dans ce coffre. Déplacer et supprimer des notes reste interdit.",
      ) });
      modal.contentEl.createEl("p", { text: t(
        "Allow it only if you asked for it. You can change your mind in the settings of Optimike Atomic Write Bridge.",
        "Autorisez seulement si vous l’avez demandé. Vous pourrez changer d’avis dans les réglages d’Optimike Atomic Write Bridge.",
      ) });
      const buttons = modal.contentEl.createDiv({ cls: "modal-button-container" });
      const allow = buttons.createEl("button", { text: t("Allow", "Autoriser") });
      const refuse = buttons.createEl("button", { text: t("Keep read-only", "Garder la lecture seule") });
      allow.addEventListener("click", () => void answer(true));
      refuse.addEventListener("click", () => void answer(false));
      // Escape, the cross and a click outside are a refusal too.
      modal.onClose = () => void answer(false);
      modal.open();
      // The window may open while the person types: Enter must not allow anything.
      refuse.focus();
    },
    /** The plugin stops: nobody answered, so the request stays for its next start. */
    dispose(): void {
      const modal = shown?.modal;
      shown = null;
      modal?.close();
    },
  };
}
