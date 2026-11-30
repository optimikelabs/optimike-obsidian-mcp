import { createHash } from "node:crypto";

export const corpusId = "paths-links-v5";
export const viewType = "native-oracle-rows";
export const pinnedVersion = "1.15.1";
export const pinnedDigest = "f77b6dfc8c040214f2febad2b1b9b051b6a838a47b0f4fb90a31cfcb79b8fcec";

const composed = "Caf\u00e9/Item.md";
const decomposed = "Cafe\u0301/Item.md";
const standaloneNfd = "Unicode/Solo/Cafe\u0301 NFD.md";
const standaloneNfc = standaloneNfd.normalize("NFC");
const nfcWithNbsp = "Unicode/R\u00e9sum\u00e9\u00a0NFC.md";
export const files = {
  [composed]: "---\noracle: true\nspelling: NFC\n---\n# Composed\n",
  [decomposed]: "---\noracle: true\nspelling: NFD\n---\n# Decomposed\n",
  [standaloneNfd]: "---\nspelling: NFD-only\n---\n# Standalone decomposed source\n",
  [nfcWithNbsp]: "---\nspelling: NFC-with-NBSP\n---\n# Composed accented source\n",
  "Spaces/Figure\u2007Space.md": "# Figure space\n",
  "Spaces/Ideographic\u3000Space.md": "# Ideographic space\n",
  "Projets/Alpha.md": "---\noracle: true\n---\n# Alpha\n",
  "Projets2/alpha.md": "---\noracle: true\n---\n# Lower case\n",
  "Projets/Nested/Leaf.md": "---\noracle: true\n---\n# Leaf\n",
  "Ready.md": "# Readiness target\n",
  "Probe.md": "[[Ready]]\n",
  "Target.md": "# Target\n",
  "Other.md": "# Other\n\n[[Ready]]\n\n[[Ready]]\n\n[[Target|Shown]]\n",
  "Properties.md": [
    "---", 'single: "[[Target]]"', 'multiple: "[[Target]], [[Other]]"',
    'surrounded: "prefix [[Target]] suffix"',
    'items: ["[[Target]]", "[[Other|alias]]", "[[Target]], [[Other]]"]',
    'empty: "[[]]"', 'embed: "![[Target]]"', "tags: [property-tag, nested/tag]",
    "date: 2026-02-03", "enabled: true", "position: center", "---", "", "#body-tag", "",
  ].join("\n"),
  "Comments.md": [
    "[[Target]] %% [[HiddenInline]] %% [[Other]]",
    "stray %% [[AfterStray]]", "", "[[AfterBlank]]", "",
    "%%", "[[HiddenBlock]]", "%% [[AfterBlock]]", "",
    "line %% [[CrossLineFirst]]", "[[CrossLineSecond]] %% [[CrossLineThird]]", "",
    "%%", "[[UnclosedBlock]] #comment-tag", "",
  ].join("\n"),
  "ObjectProperties.md": [
    "---", 'obj: {inner: "[[Target]]"}', 'objlist: [{a: "[[Target]]"}]', "---", "",
  ].join("\n"),
  "InlineHtml.md": [
    "a <span>[[PlainSpan]]</span>", "a <b>[[InBold]]</b> b", "<span>%% [[SpanComment]] %%</span>", "",
    "<div>", "[[HiddenBlockHtml]]", "</div>", "", "<!-- [[HiddenHtmlComment]] -->", "",
  ].join("\n"),
  "Asset.txt": "Synthetic non-Markdown file.\n",
};

const literal = JSON.stringify;
const folderFilter = 'filters: \'file.inFolder("Projets")\'';
const soloFolder = 'filters: \'file.inFolder("Unicode/Solo")\'';
const root = 'filters: \'file.ext == "md"\'';
const view = (extra = "") => `views:\n  - type: table\n    name: Rows\n${extra}`;
const scalar = (filter) => `    filters: '${filter}'\n`;
function add(id, extra, rootText = root) {
  const path = `Bases/${id}.base`;
  files[path] = `${rootText}\n${view(extra)}`;
  return { path, view: "Rows" };
}
export const bases = [
  add("root-only", "", folderFilter),
  add("path-ne-nfc", scalar(`file.path != ${literal(composed)}`)),
  add("path-ne-nfd", scalar(`file.path != ${literal(decomposed)}`)),
  add("path-not-nfc", `    filters:\n      not:\n        - 'file.path == ${literal(composed)}'\n`),
  add("path-not-nfd", `    filters:\n      not:\n        - 'file.path == ${literal(decomposed)}'\n`),
  add("standalone-eq-nfd", scalar(`file.path == ${literal(standaloneNfd)}`), soloFolder),
  add("standalone-eq-nfc", scalar(`file.path == ${literal(standaloneNfc)}`), soloFolder),
  add("standalone-ne-nfd", scalar(`file.path != ${literal(standaloneNfd)}`), soloFolder),
  add("standalone-ne-nfc", scalar(`file.path != ${literal(standaloneNfc)}`), soloFolder),
  add("unicode-folder", scalar('file.inFolder("Unicode")')),
  add("unicode-nbsp-path", scalar(`file.path == ${literal(nfcWithNbsp)}`)),
  add("unicode-space-path", scalar(`file.path == ${literal(nfcWithNbsp.replace("\u00a0", " "))}`)),
  add("distinct-spaces", scalar('file.inFolder("Spaces")')),
  add("path-case", scalar('file.path == "projets/alpha.md"')),
  add("name-case", scalar('file.name == "Alpha"')),
  add("name-with-extension", scalar('file.name == "Alpha.md"')),
  add("folder-boundary", scalar('file.inFolder("Projets")')),
  add("ext-bare", scalar('file.ext == "md"')),
  add("ext-dot", scalar('file.ext == ".md"')),
  add("ext-case", scalar('file.ext == "MD"')),
  add("merge-root", "", "defaults: &defaults\n  " + folderFilter + "\n<<: *defaults"),
  add("merge-view", "    <<: *defaults\n", 'defaults: &defaults\n  filters: \'file.name == "Alpha"\'\n' + root),
  add("anchor-view", "    filters: *case_filter\n", 'caseFilter: &case_filter \'file.name == "Alpha"\'\n' + root),
];

export const corpusDigest = createHash("sha256").update(JSON.stringify({ files, bases })).digest("hex");
