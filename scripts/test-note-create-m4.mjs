import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { nativeFormatFixture } from "./fixtures/native-frontmatter-format.mjs";
process.env.NODE_ENV = "test";
process.env.OBSIDIAN_RUNTIME_MODE = "live";
process.env.OBSIDIAN_API_KEY = "hermetic-fixture-key";
process.env.OBSIDIAN_BASE_URL = "http://127.0.0.1:1";
const { NoteCreateOperationAdapter } = await import("../dist/services/operations/noteCreateOperationAdapter.js");
const { ObsidianNoteReplaceJournal } = await import("../dist/services/operations/obsidianNoteReplaceJournal.js");
const { UnsettledOperationObserver } = await import("../dist/services/operations/unsettledOperationObserver.js");
const { NOTE_CREATE_PREFIX, createPolicyDigest, noteCreateHash } = await import("../dist/services/noteCreateContract.js");
const { publicMcpToolErrorPayload } = await import("../dist/utils/internal/errorHandler.js");
const root = mkdtempSync(path.join(os.tmpdir(), "durable-note-create-"));
const input = { path: "Notes/Exact.md", content: "---\ntitle: Test\n---\n# Exact\nPrivate prose.\n", idempotencyKey: "create-once" };
let cases = 0;
const createFamily = (adapter, binding = () => "a".repeat(64)) => new Map([["obsidian.note.create", {
  binding, reconcile: async id => (await adapter.observe(NOTE_CREATE_PREFIX + id)).conclusive }]]);
function fixture(name, dateFields = []) {
  let now = Date.parse("2026-09-20T10:00:00Z"), allowed = true, binding = "a".repeat(64), calls = 0, stalled = false;
  let policy = { version: 1, utcOffsetMinutes: 0, fields: dateFields };
  const files = new Map(), db = path.join(root, name + ".sqlite"), clock = () => now;
  const journal = new ObsidianNoteReplaceJournal(db, { now: clock });
  const backend = {
    ...nativeFormatFixture(() => binding),
    async preflight(path) {
      if (files.has(path)) throw new Error("target exists");
      return { contractVersion: 1, path, bindingFingerprint: binding, absent: true, enabled: true, policy, policyDigest: createPolicyDigest(policy) };
    },
    async create(request) {
      calls++;
      const conflict = files.has(request.path) || request.bindingFingerprint !== binding || request.policyDigest !== createPolicyDigest(policy);
      if (!conflict) files.set(request.path, request.content);
      const { content, ...ids } = request;
      return { ...ids, bindingFingerprint: binding, outcome: conflict ? "conflict" : "created", reason: conflict ? "precondition_failed" : "exclusive_created" };
    },
    async inspect(path) {
      const content = files.get(path);
      return { contractVersion: 1, path, bindingFingerprint: binding, exists: content !== undefined,
        ...(content !== undefined ? { content, sha256: noteCreateHash(content) } : {}) };
    },
  };
  const authorize = () => { if (!allowed) throw new Error("readonly"); };
  // Deterministic waits: a verified apply sleeps through this controlled clock, never through a timer.
  const sleeps = [], sleep = async ms => { sleeps.push(ms); if (!stalled) now += ms; };
  const adapter = new NoteCreateOperationAdapter(backend, journal, clock, authorize, undefined, sleep);
  return { db, files, backend, journal, adapter, authorize, clock, calls: () => calls, sleeps, stall: () => { stalled = true; },
    tick: n => { now += n; }, disable: () => { allowed = false; }, rebind: () => { binding = "b".repeat(64); },
    policy: value => { policy = value; } };
}
try {
  {
    const f = fixture("invalid-markdown");
    await assert.rejects(f.adapter.plan({ ...input, content: "broken [[link" }), error => {
      assert.equal(error.code, "VALIDATION_ERROR");
      assert.equal(error.details.reasonCode, "create_markdown_invalid");
      return true;
    });
    f.journal.close();
  }
  {
    const f = fixture("empty-mapping-dates", [{ pluginId: "update-time", role: "modified", propertyName: "updated", delayMs: 2250 }]);
    await assert.rejects(f.adapter.plan({ ...input, content: "---\n{}\n---\nbody\n" }), error => error.details?.reasonCode === "frontmatter_empty_mapping_date_management");
    for (const content of ["body\n", ""]) await assert.rejects(f.adapter.plan({ ...input, content }), error => {
      const shown = publicMcpToolErrorPayload(error, { operation: "obsidian_note_create_plan", toolName: "obsidian_note_create_plan", params: {} });
      assert.equal(shown.error.code, "VALIDATION_ERROR");
      assert.equal(shown.error.details.reasonCode, "create_dates_require_frontmatter");
      assert.equal(shown.error.details.mutationMayHaveApplied, false);
      assert.match(shown.error.message, /n'a pas été créée.*au moins une propriété/u);
      return true;
    });
    assert.equal(f.calls(), 0); assert.equal(f.files.size, 0);
    // Without a date plugin, the same note is created.
    f.policy({ version: 1, utcOffsetMinutes: 0, fields: [] });
    assert.equal((await f.adapter.plan({ ...input, content: "body\n" })).phase, "planned"); f.journal.close();
  }
  {
    const f = fixture("format-admission");
    try {
      const noncanonical = { ...input, content: "---\ntitle: 'Test'\n---\nPrivate prose.\n" };
      await assert.rejects(f.adapter.plan(noncanonical), error => error.message === "frontmatter_not_obsidian_canonical" && error.expectedFrontmatter === "---\ntitle: Test\n---");
      assert.equal(f.calls(), 0);
      const status = f.backend.status;
      f.backend.status = async () => ({ backend: { bindingFingerprint: "a".repeat(64) } });
      await assert.rejects(f.adapter.plan(input));
      assert.equal(f.calls(), 0);
      f.backend.status = status;
      const p = await f.adapter.plan(input);
      assert.deepEqual(p.typeWarnings, []);
      assert.deepEqual((await f.adapter.status(p.planRef)).typeWarnings, []);
      f.backend.status = async () => ({ backend: { bindingFingerprint: "a".repeat(64) } });
      await assert.rejects(f.adapter.apply(p.planRef, input.idempotencyKey));
      assert.equal(f.calls(), 0);
      assert.equal((await f.adapter.status(p.planRef)).phase, "planned");
    } finally { f.journal.close(); }
  }
  {
    const f = fixture("legacy-wire-identity");
    try {
      const preflight = f.backend.preflight;
      f.backend.preflight = async path => { const { vaultBindingFingerprint, ...wire } = await preflight(path); return wire; };
      const status = f.backend.status;
      f.backend.status = async () => ({ ...(await status()), noteCreate: { supported: true, enabled: true, bindingFingerprint: "b".repeat(64) } });
      await assert.rejects(f.adapter.plan(input), error => error.details?.reasonCode === "create_preflight_identity_mismatch");
      assert.equal(f.calls(), 0);
      f.backend.status = async () => ({ ...(await status()), noteCreate: { supported: true, enabled: true, bindingFingerprint: "a".repeat(64) } });
      const p = await f.adapter.plan(input);
      assert.equal((await f.adapter.apply(p.planRef, input.idempotencyKey)).outcome, "committed");
      assert.equal(f.calls(), 1);
    } finally { f.journal.close(); }
  }
  {
    const f = fixture("format-vault-identity");
    try {
      const preflight = f.backend.preflight;
      f.backend.preflight = async path => ({ ...(await preflight(path)), bindingFingerprint: "b".repeat(64) });
      const initialStatus = f.backend.status;
      f.backend.status = async () => ({ ...(await initialStatus()), noteCreate: { supported: true, enabled: true, bindingFingerprint: "b".repeat(64) } });
      const p = await f.adapter.plan(input);
      const status = f.backend.status;
      f.backend.status = async () => ({ ...(await status()), backend: { bindingFingerprint: "c".repeat(64) } });
      await assert.rejects(f.adapter.apply(p.planRef, input.idempotencyKey), error => error.details?.reasonCode === "create_preflight_identity_mismatch");
      assert.equal(f.calls(), 0);
      assert.equal((await f.adapter.status(p.planRef)).phase, "planned");
    } finally { f.journal.close(); }
  }
  {
    const f = fixture("nominal"); const p = await f.adapter.plan(input);
    assert.equal(f.calls(), 0); assert.equal((await f.adapter.plan(input)).planRef, p.planRef);
    await assert.rejects(f.adapter.plan({ ...input, content: "different" }));
    await assert.rejects(f.adapter.apply(p.planRef, "wrong"));
    await assert.rejects(f.adapter.status(p.planRef.replace("note-create", "note-replace")));
    const result = await f.adapter.apply(p.planRef, input.idempotencyKey);
    assert.equal(result.outcome, "committed"); assert.equal(result.postflight.status, "verified");
    assert.equal(result.authorAttribution, "not_proven"); assert.equal(result.recoveryAllowed, false);
    assert.equal(result.effectProof.digest, noteCreateHash(input.content));
    assert.equal(f.journal.get(p.operationId).nextContent, "");
    assert.equal(JSON.stringify(result).includes("Private prose"), false);
    assert.equal(JSON.stringify(result).includes(input.idempotencyKey), false);
    f.disable(); await f.adapter.apply(p.planRef, input.idempotencyKey);
    assert.equal((await f.adapter.plan(input)).planRef, p.planRef);
    f.files.set(input.path, "later edit");
    const drift = await f.adapter.status(p.planRef);
    assert.equal(drift.outcome, "committed"); assert.equal(drift.postflight.status, "unverified");
    assert.equal(f.calls(), 1); f.journal.close(); cases++;
  }
  {
    const f = fixture("exists"); f.files.set(input.path, "keep");
    await assert.rejects(f.adapter.plan(input)); assert.equal(f.calls(), 0); f.journal.close(); cases++;
  }
  {
    const f = fixture("collision"); const p = await f.adapter.plan(input); f.files.set(input.path, "competing");
    assert.equal((await f.adapter.apply(p.planRef, input.idempotencyKey)).outcome, "conflict");
    await f.adapter.apply(p.planRef, input.idempotencyKey);
    assert.equal(f.files.get(input.path), "competing"); assert.equal(f.calls(), 1); f.journal.close(); cases++;
  }
  for (const after of [false, true]) {
    const f = fixture("loss" + after), p = await f.adapter.plan(input), create = f.backend.create;
    f.backend.create = async req => { if (after) await create(req); throw new Error("reply lost"); };
    const first = await f.adapter.apply(p.planRef, input.idempotencyKey);
    assert.equal(first.outcome, after ? "committed" : "outcome_unknown");
    f.journal.close();
    const reopened = new ObsidianNoteReplaceJournal(f.db, { now: f.clock });
    const adapter = new NoteCreateOperationAdapter(f.backend, reopened, f.clock, f.authorize);
    assert.equal((await adapter.status(p.planRef)).outcome, after ? "committed" : "outcome_unknown");
    await adapter.apply(p.planRef, input.idempotencyKey);
    assert.equal(f.calls(), after ? 1 : 0); reopened.close(); cases++;
  }
  {
    const f = fixture("concurrent"), p = await f.adapter.plan(input);
    const secondJournal = new ObsidianNoteReplaceJournal(f.db, { now: f.clock });
    const second = new NoteCreateOperationAdapter(f.backend, secondJournal, f.clock, f.authorize);
    const results = await Promise.all([f.adapter.apply(p.planRef, input.idempotencyKey), second.apply(p.planRef, input.idempotencyKey)]);
    assert.equal(f.calls(), 1); assert.ok(results.some(r => r.outcome === "committed"));
    secondJournal.close(); f.journal.close(); cases++;
  }
  {
    const f = fixture("different-keys"), p = await f.adapter.plan(input), q = await f.adapter.plan({ ...input, idempotencyKey: "other" });
    const results = await Promise.all([f.adapter.apply(p.planRef, input.idempotencyKey), f.adapter.apply(q.planRef, "other")]);
    assert.deepEqual(results.map(r => r.outcome).sort(), ["committed", "conflict"]);
    assert.equal(f.files.size, 1); f.journal.close(); cases++;
  }
  {
    const f = fixture("readonly"), p = await f.adapter.plan(input); f.disable();
    await assert.rejects(f.adapter.apply(p.planRef, input.idempotencyKey), /readonly/);
    assert.equal(f.calls(), 0); assert.equal((await f.adapter.status(p.planRef)).phase, "planned"); f.journal.close(); cases++;
  }
  {
    const f = fixture("rebind"), p = await f.adapter.plan(input); f.rebind();
    await assert.rejects(f.adapter.apply(p.planRef, input.idempotencyKey));
    assert.equal(f.files.size, 0); f.journal.close(); cases++;
  }
  {
    const f = fixture("dates", [{ pluginId: "update-time", role: "modified", propertyName: "updated", delayMs: 2250 }]);
    const p = await f.adapter.plan(input);
    assert.equal((await f.adapter.apply(p.planRef, input.idempotencyKey)).postflight.status, "pending");
    f.files.set(input.path, input.content.replace("title: Test", "title: Test\nupdated: 2026-09-20T10:00:01"));
    f.tick(2500);
    const result = await f.adapter.status(p.planRef);
    assert.equal(result.outcome, "committed"); assert.equal(result.effectProof.details.match, "date-settled");
    assert.equal(f.calls(), 1); f.journal.close(); cases++;
  }
  for (const delayMs of [0, 2250]) {
    const fields = delayMs ? [{ pluginId: "update-time", role: "modified", propertyName: "updated", delayMs }] : [];
    const f = fixture("settled-drift-" + delayMs, fields), p = await f.adapter.plan(input), create = f.backend.create;
    const drifted = input.content.replace("Private prose.", "Unqualified drift.");
    f.backend.create = async request => {
      const result = await create(request);
      f.files.set(request.path, drifted);
      return result;
    };
    try {
      let result = await f.adapter.apply(p.planRef, input.idempotencyKey);
      if (delayMs) {
        assert.equal(result.phase, "applying"); assert.equal(result.postflight.status, "pending");
        f.tick(delayMs - 1);
        result = await f.adapter.status(p.planRef);
        assert.equal(result.phase, "applying"); assert.equal(result.outcome, null);
        assert.equal(result.postflight.status, "pending");
        f.tick(1);
        result = await f.adapter.status(p.planRef);
      }
      assert.equal(result.phase, "terminal"); assert.equal(result.outcome, "outcome_unknown");
      assert.equal(result.postflight.status, "unverified"); assert.equal(result.effectProof, null);
      assert.equal(result.applyAllowed, false); assert.equal(result.recoveryAllowed, false);
      assert.equal(result.nextAction, "status");
      assert.equal(f.journal.get(p.operationId).failure, "create_postflight_unverified");
      assert.equal((await f.adapter.plan(input)).planRef, p.planRef);
      assert.equal((await f.adapter.apply(p.planRef, input.idempotencyKey)).outcome, "outcome_unknown");
      assert.equal(f.calls(), 1); assert.equal(f.files.get(input.path), drifted);
    } finally { f.journal.close(); }
    const reopened = new ObsidianNoteReplaceJournal(f.db, { now: f.clock });
    const adapter = new NoteCreateOperationAdapter(f.backend, reopened, f.clock, f.authorize);
    try {
      assert.equal((await adapter.status(p.planRef)).outcome, "outcome_unknown");
      assert.equal((await adapter.apply(p.planRef, input.idempotencyKey)).outcome, "outcome_unknown");
      assert.equal(f.files.get(input.path), drifted); assert.equal(f.calls(), 1);
      // A later qualified observation can still reconcile, without redispatch.
      f.files.set(input.path, input.content);
      const reconciled = await adapter.status(p.planRef);
      assert.equal(reconciled.outcome, "committed"); assert.equal(reconciled.postflight.status, "verified");
      assert.equal(reconciled.nextAction, "none");
      assert.equal(reconciled.effectProof.details.match, "exact");
      await adapter.apply(p.planRef, input.idempotencyKey);
      assert.equal(f.calls(), 1);
    } finally { reopened.close(); }
    cases++;
  }
  {
    const fields = [{ pluginId: "update-time", role: "modified", propertyName: "updated", delayMs: 2250 }];
    const f = fixture("lost-reply-policy-change", fields), p = await f.adapter.plan(input), create = f.backend.create;
    f.backend.create = async request => { await create(request); throw new Error("reply lost"); };
    assert.equal((await f.adapter.apply(p.planRef, input.idempotencyKey)).outcome, "outcome_unknown");
    // Reconfiguration/DST after dispatch must not poison exact-byte reconciliation.
    f.policy({ version: 1, utcOffsetMinutes: 60, fields: [] });
    f.tick(2500);
    const result = await f.adapter.status(p.planRef);
    assert.equal(result.outcome, "committed");
    assert.equal(result.effectProof.details.match, "exact");
    assert.equal(f.calls(), 1); f.journal.close(); cases++;
  }
  {
    const f = fixture("legacy-inspection-field"), p = await f.adapter.plan(input), create = f.backend.create, inspect = f.backend.inspect;
    f.backend.create = async request => { await create(request); throw new Error("reply lost"); };
    f.backend.inspect = async path => ({ ...(await inspect(path)), policyDigest: "f".repeat(64) });
    assert.equal((await f.adapter.apply(p.planRef, input.idempotencyKey)).outcome, "committed");
    assert.equal(f.calls(), 1); f.journal.close(); cases++;
  }
  {
    const f = fixture("partial-write"), p = await f.adapter.plan(input);
    f.backend.create = async () => { f.files.set(input.path, "partial"); throw new Error("crash"); };
    assert.equal((await f.adapter.apply(p.planRef, input.idempotencyKey)).outcome, "outcome_unknown");
    await f.adapter.apply(p.planRef, input.idempotencyKey);
    assert.equal(f.files.get(input.path), "partial"); f.journal.close(); cases++;
  }
  {
    const f = fixture("pending-owner"), p = await f.adapter.plan(input);
    f.journal.transition(p.operationId, ["planned"], "applying");
    f.journal.close(); f.files.set(input.path, input.content);
    const reopened = new ObsidianNoteReplaceJournal(f.db, { now: f.clock });
    const adapter = new NoteCreateOperationAdapter(f.backend, reopened, f.clock, f.authorize);
    assert.equal((await adapter.status(p.planRef)).outcome, "committed");
    assert.equal(f.calls(), 0); reopened.close(); cases++;
  }
  {
    const f = fixture("slow-network", [{ pluginId: "update-time", role: "modified", propertyName: "updated", delayMs: 2250 }]);
    const p = await f.adapter.plan(input), create = f.backend.create;
    f.backend.create = async r => { f.tick(10000); return create(r); };
    assert.equal((await f.adapter.apply(p.planRef, input.idempotencyKey)).postflight.status, "pending");
    f.tick(2500);
    assert.equal((await f.adapter.status(p.planRef)).outcome, "committed");
    assert.equal(f.calls(), 1); f.journal.close(); cases++;
  }
  const updated = [{ pluginId: "update-time", role: "modified", propertyName: "updated", delayMs: 2250 }];
  const start = Date.parse("2026-09-20T10:00:00Z"), checkAfter = new Date(start + 2250).toISOString();
  const dated = input.content.replace("title: Test", "title: Test\nupdated: 2026-09-20T10:00:01");
  // The date plugin adds its field right after the exclusive create, as the Bridge's watcher would.
  const withPluginDate = f => { const create = f.backend.create; f.backend.create = async r => { const out = await create(r); f.files.set(r.path, dated); return out; }; };
  for (const mode of [undefined, "deferred"]) {
    const f = fixture("deferred-" + (mode ?? "default"), updated), p = await f.adapter.plan(input);
    try {
      withPluginDate(f);
      const applied = await (mode ? f.adapter.apply(p.planRef, input.idempotencyKey, mode) : f.adapter.apply(p.planRef, input.idempotencyKey));
      assert.equal(applied.phase, "applying"); assert.equal(applied.outcome, null); assert.equal(applied.nextAction, "status");
      assert.deepEqual(applied.postflight, { reason: "modified_time_settlement", checkAfter, status: "pending" });
      assert.deepEqual(f.sleeps, [], "deferred never waits");
      f.tick(2249);
      assert.deepEqual((await f.adapter.status(p.planRef)).postflight, applied.postflight, "the sealed deadline does not move");
      f.tick(1);
      const settled = await f.adapter.status(p.planRef);
      assert.equal(settled.outcome, "committed"); assert.deepEqual(settled.postflight, { status: "verified" });
      assert.equal(settled.effectProof.details.match, "date-settled"); assert.equal(f.calls(), 1);
    } finally { f.journal.close(); }
    cases++;
  }
  for (const scenario of ["restart", "same-owner", "restart-drifted", "restart-absent"]) {
    // The agent never calls status after a deferred apply. The create returned, so a restart interrupts nothing.
    const f = fixture("unattended-" + scenario, updated), p = await f.adapter.plan(input);
    withPluginDate(f);
    assert.equal((await f.adapter.apply(p.planRef, input.idempotencyKey)).phase, "applying");
    let journal = f.journal, adapter = f.adapter;
    if (scenario !== "same-owner") {
      f.journal.close();
      journal = new ObsidianNoteReplaceJournal(f.db, { now: f.clock });
      adapter = new NoteCreateOperationAdapter(f.backend, journal, f.clock, f.authorize);
    }
    const drifted = dated + "written by the user\n";
    if (scenario === "restart-drifted") f.files.set(input.path, drifted);
    if (scenario === "restart-absent") f.files.delete(input.path);
    let reachable = false;
    const observer = new UnsettledOperationObserver(journal, async () => { if (!reachable) throw new Error("Obsidian closed"); },
      createFamily(adapter));
    try {
      assert.equal(journal.get(p.operationId).status, "applying", "a returned creation is not an interrupted one");
      f.tick(2250);
      await assert.rejects(observer.pass(), /Obsidian closed/);
      assert.equal(journal.get(p.operationId).status, "applying", "an unreachable Bridge decides nothing");
      reachable = true;
      assert.equal(await observer.pass(), 1);
      const row = journal.get(p.operationId);
      if (scenario === "restart-drifted" || scenario === "restart-absent") {
        assert.equal(row.status, "outcome_unknown");
        assert.equal(row.failure, scenario === "restart-absent" ? "create_postflight_note_absent" : "create_postflight_unverified");
        assert.equal(row.effectProof, undefined);
        assert.equal(await observer.pass(), 1, "the row changed: one more look");
        assert.equal(await observer.pass(), 0, "then never again while it stays the same");
        assert.equal(journal.get(p.operationId).status, "outcome_unknown");
      } else {
        assert.equal(row.status, "committed"); assert.equal(row.effectProof.details.match, "date-settled");
        assert.equal(await observer.pass(), 0);
      }
      assert.equal(f.calls(), 1, "observing never creates again");
      assert.equal(f.files.get(input.path), scenario === "restart-absent" ? undefined : scenario === "restart-drifted" ? drifted : dated);
    } finally { journal.close(); }
    cases++;
  }
  for (const state of ["outcome_unknown", "applying"]) {
    for (const switched of ["before the pass", "between the probe and the read"]) {
      // Another vault answers and has a note at the same path: the row stays as it is.
      const f = fixture(`observer-other-vault-${state}-${switched.length}`, updated), create = f.backend.create;
      if (state === "outcome_unknown") f.backend.create = async request => { await create(request); throw new Error("reply lost"); };
      const p = await f.adapter.plan(input);
      await f.adapter.apply(p.planRef, input.idempotencyKey);
      const before = f.journal.get(p.operationId);
      assert.equal(before.status, state); assert.ok(before.nextContent);
      f.tick(400_000); f.files.set(input.path, "someone else's note"); f.rebind();
      const observer = new UnsettledOperationObserver(f.journal, async () => {},
        createFamily(f.adapter, () => (switched === "before the pass" ? "b" : "a").repeat(64)));
      for (let pass = 0; pass < 2; pass++) { await observer.pass(); assert.deepEqual(f.journal.get(p.operationId), before); }
      f.journal.close(); cases++;
    }
  }
  {
    // A lost reply: an early pass and a failed read both leave the row to a later one, which settles it.
    const f = fixture("observer-lost-reply", updated), inspect = f.backend.inspect;
    withPluginDate(f); const create = f.backend.create;
    f.backend.create = async request => { await create(request); throw new Error("reply lost"); };
    const p = await f.adapter.plan(input);
    await f.adapter.apply(p.planRef, input.idempotencyKey);
    const observer = new UnsettledOperationObserver(f.journal, async () => {}, createFamily(f.adapter));
    f.files.delete(input.path); assert.equal(await observer.pass(), 1, "not there yet"); f.files.set(input.path, dated);
    f.backend.inspect = async () => { throw new Error("offline"); }; assert.equal(await observer.pass(), 1);
    f.backend.inspect = inspect; assert.equal(await observer.pass(), 1, "opens the observation window");
    f.tick(1000); assert.equal(await observer.pass(), 1, "too early");
    assert.equal(f.journal.get(p.operationId).status, "outcome_unknown");
    f.tick(1250); assert.equal(await observer.pass(), 1);
    assert.equal(f.journal.get(p.operationId).status, "committed"); assert.equal(f.calls(), 1);
    f.journal.close(); cases++;
  }
  {
    // A row that cannot settle takes its turn, and a row whose executor has not returned is never touched.
    const f = fixture("observer-turns", updated), seen = [], ids = [];
    for (const name of ["a", "b", "c"]) {
      const own = { ...input, path: `Notes/${name}.md`, idempotencyKey: name }, p = await f.adapter.plan(own);
      await f.adapter.apply(p.planRef, name); ids.push(p.operationId);
    }
    const live = await f.adapter.plan({ ...input, path: "Notes/live.md", idempotencyKey: "live" });
    f.journal.transition(live.operationId, ["planned"], "applying");
    const observer = new UnsettledOperationObserver(f.journal, async () => {},
      new Map([["obsidian.note.create", { binding: () => "a".repeat(64), reconcile: async id => { seen.push(id); throw new Error("unreadable"); } }]]), { batchSize: 2 });
    for (let pass = 0; pass < 4; pass++) await observer.pass();
    assert.deepEqual([...new Set(seen)].sort(), [...ids].sort(), "every returned creation, never the live one");
    assert.ok(seen.length > ids.length, "then the first ones again");
    observer.stop(); assert.equal(await observer.pass(), 0);
    f.journal.close(); cases++;
  }
  for (const failure of ["throws", "is swallowed by the family"]) {
    // A read that keeps failing (an old Bridge answers 500 for a note whose folder is gone) is spaced out, never dropped.
    const row = { operationId: "stuck", status: "outcome_unknown", updatedAt: "1" }, rows = [row], reads = [];
    let pass = 0, readable = false;
    const observer = new UnsettledOperationObserver({
      listUnsettledOperations: () => rows.map(item => ({ ...item })),
      get: operationId => ({ operationId, status: "outcome_unknown", projection: { kind: "obsidian.note.create" }, bindingFingerprint: "vault" }),
    }, async () => "vault", new Map([["obsidian.note.create", { binding: status => status, reconcile: async id => {
      if (id === "stuck") reads.push(pass);
      if (readable) return true;
      if (failure === "throws") throw new Error("500");
      return false;
    } }]]));
    const run = async count => { for (let i = 0; i < count; i++) { pass++; await observer.pass(); } };
    await run(20);
    assert.equal(reads.length, 20, "a recent write is read at every pass for ten minutes");
    await run(2880 - 20);
    const gaps = reads.slice(1).map((at, i) => at - reads[i]).slice(19);
    assert.deepEqual(gaps.slice(0, 8), [2, 4, 8, 16, 32, 64, 128, 240], "then it waits twice as long each time");
    assert.ok(gaps.slice(7).every(gap => gap === 240), "and still comes back");
    assert.ok(reads.length < 45, `${reads.length} reads in a day instead of 2880`);
    // Another row is not slowed down by the stuck one.
    rows.unshift({ operationId: "recent", status: "applying", updatedAt: "2" });
    assert.equal(await observer.pass(), 1); pass++;
    rows.shift();
    // A change of the row ends the wait at once.
    let before = reads.length; row.updatedAt = "3"; await run(1);
    assert.equal(reads.length, before + 1, "a changed row is read at the next pass");
    // Once readable, it is read one last time.
    readable = true; before = reads.length; await run(300);
    assert.equal(reads.length, before + 1);
    observer.stop(); cases++;
  }
  {
    // A returned creation still waits for its receipt: after a long failure, it is read again within ten minutes.
    const f = fixture("observer-applying-wait", updated), inspect = f.backend.inspect;
    withPluginDate(f);
    const p = await f.adapter.plan(input);
    await f.adapter.apply(p.planRef, input.idempotencyKey);
    f.tick(2250); f.backend.inspect = async () => { throw new Error("offline"); };
    const observer = new UnsettledOperationObserver(f.journal, async () => {}, createFamily(f.adapter));
    for (let pass = 0; pass < 275; pass++) await observer.pass();
    assert.equal(f.journal.get(p.operationId).status, "applying");
    f.backend.inspect = inspect;
    let waited = 0;
    while (f.journal.get(p.operationId).status === "applying" && waited < 300) { await observer.pass(); waited++; }
    assert.equal(f.journal.get(p.operationId).status, "committed");
    assert.ok(waited <= 20, `${waited} passes`);
    f.journal.close(); cases++;
  }
  {
    // Newer rows of another vault never take the place of a recent write, whose proof expires after five minutes.
    const rows = Array.from({ length: 300 }, (_, i) => ({ operationId: `old-${i}`, status: "outcome_unknown", updatedAt: "2026-01-01" }));
    const foreign = Array.from({ length: 5 }, (_, i) => ({ operationId: `foreign-${i}`, status: "outcome_unknown", updatedAt: "2026-03-01" }));
    const reads = [];
    let pass = 0, open = "vault";
    const observer = new UnsettledOperationObserver({
      listUnsettledOperations: () => [...foreign, { operationId: "recent", status: "applying", updatedAt: "2026-02-01" }, ...rows],
      get: operationId => ({ operationId, status: "applying", settlementDeferred: true, projection: { kind: "obsidian.note.create" },
        bindingFingerprint: operationId.startsWith("foreign") ? "other" : "vault" }),
    }, async () => open, new Map([["obsidian.note.create", { binding: status => status,
      reconcile: async id => { reads.push([pass, id]); return false; } }]]));
    const readIn = async vault => { open = vault; const from = reads.length; assert.ok(await observer.pass() <= 10); pass++; return reads.slice(from).map(([, id]) => id); };
    for (let i = 0; i < 10; i++) {
      const ids = await readIn("vault");
      assert.ok(ids.includes("recent"), "read at every pass, from the first one"); assert.equal(ids.length, 10, "no turn is wasted");
      assert.ok(!ids.some(id => id.startsWith("foreign")), "the other vault's rows are not read");
    }
    // Whether a row concerns the open vault is never remembered: each vault's rows are read as soon as it is back.
    for (let i = 0; i < 3; i++) {
      assert.deepEqual((await readIn("other")).sort(), foreign.map(row => row.operationId).sort());
      assert.ok((await readIn("vault")).includes("recent"), "at the first pass after its own vault is back");
    }
    observer.stop(); cases++;
  }
  {
    // A damaged row, a kind this server does not observe and a long foreign history cost one payload read each.
    const foreign = Array.from({ length: 450 }, (_, i) => ({ operationId: `foreign-${i}`, status: "outcome_unknown", updatedAt: "2026-03-01" }));
    const gets = new Map(), reads = [];
    let busy = false;
    const observer = new UnsettledOperationObserver({
      listUnsettledOperations: () => [{ operationId: "damaged", status: "outcome_unknown", updatedAt: "4" },
        { operationId: "unknown-kind", status: "outcome_unknown", updatedAt: "4" }, ...foreign, { operationId: "own", status: "outcome_unknown", updatedAt: "1" }],
      get: operationId => {
        gets.set(operationId, (gets.get(operationId) ?? 0) + 1);
        if (busy) throw Object.assign(new Error("database is locked"), { code: "ERR_SQLITE_ERROR" });
        if (operationId === "damaged") throw new SyntaxError("Unexpected token");
        return { operationId, status: "outcome_unknown", projection: { kind: operationId === "unknown-kind" ? "obsidian.other" : "obsidian.note.create" },
          bindingFingerprint: operationId.startsWith("foreign") ? "other" : "vault" };
      },
    }, async () => "vault", new Map([["obsidian.note.create", { binding: status => status, reconcile: async id => { reads.push(id); return true; } }]]));
    busy = true; await assert.rejects(observer.pass(), /locked/); assert.equal(gets.size, 1, "an unreadable journal ends the pass"); busy = false; gets.clear();
    for (let pass = 0; pass < 3; pass++) await observer.pass();
    assert.deepEqual(reads, ["own"], "found behind 452 rows within three passes");
    for (let pass = 0; pass < 5; pass++) await observer.pass();
    assert.equal(gets.get("damaged"), 1); assert.equal(gets.get("unknown-kind"), 1);
    assert.ok(foreign.every(row => gets.get(row.operationId) === 1), "each payload is read once");
    observer.stop(); cases++;
  }
  {
    const f = fixture("verified-settles", updated), p = await f.adapter.plan(input);
    try {
      withPluginDate(f);
      const applied = await f.adapter.apply(p.planRef, input.idempotencyKey, "verified");
      assert.equal(applied.phase, "terminal"); assert.equal(applied.outcome, "committed");
      assert.deepEqual(applied.postflight, { status: "verified" }, "no checkAfter once terminal");
      assert.equal(applied.effectProof.details.match, "date-settled"); assert.equal(applied.nextAction, "none");
      assert.deepEqual(f.sleeps, [2250], "one wait for the sealed window, then one observation");
      assert.equal(f.calls(), 1);
    } finally { f.journal.close(); }
    cases++;
  }
  {
    const f = fixture("verified-joins-deferred", updated), p = await f.adapter.plan(input);
    try {
      withPluginDate(f);
      assert.equal((await f.adapter.apply(p.planRef, input.idempotencyKey)).postflight.status, "pending");
      f.tick(1000);
      const joined = await f.adapter.apply(p.planRef, input.idempotencyKey, "verified");
      assert.equal(joined.outcome, "committed"); assert.deepEqual(joined.postflight, { status: "verified" });
      assert.deepEqual(f.sleeps, [1250], "only the rest of the original window"); assert.equal(f.calls(), 1);
    } finally { f.journal.close(); }
    cases++;
  }
  {
    // A stalled clock (or one moved back) cannot hold the request: the wait stops at the window plus
    // its jitter allowance and returns the honest pending receipt; a later status certifies.
    const f = fixture("verified-window-bound", updated), p = await f.adapter.plan(input);
    try {
      withPluginDate(f); f.stall();
      const applied = await f.adapter.apply(p.planRef, input.idempotencyKey, "verified");
      assert.equal(applied.phase, "applying"); assert.equal(applied.outcome, null); assert.equal(applied.nextAction, "status");
      assert.deepEqual(applied.postflight, { reason: "modified_time_settlement", checkAfter, status: "pending" });
      assert.equal(applied.effectProof, null);
      assert.deepEqual(f.sleeps, [2250, 1000]);
      f.tick(2250);
      const settled = await f.adapter.status(p.planRef);
      assert.equal(settled.outcome, "committed"); assert.deepEqual(settled.postflight, { status: "verified" });
      assert.equal(f.calls(), 1);
    } finally { f.journal.close(); }
    cases++;
  }
  {
    const f = fixture("verified-drift", updated), p = await f.adapter.plan(input), create = f.backend.create;
    try {
      f.backend.create = async r => { const out = await create(r); f.files.set(r.path, input.content.replace("Private prose.", "Drift.")); return out; };
      const applied = await f.adapter.apply(p.planRef, input.idempotencyKey, "verified");
      assert.equal(applied.outcome, "outcome_unknown"); assert.deepEqual(applied.postflight, { status: "unverified" });
      assert.equal(applied.nextAction, "status"); assert.deepEqual(f.sleeps, [2250]); assert.equal(f.calls(), 1);
    } finally { f.journal.close(); }
    cases++;
  }
  {
    const f = fixture("verified-no-dates"), p = await f.adapter.plan(input);
    try {
      const applied = await f.adapter.apply(p.planRef, input.idempotencyKey, "verified");
      assert.equal(applied.outcome, "committed"); assert.deepEqual(applied.postflight, { status: "verified" });
      assert.deepEqual(f.sleeps, [], "nothing to wait for without a date policy");
    } finally { f.journal.close(); }
    cases++;
  }
  {
    // A clock moved backward before a verified resume cannot inflate the wait budget past the sealed window + tolerance.
    const f = fixture("verified-backward-clock-jump", updated), p = await f.adapter.plan(input);
    try {
      withPluginDate(f);
      assert.equal((await f.adapter.apply(p.planRef, input.idempotencyKey)).postflight.status, "pending");
      f.tick(-3_600_000);
      const joined = await f.adapter.apply(p.planRef, input.idempotencyKey, "verified");
      assert.equal(joined.phase, "applying"); assert.equal(joined.outcome, null); assert.equal(joined.nextAction, "status");
      assert.deepEqual(joined.postflight, { reason: "modified_time_settlement", checkAfter, status: "pending" });
      assert.equal(joined.effectProof, null);
      assert.deepEqual(f.sleeps, [3250], "wait stays capped at sealed window + tolerance despite backward jump");
      f.tick(3_600_000 - 3250 + 2250);
      const settled = await f.adapter.status(p.planRef);
      assert.equal(settled.outcome, "committed"); assert.deepEqual(settled.postflight, { status: "verified" });
      assert.equal(f.calls(), 1);
    } finally { f.journal.close(); }
    cases++;
  }
  {
    // An observation started before checkAfter must neither reread the backend nor certify pre-deadline bytes
    // after a slow transport response crosses the deadline.
    const f = fixture("verified-slow-inspect-pre-deadline", updated), p = await f.adapter.plan(input);
    try {
      const create = f.backend.create, inspect = f.backend.inspect;
      let inspectCalls = 0;
      f.backend.create = async r => { const out = await create(r); f.files.set(r.path, dated); return out; };
      f.backend.inspect = async target => {
        inspectCalls++;
        const snapshot = await inspect(target);
        if (f.clock() < start + 2250) {
          // Simulate slow transport crossing deadline while the file mutates mid-flight.
          f.files.set(target, input.content.replace("Private prose.", "Late drift."));
          f.tick(300);
        }
        return snapshot;
      };
      const deferred = await f.adapter.apply(p.planRef, input.idempotencyKey);
      assert.equal(deferred.postflight.status, "pending");
      const afterFirstObserve = inspectCalls;
      // Status before checkAfter returns durable pending metadata without rereading the Bridge.
      // First inspect ticked +300 so observation started at start + 300 (checkAfter = start + 2550).
      // Advance to start + 2250 (300 ms before checkAfter).
      f.tick(1950);
      const earlyStatus = await f.adapter.status(p.planRef);
      assert.equal(earlyStatus.phase, "applying"); assert.equal(earlyStatus.postflight.status, "pending");
      assert.equal(inspectCalls, afterFirstObserve, "status before checkAfter must not reread backend");
      // File mutates to unqualified drift right before deadline; verified must wait and observe the post-deadline drift.
      f.files.set(input.path, input.content.replace("Private prose.", "Drifted before deadline."));
      const joined = await f.adapter.apply(p.planRef, input.idempotencyKey, "verified");
      assert.deepEqual(f.sleeps, [300], "verified waits the remaining 300 ms to checkAfter");
      assert.equal(inspectCalls, afterFirstObserve + 1, "one observation at checkAfter");
      assert.equal(joined.outcome, "outcome_unknown");
      assert.deepEqual(joined.postflight, { status: "unverified" });
      assert.equal(joined.nextAction, "status");
    } finally { f.journal.close(); }
    cases++;
  }
  {
    // A slow first observation whose transport crosses a concurrently recorded deadline must stay pending.
    const f = fixture("concurrent-slow-first-inspect", updated), p = await f.adapter.plan(input);
    try {
      const create = f.backend.create, inspect = f.backend.inspect;
      f.backend.create = async r => { const out = await create(r); f.files.set(r.path, dated); return out; };
      f.backend.inspect = async target => {
        const snapshot = await inspect(target);
        // Simulate a concurrent observer starting the window at t+10 while our inspect takes 3000 ms.
        f.tick(10);
        const owner = f.journal.get(p.operationId).executionOwner?.attemptId;
        f.journal.beginModifiedTimeSettlementObservation(p.operationId, ["applying", "outcome_unknown"], owner);
        f.tick(2990);
        return snapshot;
      };
      const applied = await f.adapter.apply(p.planRef, input.idempotencyKey);
      assert.equal(applied.phase, "applying");
      assert.equal(applied.outcome, null);
      assert.equal(applied.postflight.status, "pending");
      assert.equal(applied.postflight.checkAfter, new Date(start + 10 + 2250).toISOString());
    } finally { f.journal.close(); }
    cases++;
  }
  for (const mode of ["deferred", "verified"]) {
    // A clock moving backward during the first inspection must never certify that first observation immediately.
    const f = fixture("backward-clock-first-inspect-" + mode, updated), p = await f.adapter.plan(input);
    try {
      const create = f.backend.create, inspect = f.backend.inspect;
      let first = true;
      f.backend.create = async r => { f.tick(6000); return create(r); };
      f.backend.inspect = async target => {
        const snapshot = await inspect(target);
        if (first) {
          first = false;
          f.tick(-3000);
          f.files.set(target, input.content.replace("Private prose.", "Drifted after first read."));
        }
        return snapshot;
      };
      const applied = await f.adapter.apply(p.planRef, input.idempotencyKey, mode);
      if (mode === "deferred") {
        assert.equal(applied.phase, "applying");
        assert.equal(applied.outcome, null);
        assert.deepEqual(applied.postflight, {
          reason: "modified_time_settlement",
          checkAfter: new Date(start + 3000 + 2250).toISOString(),
          status: "pending",
        });
        assert.deepEqual(f.sleeps, []);
      } else {
        assert.equal(applied.phase, "terminal");
        assert.equal(applied.outcome, "outcome_unknown");
        assert.deepEqual(applied.postflight, { status: "unverified" });
        assert.deepEqual(f.sleeps, [2250]);
      }
    } finally { f.journal.close(); }
    cases++;
  }
  console.log(`PASS: ${cases} durable create scenarios; exclusive intent, shared journal, lost replies/restart, content-free terminal proof and no mutation from status; deferred/verified completion with sealed postflight.checkAfter`);
} finally { rmSync(root, { recursive: true, force: true }); }
