// Two identical insertions merged by Sync (a person typed the server's very line at the same place, Sync kept one copy)
// are cited in every form (generator invariant I8): a write left unconfirmed, the person's previous version older than
// the history read, a purged history, a chain of writes. carried-304: a person who received the line through a later
// server upload is not alerted (I7). Replayed through the generator's oracle in a child process; prints {id, violations}.
import assert from "node:assert/strict";

const { exercise } = await import("../sync-reconciler-generator/fixture.mjs");
const cases = [["unconfirmed-1246",[{"type":"plan","id":2,"copies":1},{"type":"publish","id":2},{"type":"send","id":2},{"type":"preserve","device":"phone","simultaneous":true,"typed":true}]],["window-1920",[{"type":"lag","minutes":10},{"type":"plan","id":1,"copies":1},{"type":"publish","id":1},{"type":"send","id":1},{"type":"confirm","id":1},{"type":"preserve","device":"tablet","simultaneous":true,"typed":true}]],["window-3672",[{"type":"lag","minutes":11},{"type":"plan","id":2,"copies":1},{"type":"publish","id":2},{"type":"confirm","id":2},{"type":"send","id":2},{"type":"preserve","device":"phone","simultaneous":true,"typed":true}]],["purge-3205",[{"type":"plan","id":1,"copies":1},{"type":"publish","id":1},{"type":"send","id":1},{"type":"confirm","id":1},{"type":"preserve","device":"phone","simultaneous":true,"typed":true},{"type":"purge"}]],["chain-1513",[{"type":"plan","id":2,"copies":2},{"type":"publish","id":2},{"type":"confirm","id":2},{"type":"plan","id":3,"copies":1},{"type":"publish","id":3},{"type":"send","id":3},{"type":"confirm","id":3},{"type":"preserve","device":"tablet","simultaneous":true,"typed":true}]],["chain-60001510",[{"type":"plan","id":2,"copies":3},{"type":"publish","id":2},{"type":"confirm","id":2},{"type":"send","id":2},{"type":"plan","id":3,"copies":1},{"type":"publish","id":3},{"type":"send","id":3},{"type":"confirm","id":3},{"type":"preserve","device":"phone","simultaneous":true,"typed":true}]],["carried-304",[{"type":"plan","id":1,"copies":1},{"type":"publish","id":1},{"type":"failAfter","id":1},{"type":"plan","id":2,"copies":1},{"type":"publish","id":2},{"type":"send","id":2},{"type":"preserve","device":"tablet"}]]];
const identicalInsertion = (copies, variation) => [
  { type: "plan", id: 1, copies },
  { type: "publish", id: 1 },
  { type: "send", id: 1 },
  { type: "confirm", id: 1 },
  { type: "preserve", device: "phone", simultaneous: true, typed: true, ...variation },
  { type: "receive" },
];
cases.push(
  ["three-insertions", identicalInsertion(1, { extra: 1 })],
  ["six-insertions", identicalInsertion(2, { extra: 1 })],
  ["late-upload", identicalInsertion(1, { late: true })],
);
for (const [id, events] of cases) {
  let receptionCitations = 0;
  const { violations, checked, knownLimits } = await exercise(events, { inspect: ({ ledger }) => {
    receptionCitations = ledger.proposals({ state: "open" }).flatMap(p => p.findings)
      .filter(f => f.kind === "server_content_missing" && f.operationId === "1" &&
        f.severity === "alert" && f.reason === "reception_not_proven")
      .flatMap(f => f.missingLines).length;
  } });
  if (id === "three-insertions" || id === "six-insertions") {
    assert.equal(receptionCitations, events[0].copies, id);
  }
  if (id === "late-upload") {
    assert.deepEqual(knownLimits, [{ invariant: "I8", id: 1, expected: 1, actual: 0, reason: "late_identical_insertion" }]);
  } else {
    assert.deepEqual(knownLimits, [], id);
  }
  console.log(JSON.stringify({ id, violations, i8: checked.I8 ?? 0, i7: checked.I7 ?? 0 }));
}
