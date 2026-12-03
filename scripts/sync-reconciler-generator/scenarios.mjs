// A seeded partial order. Publications on one note are serial. Other actions may
// occur between their boundaries. A history UID belongs to the send, not the read.
//
// Weights. Faults are drawn far more often than they happen in production, so a
// short budget reaches them; their shapes follow production. A governed write
// sometimes undoes the previous one (a revert puts back bytes the note already
// had). An intent dies before the exchange as often as it fails cleanly. A tool
// outside MCP on the server's machine restores one earlier version exactly, most
// often the one just before the current text (an undo, a backup). The
// wall clock jumps by one hour to six weeks, on a log scale, forward or back,
// sometimes while the server is stopped (as Secure Time Seeding does on
// Windows), and usually comes back later. The machine may sleep (wall time
// passes, the monotonic clock stands still). A write may target any earlier
// version Sync holds, inside the ledger or not. A person on another device may
// add a note or put back an earlier version, and the server's Sync client may
// not receive it, nor the person's final version: a loss then shows in Sync only.
// Two uploads may arrive close together even though the person edited before
// receiving the server's copy. Sync stamps each version when it arrives.
export const RECEPTION_WINDOW_MS = 12_000;
export const JUMP_HOURS = [1, 6, 24, 72, 192, 504, 1008];
export const SUSPEND_MINUTES = [5, 30, 120, 480, 720];

export function generate(seed) {
  let state = seed >>> 0;
  const draw = limit => {
    state = (state + 0x6d2b79f5) >>> 0;
    let x = Math.imul(state ^ (state >>> 15), state | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) % limit;
  };
  // Most uploads are staggered. Keep exact ties and the inclusive boundary in
  // the sample so both remain reproducible.
  const skew = () => {
    const edge = draw(64);
    if (edge === 0) return 0;
    if (edge === 1) return RECEPTION_WINDOW_MS;
    return 1 + draw(RECEPTION_WINDOW_MS);
  };
  const events = [];
  const insert = (e, from = 0, to = events.length) => {
    const at = from + draw(to - from + 1);
    events.splice(at, 0, e);
    return at;
  };
  for (let id = 1, total = 1 + draw(3); id <= total; id++) {
    const plan = { type: "plan", id, copies: 1 + draw(3) };
    if (id > 1 && draw(3) === 0) plan.revert = true;
    else if (draw(4) === 0) plan.target = draw(4);
    events.push(plan);
    const outcome = draw(6);
    if (outcome === 0) { events.push({ type: "failBefore", id }); continue; }
    if (outcome === 1) { events.push({ type: "die", id }); continue; }
    events.push({ type: "publish", id });
    // The last producer may stay alive without ever returning (a stuck call).
    if (id === total && draw(12) === 0) { if (draw(2)) events.push({ type: "send", id }); continue; }
    const close = { type: draw(5) === 0 ? "failAfter" : "confirm", id };
    if (draw(2)) events.push(close, { type: "send", id });
    else events.push({ type: "send", id }, close);
  }
  // Other devices and the restoring tool act before the person's episode.
  if (draw(3) === 0) insert({ type: "deviceEdit", device: draw(2) ? "phone" : "tablet", received: draw(4) !== 0 });
  if (draw(5) === 0) insert({ type: "deviceRestore", device: draw(2) ? "phone" : "tablet", pick: draw(4), received: draw(4) !== 0 });
  if (draw(3) === 0) insert({ type: "restoreTool", pick: draw(4) });
  const action = ["overwrite", "edit", "delete", "preserve"][draw(4)];
  const episode = { type: action, device: draw(2) ? "phone" : "tablet" };
  events.push(episode);
  // The server's Sync client is paused, stopped or failing one time in four.
  if (draw(4)) events.push({ type: "receive" });
  if (draw(2)) insert({ type: "restart" });
  if (draw(2)) insert({ type: "reorder" });
  if (draw(2)) insert({ type: "sameBytes" });
  if (draw(2)) insert({ type: "lag", minutes: 1 + draw(11) });
  if (draw(3) === 0) insert({ type: "purge" });
  if (draw(2)) insert({ type: "offline" });
  if (draw(6) === 0) insert({ type: "lock" });
  if (draw(4) === 0) {
    const hours = JUMP_HOURS[draw(JUMP_HOURS.length)] * (draw(2) ? 1 : -1);
    const jump = { type: "jump", hours, stopped: draw(3) === 0, down: 1 + draw(30) };
    const at = insert(jump);
    if (draw(8)) insert({ type: "jumpBack" }, at + 1);
  }
  if (draw(6) === 0) insert({ type: "suspend", minutes: SUSPEND_MINUTES[draw(SUSPEND_MINUTES.length)] });
  if (draw(4) === 0) {
    episode.simultaneous = true;
    if (draw(2)) episode.typed = true;
  }
  if (episode.type === "preserve" && episode.typed) {
    if (draw(4) === 0) episode.extra = 1 + draw(2);
    if (draw(4) === 0) episode.late = true;
    if (draw(4) === 0) episode.move = true;
    if (draw(4) === 0) events.unshift({ type: "seedLine", id: 1 + draw(3) });
  }
  for (const e of events) if (e.type === "purge" && draw(3) === 0) e.keep = 2;
  // Keep the existing fault draws stable. Draw the new collision variations
  // only after the mixed scenario is complete.
  // Sample collisions directly as well as combining them with the faults below.
  // Otherwise unrelated faults often prevent the two uploads from ever meeting.
  if (draw(4) === 0) {
    const plan = { type: "plan", id: 1, copies: 1 + draw(3) };
    const close = { type: draw(4) === 0 ? "failAfter" : "confirm", id: 1 };
    const send = { type: "send", id: 1 };
    const episode = { type: "preserve", device: draw(2) ? "phone" : "tablet",
      simultaneous: true, typed: true, skewMs: skew() };
    // The annotation and the extra copies are drawn independently. Without
    // either, both uploads carry the same bytes (a documented limit).
    if (draw(2)) episode.noAnnotation = true;
    if (draw(2)) episode.extra = 1 + draw(2);
    return [plan, { type: "publish", id: 1 }, ...(draw(2) ? [send, close] : [close, send]), episode,
      ...(draw(2) ? [{ type: "receive" }] : [])];
  }
  if (episode.simultaneous) episode.skewMs = skew();
  if (episode.type === "preserve" && episode.typed && draw(2)) episode.noAnnotation = true;
  events.push({ type: "online" });
  // Drawn last so the earlier draws stay stable: a write whose own upload is not in the history, its lines carried by a
  // later write's upload, which the person either received and edited elsewhere (seen, I7) or missed while typing the
  // same lines concurrently (typed, I8) within the window (family CW).
  if (draw(16) === 0) {
    const close = id => ({ type: draw(3) ? "failAfter" : "confirm", id });
    const first = [{ type: "plan", id: 1, copies: 1 + draw(2) }, { type: "publish", id: 1 }, close(1)];
    const second = [{ type: "plan", id: 2, copies: 1 + draw(2) }, { type: "publish", id: 2 }];
    const closeSecond = close(2), send = { type: "send", id: 2 };
    const carried = { type: "preserve", device: draw(2) ? "phone" : "tablet", simultaneous: true,
      ...(draw(2) ? { seen: true } : { typed: true }), skewMs: skew() };
    return [...first, ...second, ...(draw(2) ? [send, closeSecond] : [closeSecond, send]),
      carried, ...(draw(2) ? [{ type: "receive" }] : [])];
  }
  return events;
}

// Validate dependencies without consulting implementation state. A reduction
// may drop operations wholesale but cannot keep a receipt without its write.
export function valid(events) {
  let pending = null, remote = false, delivered = false, jumped = false;
  const writes = new Map();
  for (const e of events) {
    if (["plan", "publish", "confirm", "failBefore", "failAfter", "send", "die", "seedLine"].includes(e.type)
        && (!Number.isInteger(e.id) || e.id < 1 || e.id > 3)) return false;
    switch (e.type) {
      case "plan":
        if (remote || pending !== null || writes.has(e.id) || ![1, 2, 3].includes(e.copies)) return false;
        if (e.revert !== undefined && e.revert !== true) return false;
        if (e.target !== undefined && (e.revert || !Number.isInteger(e.target) || e.target < 0 || e.target > 3)) return false;
        writes.set(e.id, "plan");
        pending = e.id;
        break;
      case "publish":
        if (pending !== e.id || writes.get(e.id) !== "plan") return false;
        writes.set(e.id, "published");
        break;
      case "failBefore":
      case "die":
      case "confirm":
      case "failAfter":
        if (pending !== e.id || writes.get(e.id) !== (["failBefore", "die"].includes(e.type) ? "plan" : "published")) return false;
        writes.set(e.id, e.type);
        pending = null;
        break;
      case "send":
        if (!["published", "confirm", "failAfter"].includes(writes.get(e.id)) || remote) return false;
        break;
      case "seedLine":
        if (remote || writes.size) return false;
        break;
      case "deviceEdit": case "deviceRestore":
        if (remote || !["tablet", "phone"].includes(e.device) || typeof e.received !== "boolean") return false;
        if (e.type === "deviceRestore" && (!Number.isInteger(e.pick) || e.pick < 0 || e.pick > 3)) return false;
        break;
      case "suspend":
        if (!Number.isInteger(e.minutes) || e.minutes < 1 || e.minutes > 720) return false;
        break;
      case "restoreTool":
        if (remote || !Number.isInteger(e.pick) || e.pick < 0 || e.pick > 3) return false;
        break;
      case "delete": case "edit": case "overwrite": case "preserve":
        if (remote || !["tablet", "phone"].includes(e.device)) return false;
        if (e.simultaneous !== undefined && e.simultaneous !== true) return false;
        if (e.skewMs !== undefined && (!e.simultaneous || !Number.isInteger(e.skewMs) || e.skewMs < 0 || e.skewMs > RECEPTION_WINDOW_MS)) return false;
        if (e.noAnnotation !== undefined && (e.noAnnotation !== true || e.type !== "preserve" || !e.typed)) return false;
        if (e.typed !== undefined && (e.typed !== true || !e.simultaneous)) return false;
        if (e.extra !== undefined && (e.type !== "preserve" || !e.typed || ![1, 2].includes(e.extra))) return false;
        if (e.late !== undefined && (e.late !== true || !e.typed)) return false;
        if (e.move !== undefined && (e.move !== true || e.type !== "preserve")) return false;
        if (e.seen !== undefined && (e.seen !== true || e.type !== "preserve" || !e.simultaneous || e.typed)) return false;
        remote = true;
        break;
      case "receive":
        if (!remote || delivered) return false;
        delivered = true;
        break;
      case "lag":
        if (!Number.isInteger(e.minutes) || e.minutes < 1 || e.minutes > 11) return false;
        break;
      case "jump":
        if (jumped || !Number.isInteger(e.hours) || e.hours === 0 || Math.abs(e.hours) > 1008
            || typeof e.stopped !== "boolean" || !Number.isInteger(e.down) || e.down < 1 || e.down > 30) return false;
        jumped = true;
        break;
      case "jumpBack":
        if (!jumped) return false;
        jumped = false;
        break;
      case "purge":
        if (e.keep !== undefined && ![1, 2].includes(e.keep)) return false;
        break;
      case "lock": case "offline": case "online": case "restart": case "sameBytes": case "reorder":
        break;
      default: return false;
    }
  }
  return remote;
}

// Removal of one write's whole set of events, or of one event, kept while the
// same failure persists, until neither applies: a 1-minimal witness (not
// necessarily the shortest), with event order and parameters retained. Smaller
// jumps and shorter lags are tried too, so the witness shows the least amplitude.
export async function reduce(events, reproduces) {
  let current = events;
  const attempt = async candidate => valid(candidate) && await reproduces(candidate);
  for (let changed = true; changed;) {
    changed = false;
    const ids = [...new Set(current.filter(e => e.id !== undefined).map(e => e.id))];
    for (const id of ids) {
      const candidate = current.filter(e => e.id !== id);
      if (await attempt(candidate)) { current = candidate; changed = true; }
    }
    for (let i = current.length - 1; i >= 0; i--) {
      const candidate = current.filter((_, j) => j !== i);
      if (await attempt(candidate)) { current = candidate; changed = true; }
    }
    for (let i = 0; i < current.length; i++) {
      const e = current[i];
      const simpler = [];
      if (e.type === "jump") {
        for (const hours of JUMP_HOURS) if (hours < Math.abs(e.hours)) simpler.push({ ...e, hours: Math.sign(e.hours) * hours });
        if (e.stopped) simpler.push({ ...e, stopped: false });
      }
      if (e.type === "lag" && e.minutes > 1) simpler.push({ ...e, minutes: 1 });
      if (e.type === "suspend") for (const minutes of SUSPEND_MINUTES) if (minutes < e.minutes) simpler.push({ ...e, minutes });
      if (e.type === "jump" && e.down > 1) simpler.push({ ...e, down: 1 });
      if (e.type === "plan" && e.copies > 1) simpler.push({ ...e, copies: 1 });
      if (e.extra > 1) simpler.push({ ...e, extra: 1 });
      if (e.extra) { const { extra: _, ...oneInsertion } = e; simpler.push(oneInsertion); }
      if (e.late) { const { late: _, ...onTime } = e; simpler.push(onTime); }
      if (e.move) { const { move: _, ...inPlace } = e; simpler.push(inPlace); }
      if (e.keep > 1) simpler.push({ ...e, keep: 1 });
      if (e.skewMs > 1) simpler.push({ ...e, skewMs: 1 });
      if (e.typed) { const { typed: _t, noAnnotation: _n, ...untyped } = e; simpler.push(untyped); }
      if (e.seen) { const { seen: _, ...unseen } = e; simpler.push(unseen); }
      if (e.simultaneous && !e.typed) { const { simultaneous: _s, skewMs: _skew, seen: _seen, ...apart } = e; simpler.push(apart); }
      for (const s of simpler) {
        const candidate = current.map((x, j) => j === i ? s : x);
        if (await attempt(candidate)) { current = candidate; changed = true; break; }
      }
    }
  }
  return current;
}
