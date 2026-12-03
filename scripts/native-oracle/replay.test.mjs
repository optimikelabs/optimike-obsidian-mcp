import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { capture as captureNative, captureBootstrap, runDesktop, withCaptureWorkspace } from "./capture.mjs";
import { files } from "./corpus.mjs";
import { renameProbe, renamePropertyProbe } from "./rename-probe.mjs";
import { pathSpacesProbe } from "./path-spaces-probe.mjs";
import { compare, projectReferences, projectSelectorRows, validateCapture, verifyExceptions, verifyReplayProfile } from "./replay.mjs";

import { windowsWindowPlacement } from "./windows-window.mjs";

const capture = JSON.parse(readFileSync(new URL("./fixtures/obsidian-1.15.1.json", import.meta.url), "utf8"));
const optInError = "Native oracle lab is disabled. Set OBSIDIAN_NATIVE_ORACLE_ENABLED=true to opt in.";

test("lab commands refuse before creating scratch state or output without opt-in", (t) => {
  const work = mkdtempSync(join(tmpdir(), "native-oracle-disabled-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  writeFileSync(join(work, "keep.txt"), "untouched");
  const args = ["--out", join(work, "report.json")];
  const env = {
    ...process.env,
    HOME: work, USERPROFILE: work, TEMP: work, TMP: work, TMPDIR: work,
  };
  delete env.OBSIDIAN_NATIVE_ORACLE_ENABLED;

  for (const [command, commandArgs] of [
    ["capture.mjs", args],
    ["capture.mjs", ["--snapshot-input", join(work, "snapshot.json"), ...args]],
    ["capture.mjs", ["--child"]],
    ["replay.mjs", args],
    ["replay.mjs", ["--collect", join(work, "dist"), work]],
    ["fuzz/campaign.mjs", args],
    ["fuzz/mutate.mjs", args],
  ]) {
    const script = fileURLToPath(new URL(command, import.meta.url));
    const result = spawnSync(process.execPath, [script, ...commandArgs], {
      cwd: work, env, encoding: "utf8", timeout: 10_000, windowsHide: true,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1, command);
    assert.equal(result.stdout, "", command);
    assert.equal(result.stderr.trim(), optInError, command);
    assert.deepEqual(readdirSync(work), ["keep.txt"], command);
    assert.equal(readFileSync(join(work, "keep.txt"), "utf8"), "untouched", command);
  }
});

function temporaryDirectory(t) {
  const work = mkdtempSync(join(realpathSync.native(tmpdir()), "native-oracle-isolation-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  return work;
}

for (const command of ["capture.mjs", "replay.mjs", "fuzz/campaign.mjs"]) {
  test(`${command} enforces opt-in through a linked directory`, (t) => {
    const work = temporaryDirectory(t);
    const linked = join(work, "oracle-link");
    symlinkSync(dirname(fileURLToPath(import.meta.url)), linked, "junction");
    const result = spawnSync(process.execPath, [join(linked, command), "--out", join(work, "report.json")], {
      cwd: work, env: {}, encoding: "utf8", timeout: 10_000, windowsHide: true,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.equal(result.stderr.trim(), optInError);
    assert.deepEqual(readdirSync(work), ["oracle-link"]);
  });
}

function replayCommand(work, args, extraEnv = {}) {
  const env = {
    OBSIDIAN_NATIVE_ORACLE_ENABLED: "true",
    HOME: work, USERPROFILE: work, LOCALAPPDATA: work, APPDATA: work, XDG_STATE_HOME: work, XDG_CONFIG_HOME: work,
    TEMP: work, TMP: work, TMPDIR: work, LOGS_DIR: join(work, "logs"),
    OBSIDIAN_SHARED_CACHE_DB_PATH: join(work, "cache.sqlite"),
    ...extraEnv,
  };
  const script = fileURLToPath(new URL("./replay.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: work, env, encoding: "utf8", timeout: 15_000, windowsHide: true,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  return result.stderr.trim();
}

test("replay refuses a vault declared by the shell before staging or reporting", (t) => {
  const work = temporaryDirectory(t);
  const decoy = join(work, "decoy");
  mkdirSync(decoy);
  writeFileSync(join(decoy, "private.md"), "synthetic decoy");
  for (const key of ["OBSIDIAN_VAULT", "obsidian_vault"]) {
    assert.match(replayCommand(work, ["--scratch", join(work, "scratch"), "--out", join(work, "report.json")], { [key]: decoy }),
      /^Unset OBSIDIAN_VAULT/u);
  }
  assert.deepEqual(readdirSync(work), ["decoy"]);
  assert.equal(readFileSync(join(decoy, "private.md"), "utf8"), "synthetic decoy");
});

test("collector verifies its vault and its exact generated files before importing the runtime", (t) => {
  const work = temporaryDirectory(t);
  const vault = join(work, "vault");
  const dist = join(work, "dist");
  const runtime = join(dist, "services", "obsidianRestAPI", "vaultCache", "service.js");
  mkdirSync(dirname(runtime), { recursive: true });
  writeFileSync(runtime, 'throw Object.assign(new Error("runtime probe"), { code: "RUNTIME_PROBE" });');
  writeFileSync(join(work, "corpus.json"), JSON.stringify({ kind: "default" }));
  for (const [path, content] of Object.entries(files)) {
    const target = join(vault, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }

  const args = ["--collect", dist, work];
  const errorFile = join(work, "error.json");
  const collect = (extraEnv = {}) => replayCommand(work, args, { OBSIDIAN_VAULT: vault, ...extraEnv });
  assert.match(collect({ OBSIDIAN_VAULT: join(work, "decoy") }), /requires the synthetic vault/u);
  const otherCwd = join(work, "other-cwd");
  mkdirSync(otherCwd);
  assert.match(replayCommand(otherCwd, args, { OBSIDIAN_VAULT: vault }), /requires the synthetic vault/u);
  const request = join(work, "corpus.json");
  writeFileSync(request, '{"kind":"arbitrary"}');
  assert.match(collect(), /Unrecognized synthetic replay corpus/u);
  writeFileSync(request, '{"kind":"default"}');
  const elsewhere = join(work, "redirected");
  renameSync(vault, elsewhere);
  symlinkSync(elsewhere, vault, "junction");
  assert.match(collect(), /requires the synthetic vault/u);
  rmSync(vault);
  renameSync(elsewhere, vault);

  const folder = join(vault, "unexpected");
  mkdirSync(folder);
  assert.match(collect(), /does not match the synthetic corpus/u);
  rmSync(folder, { recursive: true });
  const extra = join(vault, "unexpected.md");
  writeFileSync(extra, "outside corpus");
  assert.match(collect(), /does not match the synthetic corpus/u);
  rmSync(extra);
  const [path, content] = Object.entries(files)[0];
  const note = join(vault, path);
  rmSync(note);
  if (process.platform !== "win32") {
    const identical = join(otherCwd, "identical.md");
    writeFileSync(identical, content);
    symlinkSync(identical, note, "file");
    assert.match(collect(), /does not match the synthetic corpus/u);
    rmSync(note);
  }
  symlinkSync(otherCwd, note, "junction");
  assert.match(collect(), /does not match the synthetic corpus/u);
  rmSync(note);
  writeFileSync(note, content + "changed");
  assert.match(collect(), /does not match the synthetic corpus/u);
  rmSync(note);
  assert.match(collect(), /does not match the synthetic corpus/u);
  writeFileSync(note, content);

  for (const key of ["LOCALAPPDATA", "LOGS_DIR", "OBSIDIAN_SHARED_CACHE_DB_PATH"]) {
    assert.equal(collect({ [key]: otherCwd }), `Replay collector requires isolated state for ${key}`);
  }
  for (const key of ["MCP_OBSIDIAN_NOTE_REPLACE_JOURNAL_PATH", "OBSIDIAN_VAULT_EXCLUDE_PATTERNS"]) {
    assert.equal(collect({ [key]: otherCwd }), `Replay collector requires ${key} to be unset`);
  }
  assert.ok(!readdirSync(work).includes("error.json"), "the runtime has not been imported");
  assert.equal(collect(), "");
  assert.equal(JSON.parse(readFileSync(errorFile, "utf8")), "RUNTIME_PROBE");

  // Exercise the parent's staging and environment too, with a seed whose paths
  // differ by folder case and whose contents include BOM and CRLF.
  writeFileSync(join(work, "package.json"), '{"type":"commonjs"}');
  mkdirSync(join(work, "node_modules"));
  const fixture = (name) => fileURLToPath(new URL("./fixtures/fuzz/seed-1729." + name + ".json", import.meta.url));
  const scratch = join(work, "scratch");
  const realScratch = join(work, "real-scratch");
  mkdirSync(realScratch);
  symlinkSync(realScratch, scratch, "junction");
  assert.match(replayCommand(work, [
    "--input", fixture("input"), "--capture", fixture("native"), "--scratch", scratch, "--dist", dist,
  ]), /Headless synthetic replay failed: "RUNTIME_PROBE"/u);
  assert.deepEqual(readdirSync(realScratch), []);
});

test("capture starts bubblewrap with a private environment, scoped mounts and a synthetic profile", async (t) => {
  const optedIn = process.env.OBSIDIAN_NATIVE_ORACLE_ENABLED;
  t.after(() => {
    if (optedIn === undefined) delete process.env.OBSIDIAN_NATIVE_ORACLE_ENABLED;
    else process.env.OBSIDIAN_NATIVE_ORACLE_ENABLED = optedIn;
  });
  process.env.OBSIDIAN_NATIVE_ORACLE_ENABLED = "true";
  const root = temporaryDirectory(t);
  const optionArity = new Map([
    ["--unshare-pid", 0], ["--unshare-net", 0], ["--unshare-ipc", 0], ["--die-with-parent", 0], ["--new-session", 0],
    ["--ro-bind", 2], ["--ro-bind-try", 2], ["--symlink", 2], ["--bind", 2], ["--tmpfs", 1],
    ["--proc", 1], ["--dev", 1], ["--dir", 1], ["--chdir", 1],
  ]);
  const stop = new Error("offline bubblewrap fixture");
  for (const displayRoot of [undefined, join(root, "portable display")]) {
    await withCaptureWorkspace(root, async (work) => {
      await assert.rejects(captureNative(work, displayRoot, {}, { files, bases: [] }, {
        install: async () => {},
        spawnProcess(command, args, { env }) {
          assert.equal(command, "/usr/bin/bwrap");
          const expected = Object.entries({
            PATH: "/usr/bin:/bin", LANG: "C.UTF-8", TZ: "UTC", OBSIDIAN_NATIVE_ORACLE_ENABLED: "true",
          });
          assert.ok(Object.keys(env).length === expected.length && expected.every(([key, value]) => env[key] === value),
            "bubblewrap should receive only the isolated environment and the lab opt-in");
          const options = [];
          let index = 0;
          while (args[index]?.startsWith("--")) {
            const option = args[index++];
            assert.ok(optionArity.has(option), `Unexpected bubblewrap option: ${option}`);
            const end = index + optionArity.get(option);
            options.push([option, ...args.slice(index, end)]);
            index = end;
          }
          assert.deepEqual(args.slice(index),
            ["/run/system-bin/node", "/oracle/capture.mjs", "--child", displayRoot ? "portable" : "system"]);
          assert.ok(options.some(([option]) => option === "--unshare-net"));
          assert.ok(options.some(([option]) => option === "--die-with-parent"));
          assert.deepEqual(options.filter(([option]) => option === "--bind"), [["--bind", work, "/work"]]);
          assert.deepEqual(options.filter(([option]) => option.startsWith("--ro-bind")).map(([, ...mount]) => mount), [
            ["/usr", "/usr"], ["/usr/bin", "/run/system-bin"], ["/etc/fonts", "/etc/fonts"],
            ["/etc/ld.so.cache", "/etc/ld.so.cache"], [dirname(fileURLToPath(import.meta.url)), "/oracle"],
            ...(displayRoot ? [[displayRoot, "/display"]] : []),
          ]);
          assert.ok(options.some(([option, target]) => option === "--tmpfs" && target === "/tmp"));
          const profile = JSON.parse(readFileSync(join(work, "profile", "obsidian", "obsidian.json"), "utf8"));
          assert.deepEqual(Object.values(profile.vaults).map(({ path, open }) => ({ path, open })),
            [{ path: "/work/vault", open: true }]);
          assert.equal(profile.updateDisabled, true);
          throw stop;
        },
      }), (error) => error === stop);
    });
  }
});

test("capture starts Xvfb without TCP and launches Desktop with pipe-only debugging", async () => {
  const stop = new Error("offline Desktop fixture");
  for (const portable of [false, true]) {
    const launches = [];
    await assert.rejects(runDesktop(portable, (command, args, options) => {
      launches.push({ command, args, options });
      if (launches.length > 1) throw stop;
      return { stdio: [null, null, null, Readable.from(["11\n"])], exitCode: 0 };
    }), (error) => error === stop);
    const [display, desktop] = launches;
    assert.equal(display.command, portable ? "/display/usr/bin/Xvfb" : "/run/system-bin/Xvfb");
    assert.deepEqual(display.args.filter((arg, index, list) =>
      arg === "-nolisten" || list[index - 1] === "-nolisten"), ["-nolisten", "tcp"]);
    assert.equal(desktop.command, "/work/install/opt/Obsidian/obsidian");
    assert.equal(desktop.options.env.DISPLAY, ":11");
    assert.equal(desktop.options.env.HOME, "/work/home");
    assert.equal(desktop.options.env.XDG_CONFIG_HOME, "/work/profile");
    assert.deepEqual(desktop.args.filter((arg) => arg.startsWith("--user-data-dir")), ["--user-data-dir=/work/profile/obsidian"]);
    assert.deepEqual(desktop.args.filter((arg) => arg.startsWith("--remote-debugging-")), ["--remote-debugging-pipe"]);
    assert.deepEqual(desktop.options.stdio.slice(3), ["pipe", "pipe"]);
  }
});

test("Windows probes place only their own regular window outside every screen", () => {
  const pid = 123;
  const profile = "C:/Temp/Synthetic Profile";
  const displays = [
    { bounds: { x: 0, y: 0, width: 1920, height: 1080 } },
    { bounds: { x: -1920, y: 0, width: 1920, height: 1080 } },
  ];
  let bounds = { x: -1000, y: 20, width: 1000, height: 700 };
  let clamped = true;
  let moves = 0;
  const remote = {
    process: { pid },
    app: { getPath: () => "c:\\temp\\synthetic profile" },
    screen: { getAllDisplays: () => displays },
    getCurrentWindow: () => ({
      isMaximized: () => false,
      isMinimized: () => false,
      setBounds: (requested) => { moves++; if (!clamped) bounds = requested; },
      getBounds: () => bounds,
    }),
  };
  const require = () => remote;
  const run = (identity) => runInNewContext(windowsWindowPlacement(identity, {}), { require });
  assert.equal(windowsWindowPlacement({ pid, profile }, { OBSIDIAN_ORACLE_SHOW_WINDOW: "1" }), null);
  assert.equal(run({ pid: pid + 1, profile }), null);
  assert.equal(run({ pid, profile: "C:/Temp/Other Profile" }), null);
  assert.equal(moves, 0);
  assert.equal(run({ pid, profile }), null, "clamping onto the second monitor must be detected");
  clamped = false;
  assert.deepEqual({ ...run({ pid, profile }) }, { x: -20000, y: -20000, width: 1280, height: 800 });
});

test("capture bootstrap enables the plugin only in the synthetic vault", async () => {
  const activate = async (path) => {
    let enabled = false;
    const window = { app: {
      vault: { adapter: { getBasePath: () => path } },
      plugins: {
        getPlugin: () => enabled,
        setEnable: async () => {},
        enablePlugin: async () => { enabled = true; },
      },
    } };
    return [await runInNewContext(captureBootstrap, { window }), enabled];
  };
  assert.deepEqual(await activate("/other/vault"), [false, false]);
  assert.deepEqual(await activate("/work/vault"), [true, true]);
});

test("capture removes its workspace on success and on a failed launch", async (t) => {
  const root = temporaryDirectory(t);
  const neighbor = join(root, "neighbor");
  mkdirSync(neighbor);
  writeFileSync(join(neighbor, "keep.txt"), "untouched");
  const verifyCleanup = () => {
    assert.deepEqual(readdirSync(root), ["neighbor"]);
    assert.equal(readFileSync(join(neighbor, "keep.txt"), "utf8"), "untouched");
  };
  const provision = (work) => writeFileSync(join(work, "profile.json"), "{}");
  await withCaptureWorkspace(root, provision);
  verifyCleanup();
  await assert.rejects(withCaptureWorkspace(root, (work) => {
    provision(work);
    throw new Error("launch failed");
  }), /launch failed/u);
  verifyCleanup();
});

test("the harness projects Desktop aliases and rejects a selector that collapses figure spaces", () => {
  const diskNotes = ["Cafe\u0301\u202fA.md", "Figure\u2007Space.md"];
  assert.deepEqual(projectSelectorRows([...diskNotes, "Caf\u00e9 A.md"], diskNotes),
    ["Caf\u00e9 A.md", "Figure\u2007Space.md"]);
  assert.throws(() => projectSelectorRows(["Figure Space.md"], diskNotes, { basePath: "Bases/Spaces.base", view: "Rows" }),
    error => /outside its synthetic Markdown candidates/u.test(error.message) &&
      error.diagnostic?.basePath === "Bases/Spaces.base" && error.diagnostic?.view === "Rows" &&
      error.diagnostic?.row === 1 && error.diagnostic?.path === "Figure Space.md");
});

function compareNote(path, note) {
  return compare(
    { ...capture, files: [path], notes: { [path]: capture.notes[path] }, bases: [] },
    { inventory: [path], notes: { [path]: note }, hasLinks: !!note.links, hasSelector: true },
  );
}

test("a normalized path collision is recorded as an explicit read refusal", () => {
  const path = "Caf\u00e9/Item.md";
  const reason = "path_normalization_collision";
  const report = compareNote(path, { status: "refused", reason });
  assert.deepEqual(report.mismatches, []);
  assert.deepEqual(report.refusals, [{ surface: "note-content", scope: path, reason }]);
});

test("Desktop matches a narrow no-break space as an ordinary space and preserves figure and ideographic spaces", () => {
  const spaces = JSON.parse(readFileSync(new URL("./fixtures/path-spaces-1.15.1.json", import.meta.url), "utf8"));
  validateCapture(spaces, pathSpacesProbe);
  assert.deepEqual(spaces.bases.map(view => view.paths), [
    [], ["Spaces/202FA B.md"],
    ["Spaces/2007A\u2007B.md"], [],
    ["Spaces/3000A\u3000B.md"], [],
  ]);
});

test("even with the right path, the other disk spelling fails content and property comparison", () => {
  const path = "Caf\u00e9/Item.md";
  const actual = {
    contentSha256: createHash("sha256").update(files[path]).digest("hex"),
    frontmatter: { oracle: true, spelling: "NFC" },
    tags: [],
  };
  const drift = compareNote(path, actual);
  assert.deepEqual(drift.mismatches.map(({ surface }) => surface), ["note-content", "frontmatter"]);
  const allowed = drift.mismatches.map(({ surface, headless }) => ({
    kind: "mismatch", surface, scopes: [path], headless, rationale: "Known composed-file response",
  }));
  const withLinksUnavailable = {
    kind: "unavailable", surface: "link-index", scopes: [null],
    reason: "headless-link-index-absent", rationale: "Link comparison is irrelevant in this test.",
  };
  verifyExceptions(drift, [...allowed, withLinksUnavailable]);
  const newContent = createHash("sha256").update("Third content").digest("hex");
  assert.throws(
    () => verifyExceptions(compareNote(path, { ...actual, contentSha256: newContent }), [...allowed, withLinksUnavailable]),
    /Unexpected oracle result: .*note-content/u,
  );
});

test("the first position of two identical wikilinks is checked", () => {
  const path = "Other.md";
  const actual = headlessWithLinks(path);
  const { body } = actual.links;
  assert.deepEqual(compareNote(path, actual).mismatches, []);
  body[0].position = { ...body[0].position, start: { ...body[0].position.start, offset: 0 } };
  assert.deepEqual(compareNote(path, actual).mismatches.map(({ surface }) => surface), ["link-position"]);
});

test("applying the ignored root merge changes the Markdown row set", () => {
  const view = capture.bases.find(({ path }) => path === "Bases/merge-root.base");
  const paths = capture.files.filter((path) => path.startsWith("Projets/") && path.endsWith(".md"));
  const target = { ...capture, files: [], notes: {}, bases: [view] };
  const report = compare(target, {
    inventory: [], notes: {}, hasLinks: true, hasSelector: true,
    queries: [{ selection: { status: "selected", paths } }],
  });
  assert.throws(() => verifyExceptions(report, []), /base-row-selector.*Bases\/merge-root\.base#Rows/u);
});

test("a view unavailable on Desktop needs a scoped exception with the observed reason", () => {
  const view = { path: "Bases/merge-root.base", view: "Rows", status: "unavailable", reason: "view-did-not-settle" };
  const report = compare(
    { ...capture, files: [], notes: {}, bases: [view] },
    { inventory: [], notes: {}, hasLinks: true, hasSelector: true, queries: [] },
  );
  assert.throws(() => verifyExceptions(report, []), /native-bases.*view-did-not-settle/u);
  verifyExceptions(report, [{
    kind: "unavailable", surface: "native-bases", scopes: ["Bases/merge-root.base#Rows"],
    reason: "view-did-not-settle", rationale: "A synthetic unavailable view tests the strict gate.",
  }]);
});

test("capture validation rejects missing per-note resolution data", () => {
  const incomplete = structuredClone(capture);
  delete incomplete.notes["Other.md"].resolved;
  assert.throws(() => validateCapture(incomplete), /missing link resolution data/u);
});

test("the native capture keeps a property named position", () => {
  assert.equal(capture.notes["Properties.md"].frontmatter.position, "center");
});


function headlessWithLinks(path, change = () => {}) {
  const note = capture.notes[path];
  const outgoing = [
    ...note.links.map((link) => ({ ...link, kind: "link" })),
    ...note.embeds.map((embed) => ({ ...embed, kind: "embed" })),
    ...note.frontmatterLinks.map((link) => ({ ...link, kind: "frontmatter", frontmatterKey: link.key })),
  ].map((ref) => ({ ...ref, linkText: ref.link }));
  change(outgoing);
  return {
    ...note,
    links: {
      ...projectReferences(outgoing), resolved: note.resolved, unresolved: note.unresolved,
      backlinks: Object.hasOwn(note.resolved, path) ? { [path]: note.resolved[path] } : {},
    },
  };
}

test("a wrong property alias fails the comparison", () => {
  const path = "Properties.md";
  assert.deepEqual(compareNote(path, headlessWithLinks(path)).mismatches, []);
  const actual = headlessWithLinks(path, (outgoing) => {
    const property = outgoing.find((ref) => ref.frontmatterKey === "items.1");
    assert.equal(property.displayText, "alias");
    property.displayText = "Other";
  });
  assert.deepEqual(compareNote(path, actual).mismatches.map(({ surface }) => surface), ["property-links"]);
});

test("a missing body alias fails the comparison", () => {
  const path = "Other.md";
  assert.deepEqual(compareNote(path, headlessWithLinks(path)).mismatches, []);
  const actual = headlessWithLinks(path, (outgoing) => {
    const body = outgoing.find((ref) => ref.original === "[[Target|Shown]]");
    assert.equal(body.displayText, "Shown");
    delete body.displayText;
  });
  assert.deepEqual(compareNote(path, actual).mismatches.map(({ surface }) => surface), ["body-links"]);
});

test("the standalone NFD file is served at the NFC path and only the NFC literal matches", () => {
  const raw = Object.keys(files).find((path) => path.startsWith("Unicode/Solo/"));
  const displayed = raw.normalize("NFC");
  assert.notEqual(displayed, raw);
  assert.ok(!Object.hasOwn(files, displayed), "The NFC display must have no second source file");
  assert.equal(capture.notes[displayed].frontmatter.spelling, "NFD-only");
  assert.equal(capture.notes[displayed].contentSha256, createHash("sha256").update(files[raw]).digest("hex"));
  for (const [id, paths] of [
    ["standalone-eq-nfd", []], ["standalone-eq-nfc", [displayed]],
    ["standalone-ne-nfd", [displayed]], ["standalone-ne-nfc", []],
  ]) {
    assert.deepEqual(capture.bases.find((base) => base.path === `Bases/${id}.base`), {
      path: `Bases/${id}.base`, view: "Rows", status: "observed", paths,
    });
  }
});

test("the accented rows retain the content of a filename containing NBSP", () => {
  const raw = Object.keys(files).find((path) => path.startsWith("Unicode/") && path.includes("\u00a0"));
  const displayed = raw.replace("\u00a0", " ");
  assert.equal(capture.notes[displayed].contentSha256, createHash("sha256").update(files[raw]).digest("hex"));
  const folder = capture.bases.find(({ path }) => path === "Bases/unicode-folder.base");
  const nbspLiteral = capture.bases.find(({ path }) => path === "Bases/unicode-nbsp-path.base");
  const spaceLiteral = capture.bases.find(({ path }) => path === "Bases/unicode-space-path.base");
  assert.equal(folder.status, "observed");
  assert.ok(folder.paths.includes(displayed));
  assert.equal(nbspLiteral.status, "observed");
  assert.deepEqual(nbspLiteral.paths, []);
  assert.equal(spaceLiteral.status, "observed");
  assert.deepEqual(spaceLiteral.paths, [displayed]);
});


test("the rename capture belongs to the fixed synthetic probe", () => {
  const probe = JSON.parse(readFileSync(new URL("./fixtures/rename-links-1.15.1.json", import.meta.url), "utf8"));
  const { from, to, dependent, before } = probe.rename;
  assert.deepEqual({ from, to, dependent }, renameProbe.rename);
  assert.equal(probe.corpusDigest, renameProbe.corpusDigest);
  assert.equal(before, renameProbe.files[dependent]);
  assert.equal(probe.obsidianVersion, capture.obsidianVersion);
  assert.ok(probe.rename.after.includes("[[Renamed#A#B]]"));
});

test("unavailable Bases row properties allow only the recorded refusal reason", () => {
  const expected = { kind: "unavailable", surface: "base-frontmatter", scopes: [null],
    reason: "base_query_requires_obsidian", rationale: "This runtime requires Desktop for persisted Bases." };
  const report = compare({ ...capture, files: [], notes: {}, bases: [] }, {
    inventory: [], notes: {}, hasLinks: true, hasSelector: true, basePropertiesUnavailable: true,
  });
  verifyExceptions(report, [expected]);
  assert.throws(() => verifyExceptions(report, []), /base_query_requires_obsidian/u);
});

test("the main replay rejects an exact exp report and names the missing row", async () => {
  const profile = JSON.parse(readFileSync(new URL("./fixtures/allowed-exceptions-identity.json", import.meta.url), "utf8"));
  const report = { mismatches: [], refusals: [], unavailable: [] };
  for (const { kind, surface, scopes, reason, headless } of profile) {
    for (const scope of scopes) {
      if (kind === "mismatch") report.mismatches.push({ surface, scope, headless });
      if (kind === "refusal") report.refusals.push({ surface, scope, reason });
      if (kind === "unavailable") report.unavailable.push({ surface, scope, reason });
    }
  }
  await verifyReplayProfile(report, "exp");
  await assert.rejects(verifyReplayProfile(report, "main"), /Oracle exception no longer matches: \["unavailable","link-index",null,"headless-link-index-absent"\]/u);
});

test("the native property rename capture covers exactly the synthetic probe", () => {
  const probe = JSON.parse(readFileSync(new URL("./fixtures/rename-property-links-1.15.1.json", import.meta.url), "utf8"));
  assert.equal(probe.corpusDigest, renamePropertyProbe.corpusDigest);
  assert.equal(probe.obsidianVersion, capture.obsidianVersion);
  for (const path of renamePropertyProbe.rename.dependents) {
    assert.equal(probe.rename.notes[path].before, renamePropertyProbe.files[path]);
  }
});
