import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile, copyFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { pinnedDigest, pinnedVersion, viewType } from "./corpus.mjs";
import { loadCorpus } from "./fuzz/corpus.mjs";
import { renameProbe, renamePropertyProbe } from "./rename-probe.mjs";
import { pathSpacesProbe } from "./path-spaces-probe.mjs";
import { operonScheduleProbe } from "./operon-scheduling.mjs";

const tools = dirname(fileURLToPath(import.meta.url));
const clean = { PATH: "/usr/bin:/bin", LANG: "C.UTF-8", TZ: "UTC" };
const releaseUrl = version => "https://github.com/obsidianmd/obsidian-releases/releases/download/v" + version + "/obsidian_" + version + "_amd64.deb";
const pluginId = "native-oracle";

async function json(path, value) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(value));
}

function finished(child) {
  return new Promise((accept, reject) => {
    let failure;
    child.once("error", (error) => { failure = error; });
    child.once("close", (code) => code === 0 && !failure ? accept() : reject(failure ?? new Error("Child process failed")));
  });
}

async function getDigest(path) {
  const hash = createHash("sha256");
  for await (const block of createReadStream(path)) hash.update(block);
  return hash.digest("hex");
}

async function provision(work, archive, { bases, corpusId, files, rename, operon }, options) {
  const pluginDir = join(work, "vault", ".obsidian", "plugins", pluginId);
  await mkdir(pluginDir, { recursive: true });
  await copyFile(join(tools, "plugin.cjs"), join(pluginDir, "main.js"));
  await json(join(pluginDir, "manifest.json"), {
    id: pluginId, name: "Native Oracle", version: "1.0.0",
    minAppVersion: options.appVersion, description: "Captures synthetic vault metadata and Bases rows.", isDesktopOnly: true,
  });
  const plugins = [[options.operonDir, "operon"], [options.basesBridgeDir, "obsidian-bases-bridge"]];
  const pluginArtifacts = {};
  if (operon) await copyFile(join(tools, "operon-probe.cjs"), join(pluginDir, "operon-probe.cjs"));
  for (const [directory, id] of plugins) {
    if (!directory) continue;
    const target = join(work, "vault", ".obsidian", "plugins", id);
    await mkdir(target, { recursive: true });
    const manifest = JSON.parse(await readFile(join(directory, "manifest.json"), "utf8"));
    if (manifest.id !== id || !/^\d+\.\d+\.\d+$/u.test(manifest.version)) throw new Error("Invalid captured plugin manifest");
    pluginArtifacts[id] = { version: manifest.version, sha256: await getDigest(join(directory, "main.js")) };
    if (id === "operon") await json(join(target, "data.json"), {});
    for (const artifact of ["manifest.json", "main.js", "styles.css"]) {
      await copyFile(join(directory, artifact), join(target, artifact)).catch(error => {
        if (artifact !== "styles.css" || error.code !== "ENOENT") throw error;
      });
    }
  }
  await json(join(work, "vault", ".obsidian", "community-plugins.json"), [pluginId]);
  await json(join(work, "vault", ".obsidian", "core-plugins.json"), ["bases", "file-explorer"]);
  await json(join(work, "vault", ".obsidian", "native-oracle-input.json"), { bases, corpus: corpusId, rename,
    ...(operon && { operon: { ...operon, pluginVersion: pluginArtifacts.operon.version } }),
    comparison: options.comparison, plugins: Object.keys(pluginArtifacts) });
  if (rename) await json(join(work, "vault", ".obsidian", "app.json"), { alwaysUpdateLinks: true });
  for (const [path, content] of Object.entries(files)) {
    const target = join(work, "vault", path);
    await mkdir(dirname(target), { recursive: true });
    const materialized = path.endsWith(".base") ? content.replace("  - type: table\n", "  - type: " + viewType + "\n") : content;
    await writeFile(target, materialized);
  }
  await mkdir(join(work, "home"));
  await json(join(work, "profile", "obsidian", "obsidian.json"), {
    vaults: { "0123456789abcdef": { path: "/work/vault", ts: Date.now(), open: true } },
    updateDisabled: true,
  });

  const deb = archive ?? join(work, "obsidian.deb");
  if (!archive) {
    await finished(spawn("/usr/bin/curl", ["-fLsS", "--retry", "2", "--max-time", "120", "-o", deb, releaseUrl(options.appVersion)],
      { cwd: work, env: clean, stdio: "ignore" }));
  }
  if (await getDigest(deb) !== options.digest) throw new Error("Official Obsidian package checksum mismatch");
  await finished(spawn("/usr/bin/dpkg-deb", ["-x", deb, join(work, "install")], { cwd: work, env: clean, stdio: "ignore" }));
  return pluginArtifacts;
}

async function main() {
  if (process.platform !== "linux" || process.arch !== "x64" || process.getuid() === 0) {
    throw new Error("Capture requires unprivileged x86-64 Linux with bubblewrap and Xvfb");
  }
  const { values } = parseArgs({ options: {
    out: { type: "string" }, input: { type: "string" }, "rename-probe": { type: "boolean" },
    "rename-property-probe": { type: "boolean" }, "path-spaces-probe": { type: "boolean" },
    deb: { type: "string" }, "xvfb-root": { type: "string" }, "app-version": { type: "string" }, "app-sha256": { type: "string" },
    "compare-versions": { type: "boolean" }, "operon-dir": { type: "string" }, "bases-bridge-dir": { type: "string" },
    "operon-zone": { type: "string" }, "operon-seed": { type: "string" },
  } });
  if (!values.out) throw new Error("Usage: node scripts/native-oracle/capture.mjs --out NEW_FILE.json");
  const appVersion = values["app-version"] ?? pinnedVersion;
  const digest = values["app-sha256"] ?? (appVersion === pinnedVersion ? pinnedDigest : undefined);
  if (!/^\d+\.\d+\.\d+$/u.test(appVersion) || !digest || !/^[a-f0-9]{64}$/u.test(digest) ||
      (appVersion === pinnedVersion && digest !== pinnedDigest)) throw new Error("An exact version and package SHA-256 are required");
  const zone = values["operon-zone"] ?? "UTC";
  const seed = values["operon-seed"];
  if (!["UTC", "Europe/Paris"].includes(zone) || (seed !== undefined && !/^\d{1,6}$/u.test(seed))) {
    throw new Error("Unsupported Operon capture zone or seed");
  }
  const chosen = [values["rename-probe"], values["rename-property-probe"], values["path-spaces-probe"], values.input, values["operon-dir"]];
  if (chosen.filter(Boolean).length > 1) throw new Error("Choose one corpus");
  const corpus = values["operon-dir"] ? operonScheduleProbe(zone, seed === undefined ? undefined : Number(seed))
    : values["path-spaces-probe"] ? pathSpacesProbe : values["rename-probe"] ? renameProbe
    : values["rename-property-probe"] ? renamePropertyProbe : await loadCorpus(values.input);
  const root = join(homedir(), "tmp");
  await mkdir(root, { recursive: true });
  const localRoot = await realpath(root);
  const displayRoot = values["xvfb-root"] && await realpath(values["xvfb-root"]);
  if (displayRoot && !displayRoot.startsWith(localRoot + "/")) throw new Error("Portable Xvfb must be under the Linux temporary directory");
  const work = await mkdtemp(join(localRoot, "native-oracle-"));
  const args = [
    "--unshare-pid", "--unshare-net", "--unshare-ipc", "--die-with-parent", "--new-session",
    "--ro-bind", "/usr", "/usr", "--ro-bind", "/usr/bin", "/run/system-bin",
    "--tmpfs", "/usr/bin", "--symlink", "/run/system-bin/sh", "/usr/bin/sh",
    "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
    "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--dir", "/tmp/.X11-unix", "--dir", "/work",
    "--ro-bind-try", "/etc/fonts", "/etc/fonts", "--ro-bind-try", "/etc/ld.so.cache", "/etc/ld.so.cache",
    "--ro-bind", tools, "/oracle", "--bind", work, "/work", "--chdir", "/work",
  ];
  if (displayRoot) {
    args.push("--ro-bind", displayRoot, "/display",
      "--symlink", "/display/usr/bin/xkbcomp", "/usr/bin/xkbcomp");
  } else {
    args.push("--symlink", "/run/system-bin/xkbcomp", "/usr/bin/xkbcomp");
  }
  args.push("/run/system-bin/node", "/oracle/capture.mjs", "--child", values["xvfb-root"] ? "portable" : "system", zone);
  const abort = new AbortController();
  const cancel = () => abort.abort();
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  try {
    const pluginArtifacts = await provision(work, values.deb && resolve(values.deb), corpus, { appVersion, digest, comparison: values["compare-versions"] === true,
      operonDir: values["operon-dir"], basesBridgeDir: values["bases-bridge-dir"] });
    const child = spawn("/usr/bin/bwrap", args, { env: clean, signal: abort.signal, stdio: ["ignore", "inherit", "inherit"] });
    await finished(child);
    const capture = JSON.parse(await readFile(join(work, "vault", ".obsidian", "native-oracle-capture.json"), "utf8"));
    if (capture.status === "capture-failed") {
      throw new Error("Desktop capture failed: " + capture.reason);
    }
    if (capture.status !== "captured" || capture.obsidianVersion !== appVersion || capture.corpus !== corpus.corpusId) {
      throw new Error("Desktop capture missing or observed an unexpected version");
    }
    capture.corpusDigest = corpus.corpusDigest;
    capture.filesystem = execFileSync("/usr/bin/findmnt", ["--noheadings", "--output", "FSTYPE", "--target", work], {
      env: clean, encoding: "utf8",
    }).trim();
    capture.artifact = { platform: "linux-x64", package: basename(new URL(releaseUrl(appVersion)).pathname), sha256: digest };
    if (Object.keys(pluginArtifacts).length) capture.pluginArtifacts = pluginArtifacts;
    await writeFile(resolve(values.out), JSON.stringify(capture, null, 2) + "\n", { flag: "wx" });
    console.log(`Captured ${Object.keys(capture.notes).length} notes and ${capture.bases.filter((b) => b.status === "observed").length}/${corpus.bases.length} Bases views on Obsidian ${appVersion}.`);
  } finally {
    process.removeListener("SIGINT", cancel);
    process.removeListener("SIGTERM", cancel);
    await rm(work, { recursive: true, force: true });
  }
}

function devtools(child) {
  let input = "";
  let sequence = 0;
  const pending = new Map();
  child.stdio[4].setEncoding("utf8").on("data", (data) => {
    input += data;
    let end;
    while ((end = input.indexOf("\0")) !== -1) {
      const message = JSON.parse(input.slice(0, end));
      input = input.slice(end + 1);
      const request = pending.get(message.id);
      if (request) {
        pending.delete(message.id);
        if (message.error) request.reject(new Error("Desktop debugging request failed"));
        else request.accept(message.result);
      }
    }
  });
  const disconnect = () => {
    for (const { reject } of pending.values()) reject(new Error("Desktop debugging pipe closed"));
    pending.clear();
  };
  child.once("exit", disconnect);
  child.stdio[3].once("error", disconnect);
  child.stdio[4].once("error", disconnect);
  return (method, params = {}, sessionId) => new Promise((accept, reject) => {
    const id = ++sequence;
    pending.set(id, { accept, reject });
    child.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + "\0");
  });
}

async function bootstrap(child) {
  const send = devtools(child);
  for (let tries = 0; tries < 80; tries++) {
    const { targetInfos } = await send("Target.getTargets");
    for (const target of targetInfos.filter((entry) => entry.type === "page")) {
      const { sessionId } = await send("Target.attachToTarget", { targetId: target.targetId, flatten: true });
      try {
        const { result } = await send("Runtime.evaluate", {
          expression: `(async () => {
            const vault = window.app?.vault;
            if (!vault || vault.adapter.getBasePath?.() !== "/work/vault") return false;
            const plugins = window.app.plugins;
            if (!plugins.getPlugin("native-oracle")) {
              await plugins.setEnable(true);
              if (!plugins.getPlugin("native-oracle")) await plugins.enablePlugin("native-oracle");
            }
            return Boolean(plugins.getPlugin("native-oracle"));
          })()`,
          returnByValue: true, awaitPromise: true,
        }, sessionId);
        if (result?.value === true) return;
      } finally {
        await send("Target.detachFromTarget", { sessionId }).catch(() => {});
      }
    }
    await delay(150);
  }
  throw new Error("Could not load the capture plugin in the synthetic vault");
}

async function runDesktop(portable, zone) {
  const env = {
    ...clean, TZ: zone, PATH: "/run/system-bin:/usr/bin", HOME: "/work/home",
    XDG_CONFIG_HOME: "/work/profile", XDG_CACHE_HOME: "/work/cache", XDG_DATA_HOME: "/work/data",
  };
  const xvfb = portable ? "/display/usr/bin/Xvfb" : "/run/system-bin/Xvfb";
  const xvfbEnv = portable ? { ...env, LD_LIBRARY_PATH: "/display/usr/lib/x86_64-linux-gnu" } : env;
  const children = [];
  const watchdog = setTimeout(() => {
    console.error("Synthetic Desktop capture timed out");
    for (const child of children) child.kill("SIGKILL");
  }, 85_000);
  try {
    const server = spawn(xvfb, ["-displayfd", "3", "-screen", "0", "1024x768x24", "-nolisten", "tcp", "-ac"],
      { env: xvfbEnv, stdio: ["ignore", "ignore", "inherit", "pipe"] });
    children.push(server);
    let display = "";
    for await (const chunk of server.stdio[3]) {
      display += chunk.toString();
      if (display.includes("\n")) break;
    }
    if (!/^\d+\s*$/u.test(display)) throw new Error("Xvfb did not allocate a display");
    const desktop = spawn("/work/install/opt/Obsidian/obsidian", [
      "--no-sandbox", "--disable-gpu", "--no-proxy-server", "--remote-debugging-pipe",
      "--user-data-dir=/work/profile/obsidian",
    ], { env: { ...env, DISPLAY: ":" + display.trim() }, stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
    children.push(desktop);
    await bootstrap(desktop);
    for (let tries = 0; tries < 500 && desktop.exitCode === null; tries++) {
      try {
        JSON.parse(await readFile("/work/vault/.obsidian/native-oracle-capture.json", "utf8"));
        return;
      } catch (error) {
        if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
      }
      await delay(100);
    }
    throw new Error("Capture plugin did not write a result");
  } finally {
    clearTimeout(watchdog);
    // bubblewrap's PID namespace also terminates renderer and helper descendants on exit.
    for (const child of children.reverse()) {
      for (const stream of child.stdio) stream?.destroy();
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
  }
}

try {
  if (process.argv[2] === "--child") await runDesktop(process.argv[3] === "portable", process.argv[4] ?? "UTC");
  else await main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
