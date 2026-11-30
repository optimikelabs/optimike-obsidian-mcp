import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { matrixProbe } from "./bases-matrix.mjs";
import { validateCapture } from "./replay.mjs";

const { values } = parseArgs({ options: {
  capture: { type: "string" },
  dist: { type: "string", default: "dist" },
  out: { type: "string" },
  policy: { type: "string" },
} });
assert.ok(values.capture, "Give --capture");
const load = file => import(pathToFileURL(join(resolve(values.dist), file)).href);
const { compileHeadlessBaseView } = await load("services/headlessBaseView.js");
const { readMarkdownFrontmatter } = await load("services/readMarkdownFrontmatter.js");
const { MarkdownLinkResolver } = await load("services/obsidianRestAPI/vaultCache/markdownLinkResolver.js");
const native = JSON.parse(await readFile(values.capture, "utf8"));
validateCapture(native, matrixProbe);
assert.ok(["UTC", "Europe/Paris"].includes(native.timeZone));
process.env.TZ = native.timeZone;

const { notes, cases } = matrixProbe;
const resolver = MarkdownLinkResolver.fromPaths(["/Ready.md", "/Probe.md", ...Object.keys(notes).map(row => "/" + row)]);
const inputs = new Map(Object.entries(notes).map(([path, note]) => {
  const { frontmatter } = readMarkdownFrontmatter(note);
  return [path, { path, mtime: () => 0, note: key => frontmatter[key] ?? null,
    resolveLink: link => resolver.resolve("/" + path, link)?.path ?? link }];
}));
const observations = new Map([...inputs.keys()].map(path => [path, Object.create(null)]));
for (const view of native.bases) {
  assert.equal(view.status, "observed", view.path);
  assert.deepEqual(view.rows.map(item => item.path).sort(), [...inputs.keys()].sort(), view.path);
  for (const row of view.rows) Object.assign(observations.get(row.path), row.values);
}
const policy = values.policy ? new Set(JSON.parse(await readFile(values.policy, "utf8"))) : null;
const results = [];
let unexpected = 0;
for (const [path, input] of inputs) for (const { key, feature, signature, formula } of cases) {
  const observed = observations.get(path);
  const column = "formula." + key;
  assert.ok(Object.hasOwn(observed, column), "Missing native value for " + formula);
  const expected = observed[column];
  const kind = type => type === "missing" ? "null" : type === "datetime" ? "date" : type;
  const variants = signature.map(kind);
  const compared = ["if", "&&", "||"].includes(feature) ? variants.slice(0, 1) : variants;
  const shape = feature.startsWith("unicode.folder-") ? "file.inFolder:string"
    : feature.startsWith("unicode.") ? "==:string:string"
    : feature === "date.day-equality" ? "==:date:date"
    : feature.startsWith("date.") ? "date:string"
    : [feature, ...compared].join(":");
  const yaml = "formulas: " + JSON.stringify({ [key]: formula }) + "\nviews: [{type: table, name: Matrix}]\n";
  let status;
  let result;
  try {
    const value = compileHeadlessBaseView(yaml, "Matrix").computed(input)[key];
    result = value === undefined ? undefined : JSON.parse(JSON.stringify(value));
    try {
      assert.deepEqual(result, expected);
      status = "matches";
    } catch {
      status = "mismatch";
    }
  } catch (error) {
    if (error.details?.reasonCode !== "base_query_requires_obsidian") throw error;
    result = error.details.feature;
    status = "refused";
  }
  if (policy && (policy.has(shape) ? status !== "matches" : status !== "refused")) unexpected++;
  results.push({ key, path, shape, status, result, native: expected });
}
if (policy) {
  const measured = new Set(results.map(item => item.shape));
  for (const shape of policy) assert.ok(measured.has(shape), "No native matrix witness for " + shape);
}
const counts = Object.fromEntries(["matches", "mismatch", "refused"]
  .map(status => [status, results.filter(item => item.status === status).length]));
if (values.out) await writeFile(values.out, JSON.stringify({ timeZone: native.timeZone, counts, results }, null, 2) + "\n");
console.log(JSON.stringify({ zone: native.timeZone, cells: results.length, ...counts, unexpected }));
if (unexpected) process.exitCode = 1;
