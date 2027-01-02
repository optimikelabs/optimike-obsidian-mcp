import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Targeted changes of an existing note without Obsidian (text-patch, frontmatter-patch), on synthetic vaults only.
//   node scripts/test-headless-targeted-patch-publication.mjs [--only=P1,P5-text]
// The real server runs over MCP stdio with its real write worker and the real save journal. A patch is published by the
// path of a complete replacement (scripts/test-headless-note-replace-publication.mjs covers that path in depth): this
// suite proves that each patch shape goes through it, and that nothing but the lines it names changes. The expected bytes
// are always built here, never read from the server. Linux only for the publication (renameat2): elsewhere those cases
// are reported SKIPPED, never passed.
const only = process.argv.find(value => value.startsWith("--only="))?.slice("--only=".length).split(",");
const linux = process.platform === "linux";
const scratch = await realpath(await mkdtemp(path.join(process.env.OPTIMIKE_TEST_SCRATCH ?? os.tmpdir(), "targeted-patch-")));
const state = path.join(scratch, "state"), lockRoot = path.join(scratch, "lock-root");
Object.assign(process.env, { LOCALAPPDATA: state, XDG_STATE_HOME: state, OPTIMIKE_TEST_HEADLESS_LOCK_ROOT: lockRoot, NODE_ENV: "test" });
const { Client } = await import("@modelcontextprotocol/client");
const { StdioClientTransport } = await import("@modelcontextprotocol/client/stdio");
const { syncVaultBinding } = await import("../dist/services/syncVaultBinding.js");
const { vaultIdentity } = await import("../dist/services/operations/filesystemVaultIdentity.js");

const repository = fileURLToPath(new URL("..", import.meta.url));
const entry = path.join(repository, "dist", "index.js");
const plugin = path.join(repository, "plugins", "optimike-save-journal");
const localRequire = createRequire(import.meta.url);
const { openJournal } = localRequire(path.join(plugin, "store.cjs"));
const { openReader } = localRequire(path.join(plugin, "reader.cjs"));
const vault = path.join(scratch, "vault"), receipt = path.join(scratch, "receipt.json");
const faults = path.join(scratch, "faults"), exchanges = path.join(scratch, "exchanges.log");
const marker = path.join(vault, ".optimike-headless-test-vault");
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const outcomes = [];
let sequence = 0;

const PATCHES = "text-patch,frontmatter-patch";
const env = (root, families) => ({
  OBSIDIAN_RUNTIME_MODE: "headless-filesystem", OBSIDIAN_VAULT: vault, OBSIDIAN_ENABLE_CACHE: "false", OBSIDIAN_API_KEY: "",
  OBSIDIAN_BASE_URL: "http://127.0.0.1:9", OBSIDIAN_SYNC_HEARTBEAT_FILE: receipt, OBSIDIAN_SYNC_WRITE_MAX_AGE_SECONDS: "180",
  OBSIDIAN_HEADLESS_MARKDOWN_PLAN_FAMILIES: "note-replace," + PATCHES, OBSIDIAN_HEADLESS_MARKDOWN_PLAN_ALLOWED_PATHS: "Allowed,Dated,PlanOnly",
  OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES: "Allowed,Dated", OBSIDIAN_HEADLESS_MARKDOWN_APPLY_FAMILIES: families,
  OBSIDIAN_HEADLESS_CREATE_SAVE_JOURNAL_DIR: root, MCP_PROTECTED_FRONTMATTER_KEYS: "owner",
  OPTIMIKE_VAULT_TIMEZONE: "UTC", TZ: "UTC", NODE_ENV: "test", MCP_WRITE_MODE: "guarded", MCP_VAULT_INSTRUCTIONS: "off",
  MCP_TOOL_PROFILE: "full", MCP_TRANSPORT_TYPE: "stdio", MCP_LOG_LEVEL: "error", SEMANTIC_SEARCH_PREWARM: "false",
  // One private state per save journal: a case that fails with a publication left pending does not reach the next ones.
  LOCALAPPDATA: root + "-state", XDG_STATE_HOME: root + "-state", OPTIMIKE_TEST_HEADLESS_LOCK_ROOT: lockRoot, TMP: scratch, TEMP: scratch, TMPDIR: scratch,
  OPTIMIKE_TEST_HEADLESS_EXCHANGE_LOG: exchanges, OPTIMIKE_TEST_HEADLESS_FAULT_DIR: faults,
});
const variables = (root, families, overrides) => Object.fromEntries(Object.entries({ ...process.env, ...env(root, families), ...overrides })
  .filter(([, value]) => value !== undefined));

async function server(root, { families = PATCHES, onElicit, ...overrides } = {}) {
  const transport = new StdioClientTransport({ command: process.execPath, args: [entry], cwd: scratch,
    env: variables(root, families, overrides), stderr: "pipe" });
  transport.stderr?.resume();
  const client = new Client({ name: "synthetic-targeted-patch", version: "1" }, onElicit ? { capabilities: { elicitation: { form: {} } } } : {});
  if (onElicit) client.setRequestHandler("elicitation/create", onElicit);
  await client.connect(transport);
  return { client, close: () => client.close().catch(() => {}) };
}
async function using(root, options, run) {
  const instance = await server(root, options);
  try { return await run(instance); } finally { await instance.close(); }
}
async function call(instance, name, args) {
  const result = await instance.client.callTool({ name, arguments: args });
  const text = result.content?.[0]?.text ?? "";
  try { return JSON.parse(text); } catch { return { text, isError: result.isError }; }
}
const toolNames = async instance => new Set((await instance.client.listTools()).tools.map(tool => tool.name));
const reasonOf = body => body?.refusal?.reasonCode ?? body?.error?.details?.reasonCode;
const operationId = planned => planned.planRef.split(":").at(-1);

/** The three shapes of a targeted change of the same note. `edit` is this test's own rendering of the expected bytes. */
const once = (text, from, to) => { assert.equal(text.split(from).length, 2, "one place to change: " + from); return text.replace(from, () => to); };
const bodyOperation = { op: "replace_literal", search: "Target line.", replacement: "Changed line, été." };
const keyOperation = { op: "set", key: "label", value: "changed" };
const editBody = text => once(text, "Target line.", "Changed line, été.");
const editKey = text => once(text, "label: old", 'label: "changed"');
const SHAPES = {
  text: { tool: "obsidian_text_patch", input: { operations: [bodyOperation] }, edit: editBody },
  frontmatter: { tool: "obsidian_frontmatter_patch", input: { operations: [keyOperation] }, edit: editKey },
  composed: { tool: "obsidian_text_patch", input: { operations: [bodyOperation], frontmatterOperations: [keyOperation] }, edit: text => editKey(editBody(text)) },
};
const noteOf = (label, extra = "") => `---\nlabel: old\nkept: "${label}"\n---\n\nTarget line.\nOther line.\n${extra}`;

async function freshReceipt(overrides = {}) {
  const now = Date.now(), iso = epoch => new Date(epoch).toISOString();
  await writeFile(receipt, JSON.stringify({ version: 3, vaultBinding: await syncVaultBinding(vault), clientBinding: "a".repeat(64),
    heartbeatAt: iso(now - 1_000), state: "ok", lastSuccessfulPull: { startedAt: iso(now - 3_000), completedAt: iso(now - 2_000) }, ...overrides }));
}
const note = relative => readFile(path.join(vault, relative));
/** Byte equality, one character per byte so that a failure stays readable. */
const sameBytes = (actual, expected, label) => assert.equal(actual?.toString("latin1"), Buffer.from(expected).toString("latin1"), label);
const exchangesAt = relative => (existsSync(exchanges) ? readFileSync(exchanges, "utf8").split("\n") : [])
  .filter(line => line === path.join(vault, relative)).length;
const newRoot = async name => { const root = path.join(scratch, "journal-" + name);
  for (const directory of [root, root + "-state"]) await mkdir(directory, { recursive: true });
  return root; };

/** The server's clock, moved by the test (scripts/headless-test-clock.mjs) and never waited. */
function controlledClock(name) {
  const control = path.join(scratch, name + "-clock.json");
  return { set: offset => writeFile(control, JSON.stringify({ offset })),
    env: { OPTIMIKE_TEST_CLOCK_CONTROL: control, NODE_OPTIONS: "--import=" + new URL("./headless-test-clock.mjs", import.meta.url).href } };
}

async function planned(instance, shape, relative, before) {
  await writeFile(path.join(vault, relative), before);
  await freshReceipt();
  const id = `patch-${process.pid}-${++sequence}`;
  const p = await call(instance, SHAPES[shape].tool + "_plan", { path: relative, idempotencyKey: id, ...SHAPES[shape].input });
  assert.ok(p.planRef, JSON.stringify(p));
  sameBytes(await note(relative), before, "a plan writes nothing");
  return { p, id, act: (role, target = instance) => call(target, `${SHAPES[shape].tool}_${role}`,
    { planRef: p.planRef, ...(role === "status" ? {} : { idempotencyKey: id }) }) };
}

/** Rewrite a sealed plan as another version of the server left it. */
async function rewritePlan(root, id, change) {
  const { DatabaseSync } = await import("node:sqlite");
  const file = (await readdir(root + "-state", { recursive: true })).find(name => name.endsWith(".markdown-plans"));
  const db = new DatabaseSync(path.join(root + "-state", file));
  try {
    const row = db.prepare("SELECT payload_json FROM obsidian_note_replace_plans WHERE operation_id = ?").get(id);
    db.prepare("UPDATE obsidian_note_replace_plans SET payload_json = ? WHERE operation_id = ?").run(JSON.stringify(change(JSON.parse(row.payload_json))), id);
  } finally { db.close(); }
}

/** What the save journal keeps: the plan's state, and whether it gives back these exact bytes. */
function kept(root, planId, ...versions) {
  const journal = openJournal({ root, vault, syncRoots: [] });
  const reader = openReader(journal.directory);
  try {
    for (const bytes of versions) sameBytes(reader.restore(sha(bytes)), bytes, "the save journal restores the version");
    return journal.preparedStatus(planId);
  } finally { reader.close(); journal.close(); }
}

async function check(name, run, needsLinux = true) {
  const id = name.split(" ")[0];
  if (only && !only.includes(id)) return;
  if (needsLinux && !linux) { outcomes.push({ skipped: true, ok: true }); console.log("SKIPPED " + name); return; }
  try { await run(id); outcomes.push({ ok: true }); console.log("PASS " + name); }
  catch (error) { outcomes.push({ ok: false }); process.exitCode = 1; console.log("FAIL " + name + "\n" + (error.stack ?? error)); }
}

try {
  for (const directory of ["Allowed", "Dated", "PlanOnly", ".obsidian/plugins/frontmatter-date-manager"]) await mkdir(path.join(vault, directory), { recursive: true });
  await mkdir(faults, { recursive: true });
  // Notes of Allowed/ are not dated, so their expected bytes are exact; notes of Dated/ are.
  await writeFile(path.join(vault, ".obsidian/plugins/frontmatter-date-manager/data.json"), JSON.stringify({
    enableAutoUpdate: true, enableCreateTime: true, headerCreated: "created_at", headerUpdated: "updated_at",
    dateFormat: "yyyy-MM-dd'T'HH:mm:ss", filterRules: "Allowed", hashTrackingMode: "both" }));
  await writeFile(path.join(vault, ".obsidian/community-plugins.json"), '["frontmatter-date-manager"]');
  await writeFile(marker, vaultIdentity(vault) + "\n");

  // P1: a note hard to keep: BOM or not, CRLF, decomposed accents, unknown and oddly written frontmatter, trailing
  // spaces, no final line break.
  const crlf = ("---\nlabel: old\n# a comment kept\nUnknown Key: 1\n\"quoted\": 1\n"
    + "unknown_key:   'odd  spacing'\nnested:\n    # a comment kept\n    - {a: 1,   b: [x,y]}\nplace: e\u0301te\u0301\n---\n\nPre\u0301ce\u0301dent  \n\tTarget line.\nAfter: caf\u0065\u0301 and café\nNo final break").replaceAll("\n", "\r\n");
  for (const shape of Object.keys(SHAPES)) {
    await check(`P1-${shape} commits with one exchange, every byte outside the change kept, both versions restorable; a second apply changes nothing`, async id => {
      const root = await newRoot(id);
      await using(root, {}, async instance => {
        for (const [label, before] of [["crlf", crlf], ["bom", "\uFEFF" + crlf], ["mixed", noteOf("mixed", "crlf\r\nlf\n\n\n")]]) {
          const relative = `Allowed/${id}-${label}.md`, after = SHAPES[shape].edit(before);
          const { p, act } = await planned(instance, shape, relative, before);
          assert.equal(p.applyAllowed, true, JSON.stringify(p));
          const answer = await act("apply");
          assert.equal(answer.outcome, "committed", JSON.stringify(answer));
          sameBytes(await note(relative), after, label);
          assert.equal(kept(root, operationId(p), before, after)?.state, "published");
          const written = await stat(path.join(vault, relative), { bigint: true });
          for (const role of ["apply", "status", "recover"]) assert.equal((await act(role)).outcome, "committed", role);
          const again = await stat(path.join(vault, relative), { bigint: true });
          assert.deepEqual([again.ino, again.mtimeNs, exchangesAt(relative)], [written.ino, written.mtimeNs, 1], "written once");
        }
      });
    });

    await check(`P2-${shape} in a dated folder, only the modification date changes besides the lines named, and a protected or date key is refused`, async id => {
      const clock = controlledClock(id);
      await using(await newRoot(id), clock.env, async instance => {
        const relative = `Dated/${id}.md`;
        const before = "---\ncreated_at: 2026-01-01T00:00:00\nupdated_at: 2026-01-02T00:00:00\nowner: someone\nlabel: old\n---\n\nTarget line.\n";
        const { act } = await planned(instance, shape, relative, before);
        // The application comes 5 s after the plan on the server's clock: a date kept from the plan cannot pass.
        await clock.set(5_000);
        const start = Math.floor(Date.now() / 1000) * 1000 + 5_000;
        const answer = await act("apply");
        assert.equal(answer.outcome, "committed", JSON.stringify(answer));
        assert.deepEqual([answer.dateRewrite?.datesSetAt, answer.dateRewrite?.rewrittenFields, answer.dateRewrite?.unchangedOtherwise],
          ["apply", ["updated_at"], true], JSON.stringify(answer.dateRewrite));
        const after = (await note(relative)).toString(), stamped = /^updated_at: (\S+)$/mu.exec(after)?.[1];
        assert.equal(after, SHAPES[shape].edit(before).replace("2026-01-02T00:00:00", stamped));
        assert.ok(Date.parse(stamped + "Z") >= start && Date.parse(stamped + "Z") <= Date.now() + 5_000, "dated at application: " + stamped);
        assert.equal(answer.dateRewrite.resultSha256, sha(after));
        if (shape === "text") return;
        for (const key of ["owner", "updated_at", "created_at"]) {
          const operations = [{ op: "set", key, value: "x" }];
          const refused = await call(instance, SHAPES[shape].tool + "_plan", { path: relative, idempotencyKey: `${id}-${key}`,
            ...(shape === "composed" ? { operations: [{ op: "append_body", text: "x" }], frontmatterOperations: operations } : { operations }) });
          assert.ok(!refused.planRef && ["write_protected_frontmatter_key", "headless_markdown_plan_protected_key"].includes(reasonOf(refused)), JSON.stringify(refused));
        }
        assert.equal((await note(relative)).toString(), after);
      });
    });

    await check(`P3-${shape} a note of more than 1,000 lines keeps every other line`, async id => {
      await using(await newRoot(id), {}, async instance => {
        const line = index => index === 777 ? "Target line." : `Line ${index} — ${sha(String(index)).slice(0, 12)} e\u0301`;
        const before = noteOf(id).replace("Target line.\n", () => Array.from({ length: 2_500 }, (_, index) => line(index) + "\n").join(""));
        const relative = `Allowed/${id}.md`;
        const { act } = await planned(instance, shape, relative, before);
        assert.equal((await act("apply")).outcome, "committed");
        const after = (await note(relative)).toString(), changed = before.split("\n").filter((text, index) => text !== after.split("\n")[index]);
        assert.deepEqual(changed.sort(), { text: ["Target line."], frontmatter: ["label: old"], composed: ["Target line.", "label: old"] }[shape]);
        assert.equal(after, SHAPES[shape].edit(before));
      });
    });

    await check(`P4-${shape} a base changed after the plan is refused before any effect; a save landing right before the exchange is kept and never committed`, async id => {
      const root = await newRoot(id);
      await using(root, {}, async instance => {
        const relative = `Allowed/${id}.md`, before = noteOf(id), external = before + "A person saved this.\n";
        const early = await planned(instance, shape, relative, before);
        await writeFile(path.join(vault, relative), external);
        const refused = await early.act("apply");
        assert.deepEqual([refused.outcome, reasonOf(refused), refused.refusal?.mutationMayHaveApplied], ["conflict", "headless_markdown_seal_basis", false], JSON.stringify(refused));
        assert.equal((await early.act("apply")).outcome, "conflict", "a refused plan never applies later");
        sameBytes(await note(relative), external);
        assert.equal(exchangesAt(relative), 0);

        const late = await planned(instance, shape, relative, before);
        await writeFile(path.join(faults, "before-exchange"), external);
        const answer = await late.act("apply");
        assert.equal(existsSync(path.join(faults, "before-exchange")), false, "the seam ran");
        assert.deepEqual([answer.outcome, reasonOf(answer)], ["conflict", "displaced_version_kept"], JSON.stringify(answer));
        sameBytes(await note(answer.refusal.keptFile), external, "the displaced version stays next to the note");
        kept(root, operationId(late.p), external);
      });
    });

    // Every point where the worker (or the server, for after_publication) can stop. `wrote`: the exchange had run.
    for (const [point, wrote] of [["before_replace_dates", false], ["after_replace_prepare", false], ["during_stage_write", false],
      ["after_exchange", true], ["after_stage_removed", true], ["after_publication", true]]) {
      await check(`P5-${shape}-${point} a stop there settles after a restart as ${wrote ? "committed, written once" : "not written"}`, async id => {
        const root = await newRoot(id), relative = `Allowed/${id}.md`, before = noteOf(id), after = SHAPES[shape].edit(before);
        const plan = await using(root, { OPTIMIKE_TEST_R3_CRASH: point }, async stopping => {
          const sealed = await planned(stopping, shape, relative, before);
          const answer = await sealed.act("apply").catch(() => undefined);
          assert.notEqual(answer?.outcome, "committed", "the stop happened");
          if (point !== "after_publication") {
            assert.equal(answer.outcome, "outcome_unknown", JSON.stringify(answer));
            assert.ok(answer.refusal.message.includes(SHAPES[shape].tool + "_recover"), "the refusal names this family's own recover tool: " + answer.refusal.message);
          }
          return sealed;
        });
        sameBytes(await note(relative), wrote ? after : before);
        await using(root, {}, async restarted => {
          await freshReceipt();
          let answer = await plan.act("status", restarted);
          if (answer.outcome === "outcome_unknown") answer = await plan.act("recover", restarted);
          if (point === "before_replace_dates") {
            // Nothing was dated or kept: recover gives the same plan back, and its apply writes once.
            assert.deepEqual([answer.phase, answer.applyAllowed, reasonOf(answer)], ["planned", true, "publication_not_started_retry"], JSON.stringify(answer));
            assert.equal((await plan.act("apply", restarted)).outcome, "committed");
          } else {
            assert.equal(answer.outcome, wrote ? "committed" : "rejected", JSON.stringify(answer));
            if (!wrote) assert.equal(answer.refusal.mutationMayHaveApplied, false);
            assert.equal((await plan.act("apply", restarted)).outcome, answer.outcome, "a second apply changes nothing");
          }
        });
        const written = wrote || point === "before_replace_dates";
        sameBytes(await note(relative), written ? after : before);
        assert.equal(exchangesAt(relative), written ? 1 : 0);
        kept(root, operationId(plan.p), after);
        assert.deepEqual((await readdir(path.join(vault, "Allowed"))).filter(name => name.startsWith(".optimike-") && readFileSync(path.join(vault, "Allowed", name), "utf8").includes(id)), [], "no staging file left");
      });
    }

    await check(`P6-${shape} a stop right after the exchange is settled on the same server by recover, never by status`, async id => {
      await using(await newRoot(id), { OPTIMIKE_TEST_R3_CRASH: "after_exchange" }, async instance => {
        const relative = `Allowed/${id}.md`, before = noteOf(id);
        const { act } = await planned(instance, shape, relative, before);
        for (const role of ["apply", "status"]) assert.equal((await act(role)).outcome, "outcome_unknown", role);
        assert.equal((await act("recover")).outcome, "committed");
        sameBytes(await note(relative), SHAPES[shape].edit(before));
        assert.equal(exchangesAt(relative), 1);
      });
    });
  }

  for (const shape of Object.keys(SHAPES)) {
    await check(`P11-${shape} a stop once the save journal holds a save that landed before the exchange settles as a conflict, both versions kept`, async id => {
      const root = await newRoot(id), relative = `Allowed/${id}.md`, before = noteOf(id), external = before + "A person saved this.\n";
      const plan = await using(root, { OPTIMIKE_TEST_R3_CRASH: "after_displaced_capture" }, async stopping => {
        const sealed = await planned(stopping, shape, relative, before);
        await writeFile(path.join(faults, "before-exchange"), external);
        assert.equal((await sealed.act("apply")).outcome, "outcome_unknown");
        assert.equal(existsSync(path.join(faults, "before-exchange")), false, "the seam ran");
        return sealed;
      });
      await using(root, {}, async restarted => {
        await freshReceipt();
        const answer = await plan.act("recover", restarted);
        assert.deepEqual([answer.outcome, reasonOf(answer)], ["conflict", "displaced_version_kept"], JSON.stringify(answer));
        sameBytes(await note(answer.refusal.keptFile), external);
      });
      sameBytes(await note(relative), SHAPES[shape].edit(before));
      assert.equal(exchangesAt(relative), 1);
      kept(root, operationId(plan.p), external);
    });
  }

  await check("P7 each family is published only when it is named, and only in an authorized vault", async id => {
    const root = await newRoot(id);
    const published = async (options = {}) => using(root, options, async instance => {
      const names = await toolNames(instance);
      return ["note_replace", "text_patch", "frontmatter_patch"].filter(family => {
        const roles = ["apply", "recover"].map(role => names.has(`obsidian_${family}_${role}`));
        assert.equal(roles[0], roles[1], family + " publishes apply and recover together");
        if (roles[0]) assert.ok(names.has(`obsidian_${family}_plan`) && names.has(`obsidian_${family}_status`), family);
        return roles[0];
      });
    });
    for (const [families, expected] of [[undefined, []], ["note-replace", ["note_replace"]], ["text-patch", ["text_patch"]],
      ["frontmatter-patch", ["frontmatter_patch"]], [PATCHES, ["text_patch", "frontmatter_patch"]]]) {
      // `families: undefined` would take the default: the setting is removed instead.
      const options = families ? { families } : { OBSIDIAN_HEADLESS_MARKDOWN_APPLY_FAMILIES: undefined };
      assert.deepEqual(await published(options), expected, String(families));
      if (families?.includes("patch")) assert.deepEqual(await published({ ...options, MCP_TOOL_PROFILE: "standard" }), expected, families + " standard");
    }
    await rm(marker);
    try {
      assert.deepEqual(await published(), [], "a vault with neither marker nor identity");
      assert.deepEqual(await published({ OBSIDIAN_HEADLESS_REPLACE_VAULT_IDENTITY: vaultIdentity(vault) }), ["text_patch", "frontmatter_patch"], "an identity set in the configuration");
    } finally { await writeFile(marker, vaultIdentity(vault) + "\n"); }
  });

  await check("P8 a composed change needs both families: with text-patch alone it is refused without effect, then applies once both are named", async id => {
    const root = await newRoot(id), relative = `Allowed/${id}.md`, before = noteOf(id);
    const plan = await using(root, { families: "text-patch" }, async instance => {
      const sealed = await planned(instance, "composed", relative, before);
      assert.equal(sealed.p.applyAllowed, false, JSON.stringify(sealed.p));
      const refused = await sealed.act("apply");
      assert.deepEqual([reasonOf(refused), refused.error?.details?.mutationMayHaveApplied], ["headless_markdown_plan_forbidden", false], JSON.stringify(refused));
      assert.equal((await sealed.act("status")).phase, "planned");
      const alone = await planned(instance, "text", `Allowed/${id}-text.md`, before);
      assert.equal((await alone.act("apply")).outcome, "committed", "the body alone needs text-patch only");
      return sealed;
    });
    sameBytes(await note(relative), before);
    assert.equal(exchangesAt(relative), 0);
    await using(root, {}, async instance => {
      await freshReceipt();
      assert.equal((await plan.act("apply", instance)).outcome, "committed");
    });
    sameBytes(await note(relative), SHAPES.composed.edit(before));
  });

  // Text is capped by MCP_GUARDED_MAX_WRITE_CHARS before any 2 MiB note reaches the worker: raised here.
  await check("P9 the guarantees of a replacement hold for a patch: directory, Sync receipt, running Sync, vault, save journal, note size", async id => {
    const root = await newRoot(id);
    await using(root, { MCP_GUARDED_MAX_WRITE_CHARS: "5000000" }, async instance => {
      for (const shape of ["text", "frontmatter"]) {
        const { tool, input } = SHAPES[shape], before = noteOf(id);
        await writeFile(path.join(vault, "PlanOnly/Out.md"), before);
        await freshReceipt();
        const outside = await call(instance, tool + "_plan", { path: "PlanOnly/Out.md", idempotencyKey: `${id}-${shape}-out`, ...input });
        assert.equal(reasonOf(outside), "headless_markdown_publish_path_forbidden", JSON.stringify(outside));

        const relative = `Allowed/${id}-${shape}.md`;
        const unchanged = async (label, expected, plan, { retry = false } = {}) => {
          const answer = await plan.act("apply");
          assert.equal(reasonOf(answer), expected, `${shape} ${label} ${JSON.stringify(answer)}`);
          assert.equal(answer.refusal.mutationMayHaveApplied, false, label);
          assert.equal(answer.applyAllowed, retry, label);
          assert.equal(exchangesAt(relative), 0, label);
        };
        const running = await planned(instance, shape, relative, before);
        await freshReceipt({ state: "running" });
        await unchanged("running", "headless_markdown_sync_running_retry", running, { retry: true });
        await freshReceipt({ heartbeatAt: new Date(Date.now() - 3_600_000).toISOString(),
          lastSuccessfulPull: { startedAt: new Date(Date.now() - 3_602_000).toISOString(), completedAt: new Date(Date.now() - 3_601_000).toISOString() } });
        await unchanged("stale", "upstream_sync_write_blocked", running);
        const unmarked = await planned(instance, shape, relative, before);
        await rm(marker);
        try { await unchanged("unmarked", "headless_replace_vault_unmarked", unmarked); } finally { await writeFile(marker, vaultIdentity(vault) + "\n"); }
        sameBytes(await note(relative), before);
      }
      // Over the 2 MiB recovery limit: the worker refuses a version it could not restore, before any effect.
      const relative = `Allowed/${id}-large.md`, large = noteOf(id, "x".repeat(79) + "\n").replace("Other line.\n", () => ("y".repeat(79) + "\n").repeat(27_000));
      const { act } = await planned(instance, "frontmatter", relative, large);
      const refused = await act("apply");
      assert.deepEqual([reasonOf(refused), refused.refusal?.mutationMayHaveApplied, exchangesAt(relative)],
        ["headless_operation_file_changed", false, 0], JSON.stringify(refused));
      sameBytes(await note(relative), large);
    });
    for (const families of ["text-patch", "frontmatter-patch"]) {
      for (const [overrides, reason] of [[{ OBSIDIAN_HEADLESS_CREATE_SAVE_JOURNAL_DIR: undefined }, "headless_replace_save_journal_unset"],
        [{ OBSIDIAN_HEADLESS_REPLACE_VAULT_IDENTITY: sha("another vault") }, "headless_replace_vault_identity_mismatch"]]) {
        const probe = spawnSync(process.execPath, [entry], { cwd: scratch, input: "", encoding: "utf8", timeout: 60_000, env: variables(root, families, overrides) });
        assert.notEqual(probe.status, 0, families + " " + reason);
        assert.ok((probe.stdout + probe.stderr).includes(reason), families + "\n" + (probe.stdout + probe.stderr).slice(-1500));
      }
    }
  });

  await check("P10 a published patch overwritten later opens its loss at the next patch plan, and the alerts read names the patch events", async id => {
    const root = await newRoot(id), relative = `Allowed/${id}.md`, before = noteOf(id);
    const old = await using(root, {}, async instance => {
      const plan = await planned(instance, "text", relative, before);
      assert.equal((await plan.act("apply")).outcome, "committed");
      return plan;
    });
    await writeFile(path.join(vault, relative), "Sync brought another version.\n");
    // The note is no longer "just written" for the reconciliation, without waiting.
    const clock = controlledClock(id);
    await clock.set(5_000);
    await using(root, { families: "frontmatter-patch", ...clock.env }, async instance => {
      await planned(instance, "frontmatter", `Allowed/${id}-next.md`, before);
      const alerts = await call(instance, "obsidian_save_journal_alerts", { state: "open", limit: 50 });
      assert.equal(alerts.serverReconciliation?.last?.trigger, "obsidian_frontmatter_patch_plan", JSON.stringify(alerts.serverReconciliation));
      assert.match(alerts.serverReconciliation.bound, /obsidian_frontmatter_patch_plan or obsidian_frontmatter_patch_apply/u);
      assert.doesNotMatch(alerts.serverReconciliation.bound, /text_patch|note_replace/u, "only the published family is named");
      assert.ok(JSON.stringify(alerts).includes(operationId(old.p)), JSON.stringify(alerts));
    });
  });

  /** A note of Dated/ with these properties, planned while no date is due (it was just saved), applied once one is; or refused at the plan. */
  const datedLater = async (id, cases, judge) => {
    const clock = controlledClock(id);
    await using(await newRoot(id), { families: "note-replace," + PATCHES, ...clock.env }, async instance => {
      for (const [label, header, ...more] of cases) for (const tool of ["obsidian_text_patch", "obsidian_note_replace"]) {
        await clock.set(0);
        const relative = `Dated/${id}-${label}-${tool}.md`, saved = new Date(Date.now() - 10_000).toISOString().slice(0, 19);
        const before = `---\n${header(saved)}\n---\nTarget line.\n`, key = `${id}-${label}-${tool}`;
        await writeFile(path.join(vault, relative), before);
        await freshReceipt();
        const p = await call(instance, tool + "_plan", { path: relative, idempotencyKey: key,
          ...(tool === "obsidian_text_patch" ? { operations: [bodyOperation] } : { nextContent: editBody(before) }) });
        const [, refusedAtPlan] = more;
        if (refusedAtPlan) {
          assert.deepEqual([reasonOf(p), p.error?.details?.mutationMayHaveApplied], [refusedAtPlan, false], `${label} ${tool} ${JSON.stringify(p)}`);
          sameBytes(await note(relative), before, label);
          assert.equal(exchangesAt(relative), 0);
          continue;
        }
        assert.ok(p.planRef, `${label} ${tool} ${JSON.stringify(p)}`);
        await clock.set(60_000);
        await judge({ label: `${label} ${tool}`, relative, before, saved, more,
          act: role => call(instance, `${tool}_${role}`, { planRef: p.planRef, ...(role === "status" ? {} : { idempotencyKey: key }) }) });
      }
    });
  };
  const withDates = lines => saved => `${lines}\ncreated_at: 2026-01-01T00:00:00\nupdated_at: ${saved}`;

  // The date lines cannot be edited around these properties: a refusal with a final answer, never an unknown outcome to
  // retry for ever.
  await check("P14 a note that cannot be dated is refused without effect, once: when its patch or replacement applies, or at the plan for a date under a quoted name", id => datedLater(id, [
    ["tag", withDates("Tagged: !!str 1")], ["twins", withDates("Key: 1\nkey: 2")], ["merge", withDates("base: &b {a: 1}\nother:\n  <<: *b")],
    ["flow", withDates("list: [1,\n2]")],
    // The date itself under a quoted key: it could be written, but not proven to be the only line changed. Known at the plan, before any date is due.
    ["quoted-date", saved => `created_at: 2026-01-01T00:00:00\n"updated_at": ${saved}`, undefined, "headless_date_key_unsupported"],
  ], async ({ label, relative, before, more: [reason = "headless_markdown_seal_dates"], act }) => {
    for (const role of ["apply", "apply", "status", "recover"]) {
      const answer = await act(role);
      assert.deepEqual([answer.outcome, reasonOf(answer), answer.refusal?.mutationMayHaveApplied, answer.applyAllowed],
        ["conflict", reason, false, false], `${label} ${role} ${JSON.stringify(answer)}`);
    }
    sameBytes(await note(relative), before, label);
    assert.equal(exchangesAt(relative), 0);
  }));

  await check("P15 next to a key with a space, in quotes or after a comment, only the change asked for and the date line change", id => datedLater(id, [
    ["space", withDates("Unknown Key: 1")], ["quoted", withDates('"quoted": 1')], ["single", withDates("'quoted':   'a  b'")], ["anchor", withDates("a: &x [1,  2]\nb: *x")],
    ["comments", saved => withDates("# first\nUnknown Key: 1 # one")(saved) + " # kept\n\n# last"],
  ], async ({ label, relative, before, saved, act }) => {
    const start = Math.floor(Date.now() / 1000) * 1000 + 60_000, answer = await act("apply");
    assert.deepEqual([answer.outcome, answer.dateRewrite?.rewrittenFields, answer.dateRewrite?.unchangedOtherwise], ["committed", ["updated_at"], true], `${label} ${JSON.stringify(answer)}`);
    const text = (await note(relative)).toString("utf8"), stamped = /^updated_at: (\S+)/mu.exec(text)?.[1], at = Date.parse(stamped + "Z");
    assert.ok(at >= start && at <= Date.now() + 60_000, `${label}: ${stamped}`);
    sameBytes(Buffer.from(text), once(editBody(before), "updated_at: " + saved, "updated_at: " + stamped), label);
    for (const role of ["apply", "status"]) assert.equal((await act(role)).outcome, "committed", `${label} ${role}`);
    assert.equal(exchangesAt(relative), 1, label);
  }));

  await check("P12 a patch planned by a version that could not publish it says so before any apply, and the same change planned again applies", async id => {
    const root = await newRoot(id);
    const { operationDigest } = await import("../dist/services/operations/contract.js");
    for (const shape of Object.keys(SHAPES)) {
      const relative = `Allowed/${id}-${shape}.md`, before = noteOf(id);
      const old = await using(root, {}, instance => planned(instance, shape, relative, before));
      // The seal of 4.1.0: no undatedSha256, the digest binds the whole sealed content.
      await rewritePlan(root, operationId(old.p), plan => {
        const { digest, undatedSha256, ...seal } = plan.headlessMarkdown;
        assert.ok(digest && undatedSha256);
        return { ...plan, headlessMarkdown: { ...seal,
          digest: operationDigest({ version: 1, ...seal, binding: plan.bindingFingerprint, result: plan.afterSha256 }) } };
      });
      const asked = [];
      await using(root, { MCP_PROTOCOL_MODE: "dual", MCP_APPLY_CONFIRMATION: "elicit",
        onElicit: async request => { asked.push(request.params.message); return { action: "accept", content: {} }; } }, async instance => {
        await freshReceipt();
        const replayed = await call(instance, SHAPES[shape].tool + "_plan", { path: relative, idempotencyKey: old.id, ...SHAPES[shape].input });
        for (const answer of [await old.act("status", instance), replayed]) {
          assert.deepEqual([answer.phase, answer.applyAllowed, reasonOf(answer), answer.refusal?.retryable],
            ["planned", false, "headless_markdown_plan_outdated", false], shape + " " + JSON.stringify(answer));
        }
        const refused = await old.act("apply", instance);
        assert.deepEqual([refused.outcome, refused.refusal?.mutationMayHaveApplied, asked.length], ["conflict", false, 0],
          "nobody is asked to confirm a patch that cannot be applied: " + JSON.stringify(refused));
        sameBytes(await note(relative), before);
        const again = await planned(instance, shape, relative, before);
        assert.equal((await again.act("apply")).outcome, "committed");
        sameBytes(await note(relative), SHAPES[shape].edit(before));
      });
    }
  });

  await check("P13 with a confirmation, a running Sync asks nothing and says to send the same apply again, a stale one names Sync; a changed note is still a changed target", async id => {
    const asked = [];
    await using(await newRoot(id), { MCP_PROTOCOL_MODE: "dual", MCP_APPLY_CONFIRMATION: "elicit",
      onElicit: async request => { asked.push(request.params.message); return { action: "accept", content: {} }; } }, async instance => {
      const relative = `Allowed/${id}.md`, before = noteOf(id);
      const plan = await planned(instance, "text", relative, before);
      await freshReceipt({ state: "running" });
      const waiting = await plan.act("apply");
      assert.deepEqual([reasonOf(waiting), waiting.error?.details?.retryable, waiting.error?.details?.mutationMayHaveApplied, asked.length],
        ["headless_markdown_sync_running_retry", true, false, 0], JSON.stringify(waiting));
      sameBytes(await note(relative), before);
      const ago = seconds => new Date(Date.now() - seconds * 1_000).toISOString();
      for (const [label, evidence] of [["pull too old", { lastSuccessfulPull: { startedAt: ago(600), completedAt: ago(599) } }], ["error", { state: "error" }]]) {
        await freshReceipt(evidence);
        const blocked = await plan.act("apply");
        assert.deepEqual([reasonOf(blocked), blocked.error?.details?.mutationMayHaveApplied, asked.length],
          ["upstream_sync_write_blocked", false, 0], label + " " + JSON.stringify(blocked));
        assert.equal((await plan.act("status")).applyAllowed, true, label);
        sameBytes(await note(relative), before);
      }
      await freshReceipt();
      const applied = await plan.act("apply");
      assert.deepEqual([applied.outcome, asked.length], ["committed", 1], JSON.stringify(applied));
      const stale = await planned(instance, "text", `Allowed/${id}-stale.md`, before);
      await writeFile(path.join(vault, `Allowed/${id}-stale.md`), before + "A person wrote this.\n");
      assert.equal(reasonOf(await stale.act("apply")), "apply_confirmation_target_changed");
      assert.equal(asked.length, 1);
    });
  });
} finally { await rm(scratch, { recursive: true, force: true }); }

const failed = outcomes.filter(outcome => !outcome.ok).length, skipped = outcomes.filter(outcome => outcome.skipped).length;
console.log(`targeted patches: ${outcomes.length - failed - skipped} passed, ${skipped} skipped, ${failed} failed`);
if (!outcomes.length) { console.log("FAIL no case selected"); process.exitCode = 1; }
