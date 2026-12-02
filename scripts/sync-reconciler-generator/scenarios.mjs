// A seeded partial order. Publications on one note are serial. Other actions may
// occur between their boundaries. A history UID belongs to the send, not the read.
export function generate(seed) {
  let state = seed >>> 0;
  const draw = limit => {
    state = (state + 0x6d2b79f5) >>> 0;
    let x = Math.imul(state ^ (state >>> 15), state | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) % limit;
  };
  const events = [];
  const insert = e => events.splice(draw(events.length + 1), 0, e);
  for (let id = 1, total = 1 + draw(3); id <= total; id++) {
    events.push({ type: "plan", id, copies: 1 + draw(3) });
    if (draw(6) === 0) {
      events.push({ type: "failBefore", id });
      continue;
    }
    events.push({ type: "publish", id });
    const close = { type: draw(5) === 0 ? "failAfter" : "confirm", id };
    if (draw(2)) events.push(close, { type: "send", id });
    else events.push({ type: "send", id }, close);
  }
  const action = ["overwrite", "edit", "delete", "preserve"][draw(4)];
  events.push({ type: action, device: draw(2) ? "phone" : "tablet" }, { type: "receive" });
  if (draw(2)) insert({ type: "restart" });
  if (draw(2)) insert({ type: "reorder" });
  if (draw(2)) insert({ type: "sameBytes" });
  if (draw(2)) insert({ type: "lag", minutes: 1 + draw(11) });
  if (draw(3) === 0) insert({ type: "purge" });
  if (draw(2)) insert({ type: "offline" });
  if (draw(6) === 0) insert({ type: "lock" });
  events.push({ type: "online" });
  return events;
}

// Validate dependencies without consulting implementation state. A reduction
// may drop operations wholesale but cannot keep a receipt without its write.
export function valid(events) {
  let pending = null, remote = false, delivered = false;
  const writes = new Map();
  for (const e of events) {
    if (["plan", "publish", "confirm", "failBefore", "failAfter", "send"].includes(e.type)
        && (!Number.isInteger(e.id) || e.id < 1 || e.id > 3)) return false;
    switch (e.type) {
      case "plan":
        if (remote || pending !== null || writes.has(e.id) || ![1, 2, 3].includes(e.copies)) return false;
        writes.set(e.id, "plan");
        pending = e.id;
        break;
      case "publish":
        if (pending !== e.id || writes.get(e.id) !== "plan") return false;
        writes.set(e.id, "published");
        break;
      case "failBefore":
      case "confirm":
      case "failAfter":
        if (pending !== e.id || writes.get(e.id) !== (e.type === "failBefore" ? "plan" : "published")) return false;
        writes.set(e.id, e.type);
        pending = null;
        break;
      case "send":
        if (!["published", "confirm", "failAfter"].includes(writes.get(e.id)) || remote) return false;
        break;
      case "delete": case "edit": case "overwrite": case "preserve":
        if (remote || !["tablet", "phone"].includes(e.device)) return false;
        remote = true;
        break;
      case "receive":
        if (!remote || delivered) return false;
        delivered = true;
        break;
      case "lag":
        if (!Number.isInteger(e.minutes) || e.minutes < 1 || e.minutes > 11) return false;
        break;
      case "lock": case "purge": case "offline": case "online": case "restart": case "sameBytes": case "reorder":
        break;
      default: return false;
    }
  }
  return delivered;
}

function* subsequences(events, size, offset = 0, prefix = []) {
  if (prefix.length === size) { yield prefix.slice(); return; }
  for (let i = offset; i <= events.length - size + prefix.length; i++) {
    prefix.push(events[i]);
    yield* subsequences(events, size, i + 1, prefix);
    prefix.pop();
  }
}

// Cardinality order, not greedy deletion: the first match is a shortest
// valid subsequence of this particular witness, with its parameters retained.
export async function shortest(events, reproduces) {
  for (let n = 1; n < events.length; n++) {
    for (const candidate of subsequences(events, n)) {
      if (valid(candidate) && await reproduces(candidate)) return candidate;
    }
  }
  return events;
}
