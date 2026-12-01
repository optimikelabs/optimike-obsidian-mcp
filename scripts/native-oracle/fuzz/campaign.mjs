import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { isOracleEntryPoint, requireOracleLab } from "../opt-in.mjs";
import { refuseDeclaredVault, runReplay } from "../replay.mjs";
import { materialize } from "./corpus.mjs";
import { difference, minimize, targetMismatches } from "./reduce.mjs";

const launcher = fileURLToPath(new URL("../capture.mjs", import.meta.url));
const fixtures = fileURLToPath(new URL("../fixtures/fuzz/", import.meta.url));
const sha = (value) => createHash("sha256").update(value).digest("hex");
const json = (path, data) => writeFile(path, JSON.stringify(data, null, 2) + "\n", { flag: "wx" });
const exists = (path) => access(path).then(() => true, (error) => {
  if (error.code === "ENOENT") return false;
  throw error;
});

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
      env: { PATH: "/usr/bin:/bin", HOME: homedir(), LANG: "C.UTF-8", TZ: "UTC", ...requireOracleLab() },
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

export async function campaign(options, {
  captureNative = nativeCapture, replay = runReplay, scratchRoot = join(homedir(), "tmp"),
} = {}) {
  requireOracleLab();
  refuseDeclaredVault();
  if (!options.deb || !options.out) throw new Error("Give --deb and a new --out directory");
  const selected = seeds(options);
  if (options["seed-captures"] && !options["seed-catalog"]) {
    throw new Error("--seed-captures requires --seed-catalog");
  }
  await mkdir(scratchRoot, { recursive: true });
  const scratch = await mkdtemp(join(scratchRoot, "oracle-fuzz-campaign-"));
  const abort = new AbortController();
  const cancel = () => abort.abort();
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  try {
    if (!options.resume) await mkdir(resolve(options.out));
    else await access(resolve(options.out));
    const output = resolve(options.out);
    const summaryPath = join(output, "summary.json");
    const summary = options.resume && await exists(summaryPath)
      ? JSON.parse(await readFile(summaryPath, "utf8")) : [];
    for (const seed of selected) {
      if (abort.signal.aborted) throw abort.signal.reason;
      const memo = new Map();
      const counters = { nativeCaptures: 0, replayed: 0 };
      const evaluate = async (spec) => {
        const { corpusDigest } = materialize(spec);
        if (memo.has(corpusDigest)) return memo.get(corpusDigest);
        const prefix = join(scratch, seed + "-" + corpusDigest);
        const input = prefix + ".input.json";
        const capture = prefix + ".native.json";
        await json(input, spec);
        if (options["seed-captures"] && !spec.omit?.length) {
          await writeFile(capture, await readFile(join(options["seed-catalog"], "seed-" + seed + ".native.json")), { flag: "wx" });
        } else {
          await captureNative({ input, capture, deb: options.deb, display: options["xvfb-root"], signal: abort.signal });
          counters.nativeCaptures++;
        }
        const { report, digest } = await replay({ ...options, input, capture, scratch });
        counters.replayed++;
        const observation = { report, digest, capture };
        memo.set(corpusDigest, observation);
        return observation;
      };
      const initial = options["seed-captures"]
        ? JSON.parse(await readFile(join(options["seed-catalog"], "seed-" + seed + ".input.json"), "utf8"))
        : { seed, version: 2 };
      if (initial.seed !== seed || initial.omit?.length) throw new Error("Seed capture must use the full requested seed");
      const observation = await evaluate(initial);
      const { report } = observation;
      const seedPath = join(output, "seed-" + seed);
      const existing = options.resume && await exists(seedPath);
      if (existing) {
        const previous = JSON.parse(await readFile(join(seedPath, "report.json"), "utf8"));
        if (JSON.stringify(previous) !== JSON.stringify(report)) throw new Error("Cannot resume after replay drift for seed " + seed);
      } else {
        await mkdir(seedPath);
        await json(join(seedPath, "input.json"), initial);
        await writeFile(join(seedPath, "native.json"), await readFile(observation.capture), { flag: "wx" });
        await json(join(seedPath, "report.json"), report);
      }
      const cases = [];
      const unique = new Map(targetMismatches(report).map((row) => [difference(row), row]));
      for (const [signature, mismatch] of unique) {
        const name = mismatch.surface + "-" + sha(signature).slice(0, 12);
        if (options["capture-only"]) break;
        const path = join(seedPath, name);
        let observed;
        if (existing && await exists(path)) {
          const { report } = await replay({
            ...options, input: join(path, "input.json"), capture: join(path, "native.json"), scratch,
          });
          counters.replayed++;
          observed = targetMismatches(report).find((row) => difference(row) === signature);
          if (!observed) throw new Error("Saved case no longer reproduces: " + name);
          console.log("Seed " + seed + ": verified saved case " + name);
        } else {
          const { spec, result } = await minimize(initial, mismatch, evaluate);
          observed = targetMismatches(result.report).find((row) => difference(row) === signature);
          await mkdir(path);
          await json(join(path, "input.json"), spec);
          await writeFile(join(path, "native.json"), await readFile(result.capture), { flag: "wx" });
          await json(join(path, "mismatch.json"), observed);
          console.log("Seed " + seed + ": reduced " + name);
        }
        cases.push({ name, severity: observed.severity, surface: observed.surface, scope: observed.scope });
      }
      const entry = { seed, cases, mismatches: unique.size, ...counters,
        legacyQueryDifferences: report.mismatches.length - targetMismatches(report).length,
        refusals: report.refusals, unavailable: report.unavailable };
      const previous = summary.findIndex((row) => row.seed === seed);
      if (previous === -1) summary.push(entry);
      else summary[previous] = entry;
      await writeFile(summaryPath, JSON.stringify(summary, null, 2) + "\n");
    }
  } finally {
    process.removeListener("SIGINT", cancel);
    process.removeListener("SIGTERM", cancel);
    await rm(scratch, { recursive: true, force: true });
  }
}

async function replaySeeds(options) {
  refuseDeclaredVault();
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

if (isOracleEntryPoint(import.meta.url)) {
  try {
    requireOracleLab();
    const { values } = parseArgs({ options: {
      seed: { type: "string", multiple: true }, dist: { type: "string" }, selector: { type: "string" },
      "selector-dist": { type: "string" }, out: { type: "string" }, deb: { type: "string" }, "xvfb-root": { type: "string" },
      "seed-catalog": { type: "string" }, "seed-captures": { type: "boolean" }, "capture-only": { type: "boolean" },
      replay: { type: "boolean" }, check: { type: "boolean" }, resume: { type: "boolean" },
    } });
    if (!values.dist) throw new Error("Give --dist for the built runtime");
    if (values.replay) await replaySeeds({ ...values, scratch: join(homedir(), "tmp") });
    else {
      if (process.platform !== "linux") throw new Error("Native campaigns run on unprivileged Linux under Xvfb");
      await campaign(values);
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
