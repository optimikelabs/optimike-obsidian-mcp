// Two identical insertions merged by Sync (a person typed the server's very line at the same place, Sync kept one copy)
// are cited in these cases (generator invariant I8): a write left unconfirmed, the person's previous version older than
// the history read, a purged history, a chain of writes. carried-304 and carried-window-*: a person who received the line
// through a later server upload is not alerted (I7), even when they edit elsewhere within the reception window. The documented limits are replayed too, so each stays a known limit.
// Replayed through the generator's oracle in a child process; prints {id, violations}.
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
const unconfirmed = identicalInsertion(2, { extra: 1, skewMs: 1, noAnnotation: true });
unconfirmed[3] = { type: "failAfter", id: 1 };
// The moved-anchor witness is visible in Sync alone while publication is in flight.
const movedAnchor = identicalInsertion(1, { move: true, skewMs: 1 })
  .filter(e => e.type !== "confirm" && e.type !== "receive");
// A purge takes the server's upload: without its time, a repeated run alone is a documented limit.
const purgedRun = identicalInsertion(1, { extra: 1, skewMs: 1, noAnnotation: true });
purgedRun.splice(5, 0, { type: "purge" });
// CW: the write's own upload is not in the history; a later write's upload carried its lines, and the person received it
// and edited elsewhere within the window. Nothing is lost, so no alert (I7), whether the first write is confirmed or not.
const carriedWindow = (close, copies, skewMs, secondClose = "confirm", mode = { seen: true }) => [
  { type: "plan", id: 1, copies }, { type: "publish", id: 1 }, { type: close, id: 1 },
  { type: "plan", id: 2, copies: 1 }, { type: "publish", id: 2 }, { type: secondClose, id: 2 }, { type: "send", id: 2 },
  { type: "preserve", device: "tablet", simultaneous: true, ...mode, skewMs },
];
cases.push(
  ["carried-window-unconfirmed", carriedWindow("failAfter", 1, 5_000)],
  ["carried-window-unconfirmed-run", carriedWindow("failAfter", 2, 12_000)],
  ["carried-window-confirmed", carriedWindow("confirm", 1, 5_000)],
  // The confirmed write is carried by an unconfirmed one's upload, and the person's version is stamped at the same time.
  ["carried-window-tie", carriedWindow("confirm", 1, 0, "failAfter")],
  // Mirror of CW: the person missed the carrier and typed the same lines concurrently within the window (I8 on both writes).
  ["carried-mirror-confirmed-skew0", carriedWindow("confirm", 1, 0, "failAfter", { typed: true })],
  ["carried-mirror-confirmed-skew5000", carriedWindow("confirm", 1, 5_000, "failAfter", { typed: true })],
  ["carried-mirror-unconfirmed-skew5000", carriedWindow("failAfter", 1, 5_000, "confirm", { typed: true })],
  ["three-insertions", identicalInsertion(1, { extra: 1, skewMs: 1, noAnnotation: true })],
  ["six-insertions", identicalInsertion(2, { extra: 1, skewMs: 12_000, noAnnotation: true })],
  ["unconfirmed-repeated-run", unconfirmed],
  ["late-upload", identicalInsertion(1, { late: true })],
  ["moved-insertion-anchor", movedAnchor],
  ["same-bytes", identicalInsertion(1, { skewMs: 1, noAnnotation: true })],
  ["purged-repeated-run", purgedRun],
);
for (const [id, events] of cases) {
  let receptionCitations = 0;
  const { violations, checked, knownLimits } = await exercise(events, { inspect: ({ ledger, note }) => {
    receptionCitations = ledger.proposals({ state: "open" }).flatMap(p => p.findings)
      .filter(f => f.kind === "server_content_missing" && f.operationId === "1" &&
        f.severity === "alert" && f.reason === "reception_not_proven")
      .flatMap(f => f.missingLines).length;
    if (id === "unconfirmed-repeated-run") {
      assert.equal(ledger.writesFor(note).find(w => w.operationId === "1")?.unconfirmed, true, id);
    }
  } });
  if (id.startsWith("carried-window")) assert.ok(checked.I7 > 0, id);
  if (["three-insertions", "six-insertions", "unconfirmed-repeated-run"].includes(id)) {
    assert.equal(checked.I8, 1, id);
    assert.equal(receptionCitations, events[0].copies, id);
  }
  const expectedLimit = { "late-upload": "late_identical_insertion", "moved-insertion-anchor": "identical_insertion_place_moved",
    "same-bytes": "indistinguishable_upload", "purged-repeated-run": "repeated_run_upload_purged" }[id];
  if (expectedLimit) {
    assert.deepEqual(knownLimits, [{ invariant: "I8", id: 1, expected: 1, actual: 0, reason: expectedLimit }]);
  } else {
    assert.deepEqual(knownLimits, [], id);
  }
  console.log(JSON.stringify({ id, violations, i8: checked.I8 ?? 0, i7: checked.I7 ?? 0 }));
}
