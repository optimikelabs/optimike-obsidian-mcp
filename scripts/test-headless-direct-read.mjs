import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, { link, mkdir, mkdtemp, open, readFile, rename, rm, symlink, truncate, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { mock } from "node:test";
import { syncVaultBinding } from "../dist/services/syncVaultBinding.js";
import { formatVaultTimestamp } from "../dist/utils/obsidian/timestampFormat.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// Windows can expose TMP under an 8.3 alias while the reader uses realpath.
const scratch = await fs.realpath(await mkdtemp(path.join(os.tmpdir(), "headless-direct-read-")));
try {
  const vault = path.join(scratch, "vault");
  await mkdir(vault);
  const heartbeat = path.join(scratch, "heartbeat.json");
  for (const folder of ["Empty", "Project\u202fFolder", ".hidden", "Excluded"]) {
    await mkdir(path.join(vault, folder));
  }
  const bytes = Buffer.from("\ufeff---\r\nlabel: fixture\r\n---\r\nRead fixture.\r\n\0Après\0\r\n", "utf8");
  const physical = path.join(vault, "Team\u00a0Note.md");
  await writeFile(physical, bytes);
  await writeFile(path.join(vault, "Project\u202fFolder", "Child.md"), "Nested fixture.");
  await writeFile(path.join(vault, ".hidden", "Hidden.md"), "Hidden fixture.");
  await writeFile(path.join(vault, "Excluded", "Excluded.md"), "Excluded fixture.");
  await writeFile(path.join(vault, "Other.canvas"), "{}");
  // The long s (U+017F) folds onto "s" in Unicode case-insensitive matching.
  const longS = "Other.ba" + String.fromCharCode(0x17f) + "e";
  await writeFile(path.join(vault, longS), "filters: {}");
  const baseBytes = Buffer.from("filters:\r\n  and:\r\n    - file.hasTag(\"été\")\r\nviews:\r\n  - type: table\r\n    name: Tableau\r\n", "utf8");
  await writeFile(path.join(vault, "Project\u202fFolder", "Tasks.base"), baseBytes);
  await writeFile(path.join(vault, "Project\u202fFolder", "Upper.BASE"), baseBytes);
  await writeFile(path.join(scratch, "Elsewhere.md"), "Outside fixture.");
  await symlink(scratch, path.join(vault, "Alias"), process.platform === "win32" ? "junction" : "dir");
  // Rewrite the same bytes a second later: the change time moves, the birthtime stays.
  await new Promise(resolve => setTimeout(resolve, 1_100));
  await writeFile(physical, bytes);

  const {
    OBSIDIAN_HEADLESS_DIRECT_READS: _directFlag,
    OBSIDIAN_HEADLESS_NOTE_STAT_PROVENANCE: _provenanceFlag,
    ...environment
  } = process.env;
  const readArgs = { filePath: "Team Note.md" };
  const listArgs = { dirPath: "/", recursionDepth: 0 };
  async function run(direct, test, mode = "headless-readonly", provenance = false) {
    const client = new Client({ name: "headless-direct-reads-fixture", version: "1" });
    try {
      await client.connect(new StdioClientTransport({
        command: process.execPath,
        args: ["dist/index.js"],
        env: {
          ...environment,
          OBSIDIAN_RUNTIME_MODE: mode,
          OBSIDIAN_SYNC_HEARTBEAT_FILE: heartbeat,
          OBSIDIAN_VAULT: vault,
          OBSIDIAN_CACHE_SOURCE: "filesystem",
          OBSIDIAN_ENABLE_CACHE: "false",
          OBSIDIAN_API_KEY: "",
          OBSIDIAN_BASE_URL: "http://127.0.0.1:1",
          OBSIDIAN_VAULT_EXCLUDE_PATTERNS: "Excluded/",
          MCP_TRANSPORT_TYPE: "stdio",
          MCP_PROTOCOL_MODE: "legacy",
          MCP_WRITE_MODE: "readonly",
          MCP_TOOL_PROFILE: "full",
          MCP_LOG_LEVEL: "error",
          SEMANTIC_SEARCH_PREWARM: "false",
          ...(direct && { OBSIDIAN_HEADLESS_DIRECT_READS: "true" }),
          ...(provenance && {
            OBSIDIAN_HEADLESS_NOTE_STAT_PROVENANCE: "true",
            OPTIMIKE_VAULT_TIMEZONE: "Europe/Paris",
            TZ: "Europe/Paris",
          }),
        },
      }));
      return await test(client);
    } finally {
      await client.close();
    }
  }

  async function call(client, name, args) {
    const reply = await client.callTool({ name, arguments: args });
    return { failed: Boolean(reply.isError), payload: JSON.parse(reply.content[0].text) };
  }

  const inactive = await run(false, async client => {
    const read = await call(client, "obsidian_read_note", readArgs);
    const list = await call(client, "obsidian_list_notes", listArgs);
    assert.equal(read.failed, true, "unset opt-in must keep the existing cache-only read path");
    assert.equal(list.failed, true, "unset opt-in must keep the existing cache-only list path");
    assert.equal(read.payload.error.code, "SERVICE_UNAVAILABLE");
    assert.equal(list.payload.error.code, "SERVICE_UNAVAILABLE");
    const base = await call(client, "obsidian_read_note", { filePath: "Project\u202fFolder/Tasks.base" });
    assert.equal(base.payload.error?.code, "SERVICE_UNAVAILABLE", "the cache route keeps refusing Bases files");
    return (await client.listTools()).tools.map(tool => tool.name).sort();
  });

  for (const mode of ["headless-guarded", "headless-filesystem"]) {
    await run(true, async client => {
      const read = await call(client, "obsidian_read_note", readArgs);
      const list = await call(client, "obsidian_list_notes", listArgs);
      assert.equal(read.payload.error?.code, "SERVICE_UNAVAILABLE", `${mode} must ignore direct note reads`);
      assert.equal(list.payload.error?.code, "SERVICE_UNAVAILABLE", `${mode} must ignore direct note listings`);
      const status = await call(client, "obsidian_runtime_status", {});
      assert.equal(status.payload.headlessRead?.source, undefined, mode);
    }, mode);
  }

  await run(true, async client => {
    const status = await call(client, "obsidian_runtime_status", {});
    assert.equal(status.failed, false);
    assert.equal(status.payload.sharedCache.ready, false);
    const capability = status.payload.capabilityManifest.capabilities.find(({ id }) => id === "vault-read");
    assert.equal(capability.available, true);
    assert.equal(capability.nextAction, "none");
    assert.deepEqual(capability.preferredTools, ["obsidian_read_note", "obsidian_list_notes"]);
    const freshness = status.payload.headlessRead;
    assert.equal(freshness.source, "filesystem-direct");
    assert.equal(freshness.freshness, "local-disk");
    assert.equal(freshness.available, true);
    assert.equal(freshness.upstreamSync, "unknown");
    assert.match(freshness.syncWarning, /local disk can be behind Obsidian Sync/i);
    const responseFreshness = { ...freshness };
    delete responseFreshness.available;
    const published = (await client.listTools()).tools.map(tool => tool.name).sort();
    assert.deepEqual(published, inactive, "the reader does not register additional tools");
    assert.ok(!published.includes("obsidian_update_note") && !published.includes("obsidian_note_replace_apply"));
    const read = await client.callTool({ name: "obsidian_read_note", arguments: { ...readArgs, includeStat: true } });
    const text = read.content[0].text;
    const payload = JSON.parse(text);
    assert.equal(Boolean(read.isError), false, JSON.stringify(payload));
    assert.ok(text.includes("\\u0000Après\\u0000"), "the MCP JSON result escapes both NUL characters");
    assert.deepEqual(Buffer.from(payload.content, "utf8"), bytes);
    assert.deepEqual(payload.headlessRead, responseFreshness);
    // Desktop reports the birthtime as the creation time, not the last change.
    const originalStat = await fs.stat(physical, { bigint: true });
    const hasBirthtime = originalStat.birthtimeNs > 0n || process.platform === "win32";
    // Round to the millisecond as the reader does: at .9996 s a truncation would
    // name the previous second.
    const ms = ns => Math.round(Number(ns / 1_000_000_000n) * 1_000 + Number(ns % 1_000_000_000n) / 1_000_000);
    const created = ms(hasBirthtime ? originalStat.birthtimeNs : originalStat.ctimeNs);
    assert.equal(payload.stats.createdTime, formatVaultTimestamp(created));
    // The reader converts the modification time as before, through a float.
    assert.equal(payload.stats.modifiedTime,
      formatVaultTimestamp(Math.round(Number(originalStat.mtimeNs) / 1e6)));
    if (hasBirthtime) {
      assert.notEqual(payload.stats.createdTime, formatVaultTimestamp(ms(originalStat.ctimeNs)),
        "the fixture separates the birthtime from the last change");
    }
    assert.equal(payload.statProvenance, undefined);
    assert.equal(payload.sha256, createHash("sha256").update(bytes).digest("hex"));
    // Desktop's JSON note carries link lists the disk alone does not match yet.
    const json = await call(client, "obsidian_read_note", { ...readArgs, format: "json" });
    assert.equal(json.failed, true, "the JSON note format is refused without Obsidian");
    assert.equal(json.payload.error.code, "SERVICE_UNAVAILABLE");
    assert.equal(json.payload.error.details.reasonCode, "note_json_requires_obsidian");
    assert.match(json.payload.error.message, /format "markdown"/);
    assert.ok(!JSON.stringify(json.payload).includes("Read fixture"));

    const list = await call(client, "obsidian_list_notes", listArgs);
    assert.equal(list.failed, false);
    assert.deepEqual(list.payload.headlessRead, responseFreshness);
    assert.equal(list.payload.omittedAmbiguousEntries, 0);
    assert.deepEqual(list.payload.entries.map(entry => entry.path), ["Empty/", "Project Folder/", "Team Note.md"]);
    const nested = await call(client, "obsidian_list_notes", { ...listArgs, recursionDepth: 1 });
    assert.ok(nested.payload.entries.some(entry => entry.path === "Project Folder/Child.md"));
    const child = await call(client, "obsidian_read_note", { filePath: "project folder/child.md" });
    assert.equal(child.failed, false);
    assert.equal(child.payload.content, "Nested fixture.");
    // Desktop serves a Bases file as its text: never report an existing one as missing.
    const base = await call(client, "obsidian_read_note", { filePath: "Project\u202fFolder/Tasks.base" });
    assert.equal(base.failed, false, JSON.stringify(base.payload));
    assert.equal(base.payload.content, baseBytes.toString("utf8"));
    assert.equal(base.payload.sha256, createHash("sha256").update(baseBytes).digest("hex"));
    assert.deepEqual(base.payload.headlessRead, responseFreshness);
    // Same lookup as a note: another letter case finds the unique match.
    const otherCase = await call(client, "obsidian_read_note", { filePath: "project folder/tasks.base" });
    assert.equal(otherCase.failed, false, JSON.stringify(otherCase.payload));
    assert.equal(otherCase.payload.content, baseBytes.toString("utf8"));
    const upper = await call(client, "obsidian_read_note", { filePath: "Project\u202fFolder/Upper.BASE" });
    assert.equal(upper.failed, false, JSON.stringify(upper.payload));
    assert.equal(upper.payload.content, baseBytes.toString("utf8"));
    const otherExtension = await call(client, "obsidian_read_note", { filePath: longS });
    assert.equal(otherExtension.failed, true, "only .base in any ASCII letter case is a Bases file");
    assert.equal(otherExtension.payload.error.code, "NOT_FOUND");
    const missingBase = await call(client, "obsidian_read_note", { filePath: "Project\u202fFolder/Missing.base" });
    assert.equal(missingBase.failed, true);
    assert.equal(missingBase.payload.error.code, "NOT_FOUND");
    const completed = new Date(Date.now() - 10_000).toISOString();
    await writeFile(heartbeat, JSON.stringify({
      version: 3,
      vaultBinding: await syncVaultBinding(vault),
      heartbeatAt: new Date().toISOString(),
      state: "ok",
      lastSuccessfulPull: { startedAt: completed, completedAt: completed },
    }));
    for (const [tool, args] of [
      ["obsidian_runtime_status", {}],
      ["obsidian_read_note", readArgs],
      ["obsidian_list_notes", listArgs],
      ["obsidian_list_notes", { dirPath: "Empty", responseMode: "tree" }],
    ]) {
      const result = await call(client, tool, args);
      assert.equal(result.failed, false, tool);
      assert.equal(result.payload.headlessRead.upstreamSync, "current", tool);
      assert.equal(result.payload.headlessRead.lastSuccessfulPullAt, completed, tool);
      assert.match(result.payload.headlessRead.syncWarning, /local disk can be behind Obsidian Sync/i);
    }

    for (const filePath of [".hidden/Hidden.md", "Excluded/Excluded.md", "Alias/Elsewhere.md", "../Elsewhere.md"]) {
      assert.equal((await call(client, "obsidian_read_note", { filePath })).failed, true, filePath);
    }

    const colliding = path.join(vault, "Team Note.md");
    await writeFile(colliding, "Distinct fixture bytes.");
    const conflict = await call(client, "obsidian_read_note", readArgs);
    assert.equal(conflict.failed, true);
    assert.equal(conflict.payload.error.code, "CONFLICT");
    assert.equal(conflict.payload.error.details.reasonCode, "path_normalization_collision");
    assert.ok(!JSON.stringify(conflict.payload).includes("fixture bytes"));
    const partialList = await call(client, "obsidian_list_notes", listArgs);
    assert.deepEqual(partialList.payload.entries.map(entry => entry.path), ["Empty/", "Project Folder/"]);
    assert.equal(partialList.payload.omittedAmbiguousEntries, 2);
    assert.deepEqual(await readFile(physical), bytes);
    assert.equal(await readFile(colliding, "utf8"), "Distinct fixture bytes.");

    const invalidNotes = new Map([
      ["Latin1.md", Buffer.from("caf\xe9", "latin1")],
      ["Utf16Bom.md", Buffer.from("\ufeffcontent", "utf16le")],
      ["InvalidWithNul.md", Buffer.from([0x00, 0xff])],
      ["EmbeddedNul.BASE", Buffer.from("filters: {}\0", "utf8")],
    ]);
    for (const [filePath, content] of invalidNotes) {
      await writeFile(path.join(vault, filePath), content);
      const invalid = await call(client, "obsidian_read_note", { filePath });
      assert.equal(invalid.failed, true);
      assert.equal(invalid.payload.error.code, "VALIDATION_ERROR");
      assert.equal(invalid.payload.error.details.reasonCode, "headless_note_unsupported_encoding");
      assert.match(invalid.payload.error.message, /require UTF-8/);
    }

    const large = path.join(vault, "Large.md");
    await writeFile(large, "");
    await truncate(large, 16 * 1024 * 1024 + 1);
    const oversized = await call(client, "obsidian_read_note", { filePath: "Large.md" });
    assert.equal(oversized.failed, true);
    assert.equal(oversized.payload.error.code, "VALIDATION_ERROR");
    assert.equal(oversized.payload.error.details.reasonCode, "headless_note_too_large");
    assert.match(oversized.payload.error.message, /16 MiB/);

    await link(path.join(scratch, "Elsewhere.md"), path.join(vault, "Hardlink.md"));
    const hardlink = await call(client, "obsidian_read_note", { filePath: "Hardlink.md" });
    assert.equal(hardlink.payload.error.code, "FORBIDDEN");
    assert.match(hardlink.payload.error.message, /hard links/);

    const largeBase = { filePath: "Large.base" };
    const largeBasePath = path.join(vault, largeBase.filePath);
    const atLimit = "# " + "é".repeat(131_071); // 262,144 UTF-8 bytes.
    await writeFile(largeBasePath, atLimit);
    const acceptedBase = await call(client, "obsidian_read_note", largeBase);
    assert.equal(acceptedBase.failed, false, JSON.stringify(acceptedBase.payload.error));
    assert.equal(acceptedBase.payload.content, atLimit);

    await writeFile(largeBasePath, atLimit + "x");
    const oversizedBase = await call(client, "obsidian_read_note", largeBase);
    assert.equal(oversizedBase.failed, true);
    const { code, message, details } = oversizedBase.payload.error;
    assert.deepEqual({ code, message, reasonCode: details.reasonCode }, {
      code: "VALIDATION_ERROR",
      message: "This Base exceeds the 256 KiB limit for direct Base file reads.",
      reasonCode: "headless_base_file_too_large",
    });

    const nestedDir = path.join(vault, "Dir");
    await mkdir(nestedDir);
    await writeFile(path.join(nestedDir, "B.md"), "Upper case");
    const wrongCase = await call(client, "obsidian_read_note", { filePath: "dir/b.md" });
    assert.equal(wrongCase.payload.content, "Upper case");

    const alternate = path.join(nestedDir, "b.md");
    const caseSensitive = await writeFile(alternate, "Lower case", { flag: "wx" }).then(
      () => true,
      error => {
        if (error.code === "EEXIST") return false;
        throw error;
      },
    );
    if (caseSensitive) {
      const exact = await call(client, "obsidian_read_note", { filePath: "Dir/b.md" });
      assert.equal(exact.payload.content, "Lower case");
      const ambiguous = await call(client, "obsidian_read_note", { filePath: "dir/b.md" });
      assert.equal(ambiguous.payload.error.code, "CONFLICT");
      assert.match(ambiguous.payload.error.message, /Use the exact path/);
      const otherDir = path.join(vault, "dir");
      await mkdir(otherDir);
      const uniqueFullPath = await call(client, "obsidian_read_note", { filePath: "dir/B.md" });
      assert.equal(uniqueFullPath.payload.error.code, "CONFLICT");
      await writeFile(path.join(nestedDir, "Unique.md"), "Only full match");
      const unique = await call(client, "obsidian_read_note", { filePath: "dir/unique.md" });
      assert.equal(unique.payload.content, "Only full match");
    }
  });
  const obsidian = path.join(vault, ".obsidian");
  const fdm = path.join(obsidian, "plugins", "frontmatter-date-manager");
  await mkdir(fdm, { recursive: true });
  await writeFile(path.join(obsidian, "community-plugins.json"), '["frontmatter-date-manager"]');
  await writeFile(path.join(fdm, "data.json"), JSON.stringify({
    headerCreated: "created", enableCreateTime: true, timezone: "Europe/Paris", filterRules: "",
  }));
  const cases = [
    {
      filePath: "Dated.md",
      content: "---\ncreated: 2023-01-02T03:04\n---\nDated fixture.\n",
      createdTime: "03:04:00 AM | 01-02-2023",
      creationSource: { source: "frontmatter", reliability: "recorded", property: "created", precision: "minute" },
    },
    {
      filePath: "Undated.md",
      content: "Undated fixture.\n",
      createdTime: "N/A",
      creationSource: { source: "unavailable", reason: "property_missing_or_invalid" },
    },
  ];
  const modified = new Date("2025-05-05T05:05:05.000Z");
  for (const { filePath, content } of cases) {
    await writeFile(path.join(vault, filePath), content);
    await utimes(path.join(vault, filePath), modified, modified);
  }

  await run(true, async client => {
    const actual = [];
    const expected = [];
    for (const { filePath, createdTime, creationSource } of cases) {
      const disk = await fs.stat(path.join(vault, filePath));
      // Direct reads trust a Windows birthtime, the epoch included.
      const hasBirthtime = disk.birthtimeMs > 0 || process.platform === "win32";
      const statProvenance = {
        source: "filesystem",
        ctime: {
          source: hasBirthtime ? "filesystem-reported-birthtime" : "filesystem-change-time",
          reliability: "local-only",
        },
        createdTime: creationSource,
        modifiedTime: { source: "filesystem", reliability: "observed" },
      };
      const { failed, payload } = await call(client, "obsidian_read_note", { filePath, includeStat: true });
      assert.equal(failed, false, JSON.stringify(payload));
      assert.equal(payload.headlessRead.source, "filesystem-direct");
      actual.push({
        filePath, statProvenance: payload.statProvenance,
        createdTime: payload.stats.createdTime, modifiedTime: payload.stats.modifiedTime,
      });
      expected.push({ filePath, statProvenance, createdTime, modifiedTime: "07:05:05 AM | 05-05-2025" });
      const json = await call(client, "obsidian_read_note", { filePath, format: "json", includeStat: true });
      assert.equal(json.payload.error?.details?.reasonCode, "note_json_requires_obsidian", filePath);
    }
    assert.deepEqual(actual, expected, "direct reads with statistics retain timestamp provenance");
  }, "headless-readonly", true);

  // Force equal-length edits after the bytes are captured and before the
  // second stat. This exercises the check and retry without timing races.
  process.env.OBSIDIAN_RUNTIME_MODE = "headless-readonly";
  process.env.OBSIDIAN_VAULT = vault;
  process.env.OBSIDIAN_HEADLESS_DIRECT_READS = "true";
  const { configuredHeadlessVaultReader } = await import("../dist/services/headlessVaultReader.js");
  const reader = configuredHeadlessVaultReader();
  const changing = path.join(vault, "Changing.md");
  await writeFile(changing, "original");
  const handle = await open(changing);
  const prototype = Object.getPrototypeOf(handle);
  await handle.close();
  const readFileBytes = prototype.read;
  let changesLeft = 1;
  let changesMade = 0;
  const patchedRead = mock.method(prototype, "read", async function (...args) {
    const result = await readFileBytes.apply(this, args);
    if (result.bytesRead && changesLeft > 0) {
      changesLeft--;
      changesMade++;
      await writeFile(changing, "changed" + changesMade);
      const timestamp = new Date(1_000_000 * changesMade);
      await utimes(changing, timestamp, timestamp);
    }
    return result;
  });
  try {
    assert.equal((await reader.readNote("Changing.md")).content, "changed1");
    changesLeft = 3;
    await assert.rejects(reader.readNote("Changing.md"), { code: "CONFLICT" });
    assert.equal(changesLeft, 1, "at most one retry for an ongoing edit");
  } finally {
    patchedRead.mock.restore();
  }

  // Publish a note by rename after a child directory has been enumerated.
  // The recursive result must contain the new snapshot or fail as a whole.
  const { ObsidianListNotesInputSchema, processObsidianListNotes } =
    await import("../dist/mcp-server/tools/obsidianListNotesTool/logic.js");
  const listRoot = path.join(vault, "List");
  const hot = path.join(listRoot, "Hot");
  await mkdir(hot, { recursive: true });
  await writeFile(path.join(listRoot, "Stable.md"), "Stable");
  await writeFile(path.join(hot, "Original.md"), "Original");
  const args = ObsidianListNotesInputSchema.parse({ dirPath: "List", recursionDepth: 1 });
  // Keep the observed directory metadata fixed so the regression exercises
  // membership verification even when stat does not reveal the publication.
  const statEntry = fs.lstat;
  let hotStat;
  const patchedStat = mock.method(fs, "lstat", async function (entry, options) {
    const stat = await statEntry(entry, options);
    if (options?.bigint && path.relative(hot, entry) === "") return hotStat ??= stat;
    return stat;
  });
  const readDirectory = fs.readdir;
  let rootListings = 0;
  let childListings = 0;
  let publications = 1;
  let removeChild = false;
  const patchedList = mock.method(fs, "readdir", async function (directory, options) {
    if (options?.withFileTypes && path.relative(listRoot, directory) === "") rootListings++;
    if (options?.withFileTypes && path.relative(hot, directory) === "") {
      childListings++;
      if (removeChild) await rm(hot, { recursive: true });
    }
    const result = await readDirectory(directory, options);
    if (options?.withFileTypes && path.relative(hot, directory) === "" && publications > 0) {
      publications--;
      const incoming = path.join(hot, ".incoming");
      await writeFile(incoming, "Synced");
      await rename(incoming, path.join(hot, `Synced${childListings}.md`));
    }
    return result;
  });
  syncBuiltinESMExports();
  try {
    const recovered = await processObsidianListNotes(args, {});
    assert.equal(publications, 0, "the race fixture must publish inside the enumerated child");
    assert.ok(recovered.entries.some(({ path }) => path === "List/Hot/Synced1.md"));
    assert.equal(rootListings, 2, "one scan and one verification, with no retry for the stable parent");
    assert.equal(childListings, 4, "one retry for the changed child");

    publications = 5;
    await assert.rejects(processObsidianListNotes(args, {}), {
      code: "CONFLICT", details: { reasonCode: "headless_entry_changed" },
    });
    assert.equal(publications, 1, "persistent changes fail after two directory attempts");

    publications = 0;
    removeChild = true;
    await assert.rejects(processObsidianListNotes(args, {}), { code: "NOT_FOUND" },
      "a vanished child must not produce a partial successful listing");
  } finally {
    patchedList.mock.restore();
    patchedStat.mock.restore();
    syncBuiltinESMExports();
  }

  console.log("PASS: optional direct headless reads, byte identity, inventory safety, and unchanged write surface.");
} finally {
  await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
}
