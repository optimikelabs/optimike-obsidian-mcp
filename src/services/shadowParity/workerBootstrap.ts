import { shadowStartupOrderError, shadowStartupOrderExitCode } from "./contract.js";

function refuseStartup() {
  process.stderr.write(shadowStartupOrderError + "\n");
  process.exitCode = shadowStartupOrderExitCode;
}

// Admit only the launcher's permission and memory flags. Node's load list
// also catches earlier CommonJS loads, which may have retained the native class
// even if the ESM exports are synchronized successfully.
const unexpectedFlag = process.execArgv.some(arg =>
  arg !== "--permission" && arg !== "--experimental-permission" &&
  arg !== "--allow-worker" && !(arg === "--allow-addons" && process.env.MCP_SHADOW_MODEL_ROOT) && arg !== "--max-old-space-size=384" && !arg.startsWith("--allow-fs-read="));
const loadList = (process as NodeJS.Process & { moduleLoadList?: readonly string[] }).moduleLoadList;
if (unexpectedFlag || process.env.NODE_OPTIONS || !loadList || loadList.includes("NativeModule sqlite")) {
  refuseStartup();
} else {
  const { guardedDatabase } = await import("./sqliteGuard.js");
  if (!Object.is((await import("node:sqlite")).DatabaseSync, guardedDatabase)) {
    refuseStartup();
  } else {
    Object.defineProperty(globalThis, Symbol.for("optimike.shadow.sqlite-guard"), { value: true });
    await import("./worker.js");
  }
}
