const path = require("node:path");
const { isMainThread, parentPort, Worker, workerData } = require("node:worker_threads");
const DISK_CHECK_MS = 5 * 60_000;
const SYNC_STATE_POLL_MS = 500;
const RECENT_WRITE_MS = 2_000;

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
  let moveTimer;
  let diskTimer;
  let checkingDisk = false;
  let initialized = false;
  let pruneRequested = false;
  let pruneAfterDisk = false;
  let lastRetentionStatus;
  let nextFence = 0;
  const fences = new Map();
  const diskState = new Map();
  const inventory = new Map();
  const knownHeads = journal.knownHeadPaths();
  for (const [name, size] of workerData.inventory ?? []) {
    if (knownHeads.has(name)) continue;
    if (!inventory.has(size)) inventory.set(size, []);
    inventory.get(size).push(name);
  }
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
          else if (initialized && pruneRequested && !checkingDisk) {
            pruneRequested = false;
            serialize(() => {
              if (checkingDisk || scan || scanAgain) {
                pruneRequested = true;
                return;
              }
              const result = journal.prune();
              pruneRequested = result.deferred === "checks-pending";
              reportRetention(journal.retentionStatus(), result.purged);
            });
          }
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

  function reportRetention(reason, purged) {
    if (reason === lastRetentionStatus && !purged) return;
    lastRetentionStatus = reason;
    parentPort.postMessage({ type: "retention-status", reason, purged });
  }

  function scheduleMoves() {
    clearTimeout(moveTimer);
    const deadline = journal.nextDeletion();
    if (deadline === null || closing) return;
    moveTimer = setTimeout(() => serialize(async () => {
      await settleDeletions(journal.pendingDeletions(Date.now()));
      if (!closing && journal.nextDeletion() !== null) {
        parentPort.postMessage({ type: "sync-state-request" });
      }
      scheduleMoves();
    }), Math.max(0, Math.min(SYNC_STATE_POLL_MS, deadline - Date.now())));
  }

  async function settleDeletions(deletions) {
    if (!deletions.length) return;
    const candidates = deletions.map(deletion => journal.pendingRelocation(deletion));
    for (const [index, deletion] of deletions.entries()) {
      try {
        await settleMove(deletion, candidates[index]);
      } catch (failure) {
        if (!closing) error({ path: deletion.path, message: failure.message });
      }
      if (closing) return;
      journal.releaseDeletion(deletion.seq);
    }
    enqueueScan();
  }

  function serialize(operation, id) {
    appends = appends.then(async () => {
      if (!closing) await operation();
    }).catch(error => {
      if (!closing) parentPort.postMessage({ type: "error", id, message: error.message });
    });
  }

  async function settleMove(deletion, candidate) {
    if (!candidate) return;
    const bytes = await verifyMove(journal, workerData.vault, inventory, deletion.path, candidate);
    if (!bytes || closing) return;
    const { lateArrival } = candidate;
    const moved = journal.append({ origin: "external", event: "rename", path: candidate.destination, fromPath: deletion.path,
      bytes, observedMs: Date.now(), matchedRelocation: true, matchedDeletion: deletion, lateArrival });
    if (moved) parentPort.postMessage({ type: "relocation", entry: moved });
    if (lateArrival && moved) {
      parentPort.postMessage({ type: "open-disappearances", findings: journal.openDisappearances(), matchedContent: candidate.destination });
    }
  }

  async function diskCheck(asOfMs) {
    if (checkingDisk || closing) return;
    checkingDisk = true;
    const started = performance.now();
    try {
      const activeWrites = await fenceDiskCheck();
      if (closing) return;
      const counts = await reconcileChanged(journal, workerData.vault, diskState, asOfMs,
        new Set(activeWrites || []), fenceDiskCheck, () => appends, () => closing, error);
      if (closing) return;
      if (pruneAfterDisk && !counts.deferred && !counts.errors) {
        pruneAfterDisk = false;
        pruneRequested = true;
      }
      enqueueScan();
      parentPort.postMessage({ type: "disk-check", paths: counts.paths, read: counts.read,
        elapsedMs: performance.now() - started });
    } catch (failure) {
      if (!closing) error({ path: "periodic disk check", message: failure.message });
    } finally {
      checkingDisk = false;
    }
  }

  function fenceDiskCheck(name) {
    if (!workerData.rendererFences || closing) return name ? !closing : [];
    return new Promise(resolve => {
      const id = ++nextFence;
      const timer = setTimeout(() => fences.get(id)?.(false), 1_000);
      fences.set(id, result => {
        clearTimeout(timer);
        fences.delete(id);
        resolve(result);
      });
      parentPort.postMessage({ type: "disk-check-fence", id, path: name });
    });
  }

  parentPort.on("message", request => {
    try {
      if (request.type === "close") {
        closing = true;
        clearTimeout(moveTimer);
        clearInterval(diskTimer);
        for (const done of fences.values()) done(false);
        try { journal.close(); } finally { parentPort.close(); }
        return;
      }
      if (request.type === "sync-quiet") {
        serialize(async () => {
          await settleDeletions(journal.pendingDeletions().filter(deletion => deletion.capturedMs <= request.cutoffMs));
          scheduleMoves();
        });
        return;
      }
      if (request.type === "disk-check-fence") {
        fences.get(request.id)?.(request.result);
        return;
      }
      if (request.type === "disk-check") {
        void diskCheck(request.asOfMs);
        return;
      }
      if (request.type === "prune") {
        pruneAfterDisk = true;
        void diskCheck();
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
          history: journal.closedDisappearances(), list: true });
        return;
      }
      if (request.type === "open-disappearances") {
        parentPort.postMessage({ type: "open-disappearances", findings: journal.openDisappearances(),
          history: journal.closedDisappearances(), list: true, refresh: request.refresh });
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
      serialize(async () => {
        const { input } = request;
        if (typeof input.bytes === "string") input.bytes = Buffer.from(input.bytes, "utf8");
        // If a matched destination is about to change, preserve its lineage
        // first so the next comparison can still see the deletion's bytes.
        const head = journal.reconciliationHead(input.path);
        const deletion = head && input.event !== "create" && journal.deletionForHash(head.sha256);
        if (deletion) {
          const candidate = journal.pendingRelocation(deletion);
          if (candidate?.destination === input.path) await settleMove(deletion, candidate);
        }
        if (closing) return;
        const candidate = journal.liveRelocation(input);
        const bytes = candidate && await verifyMove(journal, workerData.vault, inventory, input.path, candidate);
        if (closing) return;
        const entry = journal.append(bytes ? { ...input, path: candidate.destination, fromPath: input.path,
          event: "rename", matchedRelocation: true, bytes } : { ...input, waitForRelocation: true });
        const late = journal.lateRelocation(entry);
        if (late) {
          try { await settleMove(late.deletion, late); }
          catch (failure) { if (!closing) error({ path: late.deletion.path, message: failure.message }); }
        }
        if (closing) return;
        parentPort.postMessage({ type: "receipt", id: request.id, entry, durableAt: Date.now() });
        if (entry && !entry.localWrite) enqueueScan();
        if (input.event === "delete" || deletion) scheduleMoves();
      }, request.id);
    } catch (error) {
      parentPort.postMessage({ type: "error", id: request.id, message: error.message });
    }
  });
  async function startup() {
    // Capture disk differences durably first. The expensive comparison can
    // then run after ready, fenced by the trigger sequence.
    if (workerData.reconcile) {
      let reconciled = true;
      await reconcileVault(journal, workerData, diskState, failure => {
        reconciled = false;
        error(failure);
      }, () => parentPort.postMessage({ type: "startup-progress" }));
      pruneRequested = reconciled;
      if (!reconciled) pruneAfterDisk = true;
    }
    initialized = true;
    reportRetention(journal.retentionStatus());
    parentPort.postMessage({ type: "ready", directory: journal.directory });
    parentPort.postMessage({ type: "open-disappearances", findings: journal.openDisappearances() });
    scheduleMoves();
    if (workerData.maintenance) diskTimer = setInterval(() => void diskCheck(), DISK_CHECK_MS);
    enqueueScan();
  }
  startup().catch(failure => {
    parentPort.postMessage({ type: "startup-error", message: failure.message });
    try { journal.close(); } finally { parentPort.close(); }
  });
}

async function verifyMove(journal, vault, inventory, source, candidate) {
  const { readReconciliationSnapshot } = require("./capture.cjs");
  const { sha256 } = require("./paths.cjs");
  try {
    // Recent writes are already indexed by digest. Only pre-existing,
    // unjournaled files in this size bucket need an exact-byte check.
    let checked = 0;
    for (const name of inventory.get(candidate.size) ?? []) {
      if (name === source || name === candidate.destination || journal.reconciliationHead(name)) continue;
      if (++checked > 32 || checked * candidate.size > 64 * 1024 * 1024) return null;
      const copy = await readReconciliationSnapshot(vault, name);
      if (copy && sha256(copy) === candidate.sha256) return null;
    }
    const bytes = await readReconciliationSnapshot(vault, candidate.destination);
    if (!bytes || sha256(bytes) !== candidate.sha256 ||
        await readReconciliationSnapshot(vault, source, "metadata") !== null) return null;
    return bytes;
  } catch {
    // When the move cannot be verified, keep the deletion available for detection.
    return null;
  }
}

async function reconcileChanged(journal, vault, previous, asOfMs, activeWrites, fence, drain, closing, onError) {
  const { readReconciliationSnapshot } = require("./capture.cjs");
  const { sha256 } = require("./paths.cjs");
  const paths = [...journal.watchedPaths()];
  let read = 0;
  let deferred = 0;
  let errors = 0;
  const check = async name => {
    if (activeWrites.has(name)) {
      deferred++;
      return;
    }
    try {
      const state = await readReconciliationSnapshot(vault, name, "metadata");
      if (closing() || (previous.has(name) && previous.get(name) === state)) return;
      if (state !== null) {
        const [, mtime, ctime] = state.split(":", 3);
        const now = asOfMs ?? Date.now();
        if ([mtime, ctime].some(ns => Math.abs(now - Number(ns) / 1e6) < RECENT_WRITE_MS)) {
          deferred++;
          return;
        }
      }
      const before = journal.reconciliationHead(name)?.sha256;
      read += Number(state !== null);
      const snapshot = state === null ? null : await readReconciliationSnapshot(vault, name, "snapshot");
      const changed = before !== (snapshot ? sha256(snapshot.bytes) : undefined);
      if (changed && !await fence(name)) {
        deferred++;
        return;
      }
      const verified = await readReconciliationSnapshot(vault, name, "metadata");
      await drain();
      if (closing() || state !== verified || state !== (snapshot?.version ?? null) ||
          before !== journal.reconciliationHead(name)?.sha256) {
        deferred++;
        return;
      }
      if (changed) journal.reconcile(name, snapshot?.bytes ?? null);
      previous.set(name, state);
    } catch (failure) {
      errors++;
      if (!closing()) onError({ path: name, message: failure.message });
    }
  };
  for (let index = 0; index < paths.length && !closing(); index += 8) {
    await Promise.all(paths.slice(index, index + 8).map(check));
    await new Promise(resolve => setImmediate(resolve));
  }
  const watched = new Set(paths);
  for (const name of previous.keys()) if (!watched.has(name)) previous.delete(name);
  return { paths: paths.length, read, deferred, errors };
}


async function reconcileVault(journal, { vault, configDir }, diskState, onError, progress) {
  const { readReconciliationSnapshot } = require("./capture.cjs");
  const missing = new Map();
  const previousDeletions = new Map();
  for (const name of journal.watchedPaths()) {
    try {
      const snapshot = await readReconciliationSnapshot(vault, name, "snapshot");
      const bytes = snapshot?.bytes ?? null;
      const expected = bytes === null && journal.reconciliationHead(name);
      if (expected) missing.set(name, expected);
      else {
        journal.reconcile(name, bytes);
        diskState.set(name, snapshot?.version ?? null);
      }
    } catch (failure) {
      onError({ path: name, message: failure.message });
    }
    progress();
  }
  for (const deletion of journal.pendingDeletions()) {
    if (journal.canSettleDeletion(deletion)) previousDeletions.set(deletion.path, deletion);
  }
  if (!missing.size && !previousDeletions.size) return;

  try {
    const matches = await relocationCandidates(journal, vault, configDir,
      new Map([...missing, ...previousDeletions]), progress);
    for (const [source, destination] of matches) {
      try {
        const bytes = await readReconciliationSnapshot(vault, destination);
        if (await readReconciliationSnapshot(vault, source, "metadata") === null) {
          const deletion = previousDeletions.get(source);
          if (deletion) journal.reconcilePendingRelocation(deletion, destination, bytes);
          else if (journal.reconcileRelocation(source, destination, bytes)) missing.delete(source);
        }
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

async function relocationCandidates(journal, vault, configDir, missing, progress) {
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
      const name = directory ? directory + "/" + entry.name : entry.name;
      if (entry.name.startsWith(".") || name === configDir) continue;
      if (entry.isDirectory()) {
        pending.push(name);
        continue;
      }
      if (!entry.isFile() || !isNote(name) || journal.reconciliationHead(name)) continue;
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
