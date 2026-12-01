import { lstatSync, opendirSync, realpathSync } from "node:fs";
import path from "node:path";
import { normalizeVaultPathIdentity } from "../vaultPathIdentity.js";
import { createVaultExclusionMatcher, isVaultPathExcluded } from "../vaultExclusions.js";

const MAX_PATH_BYTES = 2 * 1024 * 1024;
export const attachmentExtensions = new Set("avif bmp gif jpeg jpg png svg webp flac m4a mp3 ogg wav webm mkv mov mp4 ogv pdf canvas base".split(" "));
const MAX_ATTACHMENT_ENTRIES = 32_768;
export const folded = (name: string) => normalizeVaultPathIdentity(name).toLowerCase();

export function attachment(root: string, source: string, target: string): string | undefined {
  if (!target || target.includes("\\") || target.includes(":")) return;
  const relative = target.replace(/^\/+/, "");
  const local = path.posix.join(path.posix.dirname(source).slice(1), target);
  const candidates = target.startsWith("/") ? [relative] : [local, relative];
  for (const candidate of new Set(candidates)) {
    const absolute = path.resolve(root, candidate);
    const inside = path.relative(root, absolute);
    if (!inside || path.isAbsolute(inside) || inside === ".." || inside.startsWith(".." + path.sep) || inside.split(path.sep).some(part => part.startsWith("."))) continue;
    try {
      const file = lstatSync(absolute);
      if (file.isFile() && path.relative(root, realpathSync.native(absolute)) === inside) return inside.split(path.sep).join("/");
    } catch (error) {
      if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
  }
}

export type Attachments = { found: Map<string, string[]>; complete: boolean };

export function scanAttachments(vaultRoot: string, matcher: ReturnType<typeof createVaultExclusionMatcher>, maxEntries = MAX_ATTACHMENT_ENTRIES): Attachments {
  const root = realpathSync.native(vaultRoot);
  const found = new Map<string, string[]>();
  let left = maxEntries;
  let pathBytes = 0;
  let complete = true;
  function scan(relative: string, depth: number) {
    if (depth > 64 || left <= 0) { complete = false; return; }
    const absolute = path.join(root, relative);
    if (path.relative(absolute, realpathSync.native(absolute))) { complete = false; return; }
    const directory = opendirSync(absolute);
    try {
      while (left > 0) {
        const entry = directory.readSync();
        if (!entry) return;
        left--;
        const child = relative ? relative + "/" + entry.name : entry.name;
        if (entry.name.startsWith(".") || isVaultPathExcluded(entry.isDirectory() ? child + "/" : child, matcher)) continue;
        if (entry.isDirectory()) {
          scan(child, depth + 1);
        } else if (entry.isFile() && !entry.name.toLowerCase().endsWith(".md")) {
          const key = folded(entry.name);
          pathBytes += Buffer.byteLength(child);
          if (pathBytes > MAX_PATH_BYTES) { complete = false; continue; }
          const matches = found.get(key) ?? [];
          matches.push(child);
          found.set(key, matches);
        }
      }
      complete = false;
    } finally { directory.closeSync(); }
  }
  try { scan("", 0); } catch { complete = false; }
  return { found, complete };
}

export function preferredAttachment(source: string, target: string, matches: readonly string[]) {
  const local = folded(path.posix.join(path.posix.dirname(source).slice(1), target));
  const relative = folded(path.posix.normalize(target.replace(/^\/+/, "")));
  let best: string | undefined;
  let bestRank = Infinity;
  for (const candidate of matches) {
    const key = folded(candidate);
    const rank = key === local && !target.startsWith("/") ? 0 : key === relative ? 1
      : !target.startsWith("/") && !target.startsWith(".") && key.endsWith("/" + relative) ? 2 : Infinity;
    if (rank < bestRank || (best && rank === bestRank
      && (candidate.length < best.length || (candidate.length === best.length && candidate < best)))) {
      bestRank = rank;
      best = candidate;
    }
  }
  return best;
}
