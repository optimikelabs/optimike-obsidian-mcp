import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { closeHeadlessLinkQueries, HeadlessLinkIndexer, readHeadlessNoteLinks } from "../dist/services/obsidianRestAPI/headlessNoteLinks.js";

const noteCount = 8_837;
const name = n => "Note" + String(n).padStart(5, "0");

/** Writes the synthetic vault cache. Run in a child process: see below. */
function createCorpus(databasePath) {
  const db = new DatabaseSync(databasePath);
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE shared_cache_metadata(key TEXT PRIMARY KEY, value TEXT NOT NULL);"
    + "INSERT INTO shared_cache_metadata VALUES ('last_refresh_source', 'filesystem'), ('refresh_state','complete');"
    + "CREATE TABLE file_cache(path TEXT PRIMARY KEY, ctime INTEGER NOT NULL, mtime INTEGER NOT NULL, size INTEGER NOT NULL, hash TEXT NOT NULL, content TEXT NOT NULL, updated_at INTEGER NOT NULL);");
  const insert = db.prepare("INSERT OR REPLACE INTO file_cache VALUES (?, 1, 1, ?, ?, ?, 1)");
  const set = (file, content) => insert.run("/" + file + ".md", Buffer.byteLength(content), createHash("sha256").update(content).digest("hex"), content);
  const ordinary = [
    "Synthetic prose and paragraph structure for a local knowledge base. This example carries no private data.",
    "A fixture includes ordinary paragraphs, explanatory prose, examples and a predictable length for the database query timing.",
    "The examples mention tools, commands and related references. Each generated source has its own entry in the local index.",
  ].join("\n\n") + "\n\n";
  const richProse = [
    "A comparison has 2 < 5, a <span>label</span>, an &amp; entity, and inline math $2 + 5$. Literal Windows C:\\fixtures\\scratch.",
    "A tab\tseparates these words. Also https://example.invalid/path?query=a&other=b without a Markdown label.",
  ].join("\n\n");
  const tick = String.fromCharCode(96);
  const syntax = [
    "[Markdown with **emphasis**](Target.md) [[Target|wiki alias]] ![[diagram.png]]",
    "An inline " + tick + "[[IgnoredInline]]" + tick + " and an [external](https://example.invalid/?p=a&b=c).",
    tick.repeat(3) + "md\n[[IgnoredFence]] ![[hidden.png]]\n" + tick.repeat(3),
  ].join("\n\n");

  db.exec("BEGIN");
  set("Target", "# Target\n[[Note08836]]");
  for (let n = 1; n < noteCount; n++) {
    // Most notes use the full Markdown parser. A few have simpler prose.
    // 33 larger notes raise the long-note share to about 20 MiB.
    const repetitions = n === 33 ? 4950 : n < 33 ? 850 + (n * 419) % 2200 : 23 + n % 5;
    const body = [
      "---\nrelated: '[[Target]]'\n---\n",
      n % 8 ? richProse : "Simple prose for this source.",
      ordinary.repeat(repetitions),
      syntax,
      "[[Target]] [[Target]] [[Target]] [[Target]] [[" + name(n % 8836 + 1) + "]]",
    ].join("\n\n");
    set(name(n), body);
  }
  db.exec("COMMIT");
  db.close();
}

if (process.argv[2] === "--generate") {
  createCorpus(process.argv[3]);
  process.exit(0);
}

const scratch = await mkdtemp(path.join(os.tmpdir(), "headless-link-index-bench-"));
const databasePath = path.join(scratch, "fixture.sqlite");
// Another process builds the corpus. Built here, its 100 MiB of strings would
// still be live or freed during the measurement, so the baseline would be wrong.
const generated = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--generate", databasePath], { stdio: "inherit" });
assert.equal(generated.status, 0, "the corpus child process failed");
const db = new DatabaseSync(databasePath);
const index = new HeadlessLinkIndexer({ databasePath });
const insert = db.prepare("INSERT OR REPLACE INTO file_cache VALUES (?, 1, 1, ?, ?, ?, 1)");
const set = (file, content) => insert.run("/" + file + ".md", Buffer.byteLength(content), createHash("sha256").update(content).digest("hex"), content);

try {
  const ordinarySample = db.prepare("SELECT content FROM file_cache WHERE path=?").get("/" + name(7777) + ".md").content;
  const corpusMiB = db.prepare("SELECT sum(size) AS bytes FROM file_cache").get().bytes / 1024 / 1024;
  assert.ok(corpusMiB >= 90 && corpusMiB <= 115, "realistic corpus size: " + corpusMiB + " MiB");
  const query = file => readHeadlessNoteLinks({ databasePath, path: file + ".md", limit: 20 });
  const baseRss = process.memoryUsage.rss();
  let peakRss = baseRss;
  let beats = 0;
  const workers = new Set();
  const postMessage = Worker.prototype.postMessage;
  Worker.prototype.postMessage = function(...args) {
    workers.add(this);
    return postMessage.apply(this, args);
  };
  const timer = setInterval(() => { beats++; peakRss = Math.max(peakRss, process.memoryUsage.rss()); }, 10);
  try {
    const buildBegin = performance.now();
    const built = await index.refresh(false);
    const buildMs = performance.now() - buildBegin;
    assert.equal(built.indexedNotes, noteCount);
    assert.ok(beats > 20, "the MCP event loop must remain available during the worker build");
    console.log("initial index built in " + Math.round(buildMs) + " ms");
    const refs = db.prepare("SELECT count(*) AS count FROM headless_link_refs").get().count;
    assert.ok(refs > 65_536, "the corpus must pass the former global reference limit");

    const fanoutStart = performance.now();
    const all = await query("Target");
    const coldFanoutMs = performance.now() - fanoutStart;
    console.log("first fan-out query in " + Math.round(coldFanoutMs) + " ms");
    assert.equal(all.coverage.backlinks.total, noteCount - 1, "every generated source backlink is retained");
    assert.equal(all.backlinks[0].count, 7);
    assert.deepEqual(all.indexCoverage, {
      sourceComplete: true, backlinksComplete: true, incompleteSources: [], incompleteSourcesTotal: 0,
    });
    assert.equal(all.indexFreshness.status, "current");
    const warmFanoutStart = performance.now();
    await query("Target");
    const warmFanoutMs = performance.now() - warmFanoutStart;

    const typical = [];
    for (let n = 7001; n <= 7040; n++) {
      const start = performance.now();
      const result = await query(name(n));
      typical.push(performance.now() - start);
      assert.equal(result.coverage.backlinks.total, 1);
    }
    typical.sort((a, b) => a - b);
    const p50 = typical[Math.floor(typical.length / 2)];
    const p95 = typical[Math.floor(typical.length * 0.95)];

    const update = [];
    for (let n = 0; n < 7; n++) {
      set(name(7777), ordinarySample + "\n\nChanged fixture " + n + ".");
      const start = performance.now();
      const updated = await index.refresh(false, "/" + name(7777) + ".md");
      update.push(performance.now() - start);
      assert.equal(updated.indexedNotes, 1);
    }
    update.sort((a, b) => a - b);
    const updateP50 = update[Math.floor(update.length / 2)];
    assert.equal((await query("Target")).coverage.backlinks.total, noteCount - 1);
    peakRss = Math.max(peakRss, process.memoryUsage.rss());
    await delay(60_000);
    const addedRssMiB = (peakRss - baseRss) / 2 ** 20;
    const idleRssMiB = (process.memoryUsage.rss() - baseRss) / 2 ** 20;
    console.log(JSON.stringify({ notes: noteCount, corpusMiB, refs, coveragePercent: 100, buildMs,
      queryMedianMs: p50, queryP95Ms: p95, coldFanoutMs, warmFanoutMs, updateMedianMs: updateP50, addedRssMiB, idleRssMiB, beats }));
    // Wide on purpose: a busy machine doubles these timings. They catch an order-of-magnitude regression.
    assert.ok(p95 < 250 && warmFanoutMs < 2000 && updateP50 < 400, "query or incremental update exceeded its regression guard");
    assert.ok(addedRssMiB <= 96, "index and query workers exceeded the 96 MiB peak RSS allowance");
    assert.ok(idleRssMiB <= 32, "index and query workers exceeded the 32 MiB idle RSS allowance");
    assert.ok([...workers].every(worker => worker.threadId === -1), "idle workers must exit before the 60-second RSS sample");
  } finally {
    clearInterval(timer);
    Worker.prototype.postMessage = postMessage;
  }
} finally {
  await closeHeadlessLinkQueries(databasePath);
  await index.close();
  db.close();
  await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
}
