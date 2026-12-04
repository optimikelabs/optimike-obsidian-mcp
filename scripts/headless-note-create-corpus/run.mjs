// Corpus runner for headless note creation (R2 proof-first witnesses).
//
// Usage:
//   node scripts/headless-note-create-corpus/run.mjs [options]
//
// Options:
//   --server-entry=<path>             Path to dist/index.js (default: repo dist/index.js)
//   --work-dir=<path>                 Directory for synthetic vaults & private state
//   --only=<id1,id2,...>              Run only matching witness IDs (substring or exact)
//   --cross-volume-state-dir=<path>   Optional real second-volume dir for W16
//   --json-out=<path>                 Write full structured JSON results

import assert from "node:assert/strict";
import {
  chmod,
  link,
  lstat,
  mkdir,
  readFile,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  connectServer,
  createSyntheticFixture,
  DEFAULT_SERVER_ENTRY,
  holdFileNoDeleteWindows,
  killWorkerPid,
  probeServerStartup,
  releasePauseMarker,
  resolveCrossVolumeTarget,
  sha256,
  waitForPauseMarker,
} from "./harness.mjs";

const WITNESS_CATALOG = JSON.parse(
  await readFile(
    fileURLToPath(new URL("./witnesses.json", import.meta.url)),
    "utf8",
  ),
);

function parseArgs(argv) {
  const opts = {
    serverEntry: DEFAULT_SERVER_ENTRY,
    workDir: process.env.HEADLESS_CORPUS_WORK_DIR
      ? path.resolve(process.env.HEADLESS_CORPUS_WORK_DIR)
      : path.join(os.tmpdir(), "optimike-r2-corpus"),
    only: null,
    crossVolumeStateDir: process.env.HEADLESS_CORPUS_CROSS_VOLUME_STATE_DIR || null,
    jsonOut: null,
  };
  for (const arg of argv) {
    if (arg.startsWith("--server-entry=")) opts.serverEntry = path.resolve(arg.slice("--server-entry=".length));
    else if (arg.startsWith("--work-dir=")) opts.workDir = path.resolve(arg.slice("--work-dir=".length));
    else if (arg.startsWith("--only=")) opts.only = arg.slice("--only=".length).split(",").map(s => s.trim()).filter(Boolean);
    else if (arg.startsWith("--cross-volume-state-dir=")) opts.crossVolumeStateDir = path.resolve(arg.slice("--cross-volume-state-dir=".length));
    else if (arg.startsWith("--json-out=")) opts.jsonOut = path.resolve(arg.slice("--json-out=".length));
  }
  return opts;
}

function assertNotCommitted(res, label) {
  if (!res.isError && res.body?.outcome === "committed") {
    throw new Error(`${label}: FORBIDDEN committed returned (${JSON.stringify(res.body)})`);
  }
}

function assertCommitted(res, label) {
  assert.equal(res.isError, false, `${label}: expected success, got error ${JSON.stringify(res.body)}`);
  assert.equal(res.body?.phase, "terminal", `${label}: expected phase=terminal, got ${JSON.stringify(res.body)}`);
  assert.equal(res.body?.outcome, "committed", `${label}: expected outcome=committed, got ${JSON.stringify(res.body)}`);
}

async function assertCleanPostState(fixture, allowedPrefixes = ["Agents"], opts = {}) {
  await fixture.verifySentinels();
  if (!opts.skipResidueCheck) {
    const residues = await fixture.findPrivateResidues(opts.stateDir ?? fixture.state);
    assert.equal(
      residues.length,
      0,
      `Private stage residue remained after status: ${residues.map(p => path.basename(p)).join(", ")}`,
    );
  }
  const audit = fixture.evaluateAudit(allowedPrefixes, false);
  if (audit.violations.length > 0) {
    const summary = audit.violations
      .slice(0, 5)
      .map(v => `${v.api}(${v.op}:${v.verdict.reason}:${v.target?.logical ?? v.dest?.logical ?? ""})`)
      .join("; ");
    throw new Error(`Vault syscall audit failed (${audit.violations.length} violation(s)): ${summary}`);
  }
  return audit;
}

async function runPausedApply(fixture, serverEntry, {
  relPath,
  content,
  idempotencyKey,
  point,
  action,
  kill = false,
  serverOverrides = {},
}) {
  const marker = path.join(fixture.root, `pause-${point}-${Date.now()}.marker`);
  const srv = await connectServer(fixture, serverEntry, {
    ...serverOverrides,
    env: {
      ...(serverOverrides.env ?? {}),
      OPTIMIKE_TEST_HEADLESS_PUBLISH_PAUSE: `${point}:${marker}`,
    },
  });
  try {
    const planned = await srv.planCreate(relPath, content, idempotencyKey);
    assert.equal(planned.isError, false, `planCreate(${relPath}) failed: ${JSON.stringify(planned.body)}`);
    assert.equal(planned.body.phase, "planned");
    const planRef = planned.body.planRef;

    const applyPromise = srv.applyCreate(planRef, idempotencyKey);
    let pid;
    try {
      pid = await waitForPauseMarker(marker, 15_000);
    } catch (waitErr) {
      // If apply already finished (e.g. refused before reaching the pause point), surface apply's result.
      const settled = await Promise.race([
        applyPromise.then(r => ({ done: true, res: r })),
        new Promise(r => setTimeout(() => r({ done: false }), 250)),
      ]);
      if (settled.done) {
        throw new Error(
          `Pause point "${point}" was never reached; apply finished with isError=${settled.res.isError} body=${JSON.stringify(settled.res.body)}`,
        );
      }
      throw waitErr;
    }

    let actionResult;
    if (kill) {
      killWorkerPid(pid);
      const applyRes = await applyPromise;
      await srv.close();
      if (action) actionResult = await action({ pid, planRef, applyRes });
      return { planRef, planned, applyRes, actionResult };
    } else {
      if (action) actionResult = await action({ pid, planRef });
      await releasePauseMarker(marker);
      const applyRes = await applyPromise;
      return { planRef, planned, applyRes, actionResult, srv };
    }
  } catch (err) {
    await releasePauseMarker(marker);
    await srv.close();
    throw err;
  }
}

async function runCrashWitness(fixture, serverEntry, point, expectCommittedAfterStatus) {
  const relPath = `Agents/Crash-${point}.md`;
  const content = `# Crash ${point}\r\n\r\nExact sealed bytes for ${point}.\r\n`;
  const key = `key-crash-${point}`;

  const { planRef } = await runPausedApply(fixture, serverEntry, {
    relPath,
    content,
    idempotencyKey: key,
    point,
    kill: true,
    action: async () => {
      // At crash time: NEVER a half-written note in the vault!
      const abs = path.join(fixture.vault, relPath);
      const st = await lstat(abs, { bigint: true }).catch(err => (err.code === "ENOENT" ? null : Promise.reject(err)));
      if (expectCommittedAfterStatus) {
        assert.ok(st && st.isFile(), `at ${point} crash, linked target should exist`);
        const onDisk = await readFile(abs, "utf8");
        assert.equal(onDisk, content, `at ${point} crash, target must never be half-written`);
        if (point === "publish_before_clear") {
          assert.equal(st.nlink, 2n, `at publish_before_clear crash, expected nlink=2 before private unlink (got ${st.nlink})`);
        }
      } else {
        assert.equal(st, null, `at ${point} crash (before link), target must NOT exist in vault`);
      }
    },
  });

  const fresh = await connectServer(fixture, serverEntry);
  try {
    const statusRes = await fresh.statusCreate(planRef);
    const abs = path.join(fixture.vault, relPath);
    const st = await lstat(abs, { bigint: true }).catch(err => (err.code === "ENOENT" ? null : Promise.reject(err)));

    if (expectCommittedAfterStatus) {
      assertCommitted(statusRes, `crash ${point} status`);
      assert.ok(st && st.isFile(), `crash ${point}: committed target missing`);
      assert.equal(await readFile(abs, "utf8"), content, `crash ${point}: committed bytes mismatch`);
      assert.equal(st.nlink, 1n, `crash ${point}: target stuck at nlink=${st.nlink} (expected 1)`);
    } else {
      assertNotCommitted(statusRes, `crash ${point} status`);
      assert.equal(st, null, `crash ${point}: target unexpectedly appeared in vault`);
    }
    const audit = await assertCleanPostState(fixture);
    return `status=${statusRes.body?.outcome ?? "error"}, vaultLinks=${audit.allowedVaultEvents.length}`;
  } finally {
    await fresh.close();
  }
}

const RUNNERS = {
  async W01_nominal_create_and_audit(fixture, ctx) {
    const rel = "Agents/Nominal.md";
    const content = "# Nominal\r\n\r\nCafé — exact CRLF bytes.\r\n";
    const key = "w01-nominal";
    const srv = await connectServer(fixture, ctx.serverEntry);
    try {
      const plan = await srv.planCreate(rel, content, key);
      assert.equal(plan.isError, false, JSON.stringify(plan.body));
      assert.equal(plan.body.phase, "planned");
      assert.equal(plan.body.applyAllowed, true);
      assert.equal(plan.body.expectedContentSha256, sha256(Buffer.from(content, "utf8")));
      // Vault must still be unchanged after plan
      const beforeApply = await lstat(path.join(fixture.vault, rel)).catch(() => null);
      assert.equal(beforeApply, null, "plan must not write to the vault");

      const applied = await srv.applyCreate(plan.body.planRef, key);
      assertCommitted(applied, "W01 apply");
      assert.equal(applied.body.postflight, "verified");

      const status = await srv.statusCreate(plan.body.planRef);
      assertCommitted(status, "W01 status");

      const abs = path.join(fixture.vault, rel);
      const st = await lstat(abs, { bigint: true });
      assert.equal(await readFile(abs, "utf8"), content);
      assert.equal(st.nlink, 1n);

      const audit = await assertCleanPostState(fixture);
      assert.equal(audit.allowedVaultEvents.length, 1, `expected exactly 1 link into vault, got ${audit.allowedVaultEvents.length}`);
      return `committed, nlink=1, allowedVaultLinks=${audit.allowedVaultEvents.length}, auditViolations=0`;
    } finally {
      await srv.close();
    }
  },

  async W02_prefix_scope_and_missing_parent(fixture, ctx) {
    const srv = await connectServer(fixture, ctx.serverEntry);
    try {
      const forbiddenPaths = [
        ["outside_prefix", "Human/Forbidden.md"],
        ["sibling_prefix", "AgentsOther/Forbidden.md"],
        ["path_traversal", "Agents/../Human/Escape.md"],
        ["missing_parent", "Agents/MissingSub/Note.md"],
      ];
      for (const [label, target] of forbiddenPaths) {
        const res = await srv.planCreate(target, "Should fail.\n", `w02-${label}`);
        assert.equal(res.isError, true, `${label}: expected plan refusal, got ${JSON.stringify(res.body)}`);
      }
      // Edit families must not be callable in create-only session
      const tools = await srv.listToolNames();
      for (const editTool of [
        "obsidian_note_replace_plan",
        "obsidian_note_replace_apply",
        "obsidian_text_patch_plan",
        "obsidian_frontmatter_patch_plan",
      ]) {
        assert.equal(tools.has(editTool), false, `create-only session must not expose ${editTool}`);
      }
    } finally {
      await srv.close();
    }

    // Empty allowed prefixes must deny creation
    const emptySrv = await connectServer(fixture, ctx.serverEntry, {
      env: { OBSIDIAN_HEADLESS_MARKDOWN_APPLY_ALLOWED_PATH_PREFIXES: "" },
    });
    try {
      const res = await emptySrv.planCreate("Agents/DeniedEmpty.md", "No grant.\n", "w02-empty-grant");
      assert.equal(res.isError, true, `empty prefix grant must refuse creation, got ${JSON.stringify(res.body)}`);
    } finally {
      await emptySrv.close();
    }

    // Missing parent dir must never have been created
    assert.equal(await lstat(path.join(fixture.vault, "Agents/MissingSub")).catch(() => null), null);
    await assertCleanPostState(fixture);
    return "all forbidden paths, missing parent, empty grant, and edit tools refused; 0 mkdir";
  },

  async W03_exclusive_existing_target_at_plan(fixture, ctx) {
    await fixture.addForeignFile("Agents/PreExisting.md", "Third-party bytes.\n");
    const srv = await connectServer(fixture, ctx.serverEntry);
    try {
      const res = await srv.planCreate("Agents/PreExisting.md", "Overwrite attempt.\n", "w03-existing");
      assert.equal(res.isError, true, `existing note must be refused at plan, got ${JSON.stringify(res.body)}`);
      await assertCleanPostState(fixture);
      return "refused at plan; third-party note untouched";
    } finally {
      await srv.close();
    }
  },

  async W04_concurrent_create_same_target(fixture, ctx) {
    const rel = "Agents/ConcurrentSame.md";
    const contentA = "Winner candidate A.\n";
    const contentB = "Winner candidate B (distinct).\n";
    const s1 = await connectServer(fixture, ctx.serverEntry);
    const s2 = await connectServer(fixture, ctx.serverEntry);
    try {
      const p1 = await s1.planCreate(rel, contentA, "w04-a");
      const p2 = await s2.planCreate(rel, contentB, "w04-b");
      assert.equal(p1.isError, false, JSON.stringify(p1.body));
      assert.equal(p2.isError, false, JSON.stringify(p2.body));

      const [a1, a2] = await Promise.all([
        s1.applyCreate(p1.body.planRef, "w04-a"),
        s2.applyCreate(p2.body.planRef, "w04-b"),
      ]);

      const committed = [a1, a2].filter(r => !r.isError && r.body?.outcome === "committed");
      assert.equal(committed.length, 1, `expected exactly 1 committed winner, got a1=${JSON.stringify(a1.body)}, a2=${JSON.stringify(a2.body)}`);

      const winnerContent = committed[0] === a1 ? contentA : contentB;
      const abs = path.join(fixture.vault, rel);
      const st = await lstat(abs, { bigint: true });
      assert.equal(await readFile(abs, "utf8"), winnerContent);
      assert.equal(st.nlink, 1n);

      await assertCleanPostState(fixture);
      return "1 committed, 1 refused/conflict, winner bytes intact, nlink=1";
    } finally {
      await s1.close();
      await s2.close();
    }
  },

  async W05_eexist_at_link_no_private_residue(fixture, ctx) {
    const rel = "Agents/EexistRace.md";
    const foreignContent = "FOREIGN_EEXIST_BYTES\n";
    const { planRef, applyRes, srv } = await runPausedApply(fixture, ctx.serverEntry, {
      relPath: rel,
      content: "MCP_NOTE_BYTES\n",
      idempotencyKey: "w05-eexist",
      point: "before_exchange",
      action: async () => {
        await fixture.addForeignFile(rel, foreignContent);
      },
    });
    try {
      assertNotCommitted(applyRes, "W05 apply");
      const statusRes = await srv.statusCreate(planRef);
      assertNotCommitted(statusRes, "W05 status");
      await assertCleanPostState(fixture);
      return `apply=${applyRes.isError ? "error" : applyRes.body?.outcome}, foreign intact, 0 private residue`;
    } finally {
      await srv.close();
    }
  },

  async W06_third_party_identical_bytes_not_committed(fixture, ctx) {
    const rel = "Agents/SameBytesForeign.md";
    const sealed = "# Identical Bytes\nWritten by a third party, different inode.\n";
    const { planRef } = await runPausedApply(fixture, ctx.serverEntry, {
      relPath: rel,
      content: sealed,
      idempotencyKey: "w06-same-bytes",
      point: "before_exchange",
      kill: true,
      action: async () => {
        await fixture.addForeignFile(rel, sealed);
      },
    });

    const fresh = await connectServer(fixture, ctx.serverEntry);
    try {
      const statusRes = await fresh.statusCreate(planRef);
      assertNotCommitted(statusRes, "W06 status (identical third-party bytes)");
      await assertCleanPostState(fixture);
      return `status=${statusRes.body?.outcome ?? "error"} (not committed despite identical bytes)`;
    } finally {
      await fresh.close();
    }
  },

  async W07a_case_collision_preexisting(fixture, ctx) {
    await fixture.addForeignFile("Agents/CasePre.md", "Original case file.\n");
    const srv = await connectServer(fixture, ctx.serverEntry);
    try {
      const res = await srv.planCreate("Agents/casepre.md", "Lowercase collision.\n", "w07a-case-pre");
      assert.equal(res.isError, true, `preexisting case collision must be refused at plan, got ${JSON.stringify(res.body)}`);
      await assertCleanPostState(fixture);
      return "refused at plan; original untouched";
    } finally {
      await srv.close();
    }
  },

  async W07b_case_collision_concurrent_before_link(fixture, ctx) {
    const rel = "Agents/CaseRace.md";
    const sibling = "Agents/caserace.md";
    const { planRef, applyRes, srv } = await runPausedApply(fixture, ctx.serverEntry, {
      relPath: rel,
      content: "MCP CaseRace.\n",
      idempotencyKey: "w07b-case-race",
      point: "before_exchange",
      action: async () => {
        await fixture.addForeignFile(sibling, "Foreign lowercase sibling.\n");
      },
    });
    try {
      assertNotCommitted(applyRes, "W07b apply (concurrent case collision)");
      const statusRes = await srv.statusCreate(planRef);
      assertNotCommitted(statusRes, "W07b status (concurrent case collision)");
      await assertCleanPostState(fixture);
      return `apply=${applyRes.isError ? "error" : applyRes.body?.outcome}, foreign intact, not committed`;
    } finally {
      await srv.close();
    }
  },

  async W08a_unicode_nfc_nfd_preexisting(fixture, ctx) {
    const nfd = "Agents/cafe\u0301-pre.md";
    const nfc = "Agents/caf\u00e9-pre.md";
    await fixture.addForeignFile(nfd, "Preexisting NFD bytes.\n");
    const srv = await connectServer(fixture, ctx.serverEntry);
    try {
      const res = await srv.planCreate(nfc, "NFC attempt.\n", "w08a-nfc-pre");
      assert.equal(res.isError, true, `preexisting NFD collision must be refused at plan, got ${JSON.stringify(res.body)}`);
      await assertCleanPostState(fixture);
      return "refused at plan; NFD untouched";
    } finally {
      await srv.close();
    }
  },

  async W08b_unicode_nfc_nfd_concurrent_before_link(fixture, ctx) {
    const nfc = "Agents/caf\u00e9-race.md";
    const nfd = "Agents/cafe\u0301-race.md";
    const { planRef, applyRes, srv } = await runPausedApply(fixture, ctx.serverEntry, {
      relPath: nfc,
      content: "NFC note.\n",
      idempotencyKey: "w08b-nfc-race",
      point: "before_exchange",
      action: async () => {
        await fixture.addForeignFile(nfd, "Foreign NFD sibling.\n");
      },
    });
    try {
      assertNotCommitted(applyRes, "W08b apply (concurrent NFC/NFD collision)");
      const statusRes = await srv.statusCreate(planRef);
      assertNotCommitted(statusRes, "W08b status (concurrent NFC/NFD collision)");
      await assertCleanPostState(fixture);
      return `apply=${applyRes.isError ? "error" : applyRes.body?.outcome}, NFD intact, not committed`;
    } finally {
      await srv.close();
    }
  },

  async W09a_permissions_readonly_vault_dir(fixture, ctx) {
    if (process.platform === "win32") {
      return { skipped: true, detail: "POSIX 0555 directory write-deny not enforced by NTFS mode bits" };
    }
    const roDir = path.join(fixture.vault, "Agents", "ReadOnlySub");
    await mkdir(roDir, { recursive: true });
    const rel = "Agents/ReadOnlySub/Note.md";
    const srv = await connectServer(fixture, ctx.serverEntry);
    try {
      const plan = await srv.planCreate(rel, "Cannot link into 0555.\n", "w09a-ro");
      assert.equal(plan.isError, false, JSON.stringify(plan.body));
      await chmod(roDir, 0o555);
      const applied = await srv.applyCreate(plan.body.planRef, "w09a-ro");
      assertNotCommitted(applied, "W09a apply in 0555 dir");
      assert.equal(await lstat(path.join(fixture.vault, rel)).catch(() => null), null);
      const status = await srv.statusCreate(plan.body.planRef);
      assertNotCommitted(status, "W09a status");
      await chmod(roDir, 0o755);
      await assertCleanPostState(fixture);
      return "refused cleanly in 0555 vault dir; 0 private residue";
    } finally {
      await chmod(roDir, 0o755).catch(() => {});
      await srv.close();
    }
  },

  async W09b_permissions_transient_private_cleanup(fixture, ctx) {
    const rel = "Agents/TransientPrivCleanup.md";
    const content = "# Transient private cleanup\nMust not commit while nlink=2.\n";
    let privFile;
    let privDir;
    const { planRef } = await runPausedApply(fixture, ctx.serverEntry, {
      relPath: rel,
      content,
      idempotencyKey: "w09b-priv-cleanup",
      point: "publish_before_clear",
      kill: true,
      action: async () => {
        const residues = await fixture.findPrivateResidues();
        assert.ok(residues.length >= 1, "expected private stage file to exist at publish_before_clear");
        privFile = residues[0];
        privDir = path.dirname(privFile);
        const st = await lstat(path.join(fixture.vault, rel), { bigint: true });
        assert.equal(st.nlink, 2n, `expected nlink=2 at crash, got ${st.nlink}`);
      },
    });

    // Block private file deletion transiently
    let winLock = null;
    if (process.platform === "win32") {
      winLock = await holdFileNoDeleteWindows(privFile);
    } else {
      await chmod(privDir, 0o555);
    }

    const s1 = await connectServer(fixture, ctx.serverEntry);
    try {
      const blockedStatus = await s1.statusCreate(planRef);
      assertNotCommitted(blockedStatus, "W09b status while private cleanup blocked");
      const stStill2 = await lstat(path.join(fixture.vault, rel), { bigint: true });
      assert.equal(stStill2.nlink, 2n, "while cleanup blocked, target still has nlink=2");
    } finally {
      await s1.close();
      if (winLock) await winLock.release();
      else await chmod(privDir, 0o700);
    }

    // Now unblock and call status again -> must finish cleanup and commit cleanly
    const s2 = await connectServer(fixture, ctx.serverEntry);
    try {
      const finalStatus = await s2.statusCreate(planRef);
      assertCommitted(finalStatus, "W09b status after unblocking private cleanup");
      const abs = path.join(fixture.vault, rel);
      const stFinal = await lstat(abs, { bigint: true });
      assert.equal(await readFile(abs, "utf8"), content);
      assert.equal(stFinal.nlink, 1n, `expected nlink=1 after recovery cleanup, got ${stFinal.nlink}`);
      await assertCleanPostState(fixture);
      return "not committed while blocked, then committed with nlink=1 and 0 residue";
    } finally {
      await s2.close();
    }
  },

  async W10a_preexisting_link_or_junction_refused(fixture, ctx) {
    const outsideDir = path.join(fixture.root, "outside-target");
    await mkdir(outsideDir, { recursive: true });
    const linkPath = path.join(fixture.vault, "Agents", "LinkOut");
    await symlink(outsideDir, linkPath, process.platform === "win32" ? "junction" : "dir");

    const srv = await connectServer(fixture, ctx.serverEntry);
    try {
      const res = await srv.planCreate("Agents/LinkOut/Escape.md", "Must not escape.\n", "w10a-link");
      assert.equal(res.isError, true, `preexisting link/junction must be refused at plan, got ${JSON.stringify(res.body)}`);
      assert.equal(await lstat(path.join(outsideDir, "Escape.md")).catch(() => null), null);
      await assertCleanPostState(fixture);
      return "preexisting symlink/junction refused; 0 files outside vault";
    } finally {
      await srv.close();
    }
  },

  async W10b_directory_moved_before_link(fixture, ctx) {
    await mkdir(path.join(fixture.vault, "Agents", "MoveBefore"), { recursive: true });
    const rel = "Agents/MoveBefore/Note.md";
    const { planRef, applyRes, srv } = await runPausedApply(fixture, ctx.serverEntry, {
      relPath: rel,
      content: "Moved before link.\n",
      idempotencyKey: "w10b-move-before",
      point: "before_exchange",
      action: async () => {
        await rename(
          path.join(fixture.vault, "Agents", "MoveBefore"),
          path.join(fixture.vault, "Human", "MoveBefore"),
        );
      },
    });
    try {
      assertNotCommitted(applyRes, "W10b apply");
      const statusRes = await srv.statusCreate(planRef);
      assertNotCommitted(statusRes, "W10b status");
      assert.equal(await lstat(path.join(fixture.vault, "Human", "MoveBefore", "Note.md")).catch(() => null), null);
      await assertCleanPostState(fixture);
      return "not committed; no note created outside scope; 0 residue";
    } finally {
      await srv.close();
    }
  },

  async W10c_directory_moved_after_link(fixture, ctx) {
    await mkdir(path.join(fixture.vault, "Agents", "MoveAfter"), { recursive: true });
    const rel = "Agents/MoveAfter/Note.md";
    const content = "# Moved After Link\nStay intact.\n";
    const { planRef, applyRes, srv } = await runPausedApply(fixture, ctx.serverEntry, {
      relPath: rel,
      content,
      idempotencyKey: "w10c-move-after",
      point: "after_exchange",
      action: async () => {
        await rename(
          path.join(fixture.vault, "Agents", "MoveAfter"),
          path.join(fixture.vault, "Human", "MoveAfter"),
        );
      },
    });
    try {
      assertNotCommitted(applyRes, "W10c apply");
      const statusRes = await srv.statusCreate(planRef);
      assertNotCommitted(statusRes, "W10c status");
      const movedAbs = path.join(fixture.vault, "Human", "MoveAfter", "Note.md");
      const st = await lstat(movedAbs, { bigint: true });
      assert.equal(await readFile(movedAbs, "utf8"), content, "moved note bytes must remain intact");
      assert.equal(st.nlink, 1n, `moved note should have nlink=1 after private cleanup, got ${st.nlink}`);
      await assertCleanPostState(fixture);
      return `not committed (apply=${applyRes.body?.outcome ?? "err"}, status=${statusRes.body?.outcome ?? "err"}); moved note intact, nlink=1`;
    } finally {
      await srv.close();
    }
  },

  async W11a_inplace_rewrite_during_nlink2_live(fixture, ctx) {
    const rel = "Agents/RewriteLive.md";
    const sealed = "SEALED_BYTES_EXACT_LENGTH_0001\n";
    const foreign = "SYNC_CORRUPTED_SAME_LEN_999999\n";
    assert.equal(Buffer.byteLength(sealed), Buffer.byteLength(foreign));

    let inoBefore;
    const { planRef, applyRes, srv } = await runPausedApply(fixture, ctx.serverEntry, {
      relPath: rel,
      content: sealed,
      idempotencyKey: "w11a-rewrite-live",
      point: "after_exchange",
      action: async () => {
        const abs = path.join(fixture.vault, rel);
        const st1 = await lstat(abs, { bigint: true });
        inoBefore = st1.ino;
        assert.equal(st1.nlink, 2n);
        // Rewrite in place (O_WRONLY | O_TRUNC), preserving inode & byte size
        await writeFile(abs, foreign, "utf8");
        const st2 = await lstat(abs, { bigint: true });
        assert.equal(st2.ino, inoBefore, "in-place rewrite must keep same inode");
      },
    });
    try {
      assertNotCommitted(applyRes, "W11a apply (in-place rewrite during nlink=2)");
      const statusRes = await srv.statusCreate(planRef);
      assertNotCommitted(statusRes, "W11a status (in-place rewrite during nlink=2)");
      const abs = path.join(fixture.vault, rel);
      assert.equal(await readFile(abs, "utf8"), foreign, "rewritten third-party bytes must be preserved");
      const stFinal = await lstat(abs, { bigint: true });
      assert.equal(stFinal.nlink, 1n, `expected nlink=1 after private cleanup, got ${stFinal.nlink}`);
      await assertCleanPostState(fixture);
      return `not committed (apply=${applyRes.body?.outcome ?? "err"}), foreign bytes intact, nlink=1`;
    } finally {
      await srv.close();
    }
  },

  async W11b_inplace_rewrite_during_nlink2_after_crash(fixture, ctx) {
    const rel = "Agents/RewriteCrash.md";
    const sealed = "SEALED_BYTES_EXACT_LENGTH_0002\n";
    const foreign = "SYNC_CORRUPTED_SAME_LEN_888888\n";
    assert.equal(Buffer.byteLength(sealed), Buffer.byteLength(foreign));

    const { planRef } = await runPausedApply(fixture, ctx.serverEntry, {
      relPath: rel,
      content: sealed,
      idempotencyKey: "w11b-rewrite-crash",
      point: "after_exchange",
      kill: true,
      action: async () => {
        const abs = path.join(fixture.vault, rel);
        const st1 = await lstat(abs, { bigint: true });
        assert.equal(st1.nlink, 2n);
        await writeFile(abs, foreign, "utf8");
        const st2 = await lstat(abs, { bigint: true });
        assert.equal(st2.ino, st1.ino);
      },
    });

    const fresh = await connectServer(fixture, ctx.serverEntry);
    try {
      const statusRes = await fresh.statusCreate(planRef);
      assertNotCommitted(statusRes, "W11b status (crash + in-place rewrite)");
      const abs = path.join(fixture.vault, rel);
      assert.equal(await readFile(abs, "utf8"), foreign, "rewritten third-party bytes must be preserved");
      const stFinal = await lstat(abs, { bigint: true });
      assert.equal(stFinal.nlink, 1n, `expected nlink=1 after private cleanup, got ${stFinal.nlink}`);
      await assertCleanPostState(fixture);
      return `not committed (status=${statusRes.body?.outcome ?? "err"}), foreign bytes intact, nlink=1`;
    } finally {
      await fresh.close();
    }
  },

  W12_1_crash_before_intent: (f, c) => runCrashWitness(f, c.serverEntry, "before_intent", false),
  W12_2_crash_after_intent: (f, c) => runCrashWitness(f, c.serverEntry, "after_intent", false),
  W12_3_crash_stage_written: (f, c) => runCrashWitness(f, c.serverEntry, "stage_written", false),
  W12_4_crash_before_exchange: (f, c) => runCrashWitness(f, c.serverEntry, "before_exchange", false),
  W12_5_crash_after_exchange: (f, c) => runCrashWitness(f, c.serverEntry, "after_exchange", true),

  async W12_5b_crash_after_exchange_target_deleted(fixture, ctx) {
    const rel = "Agents/CrashDeleted.md";
    const content = "# Deleted after link\nMust not resurrect.\n";
    const key = "w12-5b-deleted";
    const { planRef } = await runPausedApply(fixture, ctx.serverEntry, {
      relPath: rel,
      content,
      idempotencyKey: key,
      point: "after_exchange",
      kill: true,
      action: async () => {
        await unlink(path.join(fixture.vault, rel));
      },
    });

    const fresh = await connectServer(fixture, ctx.serverEntry);
    try {
      const statusRes = await fresh.statusCreate(planRef);
      assertNotCommitted(statusRes, "W12_5b status");
      assert.equal(await lstat(path.join(fixture.vault, rel)).catch(() => null), null);

      // Replaying apply with the same planRef + idempotencyKey MUST NOT resurrect the deleted note
      const replay = await fresh.applyCreate(planRef, key);
      assertNotCommitted(replay, "W12_5b replay apply");
      assert.equal(
        await lstat(path.join(fixture.vault, rel)).catch(() => null),
        null,
        "replaying same planRef/idempotencyKey must not recreate a deleted note",
      );
      await assertCleanPostState(fixture);
      return `status=${statusRes.body?.outcome ?? "err"}, replay did not resurrect deleted note, 0 residue`;
    } finally {
      await fresh.close();
    }
  },

  W12_6_crash_publish_before_clear: (f, c) => runCrashWitness(f, c.serverEntry, "publish_before_clear", true),
  W12_7_crash_after_receipt: (f, c) => runCrashWitness(f, c.serverEntry, "after_receipt", true),

  async W13a_private_file_missing_after_link_intact_target(fixture, ctx) {
    const rel = "Agents/PrivMissingIntact.md";
    const content = "# Private Missing Intact\nTarget survives.\n";
    const { planRef } = await runPausedApply(fixture, ctx.serverEntry, {
      relPath: rel,
      content,
      idempotencyKey: "w13a-priv-missing",
      point: "after_exchange",
      kill: true,
      action: async () => {
        const residues = await fixture.findPrivateResidues();
        assert.ok(residues.length >= 1, "expected private stage file at after_exchange");
        for (const f of residues) await unlink(f);
      },
    });

    const fresh = await connectServer(fixture, ctx.serverEntry);
    try {
      const statusRes = await fresh.statusCreate(planRef);
      assert.equal(statusRes.isError, false, `status must handle missing private stage cleanly, got ${JSON.stringify(statusRes.body)}`);
      assert.equal(await readFile(path.join(fixture.vault, rel), "utf8"), content);
      // Vault must NOT be stuck: a follow-up create must succeed
      const p2 = await fresh.planCreate("Agents/FollowUpAfterW13a.md", "Follow-up ok.\n", "w13a-followup");
      assert.equal(p2.isError, false, JSON.stringify(p2.body));
      const a2 = await fresh.applyCreate(p2.body.planRef, "w13a-followup");
      assertCommitted(a2, "W13a follow-up create");
      await assertCleanPostState(fixture);
      return `status=${statusRes.body?.outcome}, follow-up create committed, 0 residue`;
    } finally {
      await fresh.close();
    }
  },

  async W13b_private_file_missing_after_link_foreign_target(fixture, ctx) {
    const rel = "Agents/PrivMissingForeign.md";
    const sealed = "# Private Missing Sealed\n";
    const foreign = "# Replaced By Third Party\n";
    const { planRef } = await runPausedApply(fixture, ctx.serverEntry, {
      relPath: rel,
      content: sealed,
      idempotencyKey: "w13b-priv-missing-foreign",
      point: "after_exchange",
      kill: true,
      action: async () => {
        const residues = await fixture.findPrivateResidues();
        for (const f of residues) await unlink(f);
        await unlink(path.join(fixture.vault, rel));
        await fixture.addForeignFile(rel, foreign);
      },
    });

    const fresh = await connectServer(fixture, ctx.serverEntry);
    try {
      const statusRes = await fresh.statusCreate(planRef);
      assertNotCommitted(statusRes, "W13b status (missing private stage + foreign target)");
      await assertCleanPostState(fixture);
      return `status=${statusRes.body?.outcome ?? "err"} (not committed), foreign file intact`;
    } finally {
      await fresh.close();
    }
  },

  async W14a_note_moved_alone_after_link_live(fixture, ctx) {
    const rel = "Agents/MoveAloneLive.md";
    const movedAbs = path.join(fixture.vault, "Human", "MoveAloneLive.md");
    const content = "# Moved Alone Live\nDirectory chain unchanged.\n";
    const { planRef, applyRes, srv } = await runPausedApply(fixture, ctx.serverEntry, {
      relPath: rel,
      content,
      idempotencyKey: "w14a-move-alone-live",
      point: "after_exchange",
      action: async () => {
        await rename(path.join(fixture.vault, rel), movedAbs);
      },
    });
    try {
      assertNotCommitted(applyRes, "W14a apply (note moved alone)");
      const statusRes = await srv.statusCreate(planRef);
      assertNotCommitted(statusRes, "W14a status (note moved alone)");
      const st = await lstat(movedAbs, { bigint: true });
      assert.equal(await readFile(movedAbs, "utf8"), content);
      assert.equal(st.nlink, 1n, `expected nlink=1 after private cleanup, got ${st.nlink}`);
      await assertCleanPostState(fixture);
      return `not committed (apply=${applyRes.body?.outcome ?? "err"}), moved note intact, nlink=1`;
    } finally {
      await srv.close();
    }
  },

  async W14b_note_moved_alone_after_link_crash(fixture, ctx) {
    const rel = "Agents/MoveAloneCrash.md";
    const movedAbs = path.join(fixture.vault, "Human", "MoveAloneCrash.md");
    const content = "# Moved Alone Crash\nDirectory chain unchanged.\n";
    const { planRef } = await runPausedApply(fixture, ctx.serverEntry, {
      relPath: rel,
      content,
      idempotencyKey: "w14b-move-alone-crash",
      point: "after_exchange",
      kill: true,
      action: async () => {
        await rename(path.join(fixture.vault, rel), movedAbs);
      },
    });

    const fresh = await connectServer(fixture, ctx.serverEntry);
    try {
      const statusRes = await fresh.statusCreate(planRef);
      assertNotCommitted(statusRes, "W14b status (note moved alone after crash)");
      const st = await lstat(movedAbs, { bigint: true });
      assert.equal(await readFile(movedAbs, "utf8"), content);
      assert.equal(st.nlink, 1n, `expected nlink=1 after private cleanup, got ${st.nlink}`);
      await assertCleanPostState(fixture);
      return `not committed (status=${statusRes.body?.outcome ?? "err"}), moved note intact, nlink=1`;
    } finally {
      await fresh.close();
    }
  },

  async W15_nlink_ge_2_external_hardlink(fixture, ctx) {
    const rel = "Agents/ExtraHardlink.md";
    const content = "# External Hardlinks\nnlink reaches 3 before cleanup.\n";
    const backup1 = path.join(fixture.vault, "Human", "Backup1.md");
    const backup2 = path.join(fixture.vault, "Human", "Backup2.md");

    const { planRef } = await runPausedApply(fixture, ctx.serverEntry, {
      relPath: rel,
      content,
      idempotencyKey: "w15-nlink-3",
      point: "after_exchange",
      kill: true,
      action: async () => {
        const abs = path.join(fixture.vault, rel);
        await link(abs, backup1);
        await link(abs, backup2);
        await unlink(abs);
        // Now private stage + backup1 + backup2 share the inode -> nlink === 3 (> 2)!
        const st = await lstat(backup1, { bigint: true });
        assert.equal(st.nlink, 3n, `expected nlink=3 before status, got ${st.nlink}`);
      },
    });

    const fresh = await connectServer(fixture, ctx.serverEntry);
    try {
      const statusRes = await fresh.statusCreate(planRef);
      assertNotCommitted(statusRes, "W15 status (nlink >= 2, target absent)");
      // Must NOT claim the note was never published (not_published / publication_not_started)
      const reason = statusRes.body?.refusal?.reasonCode ?? "";
      assert.notEqual(reason, "publication_not_started", "nlink=3 must not be classified as never published");
      assert.notEqual(reason, "not_published", "nlink=3 must not be classified as never published");
      const st1 = await lstat(backup1, { bigint: true });
      const st2 = await lstat(backup2, { bigint: true });
      assert.equal(await readFile(backup1, "utf8"), content);
      assert.equal(st1.ino, st2.ino);
      assert.equal(st1.nlink, 2n, `expected external links to remain at nlink=2 after private unlink, got ${st1.nlink}`);
      await assertCleanPostState(fixture);
      return `not committed (outcome=${statusRes.body?.outcome}, reason=${reason}), external links intact (nlink=2), 0 residue`;
    } finally {
      await fresh.close();
    }
  },

  async W16_private_dir_other_volume_refused_startup(fixture, ctx) {
    const xdev = await resolveCrossVolumeTarget(ctx.workDir, ctx.crossVolumeStateDir);
    try {
      const overrides = {
        stateDir: xdev.stateDir,
        env: xdev.fakeXdevDir ? { OBSIDIAN_VAULT_FS_AUDIT_FAKE_XDEV_DIR: xdev.fakeXdevDir } : {},
      };
      const probe = await probeServerStartup(fixture, ctx.serverEntry, overrides, 15_000);
      if (probe.exited && probe.code !== 0) {
        await assertCleanPostState(fixture, ["Agents"], { stateDir: xdev.stateDir });
        return `refused cleanly at startup (exit=${probe.code}, mode=${xdev.mode})`;
      }

      // If startup did NOT refuse, check what happens on plan/apply so we can report the exact defect!
      const srv = await connectServer(fixture, ctx.serverEntry, overrides);
      let detail = "";
      try {
        const plan = await srv.planCreate("Agents/CrossVol.md", "Cross volume.\n", "w16-xdev");
        if (plan.isError) {
          detail = `startup accepted, plan refused (${plan.body?.error?.details?.reasonCode ?? plan.rawText})`;
        } else {
          const applied = await srv.applyCreate(plan.body.planRef, "w16-xdev");
          detail = `startup accepted, plan accepted, apply=${applied.isError ? "error:" + (applied.body?.error?.details?.reasonCode ?? applied.rawText) : applied.body?.outcome}`;
        }
      } finally {
        await srv.close();
      }
      throw new Error(`Expected clean startup refusal for cross-volume private dir (${xdev.mode}), but ${detail}`);
    } finally {
      await xdev.cleanup();
    }
  },

  async W17_two_instances_different_state_dirs(fixture, ctx) {
    const stateA = path.join(fixture.root, "state-A");
    const stateB = path.join(fixture.root, "state-B");
    await mkdir(stateA, { recursive: true });
    await mkdir(stateB, { recursive: true });

    const marker = path.join(fixture.root, "pause-w17.marker");
    const s1 = await connectServer(fixture, ctx.serverEntry, {
      stateDir: stateA,
      env: { OPTIMIKE_TEST_HEADLESS_PUBLISH_PAUSE: `before_exchange:${marker}` },
    });
    const s2 = await connectServer(fixture, ctx.serverEntry, {
      stateDir: stateB,
    });
    try {
      const p1 = await s1.planCreate("Agents/Instance1.md", "From instance 1.\n", "w17-1");
      assert.equal(p1.isError, false, JSON.stringify(p1.body));
      const a1Promise = s1.applyCreate(p1.body.planRef, "w17-1");
      await waitForPauseMarker(marker, 15_000);

      // Instance 1 is now holding the vault write lock at before_exchange.
      // Instance 2 (different state dir, same vault) tries to plan + apply concurrently.
      const p2 = await s2.planCreate("Agents/Instance2.md", "From instance 2.\n", "w17-2");
      let inst2CommittedWhileInst1Paused = false;
      let a2Promise = null;
      if (!p2.isError) {
        a2Promise = s2.applyCreate(p2.body.planRef, "w17-2");
        // Give Instance 2 up to 1.5s to see if it completes concurrently while Instance 1 is paused!
        const race = await Promise.race([
          a2Promise.then(r => ({ done: true, res: r })),
          new Promise(r => setTimeout(() => r({ done: false }), 1500)),
        ]);
        if (race.done && !race.res.isError && race.res.body?.outcome === "committed") {
          inst2CommittedWhileInst1Paused = true;
        }
      }

      // Release Instance 1 so everything settles cleanly before asserting.
      await releasePauseMarker(marker);
      const a1 = await a1Promise;
      const a2 = a2Promise ? await a2Promise : null;

      assert.equal(
        inst2CommittedWhileInst1Paused,
        false,
        `Instance 2 (state-B) committed concurrently while Instance 1 (state-A) held the vault lock! a1=${JSON.stringify(a1.body)}, a2=${JSON.stringify(a2?.body)}`,
      );
      await assertCleanPostState(fixture, ["Agents"], { stateDir: stateA });
      await assertCleanPostState(fixture, ["Agents"], { stateDir: stateB });
      return "Instance 2 did not bypass Instance 1 vault lock";
    } finally {
      await releasePauseMarker(marker);
      await s1.close();
      await s2.close();
    }
  },

  async W18_long_path_deep_subdir(fixture, ctx) {
    // Build nested dirs under Agents/ so the final path exceeds 260 characters.
    const segments = [];
    let current = path.join(fixture.vault, "Agents");
    let i = 0;
    while (path.join(current, "LongPathNote.md").length <= 275 && i < 12) {
      const seg = `deep-segment-${String(i).padStart(2, "0")}-abcdefghijklmnop`;
      segments.push(seg);
      current = path.join(current, seg);
      i++;
    }
    await mkdir(current, { recursive: true });
    const rel = `Agents/${segments.join("/")}/LongPathNote.md`;
    const abs = path.join(fixture.vault, rel);
    assert.ok(abs.length > 260, `expected path length > 260, got ${abs.length}`);
    const content = "# Long Path\nOver 260 characters.\n";
    const srv = await connectServer(fixture, ctx.serverEntry);
    try {
      const plan = await srv.planCreate(rel, content, "w18-long-path");
      assert.equal(plan.isError, false, JSON.stringify(plan.body));
      const applied = await srv.applyCreate(plan.body.planRef, "w18-long-path");
      assertCommitted(applied, "W18 long path apply");
      const st = await lstat(abs, { bigint: true });
      assert.equal(await readFile(abs, "utf8"), content);
      assert.equal(st.nlink, 1n);
      await assertCleanPostState(fixture);
      return `committed at path length ${abs.length}, nlink=1, 0 residue`;
    } finally {
      await srv.close();
    }
  },
};

// Verify every catalog entry has a runner and vice versa.
const catalogIds = new Set(WITNESS_CATALOG.map(w => w.id));
for (const id of Object.keys(RUNNERS)) {
  assert.ok(catalogIds.has(id), `Runner ${id} missing from witnesses.json`);
}
for (const w of WITNESS_CATALOG) {
  assert.ok(typeof RUNNERS[w.id] === "function", `Catalog entry ${w.id} missing runner`);
}

export async function runCorpus(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  const selected = opts.only
    ? WITNESS_CATALOG.filter(w => opts.only.some(f => w.id === f || w.id.includes(f) || w.group === f))
    : WITNESS_CATALOG;

  assert.ok(selected.length > 0, `No witnesses matched filter: ${opts.only?.join(",")}`);

  const results = [];
  let passed = 0;
  let failed = 0;
  let skipped = 0;

  for (const meta of selected) {
    const fixture = await createSyntheticFixture(opts.workDir, meta.id);
    const startedAt = Date.now();
    try {
      const out = await RUNNERS[meta.id](fixture, opts);
      const durationMs = Date.now() - startedAt;
      if (out && typeof out === "object" && out.skipped) {
        skipped++;
        results.push({ id: meta.id, group: meta.group, status: "SKIP", detail: out.detail, durationMs });
        console.log(`SKIP  ${meta.id} (${durationMs}ms) — ${out.detail}`);
      } else {
        passed++;
        const detail = typeof out === "string" ? out : "ok";
        results.push({ id: meta.id, group: meta.group, status: "PASS", detail, durationMs });
        console.log(`PASS  ${meta.id} (${durationMs}ms) — ${detail}`);
      }
    } catch (err) {
      failed++;
      const durationMs = Date.now() - startedAt;
      const detail = err instanceof Error ? err.message : String(err);
      results.push({ id: meta.id, group: meta.group, status: "FAIL", detail, durationMs });
      console.log(`FAIL  ${meta.id} (${durationMs}ms) — ${detail}`);
    } finally {
      await fixture.cleanup().catch(() => {});
    }
  }

  const summary = {
    platform: process.platform,
    node: process.version,
    serverEntry: opts.serverEntry,
    total: selected.length,
    passed,
    failed,
    skipped,
    results,
  };

  if (opts.jsonOut) {
    await mkdir(path.dirname(opts.jsonOut), { recursive: true });
    await writeFile(opts.jsonOut, JSON.stringify(summary, null, 2), "utf8");
  }

  console.log(
    `\nSummary (${process.platform}, Node ${process.version}): ${passed} PASS, ${failed} FAIL, ${skipped} SKIP / ${selected.length} total`,
  );

  if (failed > 0) process.exitCode = 1;
  return summary;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  await runCorpus();
}
