import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";

const npmCli = process.env.npm_execpath;
const command = npmCli
  ? process.execPath
  : process.platform === "win32"
    ? "npm.cmd"
    : "npm";
const args = npmCli
  ? [npmCli, "pack", "--dry-run", "--json"]
  : ["pack", "--dry-run", "--json"];
const output = execFileSync(command, args, {
  cwd: process.cwd(),
  encoding: "utf8",
  stdio: ["ignore", "pipe", "inherit"],
});

const report = JSON.parse(output);
const files = new Set(
  report.flatMap((entry) => entry.files.map((file) => file.path)),
);
const requiredFiles = [
  "docs/asset-import.md",
  "docs/asset-import.fr.md",
  "llms-install.md",
  "dist/setup/cli.js",
  "dist/setup/launch.js",
  "scripts/install-bridge-bundle.mjs",
  "dist/services/assets/assetWorker.js",
  "dist/services/assets/windowsAssetFiles.js",
  "dist/mcp-server/tools/assetImportTools/registration.js",
  "scripts/test-asset-surface.mjs",
  "docs/native-note-move-m3.md",
  "docs/governed-note-delete.md",
  "docs/undo.md",
  "docs/undo.fr.md",
  "docs/denied-folders.md",
  "docs/denied-folders.fr.md",
  "docs/audit-followups-20261027.md",
  "scripts/list-foreign-journals.mjs",
  "scripts/notify-save-journal-alerts.mjs",
  "scripts/test-support/isolated-state.mjs",
  "dist/services/operations/noteDeleteOperationAdapter.js",
  "dist/services/markdownTags.js",
  "docs/durable-note-create-m4.md",
  "docs/base-row-patch-m5.md",
  "docs/cycle-20260920/CODEX-FINALISATION.md",
  "docs/cycle-20260920/ROADMAP.md",
  "docs/cycle-20260920/cycle.json",
  "scripts/check-cycle-source.mjs",
  "dist/services/baseRowsPatchRuntime.js",
  "dist/services/baseRowSelection.js",
  "dist/services/operations/nativeNoteMoveOperationAdapter.js",
  "dist/services/operations/noteCreateOperationAdapter.js",
  "dist/index.js",
  "dist/stdio-proxy.js",
  "README.md",
  "README.fr.md",
  "SECURITY.md",
  "SECURITY.fr.md",
  "docs/README.md",
  "docs/README.fr.md",
  "docs/tool-surface-profiles.md",
  "docs/tool-surface-profiles.fr.md",
  "docs/bridge-packaging.md",
  "docs/bridge-packaging.fr.md",
  "docs/mcp-2026-dual-stack.md",
  "docs/mcp-skills.md",
  "docs/governed-note-replacement.md",
  "docs/governed-note-replacement.fr.md",
  "docs/governed-frontmatter-p1.md",
  "docs/governed-frontmatter-p1.fr.md",
  "docs/adr/ADR-Governed-Frontmatter-P1.md",
  "docs/governed-base-formula-p2.md",
  "docs/governed-base-formula-p2.fr.md",
  "docs/adr/ADR-Governed-Base-Formula-P2.md",
  "docs/governed-canvas-p3.md",
  "docs/governed-canvas-p3.fr.md",
  "docs/governed-text-patch-p4.md",
  "docs/governed-text-patch-p4.fr.md",
  "docs/adr/ADR-Governed-Canvas-P3.md",
  "docs/adr/README.md",
  "scripts/test-governed-note-replace-mcp.mjs",
  "scripts/test-governed-note-replace-http.mjs",
  "scripts/smoke-atomic-note-mcp-live.mjs",
  "scripts/test-frontmatter-p1-idempotency.mjs",
  "scripts/test-governed-frontmatter-mcp.mjs",
  "scripts/test-governed-frontmatter-http.mjs",
  "scripts/smoke-governed-frontmatter-live.mjs",
  "scripts/test-text-patch-compiler.mjs",
  "scripts/test-governed-text-patch-mcp.mjs",
  "plugins/obsidian-bases-bridge/build/main.js",
  "plugins/obsidian-bases-bridge/build/manifest.json",
  "plugins/obsidian-atomic-write-bridge/build/main.js",
  "plugins/obsidian-atomic-write-bridge/build/manifest.json",
  "plugins/obsidian-operon-bridge/build/main.js",
  "plugins/obsidian-operon-bridge/build/manifest.json",
  "scripts/build-bridge-bundle.mjs",
  "scripts/install-bridge-bundle.mjs",
  "scripts/install-bridge-bundle.ps1",
  "scripts/archive-bridge-bundle.ps1",
  "scripts/verify-bridge-release-assets.mjs",
  "scripts/test-bridge-packaging-p3.mjs",
  "scripts/smoke-bridge-packaging-live.mjs",
];

// The save journal the server loads (config: store.cjs, reader.cjs) and the operator's command, with every module they
// load in turn: one of them missing, a server installed from the package refuses every creation.
const journal = "plugins/optimike-save-journal/";
const journalFiles = new Set(["store.cjs", "reader.cjs", "resolve.cjs"].map((name) => journal + name));
for (const file of journalFiles) {
  for (const [, required] of readFileSync(file, "utf8").matchAll(/require\("(\.[^"]+)"\)/g)) {
    journalFiles.add(path.posix.join(path.posix.dirname(file), required));
  }
  if (file.includes("/vendor-")) journalFiles.add(file.replace(/\.cjs$/, ".LICENSE"));
}
requiredFiles.push(...journalFiles, journal + "manifest.json");

const missing = requiredFiles.filter((file) => !files.has(file));
if (missing.length > 0) {
  throw new Error(
    `Package is missing required runnable, documentation or Bridge artifacts: ${missing.join(", ")}`,
  );
}

const forbiddenFiles = [
  ".github/security-contracts/external-move-native-mutation-contract.mjs",
];
const publishedSecurityContracts = forbiddenFiles.filter((file) =>
  files.has(file),
);
if (publishedSecurityContracts.length > 0) {
  throw new Error(
    `Package must not ship dormant native-mutation security contracts: ${publishedSecurityContracts.join(", ")}`,
  );
}

console.log(
  `PASS: package contains ${requiredFiles.length} runnable server, governed-operation, documentation and Bridge artifacts`,
);
