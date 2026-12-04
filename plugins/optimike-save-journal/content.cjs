const { isUtf8 } = require("node:buffer");
const { sha256 } = require("./paths.cjs");
const { load, CORE_SCHEMA } = require("./vendor-yaml.cjs");
const MarkdownIt = require("./vendor-markdown-it.cjs");

const DEFAULT_MANAGED = ["création", "modification"];
const HEADER_LIMIT = 2 * 1024 * 1024;
const MARK = "\0";
const OPAQUE = MARK + "opaque ";
const OPAQUE_BODY = MARK + "opaque-body ";
const BREAK = MARK + "break\n";
const MAX_CONTENT_WORK = 250_000;
// Block and inline tokens spent on one Markdown body. A 26,000-line note
// uses about 100,000. Tokens are released block by block, so the limit mainly
// bounds time: about one second for a 16 MiB version.
const MAX_MARKDOWN_TOKENS = 2_000_000;
class ComparisonLimit extends Error {}

function managedFields(fields = DEFAULT_MANAGED) {
  if (!Array.isArray(fields) || fields.some(key => typeof key !== "string" || !key.trim())) {
    throw new Error("Invalid managedDateFields");
  }
  return new Set(fields.map(key => key.normalize("NFC")));
}

function propertyLines(yaml, managed, keepManaged) {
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
  for (const [key, value] of mapping(values).filter(([key]) => keepManaged || !managed.has(key))) {
    for (const line of leaves(value, [key], 0)) {
      spendCharacters(line.length);
      lines.push(line);
    }
  }
  return lines.sort().join("");
}

// Above the YAML limit, the digest omits a line only when a linear scan proves
// that it is a top-level managed scalar outside any open quote, flow
// collection or block scalar, and that no indented line can continue it.
// Every other difference in an oversized header stays unknown.
function yamlLineState(line) {
  if (/^ *\t/.test(line)) return "open";
  const trimmed = line.trimStart();
  if (!trimmed || trimmed.startsWith("#")) return "closed";
  if (/^[?:%]/.test(trimmed)) return "open";
  let quote = "";
  let depth = 0;
  let end = line.length;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote === '"') {
      if (c === "\\") i++;
      else if (c === '"') quote = "";
    } else if (quote === "'") {
      if (c === "'") quote = "";
    } else if (c === "#" && (i === 0 || /\s/.test(line[i - 1]))) {
      end = i;
      break;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "[" || c === "{") depth++;
    else if (c === "]" || c === "}") depth--;
  }
  if (quote || depth) return "open";
  return /(?:^|[\s:-])[|>][0-9+-]*\s*$/.test(line.slice(0, end)) ? "block" : "closed";
}

const MANAGED_LINE = /^([^\s"'#:?\-[\]{},&*!|>%@`][^:#]*?|"[^"\\]*"|'[^']*')[ \t]*:[ \t]+(.*?)[ \t]*$/;
const SAFE_SCALAR = /^(?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|(?:[^\s\-?:,[\]{}#&*!|>'"%@`]|[-?:](?=[^\s,[\]{}]))(?:[^#:]|:(?=\S))*?)(?:[ \t]+#.*)?$/;

function managedLine(line, managed) {
  const match = MANAGED_LINE.exec(line);
  if (!match) return null;
  const key = (/^["']/.test(match[1]) ? match[1].slice(1, -1) : match[1]).normalize("NFC");
  return managed.has(key) && SAFE_SCALAR.test(match[2]) ? key : null;
}

function managedProperty(line) {
  // The line is a proven top-level scalar: read it alone, as the full parse would.
  try {
    const entries = Object.entries(load(line, { schema: CORE_SCHEMA }) ?? {});
    if (entries.length !== 1) return null;
    const [[key, value]] = entries;
    if (value !== null && typeof value === "object") return null;
    const scalar = typeof value === "string" ? value.normalize("NFC") : value;
    const literal = typeof scalar === "number" && !Number.isFinite(scalar) ? String(scalar) : JSON.stringify(scalar);
    return MARK + JSON.stringify([key.normalize("NFC")]) + ": " + literal + "\n";
  } catch {
    return null;
  }
}

function isManagedProperty(line, managed) {
  const row = propertyRow(line);
  return Boolean(row && row.path.length === 1 && managed.has(String(row.path[0]).normalize("NFC")));
}

function opaqueHeader(rawHeader, managed, keepManaged) {
  const lines = rawHeader.split("\n");
  const nextIndented = new Array(lines.length);
  let indented = false;
  for (let i = lines.length - 1; i >= 0; i--) {
    nextIndented[i] = indented;
    if (lines[i].trim()) indented = /^[ \t]/.test(lines[i]);
  }
  // A managed key written twice has no single value the full parse would
  // accept: its lines stay in the digest, so the header stays unknown.
  const scan = repeated => {
    const kept = [];
    const rows = [];
    const keys = new Map();
    let open = false;
    let blockIndent = -1;
    for (const [i, line] of lines.entries()) {
      if (open) {
        kept.push(line);
        continue;
      }
      const indent = /^ */.exec(line)[0].length;
      if (blockIndent >= 0 && (!line.trim() || indent > blockIndent)) {
        kept.push(line);
        continue;
      }
      blockIndent = -1;
      const key = nextIndented[i] ? null : managedLine(line, managed);
      if (key !== null && !repeated.has(key)) {
        // Managed dates leave the digest. The loss judge reads them one by one,
        // so only their normal update is excused (owner decision 8a of 04/12).
        const row = keepManaged ? managedProperty(line) : "";
        if (row !== null) {
          keys.set(key, (keys.get(key) ?? 0) + 1);
          if (row) rows.push(row);
          continue;
        }
      }
      kept.push(line);
      const state = yamlLineState(line);
      if (state === "open") open = true;
      else if (state === "block") blockIndent = indent;
    }
    return { kept, rows, keys };
  };
  let result = scan(new Set());
  const repeated = new Set([...result.keys].filter(([, count]) => count > 1).map(([key]) => key));
  if (repeated.size) result = scan(repeated);
  return OPAQUE + sha256(result.kept.join("\n")) + "\n" + result.rows.sort().join("");
}

// The Markdown body is projected from markdown-it tokens. Each projected line
// is one comparison unit: prose lines keep their words and atomic links,
// while code lines, code languages, headings, table rows, HTML and rules carry
// a MARK prefix and compare exactly. An active link or embed is wrapped
// between ATOM and ATOM_END, so literal link text in code or a comment never
// matches it. A paragraph that starts a list item or quote begins with a
// CONTAINER marker and, as before, compares exactly.
const markdown = MarkdownIt({ html: true, linkify: false, typographer: false });
// Comparison needs the structure even for links that a renderer would refuse.
markdown.validateLink = () => true;
const WIKILINK = /!?\[\[[^\]\n]+\]\]/y;
markdown.inline.ruler.before("link", "obsidian_wikilink", (state, silent) => {
  WIKILINK.lastIndex = state.pos;
  const match = WIKILINK.exec(state.src);
  if (!match || state.pos + match[0].length > state.posMax) return false;
  if (!silent) state.push("wikilink", "", 0).content = match[0];
  state.pos += match[0].length;
  return true;
});
// An Obsidian comment runs to the next %% outside code. If it is not closed in
// this inline block, it continues across the following blocks.
markdown.inline.ruler.before("link", "obsidian_comment", (state, silent) => {
  const start = state.pos;
  if (state.src.charCodeAt(start) !== 0x25 || state.src.charCodeAt(start + 1) !== 0x25) return false;
  const close = state.src.indexOf("%%", start + 2);
  const closed = close !== -1 && close + 2 <= state.posMax;
  if (!silent) {
    const token = state.push(closed ? "obsidian_comment" : "obsidian_comment_open", "", 0);
    token.content = state.src.slice(start + 2, closed ? close : state.posMax);
  }
  state.pos = closed ? close + 2 : state.posMax;
  return true;
});
// A link reference definition renders nothing itself: the links that use it
// carry its destination. Obsidian renders a footnote definition, which
// CommonMark would read as a reference, so it stays a paragraph.
const referenceRule = markdown.block.ruler.__rules__.find(rule => rule.name === "reference").fn;
markdown.block.ruler.at("reference", (state, startLine, endLine, silent) => {
  const start = state.bMarks[startLine] + state.tShift[startLine];
  if (state.src.startsWith("[^", start)) return false;
  return referenceRule(state, startLine, endLine, silent);
});

// Projection consumes the tokens of each block as soon as its rule finishes,
// so memory holds the open containers rather than the whole note. The list
// rule later marks tight paragraphs by index: a projection ignores that flag.
const FLUSH = Symbol("flush");
for (const rule of [...markdown.block.ruler.__rules__]) {
  const fn = rule.fn;
  markdown.block.ruler.at(rule.name, (state, startLine, endLine, silent) => {
    const matched = fn(state, startLine, endLine, silent);
    if (matched && !silent) state.env[FLUSH]?.();
    return matched;
  }, { alt: rule.alt });
}

const COMMENT = MARK + "comment ";
const CONTAINER = "\u0001";
const ATOM = "\u0002";
const ATOM_END = "\u0003";
const ATOMIC = "[" + CONTAINER + ATOM + "][^" + ATOM_END + "]*" + ATOM_END;
const clean = text => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "\ufffd");
const prose = text => clean(text).replace(/[ \t\u00a0\u202f]+/g, " ");
const unit = line => {
  line = line.trim();
  return /[^\0-\x7f]/.test(line) ? line.normalize("NFC") : line;
};

function destination(href, title) {
  return prose(markdown.normalizeLinkText(href ?? "")) + (title ? ' "' + prose(title) + '"' : "");
}

function inlineLines(content, context) {
  const lines = [""];
  let link = null;
  const add = text => {
    if (link) link.text += text;
    else lines[lines.length - 1] += text;
  };
  const literal = text => {
    const parts = clean(text).split("\n");
    add(parts[0]);
    for (const part of parts.slice(1)) {
      if (link) link.text += " " + part;
      else lines.push(part);
    }
  };
  const atom = text => add(link ? text : ATOM + text + ATOM_END);
  // A line inside an Obsidian comment is no longer read: it never matches the
  // saved line it hides, even when its characters are unchanged.
  // Text after a closing %% is read again: it starts its own line rather than
  // joining the hidden comment line. Text before an opening %% keeps its line,
  // and the comment takes its own lines after it.
  const comment = (text, closed) => {
    const parts = clean(text).split("\n");
    let hidden = false;
    parts.forEach((part, i) => {
      if (link) link.text += (i ? " " : "") + part;
      else {
        if (i === 0 && !lines.at(-1)) lines.pop();
        lines.push(COMMENT + part);
        hidden = true;
      }
    });
    if (closed && hidden) lines.push("");
  };
  let source = content;
  if (context.comment) {
    const close = content.indexOf("%%");
    if (close === -1) {
      comment(content);
      return lines;
    }
    comment(content.slice(0, close + 2), true);
    context.comment = false;
    source = content.slice(close + 2);
  }
  const children = [];
  context.reading?.(true);
  try { markdown.inline.parse(source, markdown, context.env, children); }
  finally { context.reading?.(false); }
  context.spend(children.length);
  for (const token of children) {
    switch (token.type) {
      case "softbreak":
      case "hardbreak":
        if (link) link.text += " ";
        else lines.push("");
        break;
      case "code_inline": add("`" + clean(token.content) + "`"); break;
      case "em_open": case "em_close": add("*"); break;
      case "strong_open": case "strong_close": add("**"); break;
      case "s_open": case "s_close": add("~~"); break;
      case "html_inline": literal(token.content); break;
      case "link_open":
        link = { text: "", href: token.attrGet("href"), title: token.attrGet("title") };
        break;
      case "link_close": {
        const { text, href, title } = link;
        link = null;
        atom("[" + text + "](" + destination(href, title) + ")");
        break;
      }
      case "image": atom("![" + prose(token.content) + "](" + destination(token.attrGet("src"), token.attrGet("title")) + ")"); break;
      case "wikilink": atom(clean(token.content)); break;
      case "obsidian_comment": comment("%%" + token.content + "%%", true); break;
      case "obsidian_comment_open":
        comment("%%" + token.content);
        context.comment = true;
        break;
      default: add(prose(token.content ?? ""));
    }
  }
  return lines;
}

const BLOCK_ENDS = new Set([
  "paragraph_close", "heading_close", "blockquote_close", "list_item_close", "table_close",
  "fence", "code_block", "html_block", "hr",
]);

function tokenizeBlocks(body, env, spend, project) {
  const state = new markdown.block.State(body, markdown, env, []);
  const push = state.push;
  state.push = function (...args) {
    spend(1);
    return push.apply(this, args);
  };
  env[FLUSH] = () => {
    for (const token of state.tokens) project(token);
    state.tokens.length = 0;
  };
  markdown.block.tokenize(state, state.line, state.lineMax);
  env[FLUSH]();
}

function markdownLines(body) {
  // A definition that no link reads renders nothing, yet holds text the person wrote: it stays a
  // line of the version (M2-v4). Only inline parsing marks a definition as read.
  const definitions = {};
  const read = new Set();
  let reading = false;
  const env = { references: new Proxy(definitions, {
    get(target, key) {
      if (reading && typeof key === "string" && Object.hasOwn(target, key)) read.add(key);
      return target[key];
    },
  }) };
  const budget = () => {
    let remaining = MAX_MARKDOWN_TOKENS;
    return amount => {
      remaining -= amount;
      if (remaining < 0) throw new ComparisonLimit();
    };
  };
  // A reference definition also applies to the links above it. Every
  // definition contains "]:", and a first pass collects them all.
  if (body.includes("]:")) tokenizeBlocks(body, env, budget(), () => {});
  const context = { env, comment: false, spend: budget(), reading: value => { reading = value; } };

  const lines = [];
  const containers = [];
  const lists = [];
  let heading = 0;
  let row = null;
  const emit = line => {
    if (line) lines.push(line + "\n");
  };
  const consume = () => {
    for (const container of containers) container.pending = false;
  };
  const prefix = () => {
    let result = "";
    for (const container of containers) {
      if (container.quote) result += CONTAINER + ">" + ATOM_END + " ";
      else if (container.pending) result += CONTAINER + container.marker + ATOM_END + " ";
      container.pending = false;
    }
    return result;
  };
  // An open Obsidian comment also hides code, HTML and rules, up to the line
  // that closes it: those lines are comment lines, never the saved block.
  const literalBlock = (kind, content) => {
    const rows = content.split("\n");
    if (rows.at(-1) === "") rows.pop();
    for (const text of rows) {
      if (!context.comment) lines.push(MARK + kind + text + "\n");
      else {
        lines.push(COMMENT + clean(text) + "\n");
        // Each %% closes or opens again: only an odd count leaves the comment closed.
        if ((text.split("%%").length - 1) % 2) context.comment = false;
      }
    }
  };
  const project = token => {
    switch (token.type) {
      case "blockquote_open": containers.push({ quote: true }); break;
      case "blockquote_close": containers.pop(); break;
      case "bullet_list_open": lists.push("-"); break;
      case "ordered_list_open": lists.push("1."); break;
      case "bullet_list_close": case "ordered_list_close": lists.pop(); break;
      case "list_item_open": containers.push({ marker: lists.at(-1), pending: true }); break;
      case "list_item_close": {
        const item = containers.pop();
        if (item.pending) emit(CONTAINER + item.marker + ATOM_END);
        break;
      }
      case "heading_open": consume(); heading = Number(token.tag.slice(1)); break;
      case "tr_open": row = []; break;
      case "tr_close": emit(MARK + "row |" + row.join("|") + "|"); row = null; break;
      case "table_open": consume(); break;
      case "inline": {
        const text = inlineLines(token.content, context);
        if (row) row.push(unit(text.join(" ")).replaceAll("|", "\\|"));
        else if (heading) emit(MARK + "h" + heading + " " + unit(text.join(" ")));
        else {
          // A list or quote marker belongs to the first line read, not to a hidden comment.
          const start = prefix();
          const first = Math.max(0, text.findIndex(line => line.trim() && !line.startsWith(COMMENT)));
          text.forEach((line, i) => emit(i === first ? unit(start + unit(line)) : unit(line)));
        }
        break;
      }
      case "fence":
      case "code_block":
        consume();
        if (lines.length && lines.at(-1) !== BREAK) lines.push(BREAK);
        if (token.type === "fence" && token.info.trim()) {
          emit(context.comment ? COMMENT + clean(token.markup + token.info) : MARK + "info " + unit(clean(token.info)));
        }
        literalBlock("code ", token.content);
        break;
      case "html_block":
        consume();
        literalBlock("html ", token.content.replace(/[ \t]+$/gm, ""));
        break;
      case "hr": consume(); emit(context.comment ? COMMENT + clean(token.markup) : MARK + "hr"); break;
    }
    if (BLOCK_ENDS.has(token.type) && lines.at(-1) !== BREAK) lines.push(BREAK);
    if (token.type === "heading_close") heading = 0;
  };
  tokenizeBlocks(body, env, context.spend, project);
  for (const [label, { href, title }] of Object.entries(definitions)) {
    if (!read.has(label)) emit(MARK + "definition " + JSON.stringify([label, href, title]));
  }
  return lines;
}

function contentBytes(bytes, managed, keepManaged = false) {
  if (!bytes.length || !isUtf8(bytes)) return bytes;
  let body = bytes.toString("utf8").replace(/\r\n?/g, "\n");
  let properties = "";
  const opener = /^\ufeff?---[ \t]*\n/.exec(body);
  if (opener) {
    const remainder = body.slice(opener[0].length);
    const end = /^(?:---|\.\.\.)[ \t]*(?:\n|$)/m.exec(remainder);
    if (end) {
      const rawHeader = remainder.slice(0, end.index);
      try {
        if (Buffer.byteLength(rawHeader) > HEADER_LIMIT) throw new ComparisonLimit();
        properties = propertyLines(rawHeader, managed, keepManaged) + rawHeader.split("\n")
          .filter(line => /^\s*#/.test(line)).map(line => MARK + "YAML comment " + JSON.stringify(line.trim()) + "\n").join("");
      } catch (error) {
        // A resource limit leaves YAML unknown. Invalid YAML still has
        // literal content that can be compared line by line.
        properties = error instanceof ComparisonLimit ? opaqueHeader(rawHeader, managed, keepManaged) :
          rawHeader.split("\n").map(line => MARK + "YAML " + JSON.stringify(line) + "\n").join("");
      }
      body = remainder.slice(end.index + end[0].length);
    }
  }
  body = body.replace(/^\ufeff/, "").replaceAll("\0", "\ufffd");
  let lines;
  try {
    lines = markdownLines(body);
  } catch (error) {
    if (!(error instanceof ComparisonLimit)) throw error;
    // The body exceeded the structure budget. Its exact digest still shows
    // whether it changed, and a changed body is reported as unverifiable.
    lines = [OPAQUE_BODY + sha256(body) + "\n"];
  }
  return Buffer.from(properties + lines.join(""));
}

const PROPERTY = /^\0(\[(?:[^"\]]|"(?:\\.|[^"\\])*")*\]): /u;

function proseTokens(text, spend) {
  const pattern = new RegExp(ATOMIC + "|[\\p{L}\\p{M}\\p{N}_]+|[^\\s]", "gu");
  const words = [];
  for (const [word] of text.matchAll(pattern)) {
    spend();
    words.push(word);
  }
  return words;
}

function proseLine(text) {
  return Boolean(text) && !text.startsWith(MARK) && !text.startsWith(CONTAINER);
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

// A managed date field may only move forward to another valid date of the
// same kind (owner decision 8a of 04/12). Removal, a type change, free text,
// an impossible date or a step back stay a lost value. Kinds: a date, a local
// date-time and a date-time with an offset. Offsets and fractions of a second
// are part of the instant, so a step back hidden in either is still a step back.
const DATE_VALUE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:(Z)|([+-])(\d{2}):?(\d{2}))?)?$/;

function dateInstant(value) {
  // A number is a Unix timestamp only as a positive integer.
  if (typeof value === "number") return Number.isSafeInteger(value) && value > 0 ? { kind: "number", at: BigInt(value) } : null;
  if (typeof value !== "string") return null;
  const match = DATE_VALUE.exec(value.trim());
  if (!match) return null;
  const [year, month, day, hour = 0, minute = 0, second = 0] = match.slice(1, 7).map(part => Number(part ?? 0));
  const [, , , , time, , , fraction = "", utc, sign, offsetHours, offsetMinutes] = match;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day ||
    hour > 23 || minute > 59 || second > 59) return null;
  if (sign && (Number(offsetHours) > 23 || Number(offsetMinutes) > 59)) return null;
  const offset = sign ? (sign === "-" ? -1 : 1) * (Number(offsetHours) * 60 + Number(offsetMinutes)) : 0;
  const ms = Date.UTC(year, month - 1, day, hour, minute - offset, second);
  const at = BigInt(ms) * 1_000_000n + BigInt(fraction.padEnd(9, "0") || "0");
  return { kind: time === undefined ? "date" : utc || sign ? "date-time-offset" : "date-time", at };
}

function laterManagedDate(saved, current) {
  const before = dateInstant(saved), after = dateInstant(current);
  return Boolean(before && after && before.kind === after.kind && after.at >= before.at);
}

// An editor that displayed `displayed` and saves over `prior` steps no managed
// date back when each managed field of `prior` reads the same in `displayed`,
// or as one valid date of the same kind, equal or later (owner decision 8a).
function managedDatesKept(prior, displayed, managed) {
  const fields = bytes => {
    const found = new Map();
    for (const line of contentBytes(bytes, managed, true).toString("utf8").split("\n")) {
      const row = line.startsWith(MARK + "[") ? propertyRow(line) : null;
      const key = row && String(row.path[0]).normalize("NFC");
      if (!row || !managed.has(key)) continue;
      if (!found.has(key)) found.set(key, []);
      found.get(key).push(row);
    }
    return found;
  };
  const shown = fields(displayed);
  for (const [key, rows] of fields(prior)) {
    const next = shown.get(key) ?? [];
    const same = JSON.stringify(rows.map(row => [row.path, row.value]).sort()) ===
      JSON.stringify(next.map(row => [row.path, row.value]).sort());
    if (same) continue;
    if (rows.length !== 1 || next.length !== 1 || rows[0].path.length !== 1 || next[0].path.length !== 1 ||
        !laterManagedDate(rows[0].value, next[0].value)) return false;
  }
  return true;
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

function partialOccurrences(bytes, managed = new Set()) {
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
    // The saved paragraphs (between blank lines, headings and other blocks) of each prose line.
    const paragraphsOf = new Map();
    let paragraph = 0;
    for (const line of savedBytes.toString("utf8").split("\n")) {
      spend();
      if (!proseLine(line)) {
        paragraph++;
        continue;
      }
      saved.set(line, (saved.get(line) ?? 0) + 1);
      if (!paragraphsOf.has(line)) paragraphsOf.set(line, new Set());
      paragraphsOf.get(line).add(paragraph);
    }
    const occupied = new Uint8Array(tokenRows.length);
    const usedRows = new Map();
    const usedLines = new Map();
    const released = new Map();
    const surplus = line => exactProse.get(line) - (saved.get(line) ?? 0) + (released.get(line) ?? 0);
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
        // A reflow moves whole runs of words: a saved line reads as one
        // contiguous run within a line. Words of another saved line cannot
        // be interleaved into it. Each position supplies one word.
        for (let start = 0; start + words.length <= row.words.length; start++) {
          spend();
          let matched = 0;
          while (matched < words.length && !occupied[row.offset + start + matched] &&
              row.words[start + matched] === words[matched]) {
            spend();
            matched++;
          }
          if (matched === words.length) yield words.map((_, i) => row.offset + start + i);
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
    const lineOf = new Map();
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

    // A saved line still present verbatim keeps its copy. A reflow can leave
    // a short line equal to it while its own words moved into another line:
    // then the copy may lend its words, if the released line is matched too.
    function blockers(words) {
      const groups = new Map();
      const group = rows => {
        const lines = new Map();
        for (const row of new Set(rows)) {
          if (usedRows.has(row) || (usedLines.get(row.line) ?? 0) < surplus(row.line)) continue;
          lines.set(row.line, (lines.get(row.line) ?? 0) + 1);
        }
        const ok = lines.size && [...lines].every(([line, count]) =>
          (released.get(line) ?? 0) + count <= Math.min(saved.get(line) ?? 0, exactProse.get(line)));
        if (ok) groups.set(JSON.stringify([...lines].sort()), lines);
      };
      for (const row of tokenIndex.get(words[0]) ?? []) {
        let next = 0;
        for (const word of row.words) {
          spend();
          if (word === words[next] && ++next === words.length) break;
        }
        if (next === words.length) group([row]);
      }
      for (const span of wrapIndex.get(words[0]) ?? []) {
        spend();
        if (span.offset + words.length <= span.lineEnd || span.offset + words.length > span.words.length) continue;
        if (!words.every((word, i) => { spend(); return word === span.words[span.offset + i]; })) continue;
        group(words.map((_, i) => tokenRows[span.base + span.offset + i]));
      }
      return groups.values();
    }
    // A release lends a saved line's exact copy only if that line is read
    // again elsewhere. Read only inside an enriched line, it lent nothing.
    const releases = [];
    function addReleasing(words) {
      if (add(words)) return true;
      for (const lines of blockers(words)) {
        const before = claims.slice();
        const releasedBefore = new Map(released);
        for (const [line, count] of lines) released.set(line, (released.get(line) ?? 0) + count);
        const ok = [...lines].every(([line, count]) => {
          const own = proseTokens(line, spend);
          lineOf.set(own, line);
          for (let i = 0; i < count; i++) if (!add(own)) return false;
          return true;
        });
        if (ok && add(words)) {
          // A claim keeps its index when add reallocates (claims keep their order) and when
          // a later attempt rolls back (only newer claims go). The borrower's claim is the
          // last one; the lent line's own readings are the ones added just before it.
          const claim = claims.length - 1;
          releases.push({ borrower: lineOf.get(words), claim,
            own: Array.from({ length: claim - before.length }, (_, i) => before.length + i) });
          return true;
        }
        for (const claim of claims) occupy(claim.positions, -1);
        claims.splice(0, claims.length, ...before);
        for (const claim of claims) occupy(claim.positions, 1);
        released.clear();
        for (const [line, count] of releasedBefore) released.set(line, count);
      }
      return false;
    }

    const counts = new Map();
    for (const [line, count] of saved) {
      const needed = count - (exactProse.get(line) ?? 0);
      if (needed <= 0) continue;
      const words = proseTokens(line, spend);
      lineOf.set(words, line);
      let matched = 0;
      while (matched < needed && addReleasing(words)) matched++;
      counts.set(line, matched);
    }
    // A reflow only moves saved words. A line that also holds words no saved
    // line claims has words added inside it: the saved lines read there have
    // their value replaced, even if all their characters are still present.
    const enriched = new Set();
    for (const claim of claims) for (const position of claim.positions) {
      const row = tokenRows[position];
      if (enriched.has(row)) continue;
      for (let i = 0; i < row.words.length; i++) {
        spend();
        if (!occupied[row.offset + i]) {
          enriched.add(row);
          break;
        }
      }
    }
    // A reflow moves words within one paragraph. A line that reads saved lines no saved paragraph
    // held together merged them across a blank line, a heading or another block (I2-v4): their
    // value is replaced, even if all their words are still present.
    const linesIn = new Map();
    for (const claim of claims) for (const position of claim.positions) {
      spend();
      const row = tokenRows[position];
      if (!linesIn.has(row)) linesIn.set(row, new Set());
      linesIn.get(row).add(lineOf.get(claim.words));
    }
    for (const [row, lines] of linesIn) {
      if (lines.size < 2 || enriched.has(row)) continue;
      let shared;
      for (const line of lines) {
        spend(lines.size);
        const own = paragraphsOf.get(line) ?? new Set();
        shared = new Set(shared ? [...shared].filter(at => own.has(at)) : own);
      }
      if (!shared.size) enriched.add(row);
    }
    const inEnriched = claim => claim.positions.some(position => enriched.has(tokenRows[position]));
    // Each counted match is discounted at most once. A match that borrowed a copy is one
    // match with its release: it is unfaithful if its own claim or a reading of the lent line
    // sits in an enriched line. A lent line's readings were never counted for that line.
    const lending = new Set(releases.flatMap(release => [release.claim, ...release.own]));
    claims.forEach((claim, index) => {
      if (lending.has(index) || !inEnriched(claim)) return;
      const line = lineOf.get(claim.words);
      counts.set(line, (counts.get(line) ?? 0) - 1);
    });
    for (const { borrower, claim, own } of releases) {
      if ([claim, ...own].some(index => inEnriched(claims[index]))) {
        counts.set(borrower, (counts.get(borrower) ?? 0) - 1);
      }
    }
    // A count is a number of copies: never below zero.
    for (const [line, count] of counts) if (count < 0) counts.set(line, 0);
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
        if (path.length === 1 && managed.has(String(path[0]).normalize("NFC"))) {
          return Number((properties.get(id) ?? []).some(row => laterManagedDate(value, row.value)));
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

function bodyProjection(bytes) {
  return bytes.subarray(yamlProjection(bytes).length);
}

function incompleteBody(bytes) {
  return bodyProjection(bytes).subarray(0, OPAQUE_BODY.length).equals(Buffer.from(OPAQUE_BODY));
}

const LABELS = [
  [MARK + "code ", ""], [MARK + "html ", ""], [MARK + "row ", ""], [COMMENT, ""],
  [MARK + "info ", "```"], [MARK + "hr", "---"],
  ...[1, 2, 3, 4, 5, 6].map(level => [MARK + "h" + level + " ", "#".repeat(level) + " "]),
];

function contentLabel(line) {
  line = line.replace(/[\u0001-\u0003]/g, "");
  if (!line.startsWith(MARK)) return line;
  for (const [prefix, shown] of LABELS) if (line.startsWith(prefix)) return shown + line.slice(prefix.length);
  if (!line.startsWith(MARK + "[")) return line.slice(1);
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

module.exports = {
  BREAK, bodyProjection, contentBytes, contentLabel, incompleteBody, incompleteYaml, isManagedProperty, isPropertyLine,
  managedDatesKept, managedFields,
  partialOccurrences, yamlProjection,
};
