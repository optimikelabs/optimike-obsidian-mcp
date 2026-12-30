import assert from "node:assert/strict";
import test from "node:test";
import fs, { mkdtempSync, rmSync, writeFileSync, readdirSync, symlinkSync, mkdirSync, readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { ExclusiveNoteCreateFiles, NoteCreateExists } from "./exclusiveNoteCreate.js";
import { noteCreateDatePolicy } from "./noteCreatePolicy.js";
import { observeCreateContent, noteCreateHash, validateNoteCreate, createPolicyDigest, type NoteCreatePolicy } from "../../../src/services/noteCreateContract.js";

const empty: NoteCreatePolicy = { version: 1, utcOffsetMinutes: 0, fields: [] };
const started = Date.parse("2026-09-20T10:00:00Z");
const dates: NoteCreatePolicy = { version: 1, utcOffsetMinutes: 0, fields: [
  { pluginId: "update-time", role: "created", propertyName: "created", delayMs: 2250 },
  { pluginId: "update-time", role: "modified", propertyName: "updated", delayMs: 2250 },
] };

test("exclusive create preserves existing bytes and never creates suffixes or missing parents", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "note-create-"));
  try {
    const files = new ExclusiveNoteCreateFiles(root);
    assert.deepEqual(files.inspect("A.md"), { exists: false });
    assert.equal(files.create("A.md", "école\n").sha256, noteCreateHash("école\n"));
    assert.throws(() => files.create("A.md", "overwrite"), NoteCreateExists);
    assert.equal(readFileSync(path.join(root, "A.md"), "utf8"), "école\n");
    assert.deepEqual(readdirSync(root), ["A.md"]);
    assert.throws(() => files.create("absent/B.md", ""));
    assert.throws(() => files.inspect("../outside.md"));
    assert.throws(() => files.create(".obsidian/secret.md", ""));
    assert.equal(files.inspect("A.md").exists, true);
    assert.equal(files.create("Empty.md", "").sha256, noteCreateHash(""));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a note whose folder is gone is observed as absent, while creations still need the folder", t => {
  const root = mkdtempSync(path.join(os.tmpdir(), "note-create-orphan-"));
  try {
    const files = new ExclusiveNoteCreateFiles(root);
    mkdirSync(path.join(root, "Old", "Sub"), { recursive: true });
    files.create("Old/Sub/A.md", "kept\n");
    assert.equal(files.observe("Old/Sub/A.md").exists, true);
    rmSync(path.join(root, "Old", "Sub"), { recursive: true });
    assert.deepEqual(files.observe("Old/Sub/A.md"), { exists: false }, "the last folder is gone");
    rmSync(path.join(root, "Old"), { recursive: true });
    assert.deepEqual(files.observe("Old/Sub/A.md"), { exists: false }, "every folder is gone");
    for (const refused of [() => files.create("Old/Sub/A.md", ""), () => files.hasFoldedSibling("Old/Sub/A.md"),
      () => files.inspect("Old/Sub/A.md")]) {
      assert.throws(refused, (error: NodeJS.ErrnoException) => error.code === "ENOENT");
    }
    assert.deepEqual(readdirSync(root), [], "nothing is created on the way");
    // An unsafe parent says nothing about the note: it is never reported as an absence.
    writeFileSync(path.join(root, "File"), "");
    assert.throws(() => files.observe("File/A.md"), /create_parent_unsupported/);
    assert.throws(() => files.observe("File/Sub/A.md"), /create_parent_unsupported/);
    mkdirSync(path.join(root, "real"));
    try { symlinkSync(path.join(root, "real"), path.join(root, "alias"), process.platform === "win32" ? "junction" : "dir"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "EPERM") { t.diagnostic("symlink creation not permitted"); return; } throw error; }
    assert.throws(() => files.observe("alias/A.md"), /create_parent_unsupported/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a folder that goes away while a creation is checked is an error, not a free name", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "note-create-race-")), real = fs.lstatSync;
  const mutable = fs as { lstatSync: unknown };
  try {
    const files = new ExclusiveNoteCreateFiles(root);
    mkdirSync(path.join(root, "Old"));
    assert.deepEqual(files.inspect("Old/A.md"), { exists: false });
    mutable.lstatSync = (target: fs.PathLike) => {
      if (String(target).endsWith("A.md")) rmSync(path.join(root, "Old"), { recursive: true, force: true });
      return real(target);
    };
    syncBuiltinESMExports();
    assert.throws(() => files.inspect("Old/A.md"), (error: NodeJS.ErrnoException) => error.code === "ENOENT");
  } finally {
    mutable.lstatSync = real; syncBuiltinESMExports();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a vault root that disappeared or became a file is an error, not an absence", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "note-create-root-"));
  const files = new ExclusiveNoteCreateFiles(root);
  const refuse = () => {
    for (const note of ["A.md", "Old/A.md"]) {
      assert.throws(() => files.observe(note));
      assert.throws(() => files.inspect(note));
    }
  };
  try {
    rmSync(root, { recursive: true, force: true });
    refuse();
    writeFileSync(root, "");
    refuse();
  } finally { rmSync(root, { force: true }); }
});

test("physical creation rejects symlink parents and symlink leaves", t => {
  const root = mkdtempSync(path.join(os.tmpdir(), "note-create-links-"));
  try {
    mkdirSync(path.join(root, "real"));
    try { symlinkSync(path.join(root, "real"), path.join(root, "alias"), process.platform === "win32" ? "junction" : "dir"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "EPERM") { t.skip("symlink creation not permitted"); return; } throw error; }
    const files = new ExclusiveNoteCreateFiles(root);
    assert.throws(() => files.create("alias/A.md", ""));
    assert.deepEqual(readdirSync(path.join(root, "real")), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("create settlement reuses strict timestamp evidence for created and modified fields", () => {
  const expected = "---\ntitle: Example\n---\nBody\n";
  const observed = "---\ntitle: Example\ncreated: 2026-09-20T10:00:01\nupdated: 2026-09-20T10:00:02\n---\nBody\n";
  assert.equal(observeCreateContent(expected, observed, dates, started, started + 2500)?.kind, "date-settled");
  assert.equal(observeCreateContent(expected, expected, dates, started, started + 100), undefined);
  assert.equal(observeCreateContent(expected, observed.replace("Body", "Other"), dates, started, started + 2500), undefined);
  assert.equal(observeCreateContent(expected, observed.replace("10:00:01", "11:00:01"), dates, started, started + 2500), undefined);
  assert.equal(observeCreateContent(expected, observed, empty, started, started + 2500), undefined);
  assert.equal(observeCreateContent("x", "x", empty, started, started)?.kind, "exact");
  const preset = expected.replace("title: Example", "title: Example\ncreated: 2020-01-01T00:00:00");
  assert.equal(observeCreateContent(preset, observed, dates, started, started + 2500), undefined);
  assert.throws(() => validateNoteCreate("A.md", "Body only", dates));
  assert.throws(() => validateNoteCreate("A.md", "\uD800", empty));
  assert.throws(() => createPolicyDigest({ ...dates, fields: [dates.fields[0], dates.fields[0]] }));
});

test("date policy reads the existing Bridge contract and rejects unsupported/viewed configurations", () => {
  assert.deepEqual(noteCreateDatePolicy({}, 0), empty);
  const app = { plugins: { plugins: { "update-time": { settings: { saveDelayInSeconds: 2 } } } } };
  assert.equal(noteCreateDatePolicy(app, 0).fields.length, 2);
  const fdm = { plugins: { plugins: { "frontmatter-date-manager": { settings: {
    enableAutoUpdate: true, enableCreateTime: true, enableModifiedTime: true, enableLastViewed: true,
    headerCreated: "created", headerUpdated: "updated", dateFormat: "yyyy-MM-dd'T'HH:mm",
  } } } } };
  assert.throws(() => noteCreateDatePolicy(fdm, 0), /viewed/);
});
