import { createRequire, syncBuiltinESMExports } from "node:module";

// Preloaded before the mirror's dependency graph. Node's permission model
// denies node:fs writes but does not mediate all native SQLite file I/O.
const sqlite: typeof import("node:sqlite") = createRequire(import.meta.url)("node:sqlite");
if (!process.permission || process.permission.has("fs.write") ||
    process.env.MCP_SHADOW_INTERNAL_WORKER !== "1") {
  throw new Error("SQLite mirror guard requires the restricted worker.");
}

const NativeDatabase = sqlite.DatabaseSync;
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

// Keep native objects behind the allowlist, including statements and cursors.
function allowMethods<T extends object>(methods: T): T {
  return new Proxy(Object.freeze(Object.setPrototypeOf(methods, null)), {
    get(target, property) {
      return Object.hasOwn(target, property) ? Reflect.get(target, property) : denied;
    },
  });
}

class DatabaseSync {
  constructor(location: string, options?: import("node:sqlite").DatabaseSyncOptions) {
    const settings = { ...options };
    if (location !== ":memory:" || settings.allowExtension || settings.open === false) return denied();
    const db = new NativeDatabase(":memory:", settings);
    db.exec("PRAGMA temp_store = MEMORY");
    return allowMethods({
      close: db.close.bind(db),
      exec(sql: string) {
        guardSql(sql);
        db.exec(sql);
      },
      prepare(sql: string) {
        guardSql(sql);
        const statement = db.prepare(sql);
        return allowMethods({
          all: statement.all.bind(statement),
          get: statement.get.bind(statement),
          run: statement.run.bind(statement),
          iterate(...args: import("node:sqlite").SQLInputValue[]) {
            const cursor = statement.iterate(...args);
            return allowMethods({
              next: cursor.next.bind(cursor),
              return: cursor.return?.bind(cursor),
              [Symbol.iterator]() { return this; },
            });
          },
        });
      },
    });
  }
}
Object.defineProperty(sqlite, "DatabaseSync", { value: DatabaseSync });
Object.defineProperty(sqlite, "backup", { value: denied });
syncBuiltinESMExports();
Object.defineProperty(globalThis, Symbol.for("optimike.shadow.sqlite-guard"), { value: true });
