// What a result is worth depends on exactly what was judged, and by what: any change of the server, of the save journal or
// of the judge starts the count again.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const sha = bytes => createHash("sha256").update(bytes).digest("hex");
function files(root, folder, accept) {
  if (!existsSync(path.join(root, folder))) return {};
  return Object.fromEntries(readdirSync(path.join(root, folder), { recursive: true }).map(name => String(name).split(path.sep).join("/")).filter(accept).sort()
    .map(name => [path.posix.join(folder, name), sha(readFileSync(path.join(root, folder, name)))]));
}
/** Loaded by the Obsidian extension alone: the server never reads them, npm does not ship them, no tranche plays them. */
const EXTENSION_ONLY = new Set(["capture.cjs", "worker.cjs"]);
/** Every file of the product a result depends on: the built server, the save journal, the exact dependencies. */
export function productFiles(repo) {
  const lock = path.join(repo, "package-lock.json");
  return { ...files(repo, "dist", name => name.endsWith(".js")), ...files(repo, "plugins/optimike-save-journal", name => /^[^/]+\.cjs$/u.test(name) && !EXTENSION_ONLY.has(name)),
    ...(existsSync(lock) ? { "package-lock.json": sha(readFileSync(lock)) } : {}) };
}
export const fingerprints = repo => ({ product: sha(JSON.stringify(productFiles(repo))),
  campaign: sha(JSON.stringify(files(path.dirname(fileURLToPath(import.meta.url)), ".", name => name.endsWith(".mjs")))) });
