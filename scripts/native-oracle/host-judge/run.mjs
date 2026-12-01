import { execFile as exec } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { readiness, readSnapshotInput, writeSnapshotFiles } from "../snapshot-input.mjs";
import { compareSample, makeSample } from "./cases.mjs";
import { exitFor, summarize } from "./verdict.mjs";

const execFile = promisify(exec);
const here = dirname(fileURLToPath(import.meta.url));
const oracle = resolve(here, "..");
const json = (data) => JSON.stringify(data, null, 2) + "\n";
const { values } = parseArgs({ options: {
  "enable-synthetic-bench": { type: "boolean", default: false },
  deb: { type: "string" }, "xvfb-root": { type: "string" },
  cycles: { type: "string", default: "1" },
  "fault-file": { type: "string" }, "fault-target": { type: "string", default: "baseQueryFilter.js" }, "out-dir": { type: "string" },
} });
if (!values["enable-synthetic-bench"]) {
  console.log("Native parity judge disabled. Pass --enable-synthetic-bench to run it.");
  process.exit(0);
}
const cycles = Number(values.cycles);
const faultTargets = new Set([
  "baseQueryFilter.js", "readMarkdownFrontmatter.js",
  "obsidianRestAPI/vaultCache/markdownLinkResolver.js", "operon/filesystemFormat.js",
  "operon/contract.js", "obsidianRestAPI/vaultCache/markdownLinkReferences.js", "localBasesService.js",
]);
if (!values.deb || !Number.isInteger(cycles) || cycles < 1 || cycles > 10 ||
    (values["fault-file"] && (!values["out-dir"] || cycles !== 1 || !faultTargets.has(values["fault-target"])))) {
  throw new Error("Usage: run.mjs --enable-synthetic-bench --deb FILE [--xvfb-root DIR] [--cycles N] [--out-dir DIR]");
}

const source = "optimike-banc-serveur-1";
const volume = "optimike-banc_donnees";
const archive = resolve(values.deb);
const captureScript = join(oracle, "capture.mjs");
const tmp = join(homedir(), "tmp");
async function command(program, args, options = {}) {
  return (await execFile(program, args, { timeout: 110_000, maxBuffer: 40 * 1024 * 1024, ...options })).stdout;
}

async function compose(service, work, env, override) {
  const name = "optimike-judge-" + randomUUID();
  const args = ["compose", "-f", join(here, "compose.yaml")];
  if (override && service === "replay") args.push("-f", override);
  const fullEnv = { ...process.env, ...env, JUDGE_INPUT: work };
  try {
    return await command("docker", [...args, "run", "-T", "--rm", "--no-deps", "--name", name, service], { env: fullEnv });
  } catch (error) {
    // On timeout the client may have stopped while leaving its disposable job.
    // Use only the random name allocated for this invocation.
    await command("docker", ["rm", "-f", name], { timeout: 8000 }).catch(() => {});
    throw error;
  }
}

async function cycle(offset) {
  let work;
  const runId = randomUUID();
  const start = performance.now();
  const startedAt = new Date().toISOString();
  const metrics = {};
  let stage = "inspect-deployment";
  let checks = [];
  let errorStage;
  let image;
  let env;
  let report;
  try {
    try {
      const result = await command("docker", ["inspect", "--format",
        '{{.Image}} {{.State.Running}}{{range .Mounts}}{{if eq .Destination "/data"}} {{.Name}}{{end}}{{end}}', source]);
      const [id, running, data] = result.trim().split(" ");
      if (!/^sha256:[a-f0-9]{64}$/u.test(id) || data !== volume) throw new Error("unexpected-deployment");
      image = id;
      env = { JUDGE_IMAGE: image, JUDGE_ORACLE: oracle, JUDGE_TEST_VOLUME: volume };
      if (running !== "true") throw new Error("test-server-not-running");
      stage = "stable-snapshot";
      const files = JSON.parse(await compose("snapshot", tmp, env));
      metrics.snapshotNotes = Object.keys(files).filter((path) => /\.md$/iu.test(path)).length;
      stage = "prepare-sample";
      const sample = makeSample(files, offset);
      if (Object.keys(readiness).some((path) => Object.hasOwn(sample.files, path))) throw new Error("reserved-probe-path");
      Object.assign(sample.files, readiness);
      await mkdir(tmp, { recursive: true });
      work = await mkdtemp(join(tmp, "parity-judge-"));
      const input = join(work, "snapshot.json");
      await writeFile(input, json({ files: sample.files, bases: sample.bases.map(({ path, view }) => ({ path, view })) }), { mode: 0o600 });
      const sealed = await readSnapshotInput(input);
      await writeSnapshotFiles(join(work, "vault"), sealed.files);
      await writeFile(join(work, "requests.json"), json(sample.requests), { mode: 0o600 });

      stage = "native-oracle";
      const nativeStart = performance.now();
      const capture = join(work, "native.json");
      const resourceFile = join(work, "native-resource.txt");
      const args = [captureScript, "--snapshot-input", input, "--deb", archive, "--out", capture];
      if (values["xvfb-root"]) args.push("--xvfb-root", resolve(values["xvfb-root"]));
      await command("/usr/bin/time", ["-f", "%M %U %S", "-o", resourceFile, process.execPath, ...args], {
        env: { ...process.env, OBSIDIAN_NATIVE_ORACLE_ENABLED: "true" },
      });
      const [maxRssKiB, userSeconds, systemSeconds] = (await readFile(resourceFile, "utf8")).trim().split(" ").map(Number);
      metrics.native = { seconds: (performance.now() - nativeStart) / 1000, maxRssKiB, userSeconds, systemSeconds };
      const native = JSON.parse(await readFile(capture, "utf8"));
      metrics.nativeVersion = native.obsidianVersion;

      stage = "snapshot-mcp";
      let override;
      if (values["fault-file"]) {
        const fault = await realpath(values["fault-file"]);
        override = join(work, "fault.json");
        await writeFile(override, json({ services: { replay: { volumes: [{
          type: "bind", source: fault, target: "/app/dist/services/" + values["fault-target"], read_only: true,
        }] } } }));
      }
      const replayStart = performance.now();
      const { results, resources } = JSON.parse(await compose("replay", work, env, override));
      metrics.mcp = { seconds: (performance.now() - replayStart) / 1000, ...resources };
      stage = "compare";
      checks = compareSample(sample, native, results, startedAt.slice(0, 10));
    } catch (error) {
      errorStage = stage;
      // Controlled stage and numeric exit information only. Child stderr or error
      // messages can include paths and content from the snapshot.
      if (Number.isInteger(error.code)) metrics.childExit = error.code;
    }
    report = {
      schemaVersion: 2, runId, startedAt, recordedAt: new Date().toISOString(), image,
      ...summarize(checks, errorStage), checks,
      faultInjection: Boolean(values["fault-file"]), ...(errorStage && { errorStage }),
      metrics: { ...metrics, elapsedSeconds: (performance.now() - start) / 1000 },
    };
    if (work) {
      await writeFile(join(work, "verdict.json"), json(report), { mode: 0o600 });
      if (!values["fault-file"]) report = JSON.parse(await compose("publish", work, env));
      if (values["out-dir"]) {
        await mkdir(values["out-dir"], { recursive: true });
        await writeFile(join(values["out-dir"], startedAt.replaceAll(":", "-") + "-" + runId + ".json"), json(report), { flag: "wx" });
      }
    }
  } finally {
    if (work) await rm(work, { recursive: true, force: true });
  }
  const { checks: _checks, ...summary } = report;
  console.log(JSON.stringify(summary));
  return report.status;
}

try {
  for (let index = 0; index < cycles; index++) {
    const offset = Math.floor(Date.now() / 1_800_000) * 3 + index * 3;
    const status = await cycle(offset);
    const code = exitFor(status);
    if (code && (!process.exitCode || code < process.exitCode)) process.exitCode = code;
  }
} catch {
  console.error("Judge could not publish or clean up the cycle");
  process.exitCode = 1;
}
