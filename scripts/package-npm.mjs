/**
 * Builds the npm archive: server, setup command and the Obsidian plugins of
 * the same commit. Refuses a dirty worktree, like the Bridge bundle.
 */
import { execFileSync } from "node:child_process";
import { cpSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const npm = (...args) =>
  execFileSync(process.env.npm_execpath ? process.execPath : "npm", [...(process.env.npm_execpath ? [process.env.npm_execpath] : []), ...args], {
    cwd: root,
    encoding: "utf8",
    shell: !process.env.npm_execpath && process.platform === "win32",
    stdio: ["ignore", "pipe", "inherit"],
  });

const { version } = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
npm("run", "build");
npm("run", "build:bridge-bundle");
const target = path.join(root, "bridge-bundle");
rmSync(target, { recursive: true, force: true });
cpSync(path.join(root, "out", "bridge-bundle", `optimike-bridge-bundle-v${version}`), target, { recursive: true });
const { bundle } = JSON.parse(readFileSync(path.join(target, "bridge-bundle.json"), "utf8"));
if (bundle.version !== version) throw new Error("The plugin bundle and the package have different versions.");
const [packed] = JSON.parse(npm("pack", "--json", "--ignore-scripts"));
for (const file of ["bridge-bundle/bridge-bundle.json", "llms-install.md", "dist/setup/cli.js", "dist/setup/launch.js"]) {
  if (!packed.files.some((entry) => entry.path === file)) throw new Error(`The package does not contain ${file}.`);
}
console.log(JSON.stringify({ file: path.join(root, packed.filename), version, commit: bundle.sourceCommit, integrity: packed.integrity, size: packed.size }));
