import { mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { requireBenchMarkers } from "./bench-markers.mjs";
import { incompleteStreak } from "./verdict.mjs";

export async function publishVerdict(vault, state, input) {
  await requireBenchMarkers(vault);
  const root = join(state, "juge");
  const verdict = JSON.parse(await readFile(input, "utf8"));
  const { recordedAt, runId } = verdict;
  const timestamp = new Date(recordedAt).toISOString();
  if (!/^[0-9a-f-]{36}$/u.test(runId) || timestamp !== recordedAt) throw new Error("invalid-verdict");
  await mkdir(root, { mode: 0o750, recursive: true });
  let previous;
  try {
    previous = JSON.parse(await readFile(join(root, "dernier.json"), "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
  }
  verdict.incompleteStreak = incompleteStreak(verdict, previous);
  const report = JSON.stringify(verdict, null, 2) + "\n";
  const historyName = timestamp.replaceAll(":", "-") + "-" + runId + ".json";
  for (const name of [historyName, "dernier.json"]) {
    const temporary = join(root, "." + runId + ".tmp");
    await writeFile(temporary, report, { mode: 0o640, flag: "wx", flush: true });
    await rename(temporary, join(root, name));
  }
  const history = (await readdir(root)).filter((name) => /^\d{4}-.*-[0-9a-f-]{36}\.json$/u.test(name)).sort();
  for (const name of history.slice(0, Math.max(0, history.length - 672))) await unlink(join(root, name));
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.stdout.write(await publishVerdict("/source", "/state", "/input/verdict.json"));
  } catch {
    console.error("Verdict publication refused");
    process.exitCode = 1;
  }
}
