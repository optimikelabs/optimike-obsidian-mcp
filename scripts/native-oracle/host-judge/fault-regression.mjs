import { execFile as exec } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";

const { values } = parseArgs({ options: {
  deb: { type: "string" }, "xvfb-root": { type: "string" },
  "review-faults": { type: "string" }, "out-dir": { type: "string" },
} });
if (!values.deb || !values["review-faults"] || !values["out-dir"]) {
  throw new Error("Usage: fault-regression.mjs --deb FILE --review-faults DIR --out-dir NEW_DIR");
}
const review = await realpath(values["review-faults"]);
const out = resolve(values["out-dir"]);
await mkdir(out);
const scratch = await mkdtemp(join(homedir(), "tmp", "parity-fault-regression-"));
const run = fileURLToPath(new URL("./run.mjs", import.meta.url));
const command = promisify(exec);
const mcp = "optimike-banc-serveur-1";
const frontmatter = "readMarkdownFrontmatter.js";
const links = "obsidianRestAPI/vaultCache/markdownLinkResolver.js";
const operon = "operon/filesystemFormat.js";
const bases = "baseQueryFilter.js";
const tests = [
  ["F0", "F0-noop.js", frontmatter, null],
  ["F1", "F1-fm-int-string.js", frontmatter, "read-typed"],
  ["F2", "F2-link-tiebreak.js", links, "links-fixed-resolved"],
  ["F2b", "F2b-link-none.js", links, "links-fixed-resolved"],
  ["F3", "F3-task-due.js", operon, "operon-fixed", "due"],
  ["F3b", "F3b-task-done-open.js", operon, "operon-fixed", "checkbox"],
  ["F4", "F4-fm-throws.js", frontmatter, "read-typed", null, "INTERNAL_ERROR"],
  ["Fgt", null, bases, "scan-score"],
];
const health = () => command("docker", ["inspect", "--format", "{{.Image}} {{.State.StartedAt}} {{.RestartCount}}", mcp])
  .then(({ stdout }) => stdout.trim());
const checksums = async () => (await command("docker", ["exec", mcp, "sha256sum",
  ...[bases, frontmatter, links, operon].map((target) => "/app/dist/services/" + target),
])).stdout;
const results = [];
try {
  const before = await checksums();
  const deployment = await health();
  const score = join(scratch, bases);
  await command("docker", ["cp", mcp + ":/app/dist/services/" + bases, score]);
  const original = await readFile(score, "utf8");
  const comparison = "Number(actual) > Number(operand)";
  if (original.split(comparison).length !== 2) throw new Error("Expected exactly one numeric gt case");
  await writeFile(score, original.replace(comparison, "Number(actual) < Number(operand)"), "utf8");
  const args = [run, "--deb", resolve(values.deb)];
  if (values["xvfb-root"]) args.push("--xvfb-root", resolve(values["xvfb-root"]));
  for (const [id, file, target, expected, field, reason] of tests) {
    const cycleOut = join(out, id);
    const fault = file ? join(scratch, file) : score;
    if (file) await copyFile(join(review, file), fault);
    let exit = 0;
    try {
      await command(process.execPath, [...args, "--fault-file", fault, "--fault-target", target, "--out-dir", cycleOut],
        { timeout: 380_000 });
    } catch (error) {
      exit = Number.isInteger(error.code) ? error.code : 1;
    }
    const files = await readdir(cycleOut).catch(() => []);
    const verdict = files.length === 1 ? JSON.parse(await readFile(join(cycleOut, files[0]), "utf8")) : null;
    const check = verdict?.checks.find((item) => item.id === expected && item.status === "divergence");
    const reported = expected
      ? exit === 2 && verdict?.status === "divergence" && Boolean(check) &&
        (!field || check.fixture?.changedFields?.includes(field)) && (!reason || check.reason === reason)
      : exit === 0 && verdict?.status === "pass";
    const result = { id, exit, status: verdict?.status ?? "missing", divergences: verdict?.divergences,
      targeting: expected, detected: Boolean(reported) };
    results.push(result);
    console.log(JSON.stringify(result));
  }
  if (before !== await checksums() || deployment !== await health()) throw new Error("Permanent server changed during regression");
  const detected = results.slice(1).filter((result) => result.detected).length;
  await writeFile(join(out, "summary.json"), JSON.stringify({ detected, total: 7, serviceUnchanged: true, results }, null, 2) + "\n");
  if (!results.every((item) => item.detected)) process.exitCode = 1;
} finally {
  await rm(scratch, { recursive: true, force: true });
}
