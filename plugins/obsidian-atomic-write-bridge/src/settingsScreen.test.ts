import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { renderSettingsScreen } from "../../shared/settingsScreenFixture.mjs";

const entryPoint = fileURLToPath(new URL("./main.ts", import.meta.url));

// The public installation guide quotes these labels; each one must keep
// switching the saved permission it names.
const SWITCHES = [
  ["Allow note creation", "Autoriser la création exclusive de notes", "allowNoteCreates"],
  ["Allow Base creation", "Autoriser la création exclusive de Bases", "allowBaseCreates"],
  ["Allow Canvas creation", "Autoriser la création exclusive de Canvas", "allowCanvasCreates"],
  ["Allow note moves and renames", "Autoriser les déplacements natifs gouvernés", "allowNativeMoves"],
  ["Allow note deletion", "Autoriser les suppressions gouvernées de notes", "allowNoteDeletes"],
  ["Allow note edits", "Autoriser les écritures atomiques", "allowWrites"],
  ["Require a fence token for every write", "Exiger un jeton de fence pour toute écriture", "requireEffectFence"],
  ["Allow Canvas edits", "Autoriser les écritures Canvas atomiques", "allowCanvasWrites"],
] as const;

test("settings are in English unless Obsidian runs in French", async () => {
  const cases = [
    { getLanguage: () => "en", french: false },
    { getLanguage: () => "de", french: false },
    { getLanguage: () => "fr", french: true },
    // Obsidian before 1.8.7 has no getLanguage and stores nothing for English.
    { storedLanguage: null, french: false },
    { storedLanguage: "fr", french: true },
  ];
  for (const { french, ...app } of cases) {
    const { settings } = await renderSettingsScreen({ build, entryPoint, ...app });
    assert.deepEqual(
      settings.map(({ name }) => name),
      SWITCHES.map(([en, fr]) => (french ? fr : en)),
      JSON.stringify(app),
    );
    for (const { name, description } of settings)
      assert.match(description, french ? /^Désactivé par défaut\./u : /^Off by default\./u, name);
  }
});

test("every permission starts off and each label saves its own key", async () => {
  for (const [index, [, , key]] of SWITCHES.entries()) {
    const { settings, saved } = await renderSettingsScreen({ build, entryPoint, getLanguage: () => "en" });
    assert.ok(settings.every(({ value }) => value === false));
    const before = saved.at(-1);
    await settings[index].change(true);
    const after = saved.at(-1);
    assert.deepEqual(
      Object.keys(after).filter((name) => after[name] !== before[name]),
      [key],
    );
    assert.equal(after[key], true);
  }
});
