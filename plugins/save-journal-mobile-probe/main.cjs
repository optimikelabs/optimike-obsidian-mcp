const { Notice, Modal, Platform, Plugin, TFile } = require("obsidian");
const { openJournal, hash, append, verifiedRows, FILE_LIMIT, BYTE_LIMIT, ROW_LIMIT } = require("./journal.cjs");

const { install } = require("./intercept.cjs");

function randomId() {
  const words = crypto.getRandomValues(new Uint32Array(4));
  return Array.from(words, n => n.toString(16).padStart(8, "0")).join("");
}

function marker(bytes) {
  if (bytes.byteLength > 5) return null;
  const text = new TextDecoder().decode(bytes);
  const match = /^(P(?:0[1-9]|10))(?:\r?\n)?$/.exec(text);
  return match?.[1] ?? null;
}

function code(error) {
  return error?.name === "Error" ? error.message : error?.name ?? "ErreurInconnue";
}

async function optional(read) {
  try { return await read() ?? null; } catch { return null; }
}

module.exports = class MobileProbe extends Plugin {
  onload() {
    const vault = this.app.vault;
    if (vault.getName() !== "optimike-sync-test") {
      new Notice("Sonde inactive hors du coffre optimike-sync-test.");
      return;
    }
    this.session = randomId();
    this.tail = Promise.resolve();
    this.pending = 0;
    this.sequence = 0;
    this.maxGateMs = 0;
    this.failures = 0;
    this.latestFailure = null;
    this.maxCommitMs = null;
    this.durability = null;
    this.editorChanges = 0;
    const storageKey = "save-journal-mobile-probe-db";
    let key = this.app.loadLocalStorage(storageKey);
    if (!key) {
      key = randomId();
      this.app.saveLocalStorage(storageKey, key);
    }
    this.db = openJournal(key);
    this.db.catch(error => this.failed(error));
    this.app.workspace.onLayoutReady(() => {
      if (this.closed) return;
      for (const event of ["create", "modify"]) {
        this.registerEvent(vault.on(event, file => this.observe(event, file)));
      }
      this.registerEvent(this.app.workspace.on("editor-change", () => { this.editorChanges++; }));
    });
    this.addCommand({ id: "toggle", name: "Basculer événement seul / interception", callback: () => {
      try {
        if (this.hooks) {
          this.hooks.stop();
          this.hooks = null;
        } else {
          this.hooks = install(this, async (row, bytes) => {
            this.durability = await append(await this.db, {
              ...row, session: this.session, size: bytes.byteLength, sha256: await hash(bytes), step: marker(bytes), bytes
            });
          });
        }
        new Notice(this.hooks ? "Interception active" : "Événement seul");
      } catch (error) { this.failed(error); }
    } });
    this.addCommand({ id: "export", name: "Exporter le rapport", callback: async () => {
      try { this.showReport(await this.report()); }
      catch (error) { new Notice("Export impossible · " + code(error), 0); }
    } });
  }

  failed(error) {
    this.failures++;
    this.latestFailure = code(error);
    new Notice("Capture non confirmée · " + this.latestFailure, 0);
  }

  observe(event, file) {
    if (!(file instanceof TFile) || file.extension.toLowerCase() !== "md") return;
    const order = ++this.sequence;
    const path = file.path;
    const mode = this.hooks ? "interception" : "event";
    const observedAt = new Date().toISOString();
    const start = performance.now();
    if (file.stat.size > FILE_LIMIT || this.pending >= 8) {
      this.failed(new Error("FichierOuFileAttenteTropGrand"));
      return;
    }
    this.pending++;
    // Start the read in the event turn, even if a previous commit is pending.
    // The host can still overwrite the path before readBinary returns.
    let read;
    try {
      read = this.app.vault.readBinary(file).then(bytes => ({ bytes }), error => ({ error }));
    } catch (error) {
      this.pending--;
      this.failed(error);
      return;
    }
    this.tail = this.tail.then(async () => {
      const snapshot = await read;
      if ("error" in snapshot) throw snapshot.error;
      const bytes = snapshot.bytes;
      if (bytes.byteLength > FILE_LIMIT) throw new Error("FichierTropGrand");
      const sha256 = await hash(bytes);
      const step = marker(bytes);
      this.durability = await append(await this.db, {
        kind: "observation", mode, session: this.session, order, event, path, observedAt, size: bytes.byteLength, sha256, step, bytes
      });
      this.maxCommitMs = Math.max(this.maxCommitMs ?? 0, Math.round(performance.now() - start));
      if (step && !this.closed) new Notice(step + " enregistré dans le journal.", 1800);
    }).catch(error => this.failed(error)).finally(() => { this.pending--; });
  }

  async report() {
    await this.hooks?.drain();
    await this.tail;
    const rows = await verifiedRows(await this.db);
    const storage = globalThis.navigator?.storage;
    const estimate = await optional(() => storage?.estimate());
    return {
      format: 2, mode: this.hooks ? "interception" : "event", maxGateMs: this.maxGateMs, session: this.session, os: Platform.isIosApp ? "iOS" : Platform.isAndroidApp ? "Android" : "autre",
      rows, verified: rows.filter(row => row.valid).length,
      storedPayloadBytes: rows.reduce((sum, row) => sum + row.size, 0),
      sessionErrors: this.failures, lastSessionError: this.latestFailure, sessionEditorChanges: this.editorChanges,
      sessionMaxEventToCommitMs: this.maxCommitMs, lastTransactionDurability: this.durability,
      originUsage: estimate?.usage ?? null, originQuota: estimate?.quota ?? null,
      originPersistent: await optional(() => storage?.persisted()),
      fileLimit: FILE_LIMIT, payloadLimit: BYTE_LIMIT, receiptLimit: ROW_LIMIT
    };
  }

  showReport(report) {
    const modal = new Modal(this.app);
    modal.setTitle("Rapport de la sonde");
    const text = JSON.stringify(report, null, 2);
    const field = modal.contentEl.createEl("textarea", { attr: { "aria-label": "Rapport JSON", rows: "12", readonly: "" } });
    field.value = text;
    modal.contentEl.createEl("button", { text: "Copier le JSON" }).onclick = async () => {
      try { await navigator.clipboard.writeText(text); new Notice("Rapport copié."); }
      catch { field.focus(); field.select(); new Notice("Utilisez Copier dans le menu de sélection."); }
    };
    modal.open();
  }

  onunload() {
    this.closed = true;
    this.hooks?.stop();
    if (this.db) this.tail.then(() => this.db).then(db => db.close()).catch(() => {});
  }
};
