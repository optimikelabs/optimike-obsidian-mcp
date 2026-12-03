// Sync reconciler cases v14 to v18 (counter-checks and generator witnesses).
// A part of the Sync reconciler's non-regression cases (see test-sync-reconciler-cases.mjs): the suite runs in parts so that
// no single script approaches the per-script budget of the matrix runner (scripts/run-mcp-2026-tests.mjs) on Windows.
import assert from "node:assert/strict";

// v14 cases (counter-check v14): no intent in flight stays silent for good; the surveillance waits for the upload.
{
  const { results: r14 } = await import("./test-support/sync-reconciler-v14-cases.mjs");
  const g = new Map(r14.map(x => [x.id, x]));
  const get14 = id => { const x = g.get(id); assert.ok(x, id); assert.ok(!x.crash, `${id}: ${x.crash}`); return x; };
  // IF2, IF2d: an intent of another live process is judged at the latest 30 minutes after it was first seen.
  for (const id of ["IF2", "IF2d"]) {
    assert.ok(get14(id).firstNoticeAtS !== null && get14(id).firstNoticeAtS <= 1830, `${id}: judged within 30 minutes ${JSON.stringify(get14(id))}`);
    assert.ok(get14(id).cited, `${id}: the server line is cited`);
  }
  // IF5: the same bytes as an earlier write, uploaded after the write in between: the order of versions ends "in flight"
  // (judged at once), but never confirms (v15, OR2): op3 stays unconfirmed and its loss notifies, never grouped.
  assert.deepEqual(get14("IF5").rows, [["op1", false], ["op2", false], ["op3", true]], `IF5: judged by the order, unconfirmed ${JSON.stringify(get14("IF5"))}`);
  assert.equal(get14("IF5").lossNoticeAtS, 600, "IF5: the loss notified at once");
  // IF1b: a journal that refuses every write after the link: the released intent is judged, the loss notified.
  assert.equal(get14("IF1b").lossNoticeAtS, 60, `IF1b: notified at the loss ${JSON.stringify(get14("IF1b"))}`);
  // IF1f, IF1g: a confirmation that meets another process's lock; the plan does not stay `applying`; the loss notifies.
  for (const [id, at] of [["IF1f", 3600], ["IF1g", 60]]) {
    const x = get14(id);
    assert.equal(x.r3.err, "database is locked", `${id}: the confirmation met the lock`);
    assert.notEqual(x.planStatusAfter, "applying", `${id}: the plan is not left applying ${JSON.stringify(x)}`);
    assert.equal(x.lossNoticeAtS, at, `${id}: notified at the loss ${JSON.stringify(x)}`);
  }
  assert.deepEqual(get14("IF1f").rows, [false, false, true], "IF1f: op3 released, judged and unconfirmed (the order never confirms)");
  // WN1, WN4: the surveillance waits for the first upload; the overwrite an hour later is a new, notified finding.
  for (const id of ["WN1", "WN4"]) assert.ok(get14(id).lossNoticeMinAfter !== null && get14(id).lossNoticeMinAfter <= 2, `${id}: notified ${JSON.stringify(get14(id))}`);
  // WN5: an upload seen only by the last check extends the surveillance. WN6: no upload in 30 days is notified.
  assert.ok(get14("WN5").finalBranch && get14("WN5").watchedEnd === 1, `WN5: still watched ${JSON.stringify(get14("WN5"))}`);
  assert.equal(get14("WN5").noticeMinAfterBound, 61, "WN5: the overwrite after the late upload notifies");
  for (const id of ["WN6", "WN6b"]) {
    assert.ok(get14(id).abandoned && get14(id).watchedEnd === 0, `${id}: abandoned with the write's line ${JSON.stringify(get14(id))}`);
    assert.ok(get14(id).noticeMinAfterBound !== null && get14(id).noticeMinAfterBound <= 5, `${id}: the abandonment notifies ${JSON.stringify(get14(id))}`);
  }
  // IF1h: a lock met once by the confirmation is tried again: the plan is committed and the write confirmed.
  assert.deepEqual([get14("IF1h").err, get14("IF1h").busy, get14("IF1h").planStatus, get14("IF1h").ledger], [null, 1, "committed", [false]],
    `IF1h: confirmed after a retry ${JSON.stringify(get14("IF1h"))}`);
  // D5: a later write left the same bytes: the order of versions cannot tell, op-a stays unconfirmed.
  assert.deepEqual(get14("D5").ledger, [["op-0", false], ["op-a", true], ["op-b", false]], `D5: ${JSON.stringify(get14("D5"))}`);
  // BK5: a wall clock that goes back two hours does not delay the citation beyond 30 minutes.
  assert.ok(get14("BK5").notifiedMinAfterReturn !== null && get14("BK5").notifiedMinAfterReturn <= 30, `BK5: ${JSON.stringify(get14("BK5"))}`);
}

// v15 cases (counter-check v15): the order of versions never confirms; clock jumps never end a surveillance sooner;
// the abandonment is never skipped; a reader restart never resets the 30-minute judgement.
{
  const { results: r15 } = await import("./test-support/sync-reconciler-v15-cases.mjs");
  const g = new Map(r15.map(x => [x.id, x]));
  const get15 = id => { const x = g.get(id); assert.ok(x, id); assert.ok(!x.crash, `${id}: ${x.crash}`); return x; };
  for (const id of ["OR2", "OR3"]) {
    assert.ok(get15(id).lineBcited, `${id}: op2's line stays cited ${JSON.stringify(get15(id))}`);
    assert.deepEqual(get15(id).rows, [["op1", false], ["op2", false], ["op3", true]], `${id}: op3 stays unconfirmed`);
  }
  for (const id of ["DF", "DF2"]) {
    const x = get15(id);
    assert.deepEqual([x.watchedDuringJump, x.watchedAfter], [1, 1], `${id}: a clock jump never ends the surveillance ${JSON.stringify(x)}`);
    assert.ok(x.lossNoticeMinAfter !== null && x.lossNoticeMinAfter <= 2, `${id}: the overwrite after the jump notifies ${JSON.stringify(x)}`);
  }
  for (const id of ["AB1", "AB3"]) {
    const x = get15(id);
    assert.ok(x.abandonments === 1 && x.notified && x.watchedEnd === 0, `${id}: the abandonment is caught up, notified ${JSON.stringify(x)}`);
  }
  assert.ok(get15("AB1").abandonDay >= 31 && get15("AB1").abandonDay <= 32, `AB1: the stop is not counted ${JSON.stringify(get15("AB1"))}`);
  assert.ok(get15("AB3").abandonDay < 30.5, `AB3: caught up at the next passes ${JSON.stringify(get15("AB3"))}`);
  assert.ok(get15("K2").watchedBeforeUpload === 1 && get15("K2").lossNoticeMinAfter !== null && get15("K2").lossNoticeMinAfter <= 2,
    `K2: op3 waits for its own upload ${JSON.stringify(get15("K2"))}`);
  assert.ok(get15("IFR").firstNoticeAtS !== null && get15("IFR").firstNoticeAtS <= 1830, `IFR: judged at 30 minutes despite restarts ${JSON.stringify(get15("IFR"))}`);
}

// v16 (generated scenarios): one reduced witness per mechanism of the generator's long budget, and three whole scenarios,
// replayed through the generator's oracle in a child process. Every one must hold every invariant.
{
  const { spawnSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const child = spawnSync(process.execPath, [fileURLToPath(new URL("./test-support/sync-reconciler-v16-cases.mjs", import.meta.url))],
    { encoding: "utf8", timeout: 300_000, maxBuffer: 16 * 1024 * 1024 });
  assert.equal(child.status, 0, `v16 generated cases: ${child.stderr?.slice(-2000)}`);
  const r16 = child.stdout.split(/\r?\n/).filter(line => line.startsWith("{")).map(line => JSON.parse(line));
  assert.equal(r16.length, 12, `v16: every case ran ${child.stdout.slice(-500)}`);
  for (const x of r16) assert.deepEqual(x.violations, [], `${x.id}: ${JSON.stringify(x.violations)}`);
}

// v17 (final review): the 29 hand cases, through the derived fixture, in a child process. Every one holds every invariant.
{
  const { spawnSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const child = spawnSync(process.execPath, [fileURLToPath(new URL("./test-support/sync-reconciler-v17-cases.mjs", import.meta.url))],
    { encoding: "utf8", timeout: 600_000, maxBuffer: 16 * 1024 * 1024 });
  assert.equal(child.status, 0, `v17 final review cases: ${child.stderr?.slice(-2000)}`);
  const r17 = child.stdout.split(/\r?\n/).filter(line => line.startsWith("{")).map(line => JSON.parse(line));
  assert.equal(r17.length, 29, `v17: every case ran ${child.stdout.slice(-500)}`);
  for (const x of r17) assert.deepEqual(x.violations, [], `${x.id}: ${JSON.stringify(x.violations)}`);
}

// v18 (extended generator): its reduced witnesses on 8124605d, in a child process. Every one holds every invariant.
{
  const { spawnSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const child = spawnSync(process.execPath, [fileURLToPath(new URL("./test-support/sync-reconciler-v18-cases.mjs", import.meta.url))],
    { encoding: "utf8", timeout: 300_000, maxBuffer: 16 * 1024 * 1024 });
  assert.equal(child.status, 0, `v18 generated cases: ${child.stderr?.slice(-2000)}`);
  const r18 = child.stdout.split(/\r?\n/).filter(line => line.startsWith("{")).map(line => JSON.parse(line));
  assert.equal(r18.length, 15, `v18: every case ran ${child.stdout.slice(-500)}`);
  for (const x of r18) assert.deepEqual(x.violations, [], `${x.id}: ${JSON.stringify(x.violations)}`);
}

console.log(`sync reconciler cases: ok (v14 IF/WN/BK, v15 OR/DF/AB/K/IFR, v16 generated, v17 final review, v18 extended generator)`);
