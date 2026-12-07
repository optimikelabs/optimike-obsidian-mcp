// Read-only: prints where os.tmpdir() really is, next to the runner folders, so a
// log shows which volume the tests used. Changes nothing and never fails a job.
import { realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const where = (label, value) => {
  if (!value) return { label, line: `${label.padEnd(17)} <unset>` };
  try {
    const real = realpathSync.native(value);
    const device = statSync(real, { bigint: true }).dev;
    return { label, real, device, line: `${label.padEnd(17)} ${real} | volume ${path.parse(real).root} | device ${device}` };
  } catch (error) {
    return { label, line: `${label.padEnd(17)} ${value} | unreadable (${error.code ?? error.message})` };
  }
};

const entries = [
  where("os.tmpdir()", os.tmpdir()),
  where("TEMP", process.env.TEMP),
  where("TMP", process.env.TMP),
  where("RUNNER_TEMP", process.env.RUNNER_TEMP),
  where("GITHUB_WORKSPACE", process.env.GITHUB_WORKSPACE),
];
console.log(`Runner OS: ${process.env.RUNNER_OS ?? process.platform} ${process.env.ImageOS ?? ""} ${process.env.ImageVersion ?? ""}`.trim());
for (const { line } of entries) console.log(line);

const [tmp, , , runner, workspace] = entries;
if (tmp.device !== undefined && workspace.device !== undefined) {
  console.log(`os.tmpdir() is ${tmp.device === workspace.device ? "on" : "not on"} the volume of GITHUB_WORKSPACE.`);
}
if (process.platform === "win32" && tmp.real && runner.real &&
    path.relative(runner.real, tmp.real).startsWith("..")) {
  console.log("::warning title=Temporary folder::os.tmpdir() is not under RUNNER_TEMP; tests use the system disk.");
}
