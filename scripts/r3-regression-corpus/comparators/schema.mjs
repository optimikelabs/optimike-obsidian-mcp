// Structural checks of the corpus. They never look at a comparator.
export const CLASSES = ["line-order", "identical-insertions", "extension-removal", "extension-exclusion", "path-purge",
  "sync-delay", "reappearance", "disappearance", "sync-overwrite", "alert-identity", "confirmation-delay", "retention"];
export const VIEWS = ["journal", "reconciler", "alerts", "purge"];
// Themes of the questions left to the owner (README, "Pending decisions").
export const THEMES = ["order-ambiguous", "documented-limit", "intention", "significant-form", "extension-scope",
  "reappearance-identity", "retention-purge", "alert-shape", "unseen-version"];
export const OBSERVATION_LIMIT_CATEGORIES = ["limite-experience", "impossibilite-observation"];
const AUTHORS = /^(A|B|server|sync|external|extension:[\w .-]+|obsidian:[\w-]+)$/u;
const FAULTY_JUDGES = ["throw", "silent"];

export function validateCorpus(witnesses, decisions) {
  const errors = [];
  const ids = new Set();
  const known = new Set(decisions.map(d => d.id));
  for (const w of witnesses) {
    const at = `${w.file}#${w.id}`;
    if (!w.id || ids.has(w.id)) errors.push(`${at}: missing or duplicate id`);
    ids.add(w.id);
    if (!CLASSES.includes(w.class)) errors.push(`${at}: unknown class ${w.class}`);
    if (!Array.isArray(w.sources) || !w.sources.length) errors.push(`${at}: sources required`);
    if (!Array.isArray(w.decisions)) errors.push(`${at}: decisions must be a list`);
    for (const d of w.decisions ?? []) if (!known.has(d)) errors.push(`${at}: unknown decision ${d}`);
    if (!(w.decisions ?? []).length && !w.pendingDecision) errors.push(`${at}: a verdict needs a decision or a pendingDecision`);
    if (w.pendingDecision !== undefined && (typeof w.pendingDecision !== "string" || !w.pendingDecision.trim() || !THEMES.includes(w.pendingTheme))) errors.push(`${at}: a pendingDecision needs its question and a pendingTheme (${THEMES.join("|")})`);
    if (w.pendingTheme !== undefined && w.pendingDecision === undefined) errors.push(`${at}: pendingTheme without pendingDecision`);
    if (!Array.isArray(w.views) || !w.views.length || w.views.some(v => !VIEWS.includes(v))) errors.push(`${at}: views must list ${VIEWS.join("|")}`);
    if (!w.versions || typeof w.versions !== "object") errors.push(`${at}: versions required`);
    if (!w.expect || typeof w.expect !== "object" || Array.isArray(w.expect)) errors.push(`${at}: expect required`);
    if (w.documentary !== undefined && (typeof w.documentary !== "string" || !w.documentary.trim())) errors.push(`${at}: documentary must give the reason the witness cannot run`);
    if (w.observationLimit !== undefined) {
      const ol = w.observationLimit;
      if (!ol || typeof ol !== "object" || Array.isArray(ol)) errors.push(`${at}: observationLimit must be an object`);
      else {
        if (!OBSERVATION_LIMIT_CATEGORIES.includes(ol.category)) errors.push(`${at}: observationLimit.category must be ${OBSERVATION_LIMIT_CATEGORIES.join("|")}`);
        if (typeof ol.frontier !== "string" || !ol.frontier.trim()) errors.push(`${at}: observationLimit.frontier must be a non-empty text`);
        if (typeof ol.retryCondition !== "string" || !ol.retryCondition.trim()) errors.push(`${at}: observationLimit.retryCondition must be a non-empty text`);
      }
      if (typeof w.documentary !== "string" || !w.documentary.trim()) errors.push(`${at}: an observationLimit witness must be documentary (never run or counted as passed)`);
      if (w.calibration) errors.push(`${at}: an observationLimit witness cannot be a calibration`);
    }
    if (w.purge !== undefined) {
      const p = w.purge;
      if (!p || typeof p !== "object" || Array.isArray(p)) errors.push(`${at}: purge config must be an object`);
      else {
        if ("maxBytes" in p && (!Number.isInteger(p.maxBytes) || p.maxBytes <= 0)) errors.push(`${at}: purge.maxBytes must be a positive integer`);
        if ("retentionDays" in p && (!Number.isInteger(p.retentionDays) || p.retentionDays <= 0)) errors.push(`${at}: purge.retentionDays must be a positive integer`);
        if ("faultyJudge" in p && !FAULTY_JUDGES.includes(p.faultyJudge)) errors.push(`${at}: purge.faultyJudge must be ${FAULTY_JUDGES.join("|")}`);
        if ("padToBytes" in p) {
          if (!p.padToBytes || typeof p.padToBytes !== "object" || Array.isArray(p.padToBytes)) errors.push(`${at}: purge.padToBytes must be an object`);
          else for (const [vid, n] of Object.entries(p.padToBytes)) {
            if (!(vid in (w.versions ?? {}))) errors.push(`${at}: purge.padToBytes names unknown version ${vid}`);
            if (!Number.isInteger(n) || n <= 0) errors.push(`${at}: purge.padToBytes.${vid} must be a positive integer`);
          }
        }
      }
    }
    // An expectation either says something checkable or is refused: a null alert, an empty list or an empty statement
    // would otherwise be judged "réussite" without anything being verified.
    const e = w.expect && typeof w.expect === "object" ? w.expect : {};
    if ("alert" in e && typeof e.alert !== "boolean") errors.push(`${at}: expect.alert must be true or false`);
    // `lines: []` is allowed (an order loss removes no line); `recoverable` or `purgeable` alone can make a verdict, so neither is ever empty.
    for (const key of ["lost", "lines", "recoverable", "purgeable"]) {
      if (key in e && (!Array.isArray(e[key]) || e[key].some(x => typeof x !== "string" || !x))) errors.push(`${at}: expect.${key} must be a list of non-empty strings`);
    }
    if ("recoverable" in e && Array.isArray(e.recoverable) && !e.recoverable.length) errors.push(`${at}: expect.recoverable must not be empty`);
    if ("purgeable" in e && Array.isArray(e.purgeable) && !e.purgeable.length) errors.push(`${at}: expect.purgeable must not be empty`);
    if (Array.isArray(e.recoverable) && Array.isArray(e.purgeable)) {
      const overlap = e.purgeable.filter(id => e.recoverable.includes(id));
      if (overlap.length) errors.push(`${at}: expect.purgeable and expect.recoverable overlap on ${overlap.join(", ")}`);
    }
    if ("humanSaveIntact" in e && typeof e.humanSaveIntact !== "boolean") errors.push(`${at}: expect.humanSaveIntact must be true or false`);
    if ("statement" in e && (typeof e.statement !== "string" || !e.statement.trim())) errors.push(`${at}: expect.statement must be a non-empty text`);
    if ("grouping" in e && (!e.grouping || typeof e.grouping !== "object" || !Object.keys(e.grouping).length)) errors.push(`${at}: expect.grouping must say something`);
    if ("closed" in e && typeof e.closed !== "boolean") errors.push(`${at}: expect.closed must be true or false`);
    if ("alertsTotal" in e && !Number.isInteger(e.alertsTotal)) errors.push(`${at}: expect.alertsTotal must be an integer`);
    if (w.expect && !("alert" in e) && !e.grouping && !e.recoverable && !e.purgeable && !e.statement) errors.push(`${at}: expect says nothing`);
    if (w.calibration && e.alert !== true) errors.push(`${at}: a calibration loss needs expect.alert true`);
    let last = -Infinity;
    for (const [i, ev] of (w.events ?? []).entries()) {
      if (typeof ev.at !== "number") errors.push(`${at}: event ${i} needs a numeric at`);
      if (ev.at < last) errors.push(`${at}: event ${i} goes back in time`);
      last = ev.at;
      for (const key of ["write", "upload"]) {
        if (key in ev && ev[key] !== null && !(ev[key] in (w.versions ?? {}))) errors.push(`${at}: event ${i} names unknown version ${ev[key]}`);
      }
      if ("write" in ev && (!ev.device || !AUTHORS.test(ev.by ?? ""))) errors.push(`${at}: event ${i} write needs device and by`);
      if (ev.serverWrite) for (const k of ["before", "after"]) {
        const v = ev.serverWrite[k];
        if (v !== null && !(v in (w.versions ?? {}))) errors.push(`${at}: event ${i} serverWrite.${k} unknown`);
      }
    }
    for (const id of [...(w.expect?.lost ?? []), ...(w.expect?.recoverable ?? []), ...(w.expect?.purgeable ?? [])]) {
      if (!(id in (w.versions ?? {}))) errors.push(`${at}: expect names unknown version ${id}`);
    }
  }
  return errors;
}
