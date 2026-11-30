const { Notice, Plugin, MarkdownView, FileSystemAdapter, TFile, apiVersion } = require("obsidian");
const path = require("node:path");
const { fork } = require("node:child_process");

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

    const vault = this.app.vault;
    const adapter = vault.adapter;
    if (!(adapter instanceof FileSystemAdapter)) {
      this.failed("Desktop filesystem adapter required");
      return;
    }

    // Obsidian injects its API into require() for main.js. Load the plugin's
    // sibling files with native require from the resolved plugin directory.
    try {
      const pluginDir = adapter.getFullPath(this.manifest.dir);
      const { localRoot } = window.require(path.join(pluginDir, "paths.cjs"));
      const { installNativeCapture, observeVault, MAX_CAPTURE_BYTES } =
        window.require(path.join(pluginDir, "capture.cjs"));
      this.queueLimit = MAX_CAPTURE_BYTES;
      const config = JSON.stringify({ root: localRoot(), vault: adapter.getBasePath() });
      const env = { ...process.env };
      delete env.NODE_OPTIONS;
      delete env.ELECTRON_RUN_AS_NODE;
      this.worker = fork(path.join(pluginDir, "worker.cjs"), [config], {
        execPath: "node",
        execArgv: [],
        env,
        windowsHide: true,
        silent: true,
      });
      // Drain diagnostics privately. Only explicit IPC errors appear in the UI.
      this.worker.stderr.resume();
      this.worker.stdout.resume();
      this.worker.on("message", message => this.onWorkerMessage(message));
      this.worker.once("error", error => {
        this.workerFailure = true;
        this.failed(error.code === "ENOENT" ? "Node.js 22.13+ is required on the Desktop PATH" : error.message);
      });
      this.worker.once("disconnect", () => {
        if (this.closing || this.workerFailure) return;
        this.workerFailure = true;
        this.failed("Journal worker stopped");
      });

      // The private adapter and native editor handoff were verified on this
      // version. Other Desktop versions use event observation only.
      const capture = {
        submit: (entry, bytes) => this.submit(entry, bytes),
        snapshot: read => this.stageSnapshot(read),
        failed: message => this.failed(message),
      };
      this.nativeCapture = apiVersion === "1.14.5"
        ? installNativeCapture(vault, MarkdownView.prototype, capture) : null;
      for (const event of observeVault(vault, TFile, capture, this.nativeCapture)) this.registerEvent(event);
      this.registerInterval(window.setInterval(() => {
        if (!this.workerFailure) this.send({ type: "prune" });
      }, 60 * 60 * 1000));
    } catch (error) {
      this.failed(error.message);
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
    this.status("capture gap", message);
    if (!this.gap) {
      this.gap = true;
      this.notice = new Notice("Save journal could not capture a change. " + message, 0);
    }
  }

  stageSnapshot(read) {
    let size = 0;
    let released = false;
    const result = read(length => {
      if (released || this.closing || this.workerFailure ||
          this.queuedBytes + this.snapshotBytes + length > this.queueLimit) {
        throw new Error("Cannot reserve memory for Markdown snapshot");
      }
      size = length;
      this.snapshotBytes += size;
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

  submit(entry, bytes) {
    const staged = bytes?.result ? bytes : null;
    if (staged) {
      if (staged.consumed) return;
      staged.consumed = true;
    }
    if (this.closing || this.workerFailure || this.pending.size >= 256) {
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
        // A delete still needs its receipt if the before-image could not be read.
        if (error && entry.event !== "delete") throw error;
        if (this.workerFailure) throw new Error("Journal worker has stopped");
        const size = typeof value === "string" ? Buffer.byteLength(value) : value?.byteLength ?? 0;
        if (this.queuedBytes + this.snapshotBytes - reserved + size > this.queueLimit) {
          throw new Error("Capture queue byte limit reached");
        }
        this.queuedBytes += size - reserved;
        this.pending.set(id, size);
        const isBase64 = Buffer.isBuffer(value);
        this.send({ type: "append", id, input: {
          ...entry, bytes: isBase64 ? value.toString("base64") : value ?? null, isBase64,
        } });
      } catch (error) {
        this.release(id);
        this.failed(error.message);
      }
    });
  }

  send(message) {
    this.worker.send(message, error => {
      if (!error) return;
      this.release(message.id);
      this.failed(error.message);
    });
  }

  release(id) {
    this.queuedBytes -= this.pending.get(id) ?? 0;
    this.pending.delete(id);
  }

  onWorkerMessage(message) {
    if (this.closing) return;
    if (message.type === "ready") {
      this.directory = message.directory;
      if (!this.gap) this.status(this.nativeCapture ? "active" : "events only",
        this.nativeCapture ? "Desktop write capture is active"
          : "This Desktop version uses after-the-fact events. Fast overwrites can escape capture.");
      return;
    }
    this.release(message.id);
    if (message.type === "error") {
      if (message.id === undefined && !this.directory) this.workerFailure = true;
      this.failed(message.message);
    }
    if (message.type === "receipt" && message.entry) {
      if (message.entry.sha256 === null) this.failed("Deleted Markdown bytes were unavailable");
      this.receipts.dispatchEvent(new CustomEvent("durable", { detail: message }));
    }
  }

  onunload() {
    this.nativeCapture?.uninstall();
    this.notice?.hide();
    this.closing = true;
    if (this.worker && !this.workerFailure) {
      // Let the already admitted captures finish before closing the database.
      void this.serial.then(() => {
        if (!this.workerFailure) this.send({ type: "close" });
      });
    }
  }
};
