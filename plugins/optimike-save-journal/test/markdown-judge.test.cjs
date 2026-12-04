// The journal parses Markdown with markdown-it. These tests judge the same
// notes with micromark and its GFM extension, an independent CommonMark
// implementation, so the oracle does not repeat the code under test.
// Run `npm ci` at the repository root first: micromark and the mdast
// utilities are repository dependencies.
// Fails any call after which the journal lost an entry, a blob or an alert.
require("./monotonic-oracle.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { test } = require("node:test");
const { openJournal } = require("../store.cjs");
const { judge, rendering, lostUnits, random, model, markdown, REMOVALS, REMOVAL_KINDS } = require("./markdown-cases.cjs");

const CASES = Number(process.env.JOURNAL_JUDGE_CASES ?? 150);
const SEED = Number(process.env.JOURNAL_JUDGE_SEED ?? 0x337);

function journalCases(t) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "save-journal-judge-"));
  const vault = path.join(dir, "vault");
  fs.mkdirSync(vault);
  const journal = openJournal({ root: path.join(dir, "local"), vault, syncRoots: [] });
  t.after(() => {
    journal.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  let next = 0;
  let clock = Date.UTC(2026, 11, 3);
  return (before, after) => {
    const name = "Case " + ++next + ".md";
    const put = (text, origin) => journal.append({ path: name, event: "modify", origin, observedMs: ++clock, bytes: Buffer.from(text) });
    const saved = put(before, "editor-save");
    put(after, "local");
    const findings = journal.checkDisappearances();
    journal.markNotified(findings);
    assert.ok(findings.every(f => f.seq === saved.seq), "only the saved version can lose content");
    return findings;
  };
}

const link = "[Client](cible.md)";
const fence = (indent, body, info = "python") => indent + "~~~" + info + "\n" + body + "\n" + indent + "~~~\n";
const tabs = fence("", "if True:\n\tprint(1)\n\tprint(2)");
const defects = [
  ["1 code span across a horizontal rule", "avant `\n***\n" + link + "\nfin`\n", "avant `\n***\n``" + link + "``\nfin`\n", true],
  ["2 code span in a list item", link + "\n", "- lire `exemple\n  " + link + "\n  fin`\n", true],
  ["2 wikilink in a code span in a list item", "[[Client]]\n", "- lire `exemple\n  [[Client]]\n  fin`\n", true],
  ["3 mixed tabs and spaces", tabs, fence("  ", "  if True:\n\tprint(1)\n  \tprint(2)"), true],
  ["3 shifted fence before tabs", tabs, fence("  ", "  if True:\n  \tprint(1)\n  \tprint(2)"), false],
  ["4 overindented closing fence", "~~~\n    ~~~\n~~~\n", "~~~\n~~~\n", true],
  ["6 nonbreaking space after the heading marker", "## Plan\n", "##\u00a0Plan\n", true],
  ["6 nonbreaking space between heading words", "## Plan final\n", "## Plan\u00a0final\n", false],
  ["8 fence language", fence("", "pass"), fence("", "pass", ""), true],
];

test("the independent judge and the journal agree on the round-2 Markdown defects", async t => {
  const modules = await judge();
  const check = journalCases(t);
  for (const [label, before, after, loss] of defects) {
    const lost = lostUnits(modules, before, after);
    assert.equal(lost.length > 0, loss, label + ": judge " + JSON.stringify(lost));
    if (!loss) assert.equal(rendering(modules, before), rendering(modules, after), label);
    assert.equal(check(before, after).length > 0, loss, label + ": journal");
  }
});

test("generated typographic rewrites that the independent judge renders alike stay silent", async t => {
  const modules = await judge();
  const check = journalCases(t);
  const r = random(SEED);
  let judged = 0;
  const skipped = [];
  for (let i = 0; i < CASES; i++) {
    const blocks = model(r);
    const before = markdown(blocks, r);
    const after = markdown(blocks, r);
    if (rendering(modules, before) !== rendering(modules, after)) {
      skipped.push(i);
      continue;
    }
    judged++;
    const findings = check(before, after);
    assert.deepEqual(findings.map(f => f.details?.missing ?? f.reason), [], "case " + i + "\n" + before + "----\n" + after);
  }
  t.diagnostic(JSON.stringify({ seed: SEED, cases: CASES, judgedAlike: judged, renderedDifferently: skipped.length }));
  assert.ok(judged >= CASES * 0.9, "the generator keeps nearly every rewrite typographic");
});

test("generated removals of protected units that the independent judge confirms always alert", async t => {
  const modules = await judge();
  const check = journalCases(t);
  const r = random(SEED + 1);
  const counts = {};
  let unconfirmed = 0;
  for (let i = 0; i < CASES; i++) {
    const blocks = model(r);
    const before = markdown(blocks, r);
    const copy = structuredClone(blocks);
    const [kind, how] = r.pick(REMOVAL_KINDS);
    if (!REMOVALS[kind](copy, r, how)) {
      i--;
      continue;
    }
    const after = markdown(copy, r);
    const lost = lostUnits(modules, before, after);
    if (!lost.length) {
      unconfirmed++;
      continue;
    }
    const label = kind + (how ? "-" + how : "");
    counts[label] = (counts[label] ?? 0) + 1;
    const findings = check(before, after);
    assert.ok(findings.length, "case " + i + " " + label + " lost " + JSON.stringify(lost) + "\n" + before + "----\n" + after);
  }
  t.diagnostic(JSON.stringify({ seed: SEED + 1, cases: CASES, confirmedByJudge: counts, unconfirmed }));
  assert.ok(unconfirmed <= Math.max(1, CASES * 0.02), "nearly every generated removal deletes a unit the judge can see");
});
