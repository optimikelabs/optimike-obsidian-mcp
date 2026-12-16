/** Every feature a declared refusal can name. The public error allowlist uses it. */
export const DECLARED_BASE_FEATURES = new Set([
  "base_yaml", "base_structure", "base_view", "base_identity", "view_missing", "view_type",
  "grouped_row_selection", "filter_shape", "filter_complexity",
  "expression_syntax", "expression_token", "expression_size_or_type", "expression_depth",
  "expression_arity", "expression_context", "expression_reference",
  "formula_reference", "file_links", "file_tags", "file_dates", "file_field", "file_object",
  "date_function", "function", "link_or_tag_method", "list_transform", "type_test",
  "string_transform", "method", "regex", "index_expression", "request_formula",
  "request_filter", "obsidian_excluded_files", "obsidian_config_directory", "inventory_limit", "filesystem_unavailable",
]);
