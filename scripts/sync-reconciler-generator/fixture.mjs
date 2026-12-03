import { isolatedStateDirectory } from "../test-support/isolated-state.mjs";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { RECEPTION_WINDOW_MS } from "./scenarios.mjs";
import { whileLocked } from "./locked-journal.mjs";
import os from "node:os";
import path from "node:path";
// Production modules validate the runtime environment at import time.
process.env.OBSIDIAN_RUNTIME_MODE = "headless-filesystem";
process.env.OBSIDIAN_VAULT = path.join(isolatedStateDirectory, "vault");
process.env.OPTIMIKE_VAULT_TIMEZONE = "UTC";
mkdirSync(process.env.OBSIDIAN_VAULT);
// The build under test: `dist` of this checkout, or the build of another head
// (calibration compares two builds, each loaded once in this process).
const builds = new Map();
async function build(directory = process.env.SYNC_RECONCILER_DIST) {
  const root = directory ? pathToFileURL(path.resolve(directory) + path.sep).href : new URL("../../dist/", import.meta.url).href;
  if (!builds.has(root)) {
    const load = file => import(new URL(file, root).href);
    builds.set(root, Promise.all([load("services/syncReconciler/ledger.js"), load("services/syncReconciler/reconciler.js"),
      load("services/operations/obsidianNoteReplaceJournal.js")]).then(([l, r, j]) =>
      ({ SyncReconcilerLedger: l.SyncReconcilerLedger, SyncReconciler: r.SyncReconciler, ObsidianNoteReplaceJournal: j.ObsidianNoteReplaceJournal })));
  }
  return builds.get(root);
}
await build();

// The annotated, confirmed path ships in the detector under test on this branch.
export const requiredReceptionFindings = ["confirmed/annotated"];

const MINUTE = 60_000, HOUR = 60 * MINUTE, WEEK = 7 * 24 * HOUR;
const base = "Project inventory.\n";
const lineFor = id => ["", "Reserve the training room.", "Review the delivery schedule.", "Collect the signed forms."][id];
const sha = text => createHash("sha256").update(text).digest("hex");
const count = (text, line) => (text ?? "").split("\n").filter(s => s === line).length;

// Disk writes are the ground truth. The two production SQLite journals and
// the production poller observe them. Only devices, Sync and time are modeled.
//
// Three clocks. `real` is the time that actually passes; Sync stamps versions
// with it. The wall clock of the server is `real + offset` (a jump moves the
// offset). The monotonic clock of a process counts from its start and never
// jumps; it stands still while the machine sleeps. Every deadline of the oracle
// is measured on `real`, extended by the time the server was stopped or asleep.
//
// The server's disk receives another device's version only through a
// `receive` (the person's episode) or a received device event: without it, a
// loss is visible in Sync only.
// `tailMinutes` keeps polling after the deadline (diagnosis of a late finding);
// `inspect` sees the ledger before it closes.
export async function exercise(events, { tailMinutes = 0, inspect, dist } = {}) {
  const { SyncReconcilerLedger, SyncReconciler, ObsidianNoteReplaceJournal } = await build(dist);
  const root = mkdtempSync(path.join(os.tmpdir(), "sync-scenario-"));
  const vaultRoot = path.join(root, "vault");
  mkdirSync(vaultRoot);
  const note = "Inventory.md";
  const file = path.join(vaultRoot, note);
  let real = Date.UTC(2026, 0, 4), offset = 0, processStart = real, jumped = false;
  const wall = () => real + offset, mono = () => real - processStart + 1_000;
  let disk = base, remote, reversed = false, offline = false;
  let episodeAt, availableAt, action, uid = 0, head, pendingId;
  // The text the server's governed writes last placed on disk: losses are counted against it.
  let governed = base, governedAt = 0;
  const retired = new Set(), executed = [];
  const plans = new Map(), published = new Map(), seenIntact = new Map(), hung = new Set();
  // Real time at which the oracle first saw each proposal and each notification.
  const createdSeen = new Map(), notifiedSeen = new Map();
  let beforeEpisode = [], beforeTexts = [], received = false, humanNotes = 0;
  // Intervals of real time when the server could not run: stopped, or asleep.
  const downs = [];
  const downAfter = from => downs.reduce((sum, [start, end]) => sum + Math.max(0, end - Math.max(start, from)), 0);
  const versions = [];
  const watch = { since: undefined, unwatchedAt: undefined, during: 0, after: 0, phase: undefined };
  function save(text) {
    disk = text;
    if (text === null) rmSync(file, { force: true });
    else {
      writeFileSync(file, text, "utf8");
      // The file system stamps with the server's wall clock.
      const stamp = Math.max(0, wall()) / 1000;
      utimesSync(file, stamp, stamp);
    }
  }
  // Stage only a server upload with no intervening version-producing event.
  // This keeps earlier uploads visible to polling at their real arrival times.
  const episodeIndex = events.findIndex(e => ["delete", "edit", "overwrite", "preserve"].includes(e.type));
  const episode = events[episodeIndex];
  const simultaneousUpload = episode?.simultaneous && !episode.late
    ? events.slice(0, episodeIndex).findLastIndex(e => ["send", "restoreTool", "deviceEdit", "deviceRestore", "seedLine"].includes(e.type))
    : -1;
  let stagedUpload;
  function upload(text, device) {
    const version = { uid: ++uid, ts: real, device, deleted: text === null, text, sha256: text === null ? null : sha(text) };
    versions.push(version);
    return version;
  }
  let typedSame = false, lastTypedLines = [], unseen = false, movedInsertionAnchor = false;
  let ledger, journal, service;
  let lastReadAt = -Infinity, lastVisibleUid = 0;
  function open() {
    processStart = real;
    ledger = new SyncReconcilerLedger(path.join(root, "ledger.sqlite"));
    journal = new ObsidianNoteReplaceJournal(path.join(root, "journal.sqlite"), { now: wall, monotonicNow: mono, sqliteBusyTimeoutMs: 1 });
    service = new SyncReconciler({
      vaultRoot, ledger, now: wall, monotonicNow: mono, serverDevices: ["server"],
      pending: { list: () => journal.pendingPublications(), done: id => journal.clearPendingPublication(id) },
      history: {
        async list(p, since) {
          if (offline) throw Error("offline fixture");
          const available = p === note ? versions.filter(v => v !== stagedUpload) : [];
          if (p === note) {
            lastReadAt = real;
            lastVisibleUid = available.at(-1)?.uid ?? lastVisibleUid;
          }
          const visible = available.filter(v => v.ts >= since);
          if (p === note && episodeAt === undefined) {
            for (const [id] of published) {
              const copies = count(governed, lineFor(id));
              const intact = text => copies > 0 && count(text, lineFor(id)) >= copies;
              if (intact(visible.at(-1)?.text) && intact(disk)) seenIntact.set(id, real);
            }
          }
          return { complete: true, versions: reversed ? visible.reverse() : visible };
        },
        state: () => ({ state: "stopped" }), close() {},
      },
    });
  }
  // Earlier versions Sync holds, oldest first, without the current disk text.
  const earlier = () => [...new Set(versions.filter(v => !v.deleted).map(v => v.text))].filter(t => t !== disk);
  function close() { service?.stop(); journal?.close(); ledger?.close(); service = journal = ledger = undefined; }
  function retire() {
    // A stopped producer never resumes its old call stack: its intent stays in the journal.
    if (pendingId !== undefined) retired.add(pendingId);
    pendingId = undefined;
  }
  async function tick() {
    assert.ok(versions.every(v => v === stagedUpload || v.uid <= lastVisibleUid || v.ts > lastReadAt),
      "A newly visible Sync version must arrive after the last history read");
    await service.tick();
    const notices = ledger.notifiedProposals();
    for (const p of ledger.proposals({})) {
      if (!createdSeen.has(p.id)) createdSeen.set(p.id, real);
      if (notices.has(p.id) && !notifiedSeen.has(p.id)) notifiedSeen.set(p.id, real);
    }
    // I5: once a published write is watched, its surveillance must last its full
    // week of real time, whatever the wall clock did in between.
    const watched = ledger.watched().some(r => r.path === note);
    if (watched && published.size && watch.since === undefined) watch.since = real;
    if (watch.since !== undefined && watch.unwatchedAt === undefined) {
      if (jumped) watch.during++; else if (watch.phase) watch.after++;
      if (!watched && real - watch.since < WEEK) {
        watch.unwatchedAt = real;
        watch.closedPhase = jumped ? "during-jump" : watch.phase ? "after-jump" : "no-jump";
      }
    }
  }
  try {
    open();
    save(base);
    upload(base, "desktop");
    for (const [index, e] of events.entries()) {
      real += MINUTE;
      const op = String(e.id);
      if ((retired.has(e.id) && ["publish", "confirm", "failBefore", "failAfter"].includes(e.type))
          // The server's Sync client uploads what the disk holds: once another
          // version replaced the write on disk, its own bytes are never sent.
          || (e.type === "send" && (!published.has(e.id) || disk !== published.get(e.id).write.afterText))) { executed.push(false); await tick(); continue; }
      executed.push(true);
      switch (e.type) {
        case "plan": {
          // A revert undoes the last published write: it puts back the exact bytes it found.
          // A target puts back any earlier version Sync holds, inside the ledger or
          // not (the original text, a person's version): 0 is the oldest.
          const last = [...published.values()].at(-1), older = earlier();
          const after = e.target !== undefined && older.length ? older[e.target === 0 ? 0 : e.target % older.length]
            : e.revert && last ? last.write.beforeText : disk + (lineFor(e.id) + "\n").repeat(e.copies);
          const write = { path: note, operationId: op, beforeText: disk, beforeSha256: sha(disk),
            afterText: after, afterSha256: sha(after), committedAtMs: wall() };
          plans.set(e.id, { write, at: real });
          pendingId = e.id;
          journal.recordPublicationIntent(write);
          break;
        }
        case "publish":
          save(plans.get(e.id).write.afterText);
          governed = disk;
          governedAt = uid;
          published.set(e.id, plans.get(e.id));
          break;
        case "confirm": journal.markPublicationPublished(op); pendingId = undefined; break;
        case "failBefore": journal.clearPendingPublication(op); pendingId = undefined; break;
        // Heads before releasePublication existed left such an intent to the journal as is.
        case "failAfter":
          if (journal.releasePublication) journal.releasePublication(op); else hung.add(e.id);
          pendingId = undefined;
          break;
        case "die": retire(); close(); open(); break;
        case "send": upload(published.get(e.id).write.afterText, "server"); break;
        case "sameBytes": if (disk !== null) save(disk); break;
        case "restoreTool": {
          // A tool outside MCP on the server's machine puts back an earlier version
          // exactly; the server's Sync client uploads it.
          const older = earlier();
          if (!older.length) break;
          save(e.pick < 2 ? older.at(-1) : older[e.pick % older.length]);
          upload(disk, "server");
          break;
        }
        case "deviceEdit": case "deviceRestore": {
          // A person on another device adds a note, or puts back an earlier
          // version from Sync's history. The server's client may not receive it.
          const older = earlier();
          const text = e.type === "deviceEdit" ? (versions.at(-1).text ?? "") + `Human note ${++humanNotes}.\n`
            : older.length ? older[e.pick < 2 ? 0 : e.pick % older.length] : undefined;
          if (text === undefined) break;
          upload(text, e.device);
          if (e.received) save(text);
          break;
        }
        case "suspend":
          // The machine sleeps: wall time passes, the monotonic clock stands still.
          downs.push([real, real + e.minutes * MINUTE]);
          real += e.minutes * MINUTE;
          processStart += e.minutes * MINUTE;
          break;
        case "lock":
          await whileLocked(path.join(root, "journal.sqlite"), async () => {
            assert.throws(() => journal.renewExecutionLease(), /locked|busy/i);
            await service.tick();
          });
          journal.renewExecutionLease();
          break;
        case "restart": retire(); close(); open(); break;
        case "jump":
          // Secure Time Seeding and similar corrections move the wall clock by
          // hours or weeks; the server may be stopped while it happens.
          jumped = true; watch.phase = "jump";
          if (e.stopped) { retire(); close(); downs.push([real, real + e.down * MINUTE]); real += e.down * MINUTE; }
          offset += e.hours * HOUR;
          if (e.stopped) open();
          break;
        case "jumpBack": offset = 0; jumped = false; break;
        case "lag": real += e.minutes * MINUTE; break;
        case "offline": offline = true; break;
        case "online":
          if (offline && episodeAt !== undefined) availableAt = real;
          offline = false;
          break;
        case "purge": versions.splice(0, Math.max(0, versions.length - (e.keep ?? 1))); break;
        case "seedLine": {
          const text = lineFor(e.id) + "\n" + (versions.at(-1).text ?? "");
          upload(text, "phone");
          save(text);
          break;
        }
        case "reorder": reversed = !reversed; break;
        case "delete": case "edit": case "overwrite": case "preserve": {
          action = e.type;
          beforeEpisode = ledger.proposals({ state: "open" }).flatMap(p => p.findings);
          // The person edited before receiving the server's upload. Sync stamps the two arrivals separately.
          // `typed`: they also inserted the server's very lines at the same place (only
          // when that upload appended to the version before it), so Sync's merge keeps one copy of each.
          const last = versions.at(-1);
          const simultaneous = (last === stagedUpload || e.late && last.device === "server") && versions.length > 1 ? last : undefined;
          const before = simultaneous ? versions.at(-2) : undefined;
          if (stagedUpload) {
            stagedUpload.ts = real;
            real += e.skewMs ?? 0;
          }
          episodeAt = real;
          if (!offline) availableAt = real;
          stagedUpload = undefined;
          unseen = !!(simultaneous && before);
          typedSame = !!(simultaneous && e.typed && before?.text != null && simultaneous.text != null &&
            simultaneous.text.startsWith(before.text) && simultaneous.text.length > before.text.length);
          const previous = simultaneous && before ? (typedSame ? simultaneous.text : before.text) : versions.at(-1).text;
          lastTypedLines = typedSame ? simultaneous.text.slice(before.text.length).split("\n").filter(Boolean) : [];
          // What the episode itself can remove: the Sync head the device edits, or the server's disk.
          beforeTexts = [previous, disk];
          if (action === "delete") remote = null;
          if (action === "preserve") {
            remote = previous;
            if (typedSame && e.extra) remote += simultaneous.text.slice(before.text.length).repeat(e.extra);
            if (e.move) {
              // This move takes the only line of the stale base from before the run to after it.
              movedInsertionAnchor = typedSame && before.text.trimEnd().split("\n").length === 1;
              const lines = remote.trimEnd().split("\n");
              lines.push(lines.shift());
              remote = lines.join("\n") + "\n";
            }
            if (!e.noAnnotation) remote += "Human annotation.\n";
          }
          if (action === "overwrite") remote = "Independent human draft.\n";
          if (action === "edit") {
            remote = previous.replace(/^(Reserve|Review|Collect).*$/m, "Human replacement paragraph.");
            if (remote === previous) remote += "Human replacement paragraph.\n";
          }
          upload(remote, e.device);
          head = uid;
          break;
        }
        case "receive": save(remote); received = true; break;
      }
      if (index === simultaneousUpload && versions.at(-1)?.device === "server" && versions.at(-1).ts === real) {
        stagedUpload = versions.at(-1);
      }
      await tick();
    }
    const violations = [], knownLimits = [], checked = {};
    const receptionCoverage = {};
    let groupedEpisodes = 0;
    const check = (invariant, id, ok, expected, actual, knownLimit) => {
      checked[invariant] = (checked[invariant] ?? 0) + 1;
      if (!ok) {
        const failure = { invariant, id, expected, actual };
        if (knownLimit) knownLimits.push({ ...failure, reason: knownLimit });
        else violations.push(failure);
      }
    };
    const finish = () => {
      // I3: an operation that never reached the disk is never confirmed, whatever
      // bytes another tool or device later leaves behind.
      const rows = ledger.writesFor(note);
      for (const [id] of plans) {
        if (published.has(id)) continue;
        const row = rows.find(w => w.operationId === String(id));
        check("I3", id, !row || !!row.unconfirmed, "unconfirmed or absent", row ? "confirmed" : "absent");
      }
      // I5: no surveillance closes early (the full week is never reached here).
      if (watch.since !== undefined && watch.phase) {
        check("I5", 0, watch.unwatchedAt === undefined, "watched for a week of real time",
          watch.unwatchedAt === undefined ? "watched" : `closed ${watch.closedPhase} after ${Math.round((watch.unwatchedAt - watch.since) / MINUTE)} min`);
      } else if (watch.unwatchedAt !== undefined) {
        check("I5", 0, false, "watched for a week of real time", `closed without a jump after ${Math.round((watch.unwatchedAt - watch.since) / MINUTE)} min`);
      }
      // Cost of the rule that bytes never confirm: notified proposals citing a loss whose publication is unconfirmed.
      const notices = ledger.notifiedProposals();
      const notified = ledger.proposals({}).filter(p => notices.has(p.id));
      const noise = { notified: notified.length,
        unconfirmed: notified.filter(p => p.findings.some(f => f.reason === "publication_unconfirmed")).length };
      return { violations, knownLimits, checked, executed, groupedEpisodes, receptionCoverage, watch: { during: watch.during, after: watch.after }, noise };
    };
    if (offline || availableAt === undefined) { inspect?.({ ledger, note, real, wall: wall(), createdSeen, notifiedSeen }); return finish(); }
    // A write whose producer is still alive and never returned is in flight: the
    // documented bound judges it 30 minutes after it was first seen, so its loss
    // is due by then (one more minute for the check), if that is later.
    if (pendingId !== undefined) hung.add(pendingId);
    // Time the server was stopped or asleep after the start of a delay extends it.
    const deadlineFor = id => Math.max(availableAt + 30 * MINUTE + downAfter(availableAt),
      hung.has(id) ? plans.get(id).at + 31 * MINUTE + downAfter(plans.get(id).at) : 0);
    const deadline = Math.max(...[...published.keys()].map(deadlineFor), availableAt + 30 * MINUTE + downAfter(availableAt));
    while (real < deadline + tailMinutes * MINUTE) { real += MINUTE; await tick(); }
    inspect?.({ ledger, note, real, wall: wall(), createdSeen, notifiedSeen, episodeAt, deadline });
    assert.equal(existsSync(file) ? readFileSync(file, "utf8") : null, received ? remote : disk,
      "A reconciliation may propose a repair but must never edit the note");
    // A proposal belongs to the episode when it judged the person's version, or
    // when it came after it: a check may cite the loss from the disk while the
    // history does not show that version (it filters by its own clock).
    const ofEpisode = p => p.headUid === head || createdSeen.get(p.id) >= episodeAt;
    const proposals = ledger.proposals({}).filter(p => ofEpisode(p) && createdSeen.get(p.id) <= deadline);
    const latest = ledger.proposals({ state: "open" }).filter(ofEpisode);
    const typedText = lastTypedLines.join("\n");
    // Cases N1 to N8 use one confirmed and uploaded write, keep the full history,
    // and have no long wait before the first write.
    const firstPlan = events.findIndex(e => e.type === "plan");
    const contractShape = published.size === 1 && !events.some(e => e.type === "purge") &&
      !events.some((e, i) => (e.type === "lag" || e.type === "suspend") && i < firstPlan) &&
      [...published.keys()].every(pid => events.some((e, i) => e.type === "send" && e.id === pid && executed[i]));
    const plain = events.every(e => !(e.type === "plan" && (e.target !== undefined || e.revert)) && !["restoreTool", "deviceRestore"].includes(e.type));
    const proofKept = !events.some(e => e.type === "purge");
    for (const [id] of published) {
      const line = lineFor(id);
      // Each operation appends its own line. A later governed revert may remove
      // it legitimately, or put it back (it then also owns it): the server's last
      // governed text is the reference, and any owner's finding cites it.
      const owners = new Set([String(id), ...[...published].filter(([, w]) => count(w.write.afterText, line) > 0).map(([o]) => String(o))]);
      function citations(p, severity) {
        return p.findings.filter(f => (!severity || (f.severity ?? "alert") === severity) && (!f.operationId || owners.has(f.operationId)))
          .flatMap(f => f.missingLines).filter(s => s === line).length;
      }
      // A line the person already wrote (seedLine) has the server's text but is
      // not the server's: only the occurrences governed writes added can be lost.
      const added = [...published.values()].reduce((n, { write }) =>
        n + Math.max(0, count(write.afterText ?? "", line) - count(write.beforeText ?? "", line)), 0);
      const lost = Math.min(count(governed, line) - count(remote, line), added);
      // I7: a line the person's version still holds as often as the server's last governed text is not lost: no
      // alert cites it (an order the bytes cannot settle is indeterminate, never an alert). Only for an episode that
      // keeps the note (preserve), with the person's version as the head and nothing else changing the line: plain
      // appends only (no write aimed at an earlier version, no revert, no restoration), and not a line the person
      // typed too (a real merge of two identical insertions: I8).
      // The fixture retains the person's copies and collapses every matching copy
      // sent by the server, including when the person typed more than the server.
      const mergedCopies = count(typedText, line);
      if (mergedCopies > 0) {
        if (action === "preserve" && plain) {
          const insertingOwners = new Set([...published].filter(([, { write }]) =>
            count(write.afterText, line) > count(write.beforeText, line)).map(([owner]) => String(owner)));
          const missing = (p, reason) => p.findings
            .filter(f => f.kind === "server_content_missing" && (f.severity ?? "alert") === "alert" &&
              insertingOwners.has(f.operationId) && (!reason || f.reason === reason))
            .flatMap(f => f.missingLines).filter(s => s === line).length;
          const alertCitations = Math.max(0, ...latest.map(p => missing(p)));
          const confirmedWrite = ledger.writesFor(note).some(w => w.operationId === String(id) && !w.unconfirmed);
          // Count only non-tied uploads with known provenance. With one write, no
          // intermediate edit, full history, and no move, the bytes force either
          // the changed-neighbours path (same copy count) or the repeated-run
          // path (more copies with unchanged neighbours).
          const skewMs = episode.skewMs;
          if (!episode.late && skewMs > 0 && skewMs <= RECEPTION_WINDOW_MS && !episode.move && proofKept &&
              published.size === 1 && versions.length === 3 && Boolean(episode.noAnnotation) === Boolean(episode.extra)) {
            const clause = `${confirmedWrite ? "confirmed" : "unconfirmed"}/${episode.noAnnotation ? "repeated-run" : "annotated"}`;
            receptionCoverage[clause] = { triggered: latest.some(p => missing(p, "reception_not_proven") >= mergedCopies) };
          }
          if (confirmedWrite && contractShape) {
            const knownLimit = episode.late ? "late_identical_insertion" :
              movedInsertionAnchor ? "identical_insertion_place_moved" :
                episode.extra ? "multiple_identical_insertions" : episode.noAnnotation ? "indistinguishable_upload" : undefined;
            check("I8", id, alertCitations >= mergedCopies, mergedCopies, alertCitations, knownLimit);
          }
        }
        // A line the person typed too is never I7's business: an alert on it is allowed (in doubt, alert).
        continue;
      }
      if (lost <= 0) {
        if (action === "preserve" && remote !== null && plain && proofKept && !episode.move && count(versions.at(-1).text ?? "", line) >= count(governed, line) &&
            [...published.values()].every(w => count(w.write.afterText, line) <= count(remote, line))) {
          const alertCitations = Math.max(0, ...latest.map(p => citations(p, "alert")));
          check("I7", id, alertCitations === 0, "no alert on a line still there", `${alertCitations} cited`);
        }
        continue;
      }
      const cited = Math.max(0, ...latest.map(p => citations(p)));
      check("I1", id, cited >= lost, lost, cited);
      // Occurrences already gone before the person's episode (a restoring tool)
      // are I1's business; I2 and I4 judge what the episode removed.
      const removed = Math.min(lost, Math.max(...beforeTexts.map(t => count(t, line))) - count(remote, line));
      if (removed <= 0) continue;
      // A late intentional deletion with its upload in history is digest-only.
      // An absent upload is ambiguous and can instead warrant an alert.
      // Both uploads must be in history: the operation's own, and that of the
      // server's last governed text after it was written (an older upload of the
      // same bytes proves nothing). Otherwise an alert is allowed instead.
      const uploadKnown = versions.some(v => v.device === "server" && v.text === published.get(id).write.afterText)
        && versions.some(v => v.device === "server" && v.text === governed && v.uid > governedAt);
      // A deletion the server's disk never received leaves the server's copy in
      // place: an alert is allowed instead of the digest (I1 still applies).
      if (action === "delete" && uploadKnown && received) {
        // An alert also counts when the disk had already lost the line before the
        // deletion (a restoring tool): it was reported as a loss first. So does a
        // deletion arriving at the moment of the server's upload: the person never
        // saw that line, so its deletion is not shown deliberate (in doubt, alert).
        const earlier = count(beforeTexts[1], line) < count(governed, line);
        const digest = Math.max(0, ...latest.map(p => citations(p, "digest") + (earlier || unseen ? citations(p, "alert") : 0)));
        check("I4", id, digest >= removed, removed, digest);
      } else if (action !== "delete") {
        const timely = proposals.some(p => (notifiedSeen.get(p.id) ?? Infinity) <= deadlineFor(id) && createdSeen.get(p.id) >= episodeAt
          && citations(p, "alert") >= removed);
        // The fixed IF6 case documents grouping within a still-open episode.
        // An older notice counts only for the very same kind, operation and
        // occurrence count, with no intervening intact read of disk AND Sync.
        const alerted = ledger.proposals({}).filter(p => notifiedSeen.has(p.id) && createdSeen.get(p.id) < episodeAt
          && createdSeen.get(p.id) > (seenIntact.get(id) ?? -Infinity));
        const occurrences = f => f.missingLines.filter(s => s === line).length;
        const persistedEpisode = latest.flatMap(p => p.findings).some(f =>
          (f.severity ?? "alert") === "alert" && owners.has(f.operationId) && occurrences(f) >= removed && [beforeEpisode, alerted.flatMap(p => p.findings)].every(list =>
            list.some(old => (old.severity ?? "alert") === "alert" && old.kind === f.kind && old.operationId === f.operationId && occurrences(old) >= removed)));
        if (!timely && persistedEpisode) groupedEpisodes++;
        else check("I2", id, timely, true, timely);
      }
    }
    return finish();
  } finally { close(); rmSync(root, { recursive: true, force: true }); }
}
