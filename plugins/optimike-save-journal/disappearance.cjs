const { crc32 } = require("node:zlib");
const { sha256 } = require("./paths.cjs");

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

function* linePositions(bytes) {
  const text = bytes.toString("latin1");
  const positions = new Map();
  const lines = [];
  const endings = /\r\n?|\n/g;
  let start = 0;
  while (start < text.length) {
    if ((lines.length & 2047) === 0) yield;
    if (lines.length === 1_000_000) throw new Error("A version exceeds the line-order comparison limit");
    const end = endings.exec(text);
    const line = text.slice(start, end?.index ?? text.length);
    const previous = positions.get(line);
    if (Array.isArray(previous)) previous.push(lines.length);
    else positions.set(line, previous === undefined ? lines.length : [previous, lines.length]);
    lines.push(line);
    start = end ? endings.lastIndex : text.length;
  }
  return { positions, lines };
}

function* orderMayBeAffected(before, after, includeNewOccurrences = false) {
  // Unrelated additions and deletions disappear from this projection. An
  // extra occurrence of a shared text can make two orders fit the new head.
  const common = function* (version, other) {
    const result = [];
    for (let i = 0; i < version.lines.length; i++) {
      if ((i & 2047) === 0) yield;
      if (other.positions.has(version.lines[i])) result.push(version.lines[i]);
    }
    return result;
  };
  const old = yield* common(before, after);
  const next = yield* common(after, before);
  // Removing an occurrence cannot create an order, but it can remove the
  // last occurrence of a saved order that the previous head still held.
  if (includeNewOccurrences && next.length !== old.length) return true;
  const [shorter, longer] = old.length <= next.length ? [old, next] : [next, old];
  let matched = 0;
  for (let i = 0; i < longer.length && matched < shorter.length; i++) {
    if ((i & 2047) === 0) yield;
    if (longer[i] === shorter[matched]) matched++;
  }
  return matched !== shorter.length;
}

// An ATX heading that occurs once in the saved version and once in the
// compared version marks the same section in both.
const HEADING = /^ {0,3}#{1,6}(?:[ \t]|$)/;

function* repeatedPair(previous, saved, before, after, savedLines, priorLines, headLines) {
  const shared = [];
  const repeated = [];
  const versions = [previous, saved, before, after];
  let work = 0;
  for (const [line] of saved) {
    if ((++work & 2047) === 0) yield;
    const positions = versions.map(version => version.get(line));
    if (positions.includes(undefined)) continue;
    const row = { line, rank: shared.length, positions, repeated: positions.some(Array.isArray) };
    shared.push(row);
    if (row.repeated) repeated.push(row);
  }
  function* pair(left, right) {
    const sequence = [];
    const a = Array.isArray(left) ? left : [left];
    const b = Array.isArray(right) ? right : [right];
    let i = 0, j = 0;
    while (i < a.length || j < b.length) {
      if ((++work & 2047) === 0) yield;
      if (work > 2_000_000) throw new Error("A comparison exceeds the repeated-line order limit");
      if (i < a.length && (j === b.length || a[i] < b[j])) { sequence.push(0); i++; }
      else { sequence.push(1); j++; }
    }
    return sequence;
  }
  function* contains(sequence, pattern) {
    let matched = 0;
    for (let i = 0; i < sequence.length && matched < pattern.length; i++) {
      if ((++work & 2047) === 0) yield;
      if (work > 2_000_000) throw new Error("A comparison exceeds the repeated-line order limit");
      if (sequence[i] === pattern[matched]) matched++;
    }
    return matched === pattern.length;
  }
  const count = position => Array.isArray(position) ? position.length : 1;
  function rank(position, value) {
    // Number of occurrences before value, by binary search.
    if (!Array.isArray(position)) return position < value ? 1 : 0;
    let lo = 0, hi = position.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (position[mid] < value) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
  function sameOrder(many, once) {
    // With one occurrence of a line in both versions, its pair sequence is
    // the other line's occurrences before and after it. Either sequence
    // contains the other exactly when both counts allow it.
    if (!Number.isInteger(once.positions[0]) || !Number.isInteger(once.positions[1])) return false;
    const before0 = rank(many.positions[0], once.positions[0]);
    const before1 = rank(many.positions[1], once.positions[1]);
    const after0 = count(many.positions[0]) - before0;
    const after1 = count(many.positions[1]) - before1;
    return (before1 >= before0 && after1 >= after0) || (before0 >= before1 && after0 >= after1);
  }
  const first = position => Array.isArray(position) ? position[0] : position;
  const last = position => Array.isArray(position) ? position.at(-1) : position;
  const targets = [null, null, { positions: before, lines: priorLines }, { positions: after, lines: headLines }];
  const anchors = new Map();
  function* anchor(savedIndex, step, version) {
    // The nearest heading outside the saved span, if it is unique in both
    // versions. Without one the search covers the whole note.
    const key = savedIndex + ":" + step + ":" + version;
    if (anchors.has(key)) return anchors.get(key);
    const { positions } = targets[version];
    let found = step < 0 ? -1 : targets[version].lines.length;
    for (let i = savedIndex + step; i >= 0 && i < savedLines.length; i += step) {
      if ((++work & 2047) === 0) yield;
      if (work > 2_000_000) throw new Error("A comparison exceeds the repeated-line order limit");
      const line = savedLines[i];
      if (!HEADING.test(line)) continue;
      if (Number.isInteger(saved.get(line)) && Number.isInteger(positions.get(line))) {
        found = positions.get(line);
        break;
      }
    }
    anchors.set(key, found);
    return found;
  }
  function* intactSpan(a, b, version) {
    // The saved span must start at the first occurrence of either line in
    // the same section, and run through the last saved occurrence of either
    // line, including intervening lines. Stable headings bound the section,
    // so a copy in another section cannot stand in for the saved block.
    const target = targets[version].lines;
    const savedStart = Math.min(first(a.positions[1]), first(b.positions[1]));
    const savedEnd = Math.max(last(a.positions[1]), last(b.positions[1]));
    const low = yield* anchor(savedStart, -1, version);
    const high = yield* anchor(savedEnd, 1, version);
    if (high <= low) return false;
    const after = position => (Array.isArray(position) ? position : [position]).find(index => index > low) ?? Infinity;
    const start = Math.min(after(a.positions[version]), after(b.positions[version]));
    const length = savedEnd - savedStart + 1;
    if (start + length > high) return false;
    for (let i = 0; i < length; i++) {
      if ((++work & 2047) === 0) yield;
      if (work > 2_000_000) throw new Error("A comparison exceeds the repeated-line order limit");
      if (savedLines[savedStart + i] !== target[start + i]) return false;
    }
    return true;
  }

  let ambiguous;
  for (const a of repeated) for (const b of shared) {
    if ((++work & 2047) === 0) yield;
    if (work > 2_000_000) throw new Error("A comparison exceeds the repeated-line order limit");
    if (a === b || (b.repeated && a.rank > b.rank)) continue;
    // Skip pairs whose order the save kept without merging their positions.
    if (sameOrder(a, b) || sameOrder(b, a)) continue;
    // If one line occurs once in every version, each sequence is the count
    // of the other line before and after it, so no merge is needed.
    const once = [b, a].find(row => row.positions.every(Number.isInteger));
    const many = once === b ? a : b;
    const sequence = function* (version) {
      if (!once) return yield* pair(a.positions[version], b.positions[version]);
      const before = rank(many.positions[version], once.positions[version]);
      return { before, after: count(many.positions[version]) - before };
    };
    const fits = function* (sequence, pattern) {
      if (once) return sequence.before >= pattern.before && sequence.after >= pattern.after;
      return yield* contains(sequence, pattern);
    };
    const old = yield* sequence(0);
    const kept = yield* sequence(1);
    if ((yield* fits(kept, old)) || (yield* fits(old, kept))) continue;
    const prior = yield* sequence(2);
    if (!(yield* fits(prior, kept))) continue;
    const head = yield* sequence(3);
    if (!(yield* fits(head, old))) continue;
    let lines;
    if (once) lines = kept.before < old.before ? [once.line, many.line] : [many.line, once.line];
    else {
      const changed = old.findIndex((value, i) => value !== kept[i]);
      lines = kept[changed] === 0 ? [a.line, b.line] : [b.line, a.line];
    }
    // The previous head still held the saved order, possibly beside a copy
    // in the old order. This write leaves only the old order.
    if (!(yield* fits(head, kept))) return { lines };
    // Both histories fit. Prefer a confirmed loss if another pair proves it.
    const repeatsContent = [a, b].some(row => row.line && Array.isArray(row.positions[3]));
    if (!repeatsContent || (yield* intactSpan(a, b, 3))) continue;
    // If the previous head already fit both orders, report only the write
    // that broke a saved span still intact in that head.
    if ((yield* fits(prior, old)) && !(yield* intactSpan(a, b, 2))) continue;
    ambiguous ??= { lines, ambiguous: true };
  }
  return ambiguous ?? null;
}

function* reversedPair(previous, saved, before, after, beforeLength) {
  // Visit unambiguous lines in saved order. A lost pair must be inverted
  // in both the older version and the new head, and intact before the write.
  const rows = [];
  let count = 0;
  let sawSavedChange = false;
  let maxPrevious = -1;
  for (const [line, position] of saved) {
    if ((++count & 2047) === 0) yield;
    const old = previous.get(line), prior = before.get(line), head = after.get(line);
    if (![position, old, prior, head].every(Number.isInteger)) continue;
    const row = { line, old, prior, head };
    const neighbor = rows.at(-1);
    if (neighbor && neighbor.old > old && neighbor.prior < prior && neighbor.head > head) {
      return [neighbor.line, line];
    }
    rows.push(row);
    if (old < maxPrevious) sawSavedChange = true;
    maxPrevious = Math.max(maxPrevious, old);
  }
  if (!sawSavedChange) return null;

  // Adjacent lines are a fast witness, but surviving intervening lines can
  // hide non-adjacent pairs. Divide by saved position and merge by old
  // position. For crossing pairs, a prefix tree over prior positions tracks
  // the greatest head position among eligible lines in the left half.
  const scratch = new Array(rows.length);
  const tree = new Array(beforeLength + 1);
  const epochs = new Uint32Array(tree.length);
  let epoch = 0;
  let steps = 0;
  function* search(start, end) {
    if (end - start < 2) return null;
    const mid = start + Math.floor((end - start) / 2);
    const within = (yield* search(start, mid)) ?? (yield* search(mid, end));
    if (within) return within;
    epoch++;
    let left = start, right = mid;
    for (let i = start; i < end; i++) {
      if ((++steps & 2047) === 0) yield;
      if (left < mid && (right === end || rows[left].old > rows[right].old)) {
        const row = rows[left++];
        scratch[i] = row;
        for (let rank = row.prior + 1; rank < tree.length; rank += rank & -rank) {
          if (epochs[rank] !== epoch || row.head > tree[rank].head) {
            epochs[rank] = epoch;
            tree[rank] = row;
          }
        }
      } else {
        const row = rows[right++];
        scratch[i] = row;
        for (let rank = row.prior; rank > 0; rank -= rank & -rank) {
          if (epochs[rank] === epoch && tree[rank].head > row.head) return [tree[rank].line, row.line];
        }
      }
    }
    for (let i = start; i < end; i++) {
      if ((++steps & 2047) === 0) yield;
      rows[i] = scratch[i];
    }
    return null;
  }
  return yield* search(0, rows.length);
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

function isAttributedMove(entry) {
  return entry.localWrite && entry.event === "rename" && entry.fromPath &&
    entry.sha256 && entry.sha256 === entry.previousSha256;
}

function* disappearanceSteps(entries, heads, readBlob, { watch = () => true, beforeHeads, externalHistory, orderOnly } = {}) {
  const contexts = new Map();
  const orderContexts = new Map();
  const structural = new Map();
  const destinations = new Map();
  const claimedExternalEffects = new Set();
  let priorSaveHash;
  let priorSaveBytes;
  let priorOrderHash;
  let priorOrder;
  function bytes(hash) {
    if (!hash) return EMPTY;
    if (hash === priorSaveHash) return priorSaveBytes;
    const blob = readBlob(hash);
    if (!blob) throw new Error("A comparison version is missing from the journal");
    if (blob.length > MAX_COMPARISON_BYTES) throw new Error("A version exceeds the 16 MiB comparison limit");
    return blob;
  }
  function context(name) {
    if (contexts.has(name)) return contexts.get(name);
    const before = lineCounts(bytes(beforeHeads?.get(name)));
    const after = lineCounts(bytes(heads.get(name)));
    const depleted = new Set();
    const revived = new Set();
    for (const [line, count] of before) {
      if ((after.get(line) ?? 0) < count) depleted.add(fingerprint(line));
    }
    for (const [line, count] of after) {
      if ((before.get(line) ?? 0) < count) revived.add(fingerprint(line));
    }
    const result = { before, after, depleted, revived };
    contexts.set(name, result);
    return result;
  }

  function* headOrders(name, prior, hash) {
    if (!prior || !hash) return null;
    if (!orderContexts.has(name)) {
      const before = yield* linePositions(bytes(prior));
      const after = yield* linePositions(bytes(hash));
      orderContexts.set(name, (yield* orderMayBeAffected(before, after, true)) ? { before, after } : null);
    }
    return orderContexts.get(name);
  }

  function* orderLoss(entry, prior, hash, previous, saved) {
    if (!entry.previousSha256 || entry.previousSha256 === entry.sha256 || entry.previousSha256 === prior) return null;
    const context = yield* headOrders(entry.path, prior, hash);
    if (!context) return null;
    const savedOrder = entry.sha256 === prior ? context.before : entry.sha256 === priorOrderHash
      ? priorOrder : yield* linePositions(saved);
    const previousOrder = entry.previousSha256 === hash ? context.after : yield* linePositions(previous);
    priorOrderHash = entry.previousSha256;
    priorOrder = previousOrder;
    // If the save only inserted or removed occurrences, it cannot have
    // established a pair that distinguishes its order from its preimage.
    if (!(yield* orderMayBeAffected(previousOrder, savedOrder))) return null;
    const positions = [previousOrder, savedOrder, context.before, context.after].map(version => version.positions);
    const lines = yield* reversedPair(...positions, context.before.lines.length);
    return lines ? { lines } : yield* repeatedPair(...positions, savedOrder.lines, context.before.lines, context.after.lines);
  }

  for (const observed of externalHistory ? entries : [...entries].reverse()) {
    yield;
    if (!observed) continue;
    const path = destinations.get(observed.path) ?? observed.path;
    if (isAttributedMove(observed)) {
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

    if (orderOnly && entry.event !== "modify") continue;
    const hash = heads.get(entry.path) ?? null;
    const prior = beforeHeads?.get(entry.path) ?? null;
    const from = entry.fromPath ? heads.get(entry.fromPath) ?? null : null;
    const priorFrom = entry.fromPath ? beforeHeads?.get(entry.fromPath) ?? null : null;
    if (beforeHeads && hash === prior && from === priorFrom) continue;
    const missing = [];
    const revived = [];
    let saved;
    let orderEvidence;
    if (entry.event === "delete") {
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
        for (const [line, count] of lineCounts(saved)) {
          if ((after.get(line) ?? 0) >= Math.min(count, before.get(line) ?? 0)) continue;
          missing.push(excerpt(Buffer.from(line.slice(0, EXCERPT_BYTES + 1), "latin1")));
          if (missing.length === EXCERPT_LINES) break;
        }
        if (!missing.length) continue;
      }
    } else {
      if (!entry.sha256 || hash === entry.sha256 || (beforeHeads && !prior)) continue;
      const exactReversal = entry.previousSha256 && hash === entry.previousSha256 &&
        entry.previousSha256 !== entry.sha256 && (!beforeHeads || prior === entry.sha256);
      if (orderOnly && !exactReversal && !(yield* headOrders(entry.path, prior, hash))) continue;
      const previous = bytes(entry.previousSha256);
      saved = bytes(entry.sha256);
      priorSaveHash = entry.previousSha256;
      priorSaveBytes = previous;
      if (!externalHistory && entry.origin === "editor-save") {
        orderEvidence = yield* orderLoss(entry, prior, hash, previous, saved);
      }
      const delta = orderOnly ? [] : changedLines(previous, saved);
      if (delta.length) {
        const { before, after, depleted, revived: gained } = context(entry.path);
        // Fingerprints shortlist potential losses. Exact keys and multiplicities
        // below decide them, including if two different lines hash alike.
        const relevant = delta.filter(([line, direction]) => {
          if (!beforeHeads) return true;
          const shortlist = direction > 0 ? depleted : gained;
          return shortlist.size && shortlist.has(fingerprint(line)) &&
            ((after.get(line) ?? 0) - (before.get(line) ?? 0)) * direction < 0;
        });
        if (!relevant.length && !orderEvidence) continue;
        const full = relevant.length && delta.length > 12 ? lineCounts(saved) : null;
        const thresholds = full ?? new Map();
        const expected = line => {
          if (!full && !thresholds.has(line)) thresholds.set(line, countLine(saved, line));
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
            excerpts.push(excerpt(Buffer.from(line.slice(0, EXCERPT_BYTES + 1), "latin1")));
          }
        }
      }
      // Retain the exact preimage reversal rule even when matching pairs
      // cannot explain it (for example, identical texts with different EOLs).
      const returnedToPreimage = exactReversal && (orderOnly ? !changedLines(previous, saved).length : !delta.length);
      if (!missing.length && !revived.length && !orderEvidence && !returnedToPreimage) continue;
    }
    const order = orderEvidence && {
      [orderEvidence.ambiguous ? "orderAmbiguous" : "reordered"]: orderEvidence.lines.map(line =>
        Buffer.from(line.slice(0, EXCERPT_BYTES), "latin1").toString("utf8") + (line.length > EXCERPT_BYTES ? "…" : "")),
    };
    yield {
      deviceId: entry.deviceId, actorId: entry.actorId, vaultId: entry.vaultId,
      seq: entry.seq, path: entry.path, savedAt: entry.savedAt, event: entry.event,
      sha256: entry.sha256, fromPath: entry.fromPath ?? null, headSha256: hash, fromHeadSha256: from,
      details: { missing, revived, ...order, sourcePresent: Boolean(from),
        savedExcerpt: excerpt(saved ?? bytes(entry.sha256)) },
    };
  }
}

function verifiedBytes(bytes, hash) {
  if (!bytes) return null;
  if (sha256(bytes) !== hash) throw new Error("Journal blob failed its SHA-256 check");
  return Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

module.exports = { disappearanceSteps, isAttributedMove, verifiedBytes };
