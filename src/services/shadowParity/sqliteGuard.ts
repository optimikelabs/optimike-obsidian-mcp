import { createRequire, syncBuiltinESMExports } from "node:module";

// Preloaded before the mirror's dependency graph. Node's permission model
// denies node:fs writes but does not mediate all native SQLite file I/O.
const sqlite: typeof import("node:sqlite") = createRequire(import.meta.url)("node:sqlite");
if (!process.permission || process.permission.has("fs.write") ||
    process.env.MCP_SHADOW_INTERNAL_WORKER !== "1") {
  throw new Error("SQLite mirror guard requires the restricted worker.");
}

const NativeDatabase = sqlite.DatabaseSync;
const execute = NativeDatabase.prototype.exec;
const denied = () => { throw new Error("SQLite operation is unavailable in the mirror."); };
const pragmas = new Set([
  "BUSY_TIMEOUT", "SYNCHRONOUS", "JOURNAL_MODE", "JOURNAL_SIZE_LIMIT",
  "DATA_VERSION", "TABLE_INFO",
]);

function guardSql(sql: string) {
  // Keep policy checks separate from quoted values/identifiers and comments.
  const syntax = sql.replace(
    /--[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]/gu, " ",
  ).toUpperCase();
  if (/\b(?:ATTACH|VACUUM|LOAD_EXTENSION|WRITEFILE)\b/u.test(syntax)) denied();
  for (const [, pragma] of syntax.matchAll(/\bPRAGMA\s*([A-Z_][A-Z_0-9]*)?/gu)) {
    if (!pragmas.has(pragma) || /\bPRAGMA\s+\w+\s*\./u.test(syntax)) denied();
  }
}

for (const method of ["exec", "prepare"] as const) {
  const implementation = NativeDatabase.prototype[method];
  Object.defineProperty(NativeDatabase.prototype, method, {
    value(this: InstanceType<typeof NativeDatabase>, sql: string) {
      guardSql(sql);
      return Reflect.apply(implementation, this, [sql]);
    },
  });
}
for (const method of ["enableLoadExtension", "loadExtension"]) {
  if (method in NativeDatabase.prototype) {
    Object.defineProperty(NativeDatabase.prototype, method, { value: denied });
  }
}
const Database = new Proxy(NativeDatabase, {
  construct(target, [location, options]) {
    if (location !== ":memory:" || options?.allowExtension || options?.open === false) return denied();
    const db = new target(":memory:", options ?? {});
    execute.call(db, "PRAGMA temp_store = MEMORY");
    return db;
  },
});
Object.defineProperty(NativeDatabase.prototype, "constructor", { value: Database });
Object.defineProperty(sqlite, "DatabaseSync", { value: Database });
Object.defineProperty(sqlite, "backup", { value: denied });
syncBuiltinESMExports();
Object.defineProperty(globalThis, Symbol.for("optimike.shadow.sqlite-guard"), { value: true });
