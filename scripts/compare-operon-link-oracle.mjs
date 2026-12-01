// Optional differential check. Pass an external Operon 4.6.0 oracle exporting scanNative.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseOperonMarkdown, projectFilesystemConfiguration, projectFilesystemTask } from "../dist/services/operon/filesystemFormat.js";

assert.ok(process.argv[2], "Pass the path to the external Operon 4.6.0 scanner.");
const { scanNative } = await import(pathToFileURL(resolve(process.argv[2])));
const fixture = JSON.parse(await readFile(new URL("./native-oracle/fixtures/operon-read-filters.json", import.meta.url), "utf8"));
const configuration = projectFilesystemConfiguration(fixture);

const labels = ["Guide", "", "label #anchor", "draft [v2]", "a \\] b", "[[Page|alias #tag]]", "a (1)", " Guide "];
const destinations = [
  "<Page.md>", "<Weekly notes.md>", "<a  b #dest.md>", "<a (v2) b.md#dest>", "<Page.md#dest>",
  "<a \\>b.md>", "<a b.md", "<a\tb.md>", "<a\u00a0b.md>", "<>",
];
const titles = [
  "", ' "plain  #title"', " 'plain  #title'", " (plain  #title)", " (a (nested) #title)",
  ' "[draft [v2]](draft.md#section)"', " '[draft](draft.md#section)'", " ([draft](draft.md#section))",
  ' "[[Page#heading|a  #alias]]"', ' "[[Outer [[Inner]] #section]]"', ' "a \\"b\\" \\#title"',
  " 'a \\'b\\' \\#title'", ' "tag {{progress:: 50}} #title"', ' "[[Page|{{note:: a}} #alias]]"',
  ' "a {{operonId:: nested1}} #title"', ' "unclosed #title', " [draft [v2]](draft.md#section)",
  ' "literal <a b.md> #title"', ' "https://example.test/a#hash"', ' "a \x60code  #tag\x60 b"',
  ' "[draft [v2 [r3]]](draft.md#section)"', " '[draft [v2]](draft.md#section)'",
  " ([draft [v2]](draft.md#section) #tail)", ' "[draft [v2]](<a b.md#section>) #tail"',
  ' "[draft [v2]](draft.md#section {{note:: split}}) #tail"',
  ' "[draft [v2]](draft.md#section) [[Page#heading|alias #tag]] #tail"',
  ' "[[Outer [[Middle [[Inner]] #deep]] #outer]]"',
  ' "[draft](draft.md(a(b))#section) #tail"', ' "a \\) b \\#tag #tail"',
  ' "\\![draft [v2]](draft.md#section)"',
  ' "![draft [v2]](draft.md#section)"',
  ' "[draft [v2]](draft.md \\"inner #title\\")"',
  ' "[draft \\[v2\\]](draft.md#section) #tail"',
  ' "[[Outer\\]] #tag|alias #tag]] #tail"',
  ' "before \[\[Page|alias #tag]] #tail"',
  ' "a {{ #title"', " free #title", ' "a \\" #title',
];
const contexts = [
  link => link, link => "!" + link, link => "\\" + link, link => "\x60" + link + "\x60",
  link => "[[" + link + "|alias #wiki]]", link => "[ref](<a b.md>)" + link + "#after",
  link => link.replace("](", "]( "), link => link.replace("](", "]({{progress:: 25}}"),
];

function normalized(operonId, checkbox, description, tags, fields) {
  return [operonId, checkbox, description, [...new Set(tags)].sort(),
    Object.entries(fields).filter(([key]) => !["operonId", "description", "tags"].includes(key))
      .sort(([a], [b]) => a.localeCompare(b))];
}

const result = { files: 0, identical: 0, refused: 0, differences: 0 };
const differences = [];
for (const label of labels) for (const destination of destinations) for (const title of titles) {
  for (const wrap of contexts) {
    const link = wrap("[" + label + "](" + destination + title + ")");
    const content = "- [ ] Read " + link + " #outside {{operonId:: edge002}}";
    const path = "Links/Case-" + (++result.files) + ".md";
    const [mtime, ctime] = [1_700_000_000_000, 1_690_000_000_000];
    const expected = scanNative([{ path, content, mtime, ctime }], fixture.pipelines)
      .map(t => normalized(t.operonId, t.checkbox, t.description, t.tags, t.fieldValues));
    const decoded = parseOperonMarkdown(content, path, configuration);
    if (decoded.invalidFrontmatter || decoded.unsupportedTaskSyntax) {
      result.refused++;
      continue;
    }
    const actual = decoded.tasks.map(raw => {
      const t = projectFilesystemTask(raw, path, { mtime }, configuration);
      return normalized(t.operonId, t.checkbox, t.description, t.tags, t.fields);
    });
    if (JSON.stringify(actual) === JSON.stringify(expected)) result.identical++;
    else {
      result.differences++;
      if (differences.length < 24) differences.push({ content, expected, actual });
    }
  }
}

console.log(JSON.stringify(result));
for (const difference of differences) console.error(JSON.stringify(difference));
assert.equal(result.differences, 0, "Headless returned a result that differs from Operon.");
