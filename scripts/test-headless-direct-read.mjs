import "./test-support/isolated-state.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import fs, { link, mkdir, mkdtemp, open, readFile, rename, rm, symlink, truncate, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { mock, test } from "node:test";
import { syncVaultBinding } from "../dist/services/syncVaultBinding.js";
import { formatVaultTimestamp } from "../dist/utils/obsidian/timestampFormat.js";
import {
  HEADLESS_FRONTMATTER_LIMITS, MAX_HEADLESS_FRONTMATTER_LENGTH,
} from "../dist/services/obsidianRestAPI/readFrontmatter.js";
import { DIRECT_LISTING_PROBE_BUDGET } from "../dist/services/headlessVaultFilesystem.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// Windows can expose TMP under an 8.3 alias while the reader uses realpath.
const scratch = await fs.realpath(await mkdtemp(path.join(os.tmpdir(), "headless-direct-read-")));
try {
  const vault = path.join(scratch, "vault");
  await mkdir(vault);
  const heartbeat = path.join(scratch, "heartbeat.json");
  // A direct listing refuses a scope that holds a link or a user exclusion:
  // those read fixtures live in their own folder, next to a plain file.
  for (const folder of ["Empty", "Project\u202fFolder", ".hidden", "Guarded/Excluded"]) {
    await mkdir(path.join(vault, folder), { recursive: true });
  }
  const bytes = Buffer.from("\ufeff---\r\nlabel: fixture\r\n---\r\nRead fixture.\r\n\0Après\0\r\n", "utf8");
  const physical = path.join(vault, "Team\u00a0Note.md");
  await writeFile(physical, bytes);
  await writeFile(path.join(vault, "Project\u202fFolder", "Child.md"), "Nested fixture.");
  await writeFile(path.join(vault, ".hidden", "Hidden.md"), "Hidden fixture.");
  await writeFile(path.join(vault, "Guarded", "Excluded", "Excluded.md"), "Excluded fixture.");
  await writeFile(path.join(vault, "Guarded", "Readme.md"), "Guarded fixture.");
  await writeFile(path.join(vault, "Other.canvas"), "{}");
  // The long s (U+017F) folds onto "s" in Unicode case-insensitive matching.
  const longS = "Other.ba" + String.fromCharCode(0x17f) + "e";
  await writeFile(path.join(vault, longS), "filters: {}");
  const baseBytes = Buffer.from("filters:\r\n  and:\r\n    - file.hasTag(\"été\")\r\nviews:\r\n  - type: table\r\n    name: Tableau\r\n", "utf8");
  await writeFile(path.join(vault, "Project\u202fFolder", "Tasks.base"), baseBytes);
  await writeFile(path.join(vault, "Project\u202fFolder", "Upper.BASE"), baseBytes);
  await writeFile(path.join(scratch, "Elsewhere.md"), "Outside fixture.");
  await symlink(scratch, path.join(vault, "Guarded", "Alias"), process.platform === "win32" ? "junction" : "dir");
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
  async function run(direct, exercise, mode = "headless-readonly", provenance = false, restPort) {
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
          OBSIDIAN_API_KEY: restPort ? "synthetic-rest-key" : "",
          OBSIDIAN_BASE_URL: "http://127.0.0.1:" + (restPort ?? 1),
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
      return await exercise(client);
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
    assert.deepEqual(capability.preferredTools, ["obsidian_read_note", "obsidian_list_notes", "obsidian_get_frontmatter"]);
    const freshness = status.payload.headlessRead;
    assert.equal(freshness.source, "filesystem-direct");
    assert.equal(freshness.freshness, "local-disk");
    assert.equal(freshness.available, true);
    assert.equal(freshness.upstreamSync, "unknown");
    assert.match(freshness.syncWarning, /local disk can be behind Obsidian Sync/i);
    const responseFreshness = { ...freshness };
    delete responseFreshness.available;
    const published = (await client.listTools()).tools.map(tool => tool.name).sort();
    assert.deepEqual(published, [...inactive, "obsidian_get_frontmatter"].sort(),
      "the direct flag adds exactly the read-only frontmatter tool");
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
    assert.equal(list.payload.omittedAmbiguousEntries, undefined);
    assert.equal(list.payload.omittedUnsupportedEntries, undefined);
    // "Guarded" holds a file: Desktop lists it, whatever lies next to that file.
    assert.deepEqual(list.payload.entries.map(entry => entry.path), ["Guarded/", "Project Folder/", longS, "Other.canvas", "Team Note.md"]);
    const emptyRoot = await call(client, "obsidian_list_notes", { ...listArgs, dirPath: "" });
    assert.deepEqual(emptyRoot.payload.entries, list.payload.entries, "the root is \"\" or \"/\"");
    // One level deeper, the scope holds an excluded folder and a link: refused.
    const nested = await call(client, "obsidian_list_notes", { ...listArgs, recursionDepth: 1 });
    assert.equal(nested.failed, true);
    assert.equal(nested.payload.error.code, "SERVICE_UNAVAILABLE");
    assert.equal(nested.payload.error.details.reasonCode, "listing_requires_obsidian");
    assert.ok(!JSON.stringify(nested.payload).includes(scratch));
    const projectFolder = list.payload.entries.find(entry => entry.path.startsWith("Project")).path;
    const project = await call(client, "obsidian_list_notes", { dirPath: projectFolder, recursionDepth: 0 });
    assert.ok(project.payload.entries.some(entry => entry.path === projectFolder + "Child.md"), JSON.stringify(project.payload));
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
    // Absent here may mean not pulled yet: the miss reports the same freshness.
    assert.deepEqual(missingBase.payload.headlessRead, responseFreshness);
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

    for (const filePath of [".hidden/Hidden.md", "Guarded/Excluded/Excluded.md", "Guarded/Alias/Elsewhere.md", "../Elsewhere.md"]) {
      assert.equal((await call(client, "obsidian_read_note", { filePath })).failed, true, filePath);
    }

    const colliding = path.join(vault, "Team Note.md");
    await writeFile(colliding, "Distinct fixture bytes.");
    const conflict = await call(client, "obsidian_read_note", readArgs);
    assert.equal(conflict.failed, true);
    assert.equal(conflict.payload.error.code, "CONFLICT");
    assert.equal(conflict.payload.error.details.reasonCode, "path_normalization_collision");
    assert.ok(!JSON.stringify(conflict.payload).includes("fixture bytes"));
    // Desktop indexes one of the two names: a listing that holds them is refused, not partial.
    const collidingList = await call(client, "obsidian_list_notes", listArgs);
    assert.equal(collidingList.failed, true, JSON.stringify(collidingList.payload));
    assert.equal(collidingList.payload.error.details.reasonCode, "listing_requires_obsidian");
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
  const listingFixtures = {
    "/vault/Parity/": ["Assets/", "Types.md"],
    "/vault/Parity/Assets/": ["Deep/", "Diagram.canvas", "Image.PNG", "Paper.pdf", "Readme", "Table.base", "record.unknown"],
    "/vault/Parity/Assets/Deep/": ["Voice.m4a"],
    "/vault/Policy/": ["Excluded/", "private.log"],
    "/vault/Policy/Excluded/": ["Omitted.pdf"],
    // The live client trims the requested folder: " Space" lists "Space".
    "/vault/Space/": ["Child/", "Normal.pdf", "Status.md", ...(process.platform === "win32" ? [] : ["Status.md "])],
    "/vault/ Space/": ["Leading.pdf", "Status.md"],
    "/vault/Space/Child/": ["Match.pdf"],
    // The live route lists descendants from the raw request: "Space " + "Child/".
    "/vault/Space /Child/": ["Other.pdf"],
    // Desktop indexes a name once, whatever the number of disk spellings.
    "/vault/Collision/": ["Caf\u00e9.md", "Ordinary.md", "Team Note.md"],
    // Local REST lists the names matched by the built-in MCP exclusions.
    "/vault/Defaults/": ["Screenshots 2026/", "build/", "tmp/", "Plain.md", "data.db", "run.log"],
    "/vault/Defaults/build/": ["Out.pdf"],
    "/vault/Defaults/tmp/": ["Scratch.md"],
    "/vault/Defaults/Screenshots 2026/": ["Shot.png"],
    "/vault/Caf\u00e9/": ["Menu.md"],
    // Local REST sorts by code unit; localeCompare ranks these two names equal.
    "/vault/Order/": ["A \u200c.md", "A \u200d.md"],
    // A link below the requested depth: Desktop lists "Sub" for its own file.
    "/vault/Nest/": ["Sub/"],
    "/vault/Nest/Sub/": ["File.pdf", "Link/"],
    "/vault/Nest/Sub/Link/": ["Outside.md", "Outside.png"],
    "/vault/Budget/": ["Plain.pdf"],
  };
  const noteFixtures = {
    "Parity/Types.md": {
      content: "\uFEFF---\r\n" + [
        "date: 2026-03-01",
        "timestamp: 2026-03-01T04:05:06+01:00",
        "tags: [one, '#two']",
        "list: [1, false, null, '', {nested: true}]",
        "noValue:",
        "explicitNull: null",
        "literalEmpty: ''",
        "'': empty key",
        "position: reserved",
        "constructor: real key",
      ].join("\r\n") + "\r\n---\r\nBody with a NUL\0\r\n---\r\ndate: body text\r\n",
      frontmatter: {
        date: "2026-03-01", timestamp: "2026-03-01T04:05:06+01:00", tags: ["one", "#two"],
        list: [1, false, null, "", { nested: true }], noValue: null, explicitNull: null,
        literalEmpty: "", "": "empty key", constructor: "real key",
      },
    },
    "Absent.md": { content: "# Body\n---\nkey: body\n---\n", frontmatter: {} },
    "Empty.md": { content: "---\n# comment\n---\n", frontmatter: {} },
    "DoubleBom.md": { content: "\uFEFF\uFEFF---\nkey: value\n---\n", frontmatter: { key: "value" } },
    "Block.md": {
      content: "---\nkey: |\n  line one\n  line two\n---\n", frontmatter: { key: "line one\nline two\n" },
    },
    "NullKey.md": { content: "---\nnull: own empty key\n3: number key\n---\n", frontmatter: { "": "own empty key", 3: "number key" } },
    "Invalid.md": { content: "---\nPRIVATE_FIXTURE: [unclosed\n---\n", frontmatter: { date: "cache-only" } },
    "Unclosed.md": { content: "---\ndate: unclosed\n", frontmatter: {} },
    "Tagged.md": { content: "---\ndate: !!timestamp 2026-03-01\n---\n", frontmatter: { date: "2026-03-01T00:00:00.000Z" } },
    "KeepBreaks.md": { content: "---\ndate: |+\n  line\n\n---\n", frontmatter: { date: "line\n" } },
    "PrefixFence.md": { content: "---\ndate: value\n---prefix: true\n---\n", frontmatter: { date: "value" } },
    "BareCr.md": { content: "---\rdate: value\r---\r", frontmatter: { date: "value" } },
    "Case/Status.md": { content: "---\nstatus: draft\n---\n", frontmatter: { status: "draft" } },
    "Case/Caf\u00e9.md": { content: "---\nstatus: nfc\n---\n", frontmatter: { status: "nfc" } },
    // Desktop's file index folds NBSP: the key has a space, the disk name an NBSP.
    "Case/Team Note.md": {
      physical: "Case/Team\u00a0Note.md", content: "---\nstatus: nbsp\n---\n", frontmatter: { status: "nbsp" },
    },
    // Up to the limit, the block is parsed; one more character and it is left to Obsidian.
    "Limit.md": {
      content: "---\nkey: " + "x".repeat(MAX_HEADLESS_FRONTMATTER_LENGTH - 6) + "\n---\n",
      frontmatter: { key: "x".repeat(MAX_HEADLESS_FRONTMATTER_LENGTH - 6) },
    },
    "OverLimit.md": { content: "---\nkey: " + "x".repeat(MAX_HEADLESS_FRONTMATTER_LENGTH - 5) + "\n---\n", frontmatter: {} },
    "ManyKeys.md": {
      content: "---\n" + Array.from({ length: 20_000 }, (_, i) => `k${i}: v`).join("\n") + "\n---\n", frontmatter: {},
    },
    // Local REST's client trims the requested path before its exact lookup:
    // " Space/Status.md" reads "Space/Status.md", never the folder " Space".
    "Space/Status.md": { content: "---\nstatus: normal\n---\n", frontmatter: { status: "normal" } },
    " Space/Status.md": { content: "---\nstatus: with-space\n---\n", frontmatter: { status: "with-space" } },
    // Windows drops a trailing space from a file name.
    ...(process.platform !== "win32" && {
      "Space/Status.md ": { content: "---\nstatus: trailing\n---\n", frontmatter: { status: "trailing" } },
    }),
    // Ordinary frontmatter stays well inside the structural limits.
    "Ordinary.md": {
      content: "---\n" + Array.from({ length: 40 }, (_, i) => `key${i}: value ${i}`).join("\n") +
        "\ntags: [" + Array.from({ length: 30 }, (_, i) => `tag${i}`).join(", ") + "]\naliases:\n  - One\n  - Two\n---\n",
      frontmatter: {
        ...Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`key${i}`, `value ${i}`])),
        tags: Array.from({ length: 30 }, (_, i) => `tag${i}`), aliases: ["One", "Two"],
      },
    },
    // Under the length limit, blocks whose parse would cost too much are left to Obsidian.
    "TooManyKeys.md": {
      content: "---\n" + Array.from({ length: HEADLESS_FRONTMATTER_LIMITS.keys + 1 }, (_, i) => `k${i}:`).join("\n") + "\n---\n",
      frontmatter: {},
    },
    "TooManyEntries.md": {
      content: "---\nl: [" + Array.from({ length: HEADLESS_FRONTMATTER_LIMITS.entries + 1 }, () => "1").join(",") + "]\n---\n",
      frontmatter: {},
    },
    "DeepFlow.md": {
      content: "---\nl: " + "[".repeat(HEADLESS_FRONTMATTER_LIMITS.flowDepth + 1) +
        "]".repeat(HEADLESS_FRONTMATTER_LIMITS.flowDepth + 1) + "\n---\n",
      frontmatter: {},
    },
    "ManyAliases.md": {
      content: "---\na: &a [1, 2]\nl: [" + Array(HEADLESS_FRONTMATTER_LIMITS.aliases + 1).fill("*a").join(", ") + "]\n---\n",
      frontmatter: {},
    },
    "ManyComments.md": {
      content: "---\nk: v\n" + "#\n".repeat(HEADLESS_FRONTMATTER_LIMITS.tokens) + "---\n", frontmatter: {},
    },
  };
  const parity = path.join(vault, "Parity");
  for (const folder of ["Assets/Deep", "Empty/Nested", ".dot", ".obsidian"]) {
    await mkdir(path.join(parity, folder), { recursive: true });
  }
  for (const folder of ["Case", "Space", " Space"]) await mkdir(path.join(vault, folder));
  for (const [file, { content, physical }] of Object.entries(noteFixtures)) {
    await writeFile(path.join(vault, physical ?? file), content);
  }
  for (const file of [
    "Assets/Diagram.canvas", "Assets/Image.PNG", "Assets/Paper.pdf", "Assets/Readme",
    "Assets/Table.base", "Assets/record.unknown", "Assets/Deep/Voice.m4a",
    "Assets/.dotfile.png", ".dot/Hidden.pdf", ".obsidian/workspace.json",
  ]) {
    await writeFile(path.join(parity, file), "Synthetic file");
  }
  await mkdir(path.join(vault, "Policy/Excluded"), { recursive: true });
  await writeFile(path.join(vault, "Policy/Excluded/Omitted.pdf"), "Synthetic excluded file");
  await writeFile(path.join(vault, "Policy/private.log"), "Synthetic excluded log");
  // Obsidian follows a link whose target is outside the vault and lists names
  // with ":"; it skips a link into the vault. The direct reader counts the first two.
  const unsupported = path.join(vault, "Unsupported");
  await mkdir(unsupported);
  await writeFile(path.join(unsupported, "Plain.pdf"), "Synthetic file");
  if (process.platform !== "win32") {
    await writeFile(path.join(unsupported, "colon:name.pdf"), "Synthetic file");
    await symlink(path.join(scratch, "Elsewhere.md"), path.join(unsupported, "linked.md"));
  }
  const outsideDir = path.join(scratch, "OutsideDir");
  await mkdir(outsideDir);
  await writeFile(path.join(outsideDir, "Outside.png"), "Synthetic file");
  await writeFile(path.join(outsideDir, "Outside.md"), "---\nstatus: outside\n---\n");
  const dirLink = process.platform === "win32" ? "junction" : "dir";
  await symlink(outsideDir, path.join(unsupported, "LinkedDir"), dirLink);
  await symlink(parity, path.join(unsupported, "Inner"), dirLink);
  await writeFile(path.join(vault, "Space", "Normal.pdf"), "Synthetic file");
  await writeFile(path.join(vault, " Space", "Leading.pdf"), "Synthetic file");
  await mkdir(path.join(vault, "Nest", "Sub"), { recursive: true });
  await writeFile(path.join(vault, "Nest", "Sub", "File.pdf"), "Synthetic file");
  await symlink(outsideDir, path.join(vault, "Nest", "Sub", "Link"), dirLink);
  await mkdir(path.join(vault, "Budget"));
  await writeFile(path.join(vault, "Budget", "Plain.pdf"), "Synthetic file");
  await mkdir(path.join(vault, "Space", "Child"));
  await writeFile(path.join(vault, "Space", "Child", "Match.pdf"), "Synthetic file");
  // Windows drops a trailing space from a folder name.
  if (process.platform !== "win32") {
    await mkdir(path.join(vault, "Space ", "Child"), { recursive: true });
    await writeFile(path.join(vault, "Space ", "Child", "Other.pdf"), "Synthetic file");
  }
  const collision = path.join(vault, "Collision");
  await mkdir(collision);
  for (const name of ["Caf\u00e9.md", "Ordinary.md", "Team Note.md", "Team\u00a0Note.md"]) {
    await writeFile(path.join(collision, name), "Synthetic note");
  }
  // NTFS and ext4 keep both normalizations; APFS refuses the second one.
  const nfdCollision = await writeFile(path.join(collision, "Cafe\u0301.md"), "Synthetic note", { flag: "wx" })
    .then(() => true, error => {
      if (error.code === "EEXIST") return false;
      throw error;
    });
  for (const file of ["build/Out.pdf", "tmp/Scratch.md", "Screenshots 2026/Shot.png", "Plain.md", "data.db", "run.log"]) {
    await mkdir(path.dirname(path.join(vault, "Defaults", file)), { recursive: true });
    await writeFile(path.join(vault, "Defaults", file), "Synthetic file");
  }
  await mkdir(path.join(vault, "Caf\u00e9"));
  await writeFile(path.join(vault, "Caf\u00e9", "Menu.md"), "Synthetic note");
  // NTFS and ext4 keep U+1E9E and U+00DF apart; lower-cased, they are one name.
  const keepsBoth = create => create().then(() => true, error => {
    if (error.code === "EEXIST") return false;
    throw error;
  });
  await mkdir(path.join(vault, "CaseVariants", "Pair"), { recursive: true });
  await writeFile(path.join(vault, "CaseVariants", "Pair", "\u00df.md"), "Synthetic note");
  const caseFiles = await keepsBoth(() =>
    writeFile(path.join(vault, "CaseVariants", "Pair", "\u1e9e.md"), "Synthetic note", { flag: "wx" }));
  await mkdir(path.join(vault, "CaseFolders", "\u00df"), { recursive: true });
  await writeFile(path.join(vault, "CaseFolders", "\u00df", "Inside.md"), "Synthetic note");
  const caseFolders = await keepsBoth(() => mkdir(path.join(vault, "CaseFolders", "\u1e9e")));
  if (caseFolders) await writeFile(path.join(vault, "CaseFolders", "\u1e9e", "Inside.md"), "Synthetic note");
  await mkdir(path.join(vault, "Control", "Dir\u007f"), { recursive: true });
  await writeFile(path.join(vault, "Control", "Dir\u007f", "File.md"), "Synthetic note");
  await writeFile(path.join(vault, "Control", "Plain.md"), "Synthetic note");
  await writeFile(path.join(vault, "Control", "Next\u0085.md"), "Synthetic note");
  // NTFS enumerates U+0020 before U+00A0: the disk order is the reverse of Local REST's.
  await mkdir(path.join(vault, "Order"));
  await writeFile(path.join(vault, "Order", "A ‍.md"), "Synthetic note");
  await writeFile(path.join(vault, "Order", "A ‌.md"), "Synthetic note");

  // The stub supplies the Local REST 5.3.1 response shape, with cache values
  // written independently of the MCP parser and a file-derived directory inventory.
  const rest = createServer((request, response) => {
    const url = decodeURIComponent(request.url);
    if (request.method !== "GET") return response.writeHead(405).end();
    // getAbstractFileByPath is an exact lookup in Desktop's file index.
    const file = url.slice("/vault/".length);
    const note = url.startsWith("/vault/") && Object.hasOwn(noteFixtures, file) ? noteFixtures[file] : undefined;
    const payload = url === "/" ? {
      service: "Obsidian Local REST API", authenticated: true, ok: "OK",
      versions: { obsidian: "1.15.1", self: "5.3.1" }, extensions: [],
    } : Object.hasOwn(listingFixtures, url) ? { files: listingFixtures[url] }
      : note && {
        path: file, content: note.content.replace(/^\uFEFF/u, ""), frontmatter: note.frontmatter, tags: [],
      };
    response.writeHead(payload ? 200 : 404, { "Content-Type": "application/json" }).end(JSON.stringify(payload ?? {}));
  });
  await new Promise(resolve => rest.listen(0, "127.0.0.1", resolve));
  try {
    await run(false, async desktop => {
      await run(true, async direct => {
        await test("frontmatter key reads match Desktop's MCP payload from the same Markdown", async () => {
          const tool = "obsidian_get_frontmatter";
          const advertised = (await direct.listTools()).tools.find(({ name }) => name === tool);
          assert.equal(advertised?.annotations?.readOnlyHint, true, "direct mode must advertise the read-only tool");
          for (const [file, keys] of [
            ["Parity/Types.md", ["date", "timestamp", "tags", "list", "noValue", "explicitNull", "literalEmpty", "position", "constructor", "toString", "missing"]],
            ["Absent.md", ["key"]],
            ["Empty.md", ["key"]],
            ["DoubleBom.md", ["key"]],
            ["Block.md", ["key"]],
            ["NullKey.md", ["null", "3"]],
            ["Case/Status.md", ["status"]],
            ["Case/Caf\u00e9.md", ["status"]],
            ["Case/Team Note.md", ["status"]],
            ["Limit.md", ["key"]],
            ["Ordinary.md", ["key0", "key39", "tags", "aliases"]],
          ]) {
            const { frontmatter } = noteFixtures[file];
            for (const key of keys) {
              const args = { filePath: file, key };
              const expected = {
                success: true, message: `Successfully retrieved key '${key}' from frontmatter.`,
                ...(Object.hasOwn(frontmatter, key) && { value: frontmatter[key] }),
              };
              const live = await call(desktop, tool, args);
              assert.deepEqual(live, { failed: false, payload: expected }, JSON.stringify(args));
              assert.deepEqual(await call(direct, tool, args), live, JSON.stringify(args));
            }
          }
          // Desktop finds only the exact index path. The direct reader also
          // accepts another case, normalization or separator: not here.
          const withoutRequestId = ({ failed, payload: { requestId, error, ...payload } }) => ({
            failed, payload: { ...payload, error: { ...error, details: { ...error.details, requestId: undefined } } },
          });
          for (const filePath of [
            "case/status.md", "Case/STATUS.MD", "Case/Cafe\u0301.md", "Case/Team\u00a0Note.md", "Case\\Status.md",
            "Case/Missing.md",
          ]) {
            const live = await call(desktop, tool, { filePath, key: "status" });
            assert.equal(live.payload.error?.code, "NOT_FOUND", JSON.stringify(filePath));
            assert.deepEqual(withoutRequestId(await call(direct, tool, { filePath, key: "status" })),
              withoutRequestId(live), JSON.stringify(filePath));
          }
          // Both routes prepare the requested path with the same code before the
          // exact lookup: surrounding whitespace, slashes and dot segments.
          for (const filePath of [
            " Space/Status.md", "\tSpace/Status.md", "\u00a0Space/Status.md", "\ufeffSpace/Status.md", " /Space/Status.md",
            "Space/Status.md ", "Space/Status.md\t", "Space/Status.md\n", "Space/Status.md/", "/Space/Status.md",
            "./Space/Status.md", "Space/./Status.md", "Space/../Space/Status.md", "/ Space/Status.md",
            "Space//Status.md", "../Space/Status.md", " ",
          ]) {
            const args = { filePath, key: "status" };
            const live = await call(desktop, tool, args);
            const disk = await call(direct, tool, args);
            if (live.failed) {
              assert.equal(live.payload.error?.code, "NOT_FOUND", JSON.stringify(filePath));
              assert.deepEqual(withoutRequestId(disk), withoutRequestId(live), JSON.stringify(filePath));
            } else {
              assert.deepEqual(disk, live, JSON.stringify(filePath));
            }
          }
          assert.equal((await call(direct, tool, { filePath: " Space/Status.md", key: "status" })).payload.value, "normal");
          assert.equal((await call(direct, tool, { filePath: "/ Space/Status.md", key: "status" })).payload.value, "with-space");
          // An existing file that Desktop indexes through a link out of the vault is
          // refused with a reason; an absent attachment is NOT_FOUND, as in Desktop.
          for (const filePath of [
            "Unsupported/LinkedDir/Outside.md", ...(process.platform === "win32" ? [] : ["Unsupported/linked.md", "Unsupported/colon:name.pdf"]),
            "Space", "Space/Status.md/status",
          ]) {
            const refused = await call(direct, tool, { filePath, key: "status" });
            assert.equal(refused.payload.error?.details?.reasonCode, "frontmatter_requires_obsidian", filePath);
          }
          for (const filePath of [
            "Parity/Assets/Absent.pdf", "Unsupported/LinkedDir/Absent.pdf", "Unsupported/Inner/Types.md", "Nowhere/Absent.pdf",
          ]) {
            const args = { filePath, key: "status" };
            const live = await call(desktop, tool, args);
            assert.equal(live.payload.error?.code, "NOT_FOUND", filePath);
            assert.deepEqual(withoutRequestId(await call(direct, tool, args)), withoutRequestId(live), filePath);
          }
          // Desktop indexes these files too; the direct reader refuses with a reason.
          for (const filePath of ["Parity/Assets/Paper.pdf", "Parity/Assets/Table.base", "Policy/private.log"]) {
            const refused = await call(direct, tool, { filePath, key: "status" });
            assert.equal(refused.payload.error?.details?.reasonCode, "frontmatter_requires_obsidian", filePath);
          }
          const hidden = await call(direct, tool, { filePath: "Parity/.obsidian/workspace.json", key: "status" });
          assert.equal(hidden.payload.error?.code, "NOT_FOUND", "Desktop does not index dot-prefixed paths");
          const emptyKey = { filePath: "Parity/Types.md", key: "" };
          const rejectedKeys = [];
          for (const client of [desktop, direct]) {
            const rejected = await call(client, tool, emptyKey);
            assert.equal(rejected.failed, true);
            const { code, message } = rejected.payload.error;
            rejectedKeys.push({ code, message });
          }
          assert.deepEqual(rejectedKeys[0], rejectedKeys[1]);
          const invalidArgs = { filePath: "Invalid.md", key: "date" };
          assert.equal((await call(desktop, tool, invalidArgs)).payload.value, "cache-only");
          for (const filePath of ["KeepBreaks.md", "PrefixFence.md", "BareCr.md"]) {
            const live = await call(desktop, tool, { ...invalidArgs, filePath });
            assert.ok(live.payload.metadataCacheStale, filePath);
          }
          const started = performance.now();
          for (const filePath of [
            "Invalid.md", "Unclosed.md", "Tagged.md", "KeepBreaks.md", "PrefixFence.md", "BareCr.md",
            "OverLimit.md", "ManyKeys.md", "TooManyKeys.md", "TooManyEntries.md", "DeepFlow.md", "ManyAliases.md",
            "ManyComments.md",
          ]) {
            const refused = await call(direct, tool, { ...invalidArgs, filePath });
            assert.equal(refused.failed, true);
            assert.equal(refused.payload.error.code, "SERVICE_UNAVAILABLE");
            assert.equal(refused.payload.error.details.reasonCode, "frontmatter_requires_obsidian");
            assert.doesNotMatch(JSON.stringify(refused.payload), /PRIVATE_FIXTURE|cache-only/);
          }
          // 20,000 keys took 8 s to parse twice; the size check refuses before parsing.
          assert.ok(performance.now() - started < 2_000, "large frontmatter is refused before YAML parsing");
          for (const [filePath, code, reason] of [
            ["Hardlink.md", "FORBIDDEN", "headless_note_hard_link"],
            ["Large.md", "VALIDATION_ERROR", "headless_note_too_large"],
            ["Latin1.md", "VALIDATION_ERROR", "headless_note_unsupported_encoding"],
            // Desktop skips a link to an ancestor of the vault; "../" leaves the /vault/ route.
            ["Guarded/Alias/Elsewhere.md", "NOT_FOUND"],
            ["../Elsewhere.md", "NOT_FOUND"],
          ]) {
            const refused = await call(direct, tool, { ...invalidArgs, filePath });
            assert.equal(refused.failed, true, filePath);
            assert.equal(refused.payload.error.code, code, filePath);
            if (reason) assert.equal(refused.payload.error.details.reasonCode, reason, filePath);
            assert.ok(!JSON.stringify(refused.payload).includes(scratch), filePath);
          }
        });

        async function compareListing(request) {
          const live = await call(desktop, "obsidian_list_notes", request);
          assert.equal(live.failed, false, JSON.stringify(live.payload));
          const disk = await call(direct, "obsidian_list_notes", request);
          assert.equal(disk.failed, false, JSON.stringify(disk.payload));
          const { headlessRead, ...payload } = disk.payload;
          assert.equal(headlessRead.source, "filesystem-direct");
          assert.deepEqual(payload, live.payload, JSON.stringify(request));
        }
        async function refusedListing(request) {
          const disk = await call(direct, "obsidian_list_notes", request);
          assert.equal(disk.failed, true, JSON.stringify(request));
          assert.equal(disk.payload.error.code, "SERVICE_UNAVAILABLE", JSON.stringify(request));
          assert.equal(disk.payload.error.details.reasonCode, "listing_requires_obsidian", JSON.stringify(request));
          assert.ok(!JSON.stringify(disk.payload).includes(scratch), JSON.stringify(request));
        }

        await test("filesystem listing includes Local REST's attachment paths", async () => {
          await compareListing({ dirPath: "Parity/Assets", recursionDepth: 0 });
        });

        await test("filesystem listing matches Local REST's directory projection and response modes", async () => {
          for (const args of [
            { recursionDepth: 0 },
            { recursionDepth: 1, limit: 3 },
            { recursionDepth: 1, limit: 3, cursor: "3" },
            { responseMode: "tree", recursionDepth: -1 },
            { fileExtensionFilter: [".PNG", ".pdf"], recursionDepth: -1 },
            { nameRegexFilter: "Voice", recursionDepth: -1 },
          ]) {
            await compareListing({ dirPath: "Parity", ...args });
          }
          // A folder without a file is absent from Desktop's listing.
          await compareListing({ dirPath: "Parity/Empty", recursionDepth: -1 });
        });

        await test("filesystem listing serves only Desktop's canonical folder keys", async () => {
          // The canonical key, one trailing slash, and the root as "" or "/".
          for (const dirPath of ["Space", "Space/"]) await compareListing({ dirPath, recursionDepth: 0 });
          await compareListing({ dirPath: "Space", recursionDepth: 1, nameRegexFilter: "^Match", fileExtensionFilter: [".pdf"] });
          await compareListing({ dirPath: "Caf\u00e9", recursionDepth: 0 });
          // Pages follow Local REST's order when localeCompare ranks two names equal.
          for (const cursor of [undefined, "1"]) {
            await compareListing({ dirPath: "Order", recursionDepth: 0, limit: 1, ...(cursor && { cursor }) });
          }
          // The live route lists "Space" and then, from the raw request, "Space /Child".
          const raw = { dirPath: "Space ", recursionDepth: 1, nameRegexFilter: "^Match", fileExtensionFilter: [".pdf"] };
          assert.equal((await call(desktop, "obsidian_list_notes", raw)).payload.totalEntries, 0);
          await refusedListing(raw);
          // Any other spelling is refused: whitespace, slashes, dot segments,
          // another case or normalization, separators and control characters.
          for (const dirPath of [
            "Space ", " Space", "\tSpace", "\u00a0Space", "\ufeffSpace", "Space\n", "/Space", "Space//",
            "./Space", "Space/.", "Parity/../Space", "Parity/Assets/..", "../vault", "../Space",
            "Cafe\u0301", "Case\\", "Space\\Child", "Project\u202fFolder", ".hidden", "Space.", "Nowhere ",
          ]) {
            await refusedListing({ dirPath, recursionDepth: 0 });
          }
          // Local REST finds only the exact key: another case or a missing folder is not found.
          for (const dirPath of ["space", "Nowhere"]) {
            const disk = await call(direct, "obsidian_list_notes", { dirPath, recursionDepth: 0 });
            assert.equal(disk.payload.error?.code, "NOT_FOUND", dirPath);
          }
        });

        await test("filesystem listing refuses a name collision in scope", async () => {
          // Desktop lists Café.md once; the reader cannot tell which spelling it indexes.
          await refusedListing({ dirPath: "Collision", recursionDepth: 0 });
          await refusedListing({ dirPath: "Collision", recursionDepth: 0, nameRegexFilter: "^Caf" });
          await refusedListing({ dirPath: "Collision", recursionDepth: 0, nameRegexFilter: "^Ordinary" });
          assert.ok(nfdCollision || process.platform === "darwin", "only APFS refuses the NFD spelling");
        });

        await test("filesystem listing refuses case variants and control characters", async () => {
          // A pair that differs only by case, in scope or on the requested path,
          // whatever the filters: Desktop may index it differently.
          assert.ok((caseFiles && caseFolders) || process.platform === "darwin", "only APFS folds U+1E9E and U+00DF");
          if (caseFiles) {
            for (const request of [
              { dirPath: "CaseVariants/Pair", recursionDepth: 0 },
              { dirPath: "CaseVariants/Pair", recursionDepth: 0, nameRegexFilter: "^Absent", fileExtensionFilter: [".pdf"] },
              { dirPath: "CaseVariants", recursionDepth: 1 },
            ]) await refusedListing(request);
          }
          if (caseFolders) {
            for (const dirPath of ["CaseFolders/ß", "CaseFolders/ẞ"]) {
              await refusedListing({ dirPath, recursionDepth: 0 });
            }
          }
          // Every control character, U+007F and U+0080 to U+009F included.
          await refusedListing({ dirPath: "Control", recursionDepth: 1 });
          await refusedListing({ dirPath: "Control", recursionDepth: 0, nameRegexFilter: "^Plain" });
        });

        await test("filesystem listing lists the built-in MCP exclusions as Local REST does", async () => {
          for (const recursionDepth of [0, -1]) await compareListing({ dirPath: "Defaults", recursionDepth });
          await compareListing({ dirPath: "Defaults/build", recursionDepth: 0 });
          await compareListing({ dirPath: "Defaults", recursionDepth: -1, fileExtensionFilter: [".log", ".db"] });
          // OBSIDIAN_VAULT_EXCLUDE_PATTERNS can express a privacy expectation: refused.
          await refusedListing({ dirPath: "Policy/Excluded", recursionDepth: 0 });
        });

        await test("filesystem listing refuses a scope it cannot show as Desktop does", async () => {
          // Local REST lists the user's exclusions; the direct reader refuses instead of omitting them.
          const policy = { dirPath: "Policy", recursionDepth: -1 };
          assert.equal((await call(desktop, "obsidian_list_notes", policy)).payload.totalEntries, 3);
          await refusedListing(policy);
          // Links, junctions and names Desktop accepts but the reader refuses, with or without filters.
          for (const filter of [{}, { nameRegexFilter: "^Plain" }, { nameRegexFilter: "^Outside" }, { fileExtensionFilter: [".md"] }]) {
            for (const recursionDepth of [0, -1]) {
              await refusedListing({ dirPath: "Unsupported", recursionDepth, ...filter });
            }
          }
          // A link anywhere within the requested depth refuses the listing; below it, Desktop
          // lists the folder for its own file and the link changes nothing.
          await refusedListing({ dirPath: "Nest", recursionDepth: -1 });
          await refusedListing({ dirPath: "Nest", recursionDepth: 1, nameRegexFilter: "^File" });
          await compareListing({ dirPath: "Nest", recursionDepth: 0 });
          // A folder whose only entries the reader cannot show: Desktop's answer is unknown.
          await refusedListing({ dirPath: "/", recursionDepth: 0 });
        });

        await test("filesystem listing bounds the folder probe of a request", async () => {
          // Every empty folder below the requested depth is read to learn that Desktop
          // does not list it, each from the vault root: past the budget, refused.
          const wide = path.join(vault, "Budget", "Wide");
          const folders = Math.ceil(Math.sqrt(DIRECT_LISTING_PROBE_BUDGET)) + 1;
          for (let index = 0; index < 8; index++) await mkdir(path.join(wide, "d" + index), { recursive: true });
          await compareListing({ dirPath: "Budget", recursionDepth: 0 });
          for (let index = 8; index < folders; index++) await mkdir(path.join(wide, "d" + index));
          const started = performance.now();
          await refusedListing({ dirPath: "Budget", recursionDepth: 0 });
          assert.ok(performance.now() - started < 5_000, "the probe stops at the budget");
          // Within the requested depth, the folders are listed, not probed: no budget applies.
          await compareListing({ dirPath: "Budget", recursionDepth: -1 });
          await rm(wide, { recursive: true });
        });
      });
    }, "live", false, rest.address().port);
  } finally {
    rest.closeAllConnections();
    await new Promise(resolve => rest.close(resolve));
  }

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
