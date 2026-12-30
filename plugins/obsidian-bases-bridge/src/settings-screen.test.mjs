import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { renderSettingsScreen } from "../../shared/settingsScreenFixture.mjs";

const entryPoint = fileURLToPath(new URL("./main.ts", import.meta.url));

const ENGLISH = {
  headings: ["Bases Bridge – Engine", "Governed writes"],
  names: ["Mount the “Bridge (Headless)” view", "Allow Base edits", "Legacy config writes"],
};
const FRENCH = {
  headings: ["Bases Bridge – Engine", "Écritures gouvernées"],
  names: [
    "Monter la vue « Bridge (Headless) »",
    "Autoriser le CAS atomique des Bases",
    "Compatibilité : écritures de configuration historiques",
  ],
};

test("settings are in English unless Obsidian runs in French", async () => {
  for (const [app, expected] of [
    [{ getLanguage: () => "en" }, ENGLISH],
    [{ getLanguage: () => "fr" }, FRENCH],
    // Obsidian before 1.8.7 has no getLanguage and stores nothing for English.
    [{ storedLanguage: null }, ENGLISH],
    [{ storedLanguage: "fr" }, FRENCH],
  ]) {
    const { headings, settings } = await renderSettingsScreen({ build, entryPoint, ...app });
    assert.deepEqual({ headings, names: settings.map(({ name }) => name) }, expected);
    const [view, ...writes] = settings.map(({ description }) => description);
    assert.match(view, expected === FRENCH ? /^Expérimental\./u : /^Experimental\./u);
    for (const description of writes)
      assert.match(description, expected === FRENCH ? /^Désactivé par défaut\./u : /^Off by default\./u);
  }
});

test("Base writes start off and each label saves its own key", async () => {
  for (const [index, key] of [[1, "allowAtomicBaseWrites"], [2, "allowLegacyConfigWrites"]]) {
    const { settings, saved } = await renderSettingsScreen({ build, entryPoint, getLanguage: () => "en" });
    assert.equal(settings[1].value, false);
    assert.equal(settings[2].value, false);
    const before = saved.at(-1);
    await settings[index].change(true);
    assert.deepEqual(saved.at(-1), { ...before, [key]: true });
  }
});
