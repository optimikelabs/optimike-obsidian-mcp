import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

// Run after npm run build in an isolated worktree. The compiled file is
// restored byte-for-byte before moving on to the next assertion.
const root = fileURLToPath(new URL("../", import.meta.url));

const snapshot = "dist/services/obsidianRestAPI/headlessLinkSnapshotWorker.js";
const queue = "dist/services/obsidianRestAPI/headlessNoteLinks.js";
const attachments = "dist/services/obsidianRestAPI/headlessLinkAttachments.js";
const index = "dist/services/obsidianRestAPI/headlessLinkIndexWorker.js";
const parser = "dist/services/obsidianRestAPI/vaultCache/markdownLinkReferences.js";
const server = "dist/mcp-server/server.js";
const service = "dist/services/obsidianRestAPI/vaultCache/service.js";
const proof = "dist/services/obsidianRestAPI/headlessBacklinkProof.js";
const errors = "dist/utils/internal/errorHandler.js";
const cases = [
  ["dotted-names", snapshot, ": inconclusive", ': (inconclusive || extension === ".js" || extension === ".3")', /missing dotted targets must remain broken links/u, "--resolution-only"],
  ["attachment-existence", snapshot, ": checkedAttachment", ": false && checkedAttachment", /missing dotted targets must remain broken links/u, "--resolution-only"],
  ["review-p1-unbounded-attachment-probes", snapshot, "attachmentProbes < MAX_ATTACHMENT_PROBES", "true", /the 257th attachment candidate must not be probed/u, "--resolution-only"],
  ["review-p2-follow-outside-junction", attachments, "file.isFile() && path.relative(root, realpathSync.native(absolute)) === inside", "file.isFile()", /missing dotted targets must remain broken links/u, "--resolution-only"],
  ["review-p3-ignore-source-folder", attachments, "[local, relative]", "[relative]", /the source folder must take priority/u, "--resolution-only"],
  ["review-q2-call-incomplete-attachment-broken", snapshot, "|| !attachmentsComplete", "", /an incomplete attachment inventory must not claim/u, "--snapshot-only"],
  ["review-q3-unbounded-attachment-scan", attachments, "let left = maxEntries;", "let left = Infinity;", /the attachment scan must stop at its entry ceiling/u, "--snapshot-only"],
  ["review-q6-fast-path-emphasis", parser, "/[*_`]/u.test(match[2]) || ", "", /the read-only fast path preserves rich syntax/u, "--snapshot-only"],
  ["review-q7-scan-dot-roots", attachments, 'entry.name.startsWith(".") || ', '', /point directories must never supply an attachment/u, "--resolution-only"],
  ["default-creates-index", server, "isHeadlessReadonly && config.obsidianHeadlessLinkIndex &&", "isHeadlessReadonly &&", /unset link opt-in must keep headless link tool absent/u, "--mcp-only"],
  ["live-starts-index", server, "!obsidianService && isHeadlessReadonly && config.obsidianHeadlessLinkIndex", "config.obsidianHeadlessLinkIndex", /opt-in must be ignored in live|MCP error/u, "--modes-only"],
  ["cache-refresh-does-not-index", service, 'if (this.isCacheReady && refreshSource === "filesystem")', "if (false)", /runtime cache refresh schedules .*indexing/u, "--mcp-only"],
  ["reparse-unchanged-notes", index, "AND (s.hash IS NULL OR s.hash<>f.hash)", "", /an unchanged refresh must not parse notes again/u, "--snapshot-only"],
  ["full-scan-for-single-file", index, 'if (work.changedPaths && meta.get("built"))', "if (false)", /a file event only indexes the affected source/u, "--snapshot-only"],
  ["report-lag-as-current", snapshot, 'lagNotes ? "lagging" : "current"', '"current"', /a changed cache hash is reported/u, "--snapshot-only"],
  ["show-stale-links", snapshot, / AND f\.hash=s\.hash/gu, "", /stale backlinks must be filtered/u, "--snapshot-only"],
  ["do-not-name-incomplete-sources", snapshot, "incompleteSources: namedSources", "incompleteSources: []", /the index names incomplete sources/u, "--resolution-only"],
  ["unbounded-queue", queue, "if (pending.size >= MAX_PENDING)", "if (false)", /the ninth distinct request must be refused/u, "--snapshot-only"],
  ["timeout-retryable", queue, 'unavailable("link_snapshot_timeout", false)', 'unavailable("link_snapshot_timeout", true)', /an unchanged snapshot timeout must not be retried/u, "--snapshot-only"],
  ["overlapping-workers", queue, "last.then(() => runSnapshot(query))", "Promise.resolve().then(() => runSnapshot(query))", /query workers must never overlap/u, "--snapshot-only"],
  ["review-n1-ignore-incomplete-backlinks", snapshot, "!degraded && (incomplete.size === 0 || incompleteSourcesCannotLink(db, cached, physical, this.reductions))", "!degraded", /an incomplete source that names the note withholds its backlinks/u, "--resolution-only"],
  ["review-n2-ignore-lag-count", snapshot, 'if (reason === "pending")\n            lagNotes++;', "", /a changed cache hash is reported/u, "--snapshot-only"],
  ["review-n3-ignore-data-version", snapshot, "if (dataVersion !== this.version)", "if (this.version === -1)", /a changed cache hash is reported/u, "--snapshot-only"],
  ["review-n4-ignore-extraction-reason", index, 'const reason = !parsed.complete ? parsed.limitReason : parsed.references.length > maxReferences ? "cap" : null;', "const reason = null;", /a parser limit names the actual source/u, "--snapshot-only"],
  ["review-n5-skip-schema-rebuild", index, "if (schemaVersion(db) !== INDEX_VERSION) {", "if (schemaVersion(db) === undefined) {", /reopening after a schema change must recreate the tables/u, "--snapshot-only"],
  ["review-n6-unbounded-worker-heap", queue, "resourceLimits: { maxOldGenerationSizeMb: 96, maxYoungGenerationSizeMb: 8 },", "", /workers run with a bounded old generation/u, "--snapshot-only"],
  ["review-v6-idle-workers-stay-alive", queue, "this.idle = setTimeout(() => { void this.close(); }, this.idleMs).unref();", "", /idle index and query workers must exit/u, "--snapshot-only"],
  ["review-n7-hide-reference-ceiling", index, 'parsed.references.length > maxReferences ? "cap" : null', "null", /exceeding the reference ceiling must name the source/u, "--snapshot-only"],
  // Cases that only the refresh suite can see run `node --test scripts/test-headless-link-refresh.mjs`.
  ["review-v7-drop-newer-index", index, 'if (indexVersionRelation(stored) === "newer")', "if (false)", /a server never drops or rewrites an index of a newer schema version/u, "--refresh-suite"],
  ["review-v7-publish-without-version-guard", index, "if (stored !== INDEX_VERSION)", "if (false)", /an older server mid-build cannot publish into an index rebuilt by a newer one/u, "--refresh-suite"],
  ["review-v7-reader-reports-newer-as-building", snapshot, 'if (relation === "newer")', "if (false)", /a server never drops or rewrites an index of a newer schema version/u, "--refresh-suite"],
  ["review-v7-newer-code-not-public", errors, '"link_index_version_newer",', "", /link_index_version_newer/u, "--mcp-only"],
  ["review-v7-corrupt-code-not-public", errors, '"link_snapshot_corrupt",', "", /link_snapshot_corrupt/u, "--mcp-only"],
  ["review-v7-proof-always-complete", snapshot, "return !!cached.proof && !!names && cannotBeLinked(cached.proof, target, names);", "return true;", /pending or oversized source only withholds/u, "--refresh-suite"],
  ["review-v7-proof-ignores-encodings", proof, "if (!/[%&\\\\]/u.test(text))", "if (true)", /pending or oversized source only withholds/u, "--refresh-suite"],
  ["review-v7-proof-ignores-aliases", proof, 'for (const key of ["aliases", "alias"])', "for (const key of [])", /pending or oversized source only withholds/u, "--refresh-suite"],
  ["review-v7-proof-trusts-truncated-cache", proof, "length(CAST(content AS BLOB)) = size", "length(CAST(content AS BLOB)) >= 0", /evidence is missing/u, "--refresh-suite"],
  ["review-v7-proof-without-source-ceiling", proof, "MAX_PROOF_SOURCE_BYTES = 4 * 1024 * 1024", "MAX_PROOF_SOURCE_BYTES = 64 * 1024 * 1024", /evidence is missing/u, "--refresh-suite"],
  ["review-v7-proof-without-source-count-ceiling", proof, "MAX_PROOF_SOURCES = 128", "MAX_PROOF_SOURCES = 1000000", /evidence is missing/u, "--refresh-suite"],
  ["review-v7-proof-cache-ignores-edits", proof, "if (kept?.hash !== hash || kept.size !== size)", "if (!kept)", /pending or oversized source only withholds/u, "--refresh-suite"],
  ["review-v7-proof-counts-the-target-itself", proof, "if (source === self)", "if (false)", /pending or oversized source only withholds/u, "--refresh-suite"],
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
    const args = focus === "--refresh-suite" ? ["--test", "scripts/test-headless-link-refresh.mjs"] : ["scripts/test-headless-note-links.mjs"];
    if (focus && focus !== "--refresh-suite") args.push(focus);
    result = spawnSync(process.execPath, args, { cwd: root, encoding: "utf8", timeout: 300_000 });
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
