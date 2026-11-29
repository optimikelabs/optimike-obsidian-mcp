import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { runReplay } from "../replay.mjs";
import { materialize } from "./corpus.mjs";
import { difference, minimize, targetMismatches } from "./reduce.mjs";

const launcher = fileURLToPath(new URL("../capture.mjs", import.meta.url));
const fixtures = fileURLToPath(new URL("../fixtures/fuzz/", import.meta.url));
const sha = (value) => createHash("sha256").update(value).digest("hex");
const json = (path, data) => writeFile(path, JSON.stringify(data, null, 2) + "\n", { flag: "wx" });

function seeds(values) {
  const result = (values.seed ?? []).map((input) => {
    if (!/^\d+$/u.test(input)) throw new Error("Seed must be an unsigned 32-bit integer");
    const spec = { seed: Number(input) };
    materialize(spec);
    return spec.seed;
  });
  if (!result.length || result.length !== new Set(result).size) throw new Error("Give one or more distinct --seed values");
  return result;
}

function nativeCapture({ input, capture, deb, display, signal }) {
  if (signal.aborted) throw signal.reason;
  const args = [launcher, "--input", input, "--out", capture, "--deb", resolve(deb)];
  if (display) args.push("--xvfb-root", resolve(display));
  return new Promise((accept, reject) => {
    const child = spawn(process.execPath, args, {
      env: { PATH: "/usr/bin:/bin", HOME: homedir(), LANG: "C.UTF-8", TZ: "UTC" },
      stdio: ["ignore", "ignore", "ignore"],
    });
    const stop = () => child.kill("SIGTERM");
    signal.addEventListener("abort", stop, { once: true });
    child.once("error", reject);
    child.once("close", (code) => {
      signal.removeEventListener("abort", stop);
      if (code === 0) accept();
      else reject(new Error("Native capture subprocess failed with exit " + code));
    });
  });
}

async function campaign(options) {
  if (process.platform !== "linux") throw new Error("Native campaigns run on unprivileged Linux under Xvfb");
  if (!options.deb || !options.out) throw new Error("Give --deb and a new --out directory");
  const selected = seeds(options);
  if (options["seed-captures"] && !options["seed-catalog"]) {
    throw new Error("--seed-captures requires --seed-catalog");
  }
  const scratchRoot = join(homedir(), "tmp");
  await mkdir(scratchRoot, { recursive: true });
  const scratch = await mkdtemp(join(scratchRoot, "oracle-fuzz-campaign-"));
  const abort = new AbortController();
  const cancel = () => abort.abort();
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  try {
    await mkdir(resolve(options.out));
    const output = resolve(options.out);
    const summary = [];
    for (const seed of selected) {
      if (abort.signal.aborted) throw abort.signal.reason;
      const memo = new Map();
      const counters = { nativeCaptures: 0, replayed: 0 };
      const evaluate = async (spec) => {
        const { corpusDigest } = materialize(spec);
        if (memo.has(corpusDigest)) return memo.get(corpusDigest);
        const input = join(scratch, corpusDigest + ".input.json");
        const capture = join(scratch, corpusDigest + ".native.json");
        await json(input, spec);
        if (options["seed-captures"] && !spec.omit?.length) {
          await writeFile(capture, await readFile(join(options["seed-catalog"], "seed-" + seed + ".native.json")), { flag: "wx" });
        } else {
          await nativeCapture({ input, capture, deb: options.deb, display: options["xvfb-root"], signal: abort.signal });
          counters.nativeCaptures++;
        }
        const { report, digest } = await runReplay({ ...options, input, capture, scratch });
        counters.replayed++;
        const observation = { report, digest, capture };
        memo.set(corpusDigest, observation);
        return observation;
      };
      const initial = { seed };
      const observation = await evaluate(initial);
      const { report } = observation;
      const seedPath = join(output, "seed-" + seed);
      await mkdir(seedPath);
      await json(join(seedPath, "input.json"), initial);
      await writeFile(join(seedPath, "native.json"), await readFile(observation.capture), { flag: "wx" });
      await json(join(seedPath, "report.json"), report);
      const cases = [];
      const unique = new Map(targetMismatches(report).map((row) => [difference(row), row]));
      for (const [signature, mismatch] of unique) {
        const name = mismatch.surface + "-" + sha(signature).slice(0, 12);
        if (options["capture-only"]) break;
        const { spec, result } = await minimize(initial, mismatch, evaluate);
        const observed = targetMismatches(result.report).find((row) => difference(row) === signature);
        const path = join(seedPath, name);
        await mkdir(path);
        await json(join(path, "input.json"), spec);
        await writeFile(join(path, "native.json"), await readFile(result.capture), { flag: "wx" });
        await json(join(path, "mismatch.json"), observed);
        cases.push({ name, severity: observed.severity, surface: observed.surface, scope: observed.scope });
        console.log("Seed " + seed + ": reduced " + name);
      }
      summary.push({ seed, cases, mismatches: unique.size, ...counters,
        legacyQueryDifferences: report.mismatches.length - targetMismatches(report).length,
        refusals: report.refusals, unavailable: report.unavailable });
      await writeFile(join(output, "summary.json"), JSON.stringify(summary, null, 2) + "\n");
    }
  } finally {
    process.removeListener("SIGINT", cancel);
    process.removeListener("SIGTERM", cancel);
    await rm(scratch, { recursive: true, force: true });
  }
}

async function replaySeeds(options) {
  const catalog = resolve(options["seed-catalog"] ?? fixtures);
  for (const seed of seeds(options)) {
    const prefix = join(catalog, "seed-" + seed);
    const { digest } = await runReplay({
      ...options, input: prefix + ".input.json", capture: prefix + ".native.json",
    });
    if (options.check) {
      const expected = (await readFile(prefix + ".sha256", "utf8")).trim();
      if (digest !== expected) throw new Error("Replay drift for seed " + seed + ": " + digest);
    }
    console.log("Seed " + seed + ": " + digest);
  }
}

try {
  const { values } = parseArgs({ options: {
    seed: { type: "string", multiple: true }, dist: { type: "string" }, selector: { type: "string" },
    "selector-dist": { type: "string" }, out: { type: "string" }, deb: { type: "string" }, "xvfb-root": { type: "string" },
    "seed-catalog": { type: "string" }, "seed-captures": { type: "boolean" }, "capture-only": { type: "boolean" },
    replay: { type: "boolean" }, check: { type: "boolean" },
  } });
  if (!values.dist) throw new Error("Give --dist for the built runtime");
  if (values.replay) await replaySeeds({ ...values, scratch: join(homedir(), "tmp") });
  else await campaign(values);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
