// I7: an oracle of alert-note delivery that never asks the code under test what is due. It reads only what the
// reconciler recorded (each alert's identifier, path, state and finding, and which rows are incidents) and what the
// in-memory writer received, and it computes on its own:
// - the observed clock: per pass, the smaller of the wall and monotonic elapsed times, at most one hour, nothing
//   across a restart (the documented rule, replayed from the fixture's own clocks);
// - the episodes: an alert that reopens less than 30 observed minutes after it closed continues its episode; a new
//   identifier on the note sharing the operation or a cited line of an alert open, closed less than 30 minutes ago,
//   or first seen in the same pass, joins that alert's episode (the earliest); otherwise a new episode starts at this
//   pass;
// - membership: a failed history read with no lines or operation joins the history incident; a never-published write,
//   or a missing-content alert of unknown intent, whose cited occurrences are all still on the server's disk joins
//   the Sync delay incident while its episode is younger than six hours and no alert of the episode has a note;
// - deadlines: an individual alert's note at its episode's start plus 30 minutes; the history incident's note 30
//   minutes after its own episode began; the Sync delay incident's note once a member's episode lasted 30 minutes;
//   incidents reopen within 30 minutes like alerts. A written note's state follows its alert in the same pass.
// Each pass, a note created before its deadline is early, a due note not created is late, and both are violations
// with the expected and actual minute.
const MINUTE = 60_000, HOUR = 60 * MINUTE;
const GRACE = 30 * MINUTE, STABLE = 30 * MINUTE, DELAY_LIMIT = 6 * HOUR, STEP_MAX = HOUR;

const counts = lines => lines.reduce((m, l) => m.set(l, (m.get(l) ?? 0) + 1), new Map());
function present(disk, lines) {
  if (!lines.length) return undefined;
  const text = disk ?? "";
  const have = counts(text.split("\n").slice(0, text.endsWith("\n") ? -1 : undefined));
  return [...counts(lines)].every(([line, n]) => (have.get(line) ?? 0) >= n);
}
const historyMember = f => f.kind === "check_unverified" && f.checkFailure === "history" &&
  !f.missingLines.length && !f.revivedLines.length && !f.operationId;
const delayKind = f => f.missingLines.length > 0 && f.revivedLines.length === 0 &&
  (f.kind === "server_write_never_published" || (f.kind === "server_content_missing" && f.certainty === "intent_unknown"));

export function alertOracle({ enabled }) {
  let observed = 0, last = null, pass = 0, minute = 0;
  const alerts = new Map();      // alertId -> { path, finding, open, closedAt, episode, note: {state} | null }
  const episodes = [];           // { start, delay, delivered }
  const incidents = { history_unreachable: null, sync_delayed: null }; // { start, open, closedAt, noted }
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
    /** The fixture opened a new process: the next pass only sets the clock reference. */
    opened() { last = null; },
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
    /** After a pass: what the reconciler recorded, and what the disk holds. */
    sample(rows, disk, ledgerObserved) {
      if (!enabled) return;
      checks++;
      if (ledgerObserved !== observed) violation("clock", "observed", observed, ledgerObserved);
      const byId = new Map(rows.map(r => [r.alertId, r]));
      // Closings first: an alert that closes in this pass is a live episode for one that opens in it.
      for (const [id, a] of alerts) {
        const row = byId.get(id);
        if (a.open && row?.state !== "open") { a.open = false; a.closedAt = observed; }
      }
      const live = [...alerts.entries()].filter(([, a]) => a.open || observed - a.closedAt < GRACE);
      for (const row of rows) {
        if (row.path === "" || row.state !== "open") continue;
        let a = alerts.get(row.alertId);
        if (a?.open) { a.finding = row.finding; continue; }
        let episode = a && observed - a.closedAt < GRACE ? a.episode : undefined;
        if (episode === undefined) {
          const lines = new Set(row.finding.missingLines);
          const joined = live.filter(([id, c]) => id !== row.alertId && c.path === row.path &&
            ((row.finding.operationId && c.finding.operationId === row.finding.operationId) || c.finding.missingLines.some(l => lines.has(l))))
            .map(([, c]) => c.episode).sort((x, y) => episodes[x].start - episodes[y].start || x - y);
          episode = joined.length ? joined[0] : episodes.push({ start: observed, delay: false, delivered: false }) - 1;
        }
        if (!a) alerts.set(row.alertId, a = { path: row.path, note: null });
        Object.assign(a, { finding: row.finding, open: true, closedAt: null, episode });
        // Alerts first seen in the same pass that share an operation or a line share the episode.
        if (!live.some(([id]) => id === row.alertId)) live.push([row.alertId, a]);
      }
      // Membership, from the disk and the model's own episodes.
      const members = { history_unreachable: [], sync_delayed: [] }, individual = [];
      for (const [id, a] of alerts) {
        if (!a.open) continue;
        const e = episodes[a.episode];
        if (historyMember(a.finding)) members.history_unreachable.push(id);
        else if (delayKind(a.finding) && present(disk, a.finding.missingLines) === true && !a.note && !e.delivered &&
          observed - e.start < DELAY_LIMIT) { members.sync_delayed.push(id); e.delay = true; }
        else individual.push(id);
      }
      const history = incidentEpisode("history_unreachable", members.history_unreachable.length > 0);
      const delay = incidentEpisode("sync_delayed", members.sync_delayed.length > 0);
      // Notes created in this pass: each must be due now.
      const createdNow = created.filter(c => c.pass === pass);
      for (const c of createdNow) {
        const row = byId.get(c.alertId);
        if (row?.path === "") {
          const reason = row.finding.reason, incident = incidents[reason];
          const due = reason === "sync_delayed"
            ? members.sync_delayed.some(id => episodes[alerts.get(id).episode].start <= observed - 30 * MINUTE)
            : incident && observed - incident.start >= STABLE;
          if (!incident?.open || !due) violation("early", c.alertId, `${reason} incident not due`, `note at minute ${c.minute}`);
          else if (incident.noted) violation("duplicate", c.alertId, `one ${reason} note per incident episode`, `second note at minute ${c.minute}`);
          if (incident) Object.assign(incident, { noted: true, noteId: c.alertId, noteState: "open" });
          continue;
        }
        const a = alerts.get(c.alertId);
        const e = a && episodes[a.episode];
        if (!a?.open || !individual.includes(c.alertId)) violation("early", c.alertId, "not an open individual alert", `note at minute ${c.minute}`);
        else if (observed - e.start < STABLE) {
          violation("early", c.alertId, `due ${(e.start + STABLE - observed) / MINUTE} observed minutes later`, `note at minute ${c.minute}`);
        }
        if (a) { a.note = { state: "open" }; e.delivered = true; }
      }
      // Due notes not created: late.
      for (const id of individual) {
        const a = alerts.get(id), e = episodes[a.episode];
        if (!a.note && observed - e.start >= STABLE) {
          violation("late", id, `note due ${(observed - e.start - STABLE) / MINUTE} observed minutes ago`, `none at minute ${minute}`);
          a.note = { state: "open", late: true };
        }
      }
      for (const [reason, incident] of [["history_unreachable", history], ["sync_delayed", delay]]) {
        if (!incident?.open || incident.noted) continue;
        const due = reason === "sync_delayed"
          ? members.sync_delayed.some(id => episodes[alerts.get(id).episode].start <= observed - 30 * MINUTE)
          : observed - incident.start >= STABLE;
        if (due) { violation("late", reason, `${reason} incident note due`, `none at minute ${minute}`); incident.noted = true; }
      }
      // A written note's state follows its alert (or its incident) in the same pass.
      for (const incident of [history, delay]) {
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
