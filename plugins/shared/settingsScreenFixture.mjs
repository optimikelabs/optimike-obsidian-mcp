import { createRequire } from "node:module";

/**
 * Test fixture: loads a Bridge's real `main.ts` against a recording Obsidian
 * stub, stops its startup at the settings screen, and returns what the person
 * would see. `getLanguage` is left undefined to act as an app older than 1.8.7.
 */
export async function renderSettingsScreen({
  build,
  entryPoint,
  getLanguage,
  storedLanguage = null,
  stored = null,
}) {
  const bundle = await build({
    entryPoints: [entryPoint],
    bundle: true,
    format: "cjs",
    platform: "node",
    target: "node22",
    external: ["obsidian", "electron"],
    write: false,
    logLevel: "silent",
  });
  const headings = [];
  const settings = [];
  const saved = [];
  const cleanups = [];
  const containerEl = {
    empty() {},
    createEl: (_tag, { text }) => void headings.push(text),
  };
  class Setting {
    entry = {};
    constructor() {
      settings.push(this.entry);
    }
    setName(name) {
      this.entry.name = name;
      return this;
    }
    setDesc(description) {
      this.entry.description = description;
      return this;
    }
    addToggle(configure) {
      const toggle = {
        setValue: (value) => ((this.entry.value = value), toggle),
        onChange: (change) => ((this.entry.change = change), toggle),
      };
      configure(toggle);
      return this;
    }
  }
  const tabs = [];
  const reachedSettings = new Error("settings screen registered");
  class Plugin {
    app = {
      vault: { adapter: { getBasePath: () => "/fixture-vault" } },
      workspace: {},
    };
    loadData = async () => structuredClone(stored);
    saveData = async (data) => void saved.push(structuredClone(data));
    register = (cleanup) => void cleanups.push(cleanup);
    registerEvent() {}
    addSettingTab(tab) {
      tabs.push(tab);
      throw reachedSettings;
    }
  }
  const obsidian = {
    App: class {},
    Platform: { isDesktopApp: true },
    Plugin,
    PluginSettingTab: class {
      containerEl = containerEl;
    },
    Setting,
    TFile: class {},
    ...(getLanguage ? { getLanguage } : {}),
  };
  const localStorage = {
    getItem: (key) => (key === "language" ? storedLanguage : "fixture-device"),
    setItem() {},
  };
  const nativeRequire = createRequire(entryPoint);
  const loaded = { exports: {} };
  const globals = { window: { localStorage }, localStorage };
  const previous = Object.fromEntries(
    Object.keys(globals).map((key) => [
      key,
      Object.getOwnPropertyDescriptor(globalThis, key),
    ]),
  );
  for (const [key, value] of Object.entries(globals))
    Object.defineProperty(globalThis, key, { value, configurable: true });
  try {
    new Function("module", "exports", "require", bundle.outputFiles[0].text)(
      loaded,
      loaded.exports,
      (id) => (id === "obsidian" ? obsidian : nativeRequire(id)),
    );
    const Bridge = loaded.exports.default;
    await new Bridge().onload().catch((error) => {
      if (error !== reachedSettings) throw error;
    });
    tabs[0].display();
  } finally {
    for (const cleanup of cleanups) cleanup();
    for (const [key, descriptor] of Object.entries(previous)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
  return { headings, settings, saved };
}
