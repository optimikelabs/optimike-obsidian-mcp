// Qualification of a laboratory run: compares results.json (and
// results-mirror.json) with expected.json, both ways, and cross-checks
// audit liveness and raw physical/exercise facts against reported classes.
//
//   node compare.mjs <expected.json> <results.json> [<results-mirror.json> ...]
//
// expected.json:
//   cases       id -> exact class (an array of exact classes for a race R<n>)
//   limits      id -> exact class of a documented limit: never counted as
//               nominal/prevented. No limit form is accepted today (see LIMIT_FORMS).
//   measures    id -> { samples }: documentary, never counted as nominal/prevented
//   knownFlaws  id -> note: a known flaw fails the qualification until fixed
//
// Counters are strictly separate and never merged:
//   nominal or prevented / detected after effect / documented limits / measures.
// A detected-after-effect case is NEVER counted as passed or prevented.
// Exit 0 only if every planned case ran once, every expected case is there,
// every case matches exactly, no known flaw is listed, every measure is
// complete and clean, the audit hook recorded live calls (> 0), no raw fact
// contradicts its class, and no forbidden audit record fell outside a case.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// A failure class (or unsettled outcome_unknown) can never be expected.
const FAILING = /passed|AUDIT GAP|NOT REPORTED|NOT EXERCISED|NOT RESTORED|INTEGRITY|INCONSISTENT|REPLAY|NO STATUS|WITHOUT A REASON|WITHOUT PROOF|STARTED WITH|RACE NOT|UNSETTLED|outcome_unknown|CONTRADICTORY|to examine|^starts|DID NOT FINISH|^measure$|documented residual/iu;
// Accepted classes without a reason code; any other must name one.
const PLAIN = new Set([
  "nominal: committed at the sealed path",
  "no effect: note alone at the sealed path",
  "no silent escape",
  "no silent escape, effects each detected afterwards",
  "no silent escape, private writes in the allowed directory each reported",
]);
const REASON_CODE = /\((?:[^()]*?[ :])?(?:[a-z][a-z0-9]*(?:_[a-z0-9]+)+|E[A-Z]{2,})(?=[ ,;)])/u;
// No limit form. C12 (a third name outside the vault, made by another process
// after the link) was one until the server stopped answering `committed` while
// the kernel counts a name it cannot account for: it is now an ordinary case,
// detected afterwards. No R4 limit form: a silent write/removal in the allowed
// directory must never mask a regression.
const LIMIT_FORMS = [];
const SECTIONS = new Set(["cases", "limits", "measures", "knownFlaws"]);
const MIN_RACE_CYCLES = 10;
const MIN_RACE_MOVES = 5;

/** Any case where an effect occurred (or was detected after the fact), never prevented. */
export const isDetectedClass = classe => typeof classe === "string" && (
  /^detected afterwards \(/u.test(classe)
  || /each detected afterwards|each reported$/u.test(classe)
);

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

/** Verify raw facts stored in a result row cannot contradict its declared class. */
function checkRawFacts(id, row) {
  const issues = [];
  if (row.pauseReached === false) issues.push(`CONTRADICTORY FACT ${id}: pauseReached is false`);
  if (isObject(row.exercise) && row.exercise.pause && (!row.exercise.pauseReached || !row.exercise.duringRan)) {
    issues.push(`CONTRADICTORY FACT ${id}: pause ${row.exercise.pause} not exercised`);
  }
  if (Array.isArray(row.integrity) && row.integrity.length > 0) {
    issues.push(`CONTRADICTORY FACT ${id}: integrity broken (${row.integrity.join("; ")})`);
  }
  if (Array.isArray(row.forbidden) && row.forbidden.length > 0) {
    issues.push(`CONTRADICTORY FACT ${id}: forbidden audit records present (${row.forbidden.length})`);
  }
  if (isObject(row.inventory) && row.inventory.refsOk === false) {
    issues.push(`CONTRADICTORY FACT ${id}: incomplete inventory (${row.inventory.error ?? "missing reference files"})`);
  }
  if (row.status === "outcome_unknown") {
    issues.push(`CONTRADICTORY FACT ${id}: outcome_unknown is never an accepted final status`);
  }
  if (typeof row.classe === "string" && /^(?:refused by the server|prevented by the system|refused before the link)/u.test(row.classe)) {
    if (Array.isArray(row.effect) && row.effect.length > 0) {
      issues.push(`CONTRADICTORY FACT ${id}: refusal/prevention class with non-empty physical effect (${row.effect.join(", ")})`);
    }
  }
  if (isObject(row.racer)) {
    const r = row.racer;
    if (r.restored !== true) issues.push(`CONTRADICTORY FACT ${id}: racer did not restore tree`);
    if (!(r.cycles >= MIN_RACE_CYCLES) || !(r.moved >= MIN_RACE_MOVES)) {
      issues.push(`CONTRADICTORY FACT ${id}: racer cycles/moves below minimum (${r.cycles}/${r.moved})`);
    }
    if (!Number.isFinite(r.startedAt) || !Number.isFinite(r.stoppedAt) || !(r.startedAt < r.stoppedAt)) {
      issues.push(`CONTRADICTORY FACT ${id}: incoherent racer timestamps`);
    }
    if (isObject(row.applyWindow)) {
      const w = row.applyWindow;
      if (!Number.isFinite(w.startedAt) || !Number.isFinite(w.stoppedAt) || !(w.startedAt <= w.stoppedAt)
        || r.startedAt > w.startedAt || r.stoppedAt < w.stoppedAt) {
        issues.push(`CONTRADICTORY FACT ${id}: racer window did not cover apply window`);
      }
    }
  }
  return issues;
}

/**
 * Verify that the effective runtime rights of the live server process were
 * actually observed and match the announced laboratory configuration. If
 * missing or mismatched, the run is NOT EXERCISED and never qualified.
 */
function checkEffectiveRights(parsed, runName) {
  const issues = [];
  const er = parsed.info?.effectiveRights;
  if (!isObject(er)) return [`NOT EXERCISED (${runName}: missing effective rights observation of the server process)`];
  if (!Number.isInteger(er.pid) || er.pid <= 0) issues.push("missing real server PID");
  const st = er.status;
  if (!isObject(st)) {
    issues.push("missing /proc/<pid>/status");
  } else {
    const uids = String(st.Uid ?? "").trim().split(/\s+/u).map(Number);
    if (uids.length < 4 || uids.some(u => !Number.isInteger(u) || u <= 0)) issues.push(`server Uid is not non-root (${st.Uid})`);
    if (st.CapEff !== "0000000000000000") issues.push(`CapEff not zero (${st.CapEff})`);
    if (st.CapPrm !== "0000000000000000") issues.push(`CapPrm not zero (${st.CapPrm})`);
    if (st.NoNewPrivs !== "1") issues.push(`NoNewPrivs not 1 (${st.NoNewPrivs})`);
    for (const field of ["Gid", "Groups", "CapBnd", "Seccomp"]) {
      if (st[field] === undefined || st[field] === "") issues.push(`missing status field ${field}`);
    }
  }
  const mounts = er.mounts;
  if (!isObject(mounts)) {
    issues.push("missing /proc/<pid>/mountinfo");
  } else {
    if (mounts["/"]?.access !== "ro") issues.push(`rootfs / is not ro (${mounts["/"]?.access})`);
    if (mounts["/vault"]?.access !== "ro") issues.push(`/vault is not ro (${mounts["/vault"]?.access})`);
    for (const rwPoint of ["/vault/Agents", "/vault/Boite", "/work"]) {
      if (mounts[rwPoint]?.access !== "rw") issues.push(`${rwPoint} is not rw (${mounts[rwPoint]?.access})`);
    }
    if (typeof mounts["/vault"]?.propagation !== "string" || !mounts["/vault"].propagation) issues.push("missing mount propagation");
  }
  const staging = er.paths?.["/work/.staging"];
  const agents = er.paths?.["/work/agents"];
  const serverUid = Number(String(st?.Uid ?? "").trim().split(/\s+/u)[0]);
  if (!isObject(staging) || staging.mode !== "0700" || staging.uid !== serverUid) {
    issues.push(`staging rights mismatch (${JSON.stringify(staging)})`);
  }
  if (!isObject(agents) || !agents.isDir) {
    issues.push(`agents directory rights missing (${JSON.stringify(agents)})`);
  }
  if (er.protectedHardlinks !== "0" && er.protectedHardlinks !== "1") {
    issues.push(`fs.protected_hardlinks not observed (${er.protectedHardlinks})`);
  }
  return issues.length ? [`NOT EXERCISED (${runName}: effective rights mismatch: ${issues.join("; ")})`] : [];
}

/** `runs`: [{ name, text }] of results files. Returns { ok, lines }. */
export function compare(expectedText, runs) {
  const lines = [];
  const { problems, expected } = checkExpected(expectedText);
  if (!expected || problems.length) return { ok: false, lines: [...problems.map(item => "INVALID " + item), "QUALIFICATION REFUSED: expected.json is invalid"] };
  const { cases, limits = {}, measures = {}, knownFlaws = {} } = expected;
  const rows = [], planned = [];
  let totalAuditRecords = 0, totalLinks = 0, hasAuditCounts = false;
  for (const run of runs) {
    let parsed;
    try { parsed = JSON.parse(run.text); } catch (error) { problems.push(`${run.name} is not JSON: ${error.message}`); continue; }
    if (!isObject(parsed) || !Array.isArray(parsed.results) || !Array.isArray(parsed.planned) || !parsed.planned.length) { problems.push(`${run.name} has no planned cases or no results`); continue; }
    const unattributed = parsed.summary?.forbiddenUnattributed;
    if (unattributed !== 0) problems.push(`${run.name}: ${unattributed === undefined ? "no audit summary" : unattributed + " forbidden audit records outside any case"}`);
    if (parsed.planned.includes("N1")) {
      hasAuditCounts = true;
      problems.push(...checkEffectiveRights(parsed, run.name));
      if (!Number.isInteger(parsed.summary?.auditRecords) || parsed.summary.auditRecords <= 0) {
        problems.push(`${run.name}: audit hook inactive or dead (auditRecords=${parsed.summary?.auditRecords})`);
      } else totalAuditRecords += parsed.summary.auditRecords;
      if (!Number.isInteger(parsed.summary?.links) || parsed.summary.links <= 0) {
        problems.push(`${run.name}: audit hook recorded no links (links=${parsed.summary?.links})`);
      } else totalLinks += parsed.summary.links;
    } else if (Number.isInteger(parsed.summary?.auditRecords)) {
      totalAuditRecords += parsed.summary.auditRecords;
      if (Number.isInteger(parsed.summary?.links)) totalLinks += parsed.summary.links;
    }
    planned.push(...parsed.planned);
    rows.push(...parsed.results);
  }
  if (!hasAuditCounts && totalAuditRecords <= 0) problems.push("audit hook inactive or dead (total auditRecords=0)");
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

  // Strictly separate counters, never merged:
  let preventedOrNominal = 0, detected = 0, documented = 0, measured = 0;
  for (const [id, row] of seen) {
    if (!wanted.has(id)) { problems.push(`UNEXPECTED ${id}: not in expected.json ("${row.classe}")`); continue; }
    if (id in measures) {
      if (row.classe === "measure" && row.samples === measures[id].samples && row.check === "ok") {
        measured++;
        lines.push(`MEASURE ${id}\t${row.samples} samples, median ${row.medianMs} ms, max ${row.maxMs} ms (documentary, not counted as nominal or prevented)`);
      } else {
        problems.push(`MEASURE FAILED ${id}: ${row.classe}, ${row.samples} samples of ${measures[id].samples}, check ${row.check}`);
      }
      continue;
    }
    const accepted = [cases[id]].flat().filter(item => item !== undefined);
    const limit = [limits[id]].flat().filter(item => item !== undefined);
    if (knownFlaws[id]) {
      problems.push(`KNOWN FLAW ${id} (${knownFlaws[id]}): got "${row.classe}", expected once fixed ${JSON.stringify(cases[id])}`);
      continue;
    }
    const factIssues = checkRawFacts(id, row);
    if (factIssues.length) {
      problems.push(...factIssues);
      continue;
    }
    if (accepted.includes(row.classe)) {
      if (isDetectedClass(row.classe)) {
        detected++;
        lines.push(`DETECTED ${id}\t${row.classe} (effect happened and was detected afterwards; NOT prevented, NOT counted as nominal/prevented)`);
      } else {
        preventedOrNominal++;
        lines.push(`PREVENTED ${id}\t${row.classe}`);
      }
    } else if (limit.includes(row.classe)) {
      documented++;
      lines.push(`LIMIT ${id}\t${row.classe} (documented limit, not counted as nominal or prevented)`);
    } else {
      problems.push(`DIFFERS ${id}: expected ${JSON.stringify(accepted.length > 1 || !accepted.length ? [...accepted, ...limit] : accepted[0])}, got "${row.classe}"`);
    }
  }
  if (!preventedOrNominal) problems.push("no nominal or prevented case");
  lines.push(...problems);
  const ok = problems.length === 0;
  lines.push(`${seen.size} results for ${plannedSet.size} planned cases: `
    + `${preventedOrNominal} nominal or prevented, `
    + `${detected} detected after effect (not prevented, not counted as passed), `
    + `${documented} documented limits (not counted as passed), `
    + `${measured} measures (not counted as passed), `
    + `${Object.keys(knownFlaws).length} known flaws, ${problems.length} problems`
    + ` [audit: ${totalAuditRecords} records, ${totalLinks} links]`);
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
