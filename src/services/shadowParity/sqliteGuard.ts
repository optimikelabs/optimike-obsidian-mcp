import { createRequire, syncBuiltinESMExports } from "node:module";

// Preloaded before the mirror's dependency graph. Node's permission model
// denies node:fs writes but does not mediate all native SQLite file I/O.
const sqlite: typeof import("node:sqlite") = createRequire(import.meta.url)("node:sqlite");
if (!process.permission || process.permission.has("fs.write") ||
    process.env.MCP_SHADOW_INTERNAL_WORKER !== "1") {
  throw new Error("SQLite mirror guard requires the restricted worker.");
}

const NativeDatabase = sqlite.DatabaseSync;
const {
  SQLITE_ATTACH, SQLITE_DETACH, SQLITE_PRAGMA, SQLITE_DENY, SQLITE_OK,
} = sqlite.constants as Record<string, number | undefined>;
// The test matrix still builds against Node 22's SQLite types.
const { setAuthorizer, enableDefensive, exec, prepare, close } = NativeDatabase.prototype as
  InstanceType<typeof NativeDatabase> & {
    setAuthorizer?: (callback: (action: number, name: string | null) => number) => void;
    enableDefensive?: (enabled: boolean) => void;
  };
const { all, get: statementGet, run, iterate } = sqlite.StatementSync.prototype;
if (typeof setAuthorizer !== "function" && process.env.MCP_SHADOW_INTERNAL_FIXTURE !== "1") {
  throw new Error("Node 24.10+ is required for shadow parity (SQLite authorizer unavailable).");
}
const apply = Reflect.apply;
const get = Reflect.get;
const freeze = Object.freeze;
const setPrototypeOf = Object.setPrototypeOf;
const hasOwn = Object.hasOwn;
const ProxyConstructor = Proxy;
const ErrorConstructor = Error;
const bind = Function.prototype.bind;
const regexpExec = RegExp.prototype.exec;
const slice = String.prototype.slice;
const uppercase = String.prototype.toUpperCase;
const setHas = Set.prototype.has;
const iterator = Symbol.iterator;
const denied = () => { throw new ErrorConstructor("SQLite operation is unavailable in the mirror."); };
const pragmas = new Set([
  "BUSY_TIMEOUT", "SYNCHRONOUS", "JOURNAL_MODE", "JOURNAL_SIZE_LIMIT",
  "DATA_VERSION", "TABLE_INFO",
]);

function allowedPragma(name: string | null | undefined) {
  return typeof name === "string" && apply(setHas, pragmas, [apply(uppercase, name, [])]);
}

const quotedOrComment = /--[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]/gu;
const blockedSql = /\b(?:ATTACH|DETACH|VACUUM|LOAD_EXTENSION|WRITEFILE)\b/u;
const pragmaSql = /\bPRAGMA\s*([A-Z_][A-Z_0-9]*)?/gu;
const qualifiedPragma = /\bPRAGMA\s+\w+\s*\./u;

function guardSql(sql: string) {
  if (typeof sql !== "string") return denied();
  // Call the intrinsic directly. replace, test and matchAll dispatch through
  // mutable RegExp methods even if the outer function was captured.
  let cursor = 0;
  let syntax = "";
  quotedOrComment.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = apply(regexpExec, quotedOrComment, [sql]))) {
    syntax += apply(slice, sql, [cursor, match.index]) + " ";
    cursor = quotedOrComment.lastIndex;
  }
  syntax = apply(uppercase, syntax + apply(slice, sql, [cursor]), []);
  if (apply(regexpExec, blockedSql, [syntax]) ||
      apply(regexpExec, qualifiedPragma, [syntax])) denied();
  pragmaSql.lastIndex = 0;
  while ((match = apply(regexpExec, pragmaSql, [syntax]))) {
    if (!allowedPragma(match[1])) denied();
  }
}

// Keep native objects behind the allowlist, including statements and cursors.
function allowMethods<T extends object>(methods: T): T {
  return new ProxyConstructor(freeze(setPrototypeOf(methods, null)), {
    get(target, property) {
      return hasOwn(target, property) ? get(target, property) : denied;
    },
  });
}

class DatabaseSync {
  constructor(location: string, options?: import("node:sqlite").DatabaseSyncOptions) {
    const settings = { __proto__: null, ...options };
    if (location !== ":memory:" || settings.allowExtension || settings.open === false) return denied();
    settings.allowExtension = false;
    const db = new NativeDatabase(":memory:", settings) as
      InstanceType<typeof NativeDatabase> & { limits?: { attach: number } };
    try {
      apply(exec, db, ["PRAGMA temp_store = MEMORY"]);
      if (enableDefensive) apply(enableDefensive, db, [true]);
      if (hasOwn(db, "limits") && db.limits) db.limits.attach = 0;
      if (setAuthorizer) {
        if (SQLITE_ATTACH === undefined || SQLITE_DETACH === undefined || SQLITE_PRAGMA === undefined ||
            SQLITE_DENY === undefined || SQLITE_OK === undefined) return denied();
        apply(setAuthorizer, db, [(action: number, name: string | null) => {
          if (action === SQLITE_ATTACH || action === SQLITE_DETACH ||
              (action === SQLITE_PRAGMA && !allowedPragma(name))) return SQLITE_DENY;
          return SQLITE_OK;
        }]);
      }
    } catch (error) {
      apply(close, db, []);
      throw error;
    }
    return allowMethods({
      close: apply(bind, close, [db]),
      exec(sql: string) {
        guardSql(sql);
        apply(exec, db, [sql]);
      },
      prepare(sql: string) {
        guardSql(sql);
        const statement = apply(prepare, db, [sql]);
        return allowMethods({
          all: apply(bind, all, [statement]),
          get: apply(bind, statementGet, [statement]),
          run: apply(bind, run, [statement]),
          iterate(...args: import("node:sqlite").SQLInputValue[]) {
            const cursor = apply(iterate, statement, args);
            return allowMethods({
              next: apply(bind, cursor.next, [cursor]),
              return: cursor.return && apply(bind, cursor.return, [cursor]),
              [iterator]() { return this; },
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
