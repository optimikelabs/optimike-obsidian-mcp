import { createHash } from "node:crypto";

const files = {
  "Ready.md": "# Ready\n",
  "Probe.md": "[[Ready]]\n",
  "T.md": "# A\n\n## B\n",
  "Source.md": [
    "---",
    'related: ["[[T]]"]',
    'obj: {inner: "[[T]]"}',
    'fragment: "[[T#A]]"',
    "---",
    "",
    "Text [[T]]",
    "",
    "%% [[T]] %%",
    "",
    "<span>[[T]]</span>",
    "",
    "[[T#A#B]]",
    "",
    "[[#Local]]",
    "",
    "# Local",
    "",
  ].join("\n"),
};
const bases = [];
const rename = { from: "T.md", to: "Renamed.md", dependent: "Source.md" };

export const renameProbe = {
  bases, files, rename, corpusId: "rename-links-v1",
  corpusDigest: createHash("sha256").update(JSON.stringify({ files, bases, rename })).digest("hex"),
};

const properties = {
  "Anchor.md": 'a: &target "[[T]]"\nb: *target',
  "Numeric.md": '2026: "[[T]]"',
  "Escape.md": String.raw`related: "[[\u0054]]"`,
  "Protected.md": 'création: "[[T]]"',
  "Multiple.md": 'related: "[[T]] [[T]]"',
  "Prose.md": "related: |-\n  text [[T]]",
};
const propertyFiles = {
  "Ready.md": files["Ready.md"],
  "Probe.md": files["Probe.md"],
  "T.md": files["T.md"],
  ...Object.fromEntries(Object.entries(properties).map(([path, yaml]) => [path, "---\n" + yaml + "\n---\n"])),
};
const propertyRename = { from: "T.md", to: "Renamed.md", dependents: Object.keys(properties) };

export const renamePropertyProbe = {
  bases, files: propertyFiles, rename: propertyRename, corpusId: "rename-property-links-v1",
  corpusDigest: createHash("sha256").update(JSON.stringify({ files: propertyFiles, bases, rename: propertyRename })).digest("hex"),
};
