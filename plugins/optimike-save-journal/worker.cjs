const path = require("node:path");
const { isMainThread, parentPort, Worker, workerData } = require("node:worker_threads");
const DISK_CHECK_MS = 5 * 60_000;
const SYNC_STATE_POLL_MS = 500;
const RECENT_WRITE_MS = 2_000;
const STARTUP_READS = 16;
const STARTUP_READ_BYTES = 64 * 1024 * 1024;
const WIRE_BYTES = 256 * 1024;

if (isMainThread) {
  // Called in Electron's main process. Workers are threads in that process,
  // so there is no executable argument, PATH lookup or run-as-node mode.
  function startJournalWorker(owner, config, onMessage, onExit) {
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
  }
  module.exports = connectJournalWorker;

  function connectJournalWorker(owner, channel, electron = require("electron"), launch = startJournalWorker) {
    const { port1, port2 } = new electron.MessageChannelMain();
    let worker;
    port1.on("message", ({ data }) => {
      if (worker) {
        worker.post(data);
        return;
      }
      if (data.type !== "transport-start") return;
      try {
        worker = launch(owner, { ...data.config, rendererWire: true }, message => port1.postMessage(message),
          error => port1.postMessage({ type: "transport-exit", error }));
      } catch (error) {
        port1.postMessage({ type: "transport-exit", error: error.message });
      }
    });
    port1.on("close", () => worker?.terminate());
    port1.start();
    try {
      owner.postMessage(channel, null, [port2]);
    } catch (error) {
      port1.close();
      port2.close();
      throw error;
    }
  }
  module.exports.start = startJournalWorker;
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

  const error = ({ path, message, persisted, code }) => {
    if (!persisted) parentPort.postMessage({ type: "disappearance-error", path, message, ...(code ? { code } : {}) });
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
  const diskIncidents = new Set(journal.unreadablePaths());
  let unverifiedPaths = new Set(diskIncidents);
  let nextFence = 0;
  const fences = new Map();
  const diskState = new Map();
  // Build once, only when a move needs an ambiguity check. SQLite supplies
  // the journaled paths separately, including creates after startup.
  let inventory;
  const verifyCandidate = (source, candidate) => {
    inventory ??= buildInventory(workerData.vault);
    return verifyMove(journal, workerData.vault, inventory, source, candidate);
  };
  let incoming;
  const restores = new Map();
  const postFindings = message => {
    if (!workerData.rendererWire) {
      parentPort.postMessage(message);
      return;
    }
    const { findings, history, publications, causes, ...header } = message;
    for (const [field, rows] of [["findings", findings], ["history", history ?? []], ["publications", publications ?? []],
      ["causes", causes ?? []]]) {
      for (let i = 0; i < rows.length; i += 32) {
        parentPort.postMessage({ type: "finding-chunk", field, rows: rows.slice(i, i + 32) });
      }
    }
    // An empty list of causes still says that none is active.
    if (causes) header.causeCount = causes.length;
    parentPort.postMessage(header);
  };
  // The suspension causes ('error' causes of refusal_causes), active and lifted: a third kind of fact,
  // neither a loss nor a publication to verify. Each change is published once.
  let lastCauses;
  function refusalCauses() {
    const causes = journal.refusalCauses({ history: true });
    lastCauses = JSON.stringify(causes);
    return causes;
  }
  function reportCauses() {
    if (closing) return;
    let causes;
    try {
      causes = journal.refusalCauses({ history: true });
    } catch (failure) {
      error({ path: "agent write suspension", message: failure.message });
      return;
    }
    const key = JSON.stringify(causes);
    if (key === lastCauses) return;
    lastCauses = key;
    postFindings({ type: "disappearances", findings: [], causes });
  }
  // Publications to verify are an uncertainty, not a loss: they travel apart from the loss alerts
  // (publications), and once handled they join the closed alerts with their resolution.
  const review = refresh => ({ type: "open-disappearances", findings: journal.openDisappearances(),
    history: [...journal.closedDisappearances(), ...journal.publicationsToVerify({ closed: true })],
    publications: journal.publicationsToVerify(), deletions: journal.unconfirmedDeletions(), causes: refusalCauses(),
    list: true, refresh });

  // Controlled recovery of the refused captures (store: recoverRefusals). It reads the vault, never
  // writes it, and never prepares a publication. It runs by itself after each check pass and at
  // startup, for the capture causes the recovery has not tried yet; a person can run it again from
  // the review. The extension cannot ask a server for a refused plan's bytes: the automatic pass
  // leaves a preparation as it is (planBytes stops the store's pass there, see below). Only a person
  // can declare those bytes unavailable (plansUnavailable), which makes the plan unattested.
  const planBytesNotAsked = new Error("The extension does not ask a server for a plan's bytes");
  const causeState = causes => JSON.stringify(causes.map(({ id, kind, path, sha256, attestation, liftedAt }) =>
    [id, kind, path, sha256, attestation, liftedAt]));
  function recoverRefusals({ force = false, plansUnavailable = false, reply = false } = {}) {
    serialize(async () => {
      try {
        await recoverOnce({ force, plansUnavailable });
      } catch (failure) {
        if (!closing) error({ path: "controlled recovery", message: failure.message, code: failure.code });
      }
      reportCauses();
      if (reply && !closing) postFindings(review(true));
    });
  }
  async function recoverOnce({ force, plansUnavailable }) {
    {
      const before = journal.refusalCauses();
      const beforeState = causeState(journal.refusalCauses({ history: true }));
      const captures = before.filter(cause => cause.kind === "capture" && (force || !cause.attestation));
      if (captures.length || plansUnavailable) {
        // A path the renderer is still writing waits for the next pass, as the disk check does.
        for (const { path: name } of captures) {
          if (name && !await fenceDiskCheck(name)) {
            if (force) throw new Error("A write to " + name + " is in progress. Run the recovery again.");
            return;
          }
        }
        if (closing) return;
        if (plansUnavailable) journal.recoverRefusals({ planBytes: () => null });
        else {
          try {
            journal.recoverRefusals({ planBytes: () => { throw planBytesNotAsked; } });
          } catch (failure) {
            if (failure !== planBytesNotAsked) throw failure;
            // The store's pass treats the causes in order and stopped at a preparation. A capture after it
            // still ends on its proof, the exact refused version recorded now; otherwise it keeps waiting.
            await proveLaterCaptures();
          }
        }
        // A version recorded by the recovery is checked like any capture. A pass that changed nothing
        // (a cause still waiting, or refused again by the storage) starts no other pass.
        if (causeState(journal.refusalCauses({ history: true })) !== beforeState) enqueueScan();
      }
    }
  }
  async function proveLaterCaptures() {
    const { readReconciliationSnapshot } = require("./capture.cjs");
    const { sha256 } = require("./paths.cjs");
    for (const cause of journal.refusalCauses()) {
      if (closing || cause.kind !== "capture" || cause.attestation || !cause.path || !cause.sha256) continue;
      const bytes = await readReconciliationSnapshot(workerData.vault, cause.path);
      if (!bytes || sha256(bytes) !== cause.sha256 || closing) continue;
      journal.append({ path: cause.path, event: journal.reconciliationHead(cause.path) ? "modify" : "create",
        origin: "external", observedMs: Date.now(), bytes });
    }
  }
  // A notice not shown yet is announced once; the plugin marks it shown (markNotified).
  function announcePublications() {
    try {
      const publications = journal.publicationsToVerify().filter(notice => !notice.notifiedAt);
      if (publications.length) postFindings({ type: "disappearances", findings: [], publications });
    } catch (failure) {
      error({ path: "publications to verify", message: failure.message });
    }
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
          reportCapacity();
          scheduleWaitingScan();
          if (step.value.length) postFindings({ type: "disappearances", findings: step.value });
          announcePublications();
          reportCauses();
          recoverRefusals();
          if (scanAgain) enqueueScan();
          else if (initialized && pruneRequested && !checkingDisk) {
            pruneRequested = false;
            serialize(() => {
              if (checkingDisk || scan || scanAgain) {
                pruneRequested = true;
                return;
              }
              reportRetention(journal.prune(unverifiedPaths).purged);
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

  // A check waiting for a plan runs again when the plan's wait ends, even if nothing is captured.
  let waitTimer;
  function scheduleWaitingScan() {
    clearTimeout(waitTimer);
    waitTimer = undefined;
    if (closing) return;
    const ends = journal.waitingChecks().map(check => Date.parse(check.waitUntil));
    if (!ends.length) return;
    waitTimer = setTimeout(enqueueScan, Math.max(1_000, Math.min(...ends) - Date.now() + 1_000));
    waitTimer.unref?.();
  }

  // The plugin refuses agent writes while captures are not guaranteed. Publish every change of the
  // journal's capacity; a journal that cannot even report it counts as unreadable.
  let lastCapacity;
  function reportCapacity() {
    if (closing) return;
    let status;
    try {
      const { saturated, refusals, unrecorded, refused, overLimit, storageFull } = journal.capacityStatus();
      // Generation contract (prototype R3): a generation that is retired, or installed and not active yet,
      // admits no agent write; the person is told which, and why.
      const own = journal.generationStatus?.();
      const generation = own && !own.writable ? { generation: own.generation, retiredBy: own.retiredBy ?? null, maintenance: own.maintenance === true,
        waiting: own.waitingFor?.length ?? 0, causes: own.causes?.length ?? 0, notice: own.notice } : null;
      status = { saturated, refusals, unrecorded, refused, overLimit, storageFull, unreadable: false, generation };
    } catch (failure) {
      status = { saturated: true, refusals: 0, unrecorded: 0, refused: false, overLimit: false, storageFull: false,
        unreadable: true, reason: failure.message };
    }
    const key = JSON.stringify(status);
    if (key === lastCapacity) return;
    lastCapacity = key;
    parentPort.postMessage({ type: "capacity", status });
  }

  function reportRetention(purged) {
    const reason = journal.retentionStatus() === "clock-backward" && journal.takeClockWarning()
      ? "clock-backward" : null;
    if (reason || purged !== undefined) parentPort.postMessage({ type: "retention-status", reason, purged });
  }

  function reportDiskError({ path, message }) {
    if (diskIncidents.has(path)) return;
    diskIncidents.add(path);
    try {
      if (!journal.rememberUnreadable(path)) return;
    } catch { /* The warning still matters if its marker could not be written. */ }
    parentPort.postMessage({ type: "reconciliation-error", path, message });
  }

  function diskVerified(path) {
    if (!diskIncidents.has(path)) return;
    journal.forgetUnreadable(path);
    diskIncidents.delete(path);
    parentPort.postMessage({ type: "reconciliation-recovered", path });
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
      if (!closing) parentPort.postMessage({ type: "error", id, code: error.code, message: error.message,
        ...(error.refusedBy ? { refusedBy: error.refusedBy } : {}) });
    }).finally(reportCapacity);
  }

  async function settleMove(deletion, candidate) {
    if (!candidate) return;
    const bytes = await verifyCandidate(deletion.path, candidate);
    if (!bytes || closing) return;
    const { lateArrival } = candidate;
    const moved = journal.append({ origin: "external", event: "rename", path: candidate.destination, fromPath: deletion.path,
      bytes, observedMs: Date.now(), matchedRelocation: true, matchedDeletion: deletion, lateArrival });
    if (moved) parentPort.postMessage({ type: "relocation", entry: moved });
    if (lateArrival && moved) {
      postFindings({ type: "open-disappearances", findings: journal.openDisappearances(), matchedContent: candidate.destination });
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
        new Set(activeWrites || []), fenceDiskCheck, () => appends, () => closing, reportDiskError, diskVerified);
      if (closing) return;
      unverifiedPaths = counts.unverified;
      if (pruneAfterDisk) {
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

  function fenceDiskCheck(name, { startup = false } = {}) {
    if (!workerData.rendererFences || closing) return name ? !closing : [];
    return new Promise(resolve => {
      const id = ++nextFence;
      // During startup, a slow renderer must not turn a recoverable disk
      // version into a skipped path. Only an explicit answer can defer it.
      const timer = startup ? undefined : setTimeout(() => fences.get(id)?.(false), 1_000);
      fences.set(id, result => {
        clearTimeout(timer);
        fences.delete(id);
        resolve(result);
      });
      parentPort.postMessage({ type: "disk-check-fence", id, path: name });
    });
  }

  function sendRestoreChunk(id) {
    const restore = restores.get(id);
    if (!restore) return;
    const end = Math.min(restore.offset + WIRE_BYTES, restore.bytes.length);
    const bytes = new Uint8Array(restore.bytes.subarray(restore.offset, end));
    const final = end === restore.bytes.length;
    if (final) restores.delete(id);
    else restore.offset = end;
    parentPort.postMessage({ type: "restored-disappearance", id, bytes, final }, [bytes.buffer]);
  }

  parentPort.on("message", request => {
    try {
      if (request.type === "append-start") {
        const { fields } = request;
        const valid = new Set(["bytes", "preimage", "editorBase"]);
        if (incoming || fields.length > 3 || new Set(fields.map(field => field.target)).size !== fields.length ||
            fields.some(({ target, length, text }) => !valid.has(target) || !Number.isSafeInteger(length) ||
              length < 0 || (target === "editorBase" && !text)) ||
            fields.reduce((total, { target, length }) => total + (target === "editorBase" ? 0 : length), 0) > STARTUP_READ_BYTES) {
          throw new Error("Invalid capture payload");
        }
        incoming = { request: request.append, fields: fields.map(field => ({ ...field, offset: 0,
          value: field.target === "editorBase" ? require("node:crypto").createHash("sha256")
            : field.text ? [] : Buffer.allocUnsafe(field.length) })) };
        return;
      }
      if (request.type === "append-chunk") {
        const field = incoming?.fields[request.field];
        const isText = typeof request.data === "string";
        if (!field || field.text !== isText || request.data.length > WIRE_BYTES ||
            !request.data.length || field.offset + request.data.length > field.length) throw new Error("Invalid capture chunk");
        if (field.target === "editorBase") field.value.update(request.data);
        else if (field.text) field.value.push(request.data);
        else field.value.set(request.data, field.offset);
        field.offset += request.data.length;
        parentPort.postMessage({ type: "append-chunk-received", id: incoming.request.id,
          field: request.field, offset: field.offset });
        return;
      }
      if (request.type === "append-end") {
        const { fields } = incoming;
        request = incoming.request;
        incoming = undefined;
        for (const field of fields) {
          if (field.offset !== field.length) throw new Error("Incomplete capture payload");
          if (field.target === "editorBase") request.input.editorBaseSha256 = field.value.digest("hex");
          else {
            const bytes = field.text ? field.value.join("") : field.value;
            if (field.target === "preimage") request.input.preimageEvidence.bytes = bytes;
            else request.input.bytes = bytes;
          }
        }
      }
      if (request.type === "restore-next") {
        sendRestoreChunk(request.id);
        return;
      }
      if (request.type === "close") {
        closing = true;
        clearTimeout(moveTimer);
        clearTimeout(waitTimer);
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
      if (request.type === "resolve-disappearance" || request.type === "resolve-disappearances") {
        const grouped = request.type === "resolve-disappearances";
        const findings = grouped ? request.findings : [{ seq: request.seq, triggerSeq: request.triggerSeq }];
        journal.resolveDisappearances(findings, request.reason);
        postFindings(review(grouped));
        return;
      }
      if (request.type === "confirm-deletion") {
        journal.confirmDeletion(request.seq);
        postFindings(review(true));
        return;
      }
      if (request.type === "open-disappearances") {
        postFindings(review(request.refresh));
        return;
      }
      // A person runs the controlled recovery again from the review; for a preparation, only after
      // confirming that the extension declares its bytes unavailable.
      if (request.type === "recover-refusals") {
        recoverRefusals({ force: true, plansUnavailable: request.plansUnavailable === true, reply: true });
        return;
      }
      // A person's decision on a cause the recovery found unattested (the store refuses any other).
      // It never handles the refusal alert, as handling the alert never lifts the cause.
      if (request.type === "resolve-refusal-cause") {
        try {
          journal.resolveRefusalCause(request.id, request.resolution, request.expected ?? null);
        } catch (failure) {
          error({ path: "agent write suspension", message: failure.message, code: failure.code });
        }
        postFindings(review(true));
        return;
      }
      if (request.type === "restore-disappearance") {
        try {
          if (restores.size) throw new Error("A recovery download is already in progress.");
          const bytes = journal.restoreDisappearance(request.seq, request.triggerSeq);
          if (!bytes) throw new Error("The version may have expired.");
          restores.set(request.id, { bytes, offset: 0 });
          sendRestoreChunk(request.id);
        } catch (error) {
          parentPort.postMessage({ type: "restored-disappearance", id: request.id, error: error.message });
          // A version that failed its SHA-256 check now has a lasting alert: the next check announces it.
          if (/SHA-256/.test(error.message)) enqueueScan();
        }
        return;
      }
      if (request.type !== "append") return;
      serialize(async () => {
        const { input } = request;
        if (typeof input.bytes === "string") input.bytes = Buffer.from(input.bytes, "utf8");
        if (input.editorBaseText !== undefined) {
          input.editorBaseSha256 = require("./paths.cjs").sha256(input.editorBaseText);
          delete input.editorBaseText;
        }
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
        const bytes = candidate && await verifyCandidate(input.path, candidate);
        if (closing) return;
        const preimage = input.preimageEvidence;
        const checked = preimage?.version && diskState.get(input.path);
        if (checked && checked.version === preimage.version) preimage.verifiedSha256 = checked.sha256;
        const entry = journal.append(bytes ? { ...input, path: candidate.destination, fromPath: input.path,
          event: "rename", matchedRelocation: true, bytes } : { ...input, waitForRelocation: true });
        const late = journal.lateRelocation(entry);
        if (late) {
          try { await settleMove(late.deletion, late); }
          catch (failure) { if (!closing) error({ path: late.deletion.path, message: failure.message }); }
        }
        if (closing) return;
        parentPort.postMessage({ type: "receipt", id: request.id, entry, durableAt: Date.now() });
        reportRetention();
        if (entry && (!entry.localWrite || input.event === "modify" || input.event === "delete" || input.preimageUnknown || input.preimageCaptureId)) enqueueScan();
        if (input.event === "delete" || deletion) scheduleMoves();
      }, request.id);
    } catch (error) {
      if (request.type.startsWith("append-")) {
        const id = incoming?.request.id ?? request.append?.id;
        incoming = undefined;
        parentPort.postMessage({ type: "error", id, code: error.code, message: error.message });
      } else {
        parentPort.postMessage({ type: "error", id: request.id, code: error.code, message: error.message });
      }
    } finally {
      // Handling a refusal, confirming a deletion or pruning can change the capacity; captures report it when they settle.
      if (initialized && !String(request?.type).startsWith("append")) reportCapacity();
    }
  });
  async function startup() {
    // Capture disk differences durably first. The expensive comparison can
    // then run after ready, fenced by the trigger sequence.
    if (workerData.reconcile) {
      let lastProgress = -Infinity;
      const progress = () => {
        const now = performance.now();
        if (now - lastProgress < 500) return;
        lastProgress = now;
        parentPort.postMessage({ type: "startup-progress" });
      };
      await reconcileVault(journal, workerData, diskState, failure => {
        unverifiedPaths.add(failure.path);
        reportDiskError(failure);
      }, path => {
        diskVerified(path);
        unverifiedPaths.delete(path);
      }, progress, name => fenceDiskCheck(name, { startup: true }), name => unverifiedPaths.add(name));
      pruneRequested = true;
    }
    initialized = true;
    reportRetention();
    reportCapacity();
    parentPort.postMessage({ type: "ready", directory: journal.directory });
    postFindings({ type: "open-disappearances", findings: journal.openDisappearances(), publications: journal.publicationsToVerify(),
      causes: refusalCauses(), startup: true });
    scheduleMoves();
    if (workerData.maintenance) diskTimer = setInterval(() => void diskCheck(), DISK_CHECK_MS);
    enqueueScan();
  }
  startup().catch(failure => {
    parentPort.postMessage({ type: "startup-error", message: failure.message });
    try { journal.close(); } finally { parentPort.close(); }
  });
}

async function buildInventory(vault) {
  const fs = require("node:fs/promises");
  const sizes = new Map();
  const directories = [""];
  while (directories.length) {
    const directory = directories.pop();
    const entries = await fs.readdir(path.join(vault, directory), { withFileTypes: true });
    const files = [];
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const name = directory ? directory + "/" + entry.name : entry.name;
      if (entry.isDirectory()) directories.push(name);
      else if (entry.isFile() && /.md$/i.test(entry.name)) files.push(name);
    }
    for (let offset = 0; offset < files.length; offset += 32) {
      await Promise.all(files.slice(offset, offset + 32).map(async name => {
        try {
          const { size } = await fs.stat(path.join(vault, name));
          if (!sizes.has(size)) sizes.set(size, []);
          sizes.get(size).push(name);
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
      }));
    }
  }
  return sizes;
}

async function verifyMove(journal, vault, inventory, source, candidate) {
  const { readReconciliationSnapshot } = require("./capture.cjs");
  const { sha256 } = require("./paths.cjs");
  try {
    // The destination's verified bytes give the size to search: never a stored length alone.
    const bytes = await readReconciliationSnapshot(vault, candidate.destination);
    if (!bytes || sha256(bytes) !== candidate.sha256) return null;
    // Recent writes are already indexed by digest. Only pre-existing,
    // unjournaled files in this size bucket need an exact-byte check.
    let checked = 0;
    for (const name of (await inventory).get(bytes.byteLength) ?? []) {
      if (name === source || name === candidate.destination || journal.reconciliationHead(name)) continue;
      if (++checked > 32 || checked * bytes.byteLength > 64 * 1024 * 1024) return null;
      const copy = await readReconciliationSnapshot(vault, name);
      if (copy && sha256(copy) === candidate.sha256) return null;
    }
    if (await readReconciliationSnapshot(vault, source, "metadata") !== null) return null;
    return bytes;
  } catch {
    // When the move cannot be verified, keep the deletion available for detection.
    return null;
  }
}

async function reconcileChanged(journal, vault, previous, asOfMs, activeWrites, fence, drain, closing, onError, onVerified) {
  const { readReconciliationSnapshot } = require("./capture.cjs");
  const { sha256 } = require("./paths.cjs");
  const paths = [...journal.watchedPaths()];
  let read = 0;
  const unverified = new Set();
  const check = async name => {
    if (activeWrites.has(name)) {
      unverified.add(name);
      return;
    }
    try {
      const state = await readReconciliationSnapshot(vault, name, "metadata");
      if (closing()) return;
      if (previous.has(name) && previous.get(name).version === state) {
        onVerified(name);
        return;
      }
      if (state !== null) {
        const [, mtime, ctime] = state.split(":", 3);
        const now = asOfMs ?? Date.now();
        if ([mtime, ctime].some(ns => Math.abs(now - Number(ns) / 1e6) < RECENT_WRITE_MS)) {
          unverified.add(name);
          return;
        }
      }
      const before = journal.reconciliationHead(name)?.sha256;
      read += Number(state !== null);
      const snapshot = state === null ? null : await readReconciliationSnapshot(vault, name, "snapshot");
      const digest = snapshot ? sha256(snapshot.bytes) : null;
      const changed = (before ?? null) !== digest;
      if (changed && !await fence(name)) {
        unverified.add(name);
        return;
      }
      const verified = await readReconciliationSnapshot(vault, name, "metadata");
      await drain();
      if (closing() || state !== verified || state !== (snapshot?.version ?? null) ||
          before !== journal.reconciliationHead(name)?.sha256) {
        unverified.add(name);
        return;
      }
      if (changed) journal.reconcile(name, snapshot?.bytes ?? null);
      previous.set(name, { version: state, sha256: digest });
      onVerified(name);
    } catch (failure) {
      unverified.add(name);
      if (!closing()) onError({ path: name, message: failure.message });
    }
  };
  for (let index = 0; index < paths.length && !closing(); index += 8) {
    await Promise.all(paths.slice(index, index + 8).map(check));
    await new Promise(resolve => setImmediate(resolve));
  }
  const watched = new Set(paths);
  for (const name of previous.keys()) if (!watched.has(name)) previous.delete(name);
  return { paths: paths.length, read, unverified };
}


async function reconcileVault(journal, { vault, configDir }, diskState, onError, onVerified, progress, fence, defer) {
  const { readReconciliationSnapshot } = require("./capture.cjs");
  const { sha256 } = require("./paths.cjs");
  async function canReconcile(name) {
    if (await fence(name)) return true;
    defer(name);
    return false;
  }
  const missing = new Map();
  const previousDeletions = new Map();
  const paths = [...journal.watchedPaths()];
  const { realpath } = require("node:fs/promises");
  const root = paths.length ? realpath(vault) : undefined;
  const deferredRead = new Error("Read this note separately on startup");
  // Read every file, with bounded I/O and memory. Apply changes in the
  // original order so receipt and relocation ordering remain deterministic.
  for (let index = 0; index < paths.length; index += STARTUP_READS) {
    const batch = paths.slice(index, index + STARTUP_READS);
    let reserved = 0;
    const reserve = size => {
      if (reserved + size > STARTUP_READ_BYTES) throw deferredRead;
      reserved += size;
    };
    const reads = await Promise.allSettled(batch.map(name =>
      readReconciliationSnapshot(vault, name, "snapshot", { root, reserve }).finally(progress)));
    for (const [offset, name] of batch.entries()) {
      try {
        let read = reads[offset];
        if (read?.status === "rejected") {
          if (read.reason !== deferredRead) throw read.reason;
          // Finish this batch serially. Release the other buffers so the
          // deferred file can use the full budget without reordering receipts.
          reads.length = offset;
          read = undefined;
        }
        if (read) reads[offset] = undefined;
        const snapshot = read ? read.value
          : await readReconciliationSnapshot(vault, name, "snapshot", { root });
        const bytes = snapshot?.bytes ?? null;
        const expected = journal.reconciliationHead(name, bytes === null);
        const digest = bytes && sha256(bytes);
        const changed = (expected?.sha256 ?? null) !== digest;
        // The disk can now hold an editor write queued for durable capture.
        // Leave that path to its preimage and capture, in the renderer's order.
        if (changed && !await canReconcile(name)) continue;
        if (bytes === null && expected) missing.set(name, expected);
        else {
          if (changed) journal.reconcile(name, bytes);
          diskState.set(name, { version: snapshot?.version ?? null, sha256: digest });
          onVerified(name);
        }
      } catch (failure) {
        onError({ path: name, message: failure.message });
      }
      progress();
    }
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
        if (await readReconciliationSnapshot(vault, source, "metadata") === null &&
            await canReconcile(source) && await canReconcile(destination)) {
          const deletion = previousDeletions.get(source);
          if (deletion) journal.reconcilePendingRelocation(deletion, destination, bytes);
          else if (journal.reconcileRelocation(source, destination, bytes)) missing.delete(source);
          if (deletion || !missing.has(source)) onVerified(source);
        }
      } catch (failure) {
        onError({ path: source, message: failure.message });
      }
      progress();
    }
  } catch (failure) {
    for (const path of new Set([...missing.keys(), ...previousDeletions.keys()])) onError({ path, message: failure.message });
    return;
  }

  for (const name of missing.keys()) {
    try {
      const bytes = await readReconciliationSnapshot(vault, name);
      if (await canReconcile(name)) {
        journal.reconcile(name, bytes);
        onVerified(name);
      }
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
