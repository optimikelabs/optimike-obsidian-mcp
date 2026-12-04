// Fails any call after which the journal lost an entry, a blob or an alert.
require("./monotonic-oracle.cjs");
const assert = require("node:assert/strict");
const { mkdtempSync, mkdirSync, realpathSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { test } = require("node:test");
const { createHash } = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");

const plugin = resolve(process.env.JOURNAL_PROPERTY_PLUGIN ?? join(__dirname, ".."));
const { openJournal } = require(join(plugin, "store.cjs"));
const { openReader } = require(join(plugin, "reader.cjs"));
const seed = Number(process.env.JOURNAL_PROPERTY_SEED ?? 0x330d2026) >>> 0;
const budget = Number(process.env.JOURNAL_PROPERTY_CASES ?? 144);
const checkMikeEdits = process.env.JOURNAL_PROPERTY_F4 !== "0";
const sha = text => createHash("sha256").update(text).digest("hex");
assert.ok(Number.isSafeInteger(budget) && budget > 0, "Scenario budget must be a positive integer");

function scenarios() {
  let state = seed;
  const pick = values => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return values[(state >>> 8) % values.length];
  };
  const routes = ["editor", "plugin-editor", "console", "vault", "adapter", "sync", "fs"];
  return Array.from({ length: budget }, (_, i) => ({
    route: routes[i % routes.length],
    known: i % 4 !== 0,
    reload: pick([true, false]),
    external: i % 6 !== 0,
    remove: i % 5 !== 0,
    delay: pick([0, 1, 5, 20, 100, 500]),
    slow: pick(["fast", "fast", "fast", "proof", "unknown"]),
    extra: pick(["none", "rename", "chain-local", "reopen", "revert", "chain-external"]),
  }));
}

function* orderScenarios() {
  let state = seed ^ 0x4f524445;
  const pick = (limit) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return (state >>> 8) % limit;
  };
  const shuffle = lines => {
    const result = [...lines];
    for (let i = result.length - 1; i > 0; i--) {
      const j = pick(i + 1);
      [result[i], result[j]] = [result[j], result[i]];
    }
    return result;
  };
  for (let i = 0; i < budget; i++) {
    const old = Array.from({ length: 2 + pick(7) }, (_, n) => "Line " + n);
    const saved = shuffle(old);
    const before = pick(3) ? [...saved] : shuffle(saved);
    const after = pick(3) ? [...old] : shuffle(old);
    if (pick(4) === 0) {
      const unrelated = "Unrelated old line";
      old.splice(pick(old.length + 1), 0, unrelated);
      saved.splice(pick(saved.length + 1), 0, unrelated);
      before.splice(pick(before.length + 1), 0, unrelated);
    }
    if (pick(4) === 0) {
      const duplicate = old[pick(old.length)];
      for (const lines of [old, saved, before, after]) lines.splice(pick(lines.length + 1), 0, duplicate);
    }
    const extra = pick(3) !== 0;
    if (extra) after.splice(pick(after.length + 1), 0, "Unrelated remote addition");
    const route = ["sync", "console", "vault", "stale editor", "plugin editor", "Mike"][pick(6)];
    yield { old, saved, before, after, route, extra };
    // Replay selected writes with an extra occurrence of a shared line.
    if (i % 24 === 0) {
      yield { old, saved, before, after: [...after, old[0]], route, extra };
      yield { old, saved, before: saved, after: [...saved, "Unrelated remote addition", ...old], route, extra: true };
      const [a, b, middle] = shuffle(["First", "Second", "Between"]);
      const original = ["modification: before", a, middle, b, "Old neighbor"];
      const moved = ["modification: before", b, middle, a, "Old neighbor"];
      const [metadata, addition, neighbor] = ["modification: after", "Inserted above", "Edited neighbor"];
      // Both writes restore the old order beside the saved one: both orders
      // read, an ambiguity even beside the intact saved span (owner rule Q3).
      yield { old: original, saved: moved, before: moved, route: "sync", extra: true, expected: "orderAmbiguous",
        after: [metadata, addition, b, middle, a, neighbor, b] };
      yield { old: original, saved: moved, before: moved, route: "sync", extra: true, expected: "orderAmbiguous",
        after: [metadata, addition, a, middle, b, middle, a, neighbor] };
    }
  }
}

// Every pair gets a verdict from the documented rule (owner rule Q3 of
// 04/12), written independently of the implementation.
function lostPairs({ old, saved, before, after }) {
  const pairs = [];
  const names = [...new Set(saved)];
  const contains = (sequence, expected) => {
    let cursor = 0;
    for (const name of sequence) if (name === expected[cursor]) cursor++;
    return cursor === expected.length;
  };
  for (let i = 0; i < names.length; i++) for (const right of names.slice(i + 1)) {
    const left = names[i];
    const [original, change, prior, final] = [old, saved, before, after].map(lines =>
      lines.filter(line => line === left || line === right));
    if ([original, change, prior, final].some(lines => !lines.includes(left) || !lines.includes(right))) continue;
    if (contains(prior, change) && !contains(prior, original) && contains(final, original)) {
      const ambiguous = contains(final, change);
      // Both orders read: an ambiguity, even beside an intact saved block
      // (owner rule Q3 of 04/12). A repeated empty line alone settles nothing.
      if (ambiguous) {
        const repeatedNonempty = [left, right].some(line => line && final.filter(value => value === line).length > 1);
        if (!repeatedNonempty) continue;
      }
      pairs.push({ names: [left, right], ambiguous,
        repeated: original.length > 2 || change.length > 2 || prior.length > 2 || final.length > 2,
        exact: contains(change, prior) && contains(original, final) });
    }
  }
  return pairs;
}

// Histories with an outcome fixed by construction under stable headings.
// Each write after the save is external; every step names its verdict. The
// whole saved version is protected (owner rule Q3 of 04/12): an intact saved
// span beside the old order, in its section or another, reads both orders.
function* sectionScenarios() {
  let state = seed ^ 0x53454354;
  const pick = limit => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return (state >>> 8) % limit;
  };
  const families = [
    "date-changed", "inserted-above", "changed-neighbor", "separator-and-date", "conflict-copy-after",
    "old-copy-in-later-section", "copy-after-then-date",
    "copy-in-archive-undo-in-work", "new-line-copy-in-archive-undo-in-work", "undo-in-work-copy-in-annex",
    "conflict-copy-before", "undo-without-copy", "remove-last-saved-copy", "remove-last-saved-copy-and-add",
  ];
  for (let i = 0; i < budget; i++) {
    const family = families[i % families.length];
    const a = "Task a" + pick(90), b = "Task b" + pick(90);
    const middle = Array.from({ length: pick(3) }, (_, n) => "Between " + n);
    const date = "modification: " + pick(500), later = date + " updated";
    const [archive, work, annex] = ["# Archive " + pick(9), "## Work " + pick(9), "# Annex " + pick(9)];
    const oldBlock = [a, ...middle, b], savedBlock = [b, ...middle, a];
    const note = (meta, archived, current, annexed = []) => [meta, archive, ...archived, work, ...current, annex, ...annexed];
    let old = note(date, [], oldBlock), saved = note(date, [], savedBlock);
    let names = [...new Set(savedBlock)];
    let steps;
    switch (family) {
      case "date-changed": steps = [[note(later, [], [...savedBlock, b]), "orderAmbiguous"]]; break;
      case "inserted-above": steps = [[note(date, [], ["Inserted above", ...savedBlock, b]), "orderAmbiguous"]]; break;
      case "changed-neighbor":
        old = note(date, [], [...oldBlock, "Neighbor"]);
        saved = note(date, [], [...savedBlock, "Neighbor"]);
        steps = [[note(date, [], [...savedBlock, "Neighbor edited", b]), "orderAmbiguous"]];
        break;
      case "separator-and-date":
        old = [date, a, "---", b, "---"];
        saved = [date, b, "---", a, "---"];
        steps = [[[later, b, "---", a, "---", "Appended", "---"], "quiet"]];
        break;
      case "conflict-copy-after": steps = [[note(date, [], [...savedBlock, ...oldBlock]), "orderAmbiguous"]]; break;
      case "old-copy-in-later-section": steps = [[note(date, [], savedBlock, oldBlock), "orderAmbiguous"]]; break;
      case "copy-after-then-date":
        steps = [[note(date, [], [...savedBlock, ...oldBlock]), "orderAmbiguous"],
          [note(later, [], [...savedBlock, ...oldBlock]), "quiet"]];
        break;
      case "copy-in-archive-undo-in-work": steps = [[note(date, savedBlock, oldBlock), "alert"]]; break;
      case "new-line-copy-in-archive-undo-in-work": {
        const added = [b, ...middle, "New line", a];
        saved = note(date, [], added);
        // The saved new line now sits on the other side of a heading: that
        // context pair may be the one reported (owner rule Q3 of 04/12).
        names = [...new Set([work, ...added])];
        steps = [[note(date, added, oldBlock), "alert"]];
        break;
      }
      case "undo-in-work-copy-in-annex": steps = [[note(date, [], oldBlock, savedBlock), "alert"]]; break;
      case "conflict-copy-before": steps = [[note(date, [], [...oldBlock, ...savedBlock]), "orderAmbiguous"]]; break;
      case "undo-without-copy": steps = [[note(later, [], oldBlock), "reordered"]]; break;
      case "remove-last-saved-copy":
        steps = [[note(date, [], [...savedBlock, ...oldBlock]), "orderAmbiguous"], [note(date, [], oldBlock), "reordered"]];
        break;
      case "remove-last-saved-copy-and-add":
        steps = [[note(date, [], [...savedBlock, ...oldBlock]), "orderAmbiguous"],
          [note(date, [], [...oldBlock, "Added " + pick(9)]), "reordered"]];
        break;
    }
    yield { family, names, old, saved, steps };
  }
}

function wholeLostPairs({ old, saved, before, after }) {
  // The latest save protects the order of its whole version (owner rule Q3 of
  // 04/12): a saved pair readable before the write and no longer after it is
  // lost, unless the save kept it exactly as the older version had it.
  const pairs = [];
  const names = [...new Set(saved)];
  const contains = (sequence, expected) => {
    let cursor = 0;
    for (const name of sequence) if (name === expected[cursor]) cursor++;
    return cursor === expected.length;
  };
  for (let i = 0; i < names.length; i++) for (const right of names.slice(i + 1)) {
    const left = names[i];
    const [original, change, prior, final] = [old, saved, before, after].map(lines =>
      lines.filter(line => line === left || line === right));
    if ([change, prior, final].some(lines => !lines.includes(left) || !lines.includes(right))) continue;
    if (original.join("\n") === change.join("\n")) continue;
    if (contains(prior, change) && !contains(final, change) && !contains(change, final)) pairs.push([left, right]);
  }
  return pairs;
}

test("replayable preimage property for journaled, unseen and stale-editor writes", t => {
  // The simulator checks logical receipts. The worker and journal tests
  // separately cover crash durability and the production SQLite settings.
  const exec = DatabaseSync.prototype.exec;
  t.mock.method(DatabaseSync.prototype, "exec", function (sql) {
    const simulated = sql.replace("synchronous = EXTRA; PRAGMA fullfsync = ON",
      "synchronous = OFF; PRAGMA fullfsync = OFF");
    // The test opens a real SQLite journal per batch. Only its rollback
    // file moves to memory, after the production open has checked the mode.
    return exec.call(this, simulated.startsWith("PRAGMA auto_vacuum = INCREMENTAL;")
      ? simulated + " PRAGMA journal_mode = MEMORY;" : simulated);
  });
  const temp = realpathSync.native(tmpdir());
  const dir = mkdtempSync(join(temp, "save-journal-property-"));
  const vault = join(dir, "vault");
  mkdirSync(vault);
  let now = Date.UTC(2026, 11, 2);
  let batch = 0;
  const open = () => openJournal({ root: join(dir, "journal-" + batch), vault, syncRoots: [], now: () => now });
  let journal = open();
  let reader = openReader(journal.directory);
  function reopen() {
    reader.close();
    journal.close();
    journal = open();
    reader = openReader(journal.directory);
  }
  t.after(() => {
    reader.close();
    journal.close();
    if (resolve(temp, dir) === dir && dir.startsWith(join(temp, "save-journal-property-"))) {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  const failures = new Map();
  const checks = { F1: 0, F2: 0, F3: 0, F4: 0, formatting: 0 };
  for (const [i, scenario] of scenarios().entries()) {
    if (i && i % 250 === 0) { batch++; reopen(); }
    const { route, known, reload, external, remove, delay, slow, extra } = scenario;
    let path = "Note " + i + ".md";
    const title = "Heading " + i + "\n";
    const line = "Existing " + i;
    const externalLine = "External " + i;
    const initial = title + line + "\n";
    let disk = initial;
    let displayed = initial;
    let receivedOutside = false;
    const contributions = new Set();
    const append = (text, traits = {}) => journal.append({
      path, bytes: Buffer.from(text), origin: "external", event: "modify", observedMs: ++now, ...traits,
    });

    if (known) append(initial, { origin: "editor-save" });
    if (external) {
      disk += externalLine + "\n";
      // The watcher sees an intermediate version after this fixture's delay.
      // For direct fs pairs, 0–20 ms models the residual measured window.
      receivedOutside = delay >= (route === "fs" ? 30 : 5);
      if (receivedOutside) {
        append(disk, { skipIfSame: true });
        contributions.add(externalLine);
      }
      if (reload) displayed = disk;
    }
    if (extra === "rename") {
      // The rename hook reads the old path before it moves the file.
      if (known && external && !receivedOutside) {
        append(disk, { gapOnly: true });
        contributions.add(externalLine);
      }
      const source = path;
      path = "Moved " + i + ".md";
      append(disk, { fromPath: source, event: "rename", origin: "editor-save" });
    } else if (extra === "chain-local" && receivedOutside) {
      disk += "Plugin metadata " + i + "\n";
      append(disk, { origin: "local", preimageCaptureId: path + ":deduped-before-extension" });
      if (reload) displayed = disk;
    } else if (extra === "chain-external" && receivedOutside) {
      const second = "Second external " + i;
      disk += second + "\n";
      append(disk, { skipIfSame: true });
      contributions.add(second);
      if (reload) displayed = disk;
    } else if (extra === "reopen") {
      reopen();
    }
    now += delay;
    const before = disk;
    const changed = extra === "revert" ? initial : remove ? title
      : (route === "editor" ? displayed : disk) + "Addition " + i + "\n";
    const editor = route === "editor" || route === "plugin-editor";
    const baselineId = path + ":before";
    const hasHistory = known || receivedOutside || extra === "rename";
    let preimage = {};
    if (route !== "fs" && slow === "fast") {
      // The former flag also lets this replay drive the initial-copy path in
      // the older store. The current capture adapter uses retainFirstPreimage.
      append(before, { gapOnly: true, retainFirstPreimage: true, writePreimage: true, captureId: baselineId });
      if (known && external && !receivedOutside && extra !== "rename") contributions.add(externalLine);
      preimage = { preimageCaptureId: baselineId };
    } else if (route !== "fs") {
      preimage = { preimageUnknown: true };
      if (slow === "proof") preimage.preimageEvidence = { bytes: Buffer.from(before) };
    }
    append(changed, {
      ...preimage,
      skipIfSame: route === "fs",
      origin: editor ? "editor-save" : route === "vault" || route === "adapter" ? "local" : "external",
      editorBaseSha256: route === "editor" ? sha(displayed) : undefined,
      unattestedEditor: route === "plugin-editor",
    });
    if (extra === "reopen") reopen();

    const findings = journal.checkDisappearances().filter(finding => finding.path === path);
    journal.markNotified(findings.map(finding => finding.seq));
    const uncertain = findings.some(finding => finding.reasonCode === "preimage-unknown");
    const namesRecoverableLine = line => findings.some(finding => {
      if (!finding.details?.missing.includes(line) || !/^[\da-f]{64}$/.test(finding.sha256 ?? "")) return false;
      // The alert can point to the earlier version that introduced the line.
      return reader.restore(finding.sha256)?.toString("utf8").split("\n").includes(line);
    });
    const failed = (label, condition) => {
      if (!condition && !failures.has(label)) failures.set(label, { i, ...scenario });
    };
    const writtenByMike = route === "editor" && displayed === before;
    const unverified = route !== "fs" && (slow === "unknown" ||
      (slow === "proof" && external && !receivedOutside && extra !== "rename"));
    if (route !== "fs" && slow === "fast") {
      failed(hasHistory ? "readable preimage" : "R2: readable first preimage", reader.restore(sha(before))?.equals(Buffer.from(before)));
    }
    if (route === "fs" && receivedOutside) {
      failed("observed direct preimage is recoverable", reader.restore(sha(before))?.equals(Buffer.from(before)));
    }
    // Unknown proof must be checked even when an external version was already
    // observed and might still be on disk.
    if (!hasHistory) {
      failed(slow === "fast" ? "D1: first write stays silent" : "m1b: no first-write uncertainty", findings.length === 0);
    } else if (unverified) {
      failed("unverified overwrite must be visible", uncertain);
    } else if (!writtenByMike) {
      for (const effect of contributions) {
        if (changed.split("\n").includes(effect)) continue;
        if (extra === "rename") checks.F1++;
        if (extra === "chain-local") checks.F2++;
        const label = extra === "rename" ? "F1: renamed external contribution"
          : extra === "chain-local" ? "F2: external contribution after metadata edit"
          : route === "editor" ? "R1: stale editor" : route === "plugin-editor" ? "E: plugin editor"
          : route === "fs" ? "observed direct writes" : receivedOutside ? "D2: observed external version"
            : route === "console" ? "console race" : "external loss";
        failed(label, namesRecoverableLine(effect));
      }
    } else {
      failed("intentional removal stays silent", findings.length === 0);
    }
    if (!unverified && before.trimEnd().split("\n").every(effect => changed.split("\n").includes(effect))) {
      if (extra === "rename") checks.F3++;
      failed(extra === "rename" ? "F3: additive write after rename" : "no loss without removal", findings.length === 0);
    }
    if (checkMikeEdits && known && !external && !unverified && ["vault", "adapter", "plugin-editor"].includes(route) &&
        !changed.split("\n").includes(line)) {
      checks.F4++;
      failed("F4: plugin removal of Mike's text", namesRecoverableLine(line));
    }
  }
  if (checkMikeEdits) {
    // The oracle uses the fixture's transformation and verifies the recovered bytes.
    const layouts = ["same", "words", "line", "link", "property", "list value", "type"];
    let state = seed ^ 0x4634;
    const pick = limit => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return (state >>> 8) % limit;
    };
    batch++; reopen();
    for (let i = 0; i < budget; i++) {
      if (i && i % 250 === 0) { batch++; reopen(); }
      const path = "Formatting " + i + ".md";
      const mode = layouts[pick(layouts.length)];
      const origin = ["external", "local", "editor-save"][pick(3)];
      const original = "---\ncréation: 2026-12-01\nmodification: 2026-12-02\nstatus: 'active'\ntags: [one, two]\npriority: 1\n---\n\nCafé important\nAnother line\n[[Destination|link]]\n";
      const text = ["---", "priority: " + (mode === "type" ? '"1"' : "1"),
        "tags: " + (mode === "list value" ? "[one]" : "[one, two]"),
        "status: " + (mode === "property" ? '"inactive"' : '"active"'),
        "modification: 2026-12-03", "création: 2026-12-03", "---", "",
        mode === "words" ? "Cafe\u0301" : "Cafe\u0301 important",
        mode === "line" ? "" : "Another line",
        mode === "link" ? "link" : "[[Destination|link]]",
      ].map((line, n) => n > 6 && pick(2) ? "  " + line + "  " : line).join("\r\n") + "\r\n";
      const append = (bytes, attrs) => journal.append({
        path, bytes: Buffer.from(bytes), event: "modify", observedMs: ++now, ...attrs,
      });
      const saved = append(original, { origin: "editor-save" });
      const trigger = append(text, { origin, unattestedEditor: origin === "editor-save" });
      const findings = journal.checkDisappearances().filter(f => f.path === path);
      journal.markNotified(findings);
      const expected = { words: "Café important", line: "Another line", link: "[[Destination|link]]",
        property: 'status: "active"', "list value": 'tags.[]: "two"', type: "priority: 1" }[mode];
      const finding = findings.find(f => f.seq === saved.seq && f.triggerSeq === trigger.seq);
      const label = expected ? "F4: content loss despite formatting" : "F4: equivalent formatting stays silent";
      const matches = expected ? finding?.details?.missing.includes(expected) &&
        reader.restore(saved.sha256)?.equals(Buffer.from(original)) : !findings.length;
      if (expected) checks.F4++;
      else checks.formatting++;
      if (!matches && !failures.has(label)) failures.set(label, { i, mode, origin, expected, findings });
    }
  }
  batch++;
  reopen();
  checks.order = 0;
  checks.orderWithExtra = 0;
  checks.orderSilent = 0;
  checks.orderAmbiguous = 0;
  checks.orderKnownQuiet = 0;
  checks.orderKnownAmbiguous = 0;
  checks.repeatedExactReversals = 0;
  checks.repeatedExactSilentLosses = 0;
  checks.orderSilentLosses = 0;
  checks.orderFalseAlerts = 0;
  let index = 0;
  for (const scenario of orderScenarios()) {
    const i = index++;
    if (i && i % 250 === 0) { batch++; reopen(); }
    const path = "Order " + i + ".md";
    const { old, saved, before, after, route, extra, expected } = scenario;
    const contents = lines => lines.join("\n") + "\n";
    const append = (lines, traits = {}) => journal.append({
      path, bytes: Buffer.from(contents(lines)), origin: "external", event: "modify", observedMs: ++now, ...traits,
    });
    const initial = append(old);
    const savedEntry = append(saved, { origin: "editor-save" });
    let immediate = savedEntry;
    if (contents(before) !== contents(saved)) immediate = append(before, {
      origin: "editor-save", editorBaseSha256: savedEntry.sha256,
    });
    const final = append(after, {
      origin: route === "vault" ? "local" : route.endsWith("editor") || route === "Mike" ? "editor-save" : "external",
      unattestedEditor: route === "plugin editor",
      editorBaseSha256: route === "stale editor" && initial.sha256 !== immediate.sha256 ? initial.sha256
        : route === "Mike" ? immediate.sha256 : undefined,
    });
    const findings = journal.checkDisappearances().filter(finding => finding.path === path);
    journal.markNotified(findings);
    const displayedCurrent = route === "Mike" || (route === "stale editor" && initial.sha256 === immediate.sha256);
    const candidates = [[savedEntry, old, saved]];
    if (immediate.seq !== savedEntry.seq) candidates.push([immediate, saved, before]);
    const latest = candidates.at(-1)[0].seq;
    const bySave = new Map(candidates.map(([entry, old, saved]) => [entry.seq, {
      pairs: displayedCurrent ? [] : lostPairs({ old, saved, before, after }), saved,
      whole: displayedCurrent || entry.seq !== latest ? [] : wholeLostPairs({ old, saved, before, after }),
    }]));
    // The oracle must reach the outcome fixed by these constructed histories.
    if (expected === "quiet") {
      checks.orderKnownQuiet++;
      assert.equal(bySave.get(savedEntry.seq).pairs.length, 0, "Constructed history keeps the saved order alone");
    }
    if (expected === "orderAmbiguous") {
      checks.orderKnownAmbiguous++;
      const pairs = bySave.get(savedEntry.seq).pairs;
      assert.ok(pairs.length && pairs.every(pair => pair.ambiguous), "Constructed history must fit both orders");
    }
    for (const [seq, { pairs, saved }] of bySave) {
      const required = pairs;
      if (!required.length) continue;
      checks.order++;
      if (extra) checks.orderWithExtra++;
      const order = findings.find(finding => finding.seq === seq && finding.triggerSeq === final.seq);
      if (!order) checks.orderSilentLosses++;
      if (seq === savedEntry.seq && required.some(pair => pair.repeated && pair.exact)) {
        checks.repeatedExactReversals++;
        if (!findings.length) checks.repeatedExactSilentLosses++;
      }
      const ambiguous = required.every(pair => pair.ambiguous);
      if (ambiguous) checks.orderAmbiguous++;
      const field = ambiguous ? "orderAmbiguous" : "reordered";
      const flagged = order?.details?.[field];
      const valid = flagged && !order.details[ambiguous ? "reordered" : "orderAmbiguous"] &&
        pairs.some(pair => pair.ambiguous === ambiguous && pair.names.includes(flagged[0]) &&
          pair.names.includes(flagged[1]) && flagged[0] !== flagged[1]);
      const label = extra ? "e: order loss with an unrelated addition" : "e: order loss";
      if ((!valid || !reader.restore(order.sha256)?.equals(Buffer.from(contents(saved)))) && !failures.has(label)) {
        failures.set(label, { i, ...scenario, expected: pairs, alerted: Boolean(order), flagged });
      }
    }
    const expectsSilence = ![...bySave.values()].some(({ pairs }) => pairs.length);
    if (expectsSilence) checks.orderSilent++;
    // The whole saved version is protected (owner rule of 04/12): removing a
    // saved line is a content loss, which this order check does not judge.
    const count = (lines, line) => lines.filter(value => value === line).length;
    const removesSavedLine = ({ seq, details }) => !displayedCurrent && !details?.orderAmbiguous && !details?.reordered &&
      details?.missing.length && details.missing.every(line =>
        count(after, line) < count(bySave.get(seq)?.saved ?? [], line));
    const wholeOrder = ({ seq, details }) => details?.reordered &&
      bySave.get(seq)?.whole.some(pair => details.reordered.every(line => pair.includes(line)));
    const unexpected = findings.filter(finding => !removesSavedLine(finding) && !wholeOrder(finding)).filter(finding => expectsSilence ||
      (finding.details?.orderAmbiguous && !bySave.get(finding.seq)?.pairs.some(pair => pair.ambiguous &&
        finding.details.orderAmbiguous.every(line => pair.names.includes(line)))));
    if (unexpected.length) {
        checks.orderFalseAlerts++;
        const label = "e: an intact or intentionally changed order stays silent";
        if (!failures.has(label)) failures.set(label, { i, ...scenario, findings: unexpected });
    }
  }
  batch++;
  reopen();
  checks.sections = {};
  for (const [i, { family, names, old, saved, steps }] of [...sectionScenarios()].entries()) {
    if (i && i % 250 === 0) { batch++; reopen(); }
    const path = "Section " + i + ".md";
    const counts = checks.sections[family] ??= { steps: 0, alerts: 0, silentLosses: 0, falseAlerts: 0 };
    const contents = lines => lines.join("\n") + "\n";
    const append = (lines, traits = {}) => journal.append({
      path, bytes: Buffer.from(contents(lines)), origin: "external", event: "modify", observedMs: ++now, ...traits,
    });
    append(old);
    const savedEntry = append(saved, { origin: "editor-save" });
    for (const [step, [lines, verdict]] of steps.entries()) {
      const write = append(lines);
      const findings = journal.checkDisappearances().filter(finding => finding.path === path);
      journal.markNotified(findings);
      counts.steps++;
      const order = findings.find(finding => finding.seq === savedEntry.seq && finding.triggerSeq === write.seq &&
        (finding.details?.reordered || finding.details?.orderAmbiguous));
      if (order) counts.alerts++;
      const flagged = order?.details.reordered ?? order?.details.orderAmbiguous;
      let ok;
      if (verdict === "quiet") {
        // Order only: a changed date line is a content loss judged elsewhere
        // (the whole saved version is protected, owner rule of 04/12).
        ok = !findings.some(finding => finding.details?.reordered || finding.details?.orderAmbiguous);
        if (!ok) counts.falseAlerts++;
      } else {
        if (!order) counts.silentLosses++;
        ok = Boolean(order) && flagged.every(line => names.includes(line)) && flagged[0] !== flagged[1] &&
          (verdict === "alert" || Boolean(order.details[verdict])) &&
          Boolean(reader.restore(order.sha256)?.equals(Buffer.from(contents(saved))));
      }
      const label = "s: " + family + " step " + (step + 1) + " is " + verdict;
      if (!ok && !failures.has(label)) failures.set(label, { i, old, saved, steps, findings });
    }
  }
  t.diagnostic("seed 0x" + seed.toString(16) + ", " + budget + " scenarios, checks " + JSON.stringify(checks));
  assert.deepEqual([...failures], [], "Replay seed 0x" + seed.toString(16) + " (" + budget + " scenarios)");
});
