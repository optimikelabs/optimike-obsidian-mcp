import path from "node:path";
import type { TargetExpression, TargetProgram } from "./headlessTargetBaseCompiler.js";

class Refusal extends Error {
  constructor(readonly feature: string) { super(feature); }
}
function refuse(feature: string): never { throw new Refusal(feature); }

type Atom = null | boolean | number | string | { kind: "date" | "prefix" | "embedded"; value: string }
  | { kind: "datetime"; value: string; source: string }
  | { kind: "link" | "wikilink"; target: string; spelling: string; display: string }
  | { kind: "file"; target: string };
type Value = Atom | Value[];
type Input = { file: string; properties: Readonly<Record<string, unknown>>; timeZone?: string };

// Callers must supply the complete, identity-checked Markdown inventory from
// the same snapshot. No filesystem reads or resolution outside this inventory.
// Supply a complete alias inventory to enable any negative link proof.
export function createTargetLinkResolver(files: readonly string[], aliases?: readonly string[]) {
  const aliasNames = aliases && new Set(aliases.map(fold));
  const identities = new Map<string, string[]>();
  const entries = new Set(files);
  for (const file of entries) {
    if (!safeMarkdownPath(file)) return refuse("link_inventory");
    const parts = file.split("/");
    for (let i = 0; i < parts.length; i++) {
      const suffix = parts.slice(i).join("/");
      const key = fold(suffix);
      const matches = identities.get(key) ?? [];
      matches.push(file);
      identities.set(key, matches);
    }
  }
  const resolve = (target: string, context: string, label?: string): Extract<Atom,{spelling:string}> => {
    if (!entries.has(context) || !target || target !== target.normalize("NFC") ||
        /[\[\]#|\\:\x00-\x1f]/u.test(target) || target.startsWith("/") || target.length > 512 ||
        label !== undefined && /[\[\]#|\x00-\x1f]/u.test(label)) return refuse("link_target");
    const markdown = target.endsWith(".md") ? target : target + ".md";
    const relative = /^\.{1,2}\//u.test(target);
    const candidate = relative ? path.posix.normalize(path.posix.join(path.posix.dirname(context), markdown)) : markdown;
    if (!safeMarkdownPath(candidate)) return refuse("link_target");
    const matches = identities.get(fold(candidate));
    if (matches?.length !== 1 || !(relative ? matches[0] === candidate : matches[0]!.endsWith("/" + candidate) || matches[0] === candidate)) {
      return refuse("link_unproven");
    }
    return { kind:"link", target:matches[0]!, spelling:target, display:"[[" + target + (label === undefined ? "" : "|" + label) + "]]" };
  };
  return Object.assign(resolve, {
    isAbsentSimpleName(target: string) {
      // Only a bare ASCII stem. Keep paths, anchors, accented spellings,
      // case collisions and ambiguous names under the regular resolver.
      const key = fold(target);
      return aliasNames !== undefined && /^[A-Za-z0-9][A-Za-z0-9 _-]{0,127}$/u.test(target) &&
        target === target.trim() && !aliasNames.has(key) && !identities.has(key + ".md");
    },
  });
}
function fold(s: string) { return s.normalize("NFC").toLowerCase(); }
function safeMarkdownPath(s: string) {
  return s.endsWith(".md") && s === s.normalize("NFC") && !/[|\\:\x00-\x1f\ufffd]/u.test(s) &&
    s.split("/").every(part => part && !part.startsWith(".") && !part.endsWith("."));
}
type ResolveLink = ReturnType<typeof createTargetLinkResolver>;

function plain(value: Value): string {
  if (typeof value !== "string") return refuse("value_string_required");
  return value;
}
function numeric(value: Value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/u.test(value) && Number.isFinite(Number(value))) return Number(value);
  return refuse("value_number_required");
}
function truth(value: Value): boolean {
  if (Array.isArray(value)) {
    if (!value.length) return refuse("value_truth_unproven");
    return true;
  }
  return Boolean(value);
}
function isLink(value: Value): value is Extract<Atom,{target:string}> {
  return value !== null && !Array.isArray(value) && typeof value === "object" && "target" in value;
}
function containsText(text: string, search: string) {
  function caseFold(value: string) {
    // Limit case folding to reversible, single-code-point pairs.
    const folded = Array.from(value, char => {
      const lower = char.toLowerCase(), upper = char.toUpperCase();
      if (Array.from(lower).length !== 1 || Array.from(upper).length !== 1 ||
          lower.toUpperCase() !== upper || upper.toLowerCase() !== lower) return refuse("case_fold_unproven");
      return lower;
    }).join("");
    if (value.toLowerCase() !== folded) return refuse("case_fold_unproven");
    return folded;
  }
  return search !== "" && caseFold(text).includes(caseFold(search));
}
function compare(left: Value, right: Value): number {
  if (typeof left === "string" && typeof right === "string") {
    if (!/^[\x20-\x7eÀ-ÖØ-öø-ÿ]*$/u.test(left) || !/^[\x20-\x7eÀ-ÖØ-öø-ÿ]*$/u.test(right)) {
      return refuse("value_order_unproven");
    }
    return left === right ? 0 : left < right ? -1 : 1;
  }
  const a = numeric(left), b = numeric(right);
  return a === b ? 0 : a < b ? -1 : 1;
}
function equal(left: Value, right: Value): boolean {
  if (Array.isArray(left) || Array.isArray(right)) {
    if (Array.isArray(left) && Array.isArray(right)) return refuse("value_equality_unproven");
    const list = Array.isArray(left) ? left : right as Value[];
    return list.length === 1 && equal(list[0]!, Array.isArray(left) ? right : left);
  }
  if (left === null || right === null) return left === right;
  if (typeof left === "object" && left.kind === "date" && typeof right === "string") {
    return equal(left,date(right));
  }
  if (typeof right === "object" && right.kind === "date" && typeof left === "string") {
    return equal(date(left),right);
  }
  if (isLink(left) && isLink(right)) return left.target === right.target;
  if (left === "" && typeof right === "object" && right.kind === "embedded" ||
      right === "" && typeof left === "object" && left.kind === "embedded") return false;
  if (typeof left === "object" || typeof right === "object") {
    if (typeof left !== "object" || typeof right !== "object" || left.kind !== right.kind) {
      return refuse("value_equality_unproven");
    }
    if (left.kind === "date" && right.kind === "date") return left.value === right.value;
    return refuse("value_equality_unproven");
  }
  if (typeof left === typeof right) return left === right;
  if (left === "" && typeof right === "number") return right === 0;
  if (right === "" && typeof left === "number") return left === 0;
  if (typeof left === "number" || typeof right === "number") return numeric(left) === numeric(right);
  return refuse("value_equality_unproven");
}
function literal(token: string): Value {
  if (token.startsWith("/")) {
    // Only an anchored literal prefix, with optional escaped slashes.
    const content = token.slice(2,-1);
    if (!/^(?:[\p{L}\p{M}\p{N} _-]|\\\/)+$/u.test(content)) return refuse("regex_unproven");
    return { kind:"prefix",value:content.replaceAll("\\/","/") };
  }
  if (token.startsWith("'")) {
    if (token.includes("\\")) return refuse("literal_escape");
    return token.slice(1,-1);
  }
  try {
    const value: unknown = JSON.parse(token);
    if (typeof value === "number" && !Number.isFinite(value)) return refuse("value_number_required");
    return value as Atom;
  } catch (error) {
    if (error instanceof Refusal) throw error;
    return refuse("literal_escape");
  }
}
function embeddedWikiTargets(value: string) {
  const pattern = /\[\[([A-Za-z0-9][A-Za-z0-9 _-]{0,127})\]\]/gu;
  const targets = [...value.matchAll(pattern)].map(match=>match[1]!);
  const rest = value.replace(pattern,"");
  if (targets.length && targets.length <= 256 && !/[\[\]<>\r\n]/u.test(rest)) return targets;
  return undefined;
}

function property(value: unknown, resolve: ResolveLink, file: string, timeZone: string | undefined, depth = 0): Value {
  if (depth > 8) return refuse("value_depth");
  if (value == null || typeof value === "boolean") return value ?? null;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (Array.isArray(value) && value.length <= 256) return value.map(item=>property(item,resolve,file,timeZone,depth+1));
  if (typeof value === "string" && value.length <= 4096) {
    const wikilink = /^\[\[([^|\]]+)(?:\|([^\]]*))?\]\]$/u.exec(value);
    if (wikilink) return { ...resolve(wikilink[1]!,file,wikilink[2]), kind:"wikilink" };
    if (/^\d{4}-\d{2}-\d{2}$/u.test(value)) return date(value);
    if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?$/u.test(value)) return localDateTime(value,timeZone);
    if (embeddedWikiTargets(value)) return { kind:"embedded", value };
    // Other date-like or link-like forms need separate evidence.
    if (!/[\[\]<>\r\n]/u.test(value) && !/^\d{4}-\d{2}-\d{2}/u.test(value)) return value;
  }
  return refuse("note_value_unproven");
}
function date(value: Value): Atom {
  if (value && !Array.isArray(value) && typeof value === "object" && value.kind === "date") return value;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) return refuse("date_value_unproven");
  const parsed = new Date(value + "T00:00:00.000Z");
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0,10) !== value) return refuse("date_value_unproven");
  return { kind:"date", value };
}
const civilFormatters = new Map<string, Intl.DateTimeFormat>();

function localDateTime(value: string, timeZone: string | undefined): Atom {
  if (timeZone !== "Europe/Paris" && timeZone !== "America/Los_Angeles") return refuse("datetime_zone_unproven");
  const normalized = value.replace(" ","T");
  const civil = normalized.length === 16 ? normalized + ":00" : normalized;
  const epoch = Date.parse(civil + "Z");
  if (!Number.isFinite(epoch) || new Date(epoch).toISOString().slice(0,19) !== civil) {
    return refuse("date_value_unproven");
  }
  let formatter = civilFormatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US",{timeZone,timeZoneName:"longOffset"});
    civilFormatters.set(timeZone,formatter);
  }
  const offset = (time: number) => {
    const name = formatter.formatToParts(time).find(part=>part.type==="timeZoneName")?.value;
    if (name === "GMT") return 0;
    const match = /^GMT([+-])(\d{2}):(\d{2})$/u.exec(name ?? "");
    if (!match) return refuse("datetime_zone_unproven");
    return (match[1] === "-" ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3])) * 60_000;
  };
  // These two zones have at most one transition in this window. A civil
  // time is admitted only if exactly one candidate instant maps back to it.
  const day = 86_400_000;
  const offsets = new Set([offset(epoch-day),offset(epoch+day)]);
  const matches = [...offsets].filter(candidate=>offset(epoch-candidate)===candidate);
  if (matches.length !== 1) return refuse("datetime_zone_unproven");
  return { kind:"datetime", value:civil, source:value };
}

function display(value: Value): string | null {
  if (value === null) return null;
  if (Array.isArray(value)) return refuse("formula_output_unproven");
  if (typeof value !== "object") return String(value);
  if (value.kind === "link" || value.kind === "wikilink") return value.display;
  if (value.kind === "file") return value.target;
  if (value.kind === "date" || value.kind === "datetime" || value.kind === "embedded") return value.value;
  return refuse("formula_output_unproven");
}

export function evaluateTargetRow(program: TargetProgram, input: Input, resolveLink: ResolveLink) {
  const folder = path.posix.dirname(input.file);
  const name = path.posix.basename(input.file, ".md");
  const cache = new Map<string, Value>();
  let budget = 8192;
  const noteValue = (key: string) => {
    const keys = Object.keys(input.properties).filter(name=>fold(name)===fold(key));
    if (keys.length > 1 || keys.length === 1 && keys[0] !== key) return refuse("note_key_unproven");
    return keys.length ? input.properties[key] : null;
  };
  const decode = (value: unknown) => property(value,resolveLink,input.file,input.timeZone);
  const formula = (key: string): Value => {
    if (cache.has(key)) return cache.get(key)!;
    const expression = program.formulas.get(key);
    if (!expression) return refuse("formula_missing");
    const value = evaluate(expression);
    cache.set(key,value);
    return value;
  };
  function evaluate(node: TargetExpression, depth = 0): Value {
    if (--budget < 0 || depth > 128) return refuse("evaluation_budget");
    const read = (child: TargetExpression) => evaluate(child,depth+1);
    switch (node.kind) {
      case "literal": return literal(node.token);
      case "reference":
        if (node.space === "formula") return formula(node.key);
        if (node.space === "note") return decode(noteValue(node.key));
        switch (node.key) {
          case "file": return { kind:"file", target:input.file };
          case "file.path": return input.file;
          case "file.name": return name;
          case "file.folder": return folder === "." ? "" : folder;
          default: return refuse("file_date_provenance");
        }
      case "unary": {
        const value = read(node.operand);
        if (node.operator === "!") return value === null ? null : !truth(value);
        return typeof value === "number" ? -value : refuse("value_negation_unproven");
      }
      case "binary": {
        const left = read(node.left);
        if (node.operator === "&&") return truth(left) && truth(read(node.right));
        if (node.operator === "||") return truth(left) || truth(read(node.right));
        const right = read(node.right);
        if (node.operator === "==" || node.operator === "!=") return equal(left,right) === (node.operator === "==");
        if (node.operator === ">") return compare(left,right) > 0;
        if (node.operator === ">=") return compare(left,right) >= 0;
        if (node.operator === "<") return compare(left,right) < 0;
        if (node.operator === "<=") return compare(left,right) <= 0;
        return refuse("operator_unproven");
      }
      case "index": {
        const value = read(node.receiver);
        if (!Array.isArray(value) || !value.length) return refuse("value_index_unproven");
        return value[0]!;
      }
      case "call": {
        const args = node.args;
        if (node.name === "if") return read(truth(read(args[0]!)) ? args[1]! : args[2]!);
        if (node.name === "and") return args.every(arg=>truth(read(arg)));
        if (node.name === "or") return args.some(arg=>truth(read(arg)));
        // A missing bare wikilink can be skipped only for native link
        // membership, never when projecting it or using it as another value.
        if (node.name === ".contains" && node.receiver?.kind === "reference" && node.receiver.space === "note") {
          const raw = noteValue(node.receiver.key);
          if (raw == null) return null;
          const argument = read(args[0]!);
          if (isLink(argument) && argument.kind === "link") {
            const embedded = typeof raw === "string" && raw.length <= 4096 ? embeddedWikiTargets(raw) : undefined;
            const values = embedded ? embedded.map(name=>"[["+name+"]]") : Array.isArray(raw) ? raw : [raw];
            if (values.length > 256) return refuse("note_value_unproven");
            if (embedded || Array.isArray(raw) || typeof raw === "string" && raw.startsWith("[[")) {
              let matched = false;
              for (const item of values) {
                const link = typeof item === "string" && /^\[\[([^|\]]+)(?:\|[^\]]*)?\]\]$/u.exec(item);
                if (link && resolveLink.isAbsentSimpleName(link[1]!)) continue;
                if (equal(decode(item),argument)) matched = true;
              }
              return matched;
            }
          }
        }
        // Native null receivers have no membership.
        const membershipReceiver = node.name === ".contains" && node.receiver ? read(node.receiver) : undefined;
        if (membershipReceiver === null) return null;
        const values = args.map(read);
        const first = values[0]!;
        if (node.name === "number") return numeric(first);
        if (node.name === "date") return date(first);
        if (node.name === "link") {
          const target = isLink(first) ? ("spelling" in first ? first.spelling : first.target) : plain(first);
          // A string passed to link() may use the Base's context. Relative
          // frontmatter links use the row's context, which is a different rule.
          if (/^\.{1,2}\//u.test(target)) return refuse("link_context_unproven");
          return resolveLink(target,input.file,values.length === 2 ? plain(values[1]!) : undefined);
        }
        if (node.name === ".inFolder") {
          if (node.receiver?.kind !== "reference" || node.receiver.space !== "file" || node.receiver.key !== "file") {
            return refuse("value_method_receiver");
          }
          const prefix = plain(first);
          if (!safeMarkdownPath(prefix+"/check.md")) return refuse("value_folder_unproven");
          return input.file.startsWith(prefix+"/");
        }
        if (!node.receiver) return refuse("value_method_receiver");
        // The native type name "array" never matches a property value.
        // Expression receivers still run, since their evaluation can fail.
        if (node.name === ".isType" && first === "array" &&
            node.receiver.kind === "reference" && node.receiver.space === "note") return false;
        const receiver = membershipReceiver === undefined ? read(node.receiver) : membershipReceiver;
        switch (node.name) {
          case ".contains":
            if (receiver !== null && !Array.isArray(receiver) && typeof receiver === "object" && receiver.kind === "embedded") {
              return containsText(receiver.value,plain(first));
            }
            return Array.isArray(receiver) ? receiver.some(item=>equal(item,first)) : containsText(plain(receiver),plain(first));
          case ".startsWith":
          case ".endsWith": {
            const search = plain(first);
            if (!search) return refuse("value_affix_unproven");
            const text = plain(receiver);
            return node.name === ".startsWith" ? text.startsWith(search) : text.endsWith(search);
          }
          case ".toString": return display(receiver) ?? refuse("value_string_required");
          case ".split": {
            const separator = plain(first);
            if (!separator) return refuse("value_split_unproven");
            return plain(receiver).split(separator);
          }
          case ".replace": {
            const text = plain(receiver);
            if (!first || Array.isArray(first) || typeof first !== "object" || first.kind !== "prefix") {
              return refuse("regex_unproven");
            }
            const replacement = plain(values[1]!);
            if (replacement.includes("$")) return refuse("regex_unproven");
            return text.startsWith(first.value) ? replacement + text.slice(first.value.length) : text;
          }
          case ".isType": {
            const kind = plain(first);
            if (kind === "array") return false;
            if (!["list","string","date"].includes(kind)) return refuse("value_type_unproven");
            if (kind === "list") return Array.isArray(receiver);
            if (kind === "string") return typeof receiver === "string" ||
              receiver !== null && !Array.isArray(receiver) && typeof receiver === "object" &&
              (receiver.kind === "wikilink" || receiver.kind === "embedded");
            return receiver !== null && !Array.isArray(receiver) && typeof receiver === "object" && (receiver.kind === "date" || receiver.kind === "datetime");
          }
          default: return refuse("value_method_unproven");
        }
      }
    }
  }
  try {
    if (program.selectionSurface !== "bridge-base-query") return refuse("selection_surface");
    if (!safeMarkdownPath(input.file)) return refuse("row_identity");
    if (!program.filters.every(filter=>truth(evaluate(filter)))) return { status:"excluded" as const };
    // Normalize the final Bridge value while preserving empty strings in expressions.
    const computed = Object.fromEntries([...program.formulas.keys()].map(key=>{
      const value = formula(key);
      const rendered = Array.isArray(value) ? value.map(item=>{
        if (item === null || Array.isArray(item)) return refuse("formula_output_unproven");
        if (typeof item === "object" && item.kind === "datetime") {
          if (item.source.includes(" ")) return refuse("formula_output_unproven");
          return item.source;
        }
        return display(item);
      }).join(", ") : display(value);
      return [key, rendered === "" ? null : rendered];
    }));
    return { status:"matched" as const, computed };
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    return { status:"refused" as const, feature:error.feature };
  }
}
