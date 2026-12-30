import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, copyFile, realpath, rm, readFile, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { join, relative, isAbsolute, resolve, dirname } from "node:path";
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

export async function desktop(executable, run, options = {}) {
  const parent = await realpath(process.env.SAVE_JOURNAL_TEST_TEMP ?? tmpdir());
  const lab = await mkdtemp(join(parent, "save-journal-desktop-"));
  try {
    await desktopSession(executable, run, options, { parent, lab, existing: false });
    if (options.reopen) await desktopSession(executable, options.reopen, options, { parent, lab, existing: true });
  } finally {
    const realLab = await realpath(lab);
    const subpath = relative(parent, realLab);
    if (!isAbsolute(subpath) && /^save-journal-desktop-[A-Za-z0-9]+$/.test(subpath)) {
      await rm(realLab, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

async function desktopSession(executable, run, { install = true, settings, syncedLocation = false,
  appAsar, expectedVersion, withoutNode = false, offscreen = process.env.SAVE_JOURNAL_TEST_VISIBLE !== "1",
  initialFiles = {}, prepareVault, manualClock = false, autoEnable = true, pluginSource = plugin },
  { parent, lab, existing }) {
  const profile = join(lab, "profile");
  const vault = join(lab, "vault");
  const local = join(lab, "local");
  const appData = join(lab, "roaming");
  const pluginDir = join(vault, ".obsidian", "plugins", pluginId);
  const epoch = Date.now();
  let child;
  let cdp;
  let done;
  let phase = "launch";
  let waits;
  let waitsTimer;
  try {
    if (!existing) {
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
        for (const name of ["manifest.json", "main.js", "capture.cjs", "store.cjs", "disappearance.cjs", "content.cjs", "vendor-yaml.cjs", "vendor-yaml.LICENSE", "vendor-markdown-it.cjs", "vendor-markdown-it.LICENSE", "paths.cjs", "reader.cjs", "resolve.cjs", "worker.cjs"]) {
          await copyFile(join(pluginSource, name), join(pluginDir, name));
        }
        if (manualClock) {
          const preload = join(pluginDir, "worker-clock.cjs");
          await copyFile(join(dirname(fileURLToPath(import.meta.url)), "worker-clock.cjs"), preload);
          const worker = join(pluginDir, "worker.cjs");
          const source = await readFile(worker, "utf8");
          await writeFile(worker, 'if (!require("node:worker_threads").isMainThread) ' +
            'require("./worker-clock.cjs")(' + epoch + ');\n' + source);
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
      if (prepareVault) await prepareVault(vault, { local, pluginDir });
      await jwrite(join(vault, ".obsidian", "community-plugins.json"), install && autoEnable ? [pluginId] : []);
      await jwrite(join(vault, ".obsidian", "core-plugins.json"), ["file-explorer"]);
      await jwrite(join(profile, "obsidian.json"), {
        vaults: { [randomBytes(8).toString("hex")]: { path: vault, ts: epoch, open: true } },
        updateDisabled: true,
      });
    }
    const env = { ...process.env };
    if (withoutNode) {
      for (const key of Object.keys(env)) {
        if (/^path$/i.test(key)) delete env[key];
      }
      env.Path = join(process.env.SystemRoot, "System32");
    }
    const signal = AbortSignal.timeout(120_000);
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
        const observer = new MutationObserver(check);
        observer.observe(document, { childList: true, subtree: true, attributes: true });
        function check() {
          const workspace = window.app?.workspace;
          if (!workspace) return;
          observer.disconnect();
          workspace.onLayoutReady(resolve);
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
    if (install && autoEnable) {
      await evaluate(async id => {
        if (!app.plugins.isEnabled()) await app.plugins.setEnable(true);
        if (!app.plugins.manifests[id]) await app.plugins.loadManifests();
        if (!app.plugins.plugins[id]) await app.plugins.loadPlugin(id);
        if (!app.plugins.plugins[id]) throw new Error("Isolated plugin failed to load");
      }, pluginId);
    }
    await evaluate(({ id, epoch, manualClock }) => {
      const fixture = window.journalFixture = {
        type(editor, text) {
          const cm = editor.cm;
          cm.dispatch({ changes: { from: 0, to: cm.state.doc.length, insert: text }, userEvent: "input" });
        },
        event(target, type, match = () => true) {
          return new Promise(resolve => {
            target.addEventListener(type, function receive(event) {
              if (!match(event.detail)) return;
              target.removeEventListener(type, receive);
              resolve(event.detail);
            });
          });
        },
        until(read, root = document.body) {
          return new Promise(resolve => {
            const found = read();
            if (found) return resolve(found);
            const observer = new MutationObserver(() => {
              const value = read();
              if (!value) return;
              observer.disconnect();
              resolve(value);
            });
            observer.observe(root, { childList: true, subtree: true, characterData: true, attributes: true });
          });
        },
        vaultPaths(present, absent = []) {
          const vault = app.vault;
          return new Promise(resolve => {
            const refs = ["create", "delete", "rename"].map(type => vault.on(type, check));
            function check() {
              if (!present.every(name => vault.getFileByPath(name)) ||
                  absent.some(name => vault.getFileByPath(name))) return;
              for (const ref of refs) vault.offref(ref);
              resolve();
            }
            check();
          });
        },
      };
      if (!manualClock) return;
      let now = epoch;
      Date.now = () => now;
      // The test drives capture timestamps and the Sync quiet clock together.
      // Renderer timers and the CDP watchdog still use platform scheduling.
      const realPerformance = performance.now.bind(performance);
      const realStart = realPerformance();
      Object.defineProperty(performance, "now", { value: () => realStart + now - epoch });
      fixture.advance = async ms => {
        now += ms;
        const plugin = app.plugins.plugins[id];
        const receive = plugin.onWorkerMessage;
        let done;
        const acknowledged = new Promise(resolve => { done = resolve; });
        plugin.onWorkerMessage = function (message) {
          if (message.type === "fixture-clock") done(message.now);
          else receive.call(this, message);
        };
        try {
          plugin.send({ type: "fixture-clock", now });
          if (await acknowledged !== now) throw new Error("Worker clock did not advance");
        } finally { plugin.onWorkerMessage = receive; }
      };
    }, { id: pluginId, epoch, manualClock });
    let stopped = false;
    async function stop(mode) {
      const pid = await evaluate(() => window.require("electron").remote.process.pid);
      if (pid !== child.pid) throw new Error("Cannot stop an Obsidian process not owned by this fixture");
      if (mode === "crash") child.kill("SIGKILL");
      else if (mode === "quit") {
        await evaluate(() => {
          const electron = window.require("electron").remote;
          window.require("node:timers").setImmediate(() => electron.app.quit());
        }).catch(error => {
          if (child.exitCode === null && child.signalCode === null) throw error;
        });
      } else throw new Error("Unknown fixture shutdown mode");
      const [code] = await done;
      stopped = true;
      if (mode === "quit" && code !== 0) throw new Error("Obsidian did not exit normally");
    }
    // Kept as it goes: once the fixture times out, the page can no longer be asked.
    waitsTimer = setInterval(() => evaluate(id => app.plugins.plugins[id]?.nativeWriteDiagnostics?.(), pluginId)
      .then(value => { waits = value ?? waits; }, () => {}), 2_000);
    await run({ identity, vault, local, evaluate, stop, mark: value => { phase = value; },
      send: (method, params) => cdp.send(method, params, sessionId) });
    if (stopped) return;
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
    // On a loaded machine the previous content is read after the 100 ms budget and its evidence is missing:
    // say so, or that looks like a capture defect.
    throw new Error("Desktop fixture failed during " + phase + ": " + error.message +
      (waits ? " (writes over the 100 ms budget: " + waits.over100ms + " of " + waits.count + ", longest wait " +
        Math.round(waits.maxMs) + " ms)" : ""), { cause: error });
  } finally {
    clearInterval(waitsTimer);
    cdp?.close();
    if (child && child.exitCode === null) child.kill();
    if (done) await done;
    child?.stderr.destroy();

  }
}
