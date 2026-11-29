import { createHash } from "node:crypto";

const files = { "Ready.md": "# Readiness target\n", "Probe.md": "[[Ready]]\n" };
const bases = [];
for (const [label, space] of [["202F", "\u202f"], ["2007", "\u2007"], ["3000", "\u3000"]]) {
  const disk = `Spaces/${label}A${space}B.md`;
  files[disk] = `# U+${label}\n`;
  for (const [variant, literal] of [["raw", disk], ["space", disk.replace(space, " ")]]) {
    const path = `Bases/${label}-${variant}.base`;
    files[path] = `filters: 'file.path == ${JSON.stringify(literal)}'\nviews:\n  - type: table\n    name: Rows\n`;
    bases.push({ path, view: "Rows" });
  }
}

export const pathSpacesProbe = {
  corpusId: "path-spaces-v1",
  corpusDigest: createHash("sha256").update(JSON.stringify({ files, bases })).digest("hex"),
  files,
  bases,
};
