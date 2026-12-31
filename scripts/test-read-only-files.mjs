import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// OBSIDIAN_READ_ONLY_FILES: file names the vault owner protects, on synthetic vaults only.
//   node scripts/test-read-only-files.mjs [--only=direct,plans,apply]
// The real server runs over MCP stdio. Every write without Obsidian is asked for on a protected name, at the plan (or the
// dry run) and at the application: each one is refused with the same reason and the vault keeps every byte.
const only = process.argv.find(value => value.startsWith("--only="))?.slice("--only=".length).split(",");
const scratch = await realpath(await mkdtemp(path.join(process.env.OPTIMIKE_TEST_SCRATCH ?? os.tmpdir(), "read-only-files-")));
const lockRoot = path.join(scratch, "lock-root");
Object.assign(process.env, { LOCALAPPDATA: path.join(scratch, "state"), XDG_STATE_HOME: path.join(scratch, "state"),
  OPTIMIKE_TEST_HEADLESS_LOCK_ROOT: lockRoot, NODE_ENV: "test" });
const { Client } = await import("@modelcontextprotocol/client");
const { StdioClientTransport } = await import("@modelcontextprotocol/client/stdio");
const { syncVaultBinding } = await import("../dist/services/syncVaultBinding.js");
const { vaultIdentity } = await import("../dist/services/operations/filesystemVaultIdentity.js");

const entry = fileURLToPath(new URL("../dist/index.js", import.meta.url));
// One root per case: a vault made again at the same place is another vault for the server's private state.
let root = scratch, vault = "";
const REFUSAL = "read_only_file";
// The name with an accent is configured composed; the vault is asked for its other forms.
const PROTECTED = "CLAUDE.md, _INSTRUCTIONS.md, R\u00e8gles.md";
const sha1 = text => createHash("sha1").update(text).digest("hex"), sha256 = text => createHash("sha256").update(text).digest("hex");
const rule = "---\nlabel: old\ntags: [regle]\n---\n\nTarget line.\n";
const FILES = { "AGENTS.md": rule, "Allowed/AGENTS.md": rule, "Allowed/CLAUDE.md": rule, "Allowed/_INSTRUCTIONS.md": rule,
  "Allowed/R\u00e8gles.md": rule, "Allowed/Visible.md": rule.replace("regle", "autre"), "Allowed/Rows.base": "views:\n  - type: table\n    name: All\n" };
const outcomes = [];
let sequence = 0;

const settings = () => ({
  OBSIDIAN_RUNTIME_MODE: "headless-filesystem", OBSIDIAN_VAULT: vault, OBSIDIAN_API_KEY: "", OBSIDIAN_BASE_URL: "http://127.0.0.1:9",
  OBSIDIAN_ENABLE_CACHE: "true", OBSIDIAN_CACHE_SOURCE: "filesystem", OBSIDIAN_SHARED_CACHE_DB_PATH: path.join(root, "cache.sqlite"),
  MCP_WRITE_MODE: "full", MCP_VAULT_INSTRUCTIONS: "off", MCP_TOOL_PROFILE: "full", MCP_TRANSPORT_TYPE: "stdio", MCP_LOG_LEVEL: "error",
  SEMANTIC_SEARCH_PREWARM: "false", OPTIMIKE_VAULT_TIMEZONE: "UTC", TZ: "UTC", TMP: scratch, TEMP: scratch, TMPDIR: scratch,
  LOCALAPPDATA: path.join(root, "state"), XDG_STATE_HOME: path.join(root, "state"),
});
const governed = families => ({ MCP_WRITE_MODE: "guarded", OBSIDIAN_ENABLE_CACHE: "false",
  OBSIDIAN_SYNC_HEARTBEAT_FILE: path.join(root, "receipt.json"), OBSIDIAN_SYNC_WRITE_MAX_AGE_SECONDS: "180",
  OBSIDIAN_HEADLESS_MARKDOWN_PLAN_FAMILIES: "note-replace,text-patch,frontmatter-patch,note-create",
  OBSIDIAN_HEADLESS_MARKDOWN_PLAN_ALLOWED_PATHS: "Allowed", OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES: "Allowed",
  OBSIDIAN_HEADLESS_MARKDOWN_APPLY_FAMILIES: families, OBSIDIAN_HEADLESS_CREATE_PROTECTION: "unprotected-lab",
  OBSIDIAN_HEADLESS_CREATE_STAGING_DIRECTORY: path.join(root, "staging"), OBSIDIAN_HEADLESS_CREATE_SAVE_JOURNAL_DIR: path.join(root, "journal") });

async function using(overrides, run) {
  const client = new Client({ name: "synthetic-read-only-files", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [entry], cwd: scratch, env: { ...process.env, ...settings(), ...overrides } }));
  try { return await run(client); } finally { await client.close().catch(() => {}); }
}
async function call(client, name, args) {
  let text;
  try { text = (await client.callTool({ name, arguments: args })).content?.[0]?.text ?? ""; } catch (error) { text = String(error?.message ?? error); }
  try { return JSON.parse(text); } catch { return { text }; }
}
const reasonOf = body => body?.refusal?.reasonCode ?? body?.error?.details?.reasonCode;

async function resetVault() {
  await rm(vault, { recursive: true, force: true, maxRetries: 3 });
  for (const directory of ["staging", "journal"]) await mkdir(path.join(root, directory), { recursive: true });
  await mkdir(path.join(vault, "Allowed"), { recursive: true });
  await mkdir(path.join(vault, ".obsidian/plugins/frontmatter-date-manager"), { recursive: true });
  await writeFile(path.join(vault, ".obsidian/community-plugins.json"), '["frontmatter-date-manager"]');
  await writeFile(path.join(vault, ".obsidian/plugins/frontmatter-date-manager/data.json"), JSON.stringify({ enableAutoUpdate: true,
    enableCreateTime: true, headerCreated: "created_at", headerUpdated: "updated_at", dateFormat: "yyyy-MM-dd'T'HH:mm:ss", filterRules: "", hashTrackingMode: "both" }));
  await writeFile(path.join(vault, ".optimike-headless-test-vault"), vaultIdentity(vault) + "\n");
  for (const [name, content] of Object.entries(FILES)) await writeFile(path.join(vault, name), content);
  const now = Date.now(), iso = epoch => new Date(epoch).toISOString();
  await writeFile(path.join(root, "receipt.json"), JSON.stringify({ version: 3, vaultBinding: await syncVaultBinding(vault), clientBinding: "a".repeat(64),
    heartbeatAt: iso(now - 1_000), state: "ok", lastSuccessfulPull: { startedAt: iso(now - 3_000), completedAt: iso(now - 2_000) } }));
}
/** Every visible file of the vault with its exact text. */
async function content() {
  const names = (await readdir(vault, { recursive: true, withFileTypes: true })).filter(item => item.isFile())
    .map(item => path.relative(vault, path.join(item.parentPath, item.name)).replaceAll("\\", "/")).filter(name => !name.startsWith("."));
  return Object.fromEntries(await Promise.all(names.sort().map(async name => [name, await readFile(path.join(vault, name), "utf8")])));
}
async function check(id, name, run) {
  if (only && !only.includes(id)) return;
  root = path.join(scratch, id);
  vault = path.join(root, "vault");
  try { await resetVault(); await run(); outcomes.push(true); console.log(`PASS ${id}: ${name}`); }
  catch (error) { outcomes.push(false); process.exitCode = 1; console.log(`FAIL ${id}: ${name}\n${error.stack ?? error}`); }
}
function shortName(directory, name) {
  if (process.platform !== "win32") return undefined;
  try {
    const listing = execFileSync("cmd.exe", ["/c", "dir", "/x", directory], { encoding: "utf8" });
    return listing.split(/\r?\n/u).find(line => line.endsWith(" " + name))?.match(/\s(\S*~\d\S*)\s/u)?.[1];
  } catch { return undefined; }
}

/** Every direct write tool, on one protected name. A batch answers per item, the others for the whole call. */
const directWrites = (file, text) => {
  const expectedHash = sha1(text), aside = () => `Allowed/Moved-${++sequence}.md`;
  const visible = { sourcePath: "Allowed/Visible.md", expectedHash: sha1(FILES["Allowed/Visible.md"]) };
  // An absent folder: the write would make the file, not find it.
  const elsewhere = "Allowed/Sub/" + path.posix.basename(file);
  return [
    ["obsidian_update_note", { targetType: "filePath", targetIdentifier: file, modificationType: "wholeFile", wholeFileMode: "append", content: "added" }],
    ["obsidian_update_note", { targetType: "filePath", targetIdentifier: elsewhere, modificationType: "wholeFile", wholeFileMode: "append", content: "created" }],
    ["obsidian_search_replace", { targetType: "filePath", targetIdentifier: file, replacements: [{ search: "Target", replace: "Changed" }] }],
    ["obsidian_manage_frontmatter", { filePath: file, operation: "set", key: "label", value: "changed" }],
    ["obsidian_manage_tags", { filePath: file, operation: "add", tags: ["added"], expectedHash }],
    ["obsidian_delete_note", { filePath: file, expectedHash }],
    ["bases_upsert_rows", { base_id: "Allowed/Rows.base", operations: [{ file, set: { label: "changed" }, expectedHash }] }],
    ...[true, false].flatMap(dryRun => [
      ["obsidian_move_note", { sourcePath: file, targetPath: aside(), expectedHash, dryRun }],
      ["obsidian_move_note", { ...visible, targetPath: elsewhere, dryRun }],
      ["obsidian_batch_frontmatter", { operations: [{ filePath: file, set: { label: "changed" }, expectedHash }], dryRun }],
      ["obsidian_admin_filesystem", { operation: "batch_move", items: [{ sourcePath: file, targetPath: aside(), expectedHash }], dryRun }],
      ["obsidian_admin_filesystem", { operation: "batch_move", items: [{ ...visible, targetPath: elsewhere }], dryRun }],
      ["obsidian_admin_filesystem", { operation: "archive", archiveDir: "Archive", items: [{ sourcePath: file, expectedHash }], dryRun }],
      ["obsidian_admin_filesystem", { operation: "batch_delete", items: [{ sourcePath: file, expectedHash }], dryRun }],
    ]),
  ];
};
const patchOf = { operations: [{ op: "replace_literal", search: "Target line.", replacement: "Changed line." }] };
const keyOf = [{ op: "set", key: "label", value: "changed" }];
/** Every governed change of an existing note, and a creation. */
const PLANS = {
  "note-replace": { tool: "obsidian_note_replace", input: text => ({ nextContent: text.replace("Target", "Changed"), expectedBeforeSha256: sha256(text) }) },
  "text-patch": { tool: "obsidian_text_patch", input: () => patchOf },
  composed: { tool: "obsidian_text_patch", input: () => ({ ...patchOf, frontmatterOperations: keyOf }) },
  "frontmatter-patch": { tool: "obsidian_frontmatter_patch", input: () => ({ operations: keyOf }) },
  "note-create": { tool: "obsidian_note_create", input: () => ({ content: "New rules.\n" }) },
};

try {
  await check("direct", "every direct tool refuses a protected name, dry run included, in any case or Unicode form; reads stay open", async () => {
    // A link and a Windows short name reach the same file under another name.
    const aliases = [];
    if (await symlink(path.join(vault, "Allowed", "CLAUDE.md"), path.join(vault, "Allowed", "Alias.md")).then(() => true, () => false)) aliases.push("Allowed/Alias.md");
    else console.log("SKIPPED link alias: this account cannot create a file link");
    const short = shortName(path.join(vault, "Allowed"), "_INSTRUCTIONS.md");
    if (short) aliases.push("Allowed/" + short); else console.log("SKIPPED short name alias: none on this volume");
    let before = await content();
    await using({ OBSIDIAN_READ_ONLY_FILES: PROTECTED }, async client => {
      const missed = [];
      const attempt = async (name, args) => {
        const answer = await call(client, name, args);
        if (!JSON.stringify(answer).includes(REFUSAL)) missed.push(`${name} ${JSON.stringify(args)}: ${JSON.stringify(answer).slice(0, 300)}`);
        if (JSON.stringify(await content()) !== JSON.stringify(before)) { missed.push("CHANGED THE VAULT " + name + " " + JSON.stringify(args)); await resetVault(); }
      };
      for (const file of ["AGENTS.md", "Allowed/CLAUDE.md"]) for (const [name, args] of directWrites(file, rule)) await attempt(name, args);
      // Other spellings, each created or changed by the simplest tool.
      for (const file of ["Allowed/claude.MD", "New/Agents.md", "New/Re\u0300gles.md", "New/R\u00c8GLES.MD", "New/_instructions.md", "New/AGENTS\u200b.md", ...aliases]) {
        await attempt("obsidian_update_note", { targetType: "filePath", targetIdentifier: file, modificationType: "wholeFile", wholeFileMode: "append", content: "added" });
      }
      // A vault-wide tag rename that reaches a protected note stops before it changes any other.
      await writeFile(path.join(vault, "Allowed/Before.md"), rule);
      before = await content();
      await call(client, "obsidian_runtime_maintenance", { action: "refresh_vault_cache" });
      for (const dryRun of [true, false]) await attempt("obsidian_manage_tags", { operation: "rename", fromTag: "regle", toTag: "autre", dryRun });
      assert.deepEqual(missed, []);

      const refused = await call(client, "obsidian_delete_note", { filePath: "AGENTS.md", expectedHash: sha1(rule) });
      assert.match(JSON.stringify(refused), /vault owner protected this file.*Do not retry/u);
      assert.match(JSON.stringify(await call(client, "obsidian_read_note", { filePath: "Allowed/AGENTS.md" })), /Target line\./u, "reading stays allowed");
      const status = await call(client, "obsidian_runtime_status", {});
      assert.deepEqual(status.readOnlyFiles, { active: true, names: ["CLAUDE.md", "_INSTRUCTIONS.md", "R\u00e8gles.md", "AGENTS.md"] },
        "the names already treated as rules (MCP_VAULT_INSTRUCTIONS_FILES) are protected with the listed ones");
      // Information only, from the file list the server already holds: a name can be protected before its file exists.
      await rm(path.join(vault, "Allowed/CLAUDE.md"));
      await call(client, "obsidian_runtime_maintenance", { action: "refresh_vault_cache" });
      const missing = (await call(client, "obsidian_runtime_status", {})).readOnlyFiles;
      assert.deepEqual([missing.active, missing.names.length, missing.namesWithoutFile], [true, 4, ["CLAUDE.md"]], JSON.stringify(missing));
      const visible = await call(client, "obsidian_update_note", { targetType: "filePath", targetIdentifier: "Allowed/My AGENTS.md", modificationType: "wholeFile", wholeFileMode: "append", content: "ok" });
      assert.equal(visible.error, undefined, "a name that only contains a protected one is an ordinary note: " + JSON.stringify(visible));
      assert.equal(await readFile(path.join(vault, "Allowed/My AGENTS.md"), "utf8"), "ok");
    });
  });

  await check("plans", "every governed plan of a protected name is refused and seals nothing", async () => {
    const before = await content();
    await using({ ...governed(""), OBSIDIAN_READ_ONLY_FILES: PROTECTED }, async client => {
      for (const [family, { tool, input }] of Object.entries(PLANS)) {
        const files = family === "note-create" ? ["Allowed/Sub/AGENTS.md", "Allowed/claude.MD", "Allowed/Re\u0300gles.md"] : ["Allowed/AGENTS.md", "Allowed/CLAUDE.md", "Allowed/claude.md", "Allowed/R\u00e8gles.md"];
        for (const file of files) {
          const refused = await call(client, tool + "_plan", { path: file, idempotencyKey: `plan-${++sequence}`, ...input(rule) });
          assert.deepEqual([reasonOf(refused), refused.planRef, refused.error?.details?.mutationMayHaveApplied], [REFUSAL, undefined, false], `${family} ${file} ${JSON.stringify(refused)}`);
          assert.match(refused.error.message, /vault owner protected this file.*Do not retry/u);
        }
      }
      const ordinary = await call(client, "obsidian_text_patch_plan", { path: "Allowed/Visible.md", idempotencyKey: `plan-${++sequence}`, ...patchOf });
      assert.equal(ordinary.phase, "planned", JSON.stringify(ordinary));
      assert.deepEqual((await call(client, "obsidian_runtime_status", {})).readOnlyFiles, { active: true, names: ["CLAUDE.md", "_INSTRUCTIONS.md", "R\u00e8gles.md", "AGENTS.md"] },
        "without a file list, the status says nothing of the names' files");
    });
    assert.deepEqual(await content(), before);
  });

  await check("apply", "a plan sealed before the protection says that it cannot be applied after it, and its apply is refused without effect", async () => {
    await rm(path.join(vault, "Allowed/_INSTRUCTIONS.md"));
    const before = await content(), published = governed("note-replace,text-patch,frontmatter-patch,note-create"), sealed = {};
    await using(published, async client => {
      for (const [family, { tool, input }] of Object.entries(PLANS)) {
        const file = family === "note-create" ? "Allowed/_Instructions.md" : "Allowed/AGENTS.md";
        const plan = await call(client, tool + "_plan", { path: file, idempotencyKey: "apply-" + family, ...input(rule) });
        assert.deepEqual([plan.phase, plan.applyAllowed], ["planned", true], family + " " + JSON.stringify(plan));
        sealed[family] = plan.planRef;
      }
    });
    await using({ ...published, OBSIDIAN_READ_ONLY_FILES: PROTECTED }, async client => {
      for (const [family, { tool }] of Object.entries(PLANS)) {
        const planRef = sealed[family], status = await call(client, tool + "_status", { planRef });
        assert.deepEqual([status.phase, status.applyAllowed, reasonOf(status), status.refusal?.retryable], ["planned", false, REFUSAL, false], family + " " + JSON.stringify(status));
        for (const role of ["apply", "apply", "status"]) {
          const refused = await call(client, `${tool}_${role}`, { planRef, ...(role === "apply" ? { idempotencyKey: "apply-" + family } : {}) });
          assert.deepEqual([refused.outcome, reasonOf(refused), refused.refusal?.mutationMayHaveApplied, refused.applyAllowed],
            ["rejected", REFUSAL, false, false], `${family} ${role} ${JSON.stringify(refused)}`);
          assert.match(refused.refusal.message, /vault owner protected this file/u);
        }
      }
    });
    assert.deepEqual(await content(), before);
  });

  await check("dates", "a direct tool that changes one property or tag keeps every date of the note as it is written", async () => {
    const dates = "created_at: 2024-01-05T10:00:00\nupdated_at: 2024-02-05T10:00\nday: 2024-03-01\nspaced: 2024-03-01 09:05:00 +02:00\nquoted: '2024-04-01'\ndata: !<tag:yaml.org,2002:binary> aGk=\n", dated = `---\n${dates}tags:\n  - a\n---\nBody.\n`;
    const file = "Allowed/Dated.md", set = { label: "x" };
    await using({}, async client => {
      for (const [name, args] of [["obsidian_manage_frontmatter", { filePath: file, operation: "set", key: "label", value: "x" }],
        ["obsidian_manage_tags", { filePath: file, operation: "add", tags: ["b"] }],
        ["obsidian_batch_frontmatter", { operations: [{ filePath: file, set }], dryRun: false }],
        ["bases_upsert_rows", { base_id: "Allowed/Rows.base", operations: [{ file, set }] }]]) {
        await writeFile(path.join(vault, file), dated);
        await call(client, name, args);
        const written = await readFile(path.join(vault, file), "utf8");
        assert.notEqual(written, dated, name);
        for (const line of dates.trimEnd().split("\n").filter(line => !line.startsWith("data:"))) assert.ok(written.includes(line + "\n"), `${name} ${line}: ${written}`);
        assert.match(written, /^data: .*aGk=/mu, name);
      }
    });
  });

  await check("unset", "without the setting, or with an empty one, nothing changes: the rules files are ordinary notes", async () => {
    for (const [index, setting] of [{}, { OBSIDIAN_READ_ONLY_FILES: " " }].entries()) await using(setting, async client => {
      await call(client, "obsidian_update_note", { targetType: "filePath", targetIdentifier: "AGENTS.md", modificationType: "wholeFile", wholeFileMode: "append", content: "added" });
      assert.equal(await readFile(path.join(vault, "AGENTS.md"), "utf8"), rule + "added".repeat(index + 1));
      assert.equal((await call(client, "obsidian_runtime_status", {})).readOnlyFiles, undefined);
    });
  });

  await check("invalid", "a value the server cannot read stops it at startup, without repeating the value", async () => {
    for (const value of [",", "Rules/AGENTS.md", "AGENTS.md, ${RULES}", "AGENTS.md; CLAUDE.md", "AGENTS.md CLAUDE.md"]) {
      const probe = spawnSync(process.execPath, [entry], { cwd: scratch, input: "", encoding: "utf8", timeout: 60_000, env: { ...process.env, ...settings(), OBSIDIAN_READ_ONLY_FILES: value } });
      assert.notEqual(probe.status, 0, value);
      assert.match(probe.stdout + probe.stderr, /read_only_files_invalid: /u, value);
      if (value.length > 1) assert.ok(!(probe.stdout + probe.stderr).includes(value), "the value is not repeated: " + value);
    }
  });

  await check("open", "with Obsidian open the setting is not applied, and the startup and the status say so", async () => {
    /** What the server writes on stderr until it answers its client. */
    const started = async overrides => {
      const transport = new StdioClientTransport({ command: process.execPath, args: [entry], cwd: scratch, stderr: "pipe",
        env: { ...process.env, ...settings(), OBSIDIAN_READ_ONLY_FILES: PROTECTED, ...overrides } });
      let written = "";
      transport.stderr.on("data", chunk => { written += chunk; });
      const client = new Client({ name: "synthetic-read-only-files", version: "1" });
      try { await client.connect(transport); return written; } finally { await client.close().catch(() => {}); }
    };
    const open = { OBSIDIAN_RUNTIME_MODE: "hybrid", OBSIDIAN_API_KEY: "synthetic", OBSIDIAN_STARTUP_BLOCKING: "false" };
    assert.match(await started(open), /^read_only_files_not_applied: /mu);
    assert.doesNotMatch(await started({}), /read_only_files_not_applied/u, "nothing to say when the protection is active");
    assert.doesNotMatch(await started({ ...open, OBSIDIAN_READ_ONLY_FILES: "" }), /read_only_files_not_applied/u, "nor without the setting");
    Object.assign(process.env, settings(), { OBSIDIAN_READ_ONLY_FILES: PROTECTED });
    const { config } = await import("../dist/config/index.js");
    const { readOnlyFilesStatus } = await import("../dist/services/readOnlyFiles.js");
    assert.equal(readOnlyFilesStatus().active, true);
    for (const mode of ["live", "hybrid"]) {
      config.obsidianRuntimeMode = mode;
      assert.equal(readOnlyFilesStatus().active, false, mode);
      assert.match(readOnlyFilesStatus().note, /protects no file/u);
    }
  });
} finally { await rm(scratch, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); }

const failed = outcomes.filter(ok => !ok).length;
console.log(`read-only files: ${outcomes.length - failed} passed, ${failed} failed`);
if (!outcomes.length) { console.log("FAIL no case selected"); process.exitCode = 1; }
