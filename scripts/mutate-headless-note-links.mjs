import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

// Run after npm run build in an isolated worktree. The compiled file is
// restored byte-for-byte before moving on to the next assertion.
const root = fileURLToPath(new URL("../", import.meta.url));

const snapshot = "dist/services/obsidianRestAPI/headlessLinkSnapshotWorker.js";
const queue = "dist/services/obsidianRestAPI/headlessNoteLinks.js";
const cases = [
  ["dotted-names", snapshot, ": inconclusive", ": (inconclusive || !!extension)", /missing dotted targets must remain broken links/u, "--mcp-only"],
  ["attachment-existence", snapshot, ": checkedAttachment", ": false && checkedAttachment", /missing dotted targets must remain broken links/u, "--mcp-only"],
  ["realistic-text-budget", snapshot, "const TOTAL_BYTES = 128 *", "const TOTAL_BYTES = 16 *", /backlinksComplete: false/u, "--snapshot-only"],
  ["requested-note-last", snapshot, "[note, ...visible.filter(row => row !== note)]", "visible", /the requested note has priority/u, "--snapshot-only"],
  ["unbounded-queue", queue, "if (pending.size >= MAX_PENDING)", "if (false)", /the ninth distinct request must be refused/u, "--snapshot-only"],
  ["review-p2-follow-outside-junction", snapshot, "file.isFile() && path.relative(root, realpathSync.native(absolute)) === inside", "file.isFile()", /missing dotted targets must remain broken links/u, "--mcp-only"],
  ["review-p3-ignore-source-folder", snapshot, "[local, relative]", "[relative]", /the source folder must take priority/u, "--mcp-only"],
  ["timeout-retryable", queue, 'unavailable("link_snapshot_timeout", false)', 'unavailable("link_snapshot_timeout", true)', /an unchanged snapshot timeout must not be retried/u, "--snapshot-only"],
  ["overlapping-workers", queue, "last.then(() => runSnapshot(query))", "Promise.resolve().then(() => runSnapshot(query))", /never be overlapping snapshot workers/u, "--snapshot-only"],
];
const selected = cases.filter(([name]) => process.argv.length <= 2 || process.argv.slice(2).includes(name));
if (!selected.length) throw new Error("No matching mutation");
let killed = 0;
for (const [name, file, before, after, expected, focus] of selected) {
  const target = path.join(root, file);
  const bytes = readFileSync(target);
  const original = bytes.toString("utf8");
  const changed = original.replace(before, after);
  if (changed === original) throw new Error("Mutation anchor missing for " + name);
  let result;
  try {
    writeFileSync(target, changed, "utf8");
    const args = ["scripts/test-headless-note-links.mjs"];
    if (focus) args.push(focus);
    result = spawnSync(process.execPath, args, { cwd: root, encoding: "utf8", timeout: 180_000 });
  } finally {
    writeFileSync(target, bytes);
  }
  const output = (result.stdout ?? "") + "\n" + (result.stderr ?? "");
  if (!result.error && result.status !== null && result.status !== 0 && expected.test(output)) {
    console.log("KILLED " + name);
    killed++;
  } else {
    console.error("UNPROVEN " + name + "\n" + (result.error ?? "") + "\n" + output.slice(-3500));
  }
}
console.log(killed + "/" + selected.length + " mutations killed");
process.exitCode = killed === selected.length ? 0 : 1;
