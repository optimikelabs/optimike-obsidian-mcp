import { createHash } from "node:crypto";
import { posix } from "node:path";
import { isMap, isScalar, parseDocument } from "yaml";
import type { z } from "zod/v3";
import { unsupportedStoredScheduleValue, type ScheduleValueField } from "./filesystemScheduleValues.js";
import {
  OperonSemanticConfigurationSchema, resolveOperonPriorityStableId,
  type OperonTask, type OperonFieldValue,
} from "./contract.js";

export type FilesystemConfiguration = z.infer<typeof OperonSemanticConfigurationSchema>;
type RecordValue = Record<string, unknown>;
export const object = (value: unknown): RecordValue =>
  value && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : {};
const array = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const str = (value: unknown) => typeof value === "string" ? value : null;
const strings = (value: unknown) => array(value).filter((v): v is string => typeof v === "string");

const listKeys = ("blocking blockedBy assignees contexts reminderDatetimes reminderRules trackers related links taskGallery").split(" ");
const builtInKeys = ("operonId status taskType priority dateDue dateScheduled dateStarted datetimeCreated dateCompleted dateCancelled datetimeStart datetimeEnd estimate duration totalEstimate totalDuration repeat repeatSeriesId repeatOccurrenceDate datetimeRepeatEnd parentTask progress directSubtaskCount directDoneSubtaskCount directOpenSubtaskCount treeDescendantCount treeDoneDescendantCount treeOpenDescendantCount timezone activeTracker taskIcon taskColor note location taskImage fileTaskDisplayTitle datetimeModified").split(" ");
const managed = new Set([...builtInKeys, ...listKeys]);
export const digest = (value: string) => createHash("sha256").update(value).digest("hex");

// Operon 4.6 Developer API V1 virtual fields are emitted before stored mappings.
const virtualFields = [
  ["description", "Description", "text"], ["checkbox", "Checkbox", "checkbox"], ["tags", "Tags", "list"],
  ["representation", "Representation", "text"], ["locator", "Source locator", "text"],
  ["pinned", "Pinned", "checkbox"], ["related", "Related", "list"],
] as const;
const displayTitleField = "fileTaskDisplayTitle";
const yamlDisplayTitleConfigurations = new WeakSet<FilesystemConfiguration>();
const reservedCustomKeys = new Set(["reminderdatetimes", "reminderrules"]);

export function projectFilesystemConfiguration(data: RecordValue): FilesystemConfiguration {
  const packaged = data.schemaVersion === 2 || data.schemaVersion === 3;
  const taxonomy = object(data.taxonomy);
  const pipelines = object(taxonomy.pipelines);
  const priorities = object(taxonomy.priorities);
  const keys = object(taxonomy.keyMappings);
  const filters = object(object(data.policies).filters ?? object(data.views).filters);
  const settings = packaged ? {
    ...object(data.settings), ...object(object(data.ui).taskCreationProfile),
    ...object(object(data.automation).taskAutomationPolicy),
  } : data;
  const language = str(settings.language) ?? "unknown";
  const s = (key: string) => str(settings[key]) ?? "";
  const b = (key: string) => settings[key] === true;
  const n = (key: string) => typeof settings[key] === "number" && Number.isFinite(settings[key]) ? Math.max(0, settings[key]) : 0;
  const rawFilters = packaged
    ? strings(filters.filterIds).map(id => object(filters.itemsById)[id])
    : array(data.filterSets);
  const configuration = OperonSemanticConfigurationSchema.parse({
    language,
    workflow: {
      language, defaultPipelineName: str((packaged ? pipelines : settings).defaultPipelineName),
      pipelines: array((packaged ? pipelines : settings).pipelines).map(raw => {
        const p = object(raw);
        return {
          id: str(p.id), name: p.name, description: str(p.description),
          statuses: array(p.statuses).map(rawStatus => {
            const st = object(rawStatus);
            return {
              id: str(st.id), label: st.label, value: [p.name, st.label].join("."),
              isFinished: st.isFinished === true, isCancelled: st.isCancelled === true,
              isScheduledTarget: st.isScheduledTarget === true, isTrackingTarget: st.isTrackingTarget === true,
            };
          }),
        };
      }),
    },
    priorities: {
      defaultPriority: str((packaged ? priorities : settings).defaultPriority),
      items: array((packaged ? priorities : settings).priorities).map(raw => {
        const p = object(raw);
        return { id: str(p.id), label: p.label, color: str(p.color), description: str(p.description) };
      }),
    },
    keys: (packaged ? [...array(keys.system), ...array(keys.custom)] : array(data.keyMappings)).map(raw => {
      const k = object(raw);
      return {
        canonicalKey: k.canonicalKey, visiblePropertyName: k.visiblePropertyName,
        type: str(k.type), sync: str(k.sync), enabled: k.enabled !== false,
        isSystem: k.isSystem === true || (k.canonicalKey === displayTitleField && k.isSystem !== false),
        isInternal: k.isSystem === false && reservedCustomKeys.has(str(k.canonicalKey)?.toLowerCase() ?? ""),
      };
    }),
    creation: {
      fileTasksFolder: s("fileTasksFolder"), inlineTaskSaveMode: s("inlineTaskSaveMode"),
      inlineTaskUseDailyNote: b("inlineTaskUseDailyNote"), inlineTaskTargetFile: s("inlineTaskTargetFile"),
      inlineTaskHeading: s("inlineTaskHeading") || s("inlineTaskSpecificFileHeading"),
      inlineTaskDailyNoteAddStartDate: b("inlineTaskDailyNoteAddStartDate"),
      inlineTaskDailyNoteAddScheduledDate: b("inlineTaskDailyNoteAddScheduledDate"),
      taskCreatorDefaultToFileTask: b("taskCreatorDefaultToFileTask"),
      taskCreatorDefaultFileTemplateId: str(settings.taskCreatorDefaultFileTemplateId),
      fileTaskTemplateFolder: s("fileTaskTemplateFolder"),
      fileTaskParentInlineTargetMode: s("fileTaskParentInlineTargetMode"),
      fileTaskParentFileTargetMode: s("fileTaskParentFileTargetMode"),
      availableFileTaskTemplates: [],
    },
    automation: {
      autoCompleteParentWhenAllChildrenTerminal: b("autoCompleteParentWhenAllChildrenTerminal"),
      cascadeCancelToDescendants: b("cascadeCancelToDescendants"),
      fileTaskAutoArchiveEnabled: b("fileTaskAutoArchiveEnabled"),
      fileTaskArchiveFolder: s("fileTaskArchiveFolder"),
      fileTaskArchiveDelaySeconds: n("fileTaskArchiveDelaySeconds"),
      fileTaskArchiveOnlyFromFileTasksFolder: b("fileTaskArchiveOnlyFromFileTasksFolder"),
      fileRepeatDestination: s("fileRepeatDestination"), fileRepeatCustomFolder: s("fileRepeatCustomFolder"),
    },
    indexing: {
      excludedFolders: strings(settings.excludedFolders).sort(),
      fullReindexOnStartup: b("fullReindexOnStartup"), indexEventDebounceMs: n("indexEventDebounceMs"),
    },
    docs: { folder: s("operonDocsFolder"), autoUpdateEnabled: b("operonDocsAutoUpdateEnabled") },
    views: { filters: rawFilters.filter(Boolean).map(raw => {
      const f = object(raw);
      const { rootGroup, matchLogic, conditions, sorts, sortBy, sortOrder, groupBy, groupOrder } = f;
      return {
        id: f.id, name: f.name, icon: str(f.icon),
        definition: { rootGroup, matchLogic, conditions, sorts, sortBy, sortOrder, groupBy, groupOrder,
          subgroupBy: f.subgroupBy, subgroupOrder: f.subgroupOrder },
      };
    }) },
  });
  const { defaultPriority, items } = configuration.priorities;
  configuration.priorities.defaultPriority = resolveOperonPriorityStableId(defaultPriority, items) ?? defaultPriority;
  // Only actual Operon mappings can reserve a display title property.
  if (hasYamlDisplayTitle(configuration.keys)) yamlDisplayTitleConfigurations.add(configuration);
  for (const [canonicalKey, visiblePropertyName, type] of [...virtualFields].reverse()) {
    if (configuration.keys.some(key => key.canonicalKey === canonicalKey)) continue;
    configuration.keys.unshift({ canonicalKey, visiblePropertyName, type, enabled: true, isSystem: true, isInternal: false, sync: null });
  }
  const workflows = configuration.workflow.pipelines;
  const minimalLabel = language === "fr" ? "Tâche-fichier minimale" : "Minimal File Task";
  configuration.creation.availableFileTaskTemplates = workflows.flatMap(pipeline => {
    const id = pipeline.id?.trim();
    const initial = pipeline.statuses[0];
    if (!id || !initial?.id || !pipeline.name.trim() || pipeline.name.includes(".") || !initial.label.trim() ||
        workflows.filter(other => other.id?.trim() === id || other.name === pipeline.name).length !== 1 ||
        pipeline.statuses.filter(status => status.id === initial.id || status.value === initial.value).length !== 1) return [];
    return [{
      id: "builtin-minimal-file-task-template:" + id, name: minimalLabel + " — " + pipeline.name,
      kind: "builtin-pipeline-minimal", pipelineId: id, path: null, description: null,
    }];
  });
  return configuration;
}

const storedScalar = (value: unknown): string | null =>
  typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? String(value) : null;
const scalar = (value: unknown): string | null => storedScalar(value)?.trim() || null;

export function splitOperonList(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(item => scalar(item) ?? []);
  if (typeof value !== "string") return [];
  return value.split(/(?<!\\);/u).map(item => item.replace(/\\;/gu, ";").trim()).filter(Boolean);
}

type StoredTask = {
  id: string; description: string; line: number | null;
  fields: Record<string, OperonFieldValue>; tags: string[];
  unsupportedScheduleFields: ReadonlySet<ScheduleValueField>;
  hiddenFields?: ReadonlySet<string>;
  checkbox?: OperonTask["checkbox"]; properties?: RecordValue;
};

const storedCounters = new Set(builtInKeys.filter(key => key === "progress" || /(?:Subtask|Descendant)Count$/u.test(key)));

// Desktop projects recurrence separately and omits stored graph counters,
// runtime tracker/duration/estimate aggregates, internal reminders and timezone.
const nonPublicTaskFields = new Set([
  ...storedCounters,
  "repeat", "repeatSeriesId", "repeatOccurrenceDate", "datetimeRepeatEnd",
  "duration", "totalDuration", "totalEstimate", "activeTracker", "trackers",
  "reminderDatetimes", "reminderRules", "timezone",
]);

export const internalStoredFields = new WeakMap<OperonTask["fields"], ReadonlySet<string>>();
// Keep stored values for the native filter contract without exposing them as DTO fields.
export const storedPriorities = new WeakMap<OperonTask["fields"], string>();
export const filesystemDateSources = new WeakMap<OperonTask["fields"], ReadonlySet<string>>();
const projectedTasks = new WeakMap<OperonTask, OperonTask>();

// The Bridge writes no field whose value is an empty string or an empty list.
const emptyFieldValue = (value: unknown) => value === "" || (Array.isArray(value) && value.length === 0);

/** The task as the Bridge exposes it: without internal stored keys or empty values. */
export function filesystemTaskForRead(task: OperonTask): OperonTask {
  const cached = projectedTasks.get(task);
  if (cached) return cached;
  const hidden = internalStoredFields.get(task.fields);
  const fields = Object.fromEntries(
    Object.entries(task.fields).filter(([key, value]) =>
      (hidden ? !hidden.has(key) : !nonPublicTaskFields.has(key)) && !emptyFieldValue(value)),
  );
  for (const map of [storedPriorities, filesystemDateSources, internalStoredFields] as const) {
    const value = map.get(task.fields);
    if (value !== undefined) (map as WeakMap<OperonTask["fields"], unknown>).set(fields, value);
  }
  const projected = { ...task, fields };
  projectedTasks.set(task, projected);
  return projected;
}

const runtimeFields = new Set(["activeTracker", "duration", "totalDuration", "totalEstimate",
  "locator", "representation", "pinned", "checkbox"]);

export function supportsFilesystemField(field: string, configuration: FilesystemConfiguration): boolean {
  if (field.startsWith("_") || runtimeFields.has(field)) return false;
  const custom = configuration.keys.find(key => key.canonicalKey === field && !key.isSystem);
  if (custom) return custom.enabled && !custom.isInternal;
  // Internal stored keys are absent from the projected fields. A filter on
  // them is refused rather than answered with an empty result.
  if (nonPublicTaskFields.has(field)) return false;
  const mapping = configuration.keys.find(key => key.canonicalKey === field);
  if (mapping) return mapping.enabled && !mapping.isInternal;
  return managed.has(field) || field === "description" || field === "tags";
}

function decodeInlineValue(input: string, note: boolean): string {
  return input.replace(/\\\\|\\u000a|\\n|\\[{};]/giu, escape => {
    if (escape.toLowerCase() === "\\u000a" || (note && escape === "\\n")) return "\n";
    return escape.toLowerCase() === "\\n" ? escape : escape.slice(1);
  });
}

function splitInlineList(value: string): string[] {
  return splitOperonList(decodeInlineValue(value, false));
}

function splitGallery(value: string): string[] {
  return value.split(";").map(item => item.trim().replace(/\\[\[\]]|[\[\]]/gu,
    bracket => bracket.length === 2 ? bracket : "\\" + bracket)).filter(Boolean);
}

const reservedDisplayTitleNames = new Set(["aliases", "cssclasses", "position", "tags", "pinned", "datecreated"]);
const canonicalFieldNames = new Set([...managed].filter(key => key !== displayTitleField).map(key => key.toLowerCase()));

function hasYamlDisplayTitle(keys: FilesystemConfiguration["keys"]): boolean {
  const title = keys.find(key => key.canonicalKey === displayTitleField && key.isSystem);
  const name = title?.visiblePropertyName;
  if (!name?.trim() || name.startsWith("_")) return false;
  const normalized = name.toLowerCase();
  return !reservedDisplayTitleNames.has(normalized) && !canonicalFieldNames.has(normalized) &&
    !keys.some(key => key.canonicalKey !== displayTitleField &&
      (key.visiblePropertyName.toLowerCase() === normalized || key.canonicalKey.toLowerCase() === normalized));
}

function readFields(entries: [string, unknown][], configuration: FilesystemConfiguration, inline = false) {
  const mappings = new Map(configuration.keys.map(k => [k.visiblePropertyName, k]));
  const types = new Map(configuration.keys.map(k => [k.canonicalKey, k.type]));
  const fields: Record<string, OperonFieldValue> = Object.create(null);
  const hiddenFields = new Set<string>();
  const unsupportedScheduleFields = new Set<ScheduleValueField>();
  let unsupportedStoredField = false;
  const yamlDisplayTitle = !inline && yamlDisplayTitleConfigurations.has(configuration);
  for (const [key, value] of entries) {
    const mapping = mappings.get(key);
    const canonical = mapping?.canonicalKey ?? (key === "dateCreated" ? "datetimeCreated" : key);
    if (!inline && (key === "tags" || key === "position" || key === "pinned" || key.startsWith("_") ||
        (key === "title" && canonical !== displayTitleField))) continue;
    if (yamlDisplayTitle && canonical === displayTitleField && typeof value !== "string") continue;
    // Stored values remain readable. Filter and sort support excludes counters
    // because Operon can evaluate aggregates from its live index.
    if (canonical === "pinned" || canonical.startsWith("_") || (!managed.has(canonical) && !types.has(canonical))) continue;
    // A task is identified by its first inline identifier.
    if (inline && canonical === "operonId" && Object.hasOwn(fields, canonical)) continue;
    if (unsupportedStoredScheduleValue(canonical, value)) unsupportedScheduleFields.add(canonical);
    const isList = types.get(canonical) === "list" || listKeys.includes(canonical);
    const yamlList = !inline && Array.isArray(value);
    const decoded = inline && typeof value === "string"
      ? decodeInlineValue(value, canonical === "note")
      : yamlList
        ? value.flatMap(item => storedScalar(item) ?? []).join("; ")
        : storedScalar(value);
    if (decoded === null) continue;
    if (!inline && canonical === "datetimeCreated") {
      const created = decoded.trim();
      fields[canonical] = !yamlList && /^\d{4}-\d{2}-\d{2}$/u.test(created) ? created + "T00:00:01" : created;
    } else if (isList) {
      if (canonical === "taskGallery" && !yamlList) {
        // A delimiter inside a reference is ambiguous in the public array.
        if (typeof value === "string" && /\\;|\[[^\]\r\n]*;[^\]\r\n]*\]|\]\([^)\r\n]*;[^)\r\n]*\)/u.test(value)) {
          unsupportedStoredField = true;
        }
        fields[canonical] = splitGallery(decoded);
      } else {
        fields[canonical] = inline && typeof value === "string" ? splitInlineList(value)
          : decoded.split(";").map(item => item.trim()).filter(Boolean);
      }
    } else if (!yamlList && canonical === "taskColor") {
      fields[canonical] = decoded.trim().replace(/^#/u, "");
    } else if (!yamlList && canonical === "taskIcon") {
      fields[canonical] = decoded.trim().replace(/^lucide-/iu, "").trim();
    } else {
      fields[canonical] = decoded;
    }
    const isCustomMapped = Boolean(mapping && !mapping.isSystem && !mapping.isInternal && mapping.enabled);
    if (!isCustomMapped && nonPublicTaskFields.has(canonical)) {
      hiddenFields.add(canonical);
    } else {
      hiddenFields.delete(canonical);
    }
  }
  return { fields, hiddenFields, unsupportedScheduleFields, unsupportedStoredField };
}

const frontmatterEnvelope = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u;
const validId = /^[a-z0-9]{7}$/u;
const tagToken = /#([\p{L}\p{N}\p{M}_/-]+)/gu;
const wikiCharacter = /(?:\\[\s\S]|[^\[\]\\]|\[(?!\[)|\](?!\]))/u.source;
const wikiLink = "\\[\\[" + wikiCharacter + "*\\]\\]";
const nestedWikiLink = "\\[\\[(?:" + wikiCharacter + "|" + wikiLink + ")*\\]\\]";
const labelCharacter = /(?:\\[\s\S]|[^\[\]\\])/u.source;
const simpleLinkLabel = "\\[" + labelCharacter + "*\\]";
const nestedLinkLabel = "\\[(?:" + labelCharacter + "|" + simpleLinkLabel + ")*\\]";
const bareLinkTarget = /(?:\\[!-\/:-@\[-\x60{-~]|[^\s()<>\x00-\x1f\x7f\\]|\([^\s()<>\x00-\x1f\x7f]*\))+/u.source;
const simpleLinkTarget = "(?:<[^\\s<>\\x00-\\x1f\\x7f]*>|" + bareLinkTarget + ")";
const quotedLinkTitle = /(?:"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*')/u.source;
const parentheticalLinkTitle = /\((?:\\[\s\S]|[^()\\])*\)/u.source;
const linkTitle = "(?:" + quotedLinkTitle + "|" + parentheticalLinkTitle + ")";
const linkTitleInProse = "(?:" + quotedLinkTitle + "|" +
  /\((?:\\[\s\S]|[^()\\]|\((?:\\[\s\S]|[^()\\])*\))*\)/u.source + ")";

const imagePrefix = "(?:\\\\!|!)?";

function markdownTokens(wiki: string, title: string, extraLink?: string) {
  return [
    // If a run has no closing match, consume it whole. An escape may have
    // already consumed its first backtick before this alternative is reached.
    /(\x60+)(?!\x60)[\s\S]*?(?<!\x60)\1(?!\x60)|\x60+/u.source,
    wiki,
    imagePrefix + simpleLinkLabel + "\\(\\s*(?:" + simpleLinkTarget + "(?:\\s+" + title + ")?\\s*)?\\)",
    ...(extraLink ? [extraLink] : []),
    /<[a-z][a-z0-9+.-]{1,31}:(?:\\[^<>\s\x00-\x1f\x7f]|[^<>\\\s\x00-\x1f\x7f])*>|[a-z][a-z0-9+.-]*:\/\/\S*|\\[\s\S]?/iu.source,
  ];
}

const legacyLinkTitle = "(?:" + quotedLinkTitle + "|" + /\((?:\\[\s\S]|[^)\\])*\)/u.source + ")";
const protectedMarkdown = new RegExp(markdownTokens(wikiLink, legacyLinkTitle).join("|"), "giu");
// Operon leaves a destination with literal spaces in prose. Markdown inside
// its title can still protect tags, independently of the surrounding link.
const nestedBareLink = imagePrefix + nestedLinkLabel + "\\(" + bareLinkTarget + "\\)";
const angleMarkdownTokens = markdownTokens(nestedWikiLink, linkTitle, nestedBareLink);
const angleProtectedMarkdown = new RegExp(angleMarkdownTokens.join("|"), "giu");
const proseAngleTarget = /<[^<>\[\]\\\x00-\x1f\x7f]* [^<>\[\]\\\x00-\x1f\x7f]*>/u.source;
const proseAngleLink = simpleLinkLabel + "\\(\\s*" + proseAngleTarget +
  "(?:\\s+(?<proseAngleTitle>" + linkTitleInProse + "))?\\s*\\)";
const classifiedAngleMarkdown = new RegExp([...angleMarkdownTokens, proseAngleLink].join("|"), "giu");
const angleLinkStart = /\]\(\s*</u;
const linkMarker = /\[\[|\]\(/u;

function stripTimePrefix(text: string): string {
  if (/^\d{1,2}:\d{2}\s+-\s+\d{1,2}:\d{2}(?:\s|$)/u.test(text)) return text;
  return text.replace(/^\d{1,2}:\d{2}(?:-\d{1,2}:\d{2})?\s+/u, "");
}

function readInlineParts(text: string) {
  const prose = stripTimePrefix(text);
  const fields: [string, string][] = [];
  const parts: string[] = [];
  // A field may contain a wiki link with braces or an escaped closing brace.
  const container = /\{\{((?:\\[\s\S]|\[\[(?:\\[\s\S]|[^\]\\]|\](?!\]))*\]\]|[^}\\[\]]|\}(?!\})|\[(?!\[)|\](?!\]))*)\}\}/gu;
  let offset = 0;
  for (const match of prose.matchAll(container)) {
    parts.push(prose.slice(offset, match.index));
    offset = match.index + match[0].length;
    const separator = match[1].indexOf("::");
    if (separator < 0) continue;
    const key = match[1].slice(0, separator).trim();
    if (key) fields.push([key, match[1].slice(separator + 2).replace(/^ /u, "")]);
  }
  parts.push(prose.slice(offset));
  return { fields, parts };
}

function transformProse(text: string, markdown: RegExp, transform: (part: string) => string) {
  let output = "";
  let offset = 0;
  for (const token of text.matchAll(markdown)) {
    // A native escaped image has overlapping escape and image ranges.
    const value = token[0].startsWith("\\![") ? "\\!" + token[0].slice(1) : token[0];
    output += transform(text.slice(offset, token.index)) + value;
    offset = token.index + token[0].length;
  }
  return output + transform(text.slice(offset));
}

function hasAmbiguousLinks(text: string, parts: string[], hasAngleLink: boolean): boolean {
  if (!hasAngleLink) return linkMarker.test(text.replace(protectedMarkdown, " "));
  // Classify whole tokens in source order. Removing inner markup first can
  // make an invalid outer link look as if it had a valid title or label.
  let boundary = 0;
  const fieldBoundaries = parts.slice(0, -1).map(part => boundary += part.length);
  let offset = 0;
  for (const token of text.matchAll(classifiedAngleMarkdown)) {
    if (linkMarker.test(text.slice(offset, token.index))) return true;
    const title = token.groups?.proseAngleTitle;
    if (title && linkMarker.test(title.replace(angleProtectedMarkdown, " "))) return true;
    const end = token.index + token[0].length;
    const angleStart = angleLinkStart.exec(token[0]);
    // A field can split up an otherwise protected link. The joined prose
    // cannot qualify its inner markup for the earlier, per-part tag pass.
    if (angleStart && linkMarker.test(token[0].slice(angleStart.index + angleStart[0].length)) &&
        fieldBoundaries.some(boundary => boundary > token.index && boundary < end)) return true;
    offset = end;
  }
  return linkMarker.test(text.slice(offset));
}

function stripProseTags(part: string, tags: string[], markdown: RegExp): string {
  const ranges = [...part.matchAll(markdown)];
  let rangeIndex = 0;
  return part.replace(tagToken, (token, tag: string, start: number) => {
    while (rangeIndex < ranges.length && ranges[rangeIndex].index + ranges[rangeIndex][0].length <= start) rangeIndex++;
    // A tag can start before a URL scheme and end inside it.
    if (ranges[rangeIndex] && ranges[rangeIndex].index <= start) return token;
    tags.push(tag);
    return "";
  });
}

function taskDescription(parts: string[], tags: string[], markdown: RegExp) {
  // After fields and tags are removed, code spans or links may become
  // contiguous again and retain their whitespace.
  const prose = parts.map(part => stripProseTags(part, tags, markdown)).join("");
  return transformProse(prose, markdown, text => text.replace(/\s+/gu, " ")).trim();
}

const fileCheckbox = (flags?: { isFinished: boolean; isCancelled: boolean }): OperonTask["checkbox"] =>
  flags?.isFinished ? "done" : flags?.isCancelled ? "cancelled" : "open";

/** Pure source decoder. It retains exact vault paths and one-based source locations. */
export function parseOperonMarkdown(content: string, path: string, configuration: FilesystemConfiguration) {
  const lines = content.split("\n");
  const tasks: StoredTask[] = [];
  let invalidFrontmatter = false;
  let invalidFrontmatterId: string | null = null;
  let unknownTaskInventory = false;
  const unknownTaskEntries: { source: "file" | "inline"; id: string | null }[] = [];
  const unsupportedLinkTaskIds: (string | null)[] = [];
  const frontmatter = frontmatterEnvelope.exec(content);
  if (frontmatter) {
    try {
      // Suppress warnings without disabling the multiple-document error.
      const yaml = parseDocument(frontmatter[1], { logLevel: "error" });
      if (yaml.errors.length) {
        const idNames = ["operonId", ...configuration.keys
          .filter(key => key.canonicalKey === "operonId").map(key => key.visiblePropertyName)];
        // Malformed YAML with no evidence of a file task does not affect the inventory.
        // Include parsed keys for quoted YAML keys that use character escapes.
        invalidFrontmatter = isMap(yaml.contents) && yaml.contents.items.some(({ key }) =>
            isScalar(key) && typeof key.value === "string" && idNames.includes(key.value));
        if (invalidFrontmatter && isMap(yaml.contents)) {
          const idPairs = yaml.contents.items.filter(({ key }) =>
            isScalar(key) && typeof key.value === "string" && idNames.includes(key.value));
          const idValues = idPairs.map(({ value }) =>
            isScalar(value) && (typeof value.value === "string" || typeof value.value === "number")
              ? String(value.value).trim()
              : null);
          const candidate = idValues.length === 1 && idValues[0] && validId.test(idValues[0]) ? idValues[0] : null;
          const hasEscapesOrAliases = /[&*]|\\(?:u|x|U)/u.test(frontmatter[1]);
          const idMentions = [...new Set(idNames)].reduce((count, name) => {
            const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
            return count + (frontmatter[1].match(new RegExp(`\\b${escaped}\\b`, "gu"))?.length ?? 0);
          }, 0);
          if (candidate && !hasEscapesOrAliases && idMentions === 1) {
            invalidFrontmatterId = candidate;
          }
        }
      }
      const raw = yaml.errors.length ? {} : object(yaml.toJS({ maxAliasCount: 0 }));
      const { fields, hiddenFields, unsupportedScheduleFields, unsupportedStoredField } = readFields(Object.entries(raw), configuration);
      const yamlId = raw.operonId;
      const directId = typeof yamlId === "string" || typeof yamlId === "number" ? String(yamlId) : "";
      const id = directId || Object.entries(raw).find(([key, value]) => typeof value === "string" &&
        (key === "operonId" || configuration.keys.some(mapping =>
          mapping.canonicalKey === "operonId" && mapping.visiblePropertyName === key)))?.[1];
      if (typeof id === "string" && validId.test(id) && unsupportedStoredField) {
        unknownTaskInventory = true;
        unknownTaskEntries.push({ source: "file", id });
      }
      if (typeof id === "string" && validId.test(id) && !unsupportedStoredField) {
        // As the Bridge does, every mapping excludes its canonical key and its
        // visible name. Internal stored keys stay out of properties too.
        const known = new Set([...managed, "tags", "cssclasses", "position",
          ...configuration.keys.flatMap(k => [k.canonicalKey, k.visiblePropertyName])]);
        const properties = Object.fromEntries(Object.entries(raw).filter(([key]) => !key.startsWith("_") && !known.has(key)));
        const tagValues = typeof raw.tags === "string" ? raw.tags.split(/[;,]/u) : array(raw.tags);
        const tags = tagValues.map(tag => String(tag).trim()).filter(Boolean);
        tasks.push({
          id, line: null, fields, hiddenFields, unsupportedScheduleFields, tags,
          description: posix.basename(path).replace(/\.md$/iu, ""),
          properties: Object.keys(properties).length ? properties : undefined,
        });
      }
    } catch {
      invalidFrontmatter = true;
      invalidFrontmatterId = null;
    }
  }

  let insideFence = false;
  for (const [i, line] of lines.entries()) {
    // Operon 4.6 indexes physical lines. Either fence marker toggles its
    // legacy scanner, and comments and indentation do not mask checkboxes.
    if (/^\s*(?:\x60{3}|~{3})/u.test(line)) {
      insideFence = !insideFence;
      continue;
    }
    if (insideFence) continue;
    const match = /^[ \t]*- \[([ xX-])\]\s*/u.exec(line);
    if (!match) continue;
    const checkbox = match[1] === " " ? "open" : match[1] === "-" ? "cancelled" : "done";
    const { fields: entries, parts } = readInlineParts(line.slice(match[0].length));
    const prose = parts.join("");
    const hasAngleLink = angleLinkStart.test(prose);
    if (parts.some(part => part.includes("{{"))) {
      // Unclosed or nested syntax beyond the decoder can hide an identifier.
      if (hasAngleLink) unsupportedLinkTaskIds.push(null);
      else {
        unknownTaskInventory = true;
        unknownTaskEntries.push({ source: "inline", id: null });
      }
      continue;
    }
    const { fields, hiddenFields, unsupportedScheduleFields, unsupportedStoredField } = readFields(entries, configuration, true);
    const id = fields.operonId;
    if (typeof id !== "string" || !id) continue;
    if (unsupportedStoredField) {
      unknownTaskInventory = true;
      unknownTaskEntries.push({ source: "inline", id });
      continue;
    }
    if (hasAmbiguousLinks(prose, parts, hasAngleLink)) {
      if (hasAngleLink) unsupportedLinkTaskIds.push(id);
      else {
        unknownTaskInventory = true;
        unknownTaskEntries.push({ source: "inline", id });
      }
      continue;
    }
    const tags: string[] = [];
    const description = taskDescription(parts, tags, hasAngleLink ? angleProtectedMarkdown : protectedMarkdown);
    for (const [key, value] of entries) {
      if (key === "tags") tags.push(...decodeInlineValue(value, false).split(/[;,]/u).map(tag => tag.trim().replace(/^#/u, "")).filter(Boolean));
    }
    tasks.push({ id, checkbox, description, line: i + 1, fields, hiddenFields, unsupportedScheduleFields, tags });
  }
  return { tasks, invalidFrontmatter, invalidFrontmatterId, unknownTaskInventory, unknownTaskEntries, unsupportedLinkTaskIds,
    unsupportedTaskSyntax: unknownTaskInventory || unsupportedLinkTaskIds.length > 0 };
}

export function formatOperonLocalTime(time: number | Date, timeZone?: string): string {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit",
    minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }).formatToParts(time).map(({ type, value }) => [type, value]));
  return [parts.year, parts.month, parts.day].join("-") + "T" + [parts.hour, parts.minute, parts.second].join(":");
}

export function projectFilesystemTask(
  stored: StoredTask, path: string, stat: { mtime: number; birthtime?: number }, configuration: FilesystemConfiguration, timeZone?: string,
): OperonTask {
  const fields = { ...stored.fields };
  internalStoredFields.set(fields, stored.hiddenFields ?? new Set());
  const source = stored.line === null ? "file" : "inline";
  delete fields.operonId;
  if (stored.description) fields.description = stored.description;
  const rawTags = source === "file" ? stored.tags : [...new Set(stored.tags)];
  if (rawTags.length) fields.tags = rawTags;
  const storedPriority = scalar(fields.priority);
  if (typeof fields.priority === "string") storedPriorities.set(fields, fields.priority);
  const priority = resolveOperonPriorityStableId(fields.priority, configuration.priorities.items) ?? storedPriority;
  if (priority) fields.priority = priority;
  if (source === "file") {
    // Desktop's modification time participates even when a value was stored.
    filesystemDateSources.set(fields, new Set(["datetimeModified", ...(!fields.datetimeCreated ? ["datetimeCreated"] : [])]));
    if (!fields.datetimeCreated && typeof stat.birthtime === "number" && Number.isFinite(stat.birthtime)) {
      fields.datetimeCreated = formatOperonLocalTime(stat.birthtime, timeZone);
    }
    // Operon resolves the effective modification timestamp before the Bridge reads it.
    if (Number.isFinite(stat.mtime) && stat.mtime > 0) {
      const fileModified = formatOperonLocalTime(stat.mtime, timeZone);
      const storedModified = scalar(fields.datetimeModified);
      if (!storedModified || storedModified.localeCompare(fileModified) < 0) {
        fields.datetimeModified = fileModified;
      }
    }
  }
  // The Bridge reports a blank stored value as null.
  const field = (name: string) => {
    const value = storedScalar(fields[name]);
    return value?.trim() ? value : null;
  };
  const status = field("status");
  const matches = configuration.workflow.pipelines.flatMap(pipeline =>
    pipeline.statuses.filter(definition => definition.value === status?.trim()).map(definition => ({ pipeline, definition })));
  const { pipeline, definition } = matches.length === 1 ? matches[0] : {};
  const checkbox = definition ? fileCheckbox(definition) :
    field("dateCancelled") ? "cancelled" : field("dateCompleted") ? "done" : stored.checkbox ?? "open";
  const dates = {
    due: field("dateDue"), scheduled: field("dateScheduled"), started: field("dateStarted"),
    completed: field("dateCompleted"), cancelled: field("dateCancelled"),
    datetimeStart: field("datetimeStart"), datetimeEnd: field("datetimeEnd"),
    created: field("datetimeCreated"), modified: field("datetimeModified"),
  };
  // Developer API V1 Bridge adapter maps every task to warm in the list DTO.
  const tier = "warm";
  const semantics = {
    operonId: stored.id, source, path, description: stored.description, checkbox, status,
    statusId: definition?.id ?? null, statusLabel: definition?.label ?? null,
    pipeline: pipeline?.name ?? null, pipelineId: pipeline?.id ?? null,
    priority, tags: [...rawTags].sort(),
    parentTask: field("parentTask"), blocking: splitOperonList(fields.blocking),
    blockedBy: splitOperonList(fields.blockedBy), dates, fields,
    ...(stored.properties ? { properties: stored.properties } : {}),
    recurrence: { repeating: Boolean(field("repeat")), seriesId: field("repeatSeriesId"), occurrenceDate: field("repeatOccurrenceDate") },
  } as const;
  return {
    ...semantics, tier, line: stored.line, sourceMtime: stat.mtime,
    sourceKind: "operon-index", operonVersion: "unknown", bridgeVersion: "unavailable",
    revision: "filesystem-sha256:" + digest(JSON.stringify(semantics)),
  };
}
