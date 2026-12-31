// An edit keeps every header byte it was not asked to change. Hard headers × every governed write, with no date
// plugin, with one that rewrites the header after the write, and with one that leaves the note alone.
import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse } from "yaml";
import { nativeFormatFixture } from "./fixtures/native-frontmatter-format.mjs";
import { inspectFrontmatterFormat } from "../plugins/obsidian-atomic-write-bridge/src/frontmatterFormat.ts";

const root = mkdtempSync(path.join(os.tmpdir(), "frontmatter-bytes-"));
Object.assign(process.env, { NODE_ENV: "test", MCP_WRITE_MODE: "full", OBSIDIAN_RUNTIME_MODE: "live", OBSIDIAN_API_KEY: "test",
  MCP_PROTECTED_FRONTMATTER_KEYS: "création,modification", MCP_OBSIDIAN_NOTE_REPLACE_JOURNAL_PATH: path.join(root, "journal.sqlite") });
const { createGovernedNoteReplaceRuntime } = await import("../dist/mcp-server/tools/governedNoteReplaceTools/runtime.js");
const { GovernedTextPatchRuntime } = await import("../dist/services/textPatchProjectionRuntime.js");
const { GovernedFrontmatterRuntime } = await import("../dist/services/frontmatterProjectionRuntime.js");
const { BaseRowsPatchRuntime } = await import("../dist/services/baseRowsPatchRuntime.js");
const { BaseRowSelectionReader } = await import("../dist/services/baseRowSelection.js");
const { BaseErrorCode, McpError } = await import("../dist/types-global/errors.js");
const { governedResponse } = await import("../dist/services/governedResponse.js");

const hash = (value) => createHash("sha256").update(value).digest("hex");
const binding = hash("vault");
const native = nativeFormatFixture(binding);
let NOTE = "Note.md";
let content = "";
let plugin = "none"; // none | rewrites | silent
let pluginLines = "LF"; // Obsidian writes the lines between the two "---" with LF; "kept" leaves CRLF
let drift = (value) => value;
let writes = 0;
let preparations = 0;
let formatOverride;
const canonical = async (note) => {
  const [, open, yaml, rest] = /^(---\r?\n)([\s\S]*?)(^---[\s\S]*)$/mu.exec(note);
  const text = (await native.inspectFrontmatterFormat(yaml)).canonicalYaml;
  return open + (yaml.includes("\r\n") && pluginLines === "kept" ? text.replace(/\n/gu, "\r\n") : text) + rest;
};
// The minute may change between the write and the comparison.
const undated = (note) => note.replace(/^modification: \d{4}-\d\d-\d\dT\d\d:\d\d(?=\r?$)/mu, "modification:");
const now = () => new Date().toISOString().slice(0, 16);
const rest = {
  async getAtomicWriteStatus() {
    const active = plugin !== "none";
    return { ok: true, contractVersion: 1, plugin: { id: "atomic", version: "0.11.2" }, limits: { markdownOnly: true },
      backend: { kind: "obsidian-vault-process", bindingFingerprint: binding, atomicCas: true, writeEnabled: true },
      frontmatterFormat: { contractVersion: 1, supported: true },
      datePreparation: { contractVersion: 1, supported: true, fileStatProvenance: { contractVersion: 1 } },
      protection: { contractVersion: 1, frontmatterDateProperties: { unsupportedIntegrations: [],
        integrations: active ? [{ pluginId: "frontmatter-date-manager", createdPropertyName: "création", modifiedPropertyName: "modification" }] : [] } },
      settlement: { contractVersion: 1, modifiedTimeFrontmatter: { utcOffsetMinutes: 0,
        integrations: active ? [{ pluginId: "frontmatter-date-manager", propertyName: "modification", settlementObservationDelayMs: 0 }] : [] } } };
  },
  async readAtomicWriteNote() {
    return { ok: true, contractVersion: 1, path: NOTE, content, sha256: hash(content), size: Buffer.byteLength(content),
      bindingFingerprint: binding, dateManagement: { managed: true } };
  },
  async inspectAtomicFrontmatterFormat({ yaml }) {
    // The Bridge's own check decides what has a form in Obsidian: a header of comments alone has none.
    try { inspectFrontmatterFormat(yaml, (input) => parse(input, { logLevel: "error" }), () => "", { getAssignedWidget: () => null }); }
    catch { throw new McpError(BaseErrorCode.VALIDATION_ERROR, "Invalid frontmatter.", { reasonCode: "invalid_frontmatter" }); }
    return formatOverride?.(yaml) ?? native.inspectFrontmatterFormat(yaml);
  },
  async prepareAtomicWriteDate() { preparations++; throw new Error("not expected"); },
  async replaceAtomicWriteNote(request) {
    assert.equal(request.expectedSha256, hash(content));
    const beforeSha256 = hash(content);
    writes++;
    content = request.nextContent;
    const answer = { ok: true, contractVersion: 1, path: NOTE, beforeSha256, afterSha256: hash(content), size: Buffer.byteLength(content), bindingFingerprint: binding };
    if (plugin === "rewrites") content = drift((await canonical(content)).replace(/^modification: .*?(?=\r?$)/mu, `modification: ${now()}`));
    return answer;
  },
};
const baseYaml = "views:\n  - name: Open\n    type: table\n";
const selection = new BaseRowSelectionReader({
  async read(baseId) { return { ok: true, contractVersion: 1, path: baseId, yaml: baseYaml, sha256: hash(baseYaml), size: baseYaml.length, bindingFingerprint: binding }; },
  async query() { return { baseSnapshot: { contractVersion: 1, path: "Work.base", sha256: hash(baseYaml), bindingFingerprint: binding }, total: 1, page: 1,
    source: "fallback", evaluate: false, warnings: [], rows: [{ file: { path: NOTE, name: "Note" }, props: {} }] }; },
});
const notes = createGovernedNoteReplaceRuntime(rest);
const text = new GovernedTextPatchRuntime(notes);
const properties = new GovernedFrontmatterRuntime(notes);
const rows = new BaseRowsPatchRuntime(notes, selection);
const replacement = { plan: (input) => notes.planPublicDirect(input), apply: (...args) => notes.applyPublicDirectPlan(...args) };

let sequence = 0;
const run = async (runtime, input) => {
  // This fake answers without real I/O: let the runtime's lease timer run, as a network call would.
  await new Promise((resolve) => setImmediate(resolve));
  const idempotencyKey = `bytes-${++sequence}`;
  const plan = await runtime.plan({ path: NOTE, ...input, idempotencyKey });
  return { plan, result: await runtime.apply(plan.planRef, idempotencyKey, "verified") };
};
const set = (key, value) => ({ op: "set", key, value });
const body = [{ op: "replace_literal", search: "avant", replacement: "après" }];
// Each write, and the exact note it must leave: only its own words change.
const WRITES = {
  "body": [text, () => ({ operations: body }), (n) => n.replace("avant", "après")],
  "property changed": [properties, () => ({ operations: [set("statut", "clos")] }), (n) => n.replace("statut: ouvert", "statut: clos")],
  "property added": [properties, () => ({ operations: [set("nouveau", 1)] }), (n, eol) => n.replace(`fin: x${eol}`, `fin: x${eol}nouveau: 1${eol}`)],
  "property deleted": [properties, () => ({ operations: [{ op: "delete", key: "statut" }] }), (n) => n.replace(/^statut: ouvert[^\n]*\n/mu, "")],
  "body and property": [text, () => ({ operations: body, frontmatterOperations: [set("statut", "clos")] }), (n) => n.replace("statut: ouvert", "statut: clos").replace("avant", "après")],
  "whole note": [replacement, () => ({ nextContent: content.replace("avant", "après").replace("statut: ouvert", "statut: clos") }), (n) => n.replace("avant", "après").replace("statut: ouvert", "statut: clos")],
  "Base row": [rows, () => ({ baseId: "Work.base", view: "Open", operations: [set("statut", "clos")] }), (n) => n.replace("statut: ouvert", 'statut: "clos"')],
};
const HEADERS = {
  "comment line": "# à relire\n",
  "end-of-line comment": "note: 'a'   # pourquoi\n",
  "comment between two lists": "tags:\n  - a\n# entre deux\nliens:\n  - b\n",
  "comments inside a list": "tags:\n  - a # un\n  # deux\n  - b\n",
  "inline and block lists": "tags: [a,  \"b\"]\nliens:\n- c\n-   d\n",
  "strings on several lines": "résumé: |\n  # pas un commentaire\n  suite\n\nplié: >-\n  un\n  deux\ncité: \"trois\n  quatre\"\nsimple: cinq\n  six\n",
  "dates": "jour: 2026-01-02\nheure: 2026-01-02T10:00:00\ncité: \"2026-01-02\"\n",
  "leading zeros": "code: 007\ntexte: \"007\"\nhexa: 0x1F\ngrand: 1.50\n",
  "yes and no": "a: yes\nb: No\nc: \"yes\"\nd: ~\ne:\n",
  "links": "parent: \"[[Projet — été]]\"\nliés: [\"[[A]]\", '[[B|b]]']\n",
  "accented, quoted and spaced keys": "été: 1\n\"clé citée\": 'v'\nma clé : 2\n",
  "anchors": "base: &b\n  x: 1\ncopie: *b\n",
  "blank lines": "\nun: 1\n\n\ndeux: 2\n\n",
};
const DATES = "création: 2026-01-02T10:00\nmodification: 2026-01-03T11:00\n";
const note = (lines, tail = "") => `---\nstatut: ouvert # suivi\n${DATES}${lines}fin: x\n${tail}---\navant\n`;
const TABLE = Object.fromEntries(Object.entries(HEADERS).map(([name, lines]) => [name, note(lines)]));
TABLE["comment last"] = note("", "# fin de bloc\n\n");
TABLE["Windows line endings"] = note("tags: [a, 'b'] # un\n# seul\n").replace(/\n/gu, "\r\n");
TABLE["already in Obsidian's format"] = `---\nstatut: ouvert\n${DATES}fin: x\n---\navant\n`;
TABLE["already in Obsidian's format, Windows line endings"] = TABLE["already in Obsidian's format"].replace(/\n/gu, "\r\n");
// What Obsidian leaves in a CRLF note: LF between the two "---", CRLF everywhere else.
TABLE["LF header in a CRLF note"] = `---\r\nstatut: ouvert\n${DATES}liens: [a] # un\nfin: x\n---\r\navant\r\n`;

try {
  for (const mode of ["none", "rewrites", "rewrites, CRLF kept", "silent"]) for (const [header, source] of Object.entries(TABLE)) for (const [write, [runtime, input, expect]] of Object.entries(WRITES)) {
    const label = `${mode} | ${header} | ${write}`;
    plugin = mode.split(",")[0];
    pluginLines = mode.includes("kept") ? "kept" : "LF";
    if (pluginLines === "kept" && !source.includes("\r\n")) continue;
    content = source;
    let plan, result;
    try { ({ plan, result } = await run(runtime, input())); } catch (error) { error.message = `${label}: ${error.message} ${JSON.stringify(error.details)}`; throw error; }
    const kept = expect(source, /fin: x(\r?\n)/u.exec(source)[1]);
    assert.notEqual(kept, source, label);
    assert.equal(result.outcome, "committed", `${label} ${JSON.stringify(result.postflight)}`);
    assert.equal(result.postflight.status, "verified", label);
    const rewritten = await canonical(kept);
    const announced = plan.frontmatterChanges?.find((change) => change.cause === "date_plugin_rewrite");
    if (mode === "none" || mode === "silent") assert.equal(content, kept, label);
    else assert.equal(undated(content), undated(rewritten), label);
    // The loss is announced before the write exactly when a date plugin is active and the header is not already in its form.
    const windowsLines = /^---\r\n[^]*?\r\n---/u.test(kept);
    assert.equal(Boolean(announced), mode !== "none" && (rewritten !== kept || windowsLines), label);
    assert.equal(announced?.lineEndings, announced && windowsLines ? "LF" : undefined, label);
    const own = plan.frontmatterChanges?.filter((change) => change !== announced) ?? [];
    assert.deepEqual(own.flatMap((change) => change.removedComments), write === "property deleted" && source.includes("# suivi") ? ["# suivi"] : [], label);
  }

  // In a CRLF note only the line endings of the header may differ from the sealed form, never those of the body.
  plugin = "rewrites";
  pluginLines = "LF";
  drift = (value) => value.replace(/avant\r\n/u, "avant\n");
  content = TABLE["Windows line endings"];
  assert.notEqual((await run(properties, { operations: [set("statut", "clos")] })).result.outcome, "committed");
  drift = (value) => value;

  // What the plan says, in the note's own words, in the default compact answer too.
  plugin = "rewrites";
  content = note("# à relire\ntags: [a, \"b\"] # un\ncode: 007\n\n");
  let { plan } = await run(text, { operations: body });
  const compact = await governedResponse("obsidian_text_patch_plan", {}, async () => plan);
  assert.deepEqual(compact.frontmatterChanges, [{ cause: "date_plugin_rewrite", plugins: ["frontmatter-date-manager"],
    removedComments: ["# suivi", "# à relire", "# un"], removedBlankLines: 1,
    reformattedProperties: [{ before: "tags: [a, \"b\"]", after: "tags:\n  - a\n  - b" }, { before: "code: 007", after: "code: 7" }] }]);

  // Nothing changes in silence: a key that is a whole number comes first, a final "..." goes.
  const announced = async (header) => {
    content = note(header);
    const found = (await run(text, { operations: body })).plan.frontmatterChanges[0];
    assert.equal(undated(content), undated((await canonical(note(header))).replace("avant", "après")));
    return found;
  };
  let change = await announced("\"2026\": bilan\n12: 'x'\n");
  assert.deepEqual(change.movedProperties, ["2026", "12"]);
  assert.deepEqual(change.reformattedProperties, [{ before: "12: 'x'", after: "\"12\": x" }]);
  content = note("").replace("ouvert # suivi", "ouvert").replace("fin: x\n", "fin: x\n...\n");
  change = (await run(text, { operations: body })).plan.frontmatterChanges[0];
  assert.deepEqual([change.removedComments, change.reformattedProperties], [[], [{ before: "...", after: "" }]]);

  // After the write, only the sealed form with a new date is accepted: any other difference stays unverified.
  for (const [what, change] of Object.entries({
    "another property": (n) => n.replace("fin: x", "fin: y"), "the creation date": (n) => n.replace("2026-01-02T10:00", "2026-01-02T10:01"),
    "the body": (n) => n + "ajout\n", "a property added": (n) => n.replace("fin: x\n", "fin: x\nintrus: 1\n"),
    "a comment kept, the rest rewritten": (n) => n.replace("fin: x\n", "# à relire\nfin: x\n"),
  })) {
    drift = change;
    content = note("# à relire\ntags: [a]\n");
    assert.notEqual((await run(properties, { operations: [set("statut", "clos")] })).result.outcome, "committed", what);
  }
  drift = (value) => value;

  // Obsidian would now write another form than the one sealed: nothing is sent.
  content = note("# à relire\n");
  plan = await text.plan({ path: NOTE, operations: body, idempotencyKey: "format-changed" });
  formatOverride = async (yaml) => { const answer = await native.inspectFrontmatterFormat(yaml); return { ...answer, canonicalYaml: answer.canonicalYaml.replace("fin: x", "fin: 'x'") }; };
  let before = writes;
  assert.notEqual((await text.apply(plan.planRef, "format-changed", "verified")).outcome, "committed");
  assert.equal(writes, before);
  formatOverride = undefined;

  // The spelling of the changed property itself.
  plugin = "none";
  const targeted = async (lines, operations, expected, removed = []) => {
    content = `---\n${lines}fin: x\n---\navant\n`;
    const { plan, result } = await run(properties, { operations });
    assert.equal(result.outcome, "committed", lines);
    assert.equal(content, `---\n${expected}fin: x\n---\navant\n`, lines);
    assert.deepEqual((plan.frontmatterChanges ?? []).flatMap((change) => change.removedComments), removed, lines);
    return plan;
  };
  await targeted("\"statut\": 'ouvert'  # suivi\n", [set("statut", "clos")], "\"statut\": clos  # suivi\n");
  await targeted("statut: # suivi\n", [set("statut", "clos")], "statut: clos # suivi\n");
  await targeted("tags: # mes tags\n  - a # un\n  # deux\n  - b\n  # après\n", [set("tags", ["a", "c"])], "tags: # mes tags\n  - a\n  - c\n  # après\n", ["# un", "# deux"]);
  await targeted("tags: [a,\n  b] # mes tags\n", [set("tags", ["c"])], "tags: # mes tags\n  - c\n");
  await targeted("résumé: |\n  # pas un commentaire\n\n  suite\n\n", [set("résumé", "court")], "résumé: court\n\n");
  await targeted("résumé: \"un\n  deux\"\n", [{ op: "delete", key: "résumé" }], "");
  // An exclamation mark inside a text is no YAML tag.
  await targeted("titre: Urgent !vite\nliste: [a !b, 'c']\nstatut: ouvert\n", [set("statut", "clos")], "titre: Urgent !vite\nliste: [a !b, 'c']\nstatut: clos\n");
  await targeted("# avant\nstatut: ouvert\n# après\n", [{ op: "delete", key: "statut" }], "# avant\n# après\n");
  // An anchor used elsewhere, an explicit tag, a one-line mapping: the header is written in Obsidian's format, and the plan says so.
  for (const [lines, expected, removed] of [
    ["base: &b 1 # un\ncopie: *b\n", "base: 2\ncopie: 1\n", ["# un"]],
    ["base: 1\ntype: !perso x # un\n", "base: 2\ntype: x\n", ["# un"]],
  ]) {
    const { frontmatterChanges, frontmatterFormat } = await targeted(lines, [set("base", 2)], expected, removed);
    assert.equal(frontmatterFormat.normalization.applied, true);
    assert.equal(frontmatterChanges[0].cause, "server_rewrite");
    assert(frontmatterChanges[0].reformattedProperties.length > 0);
  }
  content = "---\n{\"statut\": \"ouvert\", \"n\": 1}\n---\navant\n";
  assert.equal((await run(properties, { operations: [set("statut", "clos")] })).result.outcome, "committed");
  assert.equal(content, "---\nstatut: clos\nn: 1\n---\navant\n");
  content = "---\n# seul\n---\navant\n";
  await run(properties, { operations: [set("statut", "clos")] });
  assert.equal(content, "---\n# seul\nstatut: clos\n---\navant\n");
  for (const source of ["---\n---\navant\n", "---\n# seul\n\n---\navant\n"]) {
    content = source;
    await run(text, { operations: body });
    assert.equal(content, source.replace("avant", "après"));
  }

  // The last property goes, the comment beside it stays; the same with Windows line endings.
  for (const eol of ["\n", "\r\n"]) {
    const lines = (...items) => items.join(eol) + eol;
    content = lines("---", "# seul", "statut: ouvert", "---", "avant");
    assert.equal((await run(properties, { operations: [{ op: "delete", key: "statut" }] })).result.outcome, "committed");
    assert.equal(content, lines("---", "# seul", "---", "avant"));
    assert.equal((await run(text, { operations: body })).result.outcome, "committed");
    assert.equal(content, lines("---", "# seul", "---", "après"));
  }

  // What stays refused, before any write.
  before = writes;
  const refused = async (source, runtime, input, reason) => {
    content = source;
    await assert.rejects(run(runtime, input), (error) => { assert.equal(error.details?.reasonCode ?? error.details?.reason, reason, source); return true; });
    assert.equal(content, source);
  };
  const plain = note("# à relire\n");
  await refused("---\na: 1\na: 2\n---\navant\n", text, { operations: body }, "invalid_frontmatter");
  await refused("---\na: 1\na: 2\n---\navant\n", properties, { operations: [set("b", 1)] }, "invalid_frontmatter");
  await refused("---\nA: 1\na: 2\n---\navant\n", properties, { operations: [set("b", 1)] }, "duplicate_frontmatter_key");
  // The same name in another Unicode form: a second, identical-looking property is never added.
  for (const operation of [set("\u00e9tat", "clos"), { op: "delete", key: "\u00e9tat" }])
    await refused("---\ne\u0301tat: ouvert\n---\navant\n", properties, { operations: [operation] }, "duplicate_frontmatter_key");
  await refused(plain, replacement, { nextContent: plain.replace("fin: x", "fin: x\nfin: y") }, "markdown_validation_failed");
  await refused(plain, replacement, { nextContent: plain.replace("fin: x", "fin: [") }, "markdown_validation_failed");
  await refused(plain, replacement, { nextContent: plain.replace("2026-01-02T10:00", "'2020-01-01T00:00' # non") }, "write_protected_frontmatter_key");
  await refused(plain, properties, { operations: [set("création", "2020-01-01T00:00")] }, "write_protected_frontmatter_key");
  // A note without a creation date: the date plugin would remove its comments before anybody agreed.
  plugin = "rewrites";
  for (const [runtime, input] of [[text, { operations: body }], [properties, { operations: [set("fin", "y")] }], [rows, { baseId: "Work.base", view: "Open", operations: [set("fin", "y")] }]])
    await refused("---\n# à relire\nfin: x\n---\navant\n", runtime, input, "date_preparation_would_remove_comments");
  // Nor would it change the text of a value. Quotes, spacing and list style do not stop it: the date plugin is then called.
  const undatedBody = { operations: body };
  for (const value of ["a: 007", "a: 0o17", "a: 0x1F", "a: 1.50", "a: 1e3", "a: +5", "a: 12345678901234567890", "a: [1, 007]", "a:\n  b: 1.0", "007: x"])
    await refused(`---\n${value}\nfin: x\n---\navant\n`, text, undatedBody, "date_preparation_would_change_values");
  assert.equal(preparations, 0);
  for (const value of ["a: 'x'", "a: \"007\"", "a: [1,  'b']", "a: {b: 1}", "a: ~", "a: True", "a: yes", "a: >-\n  un\n  deux", "a: \"un\n  deux\"", "a: &b 1\nc: *b", "'2026': x", "a:   2026-01-02", "a: [[A]]", "a: 'x'\n..."]) {
    const called = preparations;
    NOTE = `Note ${called}.md`; // A preparation that fails, as this fake's does, locks its note.
    content = `---\nfin: x\n${value}\n---\navant\n`;
    await assert.rejects(run(text, undatedBody));
    assert.equal(preparations, called + 1, value);
  }
  NOTE = "Note.md";
  assert.equal(writes, before);
  console.log(`PASS: ${Object.keys(TABLE).length} headers x ${Object.keys(WRITES).length} writes x 3 date-plugin behaviours keep every byte outside the request; what a date plugin removes is named first.`);
} finally {
  notes.close();
  rmSync(root, { recursive: true, force: true });
}
