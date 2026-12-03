// Structural checks of the corpus. They never look at a comparator.
export const CLASSES = ["line-order", "identical-insertions", "extension-removal", "extension-exclusion", "path-purge",
  "sync-delay", "reappearance", "disappearance", "sync-overwrite", "alert-identity", "confirmation-delay", "retention"];
export const VIEWS = ["journal", "reconciler", "alerts", "purge"];
// Themes of the questions left to the owner (README, "Pending decisions").
export const THEMES = ["own-removal", "order-ambiguous", "form-outside-extensions", "extension-scope", "documented-limit",
  "reappearance-identity", "retention-purge", "alert-shape", "noise", "unseen-version"];
const AUTHORS = /^(A|B|server|sync|external|extension:[\w .-]+|obsidian:[\w-]+)$/u;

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
    if (w.pendingDecision !== undefined && (typeof w.pendingDecision !== "string" || !THEMES.includes(w.pendingTheme))) errors.push(`${at}: a pendingDecision needs its question and a pendingTheme (${THEMES.join("|")})`);
    if (w.pendingTheme !== undefined && w.pendingDecision === undefined) errors.push(`${at}: pendingTheme without pendingDecision`);
    if (!Array.isArray(w.views) || !w.views.length || w.views.some(v => !VIEWS.includes(v))) errors.push(`${at}: views must list ${VIEWS.join("|")}`);
    if (!w.versions || typeof w.versions !== "object") errors.push(`${at}: versions required`);
    if (!w.expect || typeof w.expect !== "object") errors.push(`${at}: expect required`);
    if (w.documentary !== undefined && (typeof w.documentary !== "string" || !w.documentary)) errors.push(`${at}: documentary must give the reason the witness cannot run`);
    if (w.expect && !("alert" in w.expect) && !w.expect.grouping && !w.expect.recoverable && !w.expect.statement) errors.push(`${at}: expect says nothing`);
    let last = -Infinity;
    for (const [i, e] of (w.events ?? []).entries()) {
      if (typeof e.at !== "number") errors.push(`${at}: event ${i} needs a numeric at`);
      if (e.at < last) errors.push(`${at}: event ${i} goes back in time`);
      last = e.at;
      for (const key of ["write", "upload"]) {
        if (key in e && e[key] !== null && !(e[key] in (w.versions ?? {}))) errors.push(`${at}: event ${i} names unknown version ${e[key]}`);
      }
      if ("write" in e && (!e.device || !AUTHORS.test(e.by ?? ""))) errors.push(`${at}: event ${i} write needs device and by`);
      if (e.serverWrite) for (const k of ["before", "after"]) {
        const v = e.serverWrite[k];
        if (v !== null && !(v in (w.versions ?? {}))) errors.push(`${at}: event ${i} serverWrite.${k} unknown`);
      }
    }
    for (const id of [...(w.expect?.lost ?? []), ...(w.expect?.recoverable ?? [])]) {
      if (!(id in (w.versions ?? {}))) errors.push(`${at}: expect names unknown version ${id}`);
    }
  }
  return errors;
}
