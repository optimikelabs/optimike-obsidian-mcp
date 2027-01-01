import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { renameWithRetry } from "./files.js";
import { installRoot, onPath, PACKAGE_NAME, packageRoot, packageVersion } from "./paths.js";
import { SetupStop } from "./report.js";
import type { InstalledVersion } from "./state.js";

const run = promisify(execFile);
const versionsDirectory = (): string => path.join(installRoot(), "versions");

function npmCli(): string {
  const beside = path.dirname(fs.realpathSync(process.execPath));
  const candidates = [
    process.env.npm_execpath ?? "",
    path.join(beside, "node_modules", "npm", "bin", "npm-cli.js"),
    path.join(beside, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  ];
  const command = onPath("npm");
  if (command && process.platform !== "win32") candidates.push(fs.realpathSync(command));
  const found = candidates.find((file) => path.basename(file) === "npm-cli.js" && fs.existsSync(file));
  if (found) return found;
  throw new SetupStop("NPM_NOT_FOUND", "npm was not found beside Node.js.", "Ask the user to install Node.js from https://nodejs.org, then run the same command again.");
}

async function npm(args: string[], cwd: string): Promise<string> {
  // npx passes its own settings down; the nested npm must not inherit its target.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^npm_(config_(prefix|local_prefix|package|call|yes)|package_|lifecycle_|command$)/iu.test(key)),
  );
  const { stdout } = await run(process.execPath, [npmCli(), ...args], { cwd, env, windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
  return stdout;
}

type Packed = { filename: string; integrity: string };

/** Undefined only when npm does not have this version. */
async function publishedIntegrity(version: string, cwd: string): Promise<string | undefined> {
  try {
    return (JSON.parse((await npm(["view", `${PACKAGE_NAME}@${version}`, "dist.integrity", "--json"], cwd)) || "null") as string | null) ?? undefined;
  } catch (error) {
    if (!/E404/u.test(String((error as { stderr?: string }).stderr))) throw networkStop(error);
    return undefined;
  }
}

/**
 * npx has just installed this very package with its dependencies, and npm checked each archive.
 * When the fingerprint it recorded is the published one, a copy saves a second full installation.
 */
function npxTree(published: string): string | undefined {
  const tree = path.dirname(packageRoot);
  if (path.basename(path.dirname(path.dirname(tree))) !== "_npx") return undefined;
  try {
    const lock = JSON.parse(fs.readFileSync(path.join(tree, ".package-lock.json"), "utf8")) as { packages: Record<string, { integrity?: string }> };
    return lock.packages[`node_modules/${PACKAGE_NAME}`]?.integrity === published ? tree : undefined;
  } catch {
    return undefined;
  }
}

async function copyTree(from: string, to: string): Promise<void> {
  await fs.promises.mkdir(to, { recursive: true });
  const entries = await fs.promises.readdir(from, { withFileTypes: true });
  await Promise.all(
    entries
      .filter((entry) => entry.name !== ".bin")
      .map(async (entry) => {
        const [source, target] = [path.join(from, entry.name), path.join(to, entry.name)];
        if (entry.isDirectory()) await copyTree(source, target);
        else if (entry.isFile()) await fs.promises.copyFile(source, target, fs.constants.COPYFILE_FICLONE);
      }),
  );
}

/** Downloads the published archive; falls back to the running copy only when npm does not have this version. */
async function fetchArchive(version: string, published: string | undefined, staging: string): Promise<{ archive: string; integrity: string; source: string }> {
  const spec = `${PACKAGE_NAME}@${version}`;
  const output = await npm(["pack", published ? spec : packageRoot, "--json", "--ignore-scripts", "--pack-destination", staging], staging).catch(
    (error: unknown) => {
      throw networkStop(error);
    },
  );
  const [packed] = JSON.parse(output) as [Packed];
  const archive = path.join(staging, path.basename(packed.filename));
  const integrity = `sha512-${createHash("sha512").update(fs.readFileSync(archive)).digest("base64")}`;
  if (published && integrity !== published) {
    throw new SetupStop(
      "CHECKSUM_MISMATCH",
      `The archive of ${spec} does not have the fingerprint published by npm. It was not installed.`,
      "Do not work around this. Tell the user and stop.",
    );
  }
  return { archive, integrity, source: published ? "npm registry" : "the package this command runs from" };
}

function networkStop(error: unknown): SetupStop {
  // npm itself is missing: the network is not the cause.
  if (error instanceof SetupStop) return error;
  if (/EINTEGRITY/u.test(String((error as { stderr?: string }).stderr))) {
    return new SetupStop("CHECKSUM_MISMATCH", "npm refused a downloaded archive: its fingerprint is not the published one. It was not installed.", "Do not work around this. Tell the user and stop.");
  }
  const detail = String((error as { stderr?: string }).stderr || (error as Error).message)
    .split("\n")
    .filter((line) => /npm (ERR!|error)/iu.test(line))
    .slice(0, 3)
    .join(" ");
  return new SetupStop(
    "DOWNLOAD_FAILED",
    `npm could not download the package. ${detail}`,
    "Check the internet connection, proxy and free disk space with the user, then run the same command again.",
  );
}

function place(staging: string, version: string, integrity: string, source: string): InstalledVersion {
  const target = path.join(versionsDirectory(), `${version}-${randomUUID().slice(0, 8)}`);
  renameWithRetry(staging, target);
  return { version, integrity, source, directory: path.join(target, "node_modules", PACKAGE_NAME) };
}

/** Installs this package's version in its own directory. Older versions stay usable. */
export async function installVersion(): Promise<InstalledVersion> {
  const version = packageVersion();
  const staging = path.join(versionsDirectory(), `.staging-${randomUUID()}`);
  fs.mkdirSync(staging, { recursive: true, mode: 0o700 });
  try {
    const published = await publishedIntegrity(version, staging);
    const tree = published && npxTree(published);
    if (tree) {
      await copyTree(tree, path.join(staging, "node_modules"));
      return place(staging, version, published, "npm registry");
    }
    const { archive, integrity, source } = await fetchArchive(version, published, staging);
    fs.writeFileSync(path.join(staging, "package.json"), `${JSON.stringify({ private: true })}\n`);
    // --ignore-scripts: no dependency runs code of its own during installation.
    await npm(["install", archive, "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], staging).catch((error: unknown) => {
      throw networkStop(error);
    });
    fs.rmSync(archive, { force: true });
    return place(staging, version, integrity, source);
  } catch (error) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

export const versionIsUsable = (installed: InstalledVersion | undefined): boolean =>
  installed !== undefined && fs.existsSync(path.join(installed.directory, "dist", "setup", "launch.js"));

/** A file still used by an open AI session is left for the next run. */
export function pruneVersions(keep: InstalledVersion[]): void {
  const kept = keep.map((installed) => path.relative(versionsDirectory(), installed.directory).split(path.sep)[0]);
  for (const name of fs.readdirSync(versionsDirectory())) {
    if (kept.includes(name)) continue;
    try {
      // Windows refuses the rename while a program inside is running: all or nothing.
      const doomed = path.join(versionsDirectory(), `.old-${randomUUID()}`);
      fs.renameSync(path.join(versionsDirectory(), name), doomed);
      fs.rmSync(doomed, { recursive: true, force: true });
    } catch {
      // Next time.
    }
  }
}
