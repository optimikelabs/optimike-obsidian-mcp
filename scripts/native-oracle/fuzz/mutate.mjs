import { spawnSync } from "node:child_process";
import { cp, copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { runReplay } from "../replay.mjs";

const linkFile = "services/obsidianRestAPI/vaultCache/markdownLinkReferences.js";
const frontmatterFile = "services/readMarkdownFrontmatter.js";
const inventoryFile = "services/obsidianRestAPI/vaultCache/service.js";
const selectorFile = "services/headlessBaseRowFilter.js";
const baseValues = "services/headlessBaseView.js";
const baseService = "services/localBasesService.js";

// One edit at a time in executable output. Each operator must match once.
const edits = [
  ["links", "drop-alias", linkFile, /\.\.\.\((?:displayText \? \{ displayText \}|label \? \{ displayText: label \}) : \{\}\),/u, ""],
  ["links", "flatten-property-path", linkFile, 'property: property + "." + key', "property"],
  ["links", "embed-as-link", linkFile, 'makeReference(embed ? "embed" : "link",', 'makeReference("link",'],
  ["links", "ignore-fragments", linkFile, 'let subpath = hash === -1 ? "" : target.slice(hash);', 'let subpath = "";'],
  ["links", "discard-inline-html-line", linkFile,
    /(?<=else if \(node\.type === "html"\) \{[\s\S]{0,300})spans\.push\(\{ start, end \}\);/u,
    'spans.push({ start, end: source.indexOf("\\n", end) < 0 ? source.length : source.indexOf("\\n", end) });'],
  ["frontmatter", "coerce-timestamps", frontmatterFile, "load(match[1], { schema: CORE_SCHEMA })", "load(match[1])"],
  ["frontmatter", "discard-object-values", frontmatterFile, "frontmatter: parsed, body",
    'frontmatter: Object.fromEntries(Object.entries(parsed).filter(([, value]) => !value || typeof value !== "object")), body'],
  ["frontmatter", "break-crlf", frontmatterFile, ".exec(content);", '.exec(content.split("\\r\\n")[0]);'],
  ["frontmatter", "break-bom", frontmatterFile, ".exec(content);", '.exec(content.startsWith(String.fromCharCode(65279)) ? "" : content);'],
  ["inventory", "skip-subfolders", inventoryFile, "markdownFiles.push(filePath);",
    'filePath.slice(1).includes("/") || markdownFiles.push(filePath);'],
  ["inventory", "include-hidden", inventoryFile,
    'if (!parts.some((part) => part.startsWith(".")))',
    'if (parts[0] === ".hidden" || !parts.some((part) => part.startsWith(".")))'],
  ["inventory", "case-sensitive-extension", inventoryFile,
    'if (!excluded && entry.name.toLowerCase().endsWith(".md"))', 'if (!excluded && entry.name.endsWith(".md"))'],
  ["inventory", "drop-empty-notes", inventoryFile, "markdownFiles.push(filePath);",
    '(await fs.stat(fullPath)).size > 0 && markdownFiles.push(filePath);'],
  ["selector", "invert-not", selectorFile, "return note => !predicates[0](note);", "return note => predicates[0](note);"],
  ["selector", "and-as-or", selectorFile, "return note => predicates.every(predicate => predicate(note));",
    "return note => predicates.some(predicate => predicate(note));"],
  ["selector", "or-as-and", selectorFile, "return note => predicates.some(predicate => predicate(note));",
    "return note => predicates.every(predicate => predicate(note));"],
  ["selector", "inequality-as-equality", selectorFile, 'operator === "==" ? actual === expected : actual !== expected',
    "actual === expected"],
  ["selector", "folder-prefix-without-boundary", selectorFile, 'note.startsWith(directory + "/")', "note.startsWith(directory)"],
  ["bases", "null-becomes-false", baseValues, /if \(left == null \|\| right == null\)\s+return null;/u, "if (left == null || right == null) return false;"],
  ["bases", "discard-if-error", baseValues, /if \(isFormulaError\(condition\)\)\s+return condition;/u, ""],
  ["bases", "discard-logical-error", baseValues, /(?<=function logical[\s\S]{0,180})if \(isFormulaError\(value\)\)\s+return value;/u, ""],
  ["bases", "negate-filter-error", baseValues, "return isFormulaError(value) ? value : !truth(value);", "return !truth(value);"],
  ["bases", "compare-link-fragments", baseValues, "return left.path === right.path;", "return left.path === right.path && left.raw === right.raw;"],
  ["bases", "keep-link-label", baseValues, "return linkValue(row, value.raw, display);", "return linkValue(row, value.toString(), display);"],
  ["bases", "reject-date-text", baseValues, "if (!a || !b)", 'if (!a || !b || typeof left === "string" || typeof right === "string")'],
  ["bases", "ignore-date-precision", baseValues, "if (!dayOnly(a) && !dayOnly(b))", "if (true)"],
  ["bases", "coerce-boolean-to-number", baseValues, 'if (typeof left === "number" || typeof right === "number")',
    'if (typeof left === "number" || typeof right === "number" || typeof left === "boolean" || typeof right === "boolean")'],
  ["bases", "parse-hex-as-hex", baseValues, "Number.parseFloat(value) : Number(value)", "Number(value) : Number(value)"],
  ["bases", "asc-sort-nulls-first", baseValues, "return Number(a == null) - Number(b == null);", "return direction * (Number(b == null) - Number(a == null));"],
  ["bases", "drop-attachments", baseService, "for (const [relative, diskPath] of inventory.paths) {",
    'for (const [relative, diskPath] of inventory.paths) { if (!relative.toLowerCase().endsWith(".md")) continue;'],
  ["bases", "case-sensitive-property", baseService, "const folded = key.toLowerCase();", "const folded = key;"],
  ["bases", "raw-folder-argument", baseValues, /const folder = normalizeVaultPathIdentity\(argument\.replace\([^\n]+\)\);/u,
    'const folder = argument.replace(/\\/$/u, "");'],
  ["bases", "flatten-list-columns", baseValues, "return value.map(serialize);", 'return { nativeValue: value.join(", ") };'],
  ["bases", "raw-object-columns", baseValues, "return JSON.parse(valueText(value));", "return value;"],
];

function patch(source, before, after) {
  const matches = typeof before === "string"
    ? source.split(before).length - 1
    : [...source.matchAll(new RegExp(before.source, before.flags + "g"))].length;
  return matches === 1 ? source.replace(before, () => after) : undefined;
}

function mutationFindings(row) {
  const { surface, scope, native, headless } = row;
  if (surface !== "markdown-inventory" && surface !== "base-row-selector") return [row];
  if (!Array.isArray(native) || !Array.isArray(headless)) return [row];

  const expected = new Set(native);
  const actual = new Set(headless);
  return [
    ...native.filter((path) => !actual.has(path)).map((path) => ({ surface, scope, missing: path })),
    ...headless.filter((path) => !expected.has(path)).map((path) => ({ surface, scope, extra: path })),
  ];
}

const fixtures = fileURLToPath(new URL("../fixtures/fuzz/", import.meta.url));

async function stage(dist, path) {
  await mkdir(path);
  await cp(dist, join(path, "dist"), { recursive: true });
  await copyFile(join(dirname(dist), "package.json"), join(path, "package.json"));
  await symlink(join(dirname(dist), "node_modules"), join(path, "node_modules"), "junction");
  return join(path, "dist");
}

async function mutations(options) {
  if (options.area !== undefined && options.area !== "bases") throw new Error("Unsupported mutation area");
  if (!options.dist || (!options.area && !options["selector-dist"]) || !options.out || !options.seed?.length) {
    throw new Error("Give --dist, --selector-dist, --out and at least one --seed");
  }
  const parent = join(homedir(), "tmp");
  await mkdir(parent, { recursive: true });
  const scratch = await mkdtemp(join(parent, "oracle-mutants-"));
  try {
    const dist = await stage(resolve(options.dist), join(scratch, "headless"));
    const selector = options.area ? undefined : await stage(resolve(options["selector-dist"]), join(scratch, "selector"));
    const catalog = resolve(options["seed-catalog"] ?? fixtures);
    const replay = async (target) => {
      const differences = new Set();
      for (const seed of options.seed) {
        if (!/^\d+$/u.test(seed)) throw new Error("Seed must be numeric");
        const prefix = join(catalog, "seed-" + seed);
        const { report } = await runReplay({
          dist: target, input: prefix + ".input.json", capture: prefix + ".native.json", scratch,
        });
        const rows = [...report.mismatches, ...report.refusals, ...report.unavailable];
        const needed = target === selector ? ["base-row-selector"] : ["link-index", "frontmatter-key"];
        if (report.unavailable.some(({ surface, scope }) => !scope && needed.includes(surface))) {
          throw new Error("Required mutation surface absent in supplied build");
        }
        for (const row of rows.flatMap(mutationFindings)) differences.add(JSON.stringify([seed, row]));
      }
      return differences;
    };
    const baseline = new Map([[dist, await replay(dist)]]);
    if (selector) baseline.set(selector, await replay(selector));
    const results = [];
    for (const [area, id, file, before, after] of edits) {
      if (options.area ? area !== options.area : area === "bases") continue;
      const target = area === "selector" ? selector : dist;
      const path = join(target, file);
      const source = await readFile(path, "utf8");
      const mutated = patch(source, before, after);
      let status = "not-applicable";
      let diagnostics = [];
      if (mutated !== undefined) {
        await writeFile(path, mutated);
        try {
          const syntax = spawnSync(process.execPath, ["--check", path], { stdio: "ignore", timeout: 10_000 });
          if (syntax.status !== 0) status = "invalid";
          else {
            const result = await replay(target);
            diagnostics = [...result].filter((value) => !baseline.get(target).has(value))
              .map((value) => {
                const [seed, { surface, scope, missing, extra }] = JSON.parse(value);
                return { seed, surface, scope, missing, extra };
              });
            status = diagnostics.length ? "killed"
              : [...baseline.get(target)].some((value) => !result.has(value)) ? "baseline-improved" : "survived";
          }
        } catch {
          status = "runtime-error";
        } finally {
          await writeFile(path, source);
        }
      }
      results.push({ area, id, status, diagnostics });
      console.log(area + " " + id + ": " + status);
    }
    const killed = results.filter(({ status }) => status === "killed").length;
    const comparable = results.filter(({ status }) => ["killed", "survived", "baseline-improved"].includes(status)).length;
    await writeFile(resolve(options.out), JSON.stringify({ seeds: options.seed, killed, comparable, results }, null, 2) + "\n",
      { flag: "wx" });
    if (!comparable) throw new Error("No comparable mutants were executed");
    if (options.area && killed !== results.length) throw new Error("The generated corpus did not catch every Bases mutation.");
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

try {
  const { values } = parseArgs({ options: {
    seed: { type: "string", multiple: true }, area: { type: "string" }, dist: { type: "string" },
    "selector-dist": { type: "string" }, "seed-catalog": { type: "string" }, out: { type: "string" },
  } });
  await mutations(values);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
