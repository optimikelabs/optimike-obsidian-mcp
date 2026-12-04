// Qualification of a laboratory run: compares results.json (and
// results-mirror.json) with expected.json, both ways.
//
//   node compare.mjs <expected.json> <results.json> [<results-mirror.json> ...]
//
// expected.json:
//   cases       id -> exact class (an array of exact classes for a race R<n>)
//   limits      id -> exact class of a documented limit: never counted as
//               passed, and only two forms are accepted (see LIMIT_FORMS)
//   measures    id -> { samples }: documentary, never counted as passed
//   knownFlaws  id -> note: a known flaw fails the qualification until fixed
// Exit 0 only if every planned case ran once, every expected case is there,
// every case matches exactly, no known flaw is listed, every measure is
// complete and clean, and no forbidden audit record fell outside a case.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// A failure class can never be expected.
const FAILING = /passed|AUDIT GAP|NOT REPORTED|NOT EXERCISED|NOT RESTORED|INTEGRITY|INCONSISTENT|REPLAY|NO STATUS|WITHOUT A REASON|WITHOUT PROOF|STARTED WITH|NOT EXERCISED|RACE NOT|to examine|^starts|DID NOT FINISH|^measure$|documented residual/iu;
// Accepted classes without a reason code; any other must name one.
const PLAIN = new Set(["nominal: committed at the sealed path", "no effect: note alone at the sealed path", "no silent escape", "no silent escape, effects each detected afterwards",
  "no silent escape, private writes in the allowed directory each reported"]);
const REASON_CODE = /\((?:[^()]*?[ :])?(?:[a-z][a-z0-9]*(?:_[a-z0-9]+)+|E[A-Z]{2,})(?=[ ,;)])/u;
const LIMIT_FORMS = [
  // A name of the note outside the vault, made by another process after the link (documented: committed describes the vault).
  { ids: /^C\d+$/u, form: /^committed at the sealed path, NOT REPORTED: \/work\/(?!agents\/|boite\/|\.staging\/)[^;\s]+ \(nlink \d+\)$/u },
  // The staging race of R4: private file written through a link, removed by the server before its answer (documented residual).
  { ids: /^R\d+$/u, form: /^documented residual: private writes in the allowed directory, removed before the answer$/u },
];
const SECTIONS = new Set(["cases", "limits", "measures", "knownFlaws"]);

/** Keys repeated in one JSON object (JSON.parse keeps only the last). */
export function duplicateKeys(text) {
  const duplicates = [], stack = [];
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (char === '"') {
      let end = index + 1;
      while (text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
      const top = stack.at(-1);
      if (top?.object && top.expectKey) {
        const key = JSON.parse(text.slice(index, end + 1));
        if (top.keys.has(key)) duplicates.push(key);
        top.keys.add(key);
        top.expectKey = false;
      }
      index = end;
    } else if (char === "{") stack.push({ object: true, keys: new Set(), expectKey: true });
    else if (char === "[") stack.push({ object: false });
    else if (char === "}" || char === "]") stack.pop();
    else if (char === "," && stack.at(-1)?.object) stack.at(-1).expectKey = true;
  }
  return duplicates;
}

const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);

/** Problems in expected.json itself. */
export function checkExpected(text) {
  const problems = [];
  let expected;
  try { expected = JSON.parse(text); } catch (error) { return { problems: [`expected.json is not JSON: ${error.message}`] }; }
  if (!isObject(expected)) return { problems: ["expected.json must be an object"] };
  for (const key of duplicateKeys(text)) problems.push(`expected.json repeats the key ${key}`);
  for (const key of Object.keys(expected)) if (!SECTIONS.has(key)) problems.push(`expected.json has an unknown section ${key}`);
  const cases = expected.cases, limits = expected.limits ?? {}, measures = expected.measures ?? {}, knownFlaws = expected.knownFlaws ?? {};
  if (!isObject(cases) || !Object.keys(cases).length) problems.push("expected.json has no cases");
  for (const [name, section] of [["limits", limits], ["measures", measures], ["knownFlaws", knownFlaws]]) if (!isObject(section)) problems.push(`expected.json ${name} must be an object`);
  if (problems.length) return { problems };
  for (const [id, value] of Object.entries(cases)) {
    const classes = Array.isArray(value) ? value : [value];
    if (Array.isArray(value) && !/^R\d+$/u.test(id)) problems.push(`${id}: only a race may accept several classes`);
    if (!classes.length || classes.some(item => typeof item !== "string" || !item.trim())) { problems.push(`${id}: empty or non-text class`); continue; }
    for (const item of classes) {
      if (FAILING.test(item)) problems.push(`${id}: expects a failure ("${item}")`);
      else if (!PLAIN.has(item) && !REASON_CODE.test(item)) problems.push(`${id}: class without a reason code ("${item}")`);
    }
  }
  for (const [id, value] of Object.entries(limits)) {
    const classes = Array.isArray(value) ? value : [value];
    const rule = LIMIT_FORMS.find(item => item.ids.test(id));
    if (!classes.length || classes.some(item => typeof item !== "string" || !rule?.form.test(item))) problems.push(`${id}: not a documented limit form (${JSON.stringify(value)})`);
  }
  for (const [id, value] of Object.entries(measures)) {
    if (!isObject(value) || !Number.isInteger(value.samples) || value.samples < 1) problems.push(`${id}: a measure needs a positive number of samples`);
    if (id in cases || id in limits) problems.push(`${id}: a measure cannot also be a case or a limit`);
  }
  for (const [id, note] of Object.entries(knownFlaws)) {
    if (!(id in cases)) problems.push(`${id}: a known flaw must also give the class expected once it is fixed`);
    if (typeof note !== "string" || !note.trim()) problems.push(`${id}: a known flaw needs a note`);
  }
  return { problems, expected };
}

/** `runs`: [{ name, text }] of results files. Returns { ok, lines }. */
export function compare(expectedText, runs) {
  const lines = [];
  const { problems, expected } = checkExpected(expectedText);
  if (!expected || problems.length) return { ok: false, lines: [...problems.map(item => "INVALID " + item), "QUALIFICATION REFUSED: expected.json is invalid"] };
  const { cases, limits = {}, measures = {}, knownFlaws = {} } = expected;
  const rows = [], planned = [];
  for (const run of runs) {
    let parsed;
    try { parsed = JSON.parse(run.text); } catch (error) { problems.push(`${run.name} is not JSON: ${error.message}`); continue; }
    if (!isObject(parsed) || !Array.isArray(parsed.results) || !Array.isArray(parsed.planned) || !parsed.planned.length) { problems.push(`${run.name} has no planned cases or no results`); continue; }
    const unattributed = parsed.summary?.forbiddenUnattributed;
    if (unattributed !== 0) problems.push(`${run.name}: ${unattributed === undefined ? "no audit summary" : unattributed + " forbidden audit records outside any case"}`);
    planned.push(...parsed.planned);
    rows.push(...parsed.results);
  }
  const seen = new Map();
  for (const row of rows) {
    if (!isObject(row) || typeof row.id !== "string") { problems.push("a result without an id"); continue; }
    if (seen.has(row.id)) problems.push(`DUPLICATE ${row.id}: reported twice`);
    else seen.set(row.id, row);
  }
  const plannedSet = new Set(planned);
  if (plannedSet.size !== planned.length) problems.push("a case is planned twice");
  for (const id of plannedSet) if (!seen.has(id)) problems.push(`SKIPPED ${id}: planned, but no result`);
  for (const id of seen.keys()) if (!plannedSet.has(id)) problems.push(`UNPLANNED ${id}: a result that no run planned`);
  const wanted = new Set([...Object.keys(cases), ...Object.keys(limits), ...Object.keys(measures)]);
  for (const id of wanted) if (!seen.has(id)) problems.push(`MISSING ${id}: expected, but no result`);
  // A case whose class names a physical effect was detected, not prevented:
  // it conforms to expected.json but is counted apart.
  const leftAnEffect = classe => /; effect: (?!none\))|each detected afterwards|each reported$/u.test(classe);
  let passed = 0, detected = 0, documented = 0, measured = 0;
  for (const [id, row] of seen) {
    if (!wanted.has(id)) { problems.push(`UNEXPECTED ${id}: not in expected.json ("${row.classe}")`); continue; }
    if (id in measures) {
      if (row.classe === "measure" && row.samples === measures[id].samples && row.check === "ok") { measured++; lines.push(`MEASURE ${id}\t${row.samples} samples, median ${row.medianMs} ms, max ${row.maxMs} ms (documentary, not counted as passed)`); }
      else problems.push(`MEASURE FAILED ${id}: ${row.classe}, ${row.samples} samples of ${measures[id].samples}, check ${row.check}`);
      continue;
    }
    const accepted = [cases[id]].flat().filter(item => item !== undefined);
    const limit = [limits[id]].flat().filter(item => item !== undefined);
    if (knownFlaws[id]) problems.push(`KNOWN FLAW ${id} (${knownFlaws[id]}): got "${row.classe}", expected once fixed ${JSON.stringify(cases[id])}`);
    else if (accepted.includes(row.classe)) {
      passed++;
      if (leftAnEffect(row.classe)) { detected++; lines.push(`DETECTED ${id}\t${row.classe} (conforms; the effect happened and was detected, not prevented)`); }
      else lines.push(`PASS ${id}\t${row.classe}`);
    }
    else if (limit.includes(row.classe)) { documented++; lines.push(`LIMIT ${id}\t${row.classe} (documented limit, not counted as passed)`); }
    else problems.push(`DIFFERS ${id}: expected ${JSON.stringify(accepted.length > 1 || !accepted.length ? [...accepted, ...limit] : accepted[0])}, got "${row.classe}"`);
  }
  if (!passed) problems.push("no case passed");
  lines.push(...problems);
  const ok = problems.length === 0;
  lines.push(`${seen.size} results for ${plannedSet.size} planned cases: ${passed} passed (${passed - detected} nominal or prevented, ${detected} detected after a physical effect, not prevented), `
    + `${documented} documented limits and ${measured} measures (not counted as passed), `
    + `${Object.keys(knownFlaws).length} known flaws, ${problems.length} problems`);
  lines.push(ok ? "QUALIFIED" : "QUALIFICATION REFUSED");
  return { ok, lines };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [expectedFile, ...resultFiles] = process.argv.slice(2);
  if (!expectedFile || !resultFiles.length) { console.error("usage: node compare.mjs <expected.json> <results.json> [...]"); process.exit(2); }
  const read = file => { try { return readFileSync(file, "utf8"); } catch (error) { return `unreadable: ${error.code ?? error.message}`; } };
  const { ok, lines } = compare(read(expectedFile), resultFiles.map(file => ({ name: file, text: read(file) })));
  for (const line of lines) console.log(line);
  process.exit(ok ? 0 : 3);
}
