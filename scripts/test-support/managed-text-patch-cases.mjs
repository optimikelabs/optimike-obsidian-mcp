// Shared synthetic cases for the filesystem and live MCP contract suites.
export const previousModification = "2020-02-03T04:05:06";
export const managedTextPatchSource = [
  "---", "created_at: 2019-02-03", "updated_at: " + previousModification,
  "statut: actif", "x: y", "---", "a", "needle", "o", "",
].join("\n");

const combinedExpected = managedTextPatchSource.replace("needle", "révisé").replace("statut: actif", "statut: stable");

export const managedTextPatchCases = [
  {
    id: "combined-body-frontmatter",
    operations: [{ op: "replace_literal", search: "needle", replacement: "révisé" }],
    frontmatterOperations: [{ op: "set", key: "statut", value: "stable" }],
    expected: combinedExpected,
    expectedFilesystem: combinedExpected.replace("statut: stable", 'statut: "stable"'),
  },
  {
    id: "prepend-body",
    operations: [{ op: "prepend_body", text: "Été\n\n" }],
    expected: managedTextPatchSource.replace("\na\n", "\nÉté\n\na\n"),
  },
];
