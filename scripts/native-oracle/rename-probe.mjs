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
