import { materialize } from "./corpus.mjs";

function signatureValue(value) {
  if (Array.isArray(value)) {
    return value.map((entry) => entry && typeof entry === "object"
      ? Object.fromEntries(Object.entries(entry).filter(([key]) => key !== "position"))
      : entry);
  }
  return value;
}

export function difference({ surface, scope, native, headless }) {
  if (surface === "note-content" || surface === "link-position") return JSON.stringify([surface, scope]);
  const expected = signatureValue(native);
  const actual = signatureValue(headless);
  if (Array.isArray(expected) && Array.isArray(actual)) {
    const unpaired = (left, right) => {
      const seen = right.map((entry) => JSON.stringify(entry));
      const delta = [];
      for (const value of left.map((entry) => JSON.stringify(entry))) {
        const match = seen.indexOf(value);
        if (match === -1) delta.push(value);
        else seen.splice(match, 1);
      }
      return delta.sort();
    };
    return JSON.stringify([surface, scope, unpaired(expected, actual), unpaired(actual, expected)]);
  }
  if (expected && actual && typeof expected === "object" && typeof actual === "object") {
    const keys = [...new Set([...Object.keys(expected), ...Object.keys(actual)])].sort();
    return JSON.stringify([surface, scope, keys.flatMap((key) =>
      JSON.stringify(expected[key]) === JSON.stringify(actual[key]) ? [] : [[key, expected[key], actual[key]]])]);
  }
  return JSON.stringify([surface, scope, expected, actual]);
}

export function targetMismatches(report) {
  // The legacy local query deliberately scans Markdown without persisted
  // view filters. Keep its results in the raw report, outside selector parity.
  return report.mismatches.filter(({ surface }) => surface !== "local-bases-query");
}

export async function minimize(initial, mismatch, evaluate) {
  const signature = difference(mismatch);
  let spec = initial;
  let result = await evaluate(spec);
  if (!targetMismatches(result.report).some((row) => difference(row) === signature)) {
    throw new Error("The initial corpus does not reproduce the requested mismatch");
  }
  const { groups } = materialize(initial);
  const active = () => {
    const dropped = new Set(spec.omit ?? []);
    return groups.filter(({ id }) => !dropped.has(id));
  };
  async function remove(ids) {
    const candidate = { seed: spec.seed, omit: [...new Set([...(spec.omit ?? []), ...ids])].sort() };
    const observation = await evaluate(candidate);
    if (!targetMismatches(observation.report).some((row) => difference(row) === signature)) return false;
    spec = candidate;
    result = observation;
    return true;
  }
  async function reduce(units) {
    let whole = units();
    let partitions = 1;
    while (whole.length) {
      const size = Math.ceil(whole.length / partitions);
      let reduced = false;
      for (let start = 0; start < whole.length; start += size) {
        if (await remove(whole.slice(start, start + size))) {
          whole = units();
          partitions = Math.min(whole.length, Math.max(1, partitions - 1));
          reduced = true;
          break;
        }
      }
      if (reduced) continue;
      if (size === 1) return;
      partitions = Math.min(whole.length, partitions * 2);
    }
  }
  // A smaller field/block set can make a previously needed document redundant.
  let previous;
  do {
    previous = spec;
    await reduce(() => active().map(({ id }) => id));
    await reduce(() => active().flatMap(({ parts }) => parts.filter((id) => !(spec.omit ?? []).includes(id))));
  } while (spec !== previous);
  return { spec, result };
}
