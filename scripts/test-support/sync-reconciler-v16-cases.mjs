// Generated-scenario regressions (generator of PR #320, long budget on c6bb8bad): one reduced witness per mechanism,
// and the three scenarios the long budget then found on intermediate fixes. Run in a child process (the generator's
// fixture sets the runtime environment at import); prints {id, violations} lines.
const { exercise } = await import("../sync-reconciler-generator/fixture.mjs");
const { generate } = await import("../sync-reconciler-generator/scenarios.mjs");
const plan = (id, copies = 1, revert = false) => ({ type: "plan", id, copies, ...(revert ? { revert: true } : {}) });
const on = (type, id) => ({ type, id });
const device = (type, name) => ({ type, device: name });
const receive = { type: "receive" };
const cases = [
  // DFS: a write dated by a wall clock an hour ahead hid the history (the `since` bound).
  ["DFS", [{ type: "jump", hours: 1, stopped: false, down: 1 }, plan(2), on("publish", 2), { type: "jumpBack" }, device("edit", "phone"), receive]],
  // NG: an early alert before the upload kept its episode open (an unconfirmed write's finding) and swallowed the loss.
  ["NG", [plan(1), on("die", 1), plan(2, 1, true), on("publish", 2), on("confirm", 2), plan(3), on("publish", 3), on("send", 3), device("edit", "phone"), receive]],
  // RD: a revert never published was credited with removing the earlier write's line; the note was then deleted.
  ["RD", [plan(1), on("publish", 1), on("failAfter", 1), on("send", 1), plan(2, 1, true), device("delete", "phone"), receive]],
  // ORT: a revert never published was confirmed because a tool restored the bytes it would have left.
  ["ORT", [plan(1), on("publish", 1), on("confirm", 1), plan(2, 1, true), { type: "restoreTool", pick: 1 }, device("delete", "tablet"), receive]],
  // DF3: a write inscribed during a six-week jump got a window already due.
  ["DF3", [plan(2, 1, true), on("publish", 2), { type: "jump", hours: 1008, stopped: false, down: 10 }, device("preserve", "phone"), receive]],
  // RU: an unconfirmed revert and a restoring tool.
  ["RU", [plan(1), on("publish", 1), on("failAfter", 1), plan(2, 1, true), { type: "restoreTool", pick: 0 }, device("edit", "phone"), receive]],
  // DFB: a write in flight and a wall clock set back an hour (grace on the wall clock).
  ["DFB", [plan(1), { type: "jump", hours: -1, stopped: false, down: 22 }, on("publish", 1), device("edit", "tablet"), receive]],
  // ORD: a dead intent confirmed by the identical bytes of a later write.
  ["ORD", [plan(1), on("publish", 1), on("confirm", 1), plan(2, 1, true), on("die", 2), plan(3, 1, true), on("publish", 3), device("overwrite", "phone"), receive]],
  // OTHER: a chain of reverts whose last bytes reached Sync, then a deletion: the digest, not an alert.
  ["OTHER", [plan(1), on("publish", 1), on("confirm", 1), plan(2, 1, true), on("publish", 2), on("confirm", 2), plan(3, 1, true), on("publish", 3),
    on("send", 3), device("delete", "tablet"), receive]],
];
for (const [id, events] of cases) {
  const { violations } = await exercise(events);
  console.log(JSON.stringify({ id, violations }));
}
// Whole generated scenarios the long budget failed on intermediate fixes: a prune on a jumped clock, an unseen jump.
for (const seed of [2306, 6004, 9339]) {
  const { violations } = await exercise(generate(seed));
  console.log(JSON.stringify({ id: `seed-${seed}`, violations }));
}
