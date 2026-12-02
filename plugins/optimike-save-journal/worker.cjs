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

  const error = ({ path, message, persisted }) => {
    if (!persisted) parentPort.postMessage({ type: "disappearance-error", path, message });
  };
  let scan;
  let queued = false;
  let scanAgain = false;
  let closing = false;
  let appends = Promise.resolve();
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
      appends = appends.then(async () => {
        if (closing) return;
        const { input } = request;
        if (typeof input.bytes === "string") input.bytes = Buffer.from(input.bytes, "utf8");
        const move = await matchLiveRelocation(journal, workerData, input);
        if (closing) return;
        const entry = journal.append(move ?? input);
        parentPort.postMessage({ type: "receipt", id: request.id, entry, durableAt: Date.now() });
        if (entry && !entry.localWrite) enqueueScan();
      }).catch(error => {
        parentPort.postMessage({ type: "error", id: request.id, message: error.message });
      });
    } catch (error) {
      parentPort.postMessage({ type: "error", id: request.id, message: error.message });
    }
  });
  async function startup() {
    // Capture disk differences durably first. The expensive comparison can
    // then run after ready, fenced by the trigger sequence.
    if (workerData.reconcile) {
      await reconcileVault(journal, workerData, error,
        () => parentPort.postMessage({ type: "startup-progress" }));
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

async function matchLiveRelocation(journal, { vault, configDir }, input) {
  const candidate = journal.liveRelocation(input);
  if (!candidate) return null;
  const { readReconciliationSnapshot } = require("./capture.cjs");
  const { sha256 } = require("./paths.cjs");
  const progress = () => {
    if (performance.now() > deadline) throw new Error("Live relocation search exceeded its time budget");
  };
  const deadline = performance.now() + 1_500;
  try {
    const matches = await relocationCandidates(journal, vault, configDir, new Map([[input.path, candidate]]),
      progress, true);
    if (matches[0]?.[1] !== candidate.destination) return null;
    const bytes = await readReconciliationSnapshot(vault, candidate.destination);
    if (!bytes || sha256(bytes) !== candidate.sha256 ||
        await readReconciliationSnapshot(vault, input.path) !== null) return null;
    return { ...input, path: candidate.destination, fromPath: input.path, event: "rename", matchedRelocation: true, bytes };
  } catch {
    // When the move cannot be verified, keep the deletion available for detection.
    return null;
  }
}


async function reconcileVault(journal, { vault, configDir }, onError, progress) {
  const { readReconciliationSnapshot } = require("./capture.cjs");
  const missing = new Map();
  for (const name of journal.watchedPaths()) {
    try {
      const bytes = await readReconciliationSnapshot(vault, name);
      const expected = bytes === null && journal.reconciliationHead(name);
      if (expected) missing.set(name, expected);
      else journal.reconcile(name, bytes);
    } catch (failure) {
      onError({ path: name, message: failure.message });
    }
    progress();
  }
  if (!missing.size) return;

  try {
    const matches = await relocationCandidates(journal, vault, configDir, missing, progress);
    for (const [source, destination] of matches) {
      try {
        const bytes = await readReconciliationSnapshot(vault, destination);
        if (await readReconciliationSnapshot(vault, source) === null &&
            journal.reconcileRelocation(source, destination, bytes)) missing.delete(source);
      } catch (failure) {
        onError({ path: source, message: failure.message });
      }
      progress();
    }
  } catch (failure) {
    onError({ path: "startup relocation scan", message: failure.message });
  }

  for (const name of missing.keys()) {
    try {
      journal.reconcile(name, await readReconciliationSnapshot(vault, name));
    } catch (failure) {
      onError({ path: name, message: failure.message });
    }
    progress();
  }
}

async function relocationCandidates(journal, vault, configDir, missing, progress, includeKnown = false) {
  const { readdir, stat } = require("node:fs/promises");
  const { isNote, sha256 } = require("./paths.cjs");
  const { MAX_CAPTURE_BYTES, readReconciliationSnapshot } = require("./capture.cjs");
  const sources = new Map();
  const sizes = new Set();
  for (const [name, { size, sha256: hash }] of missing) {
    if (!Number.isInteger(size) || size > MAX_CAPTURE_BYTES) continue;
    sizes.add(size);
    sources.set(hash, sources.has(hash) ? null : name);
  }
  if (!sizes.size) return [];
  const matches = new Map();
  const pending = [""];
  let visited = 0;
  let bytesRead = 0;
  while (pending.length) {
    const directory = pending.pop();
    for (const entry of await readdir(path.join(vault, directory), { withFileTypes: true })) {
      if (++visited > 50_000) throw new Error("Too many paths to identify a unique relocation");
      if (includeKnown) progress();
      const name = directory ? directory + "/" + entry.name : entry.name;
      if (entry.name.startsWith(".") || name === configDir) continue;
      if (entry.isDirectory()) {
        pending.push(name);
        continue;
      }
      if (!entry.isFile() || !isNote(name) || (!includeKnown && journal.reconciliationHead(name))) continue;
      try {
        const { size } = await stat(path.join(vault, name));
        if (!sizes.has(size)) continue;
        bytesRead += size;
        if (bytesRead > 256 * 1024 * 1024) throw new Error("Relocation search exceeded 256 MiB");
        const bytes = await readReconciliationSnapshot(vault, name);
        const source = bytes && sources.get(sha256(bytes));
        if (source) matches.set(source, matches.has(source) ? null : name);
      } catch (failure) {
        if (failure.code !== "ENOENT") throw failure;
      }
      progress();
    }
    progress();
  }
  return [...matches].filter(([, name]) => name !== null);
}
