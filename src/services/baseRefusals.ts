/**
 * What each Base refusal means, for the caller. Closed texts: they never quote
 * the Base nor the request, and name no tool, since a client may not have it. Without them every refusal of a Base edit arrived
 * as "The request could not be validated."
 */
const NOT_HERE = "Nothing was changed. This edit has to be made in Obsidian.";
const REREAD = "Read the Base again, then plan again.";

export const BASE_REFUSAL_MESSAGES = {
  // Settings of the Bases Bridge.
  base_writes_disabled:
    "Base edits are turned off in Obsidian. This is the default setting. Nothing was changed. Ask the person to open Settings → Community plugins → Bases Bridge (REST) and turn on “Allow Base edits” (in French: “Autoriser le CAS atomique des Bases”), then plan again.",
  legacy_base_config_writes_enabled:
    "The Bases Bridge still allows ungoverned writes, which blocks governed Base edits. Nothing was changed. Ask the person to open Settings → Community plugins → Bases Bridge (REST) and turn off “Legacy config writes” (in French: “Compatibilité : écritures de configuration historiques”), then plan again.",
  // The Base after the edit.
  base_unreadable_after_edit:
    "Obsidian reads this Base now, but could not read it after this edit. Nothing was sealed or written. Correct the filters, formulas or view settings of the request with https://help.obsidian.md/bases/syntax.",
  base_config_result_invalid:
    "The Base would no longer be valid after this edit. Nothing was changed. Check the values against https://help.obsidian.md/bases/syntax.",
  // The request.
  base_config_patch_size: "A plan takes 1 to 64 operations. Split a larger edit into several plans.",
  base_config_operation_unsupported: "One operation has an unknown op. Use only the operations listed in the tool schema.",
  base_config_filter_invalid:
    "A filter is a non-empty statement such as 'file.hasTag(\"book\")', or an object with exactly one of and, or, not, holding a non-empty list of filters.",
  base_config_name_invalid:
    "A view, formula, property, summary or key name is empty, too long, reserved, or has spaces around it.",
  base_config_value_invalid:
    "A value cannot be stored in a Base: an empty formula, a value nested too deeply or above 64 KiB, a number that is not finite, or an unusable key.",
  base_config_view_invalid:
    "The view settings do not have the expected shape. A view needs a type and a name, which cannot be removed. order: list of property ids. sort: list of {property, direction: ASC|DESC}. groupBy: {property, direction}. limit: integer, 0 or more. summaries: {property: summary name}. position: integer, 0 or more.",
  base_config_view_type_unknown:
    "Built-in view types are table, cards, list and map. For a view type added by a plugin, set pluginViewType: true on the operation.",
  base_config_last_view: "A Base keeps at least one view. Add the new view before deleting the last one.",
  base_config_view_missing: `No view of this Base has this exact name. ${REREAD}`,
  base_config_view_exists: `A view of this Base already has this name. Choose another name, or change the existing view. ${REREAD}`,
  base_config_view_ambiguous: "Several views of this Base have this name. Ask the person to rename one of them in Obsidian.",
  base_config_target_missing: `The filter, formula, property setting, summary or view key to remove is not in this Base. ${REREAD}`,
  base_config_reference_invalid: "This planRef is not one of a Base settings plan. Pass the planRef returned by the plan.",
  base_config_plan_not_found: "This plan is unknown or has expired. Read the Base, then plan again if the change is not there.",
  base_config_projection_conflict: "This idempotencyKey or planRef belongs to another edit. Use a new idempotencyKey for a new edit.",
  // The file.
  base_config_yaml_invalid: "The Base file itself is not valid YAML. Nothing was changed. Ask the person to repair it in Obsidian first.",
  base_config_section_invalid:
    "A section of the Base file does not have the usual shape (formulas, properties and summaries are mappings, views is a list). Nothing was changed. Ask the person to repair it in Obsidian first.",
  base_config_yaml_unsupported: `The Base file uses YAML anchors, aliases, tags, merge keys or mixed line endings, which governed edits do not support. ${NOT_HERE}`,
  base_config_source_too_large: `The Base file is larger than 2 MiB. ${NOT_HERE}`,
  base_config_projection_mismatch: `This file cannot be edited without changing something else in it. ${NOT_HERE}`,
  // The formula family.
  base_formula_operation_count: "A formula plan takes 1 to 32 operations.",
  base_formula_expression_size: "A formula expression is empty or too large.",
  base_formula_name_unsupported: "This formula name needs quotes in YAML, which formula plans do not support.",
  duplicate_base_formula_operation: "Two operations name the same formula, or names that differ only by case. Keep one per formula.",
  base_formula_not_found: `This formula is not in the Base. ${REREAD}`,
  base_formula_plan_not_found: "This plan is unknown or has expired. Read the Base, then plan again if the change is not there.",
  base_formula_projection_conflict: "This idempotencyKey or planRef belongs to another edit. Use a new idempotencyKey for a new edit.",
  base_last_formula_delete_unsupported: "Formula plans cannot delete the last formula of a Base. Nothing was changed.",
  base_yaml_invalid: "The Base file itself is not valid YAML. Nothing was changed. Ask the person to repair it in Obsidian first.",
  base_yaml_root_not_mapping: "The Base file is not a YAML mapping. Nothing was changed. Ask the person to repair it in Obsidian first.",
  base_formulas_mapping_ambiguous: "The Base file needs exactly one formulas section, with one formula per line. Nothing was changed. Ask the person to correct it in Obsidian.",
  duplicate_base_formula: "Two formulas of this Base have the same name, or names that differ only by case. Ask the person to rename one of them in Obsidian.",
  base_mixed_line_endings: "The Base file mixes two kinds of line endings. Nothing was changed. Ask the person to save it again with one kind.",
  base_formula_layout_unsupported: `The formulas section is written in a way that formula plans do not support. ${NOT_HERE}`,
  base_yaml_reference_unsupported: `The Base file uses YAML anchors or aliases, which formula plans do not support. ${NOT_HERE}`,
  base_yaml_extension_unsupported: `The Base file uses YAML tags or merge keys, which formula plans do not support. ${NOT_HERE}`,
} as const;

export type BaseRefusalCode = keyof typeof BASE_REFUSAL_MESSAGES;

export const isBaseRefusalCode = (value: unknown): value is BaseRefusalCode =>
  typeof value === "string" && Object.hasOwn(BASE_REFUSAL_MESSAGES, value);
