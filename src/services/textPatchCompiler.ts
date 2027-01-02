import { createHash } from "node:crypto";
import { BaseErrorCode, McpError } from "../types-global/errors.js";
import { bareTaskText, isOperonTaskLine, isTickedStatus, parseTaskItem } from "./taskLine.js";
import { hiddenSpans } from "./taskVisibility.js";

export type TextPatchOperation =
  | { op: "append_body"; text: string }
  | { op: "prepend_body"; text: string }
  | {
      op: "replace_literal";
      search: string;
      replacement: string;
      occurrence?: "unique" | "all";
      intent?: "replace_all";
    }
  | { op: "complete_task"; text: string; done?: boolean; line?: number };

/** One task to tick or untick. The compiler finds the line; its caller answers with the lines that replace it. */
export type TaskToggleRequest = { line: string; done: boolean };

/** What the plan shows before any write: the task line, and what replaces it (nothing when the task is deleted). */
export type TaskChange = { operationIndex: number; line: number; before: string; after: string[] };

export type TextPatchAuthorizedRange = {
  operationIndex: number;
  coordinateSpace: "operation-input-content";
  op: TextPatchOperation["op"];
  start: number;
  end: number;
  beforeSha256: string;
  afterSha256: string;
  stepBeforeBodySha256: string;
  stepAfterBodySha256: string;
  occurrenceCount?: number;
};

export type TextPatchProof = {
  contractVersion: 1;
  compilerVersion: 1;
  sourcePreservation: "byte-identical-outside-authorized-body-ranges";
  lineEnding: "lf" | "crlf" | "mixed";
  patchDigest: string;
  operationCount: number;
  authorizedRanges: TextPatchAuthorizedRange[];
  beforeContentSha256: string;
  nextContentSha256: string;
  beforeFrontmatterSha256: string;
  afterFrontmatterSha256: string;
  beforeBodySha256: string;
  afterBodySha256: string;
  preservedFrontmatterSha256: string;
};

export type CompiledTextPatch = {
  operations: TextPatchOperation[];
  nextContent: string;
  proof: TextPatchProof;
  taskChanges: TaskChange[];
};

type ParsedMarkdown = {
  bodyStart: number;
  frontmatter: string;
  body: string;
};

const MAX_OPERATIONS = 32;
const MAX_AUTHORIZED_RANGES = 64;
const MAX_NOTE_BYTES = 4 * 1024 * 1024;
const MAX_OPERATION_TEXT_BYTES = 256 * 1024;
const MAX_TOTAL_OPERATION_TEXT_BYTES = 1024 * 1024;
const TASK_LINE = /^[\s\t>]*(?:[-*+]|[0-9]+[.)])[ \t]*\[(.)\]/u;
const COMMONMARK_FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/u;

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function fail(message: string, reason: string, details: Record<string, unknown> = {}): never {
  throw new McpError(BaseErrorCode.VALIDATION_ERROR, message, {
    reason,
    ...details,
  });
}

function byteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function assertNoBareCarriageReturns(value: string): void {
  if (/\r(?!\n)/u.test(value)) {
    fail("P4 does not support bare carriage-return line endings.", "markdown_line_ending_unsupported");
  }
}

function assertSupportedMarkdownEnvelope(value: string, allowBom: boolean): void {
  assertNoBareCarriageReturns(value);
  if (!allowBom && value.startsWith("\uFEFF")) {
    fail("P4 cannot add a UTF-8 byte order mark.", "markdown_bom_unsupported");
  }
}

function detectLineEnding(content: string): "lf" | "crlf" | "mixed" {
  const crlfCount = (content.match(/\r\n/gu) ?? []).length;
  const lfCount = (content.match(/\n/gu) ?? []).length;
  if (crlfCount === 0) return "lf";
  return crlfCount === lfCount ? "crlf" : "mixed";
}

function parseMarkdownStructure(content: string): ParsedMarkdown {
  const opening = content.match(/^\uFEFF?---(?:\r\n|\n)/u);
  if (!opening) {
    // With no YAML, still keep the encoding marker outside the editable body.
    const bodyStart = content.startsWith("\uFEFF") ? 1 : 0;
    return { bodyStart, frontmatter: content.slice(0, bodyStart), body: content.slice(bodyStart) };
  }

  let cursor = opening[0].length;
  while (cursor <= content.length) {
    const newline = content.indexOf("\n", cursor);
    const rawEnd = newline === -1 ? content.length : newline;
    const raw = content.slice(cursor, rawEnd);
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line === "---") {
      const bodyStart = newline === -1 ? rawEnd : newline + 1;
      return {
        bodyStart,
        frontmatter: content.slice(0, bodyStart),
        body: content.slice(bodyStart),
      };
    }
    if (newline === -1) break;
    cursor = newline + 1;
  }
  fail("The Markdown frontmatter opening delimiter is not closed.", "frontmatter_unclosed");
}

function parseMarkdown(content: string): ParsedMarkdown {
  if (typeof content !== "string") {
    fail("An existing Markdown note is required.", "markdown_note_missing");
  }
  assertNoBareCarriageReturns(content);
  if (byteLength(content) > MAX_NOTE_BYTES) {
    fail("The Markdown note exceeds the P4 compiler size limit.", "markdown_note_too_large", {
      maxBytes: MAX_NOTE_BYTES,
    });
  }
  return parseMarkdownStructure(content);
}

function validatePath(path: unknown): void {
  if (path === undefined) return;
  if (typeof path !== "string" || !/\.md$/iu.test(path.trim())) {
    fail("The target must be an existing Markdown note path.", "markdown_path_invalid");
  }
}

function assertString(value: unknown, field: string): asserts value is string {
  if (value instanceof RegExp) {
    fail("Regular expressions are not supported by literal text patches.", "regex_unsupported", { field });
  }
  if (typeof value !== "string") {
    fail("Text patch values must be strings.", "text_patch_value_invalid", { field });
  }
}

function assertOperationText(value: string, field: string): void {
  // Half of a surrogate pair is not UTF-8 text: searched, it matches inside a character of the note and breaks it.
  if (/\p{Surrogate}/u.test(value)) {
    fail("Text patch values must be well-formed Unicode: one holds half of a surrogate pair.",
      "text_patch_value_not_well_formed", { field });
  }
  assertNoBareCarriageReturns(value);
  if (byteLength(value) > MAX_OPERATION_TEXT_BYTES) {
    fail("A text patch value exceeds the P4 compiler size limit.", "text_patch_value_too_large", {
      field,
      maxBytes: MAX_OPERATION_TEXT_BYTES,
    });
  }
}

function canonicalizeOperations(operations: unknown): TextPatchOperation[] {
  if (!Array.isArray(operations) || operations.length === 0) {
    fail("At least one text patch operation is required.", "empty_patch");
  }
  if (operations.length > MAX_OPERATIONS) {
    fail("The P4 compiler supports a bounded number of operations.", "too_many_patch_operations", {
      maxOperations: MAX_OPERATIONS,
    });
  }

  let totalTextBytes = 0;
  const canonical = operations.map((candidate, index): TextPatchOperation => {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
      fail("Each text patch operation must be an object.", "text_patch_operation_invalid", { index });
    }
    const operation = candidate as Record<string, unknown>;
    if (operation.op === "append_body" || operation.op === "prepend_body") {
      assertString(operation.text, "text");
      assertOperationText(operation.text, "text");
      if (operation.text.length === 0) {
        fail("Append and prepend text must not be empty.", "empty_patch_text", { index });
      }
      totalTextBytes += byteLength(operation.text);
      return { op: operation.op, text: operation.text };
    }
    if (operation.op === "replace_literal") {
      assertString(operation.search, "search");
      assertString(operation.replacement, "replacement");
      assertOperationText(operation.search, "search");
      assertOperationText(operation.replacement, "replacement");
      if (operation.search.length === 0) {
        fail("Literal replacement search text must not be empty.", "empty_literal_search", { index });
      }
      const occurrence = operation.occurrence ?? "unique";
      if (occurrence !== "unique" && occurrence !== "all") {
        fail("Literal replacement occurrence must be unique or all.", "literal_occurrence_invalid", { index });
      }
      if (operation.intent !== undefined && operation.intent !== "replace_all") {
        fail("Literal replacement intent is invalid.", "literal_intent_invalid", { index });
      }
      if (occurrence === "all" && operation.intent !== "replace_all") {
        fail("Replacing all occurrences requires an explicit sealed intent.", "replace_all_intent_required", { index });
      }
      if (occurrence !== "all" && operation.intent !== undefined) {
        fail("replace_all intent is only valid for an all-occurrence replacement.", "replace_all_intent_mismatch", { index });
      }
      totalTextBytes += byteLength(operation.search) + byteLength(operation.replacement);
      return {
        op: "replace_literal",
        search: operation.search,
        replacement: operation.replacement,
        occurrence,
        ...(operation.intent === "replace_all" ? { intent: "replace_all" as const } : {}),
      };
    }
    if (operation.op === "complete_task") {
      assertString(operation.text, "text");
      assertOperationText(operation.text, "text");
      if (operation.text.trim().length === 0 || /[\r\n]/u.test(operation.text)) {
        fail("A task is named by the text of its one line.", "task_text_invalid", { index });
      }
      if (operation.done !== undefined && typeof operation.done !== "boolean" ||
          operation.line !== undefined && (!Number.isSafeInteger(operation.line) || (operation.line as number) < 1)) {
        fail("The task operation is invalid.", "text_patch_operation_invalid", { index });
      }
      totalTextBytes += byteLength(operation.text);
      return {
        op: "complete_task",
        text: operation.text,
        done: operation.done !== false,
        ...(operation.line === undefined ? {} : { line: operation.line as number }),
      };
    }
    fail("The requested text patch operation is not supported.", "text_patch_operation_unsupported", { index });
  });

  if (totalTextBytes > MAX_TOTAL_OPERATION_TEXT_BYTES) {
    fail("Combined text patch values exceed the P4 compiler size limit.", "text_patch_total_too_large", {
      maxBytes: MAX_TOTAL_OPERATION_TEXT_BYTES,
    });
  }
  return canonical;
}

type TaskLine = {
  start: number;
  end: number;
  normalizedText: string;
  commonMarkReal: boolean;
  operonReal: boolean;
};

type SourceEdit = {
  start: number;
  end: number;
  replacement: string;
};

type CommonMarkFence = {
  marker: "`" | "~";
  length: number;
};

function commonMarkFenceOpen(line: string): CommonMarkFence | undefined {
  const opening = COMMONMARK_FENCE_OPEN.exec(line);
  if (!opening) return undefined;
  const marker = opening[1][0] as CommonMarkFence["marker"];
  // CommonMark rejects a backtick-fence opener whose info string itself has a backtick.
  if (marker === "`" && opening[2].includes("`")) return undefined;
  return { marker, length: opening[1].length };
}

function isCommonMarkFenceClose(line: string, fence: CommonMarkFence): boolean {
  return new RegExp(
    `^ {0,3}${fence.marker === "`" ? "`" : "~"}{${fence.length},}[\\t ]*$`,
    "u",
  ).test(line);
}

function isOperonFenceDelimiter(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.startsWith("```") || trimmed.startsWith("~~~");
}

function taskLines(body: string): TaskLine[] {
  const ranges: TaskLine[] = [];
  let cursor = 0;
  let commonMarkFence: CommonMarkFence | undefined;
  let operonFence = false;
  while (cursor < body.length) {
    const newline = body.indexOf("\n", cursor);
    const endWithEol = newline === -1 ? body.length : newline + 1;
    const raw = body.slice(cursor, newline === -1 ? body.length : newline);
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    // P4 protects any task real under CommonMark-like parsing OR Operon's toggle parser.
    // Model-specific states are part of identity, so a fence edit cannot reclassify one model.
    const commonMarkReal = !commonMarkFence;
    const operonReal = !operonFence;
    if ((commonMarkReal || operonReal) && TASK_LINE.test(line)) {
      ranges.push({
        start: cursor,
        end: endWithEol,
        normalizedText: line.replace(/\r$/u, ""),
        commonMarkReal,
        operonReal,
      });
    }
    if (commonMarkFence) {
      if (isCommonMarkFenceClose(line, commonMarkFence)) commonMarkFence = undefined;
    } else {
      commonMarkFence = commonMarkFenceOpen(line);
    }
    if (isOperonFenceDelimiter(line)) operonFence = !operonFence;
    cursor = endWithEol;
  }
  return ranges;
}

function taskLineRanges(body: string): Array<{ start: number; end: number }> {
  return taskLines(body).map(({ start, end }) => ({ start, end }));
}

function mappedTaskStart(start: number, edits: SourceEdit[]): number {
  return edits.reduce((mappedStart, edit) => {
    if (edit.end <= start) {
      return mappedStart + edit.replacement.length - (edit.end - edit.start);
    }
    return mappedStart;
  }, start);
}

function assertSourceEditsDoNotOverlapTasks(body: string, edits: SourceEdit[]): void {
  for (const edit of edits) {
    for (const task of taskLineRanges(body)) {
      const insertionInsideTask =
        edit.start === edit.end && edit.start > task.start && edit.start < task.end;
      const rangeOverlapsTask =
        edit.start !== edit.end && edit.start < task.end && edit.end > task.start;
      if (insertionInsideTask || rangeOverlapsTask) {
        fail("P4 refuses to touch a Markdown task or Operon task line.", "task_line_touched");
      }
    }
  }
}

function assertTaskIdentityPreserved(
  beforeBody: string,
  afterBody: string,
  edits: SourceEdit[],
): void {
  const before = taskLines(beforeBody);
  assertSourceEditsDoNotOverlapTasks(beforeBody, edits);
  const after = taskLines(afterBody);
  if (before.length !== after.length) {
    fail("P4 refuses to change the parsed Markdown task lines.", "task_line_touched");
  }
  for (const [index, task] of before.entries()) {
    const mappedStart = mappedTaskStart(task.start, edits);
    const nextTask = after[index];
    if (
      nextTask.start !== mappedStart ||
      nextTask.normalizedText !== task.normalizedText ||
      nextTask.commonMarkReal !== task.commonMarkReal ||
      nextTask.operonReal !== task.operonReal
    ) {
      fail("P4 refuses to reclassify or reorder parsed Markdown task lines.", "task_line_touched");
    }
  }
}

function assertNoTaskRange(body: string, start: number, end: number): void {
  for (const task of taskLineRanges(body)) {
    if (start === end) {
      const insideTask = start >= task.start && start < task.end;
      const terminalTaskBoundary = task.end === body.length && start === task.end;
      if (insideTask || terminalTaskBoundary) {
        fail("P4 refuses to touch a Markdown task or Operon task line.", "task_line_touched");
      }
      continue;
    }
    if (start < task.end && end > task.start) {
      fail("P4 refuses to touch a Markdown task or Operon task line.", "task_line_touched");
    }
  }
}

function bodyStartsWithTaskLine(body: string): boolean {
  return taskLineRanges(body).some((range) => range.start === 0);
}

function bodyEndsWithTaskLine(body: string): boolean {
  return (
    !body.endsWith("\n") &&
    taskLineRanges(body).some((range) => range.end === body.length)
  );
}

function occurrences(body: string, search: string): number[] {
  const offsets: number[] = [];
  let start = 0;
  while (start <= body.length - search.length) {
    const offset = body.indexOf(search, start);
    if (offset === -1) break;
    offsets.push(offset);
    start = offset + search.length;
  }
  return offsets;
}

type NamedTask = {
  start: number;
  raw: string;
  /** 1-based line in the note file. */
  line: number;
  heading: string | null;
  ticked: boolean;
  text: string;
  hidden: boolean;
};

/** Every checkbox line of the note. One that Obsidian shows as code, a comment, a formula or HTML is hidden. */
function namedTasks(body: string, firstLine: number): NamedTask[] {
  const hidden = hiddenSpans(body);
  const tasks: NamedTask[] = [];
  let heading: string | null = null;
  let start = 0, next = 0;
  for (const [index, rawLine] of body.split("\n").entries()) {
    const raw = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const item = parseTaskItem(raw);
    const title = item ? null : /^ {0,3}#{1,6}[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/u.exec(raw);
    if (item || title) {
      const at = start + raw.search(/[^\s>]/u);
      while (hidden.length > next && hidden[next].end <= at) next++;
      const isHidden = next < hidden.length && hidden[next].start <= at;
      if (title && !isHidden) heading = title[1];
      if (item) tasks.push({ start, raw, line: firstLine + index, heading, ticked: isTickedStatus(item.status), text: item.text, hidden: isHidden });
    }
    start += rawLine.length + 1;
  }
  return tasks;
}

const MAX_TASK_CANDIDATES = 20;

function findTask(
  tasks: NamedTask[],
  operation: Extract<TextPatchOperation, { op: "complete_task" }>,
  frontmatter: string,
): NamedTask {
  // The whole line may have been copied from the note, checkbox included.
  const wanted = parseTaskItem(operation.text.trim())?.text ?? operation.text.trim();
  const shown = tasks.filter((task) => !task.hidden);
  const same = shown.filter((task) => task.text === wanted || bareTaskText(task.text) === wanted);
  let found = same.length > 0 ? same : shown.filter((task) => task.text.includes(wanted));
  if (operation.line !== undefined) found = found.filter((task) => task.line === operation.line);
  // Earlier occurrences of a repeated task keep its words: the one left to change is meant.
  const toChange = same.length > 0 ? found.filter((task) => task.ticked !== operation.done) : found;
  if (toChange.length > 0) found = toChange;
  if (found.length === 0) {
    if (/^["']?operonId["']?[ \t]*:/mu.test(frontmatter)) {
      fail("This note is an Operon task.", "operon_task_refused");
    }
    if (tasks.some((task) => task.hidden && task.text.includes(wanted) && (operation.line ?? task.line) === task.line)) {
      fail("Obsidian shows no checkbox at this place.", "task_not_shown");
    }
    fail("No task of this note has this text.", "task_not_found");
  }
  if (found.length > 1 && toChange.length === 0) fail("The task is already in this state.", "task_already_in_state");
  if (found.length > 1) {
    fail("Several tasks have this text.", "task_ambiguous", {
      taskCandidates: found.slice(0, MAX_TASK_CANDIDATES).map(({ line, heading, ticked }) => ({
        line, heading: heading === null ? null : Array.from(heading).slice(0, 200).join(""), ticked,
      })),
      taskCandidateCount: found.length,
    });
  }
  if (isOperonTaskLine(found[0].raw)) fail("This line is an Operon task.", "operon_task_refused");
  return found[0];
}

function patchDigest(operations: TextPatchOperation[]): string {
  return sha256(JSON.stringify({ operations }));
}

/** Compiles operations that tick no task. */
export function compileTextPatch(
  content: string,
  operations: TextPatchOperation[],
  path?: string,
): CompiledTextPatch {
  const step = compileSteps(content, operations, path).next();
  if (!step.done) fail("Ticking a task needs the vault.", "task_requires_obsidian");
  return step.value;
}

/** Compiles any operation. `toggle` gives the lines that replace a task line; nothing is written. */
export async function compileTextPatchWithTasks(
  content: string,
  operations: TextPatchOperation[],
  path: string | undefined,
  toggle: (request: TaskToggleRequest) => Promise<string[]>,
): Promise<CompiledTextPatch> {
  const steps = compileSteps(content, operations, path);
  let step = steps.next();
  while (!step.done) step = steps.next(await toggle(step.value));
  return step.value;
}

function* compileSteps(
  content: string,
  operations: TextPatchOperation[],
  path?: string,
): Generator<TaskToggleRequest, CompiledTextPatch, string[]> {
  validatePath(path);
  const markdown = parseMarkdown(content);
  const canonicalOperations = canonicalizeOperations(operations);
  let body = markdown.body;
  const authorizedRanges: TextPatchAuthorizedRange[] = [];
  const noteLineEnding = detectLineEnding(content);
  // An agent reads a note and sends its lines back with plain line feeds. In a note whose every line ends with CRLF,
  // what it sends is read in the note's own line endings: a search finds its lines, and no write mixes the note.
  const inNoteLineEnding = (text: string) => noteLineEnding === "crlf" ? text.replace(/\r?\n/gu, "\r\n") : text;
  const taskChanges: TaskChange[] = [];
  // Tasks are named as in the note that was read. Each step says where they are now.
  let tasks: NamedTask[] | undefined;
  const moveTasks = (edits: SourceEdit[]) => {
    tasks = tasks?.map((task) => ({ ...task, start: mappedTaskStart(task.start, edits) }));
  };
  if (canonicalOperations.some((operation) => operation.op === "complete_task")) {
    tasks = namedTasks(markdown.body, (markdown.frontmatter.match(/\n/gu) ?? []).length + 1);
  }

  for (const [operationIndex, operation] of canonicalOperations.entries()) {
    const stepBeforeBody = body;
    const stepBeforeBodySha256 = sha256(body);
    if (operation.op === "complete_task") {
      const task = findTask(tasks!, operation, markdown.frontmatter);
      const lines = yield { line: task.raw, done: operation.done !== false };
      if (lines.length > 2 || lines.some((line) => /[\r\n]/u.test(line) || !TASK_LINE.test(line))) {
        fail("The Tasks plugin returned something else than tasks.", "tasks_plugin_unusable");
      }
      const start = task.start;
      let end = start + task.raw.length;
      const eol = /^\r?\n/u.exec(body.slice(end, end + 2))?.[0];
      const replacement = lines.join(eol ?? (body.includes("\r\n") ? "\r\n" : "\n"));
      // A deleted task leaves no empty line.
      if (lines.length === 0 && eol) end += eol.length;
      const before = body.slice(start, end);
      body = body.slice(0, start) + replacement + body.slice(end);
      tasks = tasks!.filter((candidate) => candidate !== task);
      moveTasks([{ start, end, replacement }]);
      taskChanges.push({ operationIndex, line: task.line, before: task.raw, after: lines });
      authorizedRanges.push({
        operationIndex,
        coordinateSpace: "operation-input-content",
        op: operation.op,
        start: markdown.bodyStart + start,
        end: markdown.bodyStart + end,
        beforeSha256: sha256(before),
        afterSha256: sha256(replacement),
        stepBeforeBodySha256,
        stepAfterBodySha256: sha256(body),
      });
      continue;
    }
    if (operation.op === "append_body") {
      const text = inNoteLineEnding(operation.text);
      if (
        bodyEndsWithTaskLine(body) &&
        !text.startsWith("\n") &&
        !text.startsWith("\r\n")
      ) {
        fail("P4 refuses to extend a Markdown task or Operon task line.", "task_line_touched");
      }
      const start = markdown.bodyStart + body.length;
      const candidate = body + text;
      if (
        !text.startsWith("\n") &&
        !text.startsWith("\r\n")
      ) {
        assertNoTaskRange(candidate, body.length, body.length);
      }
      assertTaskIdentityPreserved(body, candidate, [{
        start: body.length,
        end: body.length,
        replacement: text,
      }]);
      body = candidate;
      authorizedRanges.push({
        operationIndex,
        coordinateSpace: "operation-input-content",
        op: operation.op,
        start,
        end: start,
        beforeSha256: sha256(""),
        afterSha256: sha256(text),
        stepBeforeBodySha256,
        stepAfterBodySha256: sha256(body),
      });
      continue;
    }

    if (operation.op === "prepend_body") {
      const text = inNoteLineEnding(operation.text);
      if (
        bodyStartsWithTaskLine(body) &&
        !text.endsWith("\n")
      ) {
        fail("P4 refuses to extend a Markdown task or Operon task line.", "task_line_touched");
      }
      const candidate = text + body;
      if (!text.endsWith("\n")) {
        assertNoTaskRange(candidate, text.length, text.length);
      }
      assertTaskIdentityPreserved(body, candidate, [{
        start: 0,
        end: 0,
        replacement: text,
      }]);
      moveTasks([{ start: 0, end: 0, replacement: text }]);
      body = candidate;
      authorizedRanges.push({
        operationIndex,
        coordinateSpace: "operation-input-content",
        op: operation.op,
        start: markdown.bodyStart,
        end: markdown.bodyStart,
        beforeSha256: sha256(""),
        afterSha256: sha256(text),
        stepBeforeBodySha256,
        stepAfterBodySha256: sha256(body),
      });
      continue;
    }

    const search = inNoteLineEnding(operation.search);
    const replacement = inNoteLineEnding(operation.replacement);
    const matches = occurrences(body, search);
    if (matches.length === 0) {
      fail("The literal replacement target was not found in the note body.", "literal_not_found");
    }
    if (operation.occurrence !== "all" && matches.length !== 1) {
      fail("The literal replacement target must occur exactly once by default.", "literal_not_unique", {
        occurrenceCount: matches.length,
      });
    }
    const selected = operation.occurrence === "all" ? matches : [matches[0]];
    if (authorizedRanges.length + selected.length > MAX_AUTHORIZED_RANGES) {
      fail(
        "The text patch expands to too many authorized source ranges.",
        "too_many_authorized_ranges",
        { maxAuthorizedRanges: MAX_AUTHORIZED_RANGES },
      );
    }
    for (const start of selected) {
      assertNoTaskRange(body, start, start + search.length);
    }
    const sourceEdits = selected.map((start) => ({
      start,
      end: start + search.length,
      replacement: replacement,
    }));
    const stepRanges = selected.map((start) => ({
      operationIndex,
      coordinateSpace: "operation-input-content" as const,
      op: operation.op,
      start: markdown.bodyStart + start,
      end: markdown.bodyStart + start + search.length,
      beforeSha256: sha256(search),
      afterSha256: sha256(replacement),
      occurrenceCount: operation.occurrence === "all" ? matches.length : undefined,
    }));
    for (const start of [...selected].sort((left, right) => right - left)) {
      const candidate =
        body.slice(0, start) +
        replacement +
        body.slice(start + search.length);
      if (replacement.length > 0) {
        assertNoTaskRange(
          candidate,
          start,
          start + replacement.length,
        );
      }
      body = candidate;
    }
    assertTaskIdentityPreserved(stepBeforeBody, body, sourceEdits);
    moveTasks(sourceEdits);
    const stepAfterBodySha256 = sha256(body);
    authorizedRanges.push(
      ...stepRanges.map((range) => ({
        ...range,
        stepBeforeBodySha256,
        stepAfterBodySha256,
      })),
    );
  }

  const nextContent = markdown.frontmatter + body;
  assertSupportedMarkdownEnvelope(nextContent, content.startsWith("\uFEFF"));
  const beforeFrontmatterSha256 = sha256(markdown.frontmatter);
  let nextMarkdown: ParsedMarkdown;
  try {
    // Reparse structure without path/type admission; existing and resulting
    // Markdown notes may both contain zero bytes.
    nextMarkdown = parseMarkdownStructure(nextContent);
  } catch {
    fail("P4 cannot alter Markdown frontmatter.", "frontmatter_touched");
  }
  const afterFrontmatterSha256 = sha256(nextMarkdown.frontmatter);
  if (
    nextMarkdown.bodyStart !== markdown.bodyStart ||
    nextMarkdown.frontmatter !== markdown.frontmatter ||
    beforeFrontmatterSha256 !== afterFrontmatterSha256
  ) {
    fail("P4 cannot alter Markdown frontmatter.", "frontmatter_touched");
  }

  return {
    operations: canonicalOperations,
    nextContent,
    taskChanges,
    proof: {
      contractVersion: 1,
      compilerVersion: 1,
      sourcePreservation: "byte-identical-outside-authorized-body-ranges",
      lineEnding: noteLineEnding,
      patchDigest: patchDigest(canonicalOperations),
      operationCount: canonicalOperations.length,
      authorizedRanges,
      beforeContentSha256: sha256(content),
      nextContentSha256: sha256(nextContent),
      beforeFrontmatterSha256,
      afterFrontmatterSha256,
      beforeBodySha256: sha256(markdown.body),
      afterBodySha256: sha256(body),
      preservedFrontmatterSha256: beforeFrontmatterSha256,
    },
  };
}
