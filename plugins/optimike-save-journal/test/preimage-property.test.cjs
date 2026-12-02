const assert = require("node:assert/strict");
const { mkdtempSync, mkdirSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { test } = require("node:test");
const { createHash } = require("node:crypto");

const plugin = resolve(process.env.JOURNAL_PROPERTY_PLUGIN ?? join(__dirname, ".."));
const { openJournal } = require(join(plugin, "store.cjs"));
const { openReader } = require(join(plugin, "reader.cjs"));
const seed = 0x330d2026;
const budget = 144;
const sha = text => createHash("sha256").update(text).digest("hex");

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
  }));
}

test("replayable preimage property for journaled, unseen and stale-editor writes", t => {
  const dir = mkdtempSync(join(tmpdir(), "save-journal-property-"));
  const vault = join(dir, "vault");
  mkdirSync(vault);
  let now = Date.UTC(2026, 11, 2);
  const journal = openJournal({ root: join(dir, "journal"), vault, syncRoots: [], now: () => now });
  const reader = openReader(journal.directory);
  t.after(() => {
    reader.close();
    journal.close();
    if (resolve(tmpdir(), dir) === dir && dir.startsWith(join(tmpdir(), "save-journal-property-"))) {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  const failures = new Map();
  for (const [i, scenario] of scenarios().entries()) {
    const { route, known, reload, external, remove, delay, slow } = scenario;
    const path = "Note " + i + ".md";
    const title = "Heading " + i + "\n";
    const line = "Existing " + i;
    const externalLine = "External " + i;
    const initial = title + line + "\n";
    let disk = initial;
    let displayed = initial;
    let receivedOutside = false;
    const append = (text, traits = {}) => journal.append({
      path, bytes: Buffer.from(text), origin: "external", event: "modify", observedMs: ++now, ...traits,
    });

    if (known) append(initial, { origin: "editor-save" });
    if (external) {
      disk += externalLine + "\n";
      // The watcher sees an intermediate version after this fixture's delay.
      // For direct fs pairs, 0–20 ms models the residual measured window.
      receivedOutside = delay >= (route === "fs" ? 30 : 5);
      if (receivedOutside) append(disk, { skipIfSame: true });
      if (reload) displayed = disk;
    }
    now += delay;
    const before = disk;
    const changed = remove ? title : disk + "Addition " + i + "\n";
    const editor = route === "editor" || route === "plugin-editor";
    const baselineId = path + ":before";
    const hasHistory = known || receivedOutside;
    let preimage = {};
    if (route !== "fs" && slow === "fast") {
      // The former flag also lets this replay drive the initial-copy path in
      // the older store. The current capture adapter uses retainFirstPreimage.
      append(before, { gapOnly: true, retainFirstPreimage: true, writePreimage: true, captureId: baselineId });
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
    });

    const findings = journal.checkDisappearances().filter(finding => finding.path === path);
    journal.markNotified(findings.map(finding => finding.seq));
    const named = findings.some(finding => finding.sha256 === sha(before) &&
      finding.details?.missing.includes(external ? externalLine : line));
    const uncertain = findings.some(finding => finding.reasonCode === "preimage-unknown");
    const failed = (label, condition) => {
      if (!condition && !failures.has(label)) failures.set(label, { i, ...scenario });
    };
    const writtenByMike = route === "editor" && displayed === before;
    const unreadable = route !== "fs" && slow !== "fast" && (!hasHistory || (external && !receivedOutside));
    if (route !== "fs" && slow === "fast") {
      failed(hasHistory ? "readable preimage" : "R2: readable first preimage", reader.restore(sha(before))?.equals(Buffer.from(before)));
    }
    if (route === "fs" && receivedOutside) {
      failed("observed direct preimage is recoverable", reader.restore(sha(before))?.equals(Buffer.from(before)));
    }
    if (!hasHistory) {
      failed(slow === "fast" ? "D1: first write stays silent" : "m1b: no first-write uncertainty", findings.length === 0);
    } else if (remove && external && !writtenByMike) {
      if (unreadable) failed("unverified overwrite must be visible", uncertain);
      else if (route === "fs" ? receivedOutside : slow === "fast" || slow === "proof") {
        const label = route === "editor" ? "R1: stale editor" : route === "plugin-editor" ? "E: plugin editor"
          : route === "fs" ? "observed direct writes" : receivedOutside ? "D2: observed external version"
            : route === "console" ? "console race" : "external loss";
        failed(label, named);
      }
    } else if (writtenByMike && remove && (route === "fs" || slow !== "unknown")) {
      // An unobserved reload can still outrun the journal's proof. The first
      // accurate preimage is compared to the displayed version on fast reads.
      if (!unreadable) failed("intentional removal stays silent", findings.length === 0);
    } else if (!remove && slow !== "unknown" && !unreadable) {
      failed("no loss without removal", findings.length === 0);
    }
  }
  assert.deepEqual([...failures], [], "Replay seed 0x330d2026 (" + budget + " scenarios)");
});
