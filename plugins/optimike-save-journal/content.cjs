const { isUtf8 } = require("node:buffer");
const { sha256 } = require("./paths.cjs");
const { load, CORE_SCHEMA } = require("./vendor-yaml.cjs");

const DEFAULT_MANAGED = ["création", "modification"];
const HEADER_LIMIT = 2 * 1024 * 1024;
const MARK = "\0";
const OPAQUE = MARK + "opaque ";
const BREAK = MARK + "break\n";
const MAX_CONTENT_WORK = 250_000;
class ComparisonLimit extends Error {}

function managedFields(fields = DEFAULT_MANAGED) {
  if (!Array.isArray(fields) || fields.some(key => typeof key !== "string" || !key.trim())) {
    throw new Error("Invalid managedDateFields");
  }
  return new Set(fields.map(key => key.normalize("NFC")));
}

function propertyLines(yaml, managed) {
  let values;
  try {
    values = load(yaml, { schema: CORE_SCHEMA });
  } catch (error) {
    if (error instanceof RangeError || /exceeded max(?:Depth|TotalMergeKeys)/.test(error.reason ?? "")) {
      throw new ComparisonLimit();
    }
    throw error;
  }
  if (values == null) return "";
  if (typeof values !== "object" || Array.isArray(values)) throw new Error("Expected YAML properties");

  let remaining = 100_000;
  let characters = 4 * HEADER_LIMIT;
  const active = new Set();
  function spendCharacters(length) {
    characters -= length;
    if (characters < 0) throw new ComparisonLimit();
  }
  function visit(value, depth, project) {
    if (active.has(value)) throw new Error("Cyclic YAML aliases");
    if (--remaining < 0 || depth > 64) throw new ComparisonLimit();
    if (value && typeof value === "object") active.add(value);
    try {
      return project();
    } finally {
      active.delete(value);
    }
  }
  function mapping(value) {
    const entries = Object.entries(value).map(([key, item]) => [key.normalize("NFC"), item]);
    if (new Set(entries.map(([key]) => key)).size !== entries.length) throw new Error("Ambiguous YAML property names");
    return entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  }
  // Tagged values distinguish YAML numbers, strings and other scalar types.
  // Limit recursive expansion, including aliases and cycles, before encoding.
  function scalarValue(value) {
    if (typeof value === "number" && Number.isInteger(value) && !Number.isSafeInteger(value)) {
      throw new Error("Unrepresentable YAML integer");
    }
    if (typeof value !== "string") return value;
    spendCharacters(value.length);
    return value.normalize("NFC");
  }
  function canonical(value, depth) {
    if (Array.isArray(value)) return value.map(item => visit(item, depth + 1, () => canonical(item, depth + 1)));
    if (value && typeof value === "object") {
      return Object.fromEntries(mapping(value).map(([key, item]) => [key, visit(item, depth + 1, () => canonical(item, depth + 1))]));
    }
    if (typeof value === "number" && !Number.isFinite(value)) throw new Error("Nonfinite YAML collection value");
    return scalarValue(value);
  }
  function* leaves(value, path, depth) {
    if (--remaining < 0 || depth > 64) throw new ComparisonLimit();
    if (active.has(value)) throw new Error("Cyclic YAML aliases");
    if (Array.isArray(value) && value.length) {
      for (const item of value) {
        // Preserve the association of properties within each list item.
        yield MARK + JSON.stringify([...path, null]) + ": " + JSON.stringify(visit(item, depth + 1, () => canonical(item, depth + 1))) + "\n";
      }
    } else if (value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length) {
      active.add(value);
      try {
        for (const [key, item] of mapping(value)) yield* leaves(item, [...path, key], depth + 1);
      } finally {
        active.delete(value);
      }
    } else {
      const scalar = scalarValue(value);
      // Preserve numeric .nan/.inf and distinguish them from YAML null.
      const literal = typeof scalar === "number" && !Number.isFinite(scalar) ? String(scalar) : JSON.stringify(scalar);
      yield MARK + JSON.stringify(path) + ": " + literal + "\n";
    }
  }

  const lines = [];
  for (const [key, value] of mapping(values).filter(([key]) => !managed.has(key))) {
    for (const line of leaves(value, [key], 0)) {
      spendCharacters(line.length);
      lines.push(line);
    }
  }
  return lines.sort().join("");
}

// Keep link syntax distinct when it occurs in a literal Markdown context.
const LINK = /!?\[\[[^\]\n]+\]\]|!?\[[^\]\n]*\]\([^\n)]*\)|!?\[[^\]\n]+\]\[[^\]\n]*\]/g;
const INLINE = /`+|%%|<!--|-->/g;
const BULLET = /^(?:[*+-]|\d+[.)])[ \t]+/;
const BLOCK = /^(?:#{1,6}[ \t]|>|\||\[\^[^\]]+\]:)/;
const ESCAPED_LINK = "\u0001";
const FENCE = /^[ \t]*(`{3,}|~{3,})(.*)$/;

function laterBackticks(lines) {
  const result = new Map();
  const last = new Map();
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line || FENCE.test(line) || BULLET.test(line) || BLOCK.test(line)) {
      last.clear();
      continue;
    }
    for (const [run] of line.matchAll(/`+/g)) {
      if (last.get(run.length) > i) {
        if (!result.has(i)) result.set(i, new Set());
        result.get(i).add(run.length);
      }
      last.set(run.length, i);
    }
  }
  return result;
}

function tableCells(line) {
  return line.trim().replace(/^\||(?<!\\)\|$/g, "").split(/(?<!\\)\|/);
}

function tableSeparator(header, row) {
  if (!header || !row || !header.includes("|") || BLOCK.test(header.trim()) && !header.trim().startsWith("|")) return false;
  const cells = tableCells(row);
  return cells.length === tableCells(header).length && cells.every(cell => /^:?-+:?$/.test(cell.trim()));
}

function* markdownLines(body) {
  let fence;
  let fenceIndent;
  let inTable = false;
  let comment;
  let inlineCode = 0;
  let indentedCode = false;
  let blockStart = true;
  let listIndent = 0;
  const lines = body.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const futureTicks = body.includes("`") ? laterBackticks(lines) : new Map();
  for (const [index, raw] of lines.entries()) {
    const marker = FENCE.exec(raw);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) {
        fence = undefined;
        blockStart = true;
        yield BREAK;
      } else {
        // A fenced block removes up to its opening indent from each line.
        const spaces = /^ */.exec(raw)[0].length;
        yield MARK + "code " + raw.slice(Math.min(fenceIndent, spaces)) + "\n";
      }
      continue;
    }
    const indentation = /^[ \t]*/.exec(raw)[0];
    const indentWidth = indentation.includes("\t") ? 4 : indentation.length;
    const trimmed = raw.trim();
    const list = BULLET.exec(trimmed);
    if (trimmed && indentWidth < listIndent) listIndent = 0;
    if (trimmed && !comment && !inlineCode && indentWidth >= listIndent + 4 && (blockStart || indentedCode)) {
      indentedCode = true;
      yield MARK + "code " + raw + "\n";
      continue;
    }
    indentedCode &&= !trimmed;
    if (marker && !comment && !inlineCode) {
      fence = marker[1];
      fenceIndent = Math.min(3, indentWidth);
      inTable = false;
      yield BREAK;
      continue;
    }
    if (list) listIndent = indentWidth + list[0].length;
    blockStart = !trimmed;
    const line = trimmed.normalize("NFC").replace(/^[*+-][ \t]+/, "- ");
    if (!line) {
      inlineCode = 0;
      inTable = false;
      yield BREAK;
      continue;
    }
    let normalized = "";
    let start = 0;
    const separator = !inTable && !comment && !inlineCode && tableSeparator(lines[index - 1], line);
    const tableHeader = !inTable && !comment && !inlineCode && tableSeparator(line, lines[index + 1]);
    const table = !comment && !inlineCode && (line.startsWith("|") || separator || tableHeader || inTable && line.includes("|"));
    inTable = separator || inTable && table;
    // Process inline delimiters and links in the same pass, so a comment
    // inside a code span (or a delimiter inside a link) is literal text.
    const tokens = new RegExp(LINK.source + "|" + INLINE.source, "g");
    const plain = text => {
      if (comment || inlineCode) return text;
      text = text.replace(/[\u00a0\u202f]+(?=[:;!?])/g, " ")
        .replace(/(?<=\S)[\u00a0\u202f](?=\S)/gu, " ");
      return table ? text.replace(/[ \t]*\|[ \t]*/g, "|") : text;
    };
    for (const match of line.matchAll(tokens)) {
      const token = match[0];
      normalized += plain(line.slice(start, match.index));
      let startOfEscape = match.index;
      while (line[startOfEscape - 1] === "\\") startOfEscape--;
      const escaped = (match.index - startOfEscape) % 2 !== 0;
      if (token.includes("[")) {
        if (escaped || comment || inlineCode) normalized += ESCAPED_LINK;
      } else if (comment) {
        if (token === comment) comment = undefined;
      } else if (inlineCode) {
        if (token.startsWith("`") && token.length === inlineCode) inlineCode = 0;
      } else if (!escaped && token === "%%") comment = "%%";
      else if (!escaped && token === "<!--") comment = "-->";
      else if (!escaped && token.startsWith("`")) {
        // An unmatched opener is ordinary text.
        const end = new RegExp("(^|[^`])`{" + token.length + "}(?!`)");
        if (end.test(line.slice(match.index + token.length)) || futureTicks.get(index)?.has(token.length)) {
          inlineCode = token.length;
        }
      }
      normalized += token;
      start = match.index + token.length;
    }
    normalized += plain(line.slice(start));
    if (separator || tableHeader || inTable) {
      if (!normalized.startsWith("|")) normalized = "|" + normalized;
      if (!normalized.endsWith("|")) normalized += "|";
    }
    if (separator) normalized = normalized.replace(/\|(:?)-+(:?)(?=\|)/g, "|$1---$2");
    yield (normalized.startsWith(MARK) ? MARK : "") + normalized + "\n";
  }
}

function contentBytes(bytes, managed) {
  if (!bytes.length || !isUtf8(bytes)) return bytes;
  const text = bytes.toString("utf8");
  if (bytes.at(-1) === 10 && !text.startsWith("---\n") &&
      !/[\x00-\x09\x0b-\x1f\x7f-\uffff`~%<|]|(?:^|\n)(?:[ \t\n]|[*+][ \t]|-[ \t]{2})|[ \t]\n/.test(text)) return bytes;
  let body = text.replace(/\r\n?/g, "\n");
  let properties = "";
  const opener = /^\ufeff?---[ \t]*\n/.exec(body);
  if (opener) {
    const remainder = body.slice(opener[0].length);
    const end = /^(?:---|\.\.\.)[ \t]*(?:\n|$)/m.exec(remainder);
    if (end) {
      const rawHeader = remainder.slice(0, end.index);
      try {
        if (Buffer.byteLength(rawHeader) > HEADER_LIMIT) throw new ComparisonLimit();
        properties = propertyLines(rawHeader, managed);
      } catch (error) {
        // A resource limit leaves YAML unknown. Invalid YAML still has
        // literal content that can be compared line by line.
        properties = error instanceof ComparisonLimit ? OPAQUE + sha256(rawHeader) + "\n" :
          rawHeader.split("\n").map(line => MARK + "YAML " + JSON.stringify(line) + "\n").join("");
      }
      body = remainder.slice(end.index + end[0].length);
    }
  }
  const lines = [...markdownLines(body)];
  return Buffer.from(properties + lines.join(""));
}

const PROPERTY = /^\0(\[(?:[^"\]]|"(?:\\.|[^"\\])*")*\]): /u;

function proseTokens(text, spend) {
  const pattern = new RegExp(ESCAPED_LINK + "?(?:" + LINK.source + ")|[\\p{L}\\p{M}\\p{N}_]+|[^\\s]", "gu");
  const words = [];
  for (const [word] of text.matchAll(pattern)) {
    spend();
    words.push(word);
  }
  return words;
}

function proseLine(text) {
  return text && !text.startsWith(MARK) && !BULLET.test(text) && !BLOCK.test(text);
}

function includesContribution(expected, actual, spend) {
  spend();
  if (expected === actual) return true;
  if (!expected || !actual || typeof expected !== "object" || typeof actual !== "object") return false;
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || expected.length > actual.length) return false;
    return matchOccurrences(expected, actual, (left, right) => includesContribution(left, right, spend)).size === expected.length;
  }
  return !Array.isArray(actual) && Object.keys(expected).every(key =>
    Object.hasOwn(actual, key) && includesContribution(expected[key], actual[key], spend));
}

// An augmented item can satisfy multiple patterns but can stand in for
// only one saved item. Reassign earlier matches when there is another fit.
function matchOccurrences(expected, actual, matches) {
  if (expected.length > 512) throw new ComparisonLimit();
  const owners = new Map();
  function assign(index, visited) {
    for (let i = 0; i < actual.length; i++) {
      if (visited.has(i) || !matches(expected[index], actual[i])) continue;
      visited.add(i);
      if (!owners.has(i) || assign(owners.get(i), visited)) {
        owners.set(i, index);
        return true;
      }
    }
    return false;
  }
  for (let i = 0; i < expected.length; i++) assign(i, new Set());
  return new Set(owners.values());
}

function propertyRow(text) {
  const match = PROPERTY.exec(text);
  if (!match) return null;
  try {
    return { path: JSON.parse(match[1]), value: JSON.parse(text.slice(match[0].length)) };
  } catch {
    return null;
  }
}

function propertyIndex(text) {
  const properties = new Map();
  for (const line of text.split("\n")) {
    if (!line.startsWith(MARK + "[")) continue;
    const row = propertyRow(line);
    if (!row) continue;
    const key = JSON.stringify(row.path);
    if (!properties.has(key)) properties.set(key, []);
    properties.get(key).push(row);
  }
  return properties;
}

function extraCollectionMatches(saved, current, spend) {
  const exact = new Map();
  for (const { value } of current) {
    const key = JSON.stringify(value);
    exact.set(key, (exact.get(key) ?? 0) + 1);
  }
  const remaining = saved.filter(({ value }) => {
    const key = JSON.stringify(value);
    if (!exact.get(key)) return true;
    exact.set(key, exact.get(key) - 1);
    return false;
  });
  const available = current.filter(({ value }) => {
    const key = JSON.stringify(value);
    if (!exact.get(key)) return false;
    exact.set(key, exact.get(key) - 1);
    return true;
  });
  const counts = new Map();
  const matches = matchOccurrences(remaining, available, (left, right) =>
    includesContribution(left.value, right.value, spend));
  for (const index of matches) {
    const key = JSON.stringify(remaining[index].value);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function partialOccurrences(bytes) {
  if (!isUtf8(bytes)) return () => 0;
  let text;
  let properties;
  let tokenIndex;
  let wrapIndex;
  let work = MAX_CONTENT_WORK;
  let collectionWork = MAX_CONTENT_WORK;
  const tokenRows = [];
  const exactProse = new Map();
  const proseCache = new WeakMap();
  const collectionCache = new WeakMap();
  function spend(amount = 1) {
    work -= amount;
    if (work < 0) throw new ComparisonLimit();
  }
  function spendCollection() {
    if (--collectionWork < 0) throw new ComparisonLimit();
  }
  function indexProse() {
    tokenIndex = new Map();
    wrapIndex = new Map();
    let paragraph = [];
    function indexParagraph() {
      if (paragraph.length > 1) {
        const words = paragraph.flatMap(row => row.words);
        const base = paragraph[0].offset;
        let offset = 0;
        for (const row of paragraph) {
          const lineEnd = offset + row.words.length;
          for (; offset < lineEnd; offset++) {
            const word = words[offset];
            if (!wrapIndex.has(word)) wrapIndex.set(word, []);
            wrapIndex.get(word).push({ words, offset, lineEnd, base });
          }
        }
      }
      paragraph = [];
    }
    for (const line of text.split("\n")) {
      spend();
      if (!proseLine(line)) {
        indexParagraph();
        continue;
      }
      const words = proseTokens(line, spend);
      const row = { line, words, offset: tokenRows.length };
      exactProse.set(line, (exactProse.get(line) ?? 0) + 1);
      paragraph.push(row);
      for (let i = 0; i < words.length; i++) tokenRows.push(row);
      for (const token of new Set(words)) {
        if (!tokenIndex.has(token)) tokenIndex.set(token, []);
        tokenIndex.get(token).push(row);
      }
    }
    indexParagraph();
  }

  function matchProse(savedBytes) {
    if (!tokenIndex) indexProse();
    const saved = new Map();
    for (const line of savedBytes.toString("utf8").split("\n")) {
      spend();
      if (proseLine(line)) saved.set(line, (saved.get(line) ?? 0) + 1);
    }
    const occupied = new Uint8Array(tokenRows.length);
    const usedRows = new Map();
    const usedLines = new Map();
    const surplus = line => exactProse.get(line) - (saved.get(line) ?? 0);
    function available(positions) {
      // Only surplus exact lines can lend words. Which copies are used can
      // vary with the reflow, but enough whole copies must remain available.
      const touched = new Set();
      const borrowed = new Map();
      for (const position of positions) {
        spend();
        if (occupied[position]) return false;
        const row = tokenRows[position];
        if (usedRows.has(row) || touched.has(row)) continue;
        touched.add(row);
        const count = (borrowed.get(row.line) ?? 0) + 1;
        if ((usedLines.get(row.line) ?? 0) + count > surplus(row.line)) return false;
        borrowed.set(row.line, count);
      }
      return true;
    }
    function occupy(positions, direction) {
      spend(positions.length);
      for (const position of positions) {
        const row = tokenRows[position];
        const used = usedRows.get(row) ?? 0;
        const next = used + direction;
        occupied[position] = Number(direction > 0);
        if (next) usedRows.set(row, next);
        else usedRows.delete(row);
        if (!used || !next) usedLines.set(row.line, (usedLines.get(row.line) ?? 0) + direction);
      }
    }
    function* candidates(words) {
      for (const row of tokenIndex.get(words[0]) ?? []) {
        spend();
        if (!usedRows.has(row) && (usedLines.get(row.line) ?? 0) >= surplus(row.line)) continue;
        // Enumerate subsequences within an enriched line. Each position can
        // supply one word, even if several saved lines contain that word.
        const latest = new Array(words.length);
        let unmatched = words.length;
        for (let i = row.words.length - 1; i >= 0 && unmatched; i--) {
          spend();
          if (!occupied[row.offset + i] && row.words[i] === words[unmatched - 1]) latest[--unmatched] = i;
        }
        if (unmatched) continue;
        const positions = [];
        let offset = 0;
        while (true) {
          spend();
          if (offset > latest[positions.length]) {
            if (!positions.length) break;
            offset = positions.pop() - row.offset + 1;
            continue;
          }
          if (!occupied[row.offset + offset] && row.words[offset] === words[positions.length]) {
            positions.push(row.offset + offset);
            if (positions.length === words.length) {
              yield [...positions];
              positions.pop();
            }
          }
          offset++;
        }
      }
      // A soft wrap must cross a physical line ending in one paragraph.
      for (const span of wrapIndex.get(words[0]) ?? []) {
        spend();
        if (span.offset + words.length <= span.lineEnd || span.offset + words.length > span.words.length) continue;
        if (!words.every((word, i) => { spend(); return word === span.words[span.offset + i]; })) continue;
        const positions = words.map((_, i) => span.base + span.offset + i);
        if (available(positions)) yield positions;
      }
    }
    const claims = [];
    function add(words) {
      const first = candidates(words).next().value;
      if (first) {
        occupy(first, 1);
        claims.push({ words, positions: first });
        return true;
      }
      if (!claims.length || !tokenIndex.has(words[0])) return false;
      // Try a different allocation before declaring a contended occurrence
      // missing. Restore the earlier allocation if all claims cannot fit.
      for (const claim of claims) occupy(claim.positions, -1);
      if (candidates(words).next().done) {
        for (const claim of claims) occupy(claim.positions, 1);
        return false;
      }
      if (claims.length >= 512) throw new ComparisonLimit();
      const requests = [...claims.map(claim => claim.words), words];
      const alternative = [];
      function assign(index) {
        if (index === requests.length) return true;
        for (const positions of candidates(requests[index])) {
          occupy(positions, 1);
          alternative.push({ words: requests[index], positions });
          if (assign(index + 1)) return true;
          alternative.pop();
          occupy(positions, -1);
        }
        return false;
      }
      if (assign(0)) {
        claims.splice(0, claims.length, ...alternative);
        return true;
      }
      for (const claim of claims) occupy(claim.positions, 1);
      return false;
    }

    const counts = new Map();
    for (const [line, count] of saved) {
      const needed = count - (exactProse.get(line) ?? 0);
      if (needed <= 0) continue;
      const words = proseTokens(line, spend);
      let matched = 0;
      while (matched < needed && add(words)) matched++;
      counts.set(line, matched);
    }
    return counts;
  }
  return (key, savedBytes) => {
    const line = Buffer.from(key, "latin1").toString("utf8").replace(/\n$/, "");
    const property = propertyRow(line);
    if (!property && !proseLine(line)) return 0;
    if ((property ? collectionWork : work) < 0) return null;
    text ??= bytes.toString("utf8");
    try {
      if (property) {
        properties ??= propertyIndex(text);
        const { path, value } = property;
        const id = JSON.stringify(path);
        if (path.at(-1) === null && value && typeof value === "object") {
          if (!collectionCache.has(savedBytes)) collectionCache.set(savedBytes, {
            properties: propertyIndex(savedBytes.toString("utf8")), matches: new Map(),
          });
          const saved = collectionCache.get(savedBytes);
          if (!saved.matches.has(id)) saved.matches.set(id, extraCollectionMatches(
            saved.properties.get(id) ?? [], properties.get(id) ?? [], spendCollection));
          return saved.matches.get(id).get(JSON.stringify(value)) ?? 0;
        }
        if (Array.isArray(value) && !value.length) return Number(properties.has(JSON.stringify([...path, null])));
        if (value && typeof value === "object" && Object.keys(value).length === 0) {
          const prefix = id.slice(0, -1) + ",";
          return Number([...properties.keys()].some(key => key.startsWith(prefix)));
        }
        return 0;
      }
      if (!proseCache.has(savedBytes)) proseCache.set(savedBytes, matchProse(savedBytes));
      return proseCache.get(savedBytes).get(line) ?? 0;
    } catch (error) {
      if (!(error instanceof ComparisonLimit)) throw error;
      return null;
    }
  };
}

function incompleteYaml(bytes) {
  return bytes.subarray(0, OPAQUE.length).equals(Buffer.from(OPAQUE));
}

function isPropertyLine(line) {
  return line.startsWith(MARK + "[") || line.startsWith(MARK + "YAML ") || line.startsWith(OPAQUE);
}

function yamlProjection(bytes) {
  let offset = 0;
  while (offset < bytes.length && bytes[offset] === 0) {
    const end = bytes.indexOf(10, offset) + 1;
    if (!end || !isPropertyLine(bytes.toString("utf8", offset, Math.min(end, offset + OPAQUE.length)))) break;
    offset = end;
  }
  return bytes.subarray(0, offset);
}

function contentLabel(line) {
  line = line.replaceAll(ESCAPED_LINK, "");
  if (!line.startsWith(MARK)) return line;
  if (line.startsWith(MARK + "code ")) return line.slice(6);
  if (line.startsWith(MARK + MARK) || !line.startsWith(MARK + "[")) return line.slice(1);
  // Path components are JSON strings, so embedded colons or key punctuation
  // cannot make two properties share an identity in the comparison.
  const match = PROPERTY.exec(line);
  if (!match) return line.slice(1);
  try {
    const path = JSON.parse(match[1]);
    return path.map(key => key === null ? "[]" : key).join(".") + ": " + line.slice(match[0].length);
  } catch {
    return line.slice(1);
  }
}

module.exports = { BREAK, contentBytes, contentLabel, incompleteYaml, isPropertyLine, managedFields, partialOccurrences, yamlProjection };
