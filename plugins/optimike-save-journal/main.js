const { Notice, Modal, ButtonComponent, Plugin, MarkdownView, FileSystemAdapter, TFile, normalizePath, getLanguage } = require("obsidian");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");

const RESTART_LIMIT = 5;
const HEALTHY_MS = 60_000;
const WORKER_DEADLINE_MS = 15_000;
const HOOK_CHECK_MS = 5_000;
const WIRE_BYTES = 256 * 1024;
const TURN_MS = 5;
const yieldTurn = () => new Promise(resolve => setImmediate(resolve));

module.exports = class OptimikeSaveJournal extends Plugin {
  onload() {
    this.captureStartedAt = performance.now();
    this.captureInactiveSince = this.captureStartedAt;
    this.captureStartupMs = null;
    this.receipts = new EventTarget();
    this.indicator = this.addStatusBarItem();
    this.status("starting");
    this.pending = new Map();
    this.nativeWrites = new Map();
    this.lossNotices = new Map();
    this.publicationNotices = new Map();
    this.suspensionNotice = null;
    this.shownCauses = new Set();
    this.alertDisplay = Promise.resolve();
    this.checkNotices = new Map();
    this.reconciliationNotices = new Map();
    this.initialDiskCheck = new Promise(resolve => { this.releaseInitialCheck = resolve; });
    this.addCommand({
      id: "open-disappearances", name: this.french() ? "Consulter les alertes de sauvegarde" : "Review save alerts",
      callback: () => {
        if (this.directory) this.send({ type: "open-disappearances" });
        else new Notice("Save journal is not ready.");
      },
    });
    this.nativeWait = { count: 0, over100ms: 0, maxMs: 0 };
    this.addCommand({
      id: "native-write-diagnostics", name: this.french() ? "Afficher l’attente des écritures" : "Show native write wait",
      callback: () => {
        const { count, over100ms, maxMs, startupMs } = this.nativeWriteDiagnostics();
        const french = this.french();
        let hookStatus;
        if (this.captureInactiveSince === null) {
          const elapsed = startupMs.toFixed(1);
          hookStatus = french ? `Démarrage jusqu’à l’activation des crochets : ${elapsed} ms.`
            : `Startup until native hooks were active: ${elapsed} ms.`;
        } else {
          const elapsed = (performance.now() - this.captureInactiveSince).toFixed(1);
          if (startupMs === null) {
            hookStatus = french ? `Crochets natifs toujours inactifs après ${elapsed} ms.`
              : `Native hooks still inactive after ${elapsed} ms.`;
          } else {
            hookStatus = french ? `Crochets natifs inactifs depuis ${elapsed} ms.`
              : `Native hooks inactive for ${elapsed} ms.`;
          }
        }
        new Notice((french
          ? `Journal de sauvegarde. Écritures mesurées : ${count}. Au-delà de 100 ms : ${over100ms}. Maximum : ${maxMs.toFixed(1)} ms.`
          : `Save journal. Writes measured: ${count}. Over 100 ms: ${over100ms}. Maximum: ${maxMs.toFixed(1)} ms.`) + " " + hookStatus);
      },
    });
    this.downloads = new Map();
    this.queuedBytes = 0;
    this.snapshotBytes = 0;
    this.verifiedWrites = new Map();
    this.serial = Promise.resolve();
    this.sessionId = randomUUID();
    this.seq = 0;
    this.unconfirmedLosses = 0;
    this.restartAttempts = 0;
    this.gaps = 0;
    // Reported by the worker; unknown until it is ready, which suspends agent writes.
    this.capacity = null;
    this.agentRefusals = 0;

    const vault = this.app.vault;
    const adapter = vault.adapter;
    if (!(adapter instanceof FileSystemAdapter)) {
      this.failed("Desktop filesystem adapter required");
      return;
    }

    try {
      const pluginDir = adapter.getFullPath(this.manifest.dir);
      const { localRoot } = window.require(path.join(pluginDir, "paths.cjs"));
      const { installNativeCapture, observeVault, installAgentGate, MAX_CAPTURE_BYTES } =
        window.require(path.join(pluginDir, "capture.cjs"));
      // Agent writes are refused from the start, until the journal reports that captures are guaranteed.
      this.agentGate = installAgentGate?.(vault, this.app.fileManager, {
        suspended: () => {
          // An agent write is a reason to look now, not at the next periodic check.
          if (this.nativeCapture) this.checkCaptureHooks();
          return this.agentWriteSuspension();
        },
        onRefused: refusal => this.agentWriteRefused(refusal),
        journalPlugin: this.manifest.id,
        journalDir: this.manifest.dir,
      }) ?? null;
      this.queueLimit = MAX_CAPTURE_BYTES;

      const capture = {
        submit: (...args) => this.submit(...args),
        snapshot: read => this.stageSnapshot(read),
        failed: message => this.failed(message),
        degraded: () => this.useEventsOnly(),
        repairHooks: () => this.checkCaptureHooks(),
        nativeWait: (elapsed, budget) => this.recordNativeWait(elapsed, budget),
        beginWrite: name => {
          this.nativeWrites.set(name, (this.nativeWrites.get(name) ?? 0) + 1);
          return () => {
            const remaining = this.nativeWrites.get(name) - 1;
            if (remaining) this.nativeWrites.set(name, remaining);
            else this.nativeWrites.delete(name);
          };
        },
      };
      const corePlugin = id => this.app.internalPlugins?.plugins?.[id]?.instance;
      const quietMs = 5_000;
      let quietSince = null;
      let lastVersion;
      this.syncQuietCutoff = () => {
        const plugin = this.app.internalPlugins?.plugins?.sync;
        const sync = plugin?.instance;
        const now = performance.now();
        const cutoff = Date.now() - quietMs;
        const queue = sync?.newServerFiles;
        if (sync?.syncing === true || (Array.isArray(queue) && queue.length > 0)) {
          quietSince = null;
          return null;
        }
        if (plugin?.enabled === false || sync?.syncing !== false || !Array.isArray(queue)) {
          quietSince = null;
          return cutoff;
        }
        // Core Sync sets version on every received push, even when the whole
        // queue was drained between two polls or its listener was already bound.
        if (quietSince === null || lastVersion !== sync.version) quietSince = now;
        lastVersion = sync.version;
        return now - quietSince >= quietMs ? cutoff : null;
      };
      this.installCapture = () => installNativeCapture(vault, MarkdownView.prototype, capture, this.app.fileManager, normalizePath, {
          knownPlugin: id => Object.hasOwn(this.app.plugins.plugins, id),
          openViews: () => this.app.workspace?.getLeavesOfType?.("markdown").map(leaf => leaf.view) ?? [],
          sync: corePlugin("sync"),
          onSyncDownload: () => { quietSince = performance.now(); },
          recovery: corePlugin("file-recovery"),
          composer: corePlugin("note-composer"),
          modalPrototype: Modal.prototype,
          buttonPrototype: ButtonComponent.prototype,
          scriptSettings: () => {
            const plugins = this.app.plugins.plugins;
            const folder = name => typeof name === "string" && name.trim() && normalizePath(name);
            const custom = plugins.customjs?.settings;
            return {
              templaterFolder: folder(plugins["templater-obsidian"]?.settings?.user_scripts_folder),
              customFolder: folder(custom?.jsFolder),
              customFiles: typeof custom?.jsFiles === "string" ? custom.jsFiles.split(/[,\n]/).map(folder).filter(Boolean) : [],
            };
          },
        });
      for (const event of observeVault(vault, TFile, capture, {
        duringEvent: (...args) => this.nativeCapture?.duringEvent(...args),
      })) this.registerEvent(event);

      const { remote, ipcRenderer } = window.require("electron");
      const config = { root: localRoot(), vault: adapter.getBasePath(), configDir: vault.configDir };
      this.launch = (onMessage, onExit, onConnected) => connectWorker(remote, ipcRenderer, path.join(pluginDir, "worker.cjs"),
        { ...config, reconcile: !this.startedOnce, maintenance: true, rendererFences: true }, onMessage, onExit, onConnected);
      this.startWorker();
      this.registerInterval(window.setInterval(() => {
        this.checkCaptureHooks();
      }, HOOK_CHECK_MS));
      this.registerInterval(window.setInterval(() => {
        if (this.directory) this.send({ type: "prune" });
      }, 60 * 60 * 1000));
    } catch (error) {
      this.unavailable = true;
      this.releaseInitialCheck();
      this.failed("Journal worker unavailable. " + error.message);
    }
  }

  activateCapture() {
    if (this.closing || this.captureActivated) return;
    this.captureActivated = true;
    try {
      this.armNativeCapture();
    } catch { /* An incompatible adapter can still use Vault events. */ }
    if (!this.nativeCapture) this.useEventsOnly();
    this.receipts.dispatchEvent(new CustomEvent("capture-activated"));
  }

  armNativeCapture() {
    this.nativeCapture = this.installCapture();
    if (this.nativeCapture) {
      this.captureStartupMs ??= performance.now() - this.captureStartedAt;
      this.captureInactiveSince = null;
    }
  }

  recordNativeWait(elapsed, budget) {
    this.nativeWait.count++;
    if (elapsed > budget) this.nativeWait.over100ms++;
    this.nativeWait.maxMs = Math.max(this.nativeWait.maxMs, elapsed);
  }

  nativeWriteDiagnostics() { return { ...this.nativeWait, startupMs: this.captureStartupMs }; }

  useEventsOnly() {
    this.nativeCapture?.uninstall();
    this.nativeCapture = null;
    this.captureInactiveSince ??= performance.now();
    if (this.modeNotice) return;
    const message = "Save journal is using after-the-fact events. Fast overwrites can escape capture.";
    this.modeNotice = new Notice(message, 0);
    if (this.directory && !this.gapActive) this.status("events only", message);
  }

  checkCaptureHooks() {
    if (this.closing) return false;
    const intact = this.nativeCapture?.healthy();
    // The gate first: the capture hooks go back over it, never under it.
    this.agentGate?.repair();
    if (!this.directory) return false;
    if (this.nativeCapture) {
      // Another plugin's wrapper over intact hooks stays in the chain: nothing was missed, nothing to report.
      if (!this.nativeCapture.repair() || intact) return false;
    } else {
      try { this.armNativeCapture(); } catch { /* retry on the next health check */ }
    }
    if (!this.nativeCapture) {
      this.useEventsOnly();
      return;
    }
    this.modeNotice?.hide();
    this.modeNotice = null;
    this.hookNotice?.hide();
    this.hookNotice = new Notice("Save journal reinstalled its capture hooks after they changed. Checking disk for missed writes.", 0);
    this.receipts.dispatchEvent(new CustomEvent("capture-hooks-repaired"));
    this.send({ type: "disk-check" });
    if (!this.gapActive) this.recovered();
    return true;
  }

  startWorker() {
    const generation = {};
    this.generation = generation;
    this.stopped = new Promise(resolve => { generation.resolve = resolve; });
    try {
      this.worker = this.launch(
        message => {
          if (this.generation === generation) this.onWorkerMessage(message);
        },
        error => {
          generation.resolve();
          this.workerStopped(generation, error ?? generation.startupError);
        },
        () => { if (this.generation === generation) this.activateCapture(); },
      );
      this.watchWorker(generation, "Journal worker did not become ready");
    } catch (error) {
      generation.resolve();
      this.workerStopped(generation, error.message);
    }
  }

  watchWorker(generation, reason, captureId) {
    const since = new Date().toISOString();
    window.clearTimeout(generation.watchdog);
    const timer = window.setTimeout(() => {
      if (this.generation === generation && generation.watchdog === timer) this.restartWorker(reason, since, captureId);
    }, WORKER_DEADLINE_MS);
    generation.watchdog = timer;
  }

  watchCapture(generation, id, transferring = false) {
    const item = this.pending.get(id);
    if (!item) return;
    const reason = transferring ? "Journal worker did not receive another block of " : "Journal worker did not confirm ";
    this.watchWorker(generation, reason + item.entry.path, id);
  }

  restartWorker(reason, since, captureId) {
    const { generation, worker } = this;
    if (!generation) return;
    this.workerStopped(generation, reason, since, captureId);
    // A native I/O call can delay termination. Fence off its callbacks and
    // let the next worker recover through SQLite rather than waiting on it.
    worker.terminate();
  }

  workerStopped(generation, error, since = new Date().toISOString(), captureId) {
    if (this.generation !== generation) return;
    window.clearTimeout(generation.watchdog);
    this.generation = null;
    this.worker = null;
    this.directory = undefined;
    this.capacity = null;
    this.releaseInitialCheck();
    if (this.downloads.size && !this.closing) new Notice("Save journal could not finish the recovery download.");
    this.downloads.clear();
    if (this.closing) {
      this.abandonPending(error ?? "Journal stopped before shutdown could drain");
      return;
    }

    if (this.healthySince !== undefined && performance.now() - this.healthySince >= HEALTHY_MS) {
      this.restartAttempts = 0;
    }
    this.healthySince = undefined;
    this.outageStarted ??= since;
    const stalled = captureId !== undefined && this.pending.get(captureId);
    if (stalled && this.restartAttempts >= RESTART_LIMIT) {
      // A worker which became ready but kept timing out on the head capture
      // can still commit the later items. Only this receipt is unconfirmed.
      this.release(captureId);
      this.lost([stalled.entry.path], error + ". Capture skipped after the retry limit");
      this.restartAttempts = 0;
    }
    const retry = this.restartAttempts < RESTART_LIMIT;
    const detail = (error || "Journal worker stopped") + ". " + this.pending.size +
      " captures awaiting confirmation since the outage began at " + this.outageStarted;
    this.failed(detail + (retry ? ". Restart scheduled." : ". Restart limit reached. Reload the plugin to retry."));
    if (retry) {
      const delay = 500 * 2 ** this.restartAttempts++;
      this.restartTimer = window.setTimeout(() => this.startWorker(), delay);
    } else {
      this.unavailable = true;
      this.releaseInitialCheck();
      this.abandonPending("Journal worker restart limit reached. Reload the plugin to retry");
    }
  }

  status(text, detail) {
    const value = "Save journal: " + text;
    this.indicator.setText(value);
    this.indicator.setAttribute("role", "status");
    this.indicator.setAttribute("aria-label", detail ? value + ". " + detail : value);
    this.indicator.setAttribute("title", detail ?? value);
  }

  failed(message, lost = false, visible = true) {
    if (!this.gapActive) this.gaps++;
    if (visible && (!this.gapActive || (lost && !this.notice?.noticeEl?.isConnected))) {
      this.notice?.hide();
      this.notice = new Notice("Save journal could not confirm a capture. " + message, 0);
    } else if (visible && lost) {
      this.notice?.setMessage("Save journal could not confirm a capture. " + message);
    }
    this.gapActive = true;
    this.lastGap = message;
    this.status("capture gap", message + " Episodes: " + this.gaps + ".");
  }

  lost(paths, reason, visible = true) {
    this.unconfirmedLosses += paths.length;
    this.lastLoss = "Unconfirmed captures discarded: " + this.unconfirmedLosses + ". " + reason +
      ": " + [...new Set(paths)].join(", ") + ".";
    this.failed(this.lastLoss, true, visible);
  }

  // Why agent writes cannot be accepted now, or null. Each condition means a version an agent writes
  // might not be captured: the journal is not running or cannot use its database, native capture is
  // off (after-the-fact events can miss versions), the journal is full or could not record a check,
  // a capture could not be confirmed, or the capture queue is full. Human saves never wait on this.
  agentWriteSuspension() {
    const french = this.french();
    if (this.closing) return french ? "le journal de sauvegarde s’arrête" : "the save journal is stopping";
    if (this.unavailable) return french ? "le journal de sauvegarde est indisponible (base illisible ou non inscriptible)"
      : "the save journal is unavailable (its database cannot be read or written)";
    if (!this.directory) return french ? "le journal de sauvegarde n’est pas prêt" : "the save journal is not ready";
    if (!this.nativeCapture) return french ? "la capture native est inactive : des versions peuvent échapper au journal"
      : "native write capture is inactive, so versions can escape the journal";
    const capacity = this.capacity;
    if (!capacity) return french ? "le journal n’a pas encore indiqué sa capacité" : "the save journal has not reported its capacity yet";
    if (capacity.unreadable) return (french ? "le journal ne peut pas lire sa base" : "the save journal cannot read its database") +
      (capacity.reason ? " (" + capacity.reason + ")" : "");
    if (capacity.saturated) return french ? "le journal de sauvegarde est plein : une capture ou une vérification n’a pas pu être enregistrée"
      : "the save journal is full: a capture or a check could not be recorded";
    if (this.gapActive) return (french ? "une capture n’a pas pu être confirmée : " : "a capture could not be confirmed: ") + this.lastGap;
    if (this.pending.size >= 256 || this.queuedBytes >= this.queueLimit) {
      return french ? "la file de capture est pleine" : "the capture queue is full";
    }
    return null;
  }

  agentWriteRefused({ agent, method, path: name, reason }) {
    this.agentRefusals++;
    this.lastAgentRefusal = { agent, method, path: name, reason, at: new Date().toISOString() };
    this.receipts.dispatchEvent(new CustomEvent("agent-write-refused", { detail: this.lastAgentRefusal }));
    if (this.closing) return;
    const message = (this.french()
      ? "Journal de sauvegarde : écritures des agents suspendues (" + agent + ", " + name + "). Motif : " + reason +
        ". Vos sauvegardes dans Obsidian continuent."
      : "Save journal: agent writes suspended (" + agent + ", " + name + "). Reason: " + reason +
        ". Your saves in Obsidian continue.") + (this.french() ? " Écritures refusées : " : " Refused writes: ") + this.agentRefusals + ".";
    if (this.agentNotice?.noticeEl?.isConnected) this.agentNotice.setMessage(message);
    else this.agentNotice = new Notice(message, 0);
  }

  capacityRefused(entry, refusedBy = null) {
    const french = this.french();
    // The real reason (05/12): a storage error is not a full journal, and its action is the recovery.
    if (refusedBy === "error") return this.storageRefused(entry);
    const editorSave = entry.origin === "editor-save" && ["create", "modify"].includes(entry.event);
    const outcome = editorSave
      ? (french ? "Obsidian a enregistré cette sauvegarde, mais elle n’a pas de copie dans le journal."
        : "Obsidian saved this change, but it has no copy in the journal.")
      : (french ? "Cette écriture n’a pas de copie dans le journal." : "This write has no copy in the journal.");
    const steps = french
      ? "1. À la racine du stockage du journal, augmentez maxBytes dans settings.json, ou libérez de la place sur le disque s’il est plein. " +
        "2. Rechargez l’extension. 3. Enregistrez de nouveau la note si elle existe encore."
      : "1. Increase maxBytes in settings.json at the journal storage root, or free disk space if the disk is full. " +
        "2. Reload the plugin. 3. Save the note again if it still exists.";
    const title = french ? "Journal de sauvegarde plein." : "Save journal is full.";
    this.lost([entry.path], title, false);
    const message = title + " " + entry.path + ". " + outcome + " " + steps;
    if (this.capacityNotice?.noticeEl?.isConnected) this.capacityNotice.setMessage(message);
    else {
      this.capacityNotice = new Notice(message, 0);
      this.capacityNotice.noticeEl.addEventListener("click", event => event.stopImmediatePropagation(), true);
    }
  }

  // Generation contract (prototype R3): this generation admits no agent write (replaced, or not active yet).
  showGeneration(state) {
    if (!state) { this.generationNotice?.hide(); this.generationNotice = undefined; return; }
    const french = this.french();
    const message = state.maintenance
      ? (french ? "Journal de sauvegarde : les écritures d’agents admises par le journal (celles du serveur MCP) de la génération " +
          state.generation + " sont fermées pour maintenance. Les écritures d’agents dans Obsidian (Local REST API) ne sont pas fermées " +
          "par cet avis. Les sauvegardes humaines sont capturées tant que le journal a de la place."
        : state.notice)
      : state.retiredBy !== null
      ? (french ? "Journal de sauvegarde : cette génération (" + state.generation + ") a été remplacée par la génération " +
          state.retiredBy + ". Elle n’admet plus aucune écriture d’agent. Son journal reste lisible."
        : "Save journal: this generation (" + state.generation + ") was replaced by generation " + state.retiredBy +
          ". It admits no agent write. Its journal stays readable.")
      : (french ? "Journal de sauvegarde : la génération " + state.generation + " est installée mais pas encore active. " +
          (state.waiting ? state.waiting + " plan(s) d’une génération antérieure ne sont pas réglés. " : "") +
          (state.causes ? state.causes + " cause(s) de refus d’une génération antérieure sont actives. " : "") +
          "Aucune écriture d’agent n’est admise d’ici là."
        : state.notice);
    if (this.generationNotice?.noticeEl?.isConnected) this.generationNotice.setMessage(message);
    else {
      this.generationNotice = new Notice(message, 0);
      this.generationNotice.noticeEl.addEventListener("click", event => event.stopImmediatePropagation(), true);
    }
  }

  storageRefused(entry) {
    const french = this.french();
    const editorSave = entry.origin === "editor-save" && ["create", "modify"].includes(entry.event);
    const title = french ? "Le stockage du journal a refusé une copie." : "The journal’s storage refused a copy.";
    const outcome = (editorSave
      ? (french ? "Obsidian a enregistré cette sauvegarde, mais elle n’a pas de copie dans le journal."
        : "Obsidian saved this change, but it has no copy in the journal.")
      : (french ? "Cette écriture n’a pas de copie dans le journal." : "This write has no copy in the journal.")) +
      (french ? " Ce n’est ni la taille du journal ni le disque : une erreur du stockage."
        : " Neither the journal’s size nor the disk: a storage error.");
    const steps = french
      ? "Les écritures des agents sont suspendues. Ouvrez la revue du journal et lancez « Relancer la reprise contrôlée » : elle relit la note sans écrire dans le coffre. Si l’erreur dure, vérifiez le disque et le dossier de stockage du journal."
      : "Agent writes are suspended. Open the journal review and run “Run the controlled recovery again”: it rereads the note without writing in the vault. If the error lasts, check the disk and the journal storage folder.";
    this.lost([entry.path], title, false);
    const message = title + " " + entry.path + ". " + outcome + " " + steps;
    if (this.capacityNotice?.noticeEl?.isConnected) this.capacityNotice.setMessage(message);
    else {
      this.capacityNotice = new Notice(message, 0);
      this.capacityNotice.noticeEl.addEventListener("click", event => event.stopImmediatePropagation(), true);
    }
  }

  abandonPending(reason) {
    if (!this.pending.size) return;
    const paths = [...this.pending.values()].map(item => item.entry.path);
    this.pending.clear();
    this.queuedBytes = 0;
    this.lost(paths, reason);
  }

  recovered() {
    this.gapActive = false;
    const mode = this.nativeCapture ? "Desktop write capture is active."
      : "Fast overwrites can escape after-the-fact events.";
    this.status(this.nativeCapture ? "active" : "events only", mode +
      (this.gaps ? " Capture gap episodes: " + this.gaps + ". Last: " + this.lastGap : "") +
      (this.lastOutage ? " " + this.lastOutage : "") +
      (this.lastLoss && this.lastLoss !== this.lastGap ? " " + this.lastLoss : ""));
  }

  finishOutage() {
    this.lastOutage = "Worker outage: " + this.outageStarted + " to " + new Date().toISOString() + ".";
    this.outageStarted = undefined;
  }

  captureSettled(confirmed) {
    if (this.closing || !this.directory) return;
    if (this.outageStarted) {
      if (this.pending.size) return;
      this.finishOutage();
      if (!confirmed) {
        this.status("capture gap", this.lastGap + " " + this.lastOutage);
        return;
      }
    }
    if (confirmed && this.gapActive) this.recovered();
  }

  stageSnapshot(read) {
    let size = 0;
    let released = false;
    const result = read(length => {
      if (released || this.unavailable ||
          this.queuedBytes + this.snapshotBytes + length > this.queueLimit) {
        throw new Error("Cannot reserve memory for Markdown snapshot");
      }
      size += length;
      this.snapshotBytes += length;
    }).then(value => ({ value }), error => ({ error }));
    return {
      result, consumed: false,
      release: () => {
        if (released) return;
        released = true;
        this.snapshotBytes -= size;
      },
    };
  }

  submit(entry, bytes, nativeBytes, { latePreimage, nativeCaptureId, editorBase } = {}) {
    const staged = bytes?.result ? bytes : null;
    if (staged) {
      if (staged.consumed) return;
      staged.consumed = true;
    }
    if (this.closing || this.unavailable || this.pending.size >= 256) {
      staged?.release();
      latePreimage?.release();
      const reason = this.unavailable ? "Journal worker unavailable" : "Capture queue is full";
      this.lost([entry.path], this.closing ? "Journal is shutting down" : reason);
      return;
    }
    const id = ++this.seq;
    const reserved = staged ? 0 : typeof bytes === "string" ? Buffer.byteLength(bytes) : bytes?.byteLength ?? 0;
    let proof;
    if (latePreimage && reserved + this.queuedBytes + this.snapshotBytes <= this.queueLimit) {
      // Gather proof off the native write path. Count its buffer against the
      // queue until the capture consumes it.
      proof = this.finishPreimageProof(latePreimage);
    } else {
      latePreimage?.release();
    }
    if (reserved + this.queuedBytes + this.snapshotBytes > this.queueLimit) {
      staged?.release();
      this.lost([entry.path], "Capture queue byte limit reached");
      return;
    }
    const item = { entry, size: reserved };
    this.queuedBytes += reserved;
    this.pending.set(id, item);
    this.serial = this.serial.then(async () => {
      if (this.captureTurn === undefined || performance.now() - this.captureTurn >= TURN_MS) {
        await yieldTurn();
        this.captureTurn = performance.now();
      }
      try {
        const { value: observed, error } = staged ? await staged.result : { value: bytes };
        const value = nativeCaptureId && observed ? observed.bytes : observed;
        staged?.release();
        if (!this.pending.has(id)) return;
        // The worker can try the retained head for a delete or a renamed note.
        if (error && entry.event !== "delete" && entry.event !== "rename") throw error;
        if (nativeBytes !== undefined && value && await matchesCapture(value, nativeBytes)) {
          if (nativeCaptureId) {
            this.verifiedWrites.delete(entry.path);
            this.verifiedWrites.set(entry.path, { version: observed.version, captureId: nativeCaptureId });
            if (this.verifiedWrites.size > 256) this.verifiedWrites.delete(this.verifiedWrites.keys().next().value);
          }
          this.release(id);
          if (this.outageStarted) this.captureSettled(true);
          return;
        }
        const evidence = proof && await proof;
        latePreimage?.release();
        if (!this.pending.has(id)) return;
        const verified = evidence?.version && this.verifiedWrites.get(entry.path);
        if (verified && verified.version === evidence?.version) evidence.captureId = verified.captureId;
        const size = typeof value === "string" ? Buffer.byteLength(value) : value?.byteLength ?? 0;
        const available = this.queueLimit - (this.queuedBytes + this.snapshotBytes - reserved + size);
        if (available < 0) throw new Error("Capture queue byte limit reached");
        const retainedEvidence = evidence?.bytes?.byteLength > available ? undefined : evidence;
        const evidenceSize = retainedEvidence?.bytes?.byteLength ?? 0;
        const baseSize = (editorBase?.text.length ?? 0) * 2;
        const baseFits = baseSize <= available - evidenceSize;
        item.size = size + evidenceSize + (baseFits ? baseSize : 0);
        this.queuedBytes += item.size - reserved;
        // A very large old editor buffer must not crowd a new capture out of
        // the queue. Hash it in short turns if it cannot be held for the worker.
        const editorProof = !editorBase ? {} : baseFits ? { editorBaseText: editorBase.text }
          : { editorBaseSha256: await (editorBase.sha256 ??= hashInSlices(editorBase.text)) };
        if (!this.pending.has(id)) return;
        item.request = {
          type: "append", id,
          input: { ...entry, bytes: value ?? null, snapshotFailed: !!error, captureId: this.sessionId + ":" + id,
            ...(retainedEvidence ? { preimageEvidence: retainedEvidence } : {}),
            ...editorProof },
        };
      } catch (error) {
        this.release(id);
        this.lost([entry.path], error.message);
        this.captureSettled(false);
      } finally {
        latePreimage?.release();
        this.flush();
      }
    });
    return this.sessionId + ":" + id;
  }

  async finishPreimageProof(read) {
    let timer;
    try {
      const deadline = new Promise(resolve => { timer = window.setTimeout(resolve, 1_000); });
      const result = await Promise.race([read.result, deadline]);
      if (!result) read.release();
      return result ?? { version: read.version };
    } finally {
      window.clearTimeout(timer);
    }
  }

  flush() {
    const generation = this.generation;
    if (!this.directory || generation.inFlight) return;
    const [item] = this.pending.values();
    if (!item) {
      if (this.closing && !generation.closeSent) {
        generation.closeSent = true;
        this.watchWorker(generation, "Journal worker did not close");
        this.send({ type: "close" });
      }
      return;
    }
    if (!item.request) return;
    generation.inFlight = item.request.id;
    this.watchCapture(generation, item.request.id);
    this.send(item.request);
  }

  send(message) {
    try {
      this.worker.post(message);
    } catch (error) {
      this.restartWorker(error.message);
    }
  }

  release(id) {
    this.queuedBytes -= this.pending.get(id).size;
    this.pending.delete(id);
  }

  // A version an agent published under a sealed plan is named as the agent's, never the person's.
  previewLoss(finding) {
    if (finding.author !== "agent") return this.lossText(finding);
    return (this.french() ? "Version publiée par un agent (plan " : "Version published by an agent (plan ") +
      finding.planId + ")\n" + this.lossText(finding);
  }

  lossText(finding) {
    const french = this.french();
    const explain = reason => french ? ({
      "A comparison version is missing from the journal": "Une version nécessaire à la comparaison manque dans le journal.",
      "A version exceeds the 16 MiB comparison limit": "Une version dépasse la limite de comparaison de 16 Mio.",
      "A YAML frontmatter comparison exceeded its resource limit": "La comparaison du frontmatter YAML a atteint sa limite de ressources.",
      "A YAML collection comparison exceeded its resource limit": "La comparaison d’une collection YAML a atteint sa limite de ressources.",
      "A Markdown prose comparison exceeded its resource limit": "La comparaison du texte Markdown a atteint sa limite de ressources.",
      "A Markdown structure comparison exceeded its resource limit": "La comparaison de la structure Markdown a atteint sa limite de ressources.",
      "Journal blob failed its SHA-256 check": "La vérification SHA-256 d’une version enregistrée a échoué.",
      "The loss judge ended without a complete verdict": "La comparaison s’est arrêtée sans verdict complet.",
    })[reason] ?? reason : reason;
    if (finding.kind === "verification-impossible") {
      if (finding.reasonCode === "preimage-unknown") {
        const sync = this.app.internalPlugins?.plugins?.sync?.enabled === true;
        if (this.french()) {
          return "Impossible de vérifier le contenu de " + finding.path +
            " avant cette sauvegarde. Une modification faite ailleurs a peut-être été remplacée. " +
            (sync ? "Consultez l’historique Sync ou une autre copie de cette note."
              : "Consultez vos sauvegardes ou une autre copie de cette note.");
        }
        return "Could not verify the contents of " + finding.path +
          " before this save. An external edit may have been overwritten. " +
          (sync ? "Check Sync history or another copy of this note." : "Check your backups or another copy of this note.");
      }
      if (finding.reasonCode === "journal-capacity" && finding.refusalCause && french) {
        return "Vérification impossible. " + (finding.refusalCause === "error"
          ? "Le stockage du journal a refusé de copier cette version, pour une erreur que ni la limite de taille ni le disque n’expliquent : le journal a encore de la place. Les écritures des agents restent suspendues : ouvrez la revue et lancez la reprise contrôlée, qui n’écrit jamais dans le coffre. Si l’erreur dure, vérifiez le disque et le dossier de stockage du journal."
          : finding.refusalCause === "disk"
            ? "Le disque est plein : cette version n’a pas été copiée, et d’autres notes peuvent avoir des versions non copiées. Libérez de la place sur le disque, puis rechargez l’extension."
            : "Le journal de sauvegarde est plein : cette version n’a pas été copiée, et d’autres notes peuvent avoir des versions non copiées. Augmentez maxBytes dans settings.json ou libérez de la place sur le disque, puis rechargez l’extension.");
      }
      return (french ? "Vérification impossible. " : "Verification impossible. ") + explain(finding.reason);
    }
    const { missing, revived, reordered, orderAmbiguous, sourcePresent, savedExcerpt } = finding.details;
    const order = reordered ?? orderAmbiguous;
    const warning = finding.comparisonWarning &&
      (french ? "Vérification incomplète. " : "Verification incomplete. ") + explain(finding.comparisonWarning);
    if (missing.length || revived.length || order) {
      const orderLine = line => line === "" ? (french ? "ligne vide" : "empty line") : JSON.stringify(line);
      const orderLabel = reordered ? (french ? "Ordre sauvegardé perdu : " : "Saved order lost: ")
        : (french ? "Ordre sauvegardé incertain (lignes répétées) : " : "Saved order uncertain (repeated lines): ");
      return [
        ...missing.map(line => (french ? "Manquant : " : "Missing: ") + JSON.stringify(line)),
        ...revived.map(line => (french ? "Réapparu : " : "Reappeared: ") + JSON.stringify(line)),
        ...(order ? [orderLabel + orderLine(order[0]) + " / " + orderLine(order[1])] : []),
        ...(warning ? [warning] : []),
      ].join("\n");
    }
    if (warning) return warning;
    const reason = finding.event === "delete" ? (french ? "La note supprimée a réapparu." : "The deleted note reappeared.")
      : sourcePresent ? (french ? "La note a réapparu à son ancien emplacement." : "The former note path reappeared.")
        : (french ? "La version sauvegardée a disparu." : "The saved version is no longer present.");
    return savedExcerpt ? reason + (french ? "\nTexte sauvegardé : " : "\nSaved text: ") + savedExcerpt : reason;
  }

  findingKey({ seq, triggerSeq }) { return seq + ":" + triggerSeq; }

  french() { return /^fr(?:[-_]|$)/i.test(getLanguage?.() ?? ""); }

  // Closed alerts of earlier versions, which closed on equal content found elsewhere.
  matchingContent(destination) {
    return (this.french() ? "contenu identique retrouvé dans " : "identical content found in ") + destination;
  }

  // N6: equal content elsewhere is shown on an open alert, never taken as the note.
  unprovenContent(paths) {
    return this.french()
      ? "Contenu identique retrouvé à " + paths.join(", ") + " — non prouvé : l’alerte reste ouverte."
      : "Identical content found at " + paths.join(", ") + " — not proven: the alert stays open.";
  }

  alertCount(count) {
    return count + (this.french() ? (count === 1 ? " alerte de sauvegarde" : " alertes de sauvegarde")
      : (count === 1 ? " save alert" : " save alerts"));
  }

  incidentCount(count) {
    return count + (this.french() ? (count === 1 ? " sauvegarde non vérifiée" : " sauvegardes non vérifiées")
      : (count === 1 ? " unverified save" : " unverified saves"));
  }

  async incidentDates(parent, incidents, format, turn) {
    const dates = parent.createEl("ul");
    for (const { savedAt } of incidents) {
      if (turn.elapsed()) await turn.next();
      dates.createEl("li", { text: format.format(new Date(savedAt)) });
    }
  }

  async showDisappearances(findings, replace, generation) {
    const turn = displayTurn();
    const active = () => !this.closing && this.generation === generation;
    const byNote = new Map();
    for (const finding of findings) {
      if (turn.elapsed()) await turn.next();
      if (!active()) return;
      if (!byNote.has(finding.path)) byNote.set(finding.path, []);
      byNote.get(finding.path).push(finding);
    }
    if (replace) {
      for (const [name, group] of this.lossNotices) {
        if (turn.elapsed()) await turn.next();
        if (!active()) return;
        if (byNote.has(name)) continue;
        group.notice.hide();
        this.lossNotices.delete(name);
      }
    }
    const french = this.french();
    const format = alertDateFormat(french);
    for (const [name, batch] of byNote) {
      if (turn.elapsed()) await turn.next();
      if (!active()) return;
      const prior = this.lossNotices.get(name);
      const group = { notice: prior?.notice, findings: new Map() };
      let reannounce = false;
      if (!replace && prior) {
        for (const [key, finding] of prior.findings) {
          if (turn.elapsed()) await turn.next();
          if (!active()) return;
          group.findings.set(key, finding);
        }
      }
      for (const finding of batch) {
        if (turn.elapsed()) await turn.next();
        if (!active()) return;
        const key = this.findingKey(finding);
        if (finding.reasonCode === "preimage-unknown" && !finding.notifiedAt && !group.findings.has(key)) {
          reannounce = true;
        }
        group.findings.set(key, finding);
      }
      let latest;
      let restorable = false;
      const incidents = [];
      for (const finding of group.findings.values()) {
        if (turn.elapsed()) await turn.next();
        if (!active()) return;
        if (!latest || finding.triggerSeq > latest.triggerSeq ||
            (finding.triggerSeq === latest.triggerSeq && finding.seq > latest.seq)) latest = finding;
        if (finding.sha256) restorable = true;
        if (finding.reasonCode === "preimage-unknown") incidents.push(finding);
      }
      const body = window.document.createDocumentFragment();
      body.createEl("strong", { text: name + " · " + this.alertCount(group.findings.size) });
      body.createEl("p", { text: format.format(new Date(latest.savedAt)) });
      body.createEl("pre", { text: this.previewLoss(latest) });
      if (incidents.length > 1 || (incidents.length && latest.reasonCode !== "preimage-unknown")) {
        body.createEl("p", { text: this.incidentCount(incidents.length) });
        await this.incidentDates(body, incidents, format, turn);
        if (!active()) return;
      }
      const button = body.createEl("button", { text: restorable
        ? (french ? "Consulter et récupérer" : "Review and recover")
        : (french ? "Consulter l’alerte" : "Review alert") });
      button.addEventListener("click", event => {
        event.stopPropagation();
        this.reviewLosses([...group.findings.values()], name);
      });
      if (reannounce) group.notice?.hide();
      if (!reannounce && group.notice?.noticeEl.isConnected) group.notice.setMessage(body);
      else {
        group.notice = new Notice(body, 0);
        // Obsidian dismisses Notices on any click. Only review buttons should
        // receive clicks, and those stop the dismissing bubble themselves.
        group.notice.noticeEl.addEventListener("click", event => {
          if (!event.target.closest?.("button")) event.stopImmediatePropagation();
        }, true);
      }
      this.lossNotices.set(name, group);
    }
    let unannounced = [];
    for (const { seq, triggerSeq, notifiedAt } of findings) {
      if (turn.elapsed()) await turn.next();
      if (!active()) return;
      if (!notifiedAt) unannounced.push({ seq, triggerSeq });
      if (unannounced.length === 32) {
        this.send({ type: "notified", findings: unannounced });
        unannounced = [];
      }
    }
    if (unannounced.length) this.send({ type: "notified", findings: unannounced });
  }

  // A publication to verify is an uncertainty, distinct from a loss: an agent's publication no server
  // confirmed, whose exact bytes the journal keeps. Its notice appears when it is new (markNotified
  // records it), and again at each startup while it stays open, as the loss alerts do.
  async showPublications(publications, replace, generation, startup = false) {
    const turn = displayTurn();
    const active = () => !this.closing && this.generation === generation;
    if (replace) {
      const open = new Set(publications.map(notice => this.findingKey(notice)));
      for (const [key, notice] of this.publicationNotices) {
        if (open.has(key)) continue;
        notice.hide();
        this.publicationNotices.delete(key);
      }
    }
    const french = this.french();
    let unannounced = [];
    for (const publication of publications) {
      if (turn.elapsed()) await turn.next();
      if (!active()) return;
      if (publication.notifiedAt && !startup) continue;
      const key = this.findingKey(publication);
      if (!publication.notifiedAt) {
        unannounced.push({ seq: publication.seq, triggerSeq: publication.triggerSeq });
        if (unannounced.length === 32) {
          this.send({ type: "notified", findings: unannounced });
          unannounced = [];
        }
      }
      if (this.publicationNotices.get(key)?.noticeEl.isConnected) continue;
      const body = window.document.createDocumentFragment();
      body.createEl("strong", { text: (french ? "Publication à vérifier · " : "Publication to verify · ") + publication.path });
      body.createEl("p", { text: this.publicationPlan(publication) + " · " + this.publicationState(publication) });
      body.createEl("p", { text: this.publicationReason(publication) });
      body.createEl("button", { text: french ? "Consulter la publication" : "Review publication" })
        .addEventListener("click", event => {
          event.stopPropagation();
          if (this.directory) this.send({ type: "open-disappearances" });
          else new Notice("Save journal is not ready.");
        });
      const notice = new Notice(body, 0);
      // As for loss alerts, only the button receives clicks: Obsidian dismisses Notices on any click.
      notice.noticeEl.addEventListener("click", event => {
        if (!event.target.closest?.("button")) event.stopImmediatePropagation();
      }, true);
      this.publicationNotices.set(key, notice);
    }
    if (unannounced.length) this.send({ type: "notified", findings: unannounced });
  }

  publicationPlan({ planId }) { return (this.french() ? "Plan : " : "Plan: ") + planId; }

  publicationState({ state, abandonedAt }) {
    const french = this.french();
    return (french ? "État : " : "State: ") + state +
      (abandonedAt ? (french ? " · abandonnée par un serveur" : " · abandoned by a server") : "");
  }

  // The store's reason, in the interface language. Never a confirmation, never a loss.
  publicationReason({ state, path: name, abandonedAt }) {
    if (this.french()) {
      const settledBy = abandonedAt ? "aucun serveur ne l’a confirmée, et un serveur l’a ensuite abandonnée"
        : "aucun serveur ne l’a confirmée ni abandonnée";
      const what = state === "diverged" ? "une autre version a atteint " + name + " avant qu’un serveur la confirme" +
        (abandonedAt ? " ; un serveur l’a ensuite abandonnée" : "")
        : state === "observed" ? "ses octets ont atteint " + name + ", mais " + settledBy
          : "aucune version n’en a été observée, et " + settledBy;
      return "Raison : " + what + ".";
    }
    const settledBy = abandonedAt ? "no server confirmed it, and a server then abandoned it" : "no server confirmed or abandoned it";
    const what = state === "diverged" ? "another version reached " + name + " before any server confirmed it" +
      (abandonedAt ? "; a server then abandoned it" : "")
      : state === "observed" ? "its bytes reached " + name + ", but " + settledBy
        : "no version of it was observed, and " + settledBy;
    return "Reason: " + what + ".";
  }

  // The restore command is the store's own (reader.cjs get on this journal).
  publicationCopy({ sha256, size, reason }) {
    const french = this.french();
    const command = /node reader\.cjs get "[^"]*" [0-9a-f]{64}/.exec(reason ?? "")?.[0] ??
      "node reader.cjs get \"" + this.directory + "\" " + sha256;
    return (french ? "Copie gardée : SHA-256 " + sha256 + ", " + size + " octets. Restauration : "
      : "Kept copy: SHA-256 " + sha256 + ", " + size + " bytes. Restore: ") + command;
  }

  publicationAction({ planId }) {
    return this.french() ? "Action status : obsidian_note_create_status sur le plan " + planId + " (le serveur ne réécrit jamais)."
      : "Status action: obsidian_note_create_status on plan " + planId + " (the server never writes again).";
  }

  // Agent writes suspended: the 'error' causes of the journal (a capture or a preparation its storage
  // refused for an error neither the limit nor the disk explains). Neither a loss nor a publication to
  // verify. A notice is shown at startup while a cause is active, and when a new cause appears.
  causeKey(cause) { return cause.id ?? [cause.kind, cause.path, cause.sha256, cause.planId].join(":"); }

  causeKind({ kind }) {
    const french = this.french();
    return kind === "capture" ? (french ? "Capture refusée" : "Refused capture")
      : kind === "preparation" ? (french ? "Préparation refusée" : "Refused preparation")
        : (french ? "Ancienne cause sans identité" : "Earlier cause without identity");
  }

  causeTitle(cause) {
    return this.causeKind(cause) + (cause.path ? " · " + cause.path : cause.planId ? " · " + cause.planId : "");
  }

  causeAttestationShort({ attestation }) {
    const french = this.french();
    return attestation === "unattested" ? (french ? "non attestée" : "not attested")
      : (french ? "en attente de reprise" : "awaiting the controlled recovery");
  }

  causeLines(cause, format) {
    const french = this.french();
    const lines = [];
    if (cause.kind === "preparation") lines.push((french ? "Plan : " : "Plan: ") + cause.planId);
    if (cause.sha256) {
      lines.push(french ? "Version refusée : SHA-256 " + cause.sha256 + ", " + cause.size + " octets"
        : "Refused version: SHA-256 " + cause.sha256 + ", " + cause.size + " bytes");
    } else if (cause.kind === "legacy") {
      lines.push(french ? "Taille refusée : " + cause.size + " octets ; un build antérieur n’a gardé ni chemin ni empreinte."
        : "Refused size: " + cause.size + " bytes; an earlier build kept no path and no digest.");
    } else {
      lines.push(french ? "Version refusée : aucun octet (une suppression ou un renommage)" : "Refused version: no bytes (a deletion or a rename)");
    }
    const at = Date.parse(cause.refusedAt);
    lines.push((at > 0 ? (french ? "Refusée le " : "Refused at ") + format.format(new Date(at)) : (french ? "Date du refus inconnue" : "Refusal time unknown")) +
      (french ? " · Refus : " : " · Refusals: ") + cause.count);
    return lines;
  }

  causeAttestation(cause, format) {
    const french = this.french();
    if (cause.attestation !== "unattested") {
      return (french ? "Attestation : en attente de reprise contrôlée" : "Attestation: awaiting the controlled recovery") +
        (cause.kind === "preparation" ? (french ? " (l’extension ne peut pas demander au serveur les octets du plan)"
          : " (the extension cannot ask a server for the plan’s bytes)") : "") + ".";
    }
    const when = cause.attestedAt ? format.format(new Date(cause.attestedAt)) : null;
    // Why the recovery could not attest it (05/12): the path is absent, a folder, no longer a note, or unreadable.
    const unreadable = /^unreadable:(.+)$/.exec(cause.attestationReason ?? "");
    const pathState = cause.currentSha256
      ? (french ? "la note contient maintenant SHA-256 " + cause.currentSha256 : "the note now holds SHA-256 " + cause.currentSha256)
      : cause.attestationReason === "folder" ? (french ? "le chemin est devenu un dossier" : "the path is now a folder")
        : cause.attestationReason === "not-markdown" ? (french ? "le chemin n’est plus une note Markdown (renommée)" : "the path is no longer a Markdown note (renamed)")
          : unreadable ? (french ? "le fichier est illisible (" + unreadable[1] + ")" : "the file cannot be read (" + unreadable[1] + ")")
            : (french ? "la note est absente" : "the note is absent");
    const detail = cause.kind === "capture"
      ? (french ? "reprise du " + when + " ; " + pathState : "recovery of " + when + "; " + pathState)
      : cause.kind === "preparation"
        ? (french ? "octets du plan déclarés indisponibles le " + when : "the plan’s bytes were declared unavailable, " + when)
        : (french ? "aucune identité à vérifier" : "no identity to check");
    return (french ? "Attestation : non attestée (" : "Attestation: not attested (") + detail + ").";
  }

  causeLift(cause) {
    const french = this.french();
    if (cause.liftedBy === "person") {
      return french ? "Levée par décision d’une personne : la version refusée n’a jamais été attestée. Résolution : " + cause.resolution + "."
        : "Lifted by a person’s decision: the refused version was never attested. Resolution: " + cause.resolution + ".";
    }
    if (cause.proof === "plan-bytes") {
      return french ? "Levée par la preuve : la reprise a gardé les octets exacts du plan, sans reçu."
        : "Lifted by the proof: the recovery kept the plan’s exact bytes, with no receipt.";
    }
    const seq = cause.proofSeq != null ? (french ? " (séquence " : " (sequence ") + cause.proofSeq + ")" : "";
    return french ? "Levée par la preuve : la version refusée exacte a été enregistrée" + seq + "."
      : "Lifted by the proof: the exact refused version was recorded" + seq + ".";
  }

  showSuspension(causes, startup) {
    const active = causes.filter(cause => !cause.liftedAt);
    if (!active.length) {
      this.suspensionNotice?.hide();
      this.suspensionNotice = null;
      this.shownCauses = new Set();
      return;
    }
    const keys = active.map(cause => this.causeKey(cause));
    const fresh = keys.some(key => !this.shownCauses.has(key));
    this.shownCauses = new Set(keys);
    const french = this.french();
    const body = window.document.createDocumentFragment();
    body.createEl("strong", { text: (french ? "Écritures d’agents suspendues · " : "Agent writes suspended · ") + active.length +
      (active.length === 1 ? " cause" : " causes") });
    for (const cause of active.slice(0, 3)) {
      body.createEl("p", { text: this.causeTitle(cause) + " · " + this.causeAttestationShort(cause) });
    }
    if (active.length > 3) body.createEl("p", { text: (french ? "Et " : "And ") + (active.length - 3) + (french ? " autres." : " more.") });
    body.createEl("p", { text: french ? "Vos sauvegardes dans Obsidian continuent." : "Your saves in Obsidian continue." });
    body.createEl("button", { text: french ? "Consulter la suspension" : "Review the suspension" })
      .addEventListener("click", event => {
        event.stopPropagation();
        if (this.directory) this.send({ type: "open-disappearances" });
        else new Notice("Save journal is not ready.");
      });
    if (this.suspensionNotice?.noticeEl.isConnected) {
      this.suspensionNotice.setMessage(body);
      return;
    }
    if (!startup && !fresh) return;
    this.suspensionNotice = new Notice(body, 0);
    this.suspensionNotice.noticeEl.addEventListener("click", event => {
      if (!event.target.closest?.("button")) event.stopImmediatePropagation();
    }, true);
  }

  // A confirmation states what the person decides before anything is sent.
  confirmSuspension(title, paragraphs, confirmText, message) {
    this.suspensionConfirm?.close();
    const modal = new Modal(this.app);
    this.suspensionConfirm = modal;
    modal.onClose = () => { if (this.suspensionConfirm === modal) this.suspensionConfirm = null; };
    modal.setTitle(title);
    for (const text of paragraphs) modal.contentEl.createEl("p", { text });
    modal.contentEl.createEl("button", { text: confirmText }).addEventListener("click", () => {
      this.send(message);
      modal.close();
    });
    modal.contentEl.createEl("button", { text: this.french() ? "Annuler" : "Cancel" }).addEventListener("click", () => modal.close());
    modal.open();
  }

  decideSuspension(cause) {
    const french = this.french();
    const what = cause.sha256 ? (cause.path ?? cause.planId) + ", SHA-256 " + cause.sha256 + ", " + cause.size + (french ? " octets" : " bytes")
      : cause.kind === "legacy" ? (french ? "un build antérieur n’en a gardé que la taille, " + cause.size + " octets"
        : "an earlier build kept only its size, " + cause.size + " bytes") : (cause.path ?? cause.planId);
    this.confirmSuspension(french ? "Lever la suspension ?" : "Lift the suspension?", french ? [
      "Vous décidez de lever cette suspension sans preuve.",
      "La version refusée (" + what + ") n’est pas attestée : le journal n’a pu ni l’enregistrer ni la retrouver.",
      "Les écritures d’agents reprendront sans cette preuve. L’historique garde votre décision (levée par une personne, résolution accepted-unattested). L’alerte de refus reste ouverte jusqu’à ce que vous la traitiez.",
    ] : [
      "You decide to lift this suspension without a proof.",
      "The refused version (" + what + ") is not attested: the journal could neither record it nor find it again.",
      "Agent writes will resume without this proof. The history keeps your decision (lifted by a person, resolution accepted-unattested). The refusal alert stays open until you handle it.",
    ], french ? "Confirmer la levée" : "Confirm the lift", { type: "resolve-refusal-cause", id: cause.id, resolution: "accepted-unattested",
      // What the person saw: the journal refuses the decision if the cause changed since (CR2).
      expected: cause.id === 0 ? { size: cause.size } : { count: cause.count, refusedAt: cause.refusedAt, attestedAt: cause.attestedAt } });
  }

  recoverSuspension(cause, causes) {
    if (cause.kind !== "preparation") {
      this.send({ type: "recover-refusals" });
      return;
    }
    const french = this.french();
    const plans = causes.filter(other => other.kind === "preparation" && !other.liftedAt).length;
    this.confirmSuspension(french ? "Déclarer indisponibles les octets des plans ?" : "Declare the plan bytes unavailable?", french ? [
      "L’extension ne peut pas demander au serveur les octets d’un plan refusé.",
      "Relancer la reprise d’ici les déclare indisponibles pour chaque préparation suspendue (" + plans + ") : chacune devient non attestée, et vous pourrez ensuite décider de lever sa suspension.",
      "Rien n’est écrit dans le coffre et aucun plan n’est admis.",
    ] : [
      "The extension cannot ask a server for the bytes of a refused plan.",
      "Running the recovery from here declares them unavailable for every suspended preparation (" + plans + "): each becomes not attested, and you can then decide to lift its suspension.",
      "Nothing is written in the vault and no plan is admitted.",
    ], french ? "Déclarer indisponibles et relancer la reprise" : "Declare unavailable and run the recovery",
    { type: "recover-refusals", plansUnavailable: true });
  }

  async reviewLosses(findings, name, history = [], deletions = [], publications = [], causes = []) {
    this.lossReview?.close();
    const modal = new Modal(this.app);
    this.lossReview = modal;
    this.lossReviewName = name;
    modal.onClose = () => { if (this.lossReview === modal) this.lossReview = null; };
    const french = this.french();
    const title = french ? "Alertes de sauvegarde" : "Save alerts";
    const turn = displayTurn();
    const format = alertDateFormat(french);
    modal.setTitle(name ? title + " · " + name : title);
    modal.contentEl.createEl("p", {
      text: findings.some(finding => finding.sha256)
        ? (french ? "Téléchargez une version pour la restaurer manuellement, ou ignorez l’alerte."
          : "Download a version for manual recovery, then mark it restored or ignore the alert.")
        : findings.length ? (french ? "Consultez les alertes et marquez-les comme traitées." : "Review the alerts and mark them as handled.")
          : (french ? "Aucune alerte de sauvegarde ouverte." : "There are no open save alerts."),
    });
    const byNote = new Map();
    modal.open();
    for (const finding of findings) {
      if (turn.elapsed()) await turn.next();
      if (this.lossReview !== modal) return;
      if (finding.reasonCode === "preimage-unknown") {
        if (!byNote.has(finding.path)) byNote.set(finding.path, []);
        byNote.get(finding.path).push(finding);
        continue;
      }
      const label = (name ? "" : finding.path + " · ") + format.format(new Date(finding.savedAt));
      modal.contentEl.createEl("h3", { text: label });
      modal.contentEl.createEl("pre", { text: this.previewLoss(finding) });
      if (finding.recoveredAt) modal.contentEl.createEl("p", { text: this.recoveredText(finding) });
      if (finding.identicalContentAt?.length) modal.contentEl.createEl("p", { text: this.unprovenContent(finding.identicalContentAt) });
      if (finding.sha256) {
        const button = modal.contentEl.createEl("button", { text: french ? "Télécharger la version sauvegardée" : "Download saved version" });
        button.addEventListener("click", () => this.requestRecovery(finding));
      }
      const actions = finding.sha256 ? [["restored", french ? "Marquer comme restaurée" : "Mark restored"],
        ["ignored", french ? "Ignorer l’alerte" : "Ignore alert"]]
        : [["ignored", french ? "Marquer comme traitée" : "Mark as handled"]];
      for (const [reason, text] of actions) {
        modal.contentEl.createEl("button", { text }).addEventListener("click", () =>
          this.send({ type: "resolve-disappearance", seq: finding.seq, triggerSeq: finding.triggerSeq, reason }));
      }
      if (finding.confirmableDeletion) this.confirmDeletionButton(modal.contentEl, finding.confirmableDeletion);
    }
    for (const [path, incidents] of byNote) {
      if (turn.elapsed()) await turn.next();
      if (this.lossReview !== modal) return;
      const heading = this.incidentCount(incidents.length);
      modal.contentEl.createEl("h3", { text: name ? heading : path + " · " + heading });
      modal.contentEl.createEl("pre", { text: this.previewLoss(incidents.at(-1)) });
      await this.incidentDates(modal.contentEl, incidents, format, turn);
      if (this.lossReview !== modal) return;
      // Resolve exactly the rows this button displayed, even if a newer
      // incident is already durable when the worker receives the click.
      const displayed = incidents.map(({ seq, triggerSeq }) => ({ seq, triggerSeq }));
      modal.contentEl.createEl("button", {
        text: french ? "Marquer comme traitée" : "Mark as handled",
      }).addEventListener("click", () => this.send({ type: "resolve-disappearances", findings: displayed, reason: "ignored" }));
    }
    if (publications.length) {
      // Its own section: neither listed nor counted among the losses.
      modal.contentEl.createEl("h2", { text: french ? "Publications à vérifier" : "Publications to verify" });
      modal.contentEl.createEl("p", { text: french
        ? "Publications d’agents qu’aucun serveur n’a confirmées. Ce ne sont pas des pertes : le journal garde leurs octets exacts. Marquer l’avis traité le ferme sans régler le plan ni écrire dans le coffre."
        : "Agent publications no server confirmed. They are not losses: the journal keeps their exact bytes. Marking a notice handled closes it without settling the plan or writing in the vault." });
      for (const publication of publications) {
        if (turn.elapsed()) await turn.next();
        if (this.lossReview !== modal) return;
        modal.contentEl.createEl("h3", { text: publication.path + " · " + format.format(new Date(publication.savedAt)) });
        for (const text of [this.publicationPlan(publication), this.publicationState(publication), this.publicationReason(publication),
          this.publicationCopy(publication), this.publicationAction(publication)]) modal.contentEl.createEl("p", { text });
        modal.contentEl.createEl("button", { text: french ? "Télécharger la copie gardée" : "Download kept copy" })
          .addEventListener("click", () => this.requestRecovery(publication));
        for (const [reason, text] of [["restored", french ? "Marquer comme restaurée" : "Mark restored"],
          ["ignored", french ? "Marquer comme traitée" : "Mark as handled"]]) {
          modal.contentEl.createEl("button", { text }).addEventListener("click", () =>
            this.send({ type: "resolve-disappearance", seq: publication.seq, triggerSeq: publication.triggerSeq, reason }));
        }
      }
    }
    const activeCauses = causes.filter(cause => !cause.liftedAt);
    if (activeCauses.length) {
      // Its own section: neither a loss nor a publication to verify. Handling the refusal alert does not
      // lift a cause, and lifting a cause does not close its alert.
      modal.contentEl.createEl("h2", { text: french ? "Écritures d’agents suspendues" : "Agent writes suspended" });
      modal.contentEl.createEl("p", { text: french
        ? "Le stockage du journal a refusé ces écritures pour une erreur que ni la limite ni le disque n’expliquent. Les écritures d’agents restent suspendues jusqu’à une preuve liée à ce qui a été refusé : la reprise contrôlée la cherche sans écrire dans le coffre. Si elle ne peut pas l’attester, vous seul pouvez décider de lever la suspension. Traiter l’alerte de refus ne lève pas la cause, et lever la cause ne ferme pas l’alerte."
        : "The journal’s storage refused these writes for an error neither the limit nor the disk explains. Agent writes stay suspended until a proof tied to what was refused: the controlled recovery looks for it without writing in the vault. If it cannot attest it, only you can decide to lift the suspension. Handling the refusal alert does not lift the cause, and lifting the cause does not close the alert." });
      for (const cause of activeCauses) {
        if (turn.elapsed()) await turn.next();
        if (this.lossReview !== modal) return;
        modal.contentEl.createEl("h3", { text: this.causeTitle(cause) });
        for (const text of this.causeLines(cause, format)) modal.contentEl.createEl("p", { text });
        modal.contentEl.createEl("p", { text: this.causeAttestation(cause, format) });
        if (cause.persisted === false) {
          modal.contentEl.createEl("p", { text: french ? "Gardée seulement en mémoire par cette connexion : la prochaine reprise l’enregistre."
            : "Kept in this connection’s memory only: the next recovery records it." });
        }
        modal.contentEl.createEl("button", { text: french ? "Relancer la reprise contrôlée" : "Run the controlled recovery again" })
          .addEventListener("click", () => this.recoverSuspension(cause, causes));
        // Only a cause the recovery could not attest: never one awaiting its recovery.
        if (cause.attestation === "unattested" && cause.id != null) {
          modal.contentEl.createEl("button", { text: french ? "Lever la suspension (décision)" : "Lift the suspension (decision)" })
            .addEventListener("click", () => this.decideSuspension(cause));
        }
      }
    }
    const liftedCauses = causes.filter(cause => cause.liftedAt);
    if (liftedCauses.length) {
      modal.contentEl.createEl("h2", { text: french ? "Historique des suspensions" : "Suspension history" });
      for (const cause of liftedCauses) {
        if (turn.elapsed()) await turn.next();
        if (this.lossReview !== modal) return;
        modal.contentEl.createEl("h3", { text: (french ? "Levée · " : "Lifted · ") + this.causeTitle(cause) + " · " +
          format.format(new Date(cause.liftedAt)) });
        for (const text of [...this.causeLines(cause, format), this.causeLift(cause)]) modal.contentEl.createEl("p", { text });
      }
    }
    if (history.length) {
      modal.contentEl.createEl("h2", { text: french ? "Alertes closes" : "Closed alerts" });
      for (const finding of history) {
        if (turn.elapsed()) await turn.next();
        if (this.lossReview !== modal) return;
        const label = finding.path + " · " + format.format(new Date(finding.resolvedAt));
        modal.contentEl.createEl("h3", { text: (french ? "Close · " : "Closed · ") + label });
        if (finding.reasonCode === "publication-unverified") {
          modal.contentEl.createEl("p", { text: (french ? "Publication à vérifier · " : "Publication to verify · ") +
            this.publicationPlan(finding) + " · " + this.publicationState(finding) });
        }
        // Earlier journal rows used the more specific wording for the same check.
        const match = /^(?:identical content found in |renamed to )([\s\S]+)$/.exec(finding.resolution);
        const detail = match ? this.matchingContent(match[1]) : finding.resolution === "restored"
          ? (french ? "Restaurée" : "Marked restored") : finding.resolution === "deletion-confirmed"
            ? (french ? "Suppression confirmée" : "Deletion confirmed") : (french ? "Ignorée" : "Ignored");
        modal.contentEl.createEl("p", { text: detail });
        if (finding.recoveredAt) modal.contentEl.createEl("p", { text: this.recoveredText(finding) });
      }
    }
    if (deletions.length) {
      modal.contentEl.createEl("h2", { text: french ? "Suppressions non confirmées" : "Unconfirmed deletions" });
      modal.contentEl.createEl("p", { text: french
        ? "Le journal garde la dernière version de ces notes tant que leur suppression n’est pas confirmée. Confirmer lance 30 jours avant la purge ; ignorer une alerte ne le fait pas."
        : "The journal keeps the last version of these notes until their deletion is confirmed. Confirming starts 30 days before purging; ignoring an alert does not." });
      for (const deletion of deletions.slice(0, 100)) {
        const when = deletion.deletedAt ? " · " + new Date(deletion.deletedAt).toLocaleString(french ? "fr" : "en") : "";
        modal.contentEl.createEl("h3", { text: deletion.path + when });
        this.confirmDeletionButton(modal.contentEl, deletion.seq);
      }
      if (deletions.length > 100) {
        modal.contentEl.createEl("p", { text: (french ? "Et " : "And ") + (deletions.length - 100) + (french ? " autres." : " more.") });
      }
    }
  }

  // Confirming is distinct from ignoring: only it starts the 30 days of the deleted note's last version.
  confirmDeletionButton(parent, seq) {
    parent.createEl("button", { text: this.french() ? "Confirmer la suppression" : "Confirm deletion" })
      .addEventListener("click", () => this.send({ type: "confirm-deletion", seq }));
  }

  recoveredText(finding) {
    const when = new Date(finding.recoveredAt).toLocaleString(this.french() ? "fr" : "en");
    return this.french() ? "Récupérée : la note contient de nouveau la version sauvegardée (" + when + ")."
      : "Recovered: the note holds the saved version again (" + when + ").";
  }

  requestRecovery(finding) {
    if (!this.directory) {
      new Notice("Save journal is unavailable. Try again when it is active.");
      return;
    }
    if (this.downloads.size) return;
    const id = randomUUID();
    this.downloads.set(id, { filename: finding.path.split("/").at(-1) + ".saved.md", parts: [] });
    this.send({ type: "restore-disappearance", id, seq: finding.seq, triggerSeq: finding.triggerSeq });
  }

  finishRecovery(message) {
    const download = this.downloads.get(message.id);
    if (!download) return;
    if (!message.bytes) {
      this.downloads.delete(message.id);
      new Notice("Saved version unavailable. " + (message.error ?? "The version may have expired."));
      return;
    }
    download.parts.push(new Blob([message.bytes]));
    if (!message.final) {
      this.send({ type: "restore-next", id: message.id });
      return;
    }
    this.downloads.delete(message.id);
    // Chromium assembles Blob parts by reference. Only one bounded byte
    // chunk is copied into Blob storage per message.
    const url = window.URL.createObjectURL(new Blob(download.parts));
    const link = window.document.createElement("a");
    link.download = download.filename;
    link.href = url;
    link.click();
    window.setTimeout(() => window.URL.revokeObjectURL(url), 1000);
  }

  onWorkerMessage(message) {
    const generation = this.generation;
    if (message.type === "sync-state-request") {
      const cutoffMs = this.syncQuietCutoff?.();
      if (!this.closing && cutoffMs != null && !this.pending.size && !this.nativeWrites.size) {
        this.send({ type: "sync-quiet", cutoffMs });
      }
      return;
    }
    if (message.type === "disk-check-fence") {
      const { id, path: name } = message;
      if (!name) {
        const writing = new Set(this.nativeWrites.keys());
        for (const { entry } of this.pending.values()) {
          writing.add(entry.path);
          if (entry.fromPath) writing.add(entry.fromPath);
        }
        this.send({ type: "disk-check-fence", id, result: [...writing] });
      } else {
        const pending = [...this.nativeWrites.keys()].some(target =>
          target === name || (target.endsWith("/") && name.startsWith(target))) ||
          [...this.pending.values()].some(({ entry }) => entry.path === name || entry.fromPath === name);
        this.send({ type: "disk-check-fence", id, result: !this.closing && !pending });
      }
      return;
    }
    if (message.type === "append-progress") {
      if (message.id === generation.inFlight) this.watchCapture(generation, message.id, message.transferring);
      return;
    }
    if (message.type === "startup-error") {
      generation.startupError = message.message;
      return;
    }
    if (message.type === "startup-progress") {
      window.clearTimeout(generation.watchdog);
      this.watchWorker(generation, "Journal disk check did not progress");
      return;
    }
    if (message.type === "capacity") {
      this.capacity = message.status;
      this.showGeneration(message.status.generation);
      if (!this.capacity.saturated && !this.capacity.unreadable && !this.agentWriteSuspension()) this.agentNotice?.hide();
      this.receipts.dispatchEvent(new CustomEvent("capacity", { detail: message.status }));
      return;
    }
    if (message.type === "ready") {
      this.startedOnce = true;
      this.releaseInitialCheck();
      window.clearTimeout(generation.watchdog);
      this.directory = message.directory;
      this.healthySince = performance.now();
      if (!this.closing) {
        if (this.outageStarted) this.captureSettled(true);
        else this.recovered();
      }
      this.flush();
      return;
    }
    if (message.type === "disappearances" || message.type === "open-disappearances") {
      this.alertDisplay = this.alertDisplay.then(async () => {
        if (this.closing || this.generation !== generation) return;
        try {
          await this.showDisappearances(message.findings, message.type === "open-disappearances", generation);
          if (this.closing || this.generation !== generation) return;
          await this.showPublications(message.publications ?? [], message.type === "open-disappearances", generation,
            message.startup === true);
          if (this.closing || this.generation !== generation) return;
          if (message.causes) this.showSuspension(message.causes, message.startup === true);
          if (message.list && (!message.refresh || this.lossReview)) {
            const name = message.refresh ? this.lossReviewName : undefined;
            const forNote = finding => !name || finding.path === name;
            await this.reviewLosses(message.findings.filter(forNote), name, message.history.filter(forNote),
              (message.deletions ?? []).filter(forNote), (message.publications ?? []).filter(forNote),
              (message.causes ?? []).filter(forNote));
          }
        } catch (error) {
          this.failed("Could not display save disappearances. " + error.message);
        }
      });
      return;
    }
    if (message.type === "disappearances-notified") {
      this.receipts.dispatchEvent(new CustomEvent("disappearance-notified", { detail: message }));
      return;
    }
    if (message.type === "retention-status") {
      if (message.reason === "clock-backward" && !this.closing) {
        this.retentionNotice?.hide();
        this.retentionNotice = new Notice(this.french()
          ? "L’horloge a reculé. Cet intervalle ne compte pas pour les alertes résolues."
          : "The clock moved backward. This interval does not age resolved alerts.", 8_000);
      }
      this.receipts.dispatchEvent(new CustomEvent(message.type, { detail: message }));
      return;
    }
    if (message.type === "reconciliation-error") {
      const { path: name, message: reason } = message;
      if (!this.closing && !this.reconciliationNotices.has(name)) {
        const text = this.french() ? "Versions conservées, impossible de vérifier " : "Versions kept because the journal could not verify ";
        this.reconciliationNotices.set(name, new Notice(text + name + ". " + reason, 0));
      }
      return;
    }
    if (message.type === "reconciliation-recovered") {
      this.reconciliationNotices.get(message.path)?.hide();
      this.reconciliationNotices.delete(message.path);
      return;
    }
    if (message.type === "disk-check" || message.type === "relocation") {
      this.receipts.dispatchEvent(new CustomEvent(message.type, { detail: message }));
      return;
    }
    // X7 (lot IV, 06/12): a person's refused lift, or an incomplete controlled recovery, of the agent write
    // suspension has its own notice, in the interface language: what happened and what to do, never framed
    // as a failed disappearance check.
    if (message.type === "disappearance-error" && (message.path === "agent write suspension" || message.path === "controlled recovery")) {
      if (!this.closing) {
        const fr = this.french();
        const stale = message.code === "CAUSE_STALE" || /changed since it was displayed/.test(message.message ?? "");
        const incomplete = message.code === "RECOVERY_INCOMPLETE" || /^Controlled recovery incomplete/.test(message.message ?? "");
        const text = stale
          ? (fr ? "Suspension des écritures d'agents : rien n'a été levé, car la cause a changé depuis son affichage (un nouveau refus ou une nouvelle reprise). Rouvrez la revue pour décider de nouveau."
            : "Agent write suspension: nothing was lifted, because the cause changed since it was displayed (a new refusal or a new recovery). Open the review again to decide.")
          : incomplete
            ? (fr ? "Suspension des écritures d'agents : la reprise contrôlée n'a pas pu tout enregistrer ; les causes concernées restent suspendues, les autres ont été traitées. Relancez la reprise depuis la revue. Détail : "
              : "Agent write suspension: the controlled recovery could not record everything; those causes stay suspended, the others were treated. Run the recovery again from the review. Detail: ") + message.message
            : (fr ? "Suspension des écritures d'agents : l'action n'a pas abouti, rien n'a été levé. Rouvrez la revue. Détail : "
              : "Agent write suspension: the action did not go through, nothing was lifted. Open the review again. Detail: ") + message.message;
        const name = "agent write suspension";
        this.checkNotices.get(name)?.hide();
        this.checkNotices.set(name, new Notice(text, 0));
      }
      return;
    }
    if (message.type === "disappearance-error") {
      if (!this.closing) {
        const name = message.path ?? "journal";
        this.checkNotices.get(name)?.hide();
        this.checkNotices.set(name, new Notice("Could not check save disappearances for " + name + ". " + message.message, 0));
      }
      return;
    }
    if (message.type === "restored-disappearance") {
      if (!this.closing) this.finishRecovery(message);
      return;
    }
    if ((message.type !== "receipt" && message.type !== "error") ||
        message.id === undefined || message.id !== generation.inFlight) {
      if (message.type === "error" && message.id === undefined) this.failed(message.message);
      return;
    }
    const { entry } = this.pending.get(message.id);
    window.clearTimeout(generation.watchdog);
    generation.inFlight = undefined;
    this.release(message.id);
    if (message.type === "error") {
      if (message.code === "JOURNAL_CAPACITY") this.capacityRefused(entry, message.refusedBy);
      else this.lost([entry.path], message.message);
    }
    if (message.type === "receipt" && message.entry) {
      if (message.entry.sha256 === null) {
        this.lost([entry.path], "Deleted Markdown bytes were unavailable (" + message.entry.contentSource + ")");
      }
      this.receipts.dispatchEvent(new CustomEvent("durable", { detail: message }));
    }
    this.captureSettled(message.type === "receipt" && message.entry?.sha256 !== null);
    this.flush();
  }

  onunload() {
    this.closing = true;
    this.releaseInitialCheck();
    window.clearTimeout(this.restartTimer);
    this.nativeCapture?.uninstall();
    this.agentGate?.uninstall();
    this.agentNotice?.hide();
    this.notice?.hide();
    this.retentionNotice?.hide();
    this.capacityNotice?.hide();
    this.generationNotice?.hide();
    this.modeNotice?.hide();
    this.hookNotice?.hide();
    for (const { notice } of this.lossNotices.values()) notice.hide();
    this.lossNotices.clear();
    for (const notice of this.publicationNotices.values()) notice.hide();
    this.publicationNotices.clear();
    this.suspensionNotice?.hide();
    this.suspensionNotice = null;
    this.suspensionConfirm?.close();
    for (const notice of this.checkNotices.values()) notice.hide();
    this.checkNotices.clear();
    for (const notice of this.reconciliationNotices.values()) notice.hide();
    this.reconciliationNotices.clear();
    this.lossReview?.close();
    this.downloads.clear();
    // A live worker drains accepted captures. During backoff there is no
    // worker to drain them once Obsidian disables the plugin.
    if (this.worker) this.flush();
    else this.abandonPending("Journal shut down during worker outage");
  }
};

function connectWorker(remote, ipcRenderer, filename, config, onMessage, onExit, onConnected) {
  const channel = "optimike-save-journal:" + randomUUID();
  let port;
  let active = true;
  let sending;
  let findings = { findings: [], history: [], publications: [], causes: [] };
  const close = error => {
    if (!active) return;
    active = false;
    ipcRenderer.removeListener(channel, receive);
    port?.close();
    sending = undefined;
    onExit(error);
  };

  function sendChunk() {
    while (sending.fields[sending.index]?.value.length === 0) sending.index++;
    const index = sending.index;
    const field = sending.fields[index];
    if (!field) {
      const { id } = sending;
      port.postMessage({ type: "append-end" });
      sending = undefined;
      onMessage({ type: "append-progress", id, transferring: false });
      return;
    }
    const end = field.text ? textSliceEnd(field.value, sending.offset)
      : Math.min(sending.offset + WIRE_BYTES, field.value.length);
    const data = field.text ? field.value.slice(sending.offset, end)
      : new Uint8Array(field.value.subarray(sending.offset, end));
    if (end === field.value.length) {
      sending.index++;
      sending.offset = 0;
    } else {
      sending.offset = end;
    }
    sending.awaiting = { field: index, offset: end };
    // Copied, never transferred: Electron's main process receives a message that transfers an ArrayBuffer
    // from the renderer as null.
    port.postMessage({ type: "append-chunk", field: index, data });
  }

  function receive(event) {
    port = event.ports[0];
    port.onmessage = ({ data }) => {
      if (!active) return;
      if (data.type === "transport-exit") close(data.error);
      else if (data.type === "append-chunk-received") {
        if (sending?.id === data.id && sending.awaiting.field === data.field && sending.awaiting.offset === data.offset) {
          onMessage({ type: "append-progress", id: data.id, transferring: true });
          sendChunk();
        }
      } else if (data.type === "finding-chunk") {
        findings[data.field].push(...data.rows);
      } else if (data.type === "disappearances" || data.type === "open-disappearances") {
        const message = { ...findings, ...data };
        // Causes travel only in the messages that carry them (causeCount), an empty list included.
        if (data.causeCount === undefined) delete message.causes;
        findings = { findings: [], history: [], publications: [], causes: [] };
        onMessage(message);
      } else onMessage(data);
    };
    port.onmessageerror = () => close("Could not decode a message from the save journal worker.");
    port.onclose = () => close("The save journal worker connection closed.");
    // Finish Electron Remote setup before arming native writes. The Vault
    // observer is already active. The worker starts scanning after arming.
    onConnected();
    port.postMessage({ type: "transport-start", config });
  }
  async function bootstrap() {
    // Keep cold module loading and connection setup in separate turns.
    await yieldTurn();
    if (!active) return;
    const connect = remote.require(filename);
    await yieldTurn();
    if (!active) return;
    ipcRenderer.once(channel, receive);
    connect(remote.getCurrentWebContents(), channel);
  }
  void bootstrap().catch(error => close(error.message));

  return {
    post(message) {
      if (message.type !== "append") {
        port.postMessage(message);
        return;
      }
      const input = { ...message.input };
      if (input.preimageEvidence) input.preimageEvidence = { ...input.preimageEvidence };
      const fields = [];
      for (const [object, key, target] of [[input, "bytes", "bytes"],
        [input.preimageEvidence, "bytes", "preimage"], [input, "editorBaseText", "editorBase"]]) {
        const value = object?.[key];
        if (value == null) continue;
        fields.push({ value, target, text: typeof value === "string" });
        delete object[key];
      }
      const wireSize = fields.reduce((size, { value, text }) => size + value.length * (text ? 2 : 1), 0);
      if (wireSize <= WIRE_BYTES) {
        port.postMessage(message);
        return;
      }
      sending = { id: message.id, index: 0, offset: 0, fields };
      onMessage({ type: "append-progress", id: message.id, transferring: true });
      port.postMessage({ type: "append-start", append: { ...message, input },
        fields: fields.map(({ value, target, text }) => ({ length: value.length, target, text })) });
      sendChunk();
    },
    terminate: close,
  };
}

function textSliceEnd(text, offset) {
  const end = Math.min(offset + WIRE_BYTES / 4, text.length);
  const lead = text.charCodeAt(end - 1);
  const trail = text.charCodeAt(end);
  return lead >= 0xd800 && lead <= 0xdbff && trail >= 0xdc00 && trail <= 0xdfff ? end - 1 : end;
}

async function hashInSlices(text) {
  const hash = createHash("sha256");
  for (let offset = 0; offset < text.length;) {
    const end = textSliceEnd(text, offset);
    hash.update(text.slice(offset, end));
    offset = end;
    if (offset < text.length) await yieldTurn();
  }
  return hash.digest("hex");
}

async function matchesCapture(observed, expected) {
  const text = typeof expected === "string";
  if (!text && observed.length !== expected.length) return false;
  let byteOffset = 0;
  for (let offset = 0; offset < expected.length;) {
    const end = text ? textSliceEnd(expected, offset) : Math.min(offset + WIRE_BYTES, expected.length);
    const slice = text ? Buffer.from(expected.slice(offset, end), "utf8") : expected.subarray(offset, end);
    const byteEnd = byteOffset + slice.length;
    if (!observed.subarray(byteOffset, byteEnd).equals(slice)) return false;
    byteOffset = byteEnd;
    offset = end;
    if (offset < expected.length) await yieldTurn();
  }
  return byteOffset === observed.length;
}

function displayTurn() {
  let until = performance.now() + TURN_MS;
  return {
    elapsed: () => performance.now() >= until,
    async next() {
      await yieldTurn();
      until = performance.now() + TURN_MS;
    },
  };
}

function alertDateFormat(french) {
  return new Intl.DateTimeFormat(french ? "fr" : "en", {
    year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric",
  });
}
