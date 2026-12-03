// I7: an oracle of alert-note delivery that never asks the code under test what is due. It reads only what the
// reconciler recorded (each alert's identifier, path, state and finding, and which rows are incidents), the inputs it
// was given (the server's disk, the governed writes, the Sync versions its last check judged, the findings of the
// note's detection) and what the in-memory writer received, and it computes on its own:
// - the observed clock: per pass, the smaller of the wall and monotonic elapsed times, at most one hour, nothing
//   across a restart (the documented rule, replayed from the fixture's own clocks);
// - rule 1, line by line: a cited line is late only when the alert can come from a late upload, the server's copy holds
//   every occurrence the last governed result has, each in every longest common subsequence of the two (an occurrence
//   matched to any equal line; it is in every one when the common length drops without it), no Sync version the last check judged held it there
//   (with no check in this process: only if the model had it late), and no open disappearance of the model holds it.
//   An alert row whose lines are all late is a Sync delay member; any other row citing lines is a disappearance, a real
//   loss when the copy lost one of its lines in its place or Sync lost it (a judged version held it there, the newest
//   no longer does) and the alert can judge;
// - the episodes: a disappearance is its own episode, kept while it is open and when it reopens less than 30 observed
//   minutes after it closed; other new identifiers on the note seen in one pass and linked to each other (the operation,
//   or a cited line) form one group and join the earliest linked live episode, or start one at this pass;
// - deadlines: a real loss's note in the pass that records it; another individual alert's note at its episode's start
//   plus 30 minutes; the history incident's note 30 minutes after its own episode began; the Sync delay incident's note
//   once a member's episode lasted 30 minutes; the six-hour incident's note as soon as a late line has waited six hours
//   (counted per line). Incidents reopen within 30 minutes like alerts. A written note's state follows its alert in the
//   same pass.
// Each pass, a note created before its deadline is early, a due note not created is late, and both are violations
// with the expected and actual minute.
const MINUTE = 60_000, HOUR = 60 * MINUTE;
const GRACE = 30 * MINUTE, STABLE = 30 * MINUTE, DELAY_LIMIT = 6 * HOUR, STEP_MAX = HOUR;

const linesOf = text => {
  if (text === null || text === undefined) return [];
  const lines = text.replace(/\r\n?/gu, "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
};
const keyed = lines => {
  const seen = new Map();
  return lines.filter(l => l.trim()).map(l => { seen.set(l, (seen.get(l) ?? 0) + 1); return `${l}#${seen.get(l)}`; });
};
/**
 * The occurrences of `reference` that every longest common subsequence with `copy` keeps (forward and backward tables):
 * lines are compared, so an occurrence may match any equal line of the copy (a copy of it added elsewhere moves nothing).
 */
function kept(reference, copy) {
  const keys = keyed(reference), a = reference.filter(l => l.trim()), b = copy.filter(l => l.trim()), n = a.length, m = b.length;
  const F = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  const B = Array.from({ length: n + 2 }, () => new Array(m + 2).fill(0));
  for (let i = 1; i <= n; i++) for (let j = 1; j <= m; j++) F[i][j] = a[i - 1] === b[j - 1] ? F[i - 1][j - 1] + 1 : Math.max(F[i - 1][j], F[i][j - 1]);
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) B[i][j] = a[i] === b[j] ? B[i + 1][j + 1] + 1 : Math.max(B[i + 1][j], B[i][j + 1]);
  const total = F[n][m], out = new Set();
  for (let i = 0; i < n; i++) {
    let without = 0;
    for (let j = 0; j <= m; j++) without = Math.max(without, F[i][j] + B[i + 1][j]);
    if (without < total) out.add(keys[i]);
  }
  return out;
}
const occurrences = (lines, line) => lines.filter(l => l === line).length;
const inPlace = (reference, copy, line, cache) => {
  const need = line.trim() ? occurrences(reference, line) : 0;
  if (!need) return false;
  const key = reference.join("\n") + "\u0001" + copy.join("\n");
  if (!cache.has(key)) cache.set(key, kept(reference, copy));
  const set = cache.get(key);
  for (let k = 1; k <= need; k++) if (!set.has(`${line}#${k}`)) return false;
  return true;
};
const historyMember = f => f.kind === "check_unverified" && f.checkFailure === "history" &&
  !f.missingLines.length && !f.revivedLines.length && !f.operationId;
function canBeLate(f) {
  if (f.kind === "server_write_never_published" || (f.kind === "server_content_missing" && f.certainty === "intent_unknown")) return f.missingLines;
  if (f.kind === "local_copy_diverged" && f.reason === "server_copy_differs_from_sync_head") return f.revivedLines;
  if (f.kind === "local_copy_diverged" && f.reason === "local_copy_order_differs") return f.missingLines;
  return [];
}
const UNSURE = new Set(["ambiguous_occurrence", "reception_not_proven", "place_not_found", "kept_in_conflict_copy", "raw_floor_ambiguous",
  "raw_floor_restored", "raw_floor_deleted", "format_equivalent", "plausible_retouch", "ledger_invariant_restored", "ledger_invariant_deleted",
  "ledger_invariant_ambiguous", "local_copy_missing", "local_copy_unreadable", "publication_unconfirmed"]);
const judges = f => f.kind !== "check_unverified" && f.kind !== "deleted_note_restored" && f.certainty !== "unknown" && !UNSURE.has(f.reason ?? "");
const cited = f => [...f.missingLines, ...f.revivedLines];
const linked = (f, g) => Boolean(f.operationId && f.operationId === g.operationId) || cited(f).some(l => cited(g).includes(l));

export function alertOracle({ enabled }) {
  let observed = 0, last = null, pass = 0, minute = 0, judgedHere = false;
  const alerts = new Map();      // alertId -> { path, finding, open, closedAt, episode, lost, proven, note: {state} | null }
  const episodes = [];           // { start }
  const incidents = { history_unreachable: null, sync_delayed: null, sync_delay_exceeded: null }; // { start, open, closedAt, noted }
  const lateSince = new Map();   // line -> observed time it was first late (the six-hour bound counts per line)
  const created = [], patched = [], violations = [];
  let checks = 0;
  const violation = (kind, id, expected, actual) => violations.push({ invariant: "I7", id, expected, actual: `${kind}: ${actual}` });

  function incidentEpisode(reason, active) {
    let current = incidents[reason];
    if (active) {
      if (!current || (!current.open && observed - current.closedAt >= GRACE)) current = incidents[reason] = { start: observed, open: true, noted: false };
      else current.open = true;
    } else if (current?.open) { current.open = false; current.closedAt = observed; }
    return current;
  }

  return {
    /** The fixture opened a new process: the next pass only sets the clock reference; no check judged Sync yet. */
    opened() { last = null; judgedHere = false; },
    /** Before a pass: replay the observed clock from the fixture's wall and monotonic clocks. */
    clock(wall, mono, realMinute) {
      if (last) {
        const step = Math.min(mono - last.mono, wall - last.wall, STEP_MAX);
        if (step > 0) observed += Math.floor(step);
      }
      last = { wall, mono };
      pass++;
      minute = realMinute;
    },
    observed: () => observed,
    /** The writer created a note (its key starts with the alert identifier). */
    create(alertId) { created.push({ alertId, pass, minute }); },
    setState(alertId, state) { patched.push({ alertId, state, pass }); },
    /** After a pass: what the reconciler recorded, and the inputs it had (disk, governed writes, judged versions). */
    sample(rows, disk, ledgerObserved, { writes = [], judged, findings = [] } = {}) {
      if (!enabled) return;
      checks++;
      if (judged) judgedHere = true;
      if (ledgerObserved !== observed) violation("clock", "observed", observed, ledgerObserved);
      const byId = new Map(rows.map(r => [r.alertId, r]));
      const cache = new Map();
      const reference = (() => { const w = writes.filter(x => x.afterText !== null).at(-1); return w ? linesOf(w.afterText) : undefined; })();
      const copy = disk === null ? [] : linesOf(disk);
      // The judged versions, oldest first; a deleted version (null) holds nothing.
      const versions = (judged ?? []).map(t => t === null ? null : linesOf(t));
      // Disappeared lines the model holds open from the previous pass: a loss never turns back into a delay.
      const disappeared = new Set([...alerts.values()].filter(a => a.open && a.lost).flatMap(a => cited(a.finding)));
      const wasLate = new Set(lateSince.keys());
      const judge = (f, line) => {
        const local = reference ? inPlace(reference, copy, line, cache) : false;
        const lostLocally = Boolean(reference) && !local && line.trim() !== "" && reference.includes(line);
        const holds = v => v !== null && (reference && reference.includes(line) ? inPlace(reference, v, line, cache) : v.includes(line));
        const held = versions.some(holds);
        // Sync lost the line: a version held it, the newest no longer does.
        const lostInSync = held && !holds(versions.at(-1));
        const neverInSync = judgedHere ? !held : wasLate.has(line);
        const late = canBeLate(f).includes(line) && local && neverInSync && !disappeared.has(line);
        return { late, proven: !late && (lostLocally || (judgedHere && lostInSync)) && judges(f) };
      };
      // Closings first: an alert that closes in this pass is a live episode for one that opens in it.
      for (const [id, a] of alerts) {
        const row = byId.get(id);
        if (a.open && row?.state !== "open") { a.open = false; a.closedAt = observed; }
      }
      const live = [...alerts.entries()].filter(([, a]) => !a.lost && (a.open || observed - a.closedAt < GRACE));
      const fresh = [];
      for (const row of rows) {
        if (row.path === "" || row.state !== "open") continue;
        const verdicts = cited(row.finding).map(line => judge(row.finding, line));
        const lost = verdicts.length > 0 && !verdicts.every(v => v.late);
        // Proof comes from the note's current detection (a recorded finding is not a new reading): a disappearance gathers
        // the alerts citing its lines, and one that proves a line lost proves it.
        const proven = lost && findings.some(f => cited(f).some(line => cited(row.finding).includes(line) && judge(f, line).proven));
        const a = alerts.get(row.alertId);
        if (a?.open || (a && observed - a.closedAt < GRACE)) {
          Object.assign(a, { finding: row.finding, open: true, closedAt: null, proven: a.proven || proven });
          if (lost && !a.lost) { a.lost = true; a.episode = episodes.push({ start: observed }) - 1; }
          continue;
        }
        if (lost) {
          alerts.set(row.alertId, { path: row.path, note: null, finding: row.finding, open: true, closedAt: null, lost: true, proven,
            episode: episodes.push({ start: observed }) - 1 });
          continue;
        }
        fresh.push(row);
      }
      // The fresh identifiers, grouped by links among themselves (transitively), each group in one episode.
      const groupOf = fresh.map((_, i) => i);
      for (let changed = true; changed;) {
        changed = false;
        for (let i = 0; i < fresh.length; i++) for (let j = 0; j < fresh.length; j++) {
          if (fresh[i].path === fresh[j].path && groupOf[j] > groupOf[i] && linked(fresh[i].finding, fresh[j].finding)) {
            groupOf[j] = groupOf[i]; changed = true;
          }
        }
      }
      for (const g of new Set(groupOf)) {
        const members = fresh.filter((_, i) => groupOf[i] === g);
        const ids = new Set(members.map(m => m.alertId));
        const joined = live.filter(([id, c]) => !ids.has(id) && c.path === members[0].path && members.some(m => linked(m.finding, c.finding)))
          .map(([, c]) => c.episode).sort((x, y) => episodes[x].start - episodes[y].start || x - y);
        const episode = joined.length ? joined[0] : episodes.push({ start: observed }) - 1;
        for (const m of members) {
          let a = alerts.get(m.alertId);
          if (!a) alerts.set(m.alertId, a = { path: m.path, note: null, lost: false, proven: false });
          Object.assign(a, { finding: m.finding, open: true, closedAt: null, episode });
        }
      }
      // Membership, from the model's own verdicts.
      const members = { history_unreachable: [], sync_delayed: [] }, individual = [];
      const lateNow = new Set();
      for (const [id, a] of alerts) {
        if (!a.open) continue;
        if (historyMember(a.finding)) members.history_unreachable.push(id);
        else if (!a.lost && cited(a.finding).length) { members.sync_delayed.push(id); for (const l of cited(a.finding)) lateNow.add(l); }
        else individual.push(id);
      }
      for (const line of [...lateSince.keys()]) if (!lateNow.has(line)) lateSince.delete(line);
      for (const line of lateNow) if (!lateSince.has(line)) lateSince.set(line, observed);
      const exceeded = members.sync_delayed.length > 0 && [...lateSince.values()].some(since => observed - since >= DELAY_LIMIT);
      const history = incidentEpisode("history_unreachable", members.history_unreachable.length > 0);
      const delay = incidentEpisode("sync_delayed", members.sync_delayed.length > 0);
      const longDelay = incidentEpisode("sync_delay_exceeded", exceeded);
      const incidentDue = reason => reason === "sync_delayed"
        ? members.sync_delayed.some(id => episodes[alerts.get(id).episode].start <= observed - 30 * MINUTE)
        : reason === "sync_delay_exceeded" ? exceeded : incidents[reason] && observed - incidents[reason].start >= STABLE;
      const dueAt = a => a.lost && a.proven ? -Infinity : episodes[a.episode].start + STABLE;
      // Notes created in this pass: each must be due now.
      for (const c of created.filter(x => x.pass === pass)) {
        const row = byId.get(c.alertId);
        if (row?.path === "") {
          const reason = row.finding.reason, incident = incidents[reason];
          if (!incident?.open || !incidentDue(reason)) violation("early", c.alertId, `${reason} incident not due`, `note at minute ${c.minute}`);
          else if (incident.noted) violation("duplicate", c.alertId, `one ${reason} note per incident episode`, `second note at minute ${c.minute}`);
          if (incident) Object.assign(incident, { noted: true, noteId: c.alertId, noteState: "open" });
          continue;
        }
        const a = alerts.get(c.alertId);
        if (!a?.open || !individual.includes(c.alertId)) violation("early", c.alertId, "not an open individual alert", `note at minute ${c.minute}`);
        else if (observed < dueAt(a)) {
          violation("early", c.alertId, `due ${(dueAt(a) - observed) / MINUTE} observed minutes later`, `note at minute ${c.minute}`);
        }
        if (a) a.note = { state: "open" };
      }
      // Due notes not created: late.
      for (const id of individual) {
        const a = alerts.get(id);
        if (!a.note && observed >= dueAt(a)) {
          violation("late", id, a.lost && a.proven ? "a real loss is noted in the pass that records it"
            : `note due ${(observed - dueAt(a)) / MINUTE} observed minutes ago`, `none at minute ${minute}`);
          a.note = { state: "open", late: true };
        }
      }
      for (const [reason, incident] of [["history_unreachable", history], ["sync_delayed", delay], ["sync_delay_exceeded", longDelay]]) {
        if (!incident?.open || incident.noted) continue;
        if (incidentDue(reason)) { violation("late", reason, `${reason} incident note due`, `none at minute ${minute}`); incident.noted = true; }
      }
      // A written note's state follows its alert (or its incident) in the same pass.
      for (const incident of [history, delay, longDelay]) {
        if (!incident?.noteId) continue;
        const wanted = incident.open ? "open" : "closed";
        const patch = patched.filter(p => p.alertId === incident.noteId && p.pass === pass).at(-1);
        if (patch) incident.noteState = patch.state;
        if (incident.noteState !== wanted) {
          violation("state", incident.noteId, `incident note ${wanted}`, `note ${incident.noteState} at minute ${minute}`);
          incident.noteState = wanted;
        }
      }
      for (const [id, a] of alerts) {
        if (!a.note || a.note.late) continue;
        const wanted = a.open ? "open" : "closed";
        const patch = patched.filter(p => p.alertId === id && p.pass === pass).at(-1);
        if (patch) a.note.state = patch.state;
        if (a.note.state !== wanted) { violation("state", id, `note ${wanted}`, `note ${a.note.state} at minute ${minute}`); a.note.state = wanted; }
      }
    },
    result: () => ({ violations, checks }),
  };
}
