import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import {
  NATIVE_MOVE_BASE_REFERENCES, NATIVE_MOVE_MAX_REFERENCES, nativeDigest, nativeGraphDigest, nativeNotePath, sealNativeMove, verifyNativeMovePreflight,
  type NativeMoveApply, type NativeSemanticNote,
} from "../../../src/services/nativeNoteMoveContract.js";
import {
  NativeNoteMoveService, NativeMoveBeforeEffectConflict, NativeMoveBlockedByFile, NativeMoveUnsettled, linkCoverageRefusal, nativeMoveRefusal, type NativeMoveHost,
} from "./nativeNoteMove.js";
import { canvasReferences } from "./canvasReferences.js";
import { projectNoteLinks } from "./noteLinks.js";
import { LegacyMoveObservation, LegacyMoveSnapshot } from "./legacyWireSchemas.js";

const digest = (value: string) => nativeDigest(value);
function fixture() {
  let now = 0;
  let writes = 0;
  let enabled = true;
  let preference: boolean | null = true;
  let generation = 0;
  let epoch = "first";
  let binding = "a".repeat(64);
  let folders: string[] | null = [];
  let editing = "";
  const notes = new Map<string, NativeSemanticNote>();
  notes.set("Old/Source.md", { path: "Old/Source.md", sha256: digest("source"),
    references: [], backlinks: [{ sourcePath: "Back.md", count: 1 }], unresolved: [] });
  notes.set("Back.md", { path: "Back.md", sha256: digest("back"), references: [{
    kind: "link", targetPath: "Old/Source.md", unresolvedPath: null, subpath: "#Heading", anchor: "valid:heading",
  }], backlinks: [], unresolved: [] });
  /** `count` notes cite the source. */
  const crowd = (count: number) => {
    const source = notes.get("Old/Source.md")!;
    notes.clear();
    notes.set(source.path, { ...source, backlinks: Array.from({ length: count }, (_, i) => ({ sourcePath: `C${i}.md`, count: 1 })) });
    for (let i = 0; i < count; i++) notes.set(`C${i}.md`, { path: `C${i}.md`, sha256: digest(String(i)), backlinks: [], unresolved: [],
      references: [{ kind: "link", targetPath: source.path, unresolvedPath: null, subpath: "", anchor: "not_requested" }] });
  };
  const host: NativeMoveHost = {
    binding: () => binding, enabled: () => enabled, preference: () => preference,
    clock: () => ({ epoch, resolved: generation }),
    attracted: () => [], absent: async (path) => !notes.has(path), missingFolders: () => folders, assertSettled: (paths) => {
      if (editing && paths.includes(editing)) throw new NativeMoveBlockedByFile("note_being_edited", editing);
    },
    note: async (path) => {
      const note = notes.get(path);
      if (!note) throw new Error("not_found");
      return structuredClone(note);
    },
    rename: async (plan) => {
      if (notes.has(plan.destinationPath) || !notes.has(plan.sourcePath) || preference !== plan.updateLinks) {
        throw new NativeMoveBeforeEffectConflict();
      }
      const barrier = { epoch, resolved: generation };
      const file = notes.get(plan.sourcePath)!;
      notes.delete(plan.sourcePath);
      file.path = plan.destinationPath;
      notes.set(file.path, file);
      for (const note of notes.values()) {
        for (const link of note.references) if (link.targetPath === plan.sourcePath) link.targetPath = plan.destinationPath;
        for (const link of note.backlinks) if (link.sourcePath === plan.sourcePath) link.sourcePath = plan.destinationPath;
      }
      writes++;
      return { afterSha256: file.sha256, barrier };
    },
  };
  const service = new NativeNoteMoveService(host, () => now);
  async function plan(): Promise<NativeMoveApply> {
    const p = await service.preflight("Old/Source.md", "New/Destination.md");
    return { contractVersion: 1, operationId: randomUUID(), sourcePath: p.sourcePath,
      destinationPath: p.destinationPath, bindingFingerprint: p.bindingFingerprint,
      preconditionDigest: p.preconditionDigest };
  }
  return { host, service, notes, plan, crowd, writes: () => writes,
    tick: (ms = 101) => { now += ms; }, resolve: () => { generation++; },
    setPreference: (value: boolean | null) => { preference = value; },
    setFolders: (value: string[] | null) => { folders = value; }, edit: (path: string) => { editing = path; },
    disable: () => { enabled = false; }, rebind: () => { binding = "b".repeat(64); },
    restart: () => { epoch = "second"; generation = 0; } };
}

test("M3 nominal: native completion is not graph completion", async () => {
  const f = fixture();
  const snapshot = await f.service.preflight("Old/Source.md", "New/Destination.md");
  assert.equal(LegacyMoveSnapshot.safeParse(snapshot).success, true);
  const p = await f.plan();
  const applied = await f.service.apply(p);
  assert.equal(applied.outcome, "committed");
  assert.equal(LegacyMoveObservation.safeParse(applied).success, true);
  assert.equal((await f.service.status(p.operationId, p.preconditionDigest)).graphPostflight, "pending");
  f.tick(6000);
  assert.equal((await f.service.status(p.operationId, p.preconditionDigest)).graphPostflight, "indeterminate");
  f.resolve();
  assert.equal((await f.service.status(p.operationId, p.preconditionDigest)).graphPostflight, "pending");
  f.tick();
  assert.equal((await f.service.status(p.operationId, p.preconditionDigest)).graphPostflight, "verified");
  assert.equal(f.writes(), 1);
});

test("M3 destination collision and source edit after plan refuse without effect", async () => {
  for (const change of ["collision", "source", "neighbor", "preference", "binding", "gate"]) {
    const f = fixture(); const p = await f.plan();
    if (change === "collision") f.notes.set(p.destinationPath, { ...f.notes.get(p.sourcePath)!, path: p.destinationPath });
    if (change === "source") f.notes.get(p.sourcePath)!.sha256 = digest("source changed");
    if (change === "neighbor") f.notes.get("Back.md")!.sha256 = digest("back changed");
    if (change === "preference") f.setPreference(false);
    if (change === "binding") f.rebind();
    if (change === "gate") f.disable();
    assert.equal((await f.service.apply(p)).outcome, "conflict", change);
    assert.equal(f.writes(), 0, change);
    assert.equal((await f.service.apply(p)).outcome, "conflict", change + " replay");
  }
});

test("M3 OFF rejects linked notes, admits only empty observed neighborhoods", async () => {
  const f = fixture(); f.setPreference(false);
  await assert.rejects(f.plan(), /update_links_disabled/);
  f.notes.get("Old/Source.md")!.backlinks = [];
  const p = await f.plan();
  assert.equal((await f.service.apply(p)).outcome, "committed");
});

// Regression (2026-10-29): a linking note with 653 outgoing links was refused as
// metadata_snapshot_unavailable, so callers could not tell a bound from an outage.
test("M3 oversized link coverage is refused with its limit, never sealed partially", async () => {
  const project = (outgoing: number, backlinks: number) => projectNoteLinks({
    sourcePath: "Hub.md", cacheAvailable: true,
    links: Array.from({ length: outgoing }, (_, i) => ({ link: "N" + i, original: "[[N" + i + "]]" })),
    embeds: [], frontmatterLinks: [],
    resolvedLinks: Object.fromEntries(Array.from({ length: backlinks }, (_, i) => ["B" + i + ".md", { "Hub.md": 1 }])),
    unresolvedLinks: {}, limit: NATIVE_MOVE_BASE_REFERENCES,
    parseLinktext: (link) => ({ path: link, subpath: "" }),
    resolveLink: (link) => link + ".md", validateSubpath: () => ({ status: "not_requested" }),
  }).coverage;
  assert.equal(linkCoverageRefusal(project(NATIVE_MOVE_BASE_REFERENCES, 2)), null);
  assert.equal(linkCoverageRefusal(project(653, 2)), "move_reference_limit");
  // A linking note with more than 200 backlinks hits the per-note bound, not the 16-note neighborhood.
  assert.equal(linkCoverageRefusal(project(2, NATIVE_MOVE_BASE_REFERENCES + 1)), "move_reference_limit");
  const unavailable = { ...project(2, 2), outgoing: { available: false, truncated: false } };
  assert.equal(linkCoverageRefusal(unavailable), "metadata_snapshot_unavailable");

  const f = fixture();
  const note = f.host.note;
  f.host.note = async (path) => {
    if (path !== "Back.md") return note(path);
    throw new Error(linkCoverageRefusal(project(653, 2)) ?? "unexpected_seal");
  };
  const refused = await f.service.preflight("Old/Source.md", "New/Destination.md").then(() => null, (error) => error);
  assert.deepEqual(nativeMoveRefusal(refused).error.reasonCode, "move_reference_limit");
  assert.equal(nativeMoveRefusal(new Error("Old/Source.md")).error.reasonCode, "native_move_failed");
  assert.equal(JSON.stringify(nativeMoveRefusal(refused)).includes("Source"), false);
  assert.equal(f.writes(), 0);
});

test("a large index keeps the digest of its links, however few notes cite the moved one", async () => {
  const paths = ["Old/Source.md", "New/Destination.md"] as const;
  const index = (f: ReturnType<typeof fixture>, name: string, links: number) => { f.notes.get(name)!.references = Array.from({ length: links }, (_, i) => (
    { kind: "link" as const, targetPath: i || name === paths[0] ? `N${i}.md` : paths[0], unresolvedPath: null, subpath: "", anchor: "not_requested" })); };
  for (const name of ["Back.md", paths[0]]) {
    const f = fixture();
    index(f, name, NATIVE_MOVE_BASE_REFERENCES);
    const small = await f.service.preflight(...paths, 200);
    assert.deepEqual([small, LegacyMoveSnapshot.safeParse(small).success], [await f.service.preflight(...paths), true], "the same seal as before up to two hundred links");
    for (const links of [NATIVE_MOVE_BASE_REFERENCES + 1, NATIVE_MOVE_MAX_REFERENCES]) {
      index(f, name, links);
      const plan = await f.service.preflight(...paths, 200);
      assert.deepEqual(plan.notes.map((note) => Object.keys(note)), [["path", "sha256"], ["path", "sha256"]]);
      assert.deepEqual({ ...verifyNativeMovePreflight(JSON.parse(JSON.stringify(plan))), linked: plan.linked }, plan);
      assert.deepEqual(await f.service.preflight(...paths, 200), plan, "the same vault, the same seal");
      assert.ok(Buffer.byteLength(JSON.stringify({ ...plan, linked: [] })) < 1024);
    }
    index(f, name, NATIVE_MOVE_MAX_REFERENCES + 1);
    await assert.rejects(f.service.preflight(...paths, 200), /unbounded/u);
    // A link that changed since the plan, in a text that did not: refused.
    index(f, name, NATIVE_MOVE_MAX_REFERENCES);
    const sent = async () => { const plan = await f.service.preflight(...paths, 200); return { contractVersion: 1 as const, operationId: randomUUID(), sourcePath: paths[0], destinationPath: paths[1],
      bindingFingerprint: plan.bindingFingerprint, preconditionDigest: plan.preconditionDigest }; };
    const stale = await sent();
    f.notes.get(name)!.references[7].targetPath = "Else.md";
    assert.deepEqual([(await f.service.apply(stale)).outcome, f.writes()], ["conflict", 0]);
    const fresh = await sent();
    assert.equal((await f.service.apply(fresh)).outcome, "committed");
    f.resolve();
    await f.service.status(fresh.operationId, fresh.preconditionDigest); f.tick();
    assert.equal((await f.service.status(fresh.operationId, fresh.preconditionDigest)).graphPostflight, "verified");
  }
});

test("up to two hundred notes may cite the moved one, for a server that asks for it", async () => {
  const f = fixture(), paths = ["Old/Source.md", "New/Destination.md"] as const;
  const reason = (limit?: number) => f.service.preflight(...paths, limit).then(() => "sealed", (error) => nativeMoveRefusal(error).error.reasonCode);
  f.crowd(16);
  const small = await f.service.preflight(...paths, 200);
  assert.deepEqual(small, await f.service.preflight(...paths), "the same seal as before up to sixteen");
  assert.equal(LegacyMoveSnapshot.safeParse(small).success, true);
  f.crowd(17);
  assert.deepEqual([await reason(), await reason(200)], ["move_neighborhood_limit", "sealed"], "a server that names no limit is refused as before");
  f.crowd(201);
  assert.equal(await reason(200), "move_neighborhood_limit");

  f.crowd(200);
  const plan = await f.service.preflight(...paths, 200);
  assert.deepEqual({ ...verifyNativeMovePreflight(JSON.parse(JSON.stringify(plan))), linked: plan.linked }, plan);
  assert.ok(Buffer.byteLength(JSON.stringify(plan)) < 32 * 1024);
  for (const change of [{ expectedGraphDigest: digest("other") }, { updateLinks: false }, { notes: plan.notes.slice(1) },
    { notes: plan.notes.map((note, i) => i ? note : { ...note, references: [] }) }, { notes: [...plan.notes, { path: "More.md", sha256: digest("m") }] }])
    assert.throws(() => verifyNativeMovePreflight({ ...plan, ...change }));
  const request = (preconditionDigest = plan.preconditionDigest): NativeMoveApply => ({ contractVersion: 1, operationId: randomUUID(), sourcePath: paths[0],
    destinationPath: paths[1], bindingFingerprint: plan.bindingFingerprint, preconditionDigest });
  // Neither a text nor a link may have changed since, although the links themselves are not in the plan.
  const kept = f.notes.get("C7.md")!;
  f.notes.set("C7.md", { ...kept, sha256: digest("typed") });
  assert.equal((await f.service.apply(request())).outcome, "conflict");
  f.notes.set("C7.md", { ...kept, references: [...kept.references, { ...kept.references[0], targetPath: "Else.md" }] });
  assert.equal((await f.service.apply(request())).outcome, "conflict");
  f.notes.set("C7.md", kept);
  const sent = request();
  assert.equal((await f.service.apply(sent)).outcome, "committed");
  const seen = async () => (await f.service.status(sent.operationId, sent.preconditionDigest)).graphPostflight;
  // Obsidian is still writing them after the five seconds that are enough for a few notes.
  f.resolve(); f.notes.get("C7.md")!.references[0].targetPath = null; f.tick(6000);
  assert.equal(await seen(), "pending");
  f.notes.get("C7.md")!.references[0].targetPath = paths[1]; f.tick(6000);
  assert.equal(await seen(), "pending"); f.tick();
  assert.equal(await seen(), "verified");
  f.notes.get("C7.md")!.references[0].targetPath = null; f.tick(6000);
  assert.equal(await seen(), "failed", "a link that is never repaired is still told");
});

test("the links are checked even when something was written in the moved note since", async () => {
  for (const [same, verdict] of [[true, "verified"], [false, "indeterminate"]] as const) {
    const f = fixture(), rename = f.host.rename;
    f.host.rename = async (...args) => ({ ...await rename(...args), sameFile: () => same });
    const p = await f.plan(); await f.service.apply(p); f.resolve();
    f.notes.get("New/Destination.md")!.sha256 = digest("dated"); f.tick(6000);
    await f.service.status(p.operationId, p.preconditionDigest); f.tick();
    assert.equal((await f.service.status(p.operationId, p.preconditionDigest)).graphPostflight, verdict);
  }
});

test("a plan waits for a vault that is still being written, not for a note that is not there", async () => {
  const f = fixture(), note = f.host.note;
  let left = 2;
  f.host.note = async (path) => { if (left-- > 0) throw new NativeMoveUnsettled(); return note(path); };
  assert.equal((await f.plan()).sourcePath, "Old/Source.md");
  f.host.note = async () => { left++; throw new Error("metadata_snapshot_unavailable"); };
  left = 0;
  await assert.rejects(f.plan(), /metadata_snapshot_unavailable/u);
  assert.equal(left, 1, "asked once");
});

test("M3 missing preference never assumes ON", async () => {
  const f = fixture(); f.setPreference(null);
  await assert.rejects(f.plan(), /preference_unavailable/);
  assert.equal(f.writes(), 0);
});

test("M3 lost reply reconciles backend acknowledgement without replay", async () => {
  const f = fixture(); const p = await f.plan();
  await f.service.apply(p); // Deliberately discard the response.
  assert.equal((await f.service.status(p.operationId, p.preconditionDigest)).outcome, "committed");
  assert.equal((await f.service.apply(p)).outcome, "committed");
  assert.equal(f.writes(), 1);
});

test("M3 unknown dispatch is not converted to absence proof or retried", async () => {
  for (const after of [false, true]) {
    const f = fixture(); const p = await f.plan(); const rename = f.host.rename;
    f.host.rename = async (plan) => {
      if (after) await rename(plan);
      throw new Error("unknown transport or native postprocessing error");
    };
    assert.equal((await f.service.apply(p)).outcome, "outcome_unknown");
    assert.equal((await f.service.apply(p)).outcome, "outcome_unknown");
    assert.equal(f.writes(), after ? 1 : 0);
  }
});

test("M3 backend restart cannot manufacture a durable acknowledgement", async () => {
  const f = fixture(); const p = await f.plan(); await f.service.apply(p);
  const restarted = new NativeNoteMoveService(f.host);
  const observed = await restarted.status(p.operationId, p.preconditionDigest);
  assert.equal(observed.outcome, "outcome_unknown");
  assert.equal(observed.replayAllowed, false);
  f.restart();
  assert.equal((await f.service.status(p.operationId, p.preconditionDigest)).graphPostflight, "indeterminate");
});

test("M3 concurrent native calls and identity reuse cannot dispatch twice", async () => {
  const f = fixture(); const p = await f.plan(); const rename = f.host.rename;
  let entered!: () => void; let release!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const held = new Promise<void>((resolve) => { release = resolve; });
  f.host.rename = async (plan) => { entered(); await held; return rename(plan); };
  const first = f.service.apply(p); await started;
  assert.equal((await f.service.apply(p)).outcome, "outcome_unknown");
  assert.equal((await f.service.apply({ ...p, operationId: randomUUID() })).outcome, "rejected");
  await assert.rejects(f.service.apply({ ...p, destinationPath: "Elsewhere.md" }), /identity_conflict/);
  release(); assert.equal((await first).outcome, "committed");
  assert.equal(f.writes(), 1);
});

test("M3 homonym and unresolved-to-resolved drift are never verified", async () => {
  for (const mutation of ["homonym", "new-backlink", "unresolved"]) {
    const f = fixture(); const p = await f.plan(); await f.service.apply(p); f.resolve(); f.tick(6000);
    if (mutation === "homonym") f.notes.get("Back.md")!.references[0].targetPath = "Other/Destination.md";
    if (mutation === "new-backlink") f.notes.get(p.destinationPath)!.backlinks.push({ sourcePath: "Formerly unresolved.md", count: 1 });
    if (mutation === "unresolved") f.notes.get(p.destinationPath)!.references.push({ kind: "link", targetPath: "Now found.md", unresolvedPath: null, subpath: "", anchor: "not_requested" });
    const result = await f.service.status(p.operationId, p.preconditionDigest);
    assert.equal(result.outcome, "committed");
    assert.equal(result.graphPostflight, "failed", mutation);
  }
});

test("M3 counts and anchors are in the semantic proof; physical content hashes are not the semantic proof", () => {
  const f = fixture(); const notes = [...f.notes.values()];
  const before = nativeGraphDigest(notes);
  notes[0].sha256 = digest("different physical bytes");
  assert.equal(nativeGraphDigest(notes), before);
  notes[1].references[0].anchor = "invalid";
  assert.notEqual(nativeGraphDigest(notes), before);
});

test("M3 native paths reject traversal, config, devices, ADS and case-only aliases", () => {
  for (const path of ["../X.md", "/X.md", "C:/X.md", "A\\X.md", ".obsidian/X.md", "CON.md", "a/nul.md", "X.md:secret", " a.md", "a. /b.md", "a\0.md"]) {
    assert.throws(() => nativeNotePath(path), /invalid_note_path/, path);
  }
  assert.equal(nativeNotePath("Notes/Énoncé.md"), "Notes/Énoncé.md");
  const f = fixture();
  assert.throws(() => sealNativeMove({ sourcePath: "A.md", destinationPath: "a.md", updateLinks: true,
    bindingFingerprint: "a".repeat(64), notes: [...f.notes.values()] }), /case_only/);
});


test("M3 completed acknowledgements are bounded without permanently exhausting a long-running Bridge", async () => {
  const f = fixture(); f.notes.get("Old/Source.md")!.backlinks = [];
  let source = "Old/Source.md";
  let first: NativeMoveApply | undefined;
  for (let n = 0; n < 140; n++) {
    const destination = `Moved/Note-${n}.md`;
    const plan = await f.service.preflight(source, destination);
    const request: NativeMoveApply = { contractVersion: 1, operationId: randomUUID(), sourcePath: source,
      destinationPath: destination, bindingFingerprint: plan.bindingFingerprint, preconditionDigest: plan.preconditionDigest };
    if (!first) first = request;
    assert.equal((await f.service.apply(request)).outcome, "committed");
    source = destination; f.tick(6000);
  }
  assert.equal(f.writes(), 140);
  assert.equal((await f.service.status(first!.operationId, first!.preconditionDigest)).outcome, "outcome_unknown");
});

test("M3 eviction never discards an uncertain receipt or turns it into a replay", async () => {
  const f = fixture(); const p = await f.plan();
  f.host.rename = async () => { throw new Error("uncertain native effect"); };
  assert.equal((await f.service.apply(p)).outcome, "outcome_unknown");
  f.tick(24 * 60 * 60 * 1000);
  assert.equal((await f.service.apply(p)).outcome, "outcome_unknown");
  assert.equal((await f.service.status(p.operationId, p.preconditionDigest)).outcome, "outcome_unknown");
  assert.equal(f.writes(), 0);
});

test("a missing destination folder is announced, sealed, and a different one at apply time refuses", async () => {
  const f = fixture(); f.setFolders(["New"]);
  const plan = await f.service.preflight("Old/Source.md", "New/Destination.md");
  assert.deepEqual(plan.createsFolders, ["New"]);
  assert.deepEqual(verifyNativeMovePreflight(plan), plan);
  assert.throws(() => verifyNativeMovePreflight({ ...plan, createsFolders: ["Elsewhere"] }), /invalid_move_snapshot/);
  const request = await f.plan();
  f.setFolders([]);
  assert.equal((await f.service.apply(request)).outcome, "conflict");
  f.setFolders(null);
  await assert.rejects(f.plan(), /destination_not_free/);
  assert.equal(f.writes(), 0);
});

test("a citing file with unsaved changes stops the move before its effect and is named", async () => {
  const f = fixture(); const planned = await f.plan();
  f.edit("Back.md");
  const refused = await f.plan().then(() => null, (error) => error);
  assert.deepEqual([nativeMoveRefusal(refused).error.reasonCode, (nativeMoveRefusal(refused).error as { blockingPath?: string }).blockingPath], ["note_being_edited", "Back.md"]);
  const observed = await f.service.apply(planned);
  assert.deepEqual([observed.outcome, observed.reason], ["conflict", "note_being_edited"]);
  assert.equal(LegacyMoveObservation.safeParse(observed).success, true);
  assert.equal(f.writes(), 0);
});

test("a Canvas is sealed by its cards and by the links of its text cards", () => {
  const content = JSON.stringify({ nodes: [{ type: "file", file: "A.md", subpath: "#Part" }, { type: "text", text: "[[A]] [[B#x]]" }, { type: "group", label: "[[A]]" }] });
  const canvas = canvasReferences(content, { "A.md": 2, "B.md": 1 })!;
  assert.deepEqual(canvas.cards.map((card) => [card.targetPath, card.subpath]), [["A.md", "#Part"]]);
  assert.deepEqual(canvas.links.map((link) => link.targetPath), ["A.md", "B.md"]);
  assert.equal(canvasReferences("{ broken", {}), undefined);
  // A card left on the old path is a different graph: such a move is never certified.
  const board = (file: string): NativeSemanticNote => ({ path: "Board.canvas", sha256: digest(file), backlinks: [], unresolved: [], references: canvasReferences(JSON.stringify({ nodes: [{ type: "file", file }] }), {})!.cards });
  const expected = nativeGraphDigest([board("A.md")], "A.md", "New/A.md");
  assert.equal(nativeGraphDigest([board("New/A.md")]), expected);
  assert.notEqual(nativeGraphDigest([board("A.md")]), expected);
});
