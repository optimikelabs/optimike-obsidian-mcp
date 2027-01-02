/**
 * Closed, content-free refusal codes of the governed text patch compiler that
 * may reach MCP clients. Without them every compiler refusal arrived as a bare
 * "The request could not be validated." (06/11/2026: a replace_literal on a
 * "- [ ]" line, read by the agent as a malformed plan). Values are literal
 * codes from textPatchCompiler.ts; the sealed text itself is never echoed.
 */
export const TEXT_PATCH_REFUSAL_MESSAGES = {
  task_line_touched:
    "Text patches never create, edit, reorder or extend a Markdown task line (- [ ] …) or an Operon task line. To tick or untick an ordinary task, use the operation complete_task. Complete an Operon task with operon_transition_task. Otherwise patch only the surrounding text.",
  operon_task_refused:
    "This is an Operon task: only Operon changes it. Use operon_transition_task (find it with operon_find_tasks).",
  task_text_invalid: "complete_task needs the text of one task, on one line.",
  task_not_found:
    "No task of this note has this text (and this line, if given). Re-read the note with obsidian_read_note and copy the text of the task.",
  task_not_shown:
    "The task with this text is where Obsidian shows no checkbox: in code, in a comment (%%…%% or HTML), in a formula or in an HTML block, or indented so far that it reads as code. Nothing was changed. If it is a real task, ask the person to correct its place or its indentation.",
  task_ambiguous:
    "Several tasks of this note have this text. taskCandidates gives the line and section title of each one. Pass line to choose; ask the person when the request does not say which one.",
  task_already_in_state:
    "The task already has the requested state (or, with done=false, it is not ticked). Nothing was changed.",
  task_never_done:
    "In the settings of the Tasks plugin, no number of clicks on this status leads to done. Nothing was changed. Ask the vault owner to check the statuses of the plugin.",
  tasks_plugin_required:
    "This task uses fields of the Tasks plugin (recurrence, dates, priority…), which is not active in Obsidian. Ticking it without the plugin could lose the next occurrence. Ask the vault owner to enable Tasks.",
  tasks_plugin_unusable:
    "The Tasks plugin is active, but it cannot tick this task for the server: it is too old, still loading, or gave an unexpected result. Nothing was changed. Ask the vault owner to update Tasks and to open the vault again.",
  task_requires_obsidian:
    "Without Obsidian open, only a plain task is ticked: [ ] or [x], without Tasks plugin fields, in a vault where that plugin is not enabled. Open this vault in Obsidian, then plan again.",
  task_toggle_bridge_upgrade_required:
    "The Atomic Write Bridge of this vault is too old to tick a task. Ask the vault owner to update it with the version shipped with this server.",
  literal_not_found:
    "The search text does not occur in the note body (frontmatter is excluded). Re-read the note with obsidian_read_note and copy the exact text, including spaces and accents.",
  literal_not_unique:
    "The search text occurs more than once in the body. Add surrounding text to make it unique, or set occurrence=all with intent=replace_all to replace every occurrence.",
  frontmatter_touched:
    "Body operations cannot change the frontmatter. Use frontmatterOperations in the same plan instead.",
  replace_all_intent_required:
    "Replacing every occurrence requires occurrence=all together with intent=replace_all.",
  replace_all_intent_mismatch:
    "intent=replace_all is only valid with occurrence=all.",
  literal_occurrence_invalid: "occurrence must be unique or all.",
  literal_intent_invalid: "intent must be replace_all when present.",
  empty_literal_search: "replace_literal needs a non-empty search text.",
  empty_patch_text: "append_body and prepend_body need a non-empty text.",
  regex_unsupported:
    "Text patches match literal text only; regular expressions are not supported.",
  too_many_authorized_ranges:
    "This plan would change too many separate ranges. Split it into several smaller plans.",
  markdown_note_missing:
    "The note does not exist. Create it with obsidian_note_create_plan instead.",
  markdown_path_invalid:
    "The target must be an existing vault-relative .md path.",
  markdown_note_too_large:
    "The note exceeds the text patch size limit. Use obsidian_note_replace_plan for this note.",
  // Also raised by the governed note replace runtime: keep these neutral.
  markdown_bom_unsupported:
    "This write would add a UTF-8 byte order mark. Use the existing note’s encoding and omit the new mark.",
  markdown_line_ending_unsupported:
    "The note uses bare carriage-return line endings, which governed writes do not support. Ask the vault owner to normalize them.",
} as const;

export type TextPatchRefusalCode = keyof typeof TEXT_PATCH_REFUSAL_MESSAGES;

/**
 * The same refusals for a client that does not have a tool named above. An AI
 * sent to a tool it does not have stops, even with the right change in hand.
 */
const WITHOUT_TOOLS: Partial<Record<TextPatchRefusalCode, { message: string; askPerson?: true }>> = {
  task_line_touched: {
    message: "Text patches never create, edit, reorder or extend a Markdown task line (- [ ] …) or an Operon task line. To tick or untick an ordinary task, use the operation complete_task. For any other change of a task line, give the person the line to put in the note. Otherwise patch only the surrounding text.",
  },
  operon_task_refused: {
    message: "This is an Operon task: only Operon changes it, and its tools are not in the tool profile of this server. Nothing was changed. Ask the person to complete it in Obsidian, or to set MCP_TOOL_PROFILE to tasks.",
    askPerson: true,
  },
  task_not_found: {
    message: "No task of this note has this text (and this line, if given). Copy the text of the task from the current note.",
  },
  literal_not_found: {
    message: "The search text does not occur in the note body (frontmatter is excluded). Copy the exact text from the current note, including spaces and accents.",
  },
  markdown_note_missing: {
    message: "The note does not exist. A text patch only changes an existing note: check the path, or ask the person to create the note.",
    askPerson: true,
  },
  markdown_note_too_large: {
    message: "The note exceeds the text patch size limit. Nothing was changed. Ask the person to change it in Obsidian.",
    askPerson: true,
  },
};

/** The other wording, only when the usual one names a tool that is not listed. */
export function textPatchRefusalWithoutTools(code: TextPatchRefusalCode, isListed: (tool: string) => boolean) {
  const named = TEXT_PATCH_REFUSAL_MESSAGES[code].match(/\b(?:obsidian|operon|bases)_[a-z_]+/gu) ?? [];
  return named.every(isListed) ? undefined : WITHOUT_TOOLS[code];
}

export const TEXT_PATCH_REFUSAL_CODES = Object.freeze(
  Object.keys(TEXT_PATCH_REFUSAL_MESSAGES) as TextPatchRefusalCode[],
);

export function isTextPatchRefusalCode(
  value: unknown,
): value is TextPatchRefusalCode {
  return (
    typeof value === "string" &&
    Object.prototype.hasOwnProperty.call(TEXT_PATCH_REFUSAL_MESSAGES, value)
  );
}

export type PublicTaskCandidates = Array<{ line: number; heading: string | null; ticked: boolean }>;

/** Exactly the shape the compiler builds; anything else is dropped. */
export function isPublicTaskCandidates(value: unknown): value is PublicTaskCandidates {
  return Array.isArray(value) && value.length <= 20 && value.every((item) =>
    item && typeof item === "object" && Object.keys(item).sort().join() === "heading,line,ticked" &&
    Number.isSafeInteger(item.line) && item.line > 0 && typeof item.ticked === "boolean" &&
    (item.heading === null || (typeof item.heading === "string" && item.heading.length <= 400)));
}
