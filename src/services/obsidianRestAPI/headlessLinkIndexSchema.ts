/**
 * Schema version of the derived link index. Versions only increase: raise it
 * whenever the schema, the Markdown link parser, the extraction limits or the
 * worker heap limits change, so every note is analysed again. A note whose
 * parse overflowed a worker is never retried until it changes or this value
 * rises. A server never drops an index written under a newer version: that
 * index belongs to a newer server sharing the same cache database.
 */
export const INDEX_VERSION = "1";
export const NEWER_INDEX = "link_index_version_newer";

/** `newer` stays untouched; `older` also covers a missing or unreadable version. */
export function indexVersionRelation(stored: unknown): "current" | "newer" | "older" {
  if (stored === INDEX_VERSION) return "current";
  return typeof stored === "string" && /^[0-9]{1,9}$/u.test(stored) && Number(stored) > Number(INDEX_VERSION)
    ? "newer" : "older";
}
export const DROP_INDEX = [
  "DROP TABLE IF EXISTS headless_link_refs",
  "DROP TABLE IF EXISTS headless_link_sources",
  "DROP TABLE IF EXISTS headless_link_attachments",
  "DROP TABLE IF EXISTS headless_link_meta",
].join(";");
export const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS headless_link_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS headless_link_sources (path TEXT PRIMARY KEY, hash TEXT NOT NULL, reason TEXT)",
  "CREATE TABLE IF NOT EXISTS headless_link_refs (path TEXT NOT NULL, ordinal INTEGER NOT NULL, target_key TEXT NOT NULL, link_path TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(path, ordinal)) WITHOUT ROWID",
  "CREATE INDEX IF NOT EXISTS headless_link_ref_targets ON headless_link_refs (target_key, path, link_path)",
  "CREATE TABLE IF NOT EXISTS headless_link_attachments (name TEXT NOT NULL, path TEXT NOT NULL, PRIMARY KEY(name, path)) WITHOUT ROWID",
].join(";");

export const VISIBLE_NOTE = "substr(f.path,1,2) != '/.' AND instr(f.path, '/.') = 0";
