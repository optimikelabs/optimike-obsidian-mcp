/** Closed refusal codes of the host-provided asset file ingress. */
export const ASSET_FILE_REASON_CODES = [
  "asset_file_content_type_invalid",
  "asset_file_download_failed",
  "asset_file_host_not_allowed",
  "asset_file_id_invalid",
  "asset_file_ingress_disabled",
  "asset_file_mime_invalid",
  "asset_file_reference_changed",
  "asset_file_reference_invalid",
  "asset_file_size_invalid",
  "asset_file_url_forbidden",
  "asset_file_url_invalid",
] as const;
