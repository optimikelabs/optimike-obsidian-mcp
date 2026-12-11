const { crc32 } = require("node:zlib");
const { sha256 } = require("./paths.cjs");
const {
  BREAK, bodyProjection, contentBytes, contentLabel, incompleteBody, incompleteYaml, isManagedProperty, isPropertyLine,
  managedFields,
  partialOccurrences, yamlProjection,
} = require("./content.cjs");

const EXCERPT_LINES = 4;
const EXCERPT_BYTES = 160;
const MAX_COMPARISON_BYTES = 16 * 1024 * 1024;
const EMPTY = Buffer.alloc(0);
const YAML_LIMIT = "A YAML frontmatter comparison exceeded its resource limit";
const COLLECTION_LIMIT = "A YAML collection comparison exceeded its resource limit";
const PROSE_LIMIT = "A Markdown prose comparison exceeded its resource limit";
const MARKDOWN_LIMIT = "A Markdown structure comparison exceeded its resource limit";

function differentYaml(before, after) {
  return !opaqueYaml(before).equals(opaqueYaml(after));
}

function opaqueYaml(bytes) {
  // Managed dates read out of an oversized header follow the digest line and
  // are judged one by one.
  const yaml = yamlProjection(bytes);
  return incompleteYaml(bytes) ? yaml.subarray(0, yaml.indexOf(10) + 1) : yaml;
}

function differentBody(before, after) {
  return !bodyProjection(before).equals(bodyProjection(after));
}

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

// Order of two lines in one version: 0 for each copy of the first, 1 for the
// second, by position. Against a line with one copy, that order is only a
// run of copies before it and a run after it: [before, after].
const copies = value => Array.isArray(value) ? value : [value];
function split(value, at) {
  const all = copies(value);
  let lo = 0, hi = all.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (all[mid] < at) lo = mid + 1;
    else hi = mid;
  }
  return [lo, all.length - lo];
}
// One run pair contains another as a subsequence.
const includes = (outer, inner) => outer[0] >= inner[0] && outer[1] >= inner[1];
function merge(left, right) {
  const sequence = [];
  const a = copies(left), b = copies(right);
  for (let i = 0, j = 0; i < a.length || j < b.length;) {
    if (i < a.length && (j === b.length || a[i] < b[j])) { sequence.push(0); i++; }
    else { sequence.push(1); j++; }
  }
  return sequence;
}
function subsequence(sequence, pattern) {
  let matched = 0;
  for (let i = 0; i < sequence.length && matched < pattern.length; i++) if (sequence[i] === pattern[matched]) matched++;
  return matched === pattern.length;
}
// Pair searches spend a budget linear in the work done, never one per pair
// of lines of a long note: a benign write on such a note stays verifiable.
function orderBudget() {
  let work = 0;
  return function* spend(amount = 1) {
    const done = work;
    work += amount;
    if (Math.floor(done / 2048) !== Math.floor(work / 2048)) yield;
    if (work > 64_000_000) throw new Error("A comparison exceeds the repeated-line order limit");
  };
}

function* repeatedPair(previous, saved, before, after, separator = line => !line) {
  const shared = [];
  const repeated = [];
  const versions = [previous, saved, before, after];
  const spend = orderBudget();
  for (const [line] of saved) {
    yield* spend();
    const positions = versions.map(version => version.get(line));
    if (positions.includes(undefined)) continue;
    const row = { line, rank: shared.length, positions, repeated: positions.some(Array.isArray) };
    shared.push(row);
    if (row.repeated) repeated.push(row);
  }
  let ambiguous;
  for (const a of repeated) for (const b of shared) {
    yield* spend();
    if (a === b || (b.repeated && a.rank > b.rank)) continue;
    let lines;
    if (!b.repeated) {
      // Same rule as below, on runs of copies of a around the single line b.
      const [old, kept, prior, head] = a.positions.map((value, version) => split(value, b.positions[version]));
      if (includes(kept, old) || includes(old, kept)) continue;
      if (!includes(prior, kept) || includes(prior, old)) continue;
      if (!includes(head, old)) continue;
      lines = kept[0] > old[0] ? [a.line, b.line] : [b.line, a.line];
      if (!includes(head, kept)) return { lines };
    } else {
      const [old, kept, prior, head] = a.positions.map((value, version) => merge(value, b.positions[version]));
      yield* spend(3 * (old.length + kept.length + prior.length + head.length));
      if (subsequence(kept, old) || subsequence(old, kept)) continue;
      if (!subsequence(prior, kept) || subsequence(prior, old)) continue;
      if (!subsequence(head, old)) continue;
      const changed = old.findIndex((value, i) => value !== kept[i]);
      lines = kept[changed] === 0 ? [a.line, b.line] : [b.line, a.line];
      if (!subsequence(head, kept)) return { lines };
    }
    // Both histories fit, even beside an intact saved block (owner rule Q3 of
    // 04/12). Prefer a confirmed loss if another pair proves it.
    const repeatsContent = [a, b].some(row => !separator(row.line) && Array.isArray(row.positions[3]));
    if (repeatsContent) ambiguous ??= { lines, ambiguous: true };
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

const HEADING = /^\0h[1-6] /;
const SEPARATOR = line => !line || line === "\0hr";

function* savedOrderLost(previous, saved, before, after) {
  // A pair of the saved version, readable before the write and no longer after
  // it, is a lost order (owner rule Q3 of 04/12: the whole saved version is
  // protected). Pairs kept as they were in the older version stay out: moving
  // a whole section is a question of context, an ambiguity.
  const positions = [previous, saved, before, after].map(version => version.positions);
  const unique = yield* reversedPair(...positions, before.lines.length);
  if (unique) return { lines: unique };
  const step = orderBudget();
  // Only a pair with an occurrence where the write changed lines can change.
  let start = 0;
  while (start < before.lines.length && start < after.lines.length && before.lines[start] === after.lines[start]) {
    yield* step();
    start++;
  }
  let end = 0;
  while (end < before.lines.length - start && end < after.lines.length - start &&
      before.lines.at(-1 - end) === after.lines.at(-1 - end)) {
    yield* step();
    end++;
  }
  const changed = (positions, length) => [positions].flat().some(at => at >= start && at < length - end);
  const rows = [];
  for (const [line, position] of saved.positions) {
    yield* step();
    const prior = before.positions.get(line), head = after.positions.get(line);
    if (prior === undefined || head === undefined) continue;
    const old = previous.positions.get(line);
    rows.push({ line, position, old, prior, head,
      // Unique lines in all four versions were judged above.
      special: old === undefined || [position, old, prior, head].some(Array.isArray),
      // A line with one occurrence in the saved version, before and after the write.
      single: [position, prior, head].every(Number.isInteger),
      changed: changed(prior, before.lines.length) || changed(head, after.lines.length) });
  }
  // Each pair below is judged by one rule: kept is the pair's saved order; a
  // pair the save kept from the older version stays out; the order must read
  // before the write, and the head must neither keep it nor only lack copies
  // (a multiplicity loss, judged as content). A new line now on the other side
  // of a heading left its section without any older order coming back: a
  // context question (owner rule Q3 of 04/12). The pairs are searched without
  // visiting every pair of a long note, so a benign write stays verifiable.
  const contextual = (x, y) => (x.old === undefined || y.old === undefined) &&
    (HEADING.test(x.line) || HEADING.test(y.line));
  let ambiguous;
  // 1. Pairs of single lines, at least one of them special. For them the rule
  //    is: the same order in the saved version and before the write, the other
  //    order after it. A sweep in saved order with prefix maxima over prior
  //    positions finds such a pair in O(n log n).
  const singles = rows.filter(row => row.single);
  function* crossing(candidates) {
    const size = before.lines.length + 1;
    const all = new Int32Array(size).fill(-1);
    const specials = new Int32Array(size).fill(-1);
    const higher = (i, j) => j < 0 || (i >= 0 && candidates[i].head > candidates[j].head);
    for (let j = 0; j < candidates.length; j++) {
      yield* step();
      const row = candidates[j];
      const tree = row.special ? all : specials;
      let best = -1;
      for (let k = row.prior; k > 0; k -= k & -k) if (higher(tree[k], best)) best = tree[k];
      if (best >= 0 && candidates[best].head > row.head) return [candidates[best], row];
      for (let k = row.prior + 1; k < size; k += k & -k) {
        if (higher(j, all[k])) all[k] = j;
        if (row.special && higher(j, specials[k])) specials[k] = j;
      }
    }
    return null;
  }
  // A loss pair has no heading, or no new line; any other pair is contextual.
  const loss = (yield* crossing(singles.filter(row => !HEADING.test(row.line)))) ??
    (yield* crossing(singles.filter(row => row.old !== undefined)));
  if (loss) return { lines: loss.map(row => row.line) };
  const context = yield* crossing(singles);
  if (context) ambiguous = { lines: context.map(row => row.line), ambiguous: true };
  // 2. Pairs with a repeated line. Against a single line, an order is a run of
  //    copies before it and a run after it, so the rule reduces to counts.
  //    Two repeated lines compare their merged sequences.
  const repeated = rows.filter(row => !row.single);
  // A pair with no occurrence where the write changed lines kept its order.
  const changedSingles = singles.filter(row => row.changed);
  for (const r of repeated) {
    for (const s of r.changed ? singles : changedSingles) {
      yield* step();
      const kept = split(r.position, s.position);
      if (r.old !== undefined && Number.isInteger(s.old)) {
        const old = split(r.old, s.old);
        if (old[0] === kept[0] && old[1] === kept[1]) continue;
      }
      if (!includes(split(r.prior, s.prior), kept)) continue;
      const head = split(r.head, s.head);
      if (includes(head, kept) || includes(kept, head)) continue;
      const lines = kept[0] > 0 ? [r.line, s.line] : [s.line, r.line];
      if (!contextual(r, s)) return { lines };
      ambiguous ??= { lines, ambiguous: true };
    }
  }
  // Every pair keeps its interleaving when the repeated lines read in the same sequence
  // before and after the write: then no pair below can count, so skip them all in O(n).
  const ofRepeated = new Set(repeated.map(row => row.line));
  let same = repeated.length > 1;
  for (let i = 0, j = 0; same;) {
    yield* step();
    while (i < before.lines.length && !ofRepeated.has(before.lines[i])) i++;
    while (j < after.lines.length && !ofRepeated.has(after.lines[j])) j++;
    if (i === before.lines.length || j === after.lines.length) {
      same = i === before.lines.length && j === after.lines.length;
      break;
    }
    same = before.lines[i++] === after.lines[j++];
  }
  if (same) return ambiguous ?? null;
  for (let i = 0; i < repeated.length; i++) for (let j = i + 1; j < repeated.length; j++) {
    yield* step();
    const x = repeated[i], y = repeated[j];
    if (!x.changed && !y.changed) continue;
    const kept = merge(x.position, y.position);
    const prior = merge(x.prior, y.prior);
    const head = merge(x.head, y.head);
    yield* step(3 * (kept.length + prior.length + head.length));
    // The same interleaving before and after the write keeps any order that read before it.
    if (prior.join() === head.join()) continue;
    if (x.old !== undefined && y.old !== undefined) {
      const old = merge(x.old, y.old);
      yield* step(old.length);
      if (old.join() === kept.join()) continue;
    }
    if (!subsequence(prior, kept)) continue;
    if (subsequence(head, kept) || subsequence(kept, head)) continue;
    const lines = kept[0] === 0 ? [x.line, y.line] : [y.line, x.line];
    if (!contextual(x, y)) return { lines };
    ambiguous ??= { lines, ambiguous: true };
  }
  return ambiguous ?? null;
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

// A move that only changes the path of the same bytes: the local actor's own rename, or (N6) a move a server proved
// by file identity (identityMove). It protects nothing by itself: the earlier saves and publications of its source
// follow it to its destination, where they are judged like those of a note that never moved.
function isAttributedMove(entry, includeEditor = false) {
  return (entry.localWrite || entry.identityMove || (includeEditor && entry.origin === "editor-save")) &&
    entry.event === "rename" && entry.fromPath && entry.sha256 && entry.sha256 === entry.previousSha256;
}

function* disappearanceSteps(entries, heads, readBlob, { watch = () => true, beforeHeads, externalHistory, orderOnly, contentOnly, managed = managedFields() } = {}) {
  const contexts = new Map();
  const orderContexts = new Map();
  const structural = new Map();
  const destinations = new Map();
  const claimedExternalEffects = new Set();
  // The latest save of a path protects its whole version (owner rule of 04/12).
  // Lines an older save added stay that save's own evidence: one alert per loss.
  const latestSave = new Set();
  const ownedByOlder = new Set();
  const deferred = [];
  let priorSaveHash;
  let priorSaveBytes;
  let priorContentHash;
  let priorContent;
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
  function projection(hash, source) {
    if (hash && hash === priorContentHash) return priorContent;
    // Managed date fields stay in the judged version: only their normal
    // update is excused, by the partial comparison (owner decision 8a of 04/12).
    return contentBytes(source ?? bytes(hash), managed, true);
  }
  function knownProperty(line) {
    return isManagedProperty(Buffer.from(line, "latin1").toString("utf8").replace(/\n$/, ""), managed);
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
    const result = { before, after, depleted, revived, old, current,
      beforePartial: partialOccurrences(old, managed), afterPartial: partialOccurrences(current, managed) };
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

  function* readOrder(projected) {
    // Markdown reading of a version: code, comments and headings stay distinct
    // from prose lines, while properties and blank lines carry no line order.
    const lines = projected.toString("latin1").split("\n")
      .filter(line => line && line + "\n" !== BREAK && !isPropertyLine(line));
    return yield* linePositions(Buffer.from(lines.join("\n"), "latin1"));
  }

  function* orderLoss(entry, prior, hash, previous, saved, whole) {
    const set = entry.previousSha256 && entry.previousSha256 !== entry.sha256 && entry.previousSha256 !== prior;
    const evidence = set ? yield* setOrderLoss(entry, prior, hash, previous, saved, whole) : null;
    if ((evidence && !evidence.ambiguous) || !whole || !prior || !hash || prior === entry.previousSha256) return evidence;
    // The latest save protects the order of its whole version even on a new note, or where an
    // earlier save set that order (owner rule I6 of 04/12). The reading above leaves out pairs
    // the previous version already had; read the saved version again from no older order.
    const versions = [EMPTY, projection(entry.sha256, saved), projection(prior), projection(hash)];
    if (versions.some(incompleteBody)) return evidence;
    const orders = [];
    for (const version of versions) orders.push(yield* readOrder(version));
    // Only a write that kept every saved line reads this order: where lines changed too, the
    // content comparison judges the write, and a reflowed line can be another copy of a text.
    const copies = (order, line) => { const at = order.positions.get(line); return Array.isArray(at) ? at.length : at === undefined ? 0 : 1; };
    let seen = 0;
    for (const line of orders[1].positions.keys()) {
      if ((++seen & 2047) === 0) yield;
      if (copies(orders[3], line) < copies(orders[1], line)) return evidence;
    }
    const lost = yield* savedOrderLost(...orders);
    if (!lost || (lost.ambiguous && evidence)) return evidence;
    return { ...lost, lines: lost.lines.map(line => Buffer.from(label(line)).toString("latin1")) };
  }

  function* setOrderLoss(entry, prior, hash, previous, saved, whole) {
    let evidence = null;
    const context = yield* headOrders(entry.path, prior, hash);
    if (context) {
      const savedOrder = entry.sha256 === prior ? context.before : entry.sha256 === priorOrderHash
        ? priorOrder : yield* linePositions(saved);
      const previousOrder = entry.previousSha256 === hash ? context.after : yield* linePositions(previous);
      priorOrderHash = entry.previousSha256;
      priorOrder = previousOrder;
      // If the save only inserted or removed occurrences, it cannot have
      // established a pair that distinguishes its order from its preimage.
      if (yield* orderMayBeAffected(previousOrder, savedOrder)) {
        const positions = [previousOrder, savedOrder, context.before, context.after].map(version => version.positions);
        const lines = yield* reversedPair(...positions, context.before.lines.length);
        evidence = lines ? { lines } : yield* repeatedPair(...positions);
      }
    }
    if ((evidence && !evidence.ambiguous) || !whole || !prior || !hash) return evidence;
    // The latest save protects the order of its whole version, read in Markdown.
    const versions = [projection(entry.previousSha256, previous), projection(entry.sha256, saved),
      projection(prior), projection(hash)];
    if (versions.some(incompleteBody)) return evidence;
    const orders = [];
    for (const version of versions) orders.push(yield* readOrder(version));
    const labelled = found => found && { ...found, lines: found.lines.map(line => Buffer.from(label(line)).toString("latin1")) };
    const lost = yield* savedOrderLost(...orders);
    if (lost && !lost.ambiguous) return labelled(lost);
    // As in the raw reading, a save that only inserted or removed occurrences
    // cannot have made both orders readable.
    const read = (yield* orderMayBeAffected(orders[0], orders[1]))
      ? yield* repeatedPair(...orders.map(order => order.positions), SEPARATOR) : null;
    if (read && !read.ambiguous) return labelled(read);
    return labelled(lost ?? read);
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
    // A publication: a version an agent published under a sealed plan, protected like a save.
    if (entry.localWrite || entry.origin === "editor-save" || entry.publication) {
      const newer = structural.has(actor + entry.path);
      if (entry.event === "rename") structural.set(actor + entry.fromPath, true);
      if (entry.event !== "modify") structural.set(actor + entry.path, true);
      if (newer || (entry.localWrite && !entry.publication) || !watch(entry)) continue;
    } else if (!externalHistory || !watch(entry)) continue;

    const whole = !externalHistory && Boolean(beforeHeads) && !latestSave.has(entry.path);
    if (!externalHistory) latestSave.add(entry.path);
    if (orderOnly && !contentOnly && entry.event !== "modify") continue;
    const hash = heads.get(entry.path) ?? null;
    const prior = beforeHeads?.get(entry.path) ?? null;
    const from = entry.fromPath ? heads.get(entry.fromPath) ?? null : null;
    const priorFrom = entry.fromPath ? beforeHeads?.get(entry.fromPath) ?? null : null;
    if (beforeHeads && hash === prior && from === priorFrom) continue;
    const missing = [];
    const revived = [];
    let saved;
    let orderEvidence;
    let comparisonWarning;
    // A note that comes back after a saved deletion loses nothing: the same
    // note is the same content, and another content is another identity
    // (owner decision 8b of 04/12). Its deleted bytes stay recoverable.
    if (entry.event === "delete") continue;
    if (entry.event === "rename") {
      if (hash === entry.sha256 && hash && !from) continue;
      if (beforeHeads && (priorFrom || !prior)) continue;
      if (beforeHeads && !from && hash) {
        const { before, after, depleted, old, current, beforePartial, afterPartial } = context(entry.path);
        if (!depleted.size) continue;
        saved = bytes(entry.sha256);
        const savedContent = projection(entry.sha256, saved);
        const unknownProperties = [savedContent, old, current].some(incompleteYaml);
        const unknownBody = [savedContent, old, current].some(incompleteBody);
        if (unknownProperties && differentYaml(old, current)) comparisonWarning = YAML_LIMIT;
        if (unknownBody && differentBody(old, current)) comparisonWarning ??= MARKDOWN_LIMIT;
        // The rename may have survived a local properties update. Only bytes
        // still shared with that renamed version can disappear now. As for any
        // save, partial occurrences count on both sides: a normal managed date
        // update is excused, a later step back is not (owner decision 8a of 04/12).
        const partial = (compare, line) => {
          const count = compare(line, savedContent);
          if (count === null) comparisonWarning ??= isPropertyLine(line) ? COLLECTION_LIMIT : PROSE_LIMIT;
          return count;
        };
        for (const [line, count] of lineCounts(savedContent)) {
          if (line === BREAK) continue;
          if (unknownProperties && isPropertyLine(line) && !knownProperty(line)) continue;
          if (unknownBody && !isPropertyLine(line)) continue;
          const kept = after.get(line) ?? 0;
          const shared = before.get(line) ?? 0;
          if (kept >= Math.min(count, shared) && (shared >= count || kept >= count)) continue;
          const extraAfter = partial(afterPartial, line);
          if (extraAfter === null || kept + extraAfter >= count) continue;
          const extraBefore = shared < count ? partial(beforePartial, line) : 0;
          if (extraBefore === null || kept + extraAfter >= Math.min(count, shared + extraBefore)) continue;
          missing.push(effectExcerpt(line));
          if (missing.length === EXCERPT_LINES) break;
        }
        if (!missing.length && !comparisonWarning) continue;
      }
    } else {
      if (!entry.sha256 || hash === entry.sha256 || (beforeHeads && !prior)) continue;
      const exactReversal = entry.previousSha256 && hash === entry.previousSha256 &&
        entry.previousSha256 !== entry.sha256 && (!beforeHeads || prior === entry.sha256);
      if (orderOnly && !contentOnly && !exactReversal && !(yield* headOrders(entry.path, prior, hash))) continue;
      const previous = bytes(entry.previousSha256);
      saved = bytes(entry.sha256);
      priorSaveHash = entry.previousSha256;
      priorSaveBytes = previous;
      if (!externalHistory && (entry.origin === "editor-save" || entry.publication)) {
        orderEvidence = yield* orderLoss(entry, prior, hash, previous, saved, whole);
      }
      const checkContent = !orderOnly || contentOnly;
      const state = checkContent ? context(entry.path) : null;
      const savedContent = !state ? null : prior === entry.sha256 ? state.old : projection(entry.sha256, saved);
      const priorContentBytes = !state ? null : hash === entry.previousSha256 ? state.current : projection(entry.previousSha256, previous);
      priorContentHash = state ? entry.previousSha256 : undefined;
      priorContent = priorContentBytes;
      const delta = state ? changedLines(priorContentBytes, savedContent) : [];
      // Saved lines this write removed although this save did not change them.
      const inherited = [];
      if (state && whole) {
        const own = new Set(delta.filter(([, direction]) => direction > 0).map(([line]) => line));
        let savedCounts;
        const versions = [savedContent, priorContentBytes, state.old, state.current];
        const unknownYaml = versions.some(incompleteYaml);
        const unknownMarkdown = versions.some(incompleteBody);
        for (const [line, count] of state.before) {
          if (line === BREAK || own.has(line) || (state.after.get(line) ?? 0) >= count) continue;
          savedCounts ??= lineCounts(savedContent);
          if (!savedCounts.has(line)) continue;
          // A saved digest of a part above its limit cannot be compared line by
          // line: the write changed it, so the version is unverifiable.
          if (unknownYaml && isPropertyLine(line) && !knownProperty(line)) comparisonWarning ??= YAML_LIMIT;
          else if (unknownMarkdown && !isPropertyLine(line)) comparisonWarning ??= MARKDOWN_LIMIT;
          else inherited.push(line);
        }
      } else if (state) {
        for (const [line, direction] of delta) if (direction > 0) ownedByOlder.add(entry.path + "\0" + line);
      }
      let lost;
      if ((delta.length || inherited.length) && (!beforeHeads || !state.old.equals(state.current))) {
        const { before, after, revived: gained, beforePartial, afterPartial } = state;
        const unknownProperties = [savedContent, priorContentBytes, state.old, state.current].some(incompleteYaml);
        const unknownBody = [savedContent, priorContentBytes, state.old, state.current].some(incompleteBody);
        if (unknownProperties && differentYaml(priorContentBytes, savedContent) &&
            differentYaml(state.old, state.current)) comparisonWarning = YAML_LIMIT;
        if (unknownBody && differentBody(priorContentBytes, savedContent) &&
            differentBody(state.old, state.current)) comparisonWarning ??= MARKDOWN_LIMIT;
        const partial = (compare, line, source) => {
          const count = compare(line, source);
          if (count === null) comparisonWarning ??= isPropertyLine(line) ? COLLECTION_LIMIT : PROSE_LIMIT;
          return count;
        };
        // Fingerprints shortlist potential losses. Exact keys and multiplicities
        // below decide them, including if two different lines hash alike.
        const relevant = delta.filter(([line, direction]) => {
          if (line === BREAK || (unknownProperties && isPropertyLine(line) && !knownProperty(line))) return false;
          if (unknownBody && !isPropertyLine(line)) return false;
          if (direction > 0 || !beforeHeads) return true;
          return !contentOnly && gained.has(fingerprint(line)) &&
            (after.get(line) ?? 0) > (before.get(line) ?? 0);
        });
        const full = prior === entry.sha256 ? before : delta.length > 12 ? lineCounts(savedContent) : null;
        const thresholds = full ?? new Map();
        const expected = line => {
          if (!full && !thresholds.has(line)) thresholds.set(line, countLine(savedContent, line));
          return thresholds.get(line) ?? 0;
        };
        lost = (line, direction) => {
          const limit = expected(line);
          const oldCount = before.get(line) ?? 0;
          const newCount = after.get(line) ?? 0;
          if (direction > 0) {
            if (newCount >= limit) return false;
            const extraAfter = partial(afterPartial, line, savedContent);
            if (extraAfter === null || newCount + extraAfter >= limit) return false;
            // Compare the saved occurrences that survived just before this
            // write with those left after it. An earlier write may already
            // have removed some, and its alert may have been closed since.
            if (beforeHeads && oldCount < limit) {
              const extraBefore = partial(beforePartial, line, savedContent);
              if (extraBefore === null || newCount + extraAfter >= oldCount + extraBefore) return false;
            }
          } else {
            if (contentOnly || newCount <= limit || oldCount > limit) return false;
            const extraBefore = partial(beforePartial, line, priorContentBytes);
            if (extraBefore === null || oldCount + extraBefore > limit) return false;
          }
          if (externalHistory) {
            const effect = direction + ":" + expected(line) + ":" + line;
            if (claimedExternalEffects.has(effect)) return false;
            claimedExternalEffects.add(effect);
          }
          return true;
        };
        for (const [line, direction] of relevant) {
          if (!lost(line, direction)) continue;
          const excerpts = direction > 0 ? missing : revived;
          if (excerpts.length < EXCERPT_LINES) {
            excerpts.push(effectExcerpt(line));
          }
        }
      }
      // Retain the exact preimage reversal rule even when matching pairs
      // cannot explain it (for example, identical texts with different EOLs).
      const returnedToPreimage = exactReversal && !changedLines(previous, saved).length &&
        (!contentOnly || Boolean(orderEvidence));
      if (lost && inherited.length) {
        // Older saves are visited next. Decide once they have claimed their own lines.
        const finding = () => missing.length || revived.length || orderEvidence || returnedToPreimage || comparisonWarning
          ? disappearance(entry, hash, from, saved, missing, revived, orderEvidence, comparisonWarning) : null;
        deferred.push({ path: entry.path, inherited, lost, missing, finding });
        continue;
      }
      if (!missing.length && !revived.length && !orderEvidence && !returnedToPreimage && !comparisonWarning) continue;
    }
    yield disappearance(entry, hash, from, saved, missing, revived, orderEvidence, comparisonWarning);
  }
  for (const { path, inherited, lost, missing, finding } of deferred) {
    yield;
    for (const line of inherited) {
      if (missing.length === EXCERPT_LINES) break;
      if (!ownedByOlder.has(path + "\0" + line) && lost(line, 1)) missing.push(effectExcerpt(line));
    }
    const result = finding();
    if (result) yield result;
  }

  function disappearance(entry, hash, from, saved, missing, revived, orderEvidence, comparisonWarning) {
    const evidence = comparisonWarning && (missing.length || revived.length || orderEvidence
      ? { comparisonWarning }
      : { kind: "verification-impossible", reason: comparisonWarning });
    const order = orderEvidence && {
      [orderEvidence.ambiguous ? "orderAmbiguous" : "reordered"]: orderEvidence.lines.map(line =>
        Buffer.from(line.slice(0, EXCERPT_BYTES), "latin1").toString("utf8") + (line.length > EXCERPT_BYTES ? "…" : "")),
    };
    return {
      deviceId: entry.deviceId, actorId: entry.actorId, vaultId: entry.vaultId,
      seq: entry.seq, path: entry.path, savedAt: entry.savedAt, event: entry.event,
      ...(entry.publication ? { author: "agent", planId: entry.publication } : {}),
      sha256: entry.sha256, fromPath: entry.fromPath ?? null, headSha256: hash, fromHeadSha256: from,
      ...evidence,
      details: { missing, revived, ...order, sourcePresent: Boolean(from),
        savedExcerpt: excerpt(saved ?? bytes(entry.sha256)) },
    };
  }
  // The explicit end of a complete judgment. A judgment without it never counts as a verification.
  return { complete: true };
}

function verifiedBytes(bytes, hash) {
  if (!bytes) return null;
  if (sha256(bytes) !== hash) throw new Error("Journal blob failed its SHA-256 check");
  return Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

module.exports = { disappearanceSteps, isAttributedMove, verifiedBytes };
