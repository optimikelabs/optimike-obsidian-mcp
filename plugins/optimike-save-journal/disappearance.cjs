const { crc32 } = require("node:zlib");
const { sha256 } = require("./paths.cjs");
const { contentBytes, contentLabel, managedFields } = require("./content.cjs");

const EXCERPT_LINES = 4;
const EXCERPT_BYTES = 160;
const MAX_COMPARISON_BYTES = 16 * 1024 * 1024;
const EMPTY = Buffer.alloc(0);

function lineCounts(bytes) {
  // A reversible byte key retains the entire line, so hash collisions in the
  // map cannot merge different lines. This also preserves CR, LF and CRLF.
  const text = bytes.toString("latin1");
  const counts = new Map();
  let start = 0;
  const endings = /\r\n?|\n/g;
  while (endings.exec(text)) {
    const line = text.slice(start, endings.lastIndex);
    counts.set(line, (counts.get(line) ?? 0) + 1);
    start = endings.lastIndex;
  }
  if (start < text.length) {
    const line = text.slice(start);
    counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  return counts;
}

function shared(a, b, suffix) {
  let lo = 0;
  let hi = Math.min(a.length, b.length);
  while (lo < hi) {
    const size = Math.ceil((lo + hi) / 2);
    const offsetA = suffix ? a.length - size : 0;
    const offsetB = suffix ? b.length - size : 0;
    if (a.subarray(offsetA, offsetA + size).equals(b.subarray(offsetB, offsetB + size))) lo = size;
    else hi = size - 1;
  }
  return lo;
}

function changedLines(before, after) {
  // Discard only shared whole lines. Most saves of a large note touch a small region.
  const prefix = shared(before, after, false);
  const start = prefix ? before.lastIndexOf(10, prefix - 1) + 1 : 0;
  const a = before.subarray(start);
  const b = after.subarray(start);
  const suffix = shared(a, b, true);
  let tail = 0;
  if (suffix === a.length && suffix === b.length) tail = suffix;
  else if (suffix) {
    const newline = a.indexOf(10, a.length - suffix);
    if (newline !== -1) tail = a.length - newline - 1;
  }
  const old = lineCounts(a.subarray(0, a.length - tail));
  const next = lineCounts(b.subarray(0, b.length - tail));
  const delta = [];
  for (const [line, count] of next) if (count > (old.get(line) ?? 0)) delta.push([line, 1]);
  for (const [line, count] of old) if (count > (next.get(line) ?? 0)) delta.push([line, -1]);
  return delta;
}

function fingerprint(line) {
  return crc32(Buffer.from(line, "latin1"));
}

function countLine(bytes, line) {
  const pattern = Buffer.from(line, "latin1");
  let count = 0;
  for (let i = bytes.indexOf(pattern); i !== -1; i = bytes.indexOf(pattern, i + 1)) {
    const start = i === 0 || bytes[i - 1] === 10 || (bytes[i - 1] === 13 && bytes[i] !== 10);
    const end = i + pattern.length;
    const complete = end === bytes.length || pattern.at(-1) === 10 ||
      (pattern.at(-1) === 13 && bytes[end] !== 10);
    if (start && complete) count++;
  }
  return count;
}

function excerpt(bytes = EMPTY) {
  const length = Math.min(bytes.length, EXCERPT_BYTES);
  return bytes.toString("utf8", 0, length).trimEnd() + (length < bytes.length ? "…" : "");
}

function isAttributedMove(entry, includeEditor = false) {
  return (entry.localWrite || (includeEditor && entry.origin === "editor-save")) && entry.event === "rename" && entry.fromPath &&
    entry.sha256 && entry.sha256 === entry.previousSha256;
}

function* disappearanceSteps(entries, heads, readBlob, { watch = () => true, beforeHeads, externalHistory, contentOnly, managed = managedFields() } = {}) {
  const contexts = new Map();
  const structural = new Map();
  const destinations = new Map();
  const claimedExternalEffects = new Set();
  let priorSaveHash;
  let priorSaveBytes;
  let priorContentHash;
  let priorContent;
  function bytes(hash) {
    if (!hash) return EMPTY;
    if (hash === priorSaveHash) return priorSaveBytes;
    const blob = readBlob(hash);
    if (!blob) throw new Error("A comparison version is missing from the journal");
    if (blob.length > MAX_COMPARISON_BYTES) throw new Error("A version exceeds the 16 MiB comparison limit");
    return blob;
  }
  function projection(hash, source) {
    if (hash && hash === priorContentHash) return priorContent;
    return contentBytes(source ?? bytes(hash), managed);
  }
  function label(line) {
    return contentLabel(Buffer.from(line, "latin1").toString("utf8"));
  }
  function effectExcerpt(line) {
    return excerpt(Buffer.from(label(line)));
  }
  function context(name) {
    if (contexts.has(name)) return contexts.get(name);
    const old = projection(beforeHeads?.get(name));
    const current = projection(heads.get(name));
    const before = lineCounts(old);
    const after = lineCounts(current);
    const depleted = new Set();
    const revived = new Set();
    for (const [line, count] of before) {
      if ((after.get(line) ?? 0) < count) depleted.add(fingerprint(line));
    }
    for (const [line, count] of after) {
      if ((before.get(line) ?? 0) < count) revived.add(fingerprint(line));
    }
    const result = { before, after, depleted, revived, old, current };
    contexts.set(name, result);
    return result;
  }

  for (const observed of externalHistory ? entries : [...entries].reverse()) {
    yield;
    if (!observed) continue;
    const path = destinations.get(observed.path) ?? observed.path;
    if (isAttributedMove(observed, contentOnly)) {
      // Earlier saves follow the bytes through this move. Later uses of the
      // old path have already been visited in reverse chronological order.
      destinations.set(observed.fromPath, path);
      continue;
    }
    const entry = path === observed.path ? observed : { ...observed, path };
    const actor = entry.deviceId + "\0" + entry.actorId + "\0";
    if (entry.localWrite || entry.origin === "editor-save") {
      const newer = structural.has(actor + entry.path);
      if (entry.event === "rename") structural.set(actor + entry.fromPath, true);
      if (entry.event !== "modify") structural.set(actor + entry.path, true);
      if (newer || entry.localWrite || !watch(entry)) continue;
    } else if (!externalHistory || !watch(entry)) continue;

    const hash = heads.get(entry.path) ?? null;
    const prior = beforeHeads?.get(entry.path) ?? null;
    const from = entry.fromPath ? heads.get(entry.fromPath) ?? null : null;
    const priorFrom = entry.fromPath ? beforeHeads?.get(entry.fromPath) ?? null : null;
    if (beforeHeads && hash === prior && from === priorFrom) continue;
    const missing = [];
    const revived = [];
    let saved;
    if (entry.event === "delete") {
      if (contentOnly) continue;
      if (!hash || (beforeHeads && prior)) continue;
    } else if (entry.event === "rename") {
      if (hash === entry.sha256 && hash && !from) continue;
      if (beforeHeads && (priorFrom || !prior)) continue;
      if (beforeHeads && !from && hash) {
        const { before, after, depleted } = context(entry.path);
        if (!depleted.size) continue;
        saved = bytes(entry.sha256);
        // The rename may have survived a local properties update. Only bytes
        // still shared with that renamed version can disappear now.
        for (const [line, count] of lineCounts(projection(entry.sha256, saved))) {
          if ((after.get(line) ?? 0) >= Math.min(count, before.get(line) ?? 0)) continue;
          missing.push(effectExcerpt(line));
          if (missing.length === EXCERPT_LINES) break;
        }
        if (!missing.length) continue;
      }
    } else {
      if (!entry.sha256 || hash === entry.sha256 || (beforeHeads && !prior)) continue;
      const state = context(entry.path);
      if (beforeHeads && !state.depleted.size && (contentOnly || !state.revived.size) &&
          hash !== entry.previousSha256) continue;
      const previous = bytes(entry.previousSha256);
      saved = bytes(entry.sha256);
      priorSaveHash = entry.previousSha256;
      priorSaveBytes = previous;
      const savedContent = prior === entry.sha256 ? state.old : projection(entry.sha256, saved);
      const priorContentBytes = hash === entry.previousSha256 ? state.current : projection(entry.previousSha256, previous);
      priorContentHash = entry.previousSha256;
      priorContent = priorContentBytes;
      const delta = changedLines(priorContentBytes, savedContent);
      if (!delta.length) {
        // An order-only edit has evidence of reversal when the external write
        // puts back the exact preimage. Other edits may preserve that ordering.
        if (contentOnly || priorContentBytes.equals(savedContent) || !entry.previousSha256 || entry.previousSha256 === entry.sha256 ||
            hash !== entry.previousSha256 || (beforeHeads && prior !== entry.sha256)) continue;
      } else {
        const { before, after, depleted, revived: gained } = state;
        // Fingerprints shortlist potential losses. Exact keys and multiplicities
        // below decide them, including if two different lines hash alike.
        const relevant = delta.filter(([line, direction]) => {
          if (contentOnly && direction < 0) return false;
          if (!beforeHeads) return true;
          const shortlist = direction > 0 ? depleted : gained;
          return shortlist.size && shortlist.has(fingerprint(line)) &&
            ((after.get(line) ?? 0) - (before.get(line) ?? 0)) * direction < 0;
        });
        if (!relevant.length) continue;
        const full = prior === entry.sha256 ? before : delta.length > 12 ? lineCounts(savedContent) : null;
        const thresholds = full ?? new Map();
        const expected = line => {
          if (!full && !thresholds.has(line)) thresholds.set(line, countLine(savedContent, line));
          return thresholds.get(line) ?? 0;
        };
        for (const [line, direction] of relevant) {
          if (beforeHeads && prior !== entry.sha256 &&
              ((before.get(line) ?? 0) - expected(line)) * direction < 0) continue;
          if (((after.get(line) ?? 0) - expected(line)) * direction >= 0) continue;
          if (externalHistory) {
            const effect = direction + ":" + expected(line) + ":" + line;
            if (claimedExternalEffects.has(effect)) continue;
            claimedExternalEffects.add(effect);
          }
          const excerpts = direction > 0 ? missing : revived;
          if (excerpts.length < EXCERPT_LINES) {
            excerpts.push(effectExcerpt(line));
          }
        }
        if (!missing.length && !revived.length) continue;
      }
    }
    yield {
      deviceId: entry.deviceId, actorId: entry.actorId, vaultId: entry.vaultId,
      seq: entry.seq, path: entry.path, savedAt: entry.savedAt, event: entry.event,
      sha256: entry.sha256, fromPath: entry.fromPath ?? null, headSha256: hash, fromHeadSha256: from,
      details: { missing, revived, sourcePresent: Boolean(from), savedExcerpt: excerpt(saved ?? bytes(entry.sha256)) },
    };
  }
}

function verifiedBytes(bytes, hash) {
  if (!bytes) return null;
  if (sha256(bytes) !== hash) throw new Error("Journal blob failed its SHA-256 check");
  return Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

module.exports = { disappearanceSteps, isAttributedMove, verifiedBytes };
