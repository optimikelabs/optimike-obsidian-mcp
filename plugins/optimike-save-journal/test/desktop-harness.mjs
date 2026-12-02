import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, copyFile, realpath, rm, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { join, relative, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";

const pluginId = "optimike-save-journal";
const plugin = fileURLToPath(new URL("../", import.meta.url));

async function jwrite(path, value) {
  await writeFile(path, JSON.stringify(value));
}

async function cdpSession(url, signal) {
  const socket = new WebSocket(url);
  await once(socket, "open", { signal });
  let id = 0;
  const pending = new Map();
  const events = new EventTarget();
  socket.addEventListener("message", ({ data }) => {
    const message = JSON.parse(data);
    if (message.id) {
      const pair = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) pair?.reject(new Error(message.error.message));
      else pair?.resolve(message.result);
    } else {
      events.dispatchEvent(new CustomEvent(message.method, { detail: message.params }));
    }
  });
  function disconnect(reason) {
    for (const { reject } of pending.values()) reject(reason);
    pending.clear();
  }
  socket.addEventListener("close", () => disconnect(new Error("Desktop debugging socket closed")), { once: true });
  signal.addEventListener("abort", () => {
    disconnect(signal.reason);
    socket.close();
  }, { once: true });
  function send(method, params = {}, sessionId) {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      pending.set(++id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params, sessionId }));
    });
  }
  return { send, events, close: () => socket.close() };
}

export async function desktop(executable, run, { install = true, settings, syncedLocation = false,
  appAsar, expectedVersion, withoutNode = false, offscreen = process.env.SAVE_JOURNAL_TEST_VISIBLE !== "1",
  initialFiles = {}, prepareVault } = {}) {
  const parent = await realpath(process.env.SAVE_JOURNAL_TEST_TEMP ?? tmpdir());
  const lab = await mkdtemp(join(parent, "save-journal-desktop-"));
  const profile = join(lab, "profile");
  const vault = join(lab, "vault");
  const local = join(lab, "local");
  const appData = join(lab, "roaming");
  const pluginDir = join(vault, ".obsidian", "plugins", pluginId);
  const signal = AbortSignal.timeout(120_000);
  let child;
  let cdp;
  let done;
  let phase = "launch";
  try {
    await Promise.all([profile, local, appData, pluginDir].map(dir => mkdir(dir, { recursive: true })));
    if (appAsar) {
      if (!expectedVersion || !/^\d+\.\d+\.\d+$/.test(expectedVersion)) throw new Error("Specify the update version");
      const updates = join(appData, "obsidian");
      await mkdir(updates);
      const name = "obsidian-" + expectedVersion + ".asar";
      await copyFile(appAsar, join(updates, name));
      // The launcher follows Electron's overridden userData for update files.
      await copyFile(join(updates, name), join(profile, name));
    }
    if (install) {
      for (const name of ["manifest.json", "main.js", "capture.cjs", "store.cjs", "disappearance.cjs", "paths.cjs", "worker.cjs"]) {
        await copyFile(join(plugin, name), join(pluginDir, name));
      }
    }
    if (settings) {
      const dir = join(local, pluginId);
      await mkdir(dir);
      await jwrite(join(dir, "settings.json"), settings);
    }
    await writeFile(join(vault, "Example.md"), "Initial\n");
    for (const [name, text] of Object.entries(initialFiles)) {
      if (!/^[\w -]+\.md$/.test(name)) throw new Error("Invalid initial fixture filename");
      await writeFile(join(vault, name), text);
    }
    if (prepareVault) await prepareVault(vault);
    await jwrite(join(vault, ".obsidian", "community-plugins.json"), install ? [pluginId] : []);
    await jwrite(join(vault, ".obsidian", "core-plugins.json"), ["file-explorer"]);
    await jwrite(join(profile, "obsidian.json"), {
      vaults: { [randomBytes(8).toString("hex")]: { path: vault, ts: Date.now(), open: true } },
      updateDisabled: true,
    });
    const env = { ...process.env };
    if (withoutNode) {
      for (const key of Object.keys(env)) {
        if (/^path$/i.test(key)) delete env[key];
      }
      env.Path = join(process.env.SystemRoot, "System32");
    }
    child = spawn(resolve(executable), [
      "--user-data-dir=" + profile,
      "--remote-debugging-address=127.0.0.1",
      "--remote-debugging-port=0",
      "--disable-gpu",
      ...(offscreen ? ["--window-position=-20000,-20000"] : []),
    ], {
      cwd: parent, windowsHide: true,
      env: { ...env, APPDATA: appData, LOCALAPPDATA: local, ...(syncedLocation ? { OneDrive: local } : {}) },
      stdio: ["ignore", "ignore", "pipe"],
    });
    done = once(child, "exit").catch(() => []);
    const endpoint = new Promise((resolve, reject) => {
      const stderr = createInterface({ input: child.stderr });
      stderr.on("line", line => {
        const match = /DevTools listening on (ws:\/\/127\.0\.0\.1:[\d]+\/devtools\/browser\/[\w-]+)/.exec(line);
        if (match) resolve(match[1]);
      });
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      done.then(() => reject(new Error("Isolated Desktop exited before exposing its port")));
    });
    cdp = await cdpSession(await endpoint, signal);
    const target = new Promise((resolve, reject) => {
      cdp.events.addEventListener("Target.targetInfoChanged", event => pick(event.detail.targetInfo));
      cdp.events.addEventListener("Target.targetCreated", event => pick(event.detail.targetInfo));
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      function pick(info) {
        if (info.type === "page" && /app\.html|index\.html|^app:\/\//.test(info.url) && !info.url.includes("starter")) resolve(info);
      }
    });
    await cdp.send("Target.setDiscoverTargets", { discover: true });
    const { targetId } = await target;
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
    async function evaluate(fn, arg) {
      const { result, exceptionDetails } = await cdp.send("Runtime.evaluate", {
        expression: `(${fn})(${JSON.stringify(arg) ?? "undefined"})`, awaitPromise: true, returnByValue: true,
      }, sessionId);
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
      return result.value;
    }
    let context = 0;
    cdp.events.addEventListener("Runtime.executionContextCreated", () => { context++; });
    await cdp.send("Runtime.enable", {}, sessionId);
    async function afterNavigation(fn) {
      while (true) {
        const before = context;
        try {
          return await evaluate(fn);
        } catch (error) {
          if (!/context was destroyed|Cannot find.*context/i.test(error.message)) throw error;
          if (context === before) {
            await once(cdp.events, "Runtime.executionContextCreated", { signal });
          }
        }
      }
    }
    const identity = await afterNavigation(async () => {
      await new Promise(resolve => {
        function check() {
          if (window.app?.workspace?.layoutReady) resolve();
          else requestAnimationFrame(check);
        }
        check();
      });
      const electron = window.require("electron");
      return {
        version: electron.ipcRenderer.sendSync("version"),
        appData: process.env.APPDATA,
        node: process.versions.node,
        vault: app.vault.adapter.getBasePath(),
        profile: electron.remote.app.getPath("userData"),
        local: process.env.LOCALAPPDATA,
        workerPath: process.env.PATH ?? process.env.Path,
        sqlite: (() => { try { window.require("node:sqlite"); return true; } catch { return false; } })(),
      };
    });
    for (const [actual, expected] of [[identity.vault, vault], [identity.profile, profile], [identity.local, local], [identity.appData, appData]]) {
      if (!actual || await realpath(actual) !== await realpath(expected)) throw new Error("Desktop isolation check failed");
    }
    if (expectedVersion && identity.version !== expectedVersion) {
      throw new Error("Wrong Desktop version: " + identity.version + ", expected " + expectedVersion);
    }
    if (offscreen) {
      await afterNavigation(() => {
        const desktopWindow = window.require("electron").remote.getCurrentWindow();
        desktopWindow.setBounds({ x: -20_000, y: -20_000 });
        const { x, y } = desktopWindow.getBounds();
        if (x > -19_000 || y > -19_000) throw new Error("Desktop window is not off screen");
      });
    }
    if (install) {
      await evaluate(async id => {
        if (!app.plugins.isEnabled()) await app.plugins.setEnable(true);
        if (!app.plugins.manifests[id]) await app.plugins.loadManifests();
        if (!app.plugins.plugins[id]) await app.plugins.loadPlugin(id);
        if (!app.plugins.plugins[id]) throw new Error("Isolated plugin failed to load");
      }, pluginId);
    }
    await run({ identity, vault, local, evaluate, mark: value => { phase = value; }, send: (method, params) => cdp.send(method, params, sessionId) });
    if (install) {
      phase = "plugin shutdown";
      await evaluate(async id => {
        const plugin = app.plugins.plugins[id];
        await app.plugins.disablePlugin(id);
        await plugin?.stopped;
      }, pluginId);
    }
    await cdp.send("Browser.close").catch(() => {});
  } catch (error) {
    throw new Error("Desktop fixture failed during " + phase + ": " + error.message, { cause: error });
  } finally {
    cdp?.close();
    if (child && child.exitCode === null) child.kill();
    if (done) await done;
    child?.stderr.destroy();
    // Delete only the fresh fixture created by this invocation.
    const realLab = await realpath(lab);
    const subpath = relative(parent, realLab);
    if (!isAbsolute(subpath) && /^save-journal-desktop-[A-Za-z0-9]+$/.test(subpath)) {
      await rm(realLab, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}
