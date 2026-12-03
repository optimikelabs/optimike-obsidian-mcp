// Sync reconciler cases v11 to v13 (independent counter-checks).
// A part of the Sync reconciler's non-regression cases (see test-sync-reconciler-cases.mjs): the suite runs in parts so that
// no single script approaches the per-script budget of the matrix runner (scripts/run-mcp-2026-tests.mjs) on Windows.
import assert from "node:assert/strict";

// v11 cases (counter-check v11): confirmation, lease and clocks, recovery, older checks, last check, line endings.
{
  const { results: r11 } = await import("./test-support/sync-reconciler-v11-cases.mjs");
  const g = new Map(r11.map(x => [x.id, x]));
  const get11 = id => { const x = g.get(id); assert.ok(x, id); assert.ok(!x.crash, `${id}: ${x.crash}`); return x; };
  const proven = (x, line) => x.findings.some(f => f[0] === "server_content_missing" && f[3].includes(line));
  const A = "Contrôle comptable intégral.";
  // C: the confirmation fails after the note was published; a verified commit by the recovery confirms it.
  for (const id of ["C1-ctl", "C1", "C2"]) {
    const c = get11(id);
    assert.equal(c.planStatus, "committed", `${id}: committed`);
    assert.deepEqual(c.ledger.map(([, unconfirmed]) => unconfirmed), [false], `${id}: inscribed, confirmed`);
    assert.ok(proven(c, A) && c.repair && c.notice, `${id}: the loss is proven, repaired and notified ${JSON.stringify(c)}`);
  }
  assert.deepEqual(get11("C1").pendingAfter.map(([p, , u]) => [p, u]), [["c.md", false]], "C1: the intent is never removed while unsettled");
  // K: an intent imported as unconfirmed by another instance is upgraded by the confirmation; a proven loss notifies.
  for (const id of ["K-ctl", "K-ctl-n", "K1", "K1n", "K2"]) {
    const k = get11(id);
    assert.deepEqual(k.ledger.map(([, unconfirmed]) => unconfirmed), [false], `${id}: confirmed ${JSON.stringify(k)}`);
    assert.ok(proven(k, A) && k.repair, `${id}: proven loss`);
    assert.equal(k.notifiedNow, true, `${id}: notified, even with a notice earlier today`);
  }
  for (const id of ["K1", "K1n", "K2"]) assert.deepEqual(get11(id).seenByB, [["b.md", 1, true]], `${id}: the other instance saw the intent`);
  assert.deepEqual(get11("K-own").seenBySelf, [], "K-own: an instance never imports its own intent as unconfirmed");
  assert.deepEqual(get11("K-own").ledger.map(([, u]) => u), [false], "K-own: confirmed");
  // K3: the lease is judged with the reader's clock: hidden at most one lease period, then watched.
  assert.deepEqual(get11("K3").first, { visible: [], ledger: [] }, "K3: in flight within the lease");
  // Watched after a lease period; the server's upload of the exact bytes in Sync never confirms it (a tool of the
  // server's device uploads the same bytes): it stays unconfirmed, judged at once.
  assert.deepEqual(get11("K3").afterLease, { ledger: [["op-k3", true]], watched: 1 }, "K3: watched after a lease period of the reader's clock");
  // R: the error of a publication that keeps failing to import stays visible; the others are imported.
  const r1 = get11("R1");
  assert.deepEqual(r1.ledger, [["op-r2", false]], "R1: the second publication is inscribed");
  assert.equal(r1.status.pendingImportErrors, 2, "R1: one error per pass");
  assert.match(r1.status.lastPendingImportError ?? "", /^pending_import_failed op-r1: /u, "R1: the last import error is kept");
  assert.equal(get11("R1-ctl").status.lastPendingImportError, null, "R1-ctl: no error");
  // R2: an acknowledgement that keeps failing never extends the surveillance.
  assert.equal(get11("R2").seen.at(-1)[1], 0, `R2: the surveillance ends ${JSON.stringify(get11("R2").seen)}`);
  // T: an older check never replaces a newer state.
  assert.deepEqual(get11("T2").older, ["stale_check"], "T2: the older check is stale");
  assert.ok(get11("T2").notice, "T2: notified");
  // Z: the surveillance ends only after a complete last check; the loss is cited when the history returns.
  for (const id of ["Z-ctl", "Z1", "Z1n"]) {
    const z = get11(id);
    assert.ok(z.lossProven && z.notifiedForThis, `${id}: the loss is cited and notified ${JSON.stringify(z)}`);
    assert.equal(z.watchedAtEnd, 0, `${id}: then the surveillance ends`);
  }
  for (const id of ["Z1", "Z1n"]) {
    assert.equal(get11(id).watchedAfterFinal, 1, `${id}: a failed last check keeps the surveillance`);
    assert.equal(get11(id).failedBeforeDue, 1, `${id}: tried again at its due time, not on every pass`);
  }
  // E: only a whole document in CRLF and a leading BOM are encoding.
  const cited = id => get11(id).findings.filter(f => f[2] === "alert" && f[0] !== "check_unverified").flatMap(f => f[3]);
  assert.deepEqual(cited("E1"), ["```bat\r", "@echo off\r", "set X=1\r"], "E1: CRLF lines of an LF note are content");
  assert.deepEqual(cited("E2"), ["Un\rDeux"], "E2: a lone CR is content");
  assert.deepEqual(cited("E3"), ["Visa requis."], "E3: BOM and CRLF head, the lost line is cited");
  assert.equal(get11("E3").repairText, "﻿Ouverture.\r\nVisa requis.\r\nClôture.\r\n", "E3: the proposal keeps the head's BOM and CRLF");
  assert.deepEqual(cited("E4"), ["Code﻿A12"], "E4: a U+FEFF inside a line is content");
  assert.deepEqual(cited("E5"), ["Fin"], "E5: a final CR is content");
  assert.deepEqual(cited("E6"), ["b: \"x\r"], "E6: a CR inside a frontmatter line is content (raw floor)");
  assert.deepEqual(cited("E7"), ["Total\r\r"], "E7: CR CR LF is content");
  assert.deepEqual(get11("E8").findings, [], "E8: a whole document in CRLF, then LF, is encoding");
  for (const id of ["E1", "E2", "E3", "E4", "E5", "E6", "E7"]) assert.ok(get11(id).notice, `${id}: notified`);
}

// v12 cases (counter-check v12): a real process stops after the exchange or the link, before the confirmation.
{
  const { results: r12 } = await import("./test-support/sync-reconciler-v12-cases.mjs");
  const g = new Map(r12.map(x => [x.id, x]));
  const get12 = id => { const x = g.get(id); assert.ok(x, id); assert.ok(!x.crash, `${id}: ${x.crash}`); return x; };
  const A = "Contrôle comptable intégral.";
  for (const id of ["X-ctl-r", "X4", "X4d", "X4a", "X4r", "X-ctl-c", "X1", "X2", "X3"]) {
    const x = get12(id);
    assert.equal(x.childExit, 91, `${id}: the writing process stopped inside the confirmation`);
    assert.equal(x.onDiskAfterStop, `${A}\n`, `${id}: the note held the server's bytes`);
    assert.deepEqual(x.ledger.map(([own]) => own), [true], `${id}: the publication is inscribed ${JSON.stringify(x)}`);
    // X4d, X1: a note deleted 90 s after the write whose bytes Sync shows uploaded by the server follows the deletion
    // rule: a deliberate deletion, the server's lines go to the digest (ledger_invariant_deleted).
    const level = x.alter === "delete" ? "digest" : "alert";
    assert.ok(x.findings.some(f => f[2] === level && f[3].includes(A)), `${id}: the server line is cited ${JSON.stringify(x.findings)}`);
    assert.equal(x.notice, level === "alert", `${id}: notified when an alert`);
  }
  // A plan the recovery settled `conflict` proves nothing: the intent is watched, then leaves the journal. The server's
  // upload of the exact bytes in Sync never confirms it (a tool of the server's device uploads the same bytes): the
  // write stays unconfirmed, and its loss is cited and notified.
  for (const id of ["X4", "X4d", "X4a", "X4r", "X1", "X2"]) {
    assert.equal(get12(id).planStatus, "conflict", `${id}: settled conflict by the recovery`);
    assert.deepEqual(get12(id).ledger, [[true, true]], `${id}: unconfirmed despite its upload in Sync`);
    assert.deepEqual(get12(id).pendingAfter, [], `${id}: a settled intent leaves the journal once inscribed`);
  }
  assert.deepEqual(get12("X-ctl-r").ledger, [[true, false]], "X-ctl-r: committed by the recovery, confirmed");
  // X5: a settlement after the exchange, inside the same publish(), is no proof either.
  const x5 = get12("X5");
  assert.equal(x5.planStatus, "conflict", "X5: settled conflict after the exchange");
  assert.equal(x5.onDisk, `${A}\n`, "X5: the note held the server's bytes");
  assert.deepEqual(x5.ledger, [[true, true]], `X5: the intent is kept, watched, and unconfirmed despite its upload in Sync ${JSON.stringify(x5)}`);
  assert.ok(x5.findings.some(f => f[2] === "alert" && f[3].includes(A)) && x5.notice, "X5: cited and notified");
  for (const id of ["X-ctl-c", "X3"]) assert.deepEqual(get12(id).pendingAfter, [["x.md", true]], `${id}: unsettled, kept pending`);
  // v13: the note was already notified that day. With the server's upload in Sync (X4n, X3n) or without it (X4ns, X3ns),
  // the write stays unconfirmed, and its loss still notifies, never grouped. X1n: a deletion follows the deletion rule
  // (digest).
  for (const id of ["X4n", "X3n", "X4ns", "X3ns", "X1n"]) {
    const x = get12(id);
    assert.equal(x.childExit, 91, `${id}: stopped inside the confirmation`);
    assert.deepEqual(x.ledger, [[true, true]], `${id}: unconfirmed ${JSON.stringify(x)}`);
    const level = id === "X1n" ? "digest" : "alert";
    assert.ok(x.findings.some(f => f[2] === level && f[3].includes(A)), `${id}: the server line is cited ${JSON.stringify(x.findings)}`);
    assert.equal(x.notifiedForThis, level === "alert", `${id}: notified despite the earlier notification of the day ${JSON.stringify(x)}`);
  }
  for (const id of ["X4ns", "X3ns", "X4n", "X3n"]) assert.ok(get12(id).findings.some(f => f[1] === "publication_unconfirmed"), `${id}: unconfirmed loss`);
  // N1: an intent in flight is watched after two minutes, even when its owner is alive.
  assert.ok(get12("N1").firstLedgerAtS <= 130, `N1: watched after the in-flight bound ${JSON.stringify(get12("N1"))}`);
  assert.equal(get12("N1").firstNoticeAtS, 300, "N1: the loss at +300 s is notified at once");
  // Z2: a failed last check backs off (not one attempt per pass); Z2b: another successful check brings it due.
  // Backoff capped at 30 minutes: at most two attempts per hour over the 3 days, a loss cited at most 30 minutes after.
  assert.ok(get12("Z2").checks <= 3 * 24 * 2 + 10, `Z2: attempts back off ${get12("Z2").checks}`);
  assert.ok(get12("Z2").lossCited, "Z2: the loss is cited");
  assert.ok(get12("Z2").notifiedAtMin - get12("Z2").historyBackAtMin <= 30, `Z2: cited at most 30 minutes after the history returns ${JSON.stringify(get12("Z2"))}`);
  assert.ok(get12("Z2b").notifiedAtMin - get12("Z2b").historyBackAtMin <= 10, `Z2b: cited at the next passes ${JSON.stringify(get12("Z2b"))}`);
  // Z3: a truncated last check never ends the surveillance, even passes later.
  assert.ok(get12("Z3").lossCited, "Z3: the loss is cited");
  assert.equal(get12("Z3").watchedAtEnd, 1, "Z3: a truncated history keeps the surveillance");
}

// v13 cases (counter-check v13): link faults, concurrent settlement, slow writes, clocks, late upload, cost, evidence.
{
  const { results: r13 } = await import("./test-support/sync-reconciler-v13-cases.mjs");
  const g = new Map(r13.map(x => [x.id, x]));
  const get13 = id => { const x = g.get(id); assert.ok(x, id); assert.ok(!x.crash, `${id}: ${x.crash}`); return x; };
  // G1, G2, X5c: the note holds the server's bytes whatever the receipt says; the loss at +60 s is cited and notified.
  for (const id of ["G1", "G2", "X5c"]) {
    const x = get13(id);
    assert.equal(x.onDisk, "Contrôle comptable intégral.\n", `${id}: published`);
    assert.equal(x.ledger.length, 1, `${id}: the publication is inscribed ${JSON.stringify(x)}`);
    assert.ok(x.cited, `${id}: the server line is cited ${JSON.stringify(x)}`);
    assert.equal(x.firstNoticeAfterLossAtS, 60, `${id}: notified at the loss ${JSON.stringify(x)}`);
  }
  assert.equal(get13("G2").planStatus, "conflict", "G2: the receipt says conflict although the note holds the server's bytes");
  // S1: a slow legitimate write whose owner is alive is watched but silent until published; the later loss notifies.
  assert.equal(get13("S1").firstLedgerAtS, 120, "S1: inscribed after the in-flight delay");
  assert.equal(get13("S1").firstNoticeAtS, 600, `S1: no false alert while in flight, the loss notified ${JSON.stringify(get13("S1"))}`);
  assert.deepEqual(get13("S1").ledger, [false], "S1: confirmed");
  // S4: the slow write fails before the exchange, nothing published: watched, silent.
  assert.equal(get13("S4").firstNoticeAtS, null, `S4: no alert for a write never published ${JSON.stringify(get13("S4"))}`);
  // S2: a reader clock that goes back an hour delays neither the in-flight delay nor the first check.
  assert.ok(get13("S2").firstNoticeAtS !== null && get13("S2").firstNoticeAtS <= 330, `S2: notified at the loss ${JSON.stringify(get13("S2"))}`);
  // W1: the window runs from the first upload Sync shows: the overwrite an hour after the late upload is cited.
  assert.ok(get13("W1").cited && get13("W1").notice, `W1: cited and notified ${JSON.stringify(get13("W1"))}`);
  assert.equal(get13("W1").untilAfterUploadH, 168, "W1: watched 168 h from the upload");
  // P2: a path failing alone follows its own capped backoff (one early retry per failure episode).
  assert.ok(get13("P2").callsALastTwoHours <= 5, `P2: at most about two attempts per hour ${JSON.stringify(get13("P2"))}`);
  // P5: a local change during an outage does not bypass the backoff.
  assert.ok(get13("P5").callsInOneHour <= 10, `P5: backoff kept despite the local change ${JSON.stringify(get13("P5"))}`);
  // D1: the note on disk holding the bytes never confirms (a tool can leave them); D2: neither does another device's version.
  assert.deepEqual(get13("D1").afterFirst, [true], "D1: unconfirmed despite the note on disk");
  assert.ok(get13("D1").cited && get13("D1").notice, "D1: the later loss is cited and notified");
  assert.deepEqual(get13("D2").ledger, [true], `D2: unconfirmed ${JSON.stringify(get13("D2"))}`);
  assert.ok(get13("D2").cited && get13("D2").notice, "D2: the unconfirmed loss is cited and notified");
  // S5: watched silently while its owner lives; once the owner stopped, the loss of the unconfirmed write notifies.
  assert.deepEqual(get13("S5").inFlightAt150, [true], `S5: in flight while the owner lives ${JSON.stringify(get13("S5"))}`);
  assert.ok(get13("S5").firstNoticeAtS !== null && get13("S5").firstNoticeAtS >= 200 && get13("S5").firstNoticeAtS <= 240,
    `S5: notified once the owner stopped ${JSON.stringify(get13("S5"))}`);
  assert.deepEqual(get13("S5").ledger, [true], "S5: unconfirmed");
  // D3: an upload of the same bytes by an earlier write is ambiguous evidence.
  assert.deepEqual(get13("D3").ledger, [false, true], `D3: the second write stays unconfirmed ${JSON.stringify(get13("D3"))}`);
  // D4: without any upload in Sync, the governed journal's late confirmation alone confirms the write.
  assert.deepEqual(get13("D4").before, [true], `D4: unconfirmed first ${JSON.stringify(get13("D4"))}`);
  assert.deepEqual(get13("D4").ledger, [false], `D4: confirmed by the late confirmation ${JSON.stringify(get13("D4"))}`);
  assert.ok(get13("D4").cited, "D4: the loss is cited");
}

console.log(`sync reconciler cases: ok (v11 C/K/R/T/Z/E, v12 X/N/Z, v13 G/X/S/W/P/D)`);
