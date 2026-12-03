import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Run after npm run build in an isolated worktree. Optional arguments select
// individual mutations by name. Each compiled file is restored before the next.
const root = fileURLToPath(new URL("../", import.meta.url));
const testFile = "scripts/test-headless-bases-selection.mjs";
const utilityTest = "filesystem answers and refusals match the native Bases query utility corpus";
const viewSelectionTest = "view limits and file predicates replay the Desktop base:query captures";
const typedTest = "typed property conjunctions match or refuse the pinned native comparisons";
const lexingTest = "saved filter lexing serves exact native rows or refuses";
const bridgeTest = "pagination and scoped inventory match the captured Bridge query route";
const names = {
  order: "headlessBaseOrder",
  compiler: "headlessBaseSelectionCompiler",
  service: "headlessBaseSelectionService",
};

const viewSelectionMutations = [
  ["compiler", "zero stored limit is unbounded", 'typeof limit === "number" && limit > 0', 'typeof limit === "number" && limit >= 0', ["limit-zero"]],
  ["compiler", "reject unsafe stored limits", '!Number.isSafeInteger(limit)', '!Number.isFinite(limit)', ["limit-overflow"]],
  ["service", "enforce the stored limit", 'viewRows.length = viewLimit;', 'void viewLimit;', ["limit-native-sort"]],
  ["service", "stored limit cutoff is exact", 'viewRows.length = viewLimit;', 'viewRows.length = viewLimit + 1;', ["limit-native-sort"]],
  ["service", "establish native order before cutoff", 'establishNativeTieOrder(viewRows, () => 0, selection.viewSort, nativeValues, unseenViewRows);', '', ["limit-native-sort"]],
  ["service", "apply file-only request filtering after cutoff", 'viewLimit !== undefined || !fileOnlyFilter', '!fileOnlyFilter', ["limit-file-filter"]],
  ["service", "sort the retained rows for the request", 'rows.sort(compare);', 'void compare;', ["limit-request-sort"]],
  ["compiler", "prefix comparison is case-sensitive", 'return note => note.startsWith(argument);', 'return note => note.toLowerCase().startsWith(argument.toLowerCase());', ["prefix-case"]],
  ["compiler", "prefix may end inside a path component", 'return note => note.startsWith(argument);', 'return note => note.startsWith(argument + "/");', ["prefix-partial"]],
  ["compiler", "preserve the path prefix literal", 'return note => note.startsWith(argument);', 'return note => note.startsWith(normalizeVaultPathIdentity(argument));', ["prefix-literal-nbsp"]],
  ["service", "property presence is case-sensitive", 'has: key => Object.hasOwn(frontmatter, key)', 'has: key => Object.keys(frontmatter).some(name => name.toLowerCase() === key.toLowerCase())', ["property-case"]],
  ["service", "falsey property values are present", 'has: key => Object.hasOwn(frontmatter, key)', 'has: key => Boolean(frontmatter[key])', ["property-present"]],
  ["service", "null property values are present", 'has: key => Object.hasOwn(frontmatter, key)', 'has: key => frontmatter[key] != null', ["property-present"]],
  ["compiler", "presence-only predicates load frontmatter", 'keys.add(argument);', 'void argument;', ["property-only-scan"]],
  ["compiler", "defer unresolved negation until metadata is read", 'if (result === undefined)\n                unresolved = true;',
    'if (result === undefined) { if (operator === "not") return true; unresolved = true; }', ["property-only-scan"]],
  ["compiler", "unary negation changes the predicate", 'return combine("not", [compileExpression(inner, budget, keys, depth + 1, undefined, true)]);', 'return compileExpression(inner, budget, keys, depth + 1, undefined, true);', ["negate-presence"]],
  ["compiler", "bare comparison cannot be negated as a whole", 'if (!wrapped && !operand.startsWith("!") && (last !== 0 || !fileMethod.test(operand)))', 'if (false)', ["negate-bare-comparison"]],
].map(entry => [...entry, viewSelectionTest]);

const bridgeMutations = [
  ["service", "stored limit supplies the default page size", 'request.limit ?? selection.storedLimit ?? 20', 'request.limit ?? 20', ["page-zero"]],
  ["service", "explicit page size takes precedence", 'request.limit ?? selection.storedLimit ?? 20', 'selection.storedLimit ?? request.limit ?? 20', ["page-zero-explicit"]],
  ...(process.platform !== "win32" ? [
    ["service", "file outside a required folder does not block the Base", '!selection.isOutsideRequiredFolders(entry.colonFileParent)', 'true', ["scope-root"]],
    ["service", "file in a possible folder still blocks the Base", '!selection.isOutsideRequiredFolders(entry.colonFileParent)', 'false', ["scope-overlap-parent"]],
    ["compiler", "a partial path component does not bound a folder", 'argument.slice(0, Math.max(0, argument.lastIndexOf("/")))', 'argument.replace(/\\/$/u, "")', ["scope-starts-with-partial"]],
    ["compiler", "an OR branch is not a required folder", 'operator === "and" ? requiredFolders : undefined', 'requiredFolders', ["scope-or"]],
  ] : []),
].map(entry => [...entry, bridgeTest]);

const separatorMutations = [
  "unicode-null-equals", "unicode-null-not-equals", "unicode-file-equals",
  "yaml-unicode-null-equals", "yaml-unicode-null-not-equals",
].map(id => ["compiler", "accept broad whitespace: " + id, String.raw`([ \t\r\n]+)`,
  String.raw`((?=\s)\s*)`, [id], lexingTest]);

const mutations = [
  ...separatorMutations,
  ["compiler", "require numeric comparison operands", 'typeof actual !== "number" || !Number.isFinite(actual)',
    'false', ["numeric-text"], typedTest],
  ["compiler", "prove every inline operand", "else if (!result)\n                matches = false;",
    "else if (!result) return false;", ["numeric-greater"], typedTest],
  ["compiler", "prove every YAML operand", "else if (!result)\n                matches = false;",
    "else if (!result) return false;", ["yaml-and"], typedTest],
  ["compiler", "allow reserved property names", "literalIdentifiers.has(key) || ", "",
    ["reserved-property"], lexingTest],
  ["compiler", "normalize inFolder literals", 'const prefix = normalizeVaultPathIdentity(argument) + "/";',
    'const prefix = argument + "/";', [], "inFolder and its negation match the pinned native operator"],
  ...bridgeMutations,
  ...viewSelectionMutations,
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
const selected = requested.length === 1 && requested[0] === "--view-selection"
  ? viewSelectionMutations
  : requested.length ? requested.map(name => {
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

const tests = new Map();
for (const [, , , , targets, testName = utilityTest] of selected) {
  if (!tests.has(testName)) tests.set(testName, new Set());
  for (const id of targets) tests.get(testName).add(id);
}
for (const [testName, probes] of tests) {
  const baseline = run(testName, [...probes]);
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
