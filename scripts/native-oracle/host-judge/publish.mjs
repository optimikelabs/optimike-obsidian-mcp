import { mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

const root = "/state/juge";
const report = await readFile("/input/verdict.json", "utf8");
const { recordedAt, runId } = JSON.parse(report);
const timestamp = new Date(recordedAt).toISOString();
if (!/^[0-9a-f-]{36}$/u.test(runId) || timestamp !== recordedAt) throw new Error("invalid-verdict");
await mkdir(root, { mode: 0o750, recursive: true });
const historyName = timestamp.replaceAll(":", "-") + "-" + runId + ".json";
for (const name of [historyName, "dernier.json"]) {
  const temporary = join(root, "." + runId + ".tmp");
  await writeFile(temporary, report, { mode: 0o640, flag: "wx", flush: true });
  await rename(temporary, join(root, name));
}
const history = (await readdir(root)).filter((name) => /^\d{4}-.*-[0-9a-f-]{36}\.json$/u.test(name)).sort();
for (const name of history.slice(0, Math.max(0, history.length - 672))) await unlink(join(root, name));
