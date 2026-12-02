const { isUtf8 } = require("node:buffer");
const { load, CORE_SCHEMA } = require("./vendor-yaml.cjs");

const DEFAULT_MANAGED = ["création", "modification"];
const HEADER_LIMIT = 256 * 1024;
const MARK = "\0";

function managedFields(fields = DEFAULT_MANAGED) {
  if (!Array.isArray(fields) || fields.some(key => typeof key !== "string" || !key.trim())) {
    throw new Error("Invalid managedDateFields");
  }
  return new Set(fields.map(key => key.normalize("NFC")));
}

function propertyLines(yaml, managed) {
  const values = load(yaml, { schema: CORE_SCHEMA });
  if (values == null) return "";
  if (typeof values !== "object" || Array.isArray(values)) throw new Error("Expected YAML properties");

  let remaining = 10_000;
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
    return typeof value === "string" ? value.normalize("NFC") : value;
  }
  function canonical(value, depth) {
    if (--remaining < 0 || depth > 64) throw new Error("YAML comparison limit");
    if (Array.isArray(value)) return value.map(item => canonical(item, depth + 1));
    if (value && typeof value === "object") {
      return Object.fromEntries(mapping(value).map(([key, item]) => [key, canonical(item, depth + 1)]));
    }
    if (typeof value === "number" && !Number.isFinite(value)) throw new Error("Nonfinite YAML collection value");
    return scalarValue(value);
  }
  function* leaves(value, path, depth) {
    if (--remaining < 0 || depth > 64) throw new Error("YAML comparison limit");
    if (Array.isArray(value) && value.length) {
      for (const item of value) {
        // Preserve the association of properties within each list item.
        yield MARK + JSON.stringify([...path, null]) + ": " + JSON.stringify(canonical(item, depth + 1)) + "\n";
      }
    } else if (value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length) {
      for (const [key, item] of mapping(value)) yield* leaves(item, [...path, key], depth + 1);
    } else {
      const scalar = scalarValue(value);
      // Preserve numeric .nan/.inf and distinguish them from YAML null.
      const literal = typeof scalar === "number" && !Number.isFinite(scalar) ? String(scalar) : JSON.stringify(scalar);
      yield MARK + JSON.stringify(path) + ": " + literal + "\n";
    }
  }

  return mapping(values).filter(([key]) => !managed.has(key))
    .flatMap(([key, value]) => [...leaves(value, [key], 0)]).sort().join("");
}

function contentBytes(bytes, managed) {
  if (!bytes.length) return bytes;
  // Retain buffers that already have canonical ASCII Markdown lines.
  const text = bytes.toString("utf8");
  if (!(text.startsWith("---\n") || /[\0\r\u0080-\uffff]|(?:^|\n)(?:[ \t\n]|[*+][ \t])|[ \t](?:\n|$)/.test(text)) &&
      bytes.at(-1) === 10) return bytes;
  if (!isUtf8(bytes)) return bytes;

  let body = text.replace(/\r\n?/g, "\n");
  let properties = "";
  const opener = /^\ufeff?---[ \t]*\n/.exec(body);
  if (opener) {
    const remainder = body.slice(opener[0].length);
    const end = /^(?:---|\.\.\.)[ \t]*(?:\n|$)/m.exec(remainder.slice(0, HEADER_LIMIT + 1));
    if (end && end.index <= HEADER_LIMIT) {
      const rawHeader = remainder.slice(0, end.index);
      try {
        properties = propertyLines(rawHeader, managed);
      } catch {
        // Keep invalid or ambiguous YAML byte-sensitive.
        properties = rawHeader.split("\n").map(line => MARK + "YAML " + JSON.stringify(line) + "\n").join("");
      }
      body = remainder.slice(end.index + end[0].length);
    }
  }
  const lines = body.normalize("NFC").split("\n").map(line => line.replace(/^[ \t]+|[ \t]+$/g, "").replace(/^[*+-][ \t]+/, "- ")).filter(Boolean);
  return Buffer.from(properties + lines.map(line => (line.startsWith(MARK) ? MARK : "") + line + "\n").join(""));
}

function contentLabel(line) {
  if (!line.startsWith(MARK)) return line;
  if (line.startsWith(MARK + MARK) || !line.startsWith(MARK + "[")) return line.slice(1);
  // Path components are JSON strings, so embedded colons or key punctuation
  // cannot make two properties share an identity in the comparison.
  const match = /^\0(\[(?:[^"\]]|"(?:\\.|[^"\\])*")*\]): /u.exec(line);
  if (!match) return line.slice(1);
  try {
    const path = JSON.parse(match[1]);
    return path.map(key => key === null ? "[]" : key).join(".") + ": " + line.slice(match[0].length);
  } catch {
    return line.slice(1);
  }
}

module.exports = { contentBytes, contentLabel, managedFields };
