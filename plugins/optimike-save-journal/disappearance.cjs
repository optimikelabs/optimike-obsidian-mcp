const { sha256 } = require("./paths.cjs");

const EXCERPT_LINES = 4;
const EXCERPT_BYTES = 160;
const CACHE_BYTES = 8 * 1024 * 1024;

function lineCounts(bytes) {
  const counts = new Map();
  // Latin-1 is a reversible byte key. Like bytes.splitlines(keepends=True),
  // CR, LF and CRLF remain part of a line, including on invalid UTF-8 input.
  const text = bytes.toString("latin1");
  let start = 0;
  for (const { index, 0: ending } of text.matchAll(/\r\n?|\n/g)) {
    const end = index + ending.length;
    const line = text.slice(start, end);
    counts.set(line, (counts.get(line) ?? 0) + 1);
    start = end;
  }
  if (start < text.length) {
    const line = text.slice(start);
    counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  return counts;
}

function change(before, after) {
  const added = new Map();
  const removed = new Map();
  for (const [line, count] of after) if (count > (before.get(line) ?? 0)) added.set(line, count);
  for (const [line, count] of before) {
    const remaining = after.get(line) ?? 0;
    if (count > remaining) removed.set(line, remaining);
  }
  return { added, removed };
}

function excerpt(bytes) {
  const length = Math.min(bytes.length, EXCERPT_BYTES);
  return bytes.toString("utf8", 0, length).trimEnd() + (length < bytes.length ? "…" : "");
}

function details(effect, current, bytes, sourcePresent) {
  const missing = [];
  const revived = [];
  if (effect) {
    for (const [line, count] of effect.added) {
      if ((current?.get(line) ?? 0) < count) missing.push(excerpt(Buffer.from(line.slice(0, EXCERPT_BYTES + 1), "latin1")));
      if (missing.length === EXCERPT_LINES) break;
    }
    for (const [line, count] of effect.removed) {
      if ((current?.get(line) ?? 0) > count) revived.push(excerpt(Buffer.from(line.slice(0, EXCERPT_BYTES + 1), "latin1")));
      if (revived.length === EXCERPT_LINES) break;
    }
  }
  return { missing, revived, sourcePresent, savedExcerpt: bytes ? excerpt(bytes) : "" };
}

/**
 * Compare journal receipts to observed heads (path -> SHA-256, absent -> null).
 * The caller supplies only the recent path histories and the verified blobs.
 */
function findDisappearances(entries, heads, readBlob, { watch = () => true } = {}) {
  const cache = new Map();
  const empty = new Map();
  let cachedBytes = 0;
  let currentHash;
  let currentCounts;

  function counts(hash) {
    if (!hash) return empty;
    if (hash === currentHash) return currentCounts;
    const cached = cache.get(hash);
    if (cached) {
      cache.delete(hash);
      cache.set(hash, cached);
      return cached.lines;
    }
    const bytes = readBlob(hash);
    if (!bytes) return empty;
    const result = lineCounts(bytes);
    if (bytes.length <= CACHE_BYTES) {
      while (cachedBytes + bytes.length > CACHE_BYTES || cache.size >= 16) {
        const [oldHash, old] = cache.entries().next().value;
        cache.delete(oldHash);
        cachedBytes -= old.size;
      }
      cache.set(hash, { lines: result, size: bytes.length });
      cachedBytes += bytes.length;
    }
    return result;
  }

  function visible(entry, effect, hash) {
    if (entry.event === "delete") return !hash;
    if (!hash || !entry.sha256) return false;
    if (hash === entry.sha256) return true;
    if (!effect || (!effect.added.size && !effect.removed.size)) return false;
    const actual = counts(hash);
    for (const [line, count] of effect.added) if ((actual.get(line) ?? 0) < count) return false;
    for (const [line, count] of effect.removed) if ((actual.get(line) ?? 0) > count) return false;
    return true;
  }

  const findings = [];
  for (const [index, entry] of entries.entries()) {
    if (entry.origin !== "editor-save" || !watch(entry)) continue;
    const hash = heads.get(entry.path) ?? null;
    const fromHeadSha256 = entry.fromPath ? heads.get(entry.fromPath) ?? null : null;
    if (entry.event === "delete" ? !hash : hash === entry.sha256 && hash && !fromHeadSha256) continue;

    const effect = entry.sha256 && (entry.event === "modify" || entry.event === "create")
      ? change(counts(entry.previousSha256), counts(entry.sha256)) : null;
    if (effect && hash && hash !== currentHash) {
      currentCounts = counts(hash);
      currentHash = hash;
    }
    if (effect && visible(entry, effect, hash)) continue;

    // A later local action must actually have removed the still-present effect.
    // Saves after an external overwrite cannot retroactively excuse that overwrite.
    if (entry.event === "modify" && entry.sha256 && entries.some((later, laterIndex) => {
      if (laterIndex <= index) return false;
      if (later.origin !== "editor-save" || !later.sha256 || later.deviceId !== entry.deviceId ||
          later.actorId !== entry.actorId || later.savedAt < entry.savedAt) return false;
      const moved = later.event === "rename" && later.fromPath === entry.path;
      if (!moved && later.path !== entry.path) return false;
      const deleted = later.event === "delete";
      const before = deleted ? later.sha256 : later.previousSha256;
      const after = deleted || moved ? null : later.sha256;
      return before && before !== after && !visible(entry, effect, after) && visible(entry, effect, before);
    })) continue;

    // Exact bytes are restored from the content-addressed blob, not this short preview.
    findings.push({
      deviceId: entry.deviceId, actorId: entry.actorId, vaultId: entry.vaultId,
      seq: entry.seq, path: entry.path, savedAt: entry.savedAt, event: entry.event,
      sha256: entry.sha256, fromPath: entry.fromPath ?? null, headSha256: hash, fromHeadSha256,
      details: details(effect, hash && effect ? counts(hash) : null,
        entry.sha256 ? readBlob(entry.sha256) : null, Boolean(fromHeadSha256)),
    });
  }
  return findings;
}

function verifiedBytes(bytes, hash) {
  if (!bytes) return null;
  if (sha256(bytes) !== hash) throw new Error("Journal blob failed its SHA-256 check");
  return Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

module.exports = { findDisappearances, verifiedBytes };
