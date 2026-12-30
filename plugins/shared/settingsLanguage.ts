/**
 * Picks the settings-screen text: French when Obsidian runs in French, English
 * otherwise. `getLanguage` only exists since Obsidian 1.8.7; older apps keep
 * the interface language in localStorage and store nothing for English.
 */
export function settingsText(
  getLanguage: (() => string) | undefined,
): (english: string, french: string) => string {
  const language =
    getLanguage?.() ?? globalThis.localStorage?.getItem("language") ?? "en";
  const french = /^fr\b/iu.test(language);
  return (en, fr) => (french ? fr : en);
}
