import { isolatedStateDirectory } from "../test-support/isolated-state.mjs";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { whileLocked } from "./locked-journal.mjs";
import os from "node:os";
import path from "node:path";
// Production modules validate the runtime environment at import time.
process.env.OBSIDIAN_RUNTIME_MODE = "headless-filesystem";
process.env.OBSIDIAN_VAULT = path.join(isolatedStateDirectory, "vault");
process.env.OPTIMIKE_VAULT_TIMEZONE = "UTC";
mkdirSync(process.env.OBSIDIAN_VAULT);
const { SyncReconcilerLedger } = await import("../../dist/services/syncReconciler/ledger.js");
const { SyncReconciler } = await import("../../dist/services/syncReconciler/reconciler.js");
const { ObsidianNoteReplaceJournal } = await import("../../dist/services/operations/obsidianNoteReplaceJournal.js");

const MINUTE = 60_000;
const base = "Project inventory.\n";
const lineFor = id => ["", "Reserve the training room.", "Review the delivery schedule.", "Collect the signed forms."][id];
const sha = text => createHash("sha256").update(text).digest("hex");

// Disk writes are the ground truth. The two production SQLite journals and
// the production poller observe them. Only devices, Sync and time are modeled.
export async function exercise(events) {
  const root = mkdtempSync(path.join(os.tmpdir(), "sync-scenario-"));
  const vaultRoot = path.join(root, "vault");
  mkdirSync(vaultRoot);
  const note = "Inventory.md";
  const file = path.join(vaultRoot, note);
  let now = Date.UTC(2026, 0, 4), disk = base, remote, reversed = false, offline = false;
  let episodeAt, availableAt, action, uid = 0, head, pendingId;
  const retired = new Set(), executed = [];
  const plans = new Map(), published = new Map(), seenIntact = new Map();
  let beforeEpisode = [];
  const versions = [];
  function save(text) {
    disk = text;
    if (text === null) rmSync(file, { force: true });
    else {
      writeFileSync(file, text, "utf8");
      utimesSync(file, now / 1000, now / 1000);
    }
  }
  function upload(text, device) {
    versions.push({ uid: ++uid, ts: now, device, deleted: text === null, text, sha256: text === null ? null : sha(text) });
  }
  let ledger, journal, service;
  function open() {
    ledger = new SyncReconcilerLedger(path.join(root, "ledger.sqlite"));
    journal = new ObsidianNoteReplaceJournal(path.join(root, "journal.sqlite"), { now: () => now, monotonicNow: () => now, sqliteBusyTimeoutMs: 1 });
    service = new SyncReconciler({
      vaultRoot, ledger, now: () => now, monotonicNow: () => now, serverDevices: ["server"],
      pending: { list: () => journal.pendingPublications(), done: id => journal.clearPendingPublication(id) },
      history: {
        async list(p, since) {
          if (offline) throw Error("offline fixture");
          const visible = p === note ? versions.filter(v => v.ts >= since) : [];
          if (p === note && episodeAt === undefined) {
            for (const [id, { copies }] of published) {
              const intact = text => (text ?? "").split("\n").filter(s => s === lineFor(id)).length >= copies;
              if (intact(visible.at(-1)?.text) && intact(disk)) seenIntact.set(id, now);
            }
          }
          return { complete: true, versions: reversed ? visible.reverse() : visible };
        },
        state: () => ({ state: "stopped" }), close() {},
      },
    });
  }
  function close() { service?.stop(); journal?.close(); ledger?.close(); }
  try {
    open();
    save(base);
    upload(base, "desktop");
    for (const e of events) {
      now += MINUTE;
      const op = String(e.id);
      // A restarted producer never resumes its old call stack. Sync may
      // still send the last bytes if they were actually published before it stopped.
      if ((retired.has(e.id) && ["publish", "confirm", "failBefore", "failAfter"].includes(e.type))
          || (e.type === "send" && !published.has(e.id))) { executed.push(false); await service.tick(); continue; }
      executed.push(true);
      switch (e.type) {
        case "plan": {
          const after = disk + (lineFor(e.id) + "\n").repeat(e.copies);
          const write = { path: note, operationId: op, beforeText: disk, beforeSha256: sha(disk),
            afterText: after, afterSha256: sha(after), committedAtMs: now };
          plans.set(e.id, { write, copies: e.copies });
          pendingId = e.id;
          journal.recordPublicationIntent(write);
          break;
        }
        case "publish":
          save(plans.get(e.id).write.afterText);
          published.set(e.id, plans.get(e.id));
          break;
        case "confirm": journal.markPublicationPublished(op); pendingId = undefined; break;
        case "failBefore": journal.clearPendingPublication(op); pendingId = undefined; break;
        case "failAfter": journal.releasePublication(op); pendingId = undefined; break;
        case "send": upload(published.get(e.id).write.afterText, "server"); break;
        case "sameBytes": if (disk !== null) save(disk); break;
        case "lock":
          await whileLocked(path.join(root, "journal.sqlite"), async () => {
            assert.throws(() => journal.renewExecutionLease(), /locked|busy/i);
            await service.tick();
          });
          journal.renewExecutionLease();
          break;
        case "restart":
          if (pendingId !== undefined) retired.add(pendingId);
          pendingId = undefined;
          close(); open();
          break;
        case "lag": now += e.minutes * MINUTE; break;
        case "offline": offline = true; break;
        case "online":
          if (offline && episodeAt !== undefined) availableAt = now;
          offline = false;
          break;
        case "purge": versions.splice(0, Math.max(0, versions.length - 1)); break;
        case "reorder": reversed = !reversed; break;
        case "delete": case "edit": case "overwrite": case "preserve": {
          action = e.type;
          episodeAt = now;
          beforeEpisode = ledger.proposals({ state: "open" }).flatMap(p => p.findings);
          if (!offline) availableAt = now;
          const previous = versions.at(-1).text;
          if (action === "delete") remote = null;
          if (action === "preserve") remote = previous + "Human annotation.\n";
          if (action === "overwrite") remote = "Independent human draft.\n";
          if (action === "edit") {
            remote = previous.replace(/^(Reserve|Review|Collect).*$/m, "Human replacement paragraph.");
            if (remote === previous) remote += "Human replacement paragraph.\n";
          }
          upload(remote, e.device);
          head = uid;
          break;
        }
        case "receive": save(remote); break;
      }
      await service.tick();
    }
    if (offline || availableAt === undefined) return { violations: [], checked: {}, executed };
    const deadline = availableAt + 30 * MINUTE;
    while (now < deadline) { now += MINUTE; await service.tick(); }
    assert.equal(existsSync(file) ? readFileSync(file, "utf8") : null, remote,
      "A reconciliation may propose a repair but must never edit the note");
    const notices = ledger.notifiedProposals();
    const proposals = ledger.proposals({}).filter(p => p.headUid === head && p.createdAtMs <= deadline);
    const latest = ledger.proposals({ state: "open" }).filter(p => p.headUid === head);
    const violations = [], checked = {};
    let groupedEpisodes = 0;
    const check = (invariant, id, ok, expected, actual) => {
      checked[invariant] = (checked[invariant] ?? 0) + 1;
      if (!ok) violations.push({ invariant, id, expected, actual });
    };
    for (const [id, { copies, write }] of published) {
      const line = lineFor(id);
      // Unique text per operation, including identical occurrences inside one
      // write. No later governed write removes anything in this grammar.
      const lost = copies - (remote ?? "").split("\n").filter(s => s === line).length;
      if (lost <= 0) continue;
      function citations(p, severity) {
        return p.findings.filter(f => (!severity || (f.severity ?? "alert") === severity) && (!f.operationId || f.operationId === String(id)))
          .flatMap(f => f.missingLines).filter(s => s === line).length;
      }
      const cited = Math.max(0, ...latest.map(p => citations(p)));
      check("I1", id, cited >= lost, lost, cited);
      // A late intentional deletion with its upload in history is digest-only.
      // An absent upload is ambiguous and can instead warrant an alert.
      const uploadKnown = versions.some(v => v.device === "server" && v.text === write.afterText);
      if (action === "delete" && uploadKnown) {
        const digest = Math.max(0, ...latest.map(p => citations(p, "digest")));
        check("I4", id, digest >= lost, lost, digest);
      } else if (action !== "delete") {
        const timely = proposals.some(p => notices.has(p.id) && p.createdAtMs >= episodeAt && citations(p, "alert") >= lost);
        // The fixed IF6 case documents grouping within a still-open episode.
        // An older notice counts only for the very same kind, operation and
        // occurrence count, with no intervening intact read of disk AND Sync.
        const alerted = ledger.proposals({}).filter(p => notices.has(p.id) && p.createdAtMs < episodeAt
          && p.createdAtMs > (seenIntact.get(id) ?? -Infinity));
        const count = f => f.missingLines.filter(s => s === line).length;
        const persistedEpisode = latest.flatMap(p => p.findings).some(f =>
          (f.severity ?? "alert") === "alert" && f.operationId === String(id) && count(f) >= lost && [beforeEpisode, alerted.flatMap(p => p.findings)].every(list =>
            list.some(old => (old.severity ?? "alert") === "alert" && old.kind === f.kind && old.operationId === f.operationId && count(old) >= lost)));
        if (!timely && persistedEpisode) groupedEpisodes++;
        else check("I2", id, timely, true, timely);
      }
    }
    return { violations, checked, executed, groupedEpisodes };
  } finally { close(); rmSync(root, { recursive: true, force: true }); }
}
