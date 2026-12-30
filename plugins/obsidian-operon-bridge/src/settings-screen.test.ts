import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { renderSettingsScreen } from "../../shared/settingsScreenFixture.mjs";

const entryPoint = fileURLToPath(new URL("./main.ts", import.meta.url));

test("the task switch is in English unless Obsidian runs in French", async () => {
  for (const [app, name, description] of [
    [{ getLanguage: () => "en" }, "Allow task mutations", /^Off by default\./u],
    [{ getLanguage: () => "fr" }, "Mutations agentiques Operon", /^Autorise les routes/u],
    // Obsidian before 1.8.7 has no getLanguage and stores nothing for English.
    [{ storedLanguage: null }, "Allow task mutations", /^Off by default\./u],
    [{ storedLanguage: "fr" }, "Mutations agentiques Operon", /^Autorise les routes/u],
  ] as const) {
    const { settings } = await renderSettingsScreen({ build, entryPoint, ...app });
    assert.deepEqual(settings.map((setting) => setting.name), [name]);
    assert.match(settings[0].description, description);
    assert.equal(settings[0].value, false);
  }
});

test("existing permissions and the plugin identity survive the new name", async () => {
  const { settings, saved } = await renderSettingsScreen({
    build, entryPoint, getLanguage: () => "en", stored: { settings: { mutationsEnabled: true } },
  });
  assert.equal(settings[0].value, true);
  await settings[0].change(false);
  assert.equal(saved.at(-1).settings.mutationsEnabled, false);
  const manifest = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf8"));
  assert.equal(manifest.id, "optimike-operon-bridge");
  assert.equal(manifest.name, "Optimike Operon Bridge");
});
