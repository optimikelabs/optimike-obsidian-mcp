// Independent Markdown judge and note generator for the journal tests.
// micromark with its GFM extension is a CommonMark implementation unrelated
// to the markdown-it parser used by the journal. Run `npm ci` at the
// repository root first: micromark and the mdast utilities are repository
// dependencies.
let judgeModules;
async function judge() {
  judgeModules ??= Promise.all([
    import("micromark"), import("micromark-extension-gfm"),
    import("mdast-util-from-markdown"), import("mdast-util-gfm"),
  ]).then(([{ micromark }, { gfm, gfmHtml }, { fromMarkdown }, { gfmFromMarkdown }]) => ({
    html: text => micromark(text, { allowDangerousHtml: true, extensions: [gfm()], htmlExtensions: [gfmHtml()] }),
    tree: text => fromMarkdown(text, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] }),
  }));
  return judgeModules;
}

// Two notes render alike if their HTML matches once whitespace outside
// <pre> collapses. Like the journal, the judge reads a nonbreaking space as a
// space.
function rendering({ html }, text) {
  return html(text).split(/(<pre>[\s\S]*?<\/pre>)/).map((part, i) =>
    i % 2 ? part : part.replace(/[\s\u00a0\u202f]+/g, " ")).join("").trim();
}

// Protected units in the judge's own syntax tree: words, link destinations
// (reference links through their definitions, and Obsidian wikilinks, which
// CommonMark reads as text), headings, code lines, code languages and table
// cells.
function protectedUnits({ tree }, text) {
  const units = new Map();
  const add = key => units.set(key, (units.get(key) ?? 0) + 1);
  const words = value => {
    for (const [word] of value.matchAll(/[\p{L}\p{M}\p{N}_]+/gu)) add("word " + word.normalize("NFC"));
  };
  const plain = node => node.value ?? (node.children ?? []).map(plain).join("");
  const root = tree(text);
  const definitions = new Map();
  const define = node => {
    if (node.type === "definition" && !definitions.has(node.identifier)) definitions.set(node.identifier, node.url);
    for (const child of node.children ?? []) define(child);
  };
  define(root);
  const visit = node => {
    switch (node.type) {
      case "text":
        words(node.value);
        for (const [link] of node.value.matchAll(/!?\[\[[^\]\n]+\]\]/g)) add("link " + link);
        break;
      case "inlineCode": case "html": words(node.value); break;
      case "link": case "image": add("link " + node.url); break;
      case "linkReference": case "imageReference":
        if (definitions.has(node.identifier)) add("link " + definitions.get(node.identifier));
        break;
      case "heading": add("heading " + node.depth + " " + plain(node).replace(/\s+/g, " ").trim()); break;
      case "tableCell": add("cell " + plain(node).replace(/\s+/g, " ").trim()); break;
      case "code":
        if (node.lang) add("language " + node.lang + (node.meta ? " " + node.meta : ""));
        for (const line of node.value.split("\n")) add("code " + line);
        return;
    }
    for (const child of node.children ?? []) visit(child);
  };
  visit(root);
  return units;
}

function lostUnits(modules, before, after) {
  const saved = protectedUnits(modules, before);
  const kept = protectedUnits(modules, after);
  return [...saved].filter(([key, count]) => (kept.get(key) ?? 0) < count).map(([key]) => key);
}

// A note model renders to Markdown in many equivalent ways. Typographic cases
// render one model twice; removal cases also delete one protected unit.
function random(seed) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
  const int = (min, max) => min + Math.floor(next() * (max - min + 1));
  const pick = list => list[int(0, list.length - 1)];
  return { next, int, pick, chance: p => next() < p };
}

const WORDS = ["alpha", "bravo", "charlie", "delta", "écho", "forêt", "golf", "hôtel", "kilo", "lima", "mike", "novembre",
  "oscar", "papa", "québec", "romeo", "sierra", "tango", "victor", "whisky", "café", "naïve", "rapport", "client",
  "décision", "budget", "équipe", "projet", "semaine", "réunion"];

function model(r) {
  let links = 0;
  const word = () => ({ kind: "word", text: r.pick(WORDS) + (r.chance(0.3) ? r.int(1, 99) : "") });
  const item = () => {
    const roll = r.next();
    if (roll < 0.55) return word();
    if (roll < 0.62) return { kind: "em", text: r.pick(WORDS) };
    if (roll < 0.68) return { kind: "strong", text: r.pick(WORDS) + " " + r.pick(WORDS) };
    if (roll < 0.75) return { kind: "code", text: r.pick(WORDS) + " " + r.pick(["()", "= 1", "x"]) };
    if (roll < 0.83) return { kind: "link", text: r.pick(WORDS) + " " + r.pick(WORDS), url: "cible-" + ++links + ".md" };
    if (roll < 0.9) return { kind: "wiki", target: "Note " + ++links, alias: r.chance(0.4) ? r.pick(WORDS) : null };
    if (roll < 0.93) return { kind: "auto", url: "https://example.org/" + ++links };
    if (roll < 0.96) return { kind: "entity" };
    return { kind: "word", text: r.pick(WORDS), punct: r.pick([",", ".", "!", ":"]) };
  };
  const items = (min, max) => Array.from({ length: r.int(min, max) }, item);
  const codeLine = () => r.pick(["", " ", "  ", "    ", "\t", "\t\t", "  \t"]) +
    r.pick(["if ok:", "print(1)", "x = [1, 2]", "return x", "# note", "agir()", "~~~", "```"]);
  const blocks = [];
  for (let n = r.int(2, 7), i = 0; i < n; i++) {
    const previous = blocks.at(-1)?.kind;
    const roll = r.next();
    if (roll < 0.3 || previous === "list") blocks.push({ kind: "paragraph", lines: Array.from({ length: r.int(1, 3) }, () => items(2, 6)) });
    else if (roll < 0.45) blocks.push({ kind: "heading", level: r.int(1, 6), items: items(1, 4) });
    else if (roll < 0.6) {
      blocks.push({ kind: "list", ordered: r.chance(0.4), start: r.int(1, 3), items: Array.from({ length: r.int(1, 4) }, () => items(1, 5)) });
    } else if (roll < 0.67) blocks.push({ kind: "quote", lines: Array.from({ length: r.int(1, 3) }, () => items(2, 5)) });
    else if (roll < 0.82) {
      const lines = Array.from({ length: r.int(1, 4) }, codeLine);
      blocks.push({ kind: "code", info: r.pick(["python", "js", ""]), lines, indentable: previous !== "list" && previous !== "quote" });
    } else if (roll < 0.95) {
      const columns = r.int(2, 3);
      const cell = () => Array.from({ length: r.int(1, 2) }, () => {
        const value = item();
        return value.kind === "entity" ? word() : value;
      });
      blocks.push({ kind: "table", align: Array.from({ length: columns }, () => r.pick(["", ":", "::", "-:"])),
        rows: Array.from({ length: r.int(2, 4) }, () => Array.from({ length: columns }, cell)) });
    } else blocks.push({ kind: "rule" });
  }
  return blocks;
}

// Render a model. Every choice below keeps the rendered HTML unchanged.
function markdown(blocks, r) {
  const definitions = [];
  const inline = (value, table) => {
    switch (value.kind) {
      case "word": {
        const punct = value.punct ? (value.punct === ":" ? r.pick([" :", "\u00a0:"]) : value.punct) : "";
        return value.text + (r.chance(0.2) && /[.!]$/.test(punct) ? "\\" : "") + punct;
      }
      case "em": return r.pick(["*", "_"]).replace(/./, c => c + value.text + c);
      case "strong": { const mark = r.pick(["**", "__"]); return mark + value.text + mark; }
      case "code": return r.chance(0.5) ? "`" + value.text + "`" : "`` " + value.text + " ``";
      case "link": {
        const style = r.int(0, 2);
        if (style === 0) return "[" + value.text + "](" + value.url + ")";
        if (style === 1) return "[" + value.text + "](<" + value.url + ">)";
        const label = "r" + (definitions.length + 1);
        definitions.push("[" + label + "]: " + value.url);
        return "[" + value.text + "][" + label + "]";
      }
      case "wiki": return "[[" + value.target + (value.alias ? (table ? "\\|" : "|") + value.alias : "") + "]]";
      case "auto": return r.chance(0.5) ? "<" + value.url + ">" : "[" + value.url + "](" + value.url + ")";
      case "entity": return r.chance(0.5) ? "&copy;" : "©";
      case "raw": return value.text;
    }
    throw new Error("Unknown inline " + value.kind);
  };
  const line = (values, table) => values.map(value => inline(value, table)).join(" ");
  const trailing = () => r.chance(0.2) ? " " : "";
  const out = [];
  for (const block of blocks) {
    switch (block.kind) {
      case "paragraph": {
        // Rewrap the words of the whole paragraph at random item boundaries.
        const all = block.lines.flat().map(value => inline(value, false));
        const lines = [[]];
        for (const piece of all) {
          if (lines.at(-1).length && r.chance(0.3)) lines.push([]);
          lines.at(-1).push(piece);
        }
        out.push(lines.map(words => words.join(" ") + trailing()).join("\n"));
        break;
      }
      case "heading": {
        const text = line(block.items, false);
        if (block.level <= 2 && r.chance(0.4)) out.push(text + "\n" + (block.level === 1 ? "=" : "-").repeat(r.int(2, 6)));
        else out.push("#".repeat(block.level) + " ".repeat(r.int(1, 3)) + text + (r.chance(0.3) ? " " + "#".repeat(r.int(1, 4)) : ""));
        break;
      }
      case "list": {
        const bullet = r.pick(["-", "*", "+"]);
        const delimiter = r.pick([".", ")"]);
        const same = r.chance(0.3);
        const space = " ".repeat(r.int(1, 3));
        out.push(block.items.map((values, i) =>
          (block.ordered ? (same && i ? block.start : block.start + i) + delimiter : bullet) + space + line(values, false)).join("\n"));
        break;
      }
      case "quote":
        out.push(block.lines.map((values, i) => (i && r.chance(0.4) ? "" : r.pick(["> ", ">"])) + line(values, false)).join("\n"));
        break;
      case "code": {
        if (!block.info && block.indentable && block.lines.every(text => text.trim()) && r.chance(0.3)) {
          out.push(block.lines.map(text => "    " + text).join("\n"));
          break;
        }
        // A content line that looks like a closing fence must stay shorter
        // than the chosen marker.
        const char = r.pick(["`", "~"]);
        const longest = Math.max(0, ...block.lines.map(text =>
          new RegExp("^ {0,3}(\\" + char + "{3,})[ \\t]*$").exec(text)?.[1].length ?? 0));
        const marker = char.repeat(Math.max(3, longest + 1) + r.int(0, 2));
        const shift = " ".repeat(r.int(0, 3));
        const info = block.info ? r.pick(["", " "]) + block.info : "";
        out.push([shift + marker + info, ...block.lines.map(text => shift + text), shift + marker].join("\n"));
        break;
      }
      case "table": {
        const outer = r.chance(0.7);
        const pad = () => " ".repeat(r.int(0, 3));
        const row = cells => (outer ? "|" : "") + cells.map(cell => pad() + cell + pad()).join("|") + (outer ? "|" : "");
        const separator = block.align.map(align => {
          const dashes = "-".repeat(r.int(3, 8));
          return align === ":" ? ":" + dashes : align === "::" ? ":" + dashes + ":" : align === "-:" ? dashes + ":" : dashes;
        });
        const [header, ...body] = block.rows.map(cells => cells.map(values => line(values, true)));
        out.push([row(header), row(separator), ...body.map(row)].join("\n"));
        break;
      }
      // A note that opens with --- starts YAML front matter in Obsidian.
      case "rule": out.push(r.pick(out.length ? ["***", "---", "___", "* * *", "- - -"] : ["***", "___", "* * *", "- - -"])); break;
      case "raw": out.push(block.text); break;
      default: throw new Error("Unknown block " + block.kind);
    }
  }
  if (definitions.length) out.push(definitions.join("\n"));
  return out.join("\n".repeat(r.int(1, 2) + 1)) + "\n";
}

// Each removal deletes one protected unit from a copy of the model.
const REMOVALS = {
  word(blocks, r) {
    const places = [];
    for (const block of blocks) {
      const lists = block.kind === "paragraph" || block.kind === "quote" ? block.lines : block.kind === "list" ? block.items :
        block.kind === "heading" ? [block.items] : block.kind === "table" ? block.rows.flat() : [];
      for (const values of lists) values.forEach((value, i) => {
        if (value.kind === "word" && values.length > 1) places.push([values, i]);
      });
    }
    if (!places.length) return false;
    const [values, i] = r.pick(places);
    values.splice(i, 1);
    return true;
  },
  link(blocks, r, how) {
    const places = [];
    for (const block of blocks) {
      const lists = block.kind === "paragraph" || block.kind === "quote" ? block.lines : block.kind === "list" ? block.items :
        block.kind === "heading" ? [block.items] : block.kind === "table" ? block.rows.flat() : [];
      for (const values of lists) values.forEach((value, i) => {
        if (["link", "wiki", "auto"].includes(value.kind)) places.push([values, i, block.kind === "table"]);
      });
    }
    if (!places.length) return false;
    const [values, i, table] = r.pick(places);
    const value = values[i];
    const source = value.kind === "link" ? "[" + value.text + "](" + value.url + ")" : value.kind === "auto" ? "<" + value.url + ">" :
      "[[" + value.target + (value.alias ? (table ? "\\|" : "|") + value.alias : "") + "]]";
    if (how === "text") values[i] = { kind: "raw", text: value.kind === "link" ? value.text : value.kind === "wiki" ? value.alias ?? value.target : "lien" };
    else if (how === "code") values[i] = { kind: "raw", text: "`" + source + "`" };
    else values[i] = { kind: "raw", text: "<!-- " + source + " -->" };
    return true;
  },
  codeLine(blocks, r) {
    const code = blocks.filter(block => block.kind === "code" && block.lines.length > 1);
    if (!code.length) return false;
    const block = r.pick(code);
    block.lines.splice(r.int(0, block.lines.length - 1), 1);
    return true;
  },
  language(blocks, r) {
    const code = blocks.filter(block => block.kind === "code" && block.info);
    if (!code.length) return false;
    r.pick(code).info = "";
    return true;
  },
  heading(blocks, r, how) {
    const headings = blocks.filter(block => block.kind === "heading");
    if (!headings.length) return false;
    const block = r.pick(headings);
    if (how === "nbsp") Object.assign(block, { kind: "raw", text: "#".repeat(block.level) + "\u00a0" + block.items.map(value => value.text ?? "x").join(" ") });
    else Object.assign(block, { kind: "paragraph", lines: [block.items] });
    return true;
  },
  tableRow(blocks, r) {
    const tables = blocks.filter(block => block.kind === "table" && block.rows.length > 2);
    if (!tables.length) return false;
    const block = r.pick(tables);
    block.rows.splice(r.int(1, block.rows.length - 1), 1);
    return true;
  },
  listItem(blocks, r) {
    const lists = blocks.filter(block => block.kind === "list" && block.items.length > 1);
    if (!lists.length) return false;
    const block = r.pick(lists);
    block.items.splice(r.int(1, block.items.length - 1), 1);
    return true;
  },
};
const REMOVAL_KINDS = [["word"], ["link", "text"], ["link", "code"], ["link", "comment"], ["codeLine"], ["language"],
  ["heading", "paragraph"], ["heading", "nbsp"], ["tableRow"], ["listItem"]];

module.exports = { judge, rendering, lostUnits, random, model, markdown, REMOVALS, REMOVAL_KINDS };
