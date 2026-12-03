import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { pinnedDigest } from "./corpus.mjs";

const oracle = fileURLToPath(new URL(".", import.meta.url));
const approved = JSON.parse(await readFile(new URL("../../src/services/nativeOracleVersions.json", import.meta.url), "utf8"));
const github = "https://github.com/";
const api = "https://api.github.com/repos/";
const sources = { obsidian: "obsidianmd/obsidian-releases", operon: "hasanyilmaz/operon" };
const semver = /^\d{1,3}\.\d{1,3}\.\d{1,3}$/u;
const shell = { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" };

function execute(program, args, capture = false) {
  const result = spawnSync(program, args, { env: shell, encoding: "utf8", stdio: capture ? "pipe" : "inherit", timeout: 150_000 });
  if (result.status !== 0) throw new Error("Oracle command failed: " + basename(program));
  return result.stdout;
}

function version(value) {
  const normalized = typeof value === "string" ? value.replace(/^v/u, "") : "";
  if (!semver.test(normalized)) throw new Error("Expected an exact X.Y.Z release");
  return normalized;
}

function fetchJson(url) {
  return JSON.parse(execute("/usr/bin/curl", ["-fLsS", "--retry", "2", "--max-time", "30", url], true));
}

export function discoverVersions() {
  return Object.fromEntries(Object.entries(sources).map(([key, repo]) =>
    [key, version(fetchJson(api + repo + "/releases/latest").tag_name)]));
}

async function download(repo, tag, name, dir, expectedHash) {
  const target = join(dir, name);
  const url = github + repo + "/releases/download/" + tag + "/" + name;
  execute("/usr/bin/curl", ["-fLsS", "--retry", "2", "--max-time", "120", "-o", target, url]);
  if (expectedHash && await digest(target) !== expectedHash) throw new Error("Release asset SHA-256 mismatch");
  return target;
}

async function digest(file) {
  const { createReadStream } = await import("node:fs");
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  return hash.digest("hex");
}

async function assets(target, directory, paths, includeOperon) {
  const obsidian = version(target.obsidian);
  await mkdir(directory, { recursive: true });
  const deb = paths.deb ?? await download(sources.obsidian, "v" + obsidian, "obsidian_" + obsidian + "_amd64.deb", directory,
    obsidian === approved.obsidian ? pinnedDigest : undefined);
  let operon = paths.operon;
  if (includeOperon && !operon) {
    const number = version(target.operon);
    let release;
    try { release = fetchJson(api + sources.operon + "/releases/tags/" + number); }
    catch { release = fetchJson(api + sources.operon + "/releases/tags/v" + number); }
    if (version(release.tag_name) !== number) throw new Error("Unexpected Operon release");
    operon = join(directory, "operon");
    await mkdir(operon, { recursive: true });
    for (const name of ["manifest.json", "main.js", "styles.css"]) {
      const asset = release.assets?.find(row => row.name === name);
      if (!asset && name === "styles.css") continue;
      if (!asset) throw new Error("Missing official Operon release asset: " + name);
      const sha = /^sha256:([a-f0-9]{64})$/u.exec(asset.digest ?? "")?.[1];
      await download(sources.operon, release.tag_name, name, operon, sha);
    }
  }
  if (operon) {
    const manifest = JSON.parse(await readFile(join(operon, "manifest.json"), "utf8"));
    if (manifest.id !== "operon" || manifest.version !== target.operon) throw new Error("Unexpected Operon package");
  }
  return { deb, operon, sha256: await digest(deb) };
}

function corpusCases(basesOnly) {
  const cases = [
    ["bases", []], ["rename-links", ["--rename-probe"]],
    ["rename-properties", ["--rename-property-probe"]], ["path-spaces", ["--path-spaces-probe"]],
    ...[1729, 2718].map(seed => ["metadata-" + seed, ["--input", join(oracle, "fixtures", "fuzz", "seed-" + seed + ".input.json")]]),
  ];
  if (basesOnly) return cases.slice(0, 1);
  for (const zone of ["UTC", "Europe/Paris"]) {
    for (const seed of [undefined, 265, zone === "UTC" ? 2718 : 1729]) {
      const args = ["--operon-zone", zone, ...(seed === undefined ? [] : ["--operon-seed", String(seed)])];
      cases.push(["operon-" + zone.replace("/", "-") + (seed === undefined ? "" : "-" + seed), args]);
    }
  }
  return cases;
}

const recorded = {
  bases: "version-bases-1.15.1.json",
  "rename-links": "rename-links-1.15.1.json",
  "rename-properties": "rename-property-links-1.15.1.json",
  "path-spaces": "path-spaces-1.15.1.json",
  "metadata-1729": "fuzz/seed-1729.native.json",
  "metadata-2718": "fuzz/seed-2718.native.json",
  "operon-UTC": "operon-scheduling-utc.json",
  "operon-Europe-Paris": "operon-scheduling-paris.json",
  "operon-UTC-265": "operon-scheduling-review-utc.json",
  "operon-Europe-Paris-265": "operon-scheduling-review-europe-paris.json",
  "operon-UTC-2718": "operon-scheduling-seed-2718.json",
  "operon-Europe-Paris-1729": "operon-scheduling-seed-1729.json",
};

function taskIds(text) {
  return [...String(text ?? "").matchAll(/(?:\{\{operonId:: |^operonId: )([a-z0-9]{7})/gmu)].map(match => match[1]);
}

function newTaskIds(record) {
  const existing = new Set(taskIds(record.before));
  return [...new Set(taskIds(record.after).filter(id => !existing.has(id)))];
}

function normalizeNewId(record) {
  if (typeof record.after !== "string") return record;
  const generated = newTaskIds(record);
  return { ...record, after: record.after.replace(/(\{\{operonId:: |^operonId: )([a-z0-9]{7})/gmu,
    (original, prefix, id) => generated.includes(id) ? prefix + "<generated-" + generated.indexOf(id) + ">" : original) };
}

function labelGeneratedIds(captures) {
  const labels = new Map();
  for (const [scope, record] of captures) {
    for (const [index, id] of newTaskIds(record).entries()) {
      if (!labels.has(id)) labels.set(id, "<generated:" + scope + ":" + index + ">");
    }
  }
  return labels;
}

function behavior(record) {
  const { basesApi, files, notes, bases, rename, operon, plugins } = record;
  const plugin = plugins?.basesBridge && { status: plugins.basesBridge.status };
  const { version: _version, artifactDigest: _digest, cases, create, creates, filters, periodic, ...operonData } = operon ?? {};
  const generated = labelGeneratedIds([
    ...(create ? [["create", create]] : []),
    ...(creates ?? []).map(row => ["create:" + row.id, row]),
    ...(periodic ?? []).flatMap(row => (row.sources ?? []).map(source => [row.periodicKind + ":" + source.path, source])),
    ...(cases ?? []).map(row => ["case:" + row.name, row]),
  ]);
  return { basesApi, files, notes,
    bases: Object.fromEntries((bases ?? []).map(view => [view.path, view])), rename,
    ...(plugin && { basesBridge: plugin }),
    ...(operon && { operon: { ...operonData,
      ...(cases?.length && { cases: Object.fromEntries(cases.map(row => [row.name, normalizeNewId(row)])) }),
      ...(create && { create: normalizeNewId(create) }),
      ...(periodic?.length && { periodic: periodic.map(row => ({ ...row, ...(row.sources && { sources: row.sources.map(normalizeNewId) }) })) }),
      ...(creates?.length && { creates: Object.fromEntries(creates.map(row => [row.id, normalizeNewId(row)])) }),
      ...(filters?.length && { filters: Object.fromEntries(filters.map(row => [row.id, { ...row, ...(row.ids && { ids: row.ids.map(id => generated.get(id) ?? id).sort() }) }])) }),
    } }),
  };
}

export function compareCaptures(before, after) {
  if (before.status !== "captured" || after.status !== "captured" || before.corpusDigest !== after.corpusDigest ||
      before.corpus !== after.corpus || before.filesystem !== after.filesystem) {
    throw new Error("Capture pairs must use the same corpus and filesystem");
  }
  const changes = [];
  function visit(previous, current, path) {
    if (Object.is(previous, current)) return;
    if (previous && current && typeof previous === "object" && typeof current === "object" &&
        Array.isArray(previous) === Array.isArray(current)) {
      const keys = [...new Set([...Object.keys(previous), ...Object.keys(current)])].sort();
      for (const key of keys) visit(previous[key], current[key], [...path, key]);
    } else changes.push({ path, before: previous ?? null, after: current ?? null });
  }
  visit(behavior(before), behavior(after), []);
  return changes;
}

async function main() {
  const { values } = parseArgs({ options: {
    out: { type: "string" }, "app-version": { type: "string" }, "operon-version": { type: "string" },
    "before-app": { type: "string" }, "after-deb": { type: "string" }, "before-deb": { type: "string" },
    "operon-dir": { type: "string" }, "before-operon-dir": { type: "string" }, "bases-bridge-dir": { type: "string" },
    "xvfb-root": { type: "string" }, force: { type: "boolean" }, "bases-only": { type: "boolean" },
    discover: { type: "boolean" },
  } });
  if (values.discover) { console.log(JSON.stringify(discoverVersions())); return; }
  if (!values.out) throw new Error("Supply --out with a new report directory");
  if (!/microsoft|wsl/iu.test((await readFile("/proc/sys/kernel/osrelease", "utf8")))) {
    throw new Error("Native version tracking requires an isolated WSL runner");
  }
  const baseline = { ...approved, obsidian: version(values["before-app"] ?? approved.obsidian) };
  const latest = values["app-version"] && (values["operon-version"] || values["bases-only"]) ? {} : discoverVersions();
  const candidate = {
    obsidian: version(values["app-version"] ?? latest.obsidian),
    operon: version(values["operon-version"] ?? latest.operon ?? approved.operon), basesBridge: approved.basesBridge,
  };
  const out = resolve(values.out);
  await mkdir(out);
  assert.equal(execFileSync("/usr/bin/findmnt", ["-n", "-o", "FSTYPE", "--target", out], { encoding: "utf8", env: shell }).trim(), "ext4");
  const report = { baseline, candidate, results: [] };
  const save = () => writeFile(join(out, "report.json"), JSON.stringify(report, null, 2) + "\n");
  if (!values.force && baseline.obsidian === candidate.obsidian && baseline.operon === candidate.operon) {
    report.status = "unchanged";
    await save();
    console.log("No unreviewed upstream release.");
    return;
  }

  const includeOperon = !values["bases-only"];
  const reuseRecorded = !values["before-app"] && !values["before-deb"] && !values["before-operon-dir"];
  const archives = reuseRecorded ? undefined : await assets(baseline, join(out, "assets-before"),
    { deb: values["before-deb"], operon: values["before-operon-dir"] }, includeOperon);
  const changedArchives = await assets(candidate, join(out, "assets-after"),
    { deb: values["after-deb"] ?? (candidate.obsidian === baseline.obsidian ? archives?.deb : undefined),
      operon: values["operon-dir"] ?? (candidate.operon === baseline.operon ? archives?.operon : undefined) }, includeOperon);
  for (const [name, args] of corpusCases(values["bases-only"])) {
    const observe = async (phase, target, pkg) => {
      const capture = join(out, name + "." + phase + ".json");
      const extra = name.startsWith("operon-") ? ["--operon-dir", pkg.operon] :
        name === "bases" && values["bases-bridge-dir"] ? ["--bases-bridge-dir", values["bases-bridge-dir"]] : [];
      execute(process.execPath, [join(oracle, "capture.mjs"), "--compare-versions", "--out", capture,
        "--deb", pkg.deb, "--app-version", target.obsidian, "--app-sha256", pkg.sha256,
        ...(values["xvfb-root"] ? ["--xvfb-root", values["xvfb-root"]] : []), ...extra, ...args]);
      return JSON.parse(await readFile(capture, "utf8"));
    };
    const collectionGaps = record => record ? [
      ...(record.operon?.status === "unavailable" ? [record.operon.reason] : []),
      ...(record.bases ?? []).filter(view => ["view-emitted-no-data", "view-did-not-settle", "base-open-failed"].includes(view.reason))
        .map(view => view.path),
    ] : ["native-capture-failed"];
    const tryCapture = async (phase, target, pkg) => {
      try { return await observe(phase, target, pkg); }
      catch { console.error("Native capture did not complete for " + name + " (" + phase + ")."); }
    };
    const captureWithRetry = async (phase, target, pkg) => {
      const first = await tryCapture(phase, target, pkg);
      if (!collectionGaps(first).length) return first;
      const retry = await tryCapture(phase + "-retry", target, pkg);
      return retry && collectionGaps(retry).length <= collectionGaps(first).length ? retry : first;
    };
    const before = archives ? await captureWithRetry("before", baseline, archives)
      : JSON.parse(await readFile(join(oracle, "fixtures", recorded[name]), "utf8"));
    if (before && (before.obsidianVersion !== baseline.obsidian ||
        (name.startsWith("operon-") && before.operon?.status !== "unavailable" && before.operon?.version !== baseline.operon))) {
      throw new Error("The recorded baseline does not match the approved versions");
    }
    const after = await captureWithRetry("after", candidate, changedArchives);
    const gaps = { before: collectionGaps(before), after: collectionGaps(after) };
    if (!before || !after) {
      report.results.push({ case: name, gaps, changes: [], unconfirmed: [] });
      await save();
      continue;
    }
    const changes = compareCaptures(before, after);
    const uncertain = change => (change.path[0] === "bases" && [...gaps.before, ...gaps.after].includes(change.path[1])) ||
      (change.path[0] === "operon" && [before, after].some(record => record.operon?.status === "unavailable"));
    report.results.push({ case: name, gaps, changes: changes.filter(change => !uncertain(change)),
      unconfirmed: changes.filter(uncertain) });
    await save();
  }
  report.status = report.results.some(result => result.gaps.before.length || result.gaps.after.length) ? "comparison-incomplete" : "compared";
  report.changeCount = report.results.reduce((total, result) => total + result.changes.length, 0);
  await save();
  console.log("Observed " + report.changeCount + " behavior changes across " + report.results.length + " synthetic capture pairs.");
  if (report.status === "comparison-incomplete") {
    console.error("Some native observations remain unavailable after a retry; see the report.");
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
