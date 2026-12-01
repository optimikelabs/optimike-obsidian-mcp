export const INDEX_VERSION = "1";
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
