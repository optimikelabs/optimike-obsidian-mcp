"use strict";
// R3 increment (06/12), A3b: a saturated journal whose generation cannot be opened for writing still gives back
// every version it kept, through the existing reader, without raising maxBytes and without repairing anything.
// The reader restores kept copies only: a version the journal never captured is not reconstructed here.
require("./monotonic-oracle.cjs");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { openJournal } = require("../store.cjs");
const { openReader } = require("../reader.cjs");

const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const MAX_BYTES = 524_288;

test("A3b: the reader restores every kept version of a saturated journal while openJournal refuses", t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "a3b-reader-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const vault = path.join(base, "vault"), root = path.join(base, "journal");
  fs.mkdirSync(vault); fs.mkdirSync(root);
  const settings = JSON.stringify({ retentionDays: 30, maxBytes: MAX_BYTES });
  fs.writeFileSync(path.join(root, "settings.json"), settings);
  const journal = openJournal({ root, vault, syncRoots: [] });
  const directory = journal.directory;
  const kept = [];
  let refusal = null;
  try {
    // Distinct incompressible-enough versions of a few notes, until the journal's real page ceiling refuses one.
    for (let i = 0; i < 200 && !refusal; i++) {
      const bytes = Buffer.from(`# Note ${i % 7}\n\n` + createHash("sha512").update("v" + i).digest("hex").repeat(40) + "\n");
      try {
        journal.append({ path: `Notes/N${i % 7}.md`, event: "modify", origin: "editor-save", bytes, observedMs: Date.now() + i });
        kept.push({ path: `Notes/N${i % 7}.md`, sha256: sha(bytes), bytes });
      } catch (error) { refusal = error; }
    }
    assert.equal(refusal?.code, "JOURNAL_CAPACITY", "the real SQLite page ceiling refused a capture");
    assert.equal(journal.capacityStatus().saturated, true);
  } finally { journal.close(); }
  assert.ok(kept.length >= 30, "enough versions were kept before saturation: " + kept.length);
  // openJournal now refuses, in the two ways this increment leaves: another generation (cold first activation),
  // and a budget taken by another generation's journal kept beside this one (A3b, GENERATION_NOT_WRITABLE).
  assert.throws(() => openJournal({ root, vault, syncRoots: [], generation: 2 }), { code: "GENERATION_TRANSITION_UNQUALIFIED" });
  fs.writeFileSync(path.join(directory, "journal-generation-2.sqlite"), Buffer.alloc(64 * 1024));
  assert.throws(() => openJournal({ root, vault, syncRoots: [] }), { code: "GENERATION_NOT_WRITABLE" });
  assert.equal(fs.readFileSync(path.join(root, "settings.json"), "utf8"), settings, "maxBytes was not raised");
  // The existing reader, read-only, gives back each kept version exactly.
  const reader = openReader(directory);
  let restored = 0;
  try {
    const entries = [...reader.entries()];
    assert.equal(entries.length, kept.length, "one entry per kept version");
    for (const version of kept) {
      const bytes = reader.restore(version.sha256);
      assert.equal(sha(bytes), version.sha256);
      assert.ok(Buffer.from(bytes).equals(version.bytes));
      restored++;
    }
  } finally { reader.close(); }
  t.diagnostic(`restored ${restored}/${kept.length} kept versions, maxBytes ${MAX_BYTES} unchanged`);
  assert.equal(restored, kept.length);
});
