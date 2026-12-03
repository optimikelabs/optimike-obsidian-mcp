import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { openJournal } from "../plugins/optimike-save-journal/store.cjs";
import { openReader } from "../plugins/optimike-save-journal/reader.cjs";

const day = 86400000;
const sha = body => createHash("sha256").update(body).digest("hex");

// Separate device journal and server ledger. A remote finding is derived by
// the real detector from history, never inserted into either alert store.
export async function retention({ root, vault, histories, offline, version, observer, ledger, call, setTime, start }) {
  let wall = start, mono = 0;
  const options = { root: path.join(root, "retention-client"), vault, syncRoots: [],
    now: () => wall, monotonicNow: () => mono, settings: { retentionDays: 30, actorId: "retention-device", maxBytes: 32*1024*1024 } };
  let journal = openJournal(options);
  const reader = openReader(journal.directory);
  const holds = text => reader.restore(sha(text))?.equals(Buffer.from(text)) === true;
  function capture(note, body, origin = "editor-save") {
    const row = journal.append({ path: note, event: "modify", origin, observedMs: wall, bytes: Buffer.from(body) });
    assert.equal(row.sha256, sha(body));
    return row.seq;
  }
  function advance(wallMs, monoMs = wallMs) {
    wall += wallMs; mono += monoMs; setTime(wall, mono);
    journal.prune();
  }
  const findings = {};
  try {
    const old = "First ordinary version.\n";
    for (const body of [old, "Second ordinary version.\n", "Third ordinary version.\n"])
      capture("Allowed/Ordinary.md", body);
    const latest = "Latest on untouched note.\n", other = "Latest on second note.\n";
    capture("Allowed/Latest.md", latest); capture("Allowed/Other.md", other);

    const locals = [], serverCases = [];
    for (const days of [45, 90]) {
      const note = "Allowed/Local-" + days + ".md", before = "Local base.\n";
      const save = before + "Human " + days + ".\n", after = before + "External.\n";
      capture(note, before, "external");
      const seq = capture(note, save), trigger = capture(note, after, "external");
      journal.checkDisappearances();
      assert.ok(journal.openDisappearances().some(f => f.seq === seq && f.triggerSeq === trigger));
      capture(note, "Next local.\n"); capture(note, "Newer local.\n");
      locals.push({ days, note, save, after, seq, trigger });
    }

    for (const mode of ["open45", "open90", "unknown"]) {
      const note = "Allowed/" + mode + ".md", operationId = "retention-" + mode;
      const before = "Title " + mode + ".\nFirst section.\nAnchor.\n";
      const saved = before + "Human " + mode + ".\n";
      const after = before.replace("First section.", "First section.\nServer.");
      const revisions = [version(101, start-40000, "phone", before),
        version(102, start-20000, "phone", saved), version(103, start-19900, "server", after)];
      histories.set(note, revisions);
      // The phone made later edits locally. It did not receive the overwrite.
      capture(note, before, "external"); capture(note, saved);
      capture(note, "Second on phone " + mode); capture(note, "Third on phone " + mode);
      assert.ok(holds(saved));
      writeFileSync(path.join(vault, note), after);
      if (mode === "unknown") offline.add(note);
      observer.recordWrite({ path: note, operationId, beforeText: before, afterText: after,
        beforeSha256: sha(before), afterSha256: sha(after), committedAtMs: start-25000 });
      serverCases.push({ mode, note, saved, revisions });
    }
    await observer.checkAll();
    const alerts = (await call("obsidian_sync_alerts", { state: "open" })).alerts;
    for (const c of serverCases.filter(c => c.mode !== "unknown")) {
      c.alert = alerts.find(a => a.path === c.note && a.lostVersion?.uid === 102 && a.overwriterVersion?.uid === 103);
      assert.ok(c.alert?.alertId.startsWith("sra-"), "missing versioned retention fixture alert: " + JSON.stringify(alerts));
      // Remote history is not a permanent archive. Age it out after the detector
      // saw the two versions and the real MCP client read the open loss.
      histories.delete(c.note);
      offline.add(c.note);
    }
    const waiting = serverCases.at(-1);
    const pending = () => ledger.watched().some(w => w.path === waiting.note && w.lastError !== null);
    assert.ok(pending(), "history must be indeterminate before retention stress");

    // Leave one client comparison queued; a different connection checks the bytes after pruning.
    const queuedNote = "Allowed/Queued.md", queuedBase = "Queued base.\n";
    const queuedSaved = queuedBase + "Pending contribution.\n", queuedAfter = queuedBase + "Overwrite.\n";
    capture(queuedNote, queuedBase, "external");
    const qSeq = capture(queuedNote, queuedSaved), qTrigger = capture(queuedNote, queuedAfter, "external");
    for (const v of ["Later one.\n", "Later two.\n"]) capture(queuedNote, v);
    advance(30*day-1);
    const beforeExpiry = holds(old);
    assert.ok(serverCases.every(c => holds(c.saved)), "protected device bytes still present before ordinary expiry");
    advance(2);
    findings.A1 = { beforeExpiry, purgedAfter: !holds(old), pass: beforeExpiry && !holds(old) };
    const seconds = [];
    for (const jump of [45, 90]) {
      advance(jump*day, 0); await observer.tick();
      journal.close(); journal = openJournal(options);
      journal.prune();
      const l = locals.find(x => x.days === jump);
      const c = serverCases.find(x => x.mode === "open" + jump);
      const alertOpen = ledger.alert(c.alert.alertId)?.state === "open";
      assert.ok(alertOpen);
      const localOpen = journal.openDisappearances().some(f => f.seq === l.seq && f.triggerSeq === l.trigger);
      const localHeld = localOpen && holds(l.save) && holds(l.after);
      const deviceBytes = holds(c.saved);
      const serverBytes = ledger.writesFor(c.note).some(w => [w.beforeText, w.afterText].includes(c.saved)) ||
        observer.proposals("open").some(p => p.path === c.note && p.text === c.saved);
      const serverHeld = deviceBytes || serverBytes;
      journal.resolveDisappearance(l.seq, l.trigger, "ignored");
      const handled = journal.closedDisappearances().some(f => f.seq === l.seq && f.resolution === "ignored");
      seconds.push({ jump, localHeld, handled, serverAlert: c.alert.alertId, alertOpen, deviceBytes, serverBytes, serverHeld });
    }
    findings.A3 = { cases: seconds, pass: seconds.every(x => x.localHeld && x.handled && x.serverHeld) };
    advance(90*day);
    const beforeReplace = holds(latest) && holds(other), replacement = "Replacement on second note.\n";
    capture("Allowed/Other.md", replacement); journal.prune();
    findings.A2 = { beforeReplace, afterReplace: holds(latest) && holds(replacement),
      pass: beforeReplace && holds(latest) && holds(replacement) };
    const queuedHeld = holds(queuedSaved) && holds(queuedAfter);
    journal.checkDisappearances();
    const compared = journal.openDisappearances().some(f => f.seq === qSeq && f.triggerSeq === qTrigger);
    const indeterminate = pending();
    const bodyHeld = holds(waiting.saved);
    // The test transport now reveals the missing history to verify which version the pending
    // comparison needed. The oracle's retained control copy is never counted as product storage.
    offline.delete(waiting.note);
    await observer.checkAll();
    const classified = ledger.alerts({}).some(a => a.path === waiting.note && a.finding.lostUid === 102 &&
      a.finding.overwriterUid === 103 && a.finding.missingLines.includes("Human unknown."));
    findings.A4 = { queuedHeld, compared, indeterminate, bodyHeld, classifiedAfterHistoryReturned: classified,
      pass: queuedHeld && compared && indeterminate && bodyHeld && classified };
    console.log("RETENTION", JSON.stringify(findings));
    return Object.values(findings).every(f => f.pass);
  } finally { reader.close(); journal.close(); }
}
