import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  findSiblingPathCollisions,
  normalizeVaultPathIdentity,
  resolveUniqueVaultDiskPath,
  uniqueVaultDiskName,
} from "../dist/services/vaultPathIdentity.js";

const root = await mkdtemp(path.join(os.tmpdir(), "vault-path-identity-"));
try {
  const vault = path.join(root, "vault");
  await mkdir(vault);
  const oldSpelling = "Team\u00a0Note.md";
  const alias = "Team Note.md";
  await writeFile(path.join(vault, oldSpelling), "Original fixture bytes.");
  assert.equal(normalizeVaultPathIdentity("Cafe\u0301\u202fNote.md"), "Caf\u00e9 Note.md");
  assert.notEqual(normalizeVaultPathIdentity("Note.md"), normalizeVaultPathIdentity("note.md"));
  assert.equal(uniqueVaultDiskName([oldSpelling, oldSpelling], alias), oldSpelling);
  assert.deepEqual(findSiblingPathCollisions([oldSpelling, alias, "Other.md"]), new Set([oldSpelling, alias]));

  process.env.OBSIDIAN_RUNTIME_MODE = "headless-readonly";
  process.env.OBSIDIAN_VAULT = vault;
  process.env.SEMANTIC_SEARCH_PREWARM = "false";
  const { VaultFileService } = await import("../dist/services/vaultFileService.js");
  const legacy = new VaultFileService(vault);
  assert.equal((await legacy.read(oldSpelling, {})).content, "Original fixture bytes.");
  await assert.rejects(legacy.read(alias, {}), { code: "ENOENT" },
    "Path identity helper stays disconnected from the existing runtime read");

  assert.equal(await resolveUniqueVaultDiskPath(vault, alias), path.join(vault, oldSpelling));
  await writeFile(path.join(vault, alias), "Another note.");
  await assert.rejects(resolveUniqueVaultDiskPath(vault, oldSpelling), error =>
    error.code === "CONFLICT" && error.details.reasonCode === "path_normalization_collision" &&
    !JSON.stringify(error.details).includes("Team"));
  assert.equal((await legacy.read(alias, {})).content, "Another note.");

  const outside = path.join(root, "outside");
  await mkdir(outside);
  await symlink(outside, path.join(vault, "Alias"), process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(resolveUniqueVaultDiskPath(vault, "Alias"), { code: "FORBIDDEN" });
  await assert.rejects(resolveUniqueVaultDiskPath(vault, "../outside"), { code: "VALIDATION_ERROR" });
  await assert.rejects(resolveUniqueVaultDiskPath(vault, "Team.md:stream"), { code: "VALIDATION_ERROR" });
  console.log("PASS: vault path identity helpers and dormant legacy routing.");
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
}
