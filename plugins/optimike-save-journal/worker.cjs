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

  function checkDisappearances() {
    try {
      const findings = journal.checkDisappearances();
      if (findings.length) parentPort.postMessage({ type: "disappearances", findings });
    } catch (error) {
      parentPort.postMessage({ type: "disappearance-error", message: error.message });
    }
  }

  parentPort.on("message", request => {
    try {
      if (request.type === "close") {
        try { journal.close(); } finally { parentPort.close(); }
        return;
      }
      if (request.type === "prune") {
        journal.prune();
        checkDisappearances();
        return;
      }
      if (request.type === "notified") {
        journal.markNotified(request.sequences);
        parentPort.postMessage({ type: "disappearances-notified", sequences: request.sequences });
        return;
      }
      if (request.type === "restore-disappearance") {
        try {
          const bytes = journal.restoreDisappearance(request.seq);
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
      if (input.origin === "external") checkDisappearances();
    } catch (error) {
      parentPort.postMessage({ type: "error", id: request.id, message: error.message });
    }
  });
  parentPort.postMessage({ type: "ready", directory: journal.directory });
  checkDisappearances();
}
