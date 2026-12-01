import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Run after npm run build in an isolated worktree. Optional arguments select
// individual mutations by name. Each compiled file is restored before the next.
const root = fileURLToPath(new URL("../", import.meta.url));
const testFile = "scripts/test-headless-bases-selection.mjs";
const utilityTest = "filesystem answers and refusals match the native Bases query utility corpus";
const names = {
  order: "headlessBaseOrder",
  compiler: "headlessBaseSelectionCompiler",
  service: "headlessBaseSelectionService",
};

const mutations = [
  ["order", "natural numbers", "numeric: true", "numeric: false", ["order-0-1"]],
  ["order", "default name order", "return compare(left.file.name, right.file.name);", "return compare(left.file.path, right.file.path);", ["order-2-0"]],
  ["order", "stored direction", 'column.direction === "DESC" ? -cmp : cmp', 'column.direction === "DESC" ? cmp : -cmp', ["order-0-5"]],
  ["order", "path tie ambiguity", 'if (!comparePath(a, b))\n                    return requiresDesktop("native_row_order");', '', ["order-3-0"]],
  ["order", "non-ASCII guard", 'if (group.some(row => !ascii.test(row.file.path)))', 'if (false)', ["order-6-0"]],
  ["order", "locale variation", 'const locales = localeComparators();', 'const locales = [localeComparators()[0]];', ["order-7-0"]],
  ["order", "null always last", 'if (a == null)\n            return 1;\n        if (b == null)\n            return -1;', 'if (a == null)\n            return column.direction === "DESC" ? -1 : 1;\n        if (b == null)\n            return column.direction === "DESC" ? 1 : -1;', ["mixed-0-1"]],
  ["order", "mixed native types", 'return requiresDesktop("view_sort_type");', 'break;', ["mixed-14-0"]],
  ["compiler", "visible stored sort", 'if (order.has(property))', 'if (true)', ["order-0-6"]],
  ["compiler", "loose equality", 'return Number(actual) === Number(expected);', 'return false;', ["filter-4-5"]],
  ["compiler", "absent equals null", 'return actual == null && expected === null;', 'return actual === expected;', ["filter-0-0"]],
  ["compiler", "singleton list coercion", 'return actual.length === 1 && looseEquals(actual[0], expected);', 'return false;', ["filter-18-9"]],
  ["compiler", "date literal guard", 'if (typeof expected === "string" && !comparableString(expected))', 'if (false)', ["filter-4-10"]],
  ["compiler", "off-view filter syntax", 'validateInactiveFilter(view.filters, budget);', 'void 0;', ["views-2-0"]],
  ["compiler", "active formula sorting guard", 'const viewSort = readViewSort(view);', 'const viewSort = readViewSort(view).filter(item => !item.property.startsWith("formula."));', ["display-3-false"]],
  ["compiler", "display-only keys", '!viewKeys.has(key) && (evaluate || !displayKeys.has(key))', '!viewKeys.has(key)', ["display-0-false"]],
  ["compiler", "group order can remove rows", 'key === "groupBy" && displayGrouping ? false :', '(key === "groupBy" || key === "groupOrder") ? false :', ["display-5-false"]],
  ["compiler", "evaluate formulas guard", 'evaluate && Object.keys(formulas).length > 0', 'false', ["display-6-true"]],
  ["service", "case insensitive native property lookup", 'const match = Object.keys(frontmatter).find(name => name.toLowerCase() === lower);', 'const match = undefined;', ["filter-9-8"]],
  ["compiler", "case-sensitive sort visibility", 'if (order.has(property))', 'if ([...order].some(column => column.toLowerCase() === property.toLowerCase()))', [], "stored sort visibility in order is case-sensitive"],
  ["order", "missing Desktop locale", '"lt", "lv"', '"lv"', [], "native tie order refuses when the ICU is missing a Desktop locale"],
];

const requested = process.argv.slice(2);
const selected = requested.length
  ? requested.map(name => {
      const match = mutations.find(entry => entry[1] === name);
      if (!match) throw new Error("Unknown mutation: " + name);
      return match;
    })
  : mutations;

function run(testName, probes) {
  const env = { ...process.env };
  if (probes.length) env.BASES_UTILITY_MUTATION_PROBES = probes.join(",");
  else delete env.BASES_UTILITY_MUTATION_PROBES;
  const result = spawnSync(process.execPath, ["--test", "--test-reporter=tap",
    "--test-name-pattern", testName, testFile], {
    cwd: root, env, encoding: "utf8", timeout: 60_000, windowsHide: true,
  });
  const output = (result.stdout ?? "") + (result.stderr ?? "");
  if (result.error || result.signal) throw new Error("Could not run focused test", { cause: result.error });
  return { status: result.status, output };
}

const probes = [...new Set(selected.flatMap(entry => entry[4]))];
const tests = new Set(selected.flatMap(entry => entry[5] ? [entry[5]] : [utilityTest]));
for (const testName of tests) {
  const baseline = run(testName, testName === utilityTest ? probes : []);
  if (baseline.status !== 0 || !/^# pass 1$/mu.test(baseline.output)) {
    throw new Error("Unmutated test failed:\n" + baseline.output);
  }
}

let killed = 0;
for (const [module, name, before, after, targets, testName = utilityTest] of selected) {
  const file = path.join(root, "dist", "services", names[module] + ".js");
  const original = readFileSync(file);
  const source = original.toString("utf8");
  if (source.split(before).length !== 2) throw new Error("Expected one mutation anchor for " + name);
  let result;
  try {
    writeFileSync(file, source.replace(before, after), "utf8");
    result = run(testName, targets);
  } finally {
    writeFileSync(file, original);
    if (!readFileSync(file).equals(original)) throw new Error("Could not restore " + file);
  }
  const asserted = result.status === 1 && result.output.includes("not ok 1 - " + testName) &&
    /code: 'ERR_ASSERTION'/u.test(result.output) && targets.every(id => result.output.includes(id));
  if (asserted) {
    killed++;
    console.log("KILLED " + name);
  } else {
    console.error("UNPROVEN " + name + "\n" + result.output);
  }
}
console.log(killed + "/" + selected.length + " mutations killed");
process.exitCode = killed === selected.length ? 0 : 1;
