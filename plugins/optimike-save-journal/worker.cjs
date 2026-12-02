const path = require("node:path");
const { isMainThread, parentPort, Worker, workerData } = require("node:worker_threads");

if (isMainThread) {
  // Called in Electron's main process. Workers are threads in that process,
  // so there is no executable argument, PATH lookup or run-as-node mode.
  module.exports = function startJournalWorker(owner, config, onMessage, onExit) {
    const [major, minor] = process.versions.node.split(".").map(Number);
    if (major < 22 || (major === 22 && minor < 13)) {
      throw new Error("The Obsidian installer must include Node.js 22.13+ for the save journal");
    }
    const script = path.resolve(__filename);
    const worker = new Worker(script, { workerData: config, execArgv: [] });
    let failure;
    const terminate = () => { void worker.terminate(); };
    let attached = true;
    const ownerGone = () => {
      attached = false;
      terminate();
    };
    const navigation = (details, _url, isSameDocument, isMainFrame) => {
      if ((details.isMainFrame ?? isMainFrame) && !(details.isSameDocument ?? isSameDocument)) ownerGone();
    };
    owner.once("destroyed", ownerGone);
    owner.once("render-process-gone", ownerGone);
    owner.on("did-start-navigation", navigation);
    worker.on("message", message => { if (attached) onMessage(message); });
    worker.once("error", error => { failure = error.message; });
    worker.once("exit", () => {
      owner.removeListener("destroyed", ownerGone);
      owner.removeListener("render-process-gone", ownerGone);
      owner.removeListener("did-start-navigation", navigation);
      if (attached && !owner.isDestroyed()) onExit(failure);
    });
    worker.unref();
    return { post: message => worker.postMessage(message), terminate };
  };
} else {
  start();
}

function start() {
  let journal;
  try {
    const { openJournal } = require("./store.cjs");
    journal = openJournal(workerData);
  } catch (error) {
    parentPort.postMessage({ type: "startup-error", message: error.message });
    parentPort.close();
    return;
  }

  const error = ({ path, message }) => parentPort.postMessage({ type: "disappearance-error", path, message });
  let scan;
  let queued = false;
  let scanAgain = false;
  let closing = false;
  const enqueueScan = () => {
    scanAgain = true;
    if (queued || closing) return;
    queued = true;
    setImmediate(runSlice);
  };
  function runSlice() {
    queued = false;
    if (closing) return;
    if (!scan) {
      scanAgain = false;
      scan = journal.checkSteps(error);
    }
    const until = performance.now() + 40;
    try {
      do {
        const step = scan.next();
        if (step.done) {
          scan = undefined;
          if (step.value.length) parentPort.postMessage({ type: "disappearances", findings: step.value });
          if (scanAgain) enqueueScan();
          return;
        }
      } while (performance.now() < until);
      queued = true;
      setImmediate(runSlice);
    } catch (failure) {
      scan = undefined;
      error(failure);
    }
  }

  parentPort.on("message", request => {
    try {
      if (request.type === "close") {
        closing = true;
        try { journal.close(); } finally { parentPort.close(); }
        return;
      }
      if (request.type === "prune") {
        journal.prune();
        enqueueScan();
        return;
      }
      if (request.type === "notified") {
        journal.markNotified(request.findings);
        parentPort.postMessage({ type: "disappearances-notified", sequences: request.findings.map(f => f.seq) });
        return;
      }
      if (request.type === "resolve-disappearance") {
        journal.resolveDisappearance(request.seq, request.triggerSeq, request.reason);
        parentPort.postMessage({ type: "open-disappearances", findings: journal.openDisappearances(),
          resolution: { seq: request.seq, triggerSeq: request.triggerSeq } });
        return;
      }
      if (request.type === "open-disappearances") {
        parentPort.postMessage({ type: "open-disappearances", findings: journal.openDisappearances(), list: true });
        return;
      }
      if (request.type === "restore-disappearance") {
        try {
          const bytes = journal.restoreDisappearance(request.seq, request.triggerSeq);
          parentPort.postMessage({ type: "restored-disappearance", id: request.id, bytes });
        } catch (error) {
          parentPort.postMessage({ type: "restored-disappearance", id: request.id, error: error.message });
        }
        return;
      }
      const input = request.input;
      if (typeof input.bytes === "string") input.bytes = Buffer.from(input.bytes, "utf8");
      const entry = journal.append(input);
      parentPort.postMessage({ type: "receipt", id: request.id, entry, durableAt: Date.now() });
      if (entry && !entry.localWrite) enqueueScan();
    } catch (error) {
      parentPort.postMessage({ type: "error", id: request.id, message: error.message });
    }
  });
  async function startup() {
    // Capture disk differences durably first. The expensive comparison can
    // then run after ready, fenced by the trigger sequence.
    if (workerData.reconcile) {
      const { readReconciliationSnapshot } = require("./capture.cjs");
      for (const name of journal.watchedPaths()) {
        try {
          journal.reconcile(name, await readReconciliationSnapshot(workerData.vault, name));
        } catch (failure) {
          error({ path: name, message: failure.message });
        }
        parentPort.postMessage({ type: "startup-progress" });
      }
    }
    parentPort.postMessage({ type: "ready", directory: journal.directory });
    parentPort.postMessage({ type: "open-disappearances", findings: journal.openDisappearances() });
    enqueueScan();
  }
  startup().catch(failure => {
    parentPort.postMessage({ type: "startup-error", message: failure.message });
    try { journal.close(); } finally { parentPort.close(); }
  });
}
