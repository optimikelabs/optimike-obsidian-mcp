// Loads TypeScript modules of another checkout without building it: the closure of relative imports from
// an entry file is transpiled (types erased, no type check) into a cache directory, and bare imports
// (`yaml`, …) resolve to this checkout's node_modules. Used to load comparators from worktrees of
// branches and pull requests that have no node_modules of their own.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const ownRoot = path.resolve(here, "../../..");
const require = createRequire(path.join(ownRoot, "package.json"));
let ts;

const IMPORT = /(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(["'])([^"']+)\2/gu;

function resolveBare(specifier) {
  if (specifier.startsWith("node:") || isBuiltin(specifier)) return specifier;
  try {
    return pathToFileURL(require.resolve(specifier)).href;
  } catch {
    return specifier;
  }
}

/**
 * Transpile `entry` (absolute path of a .ts file in `checkout`) and every relative import it reaches.
 * Returns the file URL of the transpiled entry. Output goes under `cacheRoot/<hash of checkout>`.
 */
export function transpileClosure(checkout, entry, cacheRoot) {
  ts ??= require("typescript");
  const srcRoot = path.join(checkout, "src");
  const key = createHash("sha256").update(path.resolve(checkout)).digest("hex").slice(0, 16);
  const outRoot = path.join(cacheRoot, "ts-" + key);
  const seen = new Set();
  const queue = [path.resolve(entry)];
  while (queue.length) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    const source = readFileSync(file, "utf8");
    const { outputText } = ts.transpileModule(source, {
      fileName: file,
      compilerOptions: {
        module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, verbatimModuleSyntax: false,
        isolatedModules: true, esModuleInterop: true,
      },
    });
    const rewritten = outputText.replace(IMPORT, (all, lead, quote, specifier) => {
      if (specifier.startsWith(".")) {
        const target = path.resolve(path.dirname(file), specifier.replace(/\.js$/u, ".ts"));
        if (existsSync(target)) queue.push(target);
        return all;
      }
      return lead + quote + resolveBare(specifier) + quote;
    });
    const out = path.join(outRoot, path.relative(srcRoot, file)).replace(/\.ts$/u, ".js");
    mkdirSync(path.dirname(out), { recursive: true });
    writeFileSync(out, rewritten, "utf8");
  }
  return pathToFileURL(path.join(outRoot, path.relative(srcRoot, path.resolve(entry))).replace(/\.ts$/u, ".js")).href;
}
