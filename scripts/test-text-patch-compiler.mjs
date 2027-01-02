#!/usr/bin/env node

import assert from "node:assert/strict";
const compilerModule = await import(
  process.env.TEXT_PATCH_COMPILER_MODULE ??
    "../dist/services/textPatchCompiler.js",
);
const taskParserModule = await import(
  process.env.TASK_PARSER_MODULE ??
    "../dist/mcp-server/tools/tasksShared/TaskParser.js",
);
const { compileTextPatch, compileTextPatchWithTasks } = compilerModule;
const { parseTasks } = taskParserModule;

function reason(operation) {
  try {
    operation();
    assert.fail("Expected P4 compilation to fail closed.");
  } catch (error) {
    return error?.details?.reason ?? error?.message;
  }
}

for (const eol of ["\n", "\r\n"]) {
  const source = ["---", "title: Preserve exactly", "---", "Before", "target", "After", ""].join(eol);
  const compiled = compileTextPatch(source, [
    { op: "prepend_body", text: `First${eol}` },
    { op: "replace_literal", search: "target", replacement: "patched" },
    { op: "append_body", text: `Last${eol}` },
  ], "Notes/Example.md");
  assert.equal(
    compiled.nextContent,
    ["---", "title: Preserve exactly", "---", "First", "Before", "patched", "After", "Last", ""].join(eol),
    `P4 must preserve ${JSON.stringify(eol)} source and patch only the body`,
  );
  assert.equal(compiled.proof.lineEnding, eol === "\r\n" ? "crlf" : "lf");
  assert.equal(compiled.proof.beforeFrontmatterSha256, compiled.proof.afterFrontmatterSha256);
  assert.equal(compiled.proof.sourcePreservation, "byte-identical-outside-authorized-body-ranges");
  assert.equal(compiled.proof.preservedFrontmatterSha256, compiled.proof.beforeFrontmatterSha256);
  assert.deepEqual(
    compiled.proof.authorizedRanges.map((range) => range.operationIndex),
    [0, 1, 2],
  );
  assert.ok(
    compiled.proof.authorizedRanges.every(
      (range) =>
        range.coordinateSpace === "operation-input-content" &&
        /^[a-f0-9]{64}$/u.test(range.stepBeforeBodySha256) &&
        /^[a-f0-9]{64}$/u.test(range.stepAfterBodySha256),
    ),
  );
  assert.match(compiled.proof.patchDigest, /^[a-f0-9]{64}$/u);
}

// Half of a surrogate pair matches inside a character of the note: replacing it would leave the other half, written
// as U+FFFD. Refused wherever the text comes from; the whole character is replaced like any other text.
for (const operation of [
  { op: "replace_literal", search: "\ud83d", replacement: "Z" },
  { op: "replace_literal", search: "\ude00", replacement: "Z" },
  { op: "replace_literal", search: "x", replacement: "\ud83d" },
  { op: "append_body", text: "\ude00" },
  { op: "prepend_body", text: "a\ud83d" },
]) {
  assert.equal(reason(() => compileTextPatch("x\u{1f600}y\n", [operation])), "text_patch_value_not_well_formed", JSON.stringify(operation));
}
assert.equal(
  compileTextPatch("x\u{1f600}y\n", [{ op: "replace_literal", search: "\u{1f600}", replacement: "\u{1f680}" }]).nextContent,
  "x\u{1f680}y\n",
);

const multiple = "---\ntitle: safe\n---\nneedle\nneedle\n";
assert.equal(
  reason(() => compileTextPatch(multiple, [{ op: "replace_literal", search: "needle", replacement: "done" }])),
  "literal_not_unique",
);
assert.equal(
  reason(() => compileTextPatch(multiple, [{ op: "replace_literal", search: "needle", replacement: "done", occurrence: "all" }])),
  "replace_all_intent_required",
);
const all = compileTextPatch(multiple, [{
  op: "replace_literal",
  search: "needle",
  replacement: "done",
  occurrence: "all",
  intent: "replace_all",
}]);
assert.equal(all.nextContent, "---\ntitle: safe\n---\ndone\ndone\n");
assert.equal(all.proof.authorizedRanges.length, 2);
assert.equal(
  reason(() => compileTextPatch("x ".repeat(65), [{
    op: "replace_literal",
    search: "x",
    replacement: "y",
    occurrence: "all",
    intent: "replace_all",
  }])),
  "too_many_authorized_ranges",
);

const sameA = compileTextPatch("---\na: b\n---\nold\n", [{ op: "replace_literal", search: "old", replacement: "new" }]);
const sameB = compileTextPatch("---\na: b\n---\nold\n", [{ op: "replace_literal", search: "old", replacement: "new" }]);
assert.equal(sameA.nextContent, sameB.nextContent);
assert.equal(sameA.proof.patchDigest, sameB.proof.patchDigest);

const secret = "FRONTMATTER_SECRET_MUST_NOT_LEAK";
assert.equal(
  reason(() => compileTextPatch(`---\nsecret: ${secret}\n---\nbody\n`, [{ op: "replace_literal", search: secret, replacement: "changed" }])),
  "literal_not_found",
);
assert.equal(
  reason(() => compileTextPatch("---\ntitle: broken\n", [{ op: "append_body", text: "x" }])),
  "frontmatter_unclosed",
);
for (const [name, source, operations, expected] of [
  [
    "bare CR frontmatter source",
    "---\rtitle: unsafe\r---\rbody\r",
    [{ op: "replace_literal", search: "body", replacement: "patched" }],
    "markdown_line_ending_unsupported",
  ],
  [
    "bare CR task source",
    "- [ ] real task\rbody\r",
    [{ op: "replace_literal", search: "[ ]", replacement: "[x]" }],
    "markdown_line_ending_unsupported",
  ],
  [
    "introduced bare CR",
    "body\n",
    [{ op: "append_body", text: "\rintroduced" }],
    "markdown_line_ending_unsupported",
  ],
  [
    "BOM prepended",
    "body\n",
    [{ op: "prepend_body", text: "\uFEFFprefix\n" }],
    "markdown_bom_unsupported",
  ],
]) {
  assert.equal(
    reason(() => compileTextPatch(source, operations)),
    expected,
    `P4 must reject ${name} with a stable reason`,
  );
}
const bomPatch = compileTextPatch("\uFEFFbody\r\n", [
  { op: "replace_literal", search: "body", replacement: "patched" },
]);
assert.equal(bomPatch.nextContent, "\uFEFFpatched\r\n");
assert.equal(bomPatch.proof.authorizedRanges[0].start, 1, "the leading BOM is outside the editable body");
assert.equal(
  compileTextPatch("\uFEFFcorps\n", [{ op: "prepend_body", text: "début\n" }]).nextContent,
  "\uFEFFdébut\ncorps\n",
  "a prepend must keep the BOM at the start of a note without frontmatter",
);
assert.equal(
  reason(() => compileTextPatch("\uFEFF---\nstatut: actif\n---\ncorps\n", [
    { op: "replace_literal", search: "statut: actif", replacement: "statut: modifié" },
  ])),
  "literal_not_found",
  "a body operation must not target YAML behind a BOM",
);
assert.equal(
  compileTextPatch("body\n", [{
    op: "append_body",
    text: "embedded \uFEFF character\n",
  }]).nextContent,
  "body\nembedded \uFEFF character\n",
  "P4 must distinguish an in-body U+FEFF character from a leading UTF-8 BOM",
);
assert.equal(
  reason(() => compileTextPatch("body\n", [{
    op: "prepend_body",
    text: "---\nforged: true\n---\n",
  }])),
  "frontmatter_touched",
);
assert.equal(
  reason(() => compileTextPatch("X---\nforged: true\n---\nbody\n", [{
    op: "replace_literal",
    search: "X",
    replacement: "",
  }])),
  "frontmatter_touched",
);
assert.equal(
  reason(() => compileTextPatch("body\n", [{
    op: "prepend_body",
    text: "---\nforged: true\n",
  }])),
  "frontmatter_touched",
);

for (const task of ["- [ ] todo\n", "  - [x] done\n", "\t- [-] deferred\n", "- [/] active\n"]) {
  assert.equal(
    reason(() => compileTextPatch(`intro\n${task}outro\n`, [{ op: "replace_literal", search: task.trim(), replacement: "changed" }])),
    "task_line_touched",
  );
}
for (const task of ["- [X] done\n", "* [>] forwarded\n", "+ [?] question\n"]) {
  assert.equal(
    reason(() => compileTextPatch(`intro\n${task}outro\n`, [{ op: "replace_literal", search: task.trim(), replacement: "changed" }])),
    "task_line_touched",
  );
}
const commonMarkTabTaskFixtures = [
  ["bullet tab", "-\t[ ] bullet tab task"],
  ["ordered tab", "1.\t[ ] ordered tab task"],
];
for (const [name, task] of commonMarkTabTaskFixtures) {
  assert.equal(
    parseTasks(`${task}\n`, "Notes/CommonMark-tab-task.md").length,
    0,
    `TaskParser need not index the CommonMark-only ${name} fixture`,
  );
  assert.equal(
    reason(() => compileTextPatch(`before\n${task}\nafter\n`, [{
      op: "replace_literal",
      search: "[ ]",
      replacement: "[x]",
    }])),
    "task_line_touched",
    `P4 must protect the CommonMark ${name} task`,
  );
  const fencedTaskExample = "```md\n" + task + "\n```\nafter\n";
  assert.equal(
    compileTextPatch(fencedTaskExample, [{
      op: "replace_literal",
      search: "[ ]",
      replacement: "[x]",
    }]).nextContent,
    "```md\n" + task.replace("[ ]", "[x]") + "\n```\nafter\n",
    `P4 must permit the fenced CommonMark ${name} example`,
  );
}
const parserIndexedTaskFixtures = [
  ["ordered dot", "1. [ ] ordered dot"],
  ["ordered paren", "1) [ ] ordered paren"],
  ["blockquote bullet", "> - [ ] blockquote bullet"],
  ["blockquote ordered", ">> 2. [ ] blockquote ordered"],
  ["indentation", "\t  - [ ] indented task"],
];
for (const [name, task] of parserIndexedTaskFixtures) {
  assert.equal(
    parseTasks(`${task}\n`, "Notes/Task-fixture.md").length,
    1,
    `TaskParser must index the ${name} fixture guarded by P4`,
  );
  assert.equal(
    reason(() => compileTextPatch(`before\n${task}\nafter\n`, [{
      op: "replace_literal",
      search: "[ ]",
      replacement: "[x]",
    }])),
    "task_line_touched",
    `P4 must refuse direct checkbox mutation for the TaskParser-indexed ${name} fixture`,
  );
  const fencedTaskExample = "```md\n" + task + "\n```\nafter\n";
  assert.equal(
    parseTasks(fencedTaskExample, "Notes/Task-fixture.md").length,
    0,
    `TaskParser must ignore the fenced ${name} fixture`,
  );
  assert.equal(
    compileTextPatch(fencedTaskExample, [{
      op: "replace_literal",
      search: "[ ]",
      replacement: "[x]",
    }]).nextContent,
    "```md\n" + task.replace("[ ]", "[x]") + "\n```\nafter\n",
    `P4 must permit the fenced ${name} example without reclassifying a real task`,
  );
}
// Dual fence contract: P4 permits an example only when both CommonMark-like parsing
// and Operon's toggle parser consider it fenced; either parser seeing a task protects it.
const dualFenceFixtures = [
  {
    name: "invalid CommonMark backtick info string",
    source: "```lang`bad\n- [ ] dual fence task\n```\n",
    operonTaskCount: 0,
    protected: true,
  },
  {
    name: "four-backtick opener with three-backtick pseudo-closer",
    source: "````md\ninside\n```\n- [ ] dual fence task\n````\n",
    operonTaskCount: 1,
    protected: true,
  },
  {
    name: "backtick opener with tilde pseudo-closer",
    source: "```md\ninside\n~~~\n- [ ] dual fence task\n```\n",
    operonTaskCount: 1,
    protected: true,
  },
  {
    name: "valid triple fence",
    source: "```md\n- [ ] dual fence task\n```\n",
    operonTaskCount: 0,
    protected: false,
  },
  {
    name: "valid four-backtick fence",
    source: "````md\n- [ ] dual fence task\n````\n",
    operonTaskCount: 0,
    protected: false,
  },
  {
    name: "valid tilde fence",
    source: "~~~md\n- [ ] dual fence task\n~~~\n",
    operonTaskCount: 0,
    protected: false,
  },
];
for (const fixture of dualFenceFixtures) {
  assert.equal(
    parseTasks(fixture.source, "Notes/Dual-fence-fixture.md").length,
    fixture.operonTaskCount,
    `TaskParser fence state must match the ${fixture.name} fixture`,
  );
  const operation = [{ op: "replace_literal", search: "[ ]", replacement: "[x]" }];
  if (fixture.protected) {
    assert.equal(
      reason(() => compileTextPatch(fixture.source, operation)),
      "task_line_touched",
      `P4 must protect the ${fixture.name} task when either fence model sees it as real`,
    );
  } else {
    assert.equal(
      compileTextPatch(fixture.source, operation).nextContent,
      fixture.source.replace("[ ]", "[x]"),
      `P4 must permit the ${fixture.name} example fenced by both models`,
    );
  }
}
const fencedExample = "before\n```md\n- [ ] example only\n```\nafter\n";
assert.equal(
  compileTextPatch(fencedExample, [{ op: "replace_literal", search: "- [ ] example only", replacement: "- [x] still example" }]).nextContent,
  "before\n```md\n- [x] still example\n```\nafter\n",
);
for (const opener of ["```md\n", "~~~md\n"]) {
  assert.equal(
    compileTextPatch(opener, [{ op: "append_body", text: "- [ ] example\n" }]).nextContent,
    opener + "- [ ] example\n",
    `P4 must allow a task-shaped append inside an already-open ${JSON.stringify(opener)} fence`,
  );
}
assert.equal(
  reason(() => compileTextPatch("body\n", [{ op: "append_body", text: "- [ ] forbidden\n" }])),
  "task_line_touched",
);
assert.equal(
  reason(() => compileTextPatch("```md\n", [{ op: "append_body", text: "```\n- [ ] forbidden\n" }])),
  "task_line_touched",
);
assert.equal(
  compileTextPatch("body\n", [{ op: "prepend_body", text: "```md\n- [ ] example\n```\n" }]).nextContent,
  "```md\n- [ ] example\n```\nbody\n",
);
assert.equal(
  reason(() => compileTextPatch("-", [{ op: "append_body", text: " [ ] todo" }])),
  "task_line_touched",
);
assert.equal(
  reason(() => compileTextPatch("-", [{ op: "append_body", text: "\t[ ] todo" }])),
  "task_line_touched",
);
assert.equal(
  reason(() => compileTextPatch("- TODO\n", [{ op: "replace_literal", search: "TODO", replacement: "[ ] introduced" }])),
  "task_line_touched",
);
assert.equal(
  reason(() => compileTextPatch("- X[ ] todo", [{ op: "replace_literal", search: "X", replacement: "" }])),
  "task_line_touched",
);
assert.equal(
  compileTextPatch("- [ ] task", [{ op: "append_body", text: "\nplain" }]).nextContent,
  "- [ ] task\nplain",
);
assert.equal(
  compileTextPatch("- [ ] task\n", [{ op: "append_body", text: "plain" }]).nextContent,
  "- [ ] task\nplain",
);
assert.equal(
  compileTextPatch("- [ ] task", [{ op: "prepend_body", text: "plain\n" }]).nextContent,
  "plain\n- [ ] task",
);
assert.equal(
  reason(() => compileTextPatch("- [ ] task", [{ op: "append_body", text: " unsafe" }])),
  "task_line_touched",
);
assert.equal(
  reason(() => compileTextPatch("- [ ] task", [{ op: "prepend_body", text: "unsafe " }])),
  "task_line_touched",
);
assert.equal(
  reason(() => compileTextPatch("[ ] todo", [{ op: "prepend_body", text: "- " }])),
  "task_line_touched",
);
assert.equal(
  reason(() => compileTextPatch("- [ ] task\n", [{ op: "prepend_body", text: "```\n" }])),
  "task_line_touched",
);
assert.equal(
  reason(() => compileTextPatch("```md\n- [ ] example\n```\n", [{ op: "replace_literal", search: "```md\n", replacement: "" }])),
  "task_line_touched",
);
assert.equal(
  reason(() => compileTextPatch("```\nplain\n```\n- [ ] example\n", [{ op: "replace_literal", search: "plain\n```\n", replacement: "plain\n" }])),
  "task_line_touched",
);
assert.equal(
  reason(() => compileTextPatch("```md\ninside\n```note\n- [ ] example\n", [{ op: "replace_literal", search: "note", replacement: "" }])),
  "task_line_touched",
);
assert.equal(
  compileTextPatch("- [ ] task\n", [{ op: "prepend_body", text: "plain\n" }]).nextContent,
  "plain\n- [ ] task\n",
);
assert.equal(
  compileTextPatch("before\n- [ ] task\nafter\n", [{
    op: "replace_literal",
    search: "before\n",
    replacement: "first\nsecond\n",
  }]).nextContent,
  "first\nsecond\n- [ ] task\nafter\n",
);
assert.equal(
  compileTextPatch("prefix\n- [ ] task\nafter\n", [{
    op: "replace_literal",
    search: "prefix\n",
    replacement: "",
  }]).nextContent,
  "- [ ] task\nafter\n",
  "P4 must permit deletion ending exactly before a preserved task",
);

const duplicatedTaskFenceExchange = [
  "````md",
  "- [ ] duplicate task",
  "```",
  "- [ ] duplicate task",
  "````",
  "- [ ] duplicate task",
  "END",
  "",
].join("\n");
const reclassifyingFenceSwap = {
  op: "replace_literal",
  search: "````",
  replacement: "```",
  occurrence: "all",
  intent: "replace_all",
};
assert.equal(
  reason(() => compileTextPatch(duplicatedTaskFenceExchange, [reclassifyingFenceSwap])),
  "task_line_touched",
  "P4 must reject the delimiter-only 4/3-backtick identity exchange at its reclassification step",
);
assert.equal(
  reason(() => compileTextPatch(duplicatedTaskFenceExchange, [
    reclassifyingFenceSwap,
    {
      op: "replace_literal",
      search: "- [ ] duplicate task\nEND",
      replacement: "- [x] mutated former real task\nEND",
    },
  ])),
  "task_line_touched",
  "P4 must reject identical task text reclassification through 4/3-backtick fences before later mutation",
);
assert.equal(
  compileTextPatch("", [{ op: "append_body", text: "appended" }], "Notes/Empty.md").nextContent,
  "appended",
  "P4 must append to an existing zero-byte Markdown note",
);
assert.equal(
  compileTextPatch("", [{ op: "prepend_body", text: "prepended" }], "Notes/Empty.md").nextContent,
  "prepended",
  "P4 must prepend to an existing zero-byte Markdown note",
);

{
  // An agent sends the lines it read back with plain line feeds: in a CRLF note they are read as that note's lines.
  const crlfNote = "---\r\nkey: value\r\n---\r\nFirst.\r\nSecond.\r\nLast.\r\n";
  const lines = { op: "replace_literal", search: "First.\nSecond.", replacement: "One.\nTwo.\nThree." };
  const patched = compileTextPatch(crlfNote, [lines]);
  assert.equal(patched.nextContent, crlfNote.replace("First.\r\nSecond.", "One.\r\nTwo.\r\nThree."), "no line feed alone enters a CRLF note");
  assert.equal(patched.proof.authorizedRanges[0].end - patched.proof.authorizedRanges[0].start, "First.\r\nSecond.".length);
  assert.deepEqual(patched.operations, compileTextPatch(crlfNote.replaceAll("\r\n", "\n"), [lines]).operations, "the sealed intention is the caller's own");
  const twice = compileTextPatch("a\r\nb\r\n\r\na\r\nb\r\n", [{ op: "replace_literal", search: "a\nb", replacement: "c", occurrence: "all", intent: "replace_all" }]);
  assert.equal(twice.nextContent, "c\r\n\r\nc\r\n");
  assert.equal(reason(() => compileTextPatch("a\r\nb\r\n\r\na\r\nb\r\n", [{ op: "replace_literal", search: "a\nb", replacement: "c" }])), "literal_not_unique");
  // Which line ending a mixed note wants is not the server's to guess; a mixed note keeps what is sent as it is.
  assert.equal(reason(() => compileTextPatch("a\r\nb\nc\n", [{ op: "replace_literal", search: "a\nb", replacement: "x" }])), "literal_not_found");
  assert.equal(compileTextPatch("a\r\nb\r\n", [{ op: "replace_literal", search: "a", replacement: "x\ny" }]).nextContent, "x\r\ny\r\nb\r\n");
  // Every text written into a CRLF note takes its line endings, so the next patch still finds its lines.
  const grown = compileTextPatch("a\r\nb\r\n", [{ op: "append_body", text: "c\nd\r\n" }, { op: "prepend_body", text: "y\nz\n" },
    { op: "replace_literal", search: "z\na\nb", replacement: "b" }]);
  assert.equal(grown.nextContent, "y\r\nb\r\nc\r\nd\r\n");
  assert.equal(compileTextPatch("a\r\nb\r\nc\r\n", [{ op: "replace_literal", search: "\nb", replacement: "" }]).nextContent, "a\r\nc\r\n");
  assert.equal(compileTextPatch("a\nb\n", [{ op: "append_body", text: "c\r\nd\n" }]).nextContent, "a\nb\nc\r\nd\n", "only a CRLF note is concerned");
  assert.equal(reason(() => compileTextPatch("- [ ] t\r\nb\r\n", [{ op: "replace_literal", search: "\nb", replacement: "" }])), "task_line_touched");
}

const failures = [
  ["markdown_note_missing", () => compileTextPatch(undefined, [{ op: "append_body", text: "x" }])],
  ["markdown_path_invalid", () => compileTextPatch("body", [{ op: "append_body", text: "x" }], "Notes/not-markdown.txt")],
  ["regex_unsupported", () => compileTextPatch("body", [{ op: "replace_literal", search: /body/u, replacement: "x" }])],
  ["literal_not_found", () => compileTextPatch("body", [{ op: "replace_literal", search: "missing", replacement: "x" }])],
  ["empty_literal_search", () => compileTextPatch("body", [{ op: "replace_literal", search: "", replacement: "x" }])],
  ["replace_all_intent_mismatch", () => compileTextPatch("body", [{ op: "replace_literal", search: "body", replacement: "x", intent: "replace_all" }])],
  ["empty_patch", () => compileTextPatch("body", [])],
  ["empty_patch_text", () => compileTextPatch("body", [{ op: "append_body", text: "" }])],
];
for (const [expected, operation] of failures) assert.equal(reason(operation), expected);

// Ticking a task: the compiler finds the line and puts back what the vault answers.
const tickSelf = async ({ line, done }) => [line.replace(/\[.\]/u, done ? "[x]" : "[ ]")];
const tick = (content, operations, toggle = tickSelf) =>
  compileTextPatchWithTasks(content, [operations].flat().map((operation) => ({ op: "complete_task", ...operation })), "Notes/Tasks.md", toggle);
async function tickRefusal(...args) {
  const error = await tick(...args).then(() => assert.fail("Expected the task to be refused."), (caught) => caught);
  return { reason: error?.details?.reason ?? error?.message, details: error?.details };
}

for (const eol of ["\n", "\r\n"]) {
  const note = ["---", "création: 2026-01-01", "---", "# Shopping", "> 1. [ ] Buy *bread* [[Bakery]] #home  ", "- Then", "\t- [ ] Buy milk", "End", ""].join(eol);
  for (const text of ["Buy *bread* [[Bakery]]", "1. [ ] Buy *bread* [[Bakery]] #home", "bread"]) {
    const ticked = await tick(note, { text });
    assert.equal(ticked.nextContent, note.replace("1. [ ]", "1. [x]"), `only the box of the named task changes: ${text}`);
    assert.deepEqual(ticked.taskChanges.map(({ line, after }) => [line, after.length]), [[5, 1]]);
  }
  // Recurrence gives two lines, a deleted task gives none: the line ends of the note are kept.
  const twoLines = await tick(note, { text: "Buy milk" }, async () => ["\t- [ ] Buy milk 2", "\t- [x] Buy milk"]);
  assert.equal(twoLines.nextContent, note.replace("\t- [ ] Buy milk", `\t- [ ] Buy milk 2${eol}\t- [x] Buy milk`));
  const deleted = await tick(note, { text: "Buy milk" }, async () => []);
  assert.equal(deleted.nextContent, note.replace(`\t- [ ] Buy milk${eol}`, ""));
}

const twins = "- [ ] Call Ana\n## Monday\n- [ ] Call Ana 📅 2026-01-02\n- [x] Call Ana\n### Tuesday ##\n- [ ] Call Ana #work\n- [ ] Call Ana back\n";
const ambiguous = await tickRefusal(twins, { text: "Call Ana" });
assert.equal(ambiguous.reason, "task_ambiguous");
assert.deepEqual(ambiguous.details.taskCandidates, [
  { line: 1, heading: null, ticked: false },
  { line: 3, heading: "Monday", ticked: false },
  { line: 6, heading: "Tuesday", ticked: false },
], "a done occurrence and a longer text are not candidates");
assert.equal((await tick(twins, { text: "Call Ana", line: 6 })).nextContent, twins.replace("[ ] Call Ana #work", "[x] Call Ana #work"));
assert.equal((await tick(twins, { text: "Call Ana", done: false })).nextContent, twins.replace("[x]", "[ ]"), "the only ticked one is meant");
assert.equal((await tickRefusal(twins, { text: "Call Ana", line: 2 })).reason, "task_not_found");

// `line` and `text` name the note as it was read, whatever the operations before.
const several = await compileTextPatchWithTasks(twins, [
  { op: "prepend_body", text: "Intro\n\n" },
  { op: "complete_task", text: "Call Ana", line: 3 },
  { op: "replace_literal", search: "## Monday", replacement: "## Lundi\nmatin" },
  { op: "complete_task", text: "Call Ana", line: 6 },
], "Notes/Tasks.md", async (request) => ["- [ ] Next", ...await tickSelf(request)]);
assert.equal(several.nextContent, "Intro\n\n" + twins.replace("## Monday", "## Lundi\nmatin")
  .replace("- [ ] Call Ana 📅", "- [ ] Next\n- [x] Call Ana 📅").replace("- [ ] Call Ana #work", "- [ ] Next\n- [x] Call Ana #work"));

// Where Obsidian shows no checkbox, nothing is ticked, and a hidden twin never stands for the one that is shown.
const long = "# Long\n\n" + "word ".repeat(4000) + "\n\n";
for (const [before, after] of [
  ["```\n", "\n```"], ["~~~~\n```\n", "\n~~~~"], ["> ```\n> ", "\n> ```"], ["- item\n  ```\n  ", "\n  ```"],
  [`\`\`\`\n${long}`, "\n```"],
  ["%%\n", "\n%%"], ["%%\n\n", ""], ["note %%\n", "\n%%"], ["$$\n", "\n$$"],
  ["<!--\n\n", "\n-->"], ["<pre>\n\n", "\n\n</pre>"], ["<div>\n", "\n</div>"],
  ["Text\n\n    ", ""], ["\t", ""], ["- item\n\nText\n\n\t", ""],
  // Too far right for a list: Obsidian shows it as the rest of the line above.
  ["- item\n\t\t", ""], ["- `item`\n      ", ""], ["> - item\n> \t\t", ""], ["Text\n    ", ""],
]) for (const eol of ["\n", "\r\n"]) {
  const note = `${before}- [ ] Sample${after}\n`.replaceAll("\n", eol);
  assert.equal((await tickRefusal(note, { text: "Sample" })).reason, "task_not_shown", JSON.stringify(note));
  await tick(`- [x] Sample${eol}${eol}Text${eol}${eol}${note}`, { text: "Sample" }, async ({ line }) => {
    assert.equal(line, "- [x] Sample", JSON.stringify(note));
    return [line];
  });
}
assert.equal((await tickRefusal("Text\n2. [ ] Sample\n", { text: "Sample" })).reason, "task_not_shown", "only a list that starts at 1 can follow a text line");
assert.equal((await tickRefusal("Text\n2. more\n3. [ ] Sample\n", { text: "Sample" })).reason, "task_not_shown", "nor can the numbers after it");
assert.ok((await tick("1. [ ] a\n- [ ] b\n2. [ ] Sample\n", { text: "Sample" })).nextContent.endsWith("2. [x] Sample\n"));
// A long list has nothing to hide, or only near its code: parsing it whole would block the server for many seconds.
for (const [name, list] of [
  ["numbered", "1. [ ] Numbered task\n".repeat(25_000)],
  ["tab-indented", "- [ ] Task\n\t- [ ] Subtask\n\t\t- [ ] Detail\n".repeat(12_000)],
  ["one inline code", "- [ ] Task\n".repeat(45_000) + "- [ ] `code`\n"],
]) {
  const started = performance.now();
  assert.ok((await tick(list + "2. [ ] Sample\n", { text: "Sample" })).nextContent.endsWith("2. [x] Sample\n"));
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 4_000, `a 500 KB list (${name}) took ${Math.round(elapsed)} ms`);
}
// Reading the lines alone decides these: a list under a text line or a rule, under a wide marker, or two levels too deep.
for (const before of ["Text\n\t", "* * *\n\t", "100. item\n\t", "- item\n\n\t\t\t"]) {
  const note = `${before}- [ ] Sample\n`;
  assert.equal((await tickRefusal(note, { text: "Sample" })).reason, "task_not_shown", JSON.stringify(note));
}
// These look alike, and are real tasks.
for (const before of [
  "```code```\n\n", "````\n```\n````\n", "> > ```\n> > x\n> ", "`$$` and `<!--`\n", "<!-- a -->\n", "<details>\n\n",
  "%% a %%\n", "100%% sure\n\n5%% x\n\n", "costs $$\n\n", `\`\`\`\n${long}\`\`\`\n`,
  "- item\n\t", "- item\n    ", "- item\n\n    ", "- a\n\t- b\n\n\t\t", "1. item\n\n   ",
]) {
  const note = `${before}- [ ] Sample %%aside%%\nEnd\n`;
  assert.equal((await tick(note, { text: "Sample" })).nextContent, note.replace("- [ ] Sample", "- [x] Sample"), JSON.stringify(note));
}

// Operon owns its tasks, in both of its formats, and the vault is not even asked.
const neverAsked = async () => assert.fail("an Operon task must be refused before the vault is asked");
for (const [note, text] of [
  ["- [ ] Ship it {{operonId:: 01ABC}} {{status:: todo}}\n", "Ship it"],
  ["- [x] Ship it 🔁 every day {{myId:: 01ABC}}\n", "Ship it"],
  ["---\noperonId: 01ABC\nstatus: todo\n---\nBody\n", "Ship it"],
]) {
  for (const done of [true, false]) {
    assert.equal((await tickRefusal(note, { text, done }, neverAsked)).reason, "operon_task_refused", note);
  }
}

// What the plugin answers goes into the note only as task lines.
for (const lines of [["not a task"], ["- [x] a\n- [x] b"], ["- [x] a", "- [x] b", "- [x] c"]]) {
  assert.equal((await tickRefusal("- [ ] a\n", { text: "a" }, async () => lines)).reason, "tasks_plugin_unusable");
}
assert.equal(reason(() => compileTextPatch("- [ ] a\n", [{ op: "complete_task", text: "a" }])), "task_requires_obsidian");
assert.equal((await tickRefusal("- [ ] a\n", { text: "a\nb" })).reason, "task_text_invalid");

console.log("PASS: P4 text compiler patches only governed Markdown bodies, preserves frontmatter/EOL, ticks one named task, and fails closed.");
