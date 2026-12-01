const { Notice, Plugin, MarkdownView, FileSystemAdapter, TFile } = require("obsidian");
const path = require("node:path");

const RESTART_LIMIT = 5;
const HEALTHY_MS = 60_000;

module.exports = class OptimikeSaveJournal extends Plugin {
  onload() {
    this.receipts = new EventTarget();
    this.indicator = this.addStatusBarItem();
    this.status("starting");
    this.pending = new Map();
    this.queuedBytes = 0;
    this.snapshotBytes = 0;
    this.serial = Promise.resolve();
    this.seq = 0;
    this.restartAttempts = 0;
    this.gaps = 0;

    const vault = this.app.vault;
    const adapter = vault.adapter;
    if (!(adapter instanceof FileSystemAdapter)) {
      this.failed("Desktop filesystem adapter required");
      return;
    }

    try {
      const pluginDir = adapter.getFullPath(this.manifest.dir);
      const { localRoot } = window.require(path.join(pluginDir, "paths.cjs"));
      const { installNativeCapture, observeVault, MAX_CAPTURE_BYTES } =
        window.require(path.join(pluginDir, "capture.cjs"));
      this.queueLimit = MAX_CAPTURE_BYTES;

      const capture = {
        submit: (entry, bytes) => this.submit(entry, bytes),
        snapshot: read => this.stageSnapshot(read),
        failed: message => this.failed(message),
        degraded: () => this.useEventsOnly(),
      };
      try {
        this.nativeCapture = installNativeCapture(vault, MarkdownView.prototype, capture);
      } catch {
        // A non-writable or incompatible adapter still supports Vault events.
      }
      if (!this.nativeCapture) this.useEventsOnly();
      for (const event of observeVault(vault, TFile, capture, this.nativeCapture)) this.registerEvent(event);

      const remote = window.require("electron").remote;
      const start = remote.require(path.join(pluginDir, "worker.cjs"));
      const owner = remote.getCurrentWebContents();
      const config = { root: localRoot(), vault: adapter.getBasePath() };
      this.launch = (onMessage, onExit) => start(owner, config, onMessage, onExit);
      this.startWorker();
      this.registerInterval(window.setInterval(() => {
        if (this.directory) this.send({ type: "prune" });
      }, 60 * 60 * 1000));
    } catch (error) {
      this.failed("Journal worker unavailable. " + error.message);
    }
  }

  useEventsOnly() {
    if (this.modeNotice) return;
    this.nativeCapture?.uninstall();
    this.nativeCapture = null;
    const message = "Save journal is using after-the-fact events. Fast overwrites can escape capture.";
    this.modeNotice = new Notice(message, 0);
    if (this.directory && !this.gapActive) this.status("events only", message);
  }

  startWorker() {
    const generation = {};
    this.generation = generation;
    this.startupError = undefined;
    this.stopped = new Promise(resolve => { generation.resolve = resolve; });
    try {
      this.worker = this.launch(
        message => {
          if (this.generation === generation) this.onWorkerMessage(message);
        },
        error => this.workerStopped(generation, error ?? this.startupError),
      );
    } catch (error) {
      this.workerStopped(generation, error.message);
    }
  }

  workerStopped(generation, error) {
    generation.resolve();
    if (this.generation !== generation) return;
    this.generation = null;
    this.worker = null;
    this.directory = undefined;
    const unconfirmed = this.pending.size;
    this.pending.clear();
    this.queuedBytes = 0;
    if (this.closing) return;

    if (this.healthySince !== undefined && performance.now() - this.healthySince >= HEALTHY_MS) {
      this.restartAttempts = 0;
    }
    this.healthySince = undefined;
    this.outageStarted ??= new Date().toISOString();
    const detail = (error || "Journal worker stopped") +
      (unconfirmed ? ". " + unconfirmed + " captures did not receive confirmation" : "");
    const retry = this.restartAttempts < RESTART_LIMIT;
    this.failed(detail + (retry ? ". Restart scheduled." : ". Restart limit reached. Reload the plugin to retry."));
    if (retry) {
      const delay = 500 * 2 ** this.restartAttempts++;
      this.restartTimer = window.setTimeout(() => this.startWorker(), delay);
    }
  }

  status(text, detail) {
    const value = "Save journal: " + text;
    this.indicator.setText(value);
    this.indicator.setAttribute("role", "status");
    this.indicator.setAttribute("aria-label", detail ? value + ". " + detail : value);
    this.indicator.setAttribute("title", detail ?? value);
  }

  failed(message) {
    if (this.closing) return;
    if (!this.gapActive) {
      this.gapActive = true;
      this.gaps++;
      this.notice?.hide();
      this.notice = new Notice("Save journal could not confirm a capture. " + message, 0);
    }
    this.lastGap = message;
    this.status("capture gap", message + " Episodes: " + this.gaps + ".");
  }

  recovered() {
    this.gapActive = false;
    const mode = this.nativeCapture ? "Desktop write capture is active."
      : "Fast overwrites can escape after-the-fact events.";
    this.status(this.nativeCapture ? "active" : "events only", mode +
      (this.gaps ? " Capture gap episodes: " + this.gaps + ". Last: " + this.lastGap : ""));
  }

  stageSnapshot(read) {
    let size = 0;
    let released = false;
    const result = read(length => {
      if (released || !this.worker ||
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

  submit(entry, bytes, nativeBytes) {
    const staged = bytes?.result ? bytes : null;
    if (staged) {
      if (staged.consumed) return;
      staged.consumed = true;
    }
    if (this.closing || !this.worker || this.pending.size >= 256) {
      staged?.release();
      if (this.pending.size >= 256) this.failed("Capture queue is full");
      return;
    }
    const id = ++this.seq;
    const reserved = staged ? 0 : typeof bytes === "string" ? Buffer.byteLength(bytes) : bytes?.byteLength ?? 0;
    if (reserved + this.queuedBytes + this.snapshotBytes > this.queueLimit) {
      staged?.release();
      this.failed("Capture queue byte limit reached");
      return;
    }
    this.queuedBytes += reserved;
    this.pending.set(id, reserved);
    this.serial = this.serial.then(async () => {
      try {
        const { value, error } = staged ? await staged.result : { value: bytes };
        staged?.release();
        if (!this.pending.has(id)) return;
        // A delete still needs its receipt if the before-image could not be read.
        if (error && entry.event !== "delete") throw error;
        if (nativeBytes !== undefined && value?.equals(
          typeof nativeBytes === "string" ? Buffer.from(nativeBytes, "utf8") : nativeBytes,
        )) {
          this.release(id);
          return;
        }
        const size = typeof value === "string" ? Buffer.byteLength(value) : value?.byteLength ?? 0;
        if (this.queuedBytes + this.snapshotBytes - reserved + size > this.queueLimit) {
          throw new Error("Capture queue byte limit reached");
        }
        this.queuedBytes += size - reserved;
        this.pending.set(id, size);
        this.send({ type: "append", id, input: { ...entry, bytes: value ?? null } });
      } catch (error) {
        this.release(id);
        this.failed(error.message);
      }
    });
  }

  send(message) {
    try {
      this.worker.post(message);
    } catch (error) {
      // A transport failure can leave this request unconfirmed.
      this.worker?.terminate();
      this.failed(error.message);
    }
  }

  release(id) {
    this.queuedBytes -= this.pending.get(id) ?? 0;
    this.pending.delete(id);
  }

  onWorkerMessage(message) {
    if (this.closing) return;
    if (message.type === "ready") {
      this.directory = message.directory;
      this.healthySince = performance.now();
      if (this.outageStarted) {
        this.lastGap += " Worker outage: " + this.outageStarted + " to " + new Date().toISOString() + ".";
        this.outageStarted = undefined;
      }
      this.recovered();
      return;
    }
    this.release(message.id);
    if (message.type === "startup-error") this.startupError = message.message;
    if (message.type === "error") this.failed(message.message);
    if (message.type === "receipt" && message.entry) {
      if (message.entry.sha256 === null) this.failed("Deleted Markdown bytes were unavailable");
      else if (this.gapActive) this.recovered();
      this.receipts.dispatchEvent(new CustomEvent("durable", { detail: message }));
    }
  }

  onunload() {
    this.closing = true;
    window.clearTimeout(this.restartTimer);
    this.nativeCapture?.uninstall();
    this.notice?.hide();
    this.modeNotice?.hide();
    // Drain already admitted captures before closing the database.
    void this.serial.then(() => {
      if (this.worker) this.send({ type: "close" });
    });
  }
};
