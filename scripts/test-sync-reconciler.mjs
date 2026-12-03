// Sync reconciler: overwrite detection from Sync history, repair preparation,
// proposal lifecycle and refusal of an unqualified Sync client.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

await import("./test-support/isolated-state.mjs");
const fixtureVault = mkdtempSync(path.join(os.tmpdir(), "optimike-reconciler-vault-"));
process.on("exit", () => rmSync(fixtureVault, { recursive: true, force: true }));
process.env.OBSIDIAN_RUNTIME_MODE = "headless-filesystem";
process.env.OBSIDIAN_VAULT = fixtureVault;
const { merge3 } = await import("../dist/services/syncReconciler/merge3.js");
const { detectOverwrites, prepareRepair } = await import("../dist/services/syncReconciler/detect.js");
const { SyncReconcilerLedger } = await import("../dist/services/syncReconciler/ledger.js");
const { SyncReconciler } = await import("../dist/services/syncReconciler/reconciler.js");

const sha = text => createHash("sha256").update(text).digest("hex");
const SERVER = "mcp-server";
const HUMAN = "phone";
let uid = 100;
const version = (device, ts, text) => ({ uid: uid++, device, ts, deleted: false, sha256: text === null ? null : sha(text), text });
const base = "Titre\n\nPremière section.\n\nAncre.\n\nDernière section.\n";
const insertAfter = (text, anchor, line) => text.replace(`${anchor}\n`, `${anchor}\n${line}\n`);
const write = (operationId, before, after, committedAtMs) => ({
  operationId, path: "note.md", beforeSha256: sha(before), afterSha256: sha(after), beforeText: before, afterText: after, committedAtMs,
});
const detect = (versions, ledger, extra = {}) => {
  const input = { path: "note.md", versions, ledger, serverDevices: new Set([SERVER]), deltaMs: 12_000,
    unpublishedBeforeMs: Number.MAX_SAFE_INTEGER, ...extra };
  const detection = detectOverwrites(input);
  return { input, detection, repair: prepareRepair(input, detection) };
};

// Three-way merge: two insertions at the same place keep both; overlapping edits stay a conflict.
{
  const ours = insertAfter(base, "Ancre.", "Ligne du serveur.");
  const theirs = insertAfter(base, "Ancre.", "Ligne de l'humain.");
  const merged = merge3(ours, base, theirs);
  assert.equal(merged.unresolved, 0);
  assert.ok(merged.insertionRuleUsed);
  assert.ok(merged.text.includes("Ligne du serveur.\nLigne de l'humain.\n"));
  const conflict = merge3(base.replace("Ancre.", "Ancre A."), base, base.replace("Ancre.", "Ancre B."));
  assert.equal(conflict.unresolved, 1);
  assert.match(conflict.text, /^<<<<<<< current$/mu);
  assert.equal(merge3(base, base, insertAfter(base, "Titre", "x")).text, insertAfter(base, "Titre", "x"));
}

// The server's upload replaces a human version it never received: exact ledger base.
{
  const t = 1_000_000;
  const v0 = version(HUMAN, t, base);
  const human = insertAfter(base, "Ancre.", "Ajout humain.");
  const v1 = version(HUMAN, t + 20_000, human);
  const server = insertAfter(base, "Première section.", "Ajout serveur.");
  const v2 = version(SERVER, t + 20_100, server);
  const { detection, repair } = detect([v0, v1, v2], [write("op-1", base, server, t + 15_000)]);
  assert.equal(detection.findings.length, 1);
  assert.equal(detection.findings[0].kind, "server_overwrote_other");
  assert.deepEqual(detection.findings[0].missingLines, ["Ajout humain."]);
  assert.equal(repair.status, "proposed");
  assert.ok(repair.text.includes("Ajout humain.") && repair.text.includes("Ajout serveur."));
  assert.ok(detection.publishedOperations.has("op-1"));
}

// The ledger base tells a deliberate server deletion of a line received 5 s earlier from a loss.
{
  const t = 1_500_000;
  const v0 = version(HUMAN, t, base);
  const human = insertAfter(base, "Ancre.", "À retirer.");
  const v1 = version(HUMAN, t + 20_000, human);
  const v2 = version(SERVER, t + 25_000, base);
  const { detection } = detect([v0, v1, v2], [write("op-1b", human, base, t + 24_000)]);
  assert.deepEqual(detection.findings, []);
  assert.equal(detection.bases.get(v2.uid), human);
}

// A person completing or erasing their own line seconds later is no loss (own previous version is known).
{
  const t = 1_600_000;
  const s1 = insertAfter(base, "Titre", "Ligne serveur.");
  const typed = insertAfter(s1, "Ancre.", "Idée : appeler Paul");
  const v = [version(HUMAN, t, base), version(SERVER, t + 100_000, s1), version(HUMAN, t + 200_000, typed),
    version(HUMAN, t + 208_000, typed.replace("Paul", "Paul demain matin")), version(HUMAN, t + 214_000, s1)];
  assert.deepEqual(detect(v, [write("op-1c", base, s1, t + 99_000)]).detection.findings, []);
}

// One lost occurrence of a repeated line is a loss; the repair restores the count.
{
  const t = 1_700_000;
  const start = insertAfter(base, "Titre", "- [ ] Relire");
  const s1 = insertAfter(start, "Ancre.", "- [ ] Relire");
  const h1 = insertAfter(start, "Dernière section.", "Ajout humain.");
  const { detection, repair } = detect([version(HUMAN, t, start), version(SERVER, t + 100_000, s1), version(HUMAN, t + 100_500, h1)],
    [write("op-1d", start, s1, t + 99_000)]);
  assert.ok(detection.findings.every(f => f.missingLines.every(line => line === "- [ ] Relire")));
  // The replay sees it, and so does the check of the server's own written bytes.
  assert.ok(detection.findings.some(f => f.kind === "server_content_missing" && f.certainty === "intent_unknown"));
  assert.equal(repair.text.split("\n").filter(line => line === "- [ ] Relire").length, 2);
}

// Content written by the server that disappeared without trace of the server's intent is reported,
// even long after its upload (U8 becomes a low-severity alert, U9 is no longer silent). A line the
// server removed itself is not.
{
  const t = 1_750_000;
  const s1 = insertAfter(base, "Ancre.", "Ligne de l'agent.");
  const history = [version(HUMAN, t, base), version(SERVER, t + 100_000, s1)];
  history.push(version(HUMAN, t + 120_000, base));
  const silentDrop = detect(history, [write("op-1k", base, s1, t + 99_000)]);
  assert.deepEqual(silentDrop.detection.findings.map(f => [f.kind, f.certainty, f.missingLines]),
    [["server_content_missing", "intent_unknown", ["Ligne de l'agent."]]]);
  const own = detect([version(HUMAN, t, base), version(SERVER, t + 100_000, s1), version(SERVER, t + 200_000, base)],
    [write("op-1k", base, s1, t + 99_000), write("op-1l", s1, base, t + 199_000)]);
  assert.deepEqual(own.detection.findings, []);
}

// A value its author replaced later is not lost; only the last value overwritten is.
{
  const t = 1_800_000;
  const start = insertAfter(base, "Ancre.", "Budget : 100 €");
  const s1 = start.replace("100 €", "120 €");
  const s2 = s1.replace("120 €", "130 €");
  const h1 = insertAfter(start, "Titre", "Ajout humain.");
  const { detection } = detect([version(HUMAN, t, start), version(SERVER, t + 60_000, s1), version(SERVER, t + 120_000, s2),
    version(HUMAN, t + 120_400, h1)], [write("op-1e", start, s1, t + 59_000), write("op-1f", s1, s2, t + 119_000)]);
  assert.deepEqual([...new Set(detection.findings.flatMap(f => f.missingLines))], ["Budget : 130 €"]);
}

// A server write based on a state the Sync client merged (never uploaded as such) uses the ledger
// bytes as its base: the server correcting its own line is no loss.
{
  const t = 1_900_000;
  const s1 = insertAfter(base, "Ancre.", "Ligne serveur v1.");
  const h1 = insertAfter(base, "Titre", "Ajout humain.");
  const merged = insertAfter(s1, "Titre", "Ajout humain.");
  const s2 = merged.replace("v1.", "v2.");
  const { detection } = detect([version(HUMAN, t, base), version(SERVER, t + 60_000, s1), version(HUMAN, t + 90_000, h1),
    version(SERVER, t + 150_000, s2)], [write("op-1g", base, s1, t + 59_000), write("op-1h", merged, s2, t + 149_000)]);
  assert.deepEqual(detection.findings.flatMap(f => f.missingLines), []);
}

// A note deleted or renamed right after a server write: unknown when the write is nowhere else.
{
  const t = 1_950_000;
  const s1 = insertAfter(base, "Ancre.", "Écriture serveur.");
  const before = [version(HUMAN, t, base), version(SERVER, t + 100_000, s1)];
  const history = [...before, { ...version(HUMAN, t + 101_000, null), deleted: true }];
  const unknown = detect(history, [write("op-1i", base, s1, t + 99_500)]).detection.findings;
  assert.deepEqual(unknown.map(f => [f.kind, f.certainty, f.missingLines]), [["deleted_after_server_write", "unknown", ["Écriture serveur."]]]);
  // A neighbour holding the write explains a rename, but never silences the journal: the deletion stays in the digest.
  assert.deepEqual(detect(history, [write("op-1i", base, s1, t + 99_500)], { siblingTexts: [s1] }).detection.findings
    .map(f => [f.kind, f.severity, f.reason, f.missingLines]), [["server_content_missing", "digest", "ledger_invariant_deleted", ["Écriture serveur."]]]);
  // The finding is exposed with a proposal: the content the server last wrote.
  const { repair } = detect(history, [write("op-1i", base, s1, t + 99_500)]);
  assert.equal(repair.status, "conflict");
  assert.equal(repair.text, s1);
}

// The server's own copy that stays different from the Sync head is compared too.
{
  const t = 1_960_000;
  const h1 = insertAfter(base, "Ancre.", "Décision humaine.");
  const history = [version(HUMAN, t, base), version(HUMAN, t + 100_000, h1)];
  const { detection } = detect(history, [], { localText: base });
  assert.deepEqual(detection.findings.map(f => [f.kind, f.missingLines]), [["local_copy_diverged", ["Décision humaine."]]]);
  assert.deepEqual(detect(history, [], { localText: h1 }).detection.findings, []);
}

// A conflict copy whose edit removed a line still in the note is presented for a person to settle.
{
  const t = 1_980_000;
  const start = insertAfter(base, "Ancre.", "Statut : en ligne");
  const s1 = insertAfter(start, "Titre", "Écriture serveur.");
  const offline = start.replace("en ligne", "hors ligne");
  const copyPath = "note (Conflicted copy phone 202611301420).md";
  const copy = { path: copyPath, versions: [version(HUMAN, t + 200_000, offline)], localText: offline };
  const { detection, repair } = detect([version(HUMAN, t, start), version(SERVER, t + 100_000, s1)], [write("op-1j", start, s1, t + 99_000)],
    { conflictCopies: [copy] });
  assert.deepEqual(detection.findings.map(f => [f.kind, f.revivedLines]), [["conflict_copy_pending", ["Statut : en ligne"]]]);
  assert.ok(repair.text.includes("Statut : hors ligne") && !repair.text.includes("Statut : en ligne") && repair.text.includes("Écriture serveur."));
}

// Another device overwrites a published server write.
{
  const t = 2_000_000;
  const v0 = version(SERVER, t, base);
  const server = insertAfter(base, "Ancre.", "Ajout serveur.");
  const v1 = version(SERVER, t + 30_000, server);
  const v2 = version(HUMAN, t + 30_050, insertAfter(base, "Ancre.", "Ajout humain."));
  const { detection, repair } = detect([v0, v1, v2], [write("op-2", base, server, t + 29_000)]);
  assert.equal(detection.findings[0].kind, "other_overwrote_server");
  assert.equal(detection.findings[0].operationId, "op-2");
  assert.equal(repair.status, "proposed");
  assert.ok(repair.text.includes("Ajout humain.\nAjout serveur.\n") || repair.text.includes("Ajout serveur.\nAjout humain.\n"));
}

// Deliberate edits received long before are not losses, including a repeated task label.
{
  const t = 3_000_000;
  const start = `${base}- [ ] Relire\n- [ ] Tâche A\n- [ ] Tâche B\n`;
  const v0 = version(HUMAN, t, start);
  const server = start.replace("- [ ] Tâche A\n", "- [ ] Tâche A\n- [ ] Relire\n");
  const v1 = version(SERVER, t + 5_000, server);
  const human = server.replace("- [ ] Tâche B", "- [x] Tâche B");
  const v2 = version(HUMAN, t + 40_000, human);
  const withoutLine = human.replace("Dernière section.\n", "");
  const v3 = version(HUMAN, t + 80_000, withoutLine);
  const { detection, repair } = detect([v0, v1, v2, v3], [write("op-3", start, server, t + 4_000)]);
  assert.deepEqual(detection.findings, []);
  assert.equal(repair, undefined);
}

// A server write that reached no version is reported and replayed from the ledger.
{
  const t = 4_000_000;
  const v0 = version(HUMAN, t, base);
  const server = insertAfter(base, "Ancre.", "Jamais envoyé.");
  const v1 = version(HUMAN, t + 60_000, insertAfter(base, "Titre", "Humain plus tard."));
  const { detection, repair } = detect([v0, v1], [write("op-4", base, server, t + 1_000)]);
  assert.ok(detection.findings.some(f => f.kind === "server_write_never_published" && f.operationId === "op-4"));
  assert.ok(detection.findings.every(f => f.operationId === "op-4"));
  assert.ok(repair.text.includes("Jamais envoyé.") && repair.text.includes("Humain plus tard."));
  // Too recent to judge: the Sync client may not have uploaded it yet.
  assert.deepEqual(detect([v0, v1], [write("op-4", base, server, t + 1_000)], { unpublishedBeforeMs: t }).detection.findings, []);
}

// Managed date values are not edits: an overwritten updated_at is no loss, and a repair keeps the head's value.
{
  const t = 4_500_000;
  const dated = (stamp, body) => `---\nupdated_at: ${stamp}\n---\n${body}`;
  const v0 = version(HUMAN, t, dated("10:00", base));
  const server = dated("10:01", insertAfter(base, "Ancre.", "Ajout serveur."));
  const v1 = version(SERVER, t + 30_000, server);
  const human = dated("10:02", insertAfter(base, "Titre", "Ajout humain."));
  const v2 = version(HUMAN, t + 30_050, human);
  const managed = { managedKeys: ["updated_at", "created_at"] };
  const { detection, repair } = detect([v0, v1, v2], [write("op-4b", v0.text, server, t + 29_000)], managed);
  assert.deepEqual([...new Set(detection.findings.flatMap(f => f.missingLines))], ["Ajout serveur."]);
  assert.equal(repair.status, "proposed");
  assert.ok(repair.text.startsWith("---\nupdated_at: 10:02\n---\n") && repair.text.split("\n").filter(l => l === "Ajout serveur.").length === 1);
  const onlyDates = version(HUMAN, t + 31_000, dated("10:03", insertAfter(base, "Ancre.", "Ajout serveur.")));
  assert.deepEqual(detect([v0, v1, onlyDates], [write("op-4b", v0.text, server, t + 29_000)], managed).detection.findings, []);
}

// A note deleted upstream long after a server write is a deliberate act: no alert, the journal's lines go to the digest.
{
  const t = 5_000_000;
  const v0 = version(SERVER, t, insertAfter(base, "Ancre.", "Ajout serveur."));
  const gone = { ...version(HUMAN, t + 60_000, null), deleted: true };
  assert.deepEqual(detect([v0, gone], [write("op-5", base, v0.text, t - 1_000)]).detection.findings.map(f => [f.severity, f.reason, f.missingLines]),
    [["digest", "ledger_invariant_deleted", ["Ajout serveur."]]]);
}

// Server lines kept only in a conflict copy are not lost but are still reported (nobody is told
// otherwise); an overwritten copy is a loss.
{
  const t = 6_000_000;
  const v0 = version(SERVER, t, base);
  const server = insertAfter(base, "Ancre.", "Ajout serveur.");
  const v1 = version(SERVER, t + 30_000, server);
  const v2 = version(HUMAN, t + 30_050, insertAfter(base, "Ancre.", "Ajout humain."));
  const copyPath = "note (Conflicted copy phone 202611301200).md";
  const c1 = version(SERVER, t + 30_100, server);
  const kept = detect([v0, v1, v2], [write("op-6", base, server, t + 29_000)],
    { conflictCopies: [{ path: copyPath, versions: [c1], localText: server }] });
  assert.deepEqual(kept.detection.findings.map(f => [f.kind, f.reason, f.missingLines]),
    [["server_content_missing", "kept_in_conflict_copy", ["Ajout serveur."]]]);
  const c2 = version(SERVER, t + 30_200, insertAfter(base, "Titre", "Autre conflit."));
  const lost = detect([v0, v1, v2], [write("op-6", base, server, t + 29_000)],
    { conflictCopies: [{ path: copyPath, versions: [c1, c2], localText: c2.text }] });
  assert.ok(lost.detection.findings.some(f => f.missingLines.includes("Ajout serveur.")));
}

// Service: one proposal per head, never applied, cleared once the head is repaired.
{
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "optimike-reconciler-")));
  try {
    const vault = path.join(root, "vault");
    mkdirSync(vault);
    const t = 7_000_000;
    const server = insertAfter(base, "Première section.", "Ajout serveur.");
    writeFileSync(path.join(vault, "note.md"), server);
    let versions = [version(HUMAN, t, base), version(HUMAN, t + 20_000, insertAfter(base, "Ancre.", "Ajout humain.")),
      version(SERVER, t + 20_100, server)];
    let reads = 0;
    const history = { list: async () => { reads++; return { versions, complete: true }; }, state: () => ({ state: "ready" }), close() {} };
    let now = t + 30_000;
    const ledger = new SyncReconcilerLedger(path.join(root, "state", "reconciler.sqlite"));
    const reconciler = new SyncReconciler({ vaultRoot: vault, ledger, history, serverDevices: [SERVER], now: () => now });
    reconciler.recordWrite({ ...write("op-7", base, server, t + 15_000) });
    const [first] = await reconciler.checkAll();
    assert.equal(first.proposalStatus, "proposed");
    assert.equal(reconciler.operation("op-7").state, "uploaded");
    assert.equal(reconciler.operation("op-7").proposalId, first.proposalId);
    assert.equal(readFileSync(path.join(vault, "note.md"), "utf8"), server, "a proposal never touches the vault");
    now += 1_000;
    const [again] = await reconciler.checkAll();
    assert.equal(again.proposalId, first.proposalId);
    assert.equal(reconciler.status().openProposals, 1);
    assert.equal(reconciler.status().applyPolicy, "never_automatic");
    const repaired = reconciler.proposals()[0].text;
    versions = [...versions, version(SERVER, now + 1_000, repaired)];
    reconciler.recordWrite({ ...write("op-8", server, repaired, now) });
    now += 20_000;
    const [after] = await reconciler.checkAll();
    assert.deepEqual(after.findings, []);
    assert.equal(reconciler.status().openProposals, 0);
    assert.equal(reconciler.proposals("cleared").length, 1);
    assert.ok(reads >= 3);
    ledger.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// Notifications: uncertain findings of a note are grouped (one per day); a proven loss always notifies, even
// when the note was notified earlier that day for an uncertain finding.
{
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "optimike-notify-")));
  try {
    const ledger = new SyncReconcilerLedger(path.join(root, "state", "reconciler.sqlite"));
    const history = { list: async () => ({ versions: [], complete: true }), state: () => ({ state: "ready" }), close() {} };
    const reconciler = new SyncReconciler({ vaultRoot: root, ledger, history, serverDevices: [SERVER], now: () => 0 });
    const T = 16_000_000;
    const row = (id, findings) => ({ id, path: "n.md", headUid: 1, headSha256: null, status: "proposed", state: "open", text: "",
      findings, createdAtMs: T, updatedAtMs: T });
    const uncertain = { kind: "server_content_missing", path: "n.md", operationId: "w1", missingLines: ["- À relire"], revivedLines: [],
      certainty: "intent_unknown", severity: "alert", reason: "ambiguous_occurrence" };
    const proven = { kind: "server_content_missing", path: "n.md", operationId: "w2", missingLines: ["Ligne serveur."], revivedLines: [],
      certainty: "intent_unknown", severity: "alert" };
    reconciler.notify(row("p1", [uncertain]), T);
    assert.equal(ledger.notice("n.md").proposalId, "p1", "first finding notifies");
    reconciler.notify(row("p2", [uncertain]), T + 60_000);
    assert.equal(ledger.notice("n.md").proposalId, "p1", "repeated uncertain finding is grouped");
    reconciler.notify(row("p3", [uncertain, proven]), T + 120_000);
    assert.equal(ledger.notice("n.md").proposalId, "p3", "a proven loss notifies the same day");
    reconciler.notify(row("p4", [uncertain, proven]), T + 180_000);
    assert.equal(ledger.notice("n.md").proposalId, "p3", "the same proven loss does not notify twice");
    ledger.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// The history adapter refuses a client release that is not qualified.
{
  const root = mkdtempSync(path.join(os.tmpdir(), "optimike-adapter-"));
  try {
    const adapter = fileURLToPath(new URL("./obsidian-sync-history-adapter.mjs", import.meta.url));
    for (const [version, body] of [["0.0.15", "console.log(1)"], ["0.0.14", "console.log(2)"]]) {
      writeFileSync(path.join(root, "cli.js"), body);
      writeFileSync(path.join(root, "package.json"), JSON.stringify({ version }));
      const result = spawnSync(process.execPath, [adapter, "--ob-cli", path.join(root, "cli.js"), "--path", root], { encoding: "utf8" });
      assert.equal(result.status, 3);
      const message = JSON.parse(result.stdout.trim().split("\n")[0]);
      assert.equal(message.type, "refused");
      assert.equal(message.reason, "unqualified_client");
      assert.equal(message.client.version, version);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// Server lines are followed at their place: the same text written by a person elsewhere, even in the
// same section, cannot hide a lost server occurrence (V3, V4b, repetee scenario).
{
  const B = "# N\n\n## A\nalpha\n\n## B\nbeta\n\n## C\ngamma\n";
  const at = (text, anchor, line) => text.replace(anchor + "\n", anchor + "\n" + line + "\n");
  const t = 8_000_000;
  // V3: the server inserts under "## B", the head is a person's version with the same text after "beta".
  {
    const after = at(B, "## B", "- À relire");
    const h = [version(HUMAN, t, B), version(SERVER, t + 31_000, after)];
    h.push(version(HUMAN, t + 33_000, at(B, "beta", "- À relire")));
    const { detection, repair } = detect(h, [write("v3", B, after, t + 30_000)]);
    assert.ok(detection.findings.some(f => f.kind === "server_content_missing" && f.missingLines.includes("- À relire")));
    assert.ok(repair.text.includes("## B\n- À relire\nbeta\n- À relire"));
  }
  // V4b: the line is already repeatable, the person's occurrence is in the same section.
  {
    const b0 = at(B, "beta", "- À relire");
    const after = at(b0, "## B", "- À relire");
    const h = [version(HUMAN, t, b0), version(SERVER, t + 31_000, after)];
    h.push(version(HUMAN, t + 33_000, b0.replace("beta\n- À relire\n", "beta\n- À relire\n- À relire\n")));
    assert.ok(detect(h, [write("v4b", b0, after, t + 30_000)]).detection.findings
      .some(f => f.kind === "server_content_missing" && f.missingLines.includes("- À relire")));
  }
  // Repetee: four rounds; the server's copy loses one of its own occurrences between two writes while
  // a person keeps adding the same text after "beta". One server occurrence is missing at its place.
  {
    let text = B;
    const ledger = [];
    const h = [version(HUMAN, t, B)];
    for (let r = 0; r < 4; r++) {
      const before = r === 2 ? text.replace("## B\n- Même texte\n", "## B\n") : text;
      const after = at(before, "## B", "- Même texte");
      ledger.push(write(`rep${r}`, before, after, t + 10_000 + r * 30_000));
      text = at(after, "beta", "- Même texte");
      h.push(version(SERVER, t + 11_000 + r * 30_000, after));
      h.push(version(HUMAN, t + 12_000 + r * 30_000, text));
    }
    const missing = detect(h, ledger).detection.findings.filter(f => f.kind === "server_content_missing").flatMap(f => f.missingLines);
    assert.deepEqual(missing, ["- Même texte"]);
  }
  // V5: note deleted 20 s after a server write that never reached Sync. V5b: the same line in another
  // note of the folder, but not at its place, does not hide it; a renamed copy does.
  {
    const after = at(B, "## C", "Écriture serveur avant renommage.");
    const h = [version(HUMAN, t, B)];
    h.push({ ...version(HUMAN, t + 20_000, null), deleted: true });
    assert.equal(detect(h, [write("v5", B, after, t)]).detection.findings[0]?.kind, "deleted_after_server_write");
    assert.equal(detect(h, [write("v5", B, after, t)], { siblingTexts: ["# Autre\nÉcriture serveur avant renommage.\n"] }).detection.findings.length, 1);
    assert.deepEqual(detect(h, [write("v5", B, after, t)], { siblingTexts: [after] }).detection.findings.map(f => [f.severity, f.reason]),
      [["digest", "ledger_invariant_deleted"]]);
  }
  // V8b and D3: converting CRLF to LF (and dropping a BOM) is no loss; managed dates in CRLF frontmatter stay ignored.
  {
    const crlf = "﻿---\r\nupdated_at: 10:00\r\n---\r\n" + B.replace(/\n/g, "\r\n");
    const after = crlf.replace("## C\r\n", "## C\r\nAjout serveur CRLF.\r\n").replace("10:00", "10:01");
    const h = [version(HUMAN, t, crlf), version(SERVER, t + 31_000, after)];
    h.push(version(HUMAN, t + 80_000, after.replace(/\r\n/g, "\n").replace("﻿", "").replace("10:01", "10:02")));
    assert.deepEqual(detect(h, [write("v8b", crlf, after, t + 30_000)], { managedKeys: ["updated_at"] }).detection.findings, []);
  }
  // Live course 6: a Sync merge keeps one copy of the same line inserted at the same place by the server
  // and by a person. No version shows the loss; the server's journal does.
  const ambiguous = d => d.detection.findings.filter(f => f.reason === "ambiguous_occurrence").flatMap(f => f.missingLines);
  {
    // The server copy merged the person's version before the next write (the write itself never uploaded).
    const S = at(B, "## C", "- À relire");
    const w1 = at(S, "## C", "- À relire");
    const mine = at(at(S, "## C", "- À relire"), "alpha", "Note de k.");
    const merged = at(w1, "alpha", "Note de k.");
    const w2 = at(merged, "## A", "Pose serveur 2.");
    const h = [version(HUMAN, t, S), version(HUMAN, t + 35_000, mine), version(SERVER, t + 61_000, w2)];
    assert.deepEqual(ambiguous(detect(h, [write("m1", S, w1, t + 30_000), write("m2", merged, w2, t + 60_000)])), ["- À relire"]);
  }
  {
    // Two writes in a row never uploaded on their own; the second result is uploaded over the person's version.
    const S = at(B, "## C", "- À relire");
    const w1 = at(S, "## C", "- À relire");
    const w2 = at(w1, "## C", "- À relire");
    const h = [version(HUMAN, t, S), version(HUMAN, t + 62_000, at(S, "## C", "- À relire")), version(SERVER, t + 64_000, w2)];
    assert.deepEqual(ambiguous(detect(h, [write("c1", S, w1, t + 30_000), write("c2", w1, w2, t + 63_000)])), ["- À relire"]);
    // Witness: the person's version already held the server's first write; nothing is lost.
    const h2 = [version(HUMAN, t, S), version(SERVER, t + 31_000, w1), version(HUMAN, t + 62_000, w1), version(SERVER, t + 64_000, w2)];
    assert.deepEqual(ambiguous(detect(h2, [write("c1", S, w1, t + 30_000), write("c2", w1, w2, t + 63_000)])), []);
  }
  {
    // Course 5: the server's upload replaced a person's occurrence it never received; a later version
    // that restores it clears the finding.
    const B0 = at(B, "## B", "- À relire");
    const S = at(B0, "## C", "- À relire");
    const w = at(S, "## B", "- À relire");
    const theirs = at(S, "## C", "- À relire");
    const h = [version(HUMAN, t, B0), version(SERVER, t + 31_000, S), version(HUMAN, t + 63_500, theirs), version(SERVER, t + 64_000, w)];
    const ledger = [write("u0", B0, S, t + 30_000), write("u1", S, w, t + 63_000)];
    assert.deepEqual(ambiguous(detect(h, ledger)), ["- À relire"]);
    // Course 7: the person's version kept in a conflict copy is presented, not lost.
    const copy = { path: "note (Conflicted copy mcp-server 202611301735).md", versions: [], localText: theirs };
    assert.deepEqual(ambiguous(detect(h, ledger, { conflictCopies: [copy] })), []);
    h.push(version(HUMAN, t + 90_000, at(w, "## C", "- À relire")));
    assert.deepEqual(ambiguous(detect(h, ledger)), []);
  }
}

// Third counter-review (v3): one server write, a person's concurrent version (12 s window, not proven
// received) becomes the head. Every lost server line must be an alert citing it. Live scenarios: ancres = N2,
// voisine = N1, debut = N3b, fin = N3, retard = N1c, v3 = V3, reunion = N8.
{
  const K = "phone-k";
  const L = "laptop-l";
  const T = 12_000_000;
  const B = "# N\n\n## A\nalpha\n\n## B\nbeta\n\n## C\ngamma\n";
  const ins = (text, anchor, line) => {
    assert.equal(text.split(anchor + "\n").length, 2, anchor);
    return text.replace(anchor + "\n", anchor + "\n" + line + "\n");
  };
  const race = (base, after, head, late = false) => {
    const h = [version(K, T, base), version(SERVER, T + 31_000, after), version(late ? L : K, T + (late ? 80_000 : 33_000), head)];
    return detect(h, [write("v3", base, after, T + 30_000)], { managedKeys: ["created_at", "updated_at"] }).detection;
  };
  const alerts = (detection, line) => detection.findings.some(f => (f.severity ?? "alert") === "alert" && f.missingLines.includes(line));
  const R = "- À relire";
  const DAYS = "# Semaine\n\n## Lundi\n### Matin\n- café\n### Soir\n- sport\n\n## Mardi\n### Matin\n- café\n### Soir\n- sport\n";
  const pre = ins(B, "## B", R);
  const days = (text, day, line) => text.replace(`## ${day}\n### Matin\n`, `## ${day}\n### Matin\n${line}\n`);
  const contract = "- Relire le contrat";
  const meeting = "- Préparer la réunion de lundi matin";
  const withMeeting = ins(B, "## B", meeting);
  const cases = [
    ["V3 / v3", B, ins(B, "## B", R), ins(B, "beta", R), R],
    ["N1 / voisine", pre, ins(pre, "## B", R), ins(pre, "beta", R), R],
    ["N1b", pre, ins(pre, "## B", R), ins(pre, "## C", "Note de k."), R],
    ["N1c / retard", pre, ins(pre, "## B", R), ins(pre, "## C", "Note de l."), R, true],
    ["N2 / ancres", DAYS, days(DAYS, "Mardi", contract), days(DAYS, "Lundi", contract), contract],
    ["N2b", days(DAYS, "Lundi", contract), days(days(DAYS, "Lundi", contract), "Mardi", contract),
      days(DAYS, "Lundi", contract).replace("## Mardi\n### Matin\n- café\n### Soir\n- sport\n", "## Mardi\n### Matin\n- café\n### Soir\n- sport\n- étirements\n"), contract],
    ["N3 / fin", B, B + R + "\n", B + "Note de k.\n" + R + "\n", R],
    ["N3b / debut", B, R + "\n" + B, "Note de k.\n" + R + "\n" + B, R],
    ["N4", "Idée\n", "Idée\n- À faire\n", "Idée reformulée\n- À faire\n", "- À faire"],
    ["N4b", "Idée\n", "Idée\n- À faire\n", "Idée\nAutre chose\n", "- À faire"],
    ["N5", "# N\n\n## B\n\n   \nbeta\n", "# N\n\n## B\n\n- Ligne serveur\n   \nbeta\n", "# N\n\n## B\n\n   \nbeta\n- Ligne serveur\n", "- Ligne serveur"],
    ["N6", "---\nstatut: actif\npriorite: 2\n---\n" + B, "---\nstatut: sommeil\npriorite: 2\n---\n" + B,
      "---\nstatut: pause\npriorite: 4\n---\n" + B, "statut: sommeil"],
    ["N7", ins(B, "## B", "- [ ] Appeler Paul"), ins(B, "## B", "- [x] Appeler Paul ✅ 2026-11-30"), ins(B, "## B", "- [ ] Appeler Paul lundi"),
      "- [x] Appeler Paul ✅ 2026-11-30"],
    ["N8 / reunion", withMeeting, withMeeting.replace(meeting, meeting + " (salle B)"), withMeeting.replace(meeting, "- Préparer la réunion de lundi"),
      meeting + " (salle B)"],
    ["N8b", ins(B, "## B", "Budget : 100 €"), ins(B, "## B", "Budget : 120 €"), ins(B, "## B", "Budget : 100 € (validé)"), "Budget : 120 €"],
    ["N8c", withMeeting, withMeeting.replace(meeting, meeting + " (salle B)"), ins(withMeeting, "## C", "Note de k."), meeting + " (salle B)"],
  ];
  for (const [id, base, after, head, line, late] of cases) assert.ok(alerts(race(base, after, head, late), line), id);
  // Witness (v3 fin/debut without loss): the person's line and its own copy follow the server's; both
  // copies survive, split by the person's line.
  const split = race(B, B + R + "\n", B + R + "\nNote de k.\n" + R + "\n").findings.filter(f => f.kind === "server_content_missing");
  assert.deepEqual(split, []);
  // A repeated run without an annotation is ambiguous through the inclusive reception window.
  for (const copies of [1, 2]) {
    const after = B + (R + "\n").repeat(copies);
    const head = B + (R + "\n").repeat(2 * copies);
    for (const skewMs of [0, 1, 3_000, 12_000, 12_001]) {
      const h = [version(K, T, B), version(SERVER, T + 31_000, after), version(K, T + 31_000 + skewMs, head)];
      const findings = detect(h, [write("repeated-run", B, after, T + 30_000)]).detection.findings;
      assert.equal(findings.filter(f => f.kind === "server_content_missing" && f.reason === "reception_not_proven")
        .flatMap(f => f.missingLines).filter(line => line === R).length, skewMs <= 12_000 ? copies : 0,
        `${copies} server copies, ${skewMs} ms`);
    }
  }
  // Witnesses: the person received the server's version (outside the window) and edited elsewhere, or
  // added a line next to the server's: nothing is lost.
  const quiet = (base, after, head) => {
    const h = [version(K, T, base), version(SERVER, T + 31_000, after), version(K, T + 90_000, head)];
    return detect(h, [write("q", base, after, T + 30_000)]).detection.findings.filter(f => f.kind === "server_content_missing" ||
      f.kind === "check_unverified");
  };
  assert.deepEqual(quiet(DAYS, days(DAYS, "Mardi", contract), days(days(DAYS, "Mardi", contract), "Lundi", "- thé")), []);
  assert.deepEqual(quiet(B, B + R + "\n", B + "Note de k.\n" + R + "\n"), []);
  assert.deepEqual(quiet(pre, ins(pre, "## B", R), ins(ins(pre, "## B", R), "## C", "Note de k.")), []);
}

// Fourth counter-review (v4). W11, W13: a person rewrote both neighbours of a server line before receiving
// it, then the server wrote again in the note: the loss is an alert, never silence. W3: frontmatter keys
// sorted by a plugin while the server set a value; W3b: sorted after receiving it (no loss). W10: the
// place is gone, the proposal needs a person.
{
  const K = "phone-k";
  const T = 14_000_000;
  const J = (...xs) => xs.join("\n") + "\n";
  const runW = (versions, ledger) => {
    const input = { path: "note.md", versions, ledger, serverDevices: new Set([SERVER]), deltaMs: 12_000, unpublishedBeforeMs: Number.MAX_SAFE_INTEGER,
      managedKeys: ["created_at", "updated_at"] };
    const detection = detectOverwrites(input);
    return { detection, repair: prepareRepair(input, detection) };
  };
  const alertOn = (d, line) => d.findings.some(f => (f.severity ?? "alert") === "alert" && f.missingLines.includes(line));
  const b = J("# N", "", "## A", "alpha", "omega", "", "## C", "gamma");
  const a1 = J("# N", "", "## A", "alpha", "Ligne S1.", "omega", "", "## C", "gamma");
  const hk = J("# N", "", "## A", "alpha (k)", "omega (k)", "", "## C", "gamma");
  const a2 = J("# N", "", "## A", "alpha (k)", "omega (k)", "", "## C", "Seconde serveur.", "gamma");
  const w11 = runW([version(K, T, b), version(SERVER, T + 31_000, a1), version(K, T + 80_000, hk), version(SERVER, T + 101_000, a2)],
    [write("w11a", b, a1, T + 30_000), write("w11b", hk, a2, T + 100_000)]);
  assert.ok(alertOn(w11.detection, "Ligne S1."), "W11");
  const p = J("# N", "", "## A", "para un", "para deux", "", "## C", "gamma");
  const p1 = J("# N", "", "## A", "para un", "Ligne S1.", "para deux", "", "## C", "gamma");
  const pk = J("# N", "", "## A", "Paragraphe réécrit par k.", "", "## C", "gamma");
  const p2 = J("# N", "", "## A", "Paragraphe réécrit par k.", "", "## C", "Seconde serveur.", "gamma");
  const w13 = runW([version(K, T, p), version(SERVER, T + 31_000, p1), version(K, T + 80_000, pk), version(SERVER, T + 101_000, p2)],
    [write("w13a", p, p1, T + 30_000), write("w13b", pk, p2, T + 100_000)]);
  assert.ok(alertOn(w13.detection, "Ligne S1."), "W13");
  const fmBase = "---\nstatut: actif\npriorite: 2\ntags:\n  - projet\n---\n# N\n\n## B\nbeta\n";
  const fmServer = fmBase.replace("statut: actif", "statut: clos");
  const w3 = runW([version(K, T, fmBase), version(SERVER, T + 31_000, fmServer),
    version(K, T + 80_000, "---\npriorite: 2\nstatut: actif\ntags:\n  - projet\n---\n# N\n\n## B\nbeta\n")], [write("w3", fmBase, fmServer, T + 30_000)]);
  assert.ok(alertOn(w3.detection, "statut: clos"), "W3");
  assert.equal(w3.repair.text.split("\n").filter(l => l.startsWith("statut:")).length, 1, "W3 repair has one statut key");
  const w3b = runW([version(K, T, fmBase), version(SERVER, T + 31_000, fmServer),
    version(K, T + 80_000, "---\npriorite: 2\nstatut: clos\ntags:\n  - projet\n---\n# N\n\n## B\nbeta\n")], [write("w3b", fmBase, fmServer, T + 30_000)]);
  assert.deepEqual(w3b.detection.findings, [], "W3b");
  const w10 = runW([version(K, T, b), version(SERVER, T + 31_000, a1), version(K, T + 80_000, hk)], [write("w10", b, a1, T + 30_000)]);
  assert.ok(alertOn(w10.detection, "Ligne S1."), "W10");
  assert.equal(w10.repair.status, "conflict", "W10 repair needs a person");
  assert.ok(w10.repair.text.endsWith("Ligne S1.\n"), "W10 repair keeps a final newline");
  // A repair whose frontmatter would carry a duplicated key is not offered.
  const dup = runW([version(K, T, fmBase), version(SERVER, T + 31_000, fmServer.replace("priorite: 2\n", "priorite: 2\nstatut: archive\n")),
    version(K, T + 80_000, fmBase)], [write("dup", fmBase, fmServer.replace("priorite: 2\n", "priorite: 2\nstatut: archive\n"), T + 30_000)]);
  // (Values that cannot go back safely are presented in a conflict block after the note, never inside the frontmatter.)
  const frontmatterOfText = text => { const lines = text.split("\n"); const end = lines.indexOf("---", 1); return lines[0] === "---" && end > 0 ? lines.slice(1, end) : []; };
  assert.ok(!dup.repair || dup.repair.status === "unverified" || frontmatterOfText(dup.repair.text).filter(l => l.startsWith("statut:")).length <= 1);
}

// Fifth counter-review (v5): eight constructed losses that left no finding (X2b, X2c, X4, X4d, X5, X5a, X6,
// X10) and their witnesses (X2, X4b, X6b, X10b alert; X5d, where the server replaces the value itself, stays
// clean). The ledger invariant covers them whatever the heuristics conclude.
{
  const K = "phone-k";
  const L = "laptop-l";
  const T = 15_000_000;
  const J = (...xs) => xs.join("\n") + "\n";
  const runX = (versions, ledger) => {
    const input = { path: "note.md", versions, ledger, serverDevices: new Set([SERVER]), deltaMs: 12_000, unpublishedBeforeMs: Number.MAX_SAFE_INTEGER,
      managedKeys: ["created_at", "updated_at"] };
    const detection = detectOverwrites(input);
    return { detection, repair: prepareRepair(input, detection) };
  };
  const alertOn = (d, line) => d.findings.some(f => (f.severity ?? "alert") === "alert" && f.missingLines.includes(line));
  const two = (b, a1, h, a2, hDevice = K) => runX([version(K, T, b), version(SERVER, T + 31_000, a1), version(hDevice, T + 80_000, h),
    version(SERVER, T + 101_000, a2)], [write("x1", b, a1, T + 30_000), write("x2", h, a2, T + 100_000)]).detection;
  const one = (b, a1, h) => runX([version(K, T, b), version(SERVER, T + 31_000, a1), version(K, T + 80_000, h)], [write("x1", b, a1, T + 30_000)]);
  const R = "- À relire";
  // X2, X2b: the same line already in C (a person's); both neighbours of the server's line rewritten (lost);
  // in X2b the second server write removes the occurrence in C.
  const B2 = J("# N", "", "## A", "- [ ] Relancer Paul", "omega", "", "## C", R, "gamma");
  const A2 = B2.replace("- [ ] Relancer Paul\n", "- [ ] Relancer Paul\n" + R + "\n");
  const K2 = J("# N", "", "## A", "- [x] Relancer Paul ✅ 2026-11-30", "omega (k)", "", "## C", R, "gamma");
  assert.ok(alertOn(two(B2, A2, K2, K2.replace("gamma\n", "gamma\nSeconde serveur.\n")), R), "X2");
  assert.ok(alertOn(two(B2, A2, K2, K2.replace(`## C\n${R}\ngamma\n`, "## C\ngamma\nSeconde serveur.\n")), R), "X2b");
  // X2c: the server wrote the line in A and C; A lost; the second write removes C.
  {
    const b = J("# N", "", "## A", "alpha", "omega", "", "## C", "gamma");
    const a1 = J("# N", "", "## A", "alpha", R, "omega", "", "## C", R, "gamma");
    const hk = J("# N", "", "## A", "alpha (k)", "omega (k)", "", "## C", R, "gamma");
    assert.ok(alertOn(two(b, a1, hk, J("# N", "", "## A", "alpha (k)", "omega (k)", "", "## C", "gamma", "Fait.")), R), "X2c");
  }
  // X4, X4b, X4d: "- Action : …" lost, then a second server write; another "- Action : …" line exists (X4), none
  // (X4b), or is added by the second write (X4d).
  {
    const line = "- Action : relancer Paul";
    const b = J("# N", "", "## A", "- Action : envoyer le devis", "", "## B", "beta", "omega", "", "## C", "gamma");
    const hl = b.replace("gamma\n", "gamma\nNote de l.\n");
    assert.ok(alertOn(two(b, b.replace("beta\n", `beta\n${line}\n`), hl, hl.replace("## C\n", "## C\nSeconde serveur.\n"), L), line), "X4");
    const b4 = J("# N", "", "## A", "alpha", "", "## B", "beta", "omega", "", "## C", "gamma");
    const h4 = b4.replace("gamma\n", "gamma\nNote de l.\n");
    assert.ok(alertOn(two(b4, b4.replace("beta\n", `beta\n${line}\n`), h4, h4.replace("## C\n", "## C\nSeconde serveur.\n"), L), line), "X4b");
    const bd = J("# N", "", "## B", "beta", "omega", "", "## C", "gamma");
    const hd = bd.replace("gamma\n", "gamma\nNote de l.\n");
    assert.ok(alertOn(two(bd, bd.replace("beta\n", `beta\n${line}\n`), hd, hd.replace("## C\n", "## C\n- Action : envoyer le devis\n"), L), line), "X4d");
  }
  // X5, X5a, X5d: frontmatter statut set by the server, lost on a device that sorted (X5) or kept (X5a) the
  // keys, then a second server write on another key; X5d: the server itself replaces statut (no loss).
  {
    const F0 = "---\nstatut: actif\npriorite: 2\ntags:\n  - projet\n---\n# N\n\n## B\nbeta\n";
    const a1 = F0.replace("statut: actif", "statut: clos");
    const sorted = "---\npriorite: 2\nstatut: actif\ntags:\n  - projet\n---\n# N\n\n## B\nbeta\n";
    assert.ok(alertOn(two(F0, a1, sorted, sorted.replace("priorite: 2", "priorite: 3")), "statut: clos"), "X5");
    const kept = F0.replace("  - projet\n", "  - projet\n  - k\n");
    const x5a = runX([version(K, T, F0), version(SERVER, T + 31_000, a1), version(K, T + 80_000, kept),
      version(SERVER, T + 101_000, kept.replace("priorite: 2", "priorite: 3"))],
    [write("x1", F0, a1, T + 30_000), write("x2", kept, kept.replace("priorite: 2", "priorite: 3"), T + 100_000)]);
    assert.ok(alertOn(x5a.detection, "statut: clos"), "X5a");
    assert.equal(x5a.repair.text.split("\n").filter(l => l.startsWith("statut:")).length, 1, "X5a repair: one statut key");
    const a2 = a1.replace("statut: clos", "statut: sommeil");
    const x5d = runX([version(K, T, F0), version(SERVER, T + 31_000, a1), version(SERVER, T + 101_000, a2)],
      [write("x1", F0, a1, T + 30_000), write("x2", a1, a2, T + 100_000)]).detection;
    assert.deepEqual(x5d.findings, [], "X5d");
  }
  // X6, X6b: a tag the server added under tags is lost; the same value under aliases does not hide it.
  {
    const b = "---\ntags:\n  - projet\naliases:\n  - N\n---\n# N\n\n## B\nbeta\n";
    const a1 = b.replace("  - projet\n", "  - projet\n  - urgent\n");
    const x6 = one(b, a1, b.replace("  - N\n", "  - N\n  - urgent\n"));
    assert.ok(alertOn(x6.detection, "  - urgent"), "X6");
    assert.ok(x6.repair.text.includes("tags:\n  - projet\n  - urgent\naliases:"), "X6 repair: under tags");
    assert.ok(alertOn(one(b, a1, b.replace("aliases:\n  - N\n", "aliases:\n  - N\n  - Note N\n")).detection, "  - urgent"), "X6b");
  }
  // X10, X10b: lost after its neighbours were rewritten; the same line existed in C before (X10) or not
  // (X10b); the second server write recreates the old neighbours in a new section D.
  {
    const line = "Ligne S1.";
    const b = J("# N", "", "## A", "alpha", "omega", "", "## C", line, "gamma");
    const hk = b.replace("alpha\nomega\n", "alpha (k)\nomega (k)\n");
    assert.ok(alertOn(two(b, b.replace("alpha\nomega\n", `alpha\n${line}\nomega\n`), hk, hk.replace("gamma\n", "gamma\n\n## D\nalpha\nomega\n")), line), "X10");
    const bb = J("# N", "", "## A", "alpha", "omega", "", "## C", "gamma");
    const hb = J("# N", "", "## A", "alpha (k)", "omega (k)", "", "## C", "gamma");
    assert.ok(alertOn(two(bb, J("# N", "", "## A", "alpha", line, "omega", "", "## C", "gamma"), hb,
      J("# N", "", "## A", "alpha (k)", "omega (k)", "", "## C", "gamma", "", "## D", "alpha", "omega")), line), "X10b");
  }
}

// The server's own copy differs from the Sync head (conflict mode keeps a local version): reported.
{
  const T = 15_500_000;
  const text = insertAfter(base, "Ancre.", "Ajout serveur.");
  const local = insertAfter(text, "Titre", "Version locale du serveur.");
  const h = [version(HUMAN, T, base), version(SERVER, T + 31_000, text)];
  const findings = detect(h, [write("cp", base, text, T + 30_000)], { localText: local, unpublishedBeforeMs: T + 200_000 }).detection.findings;
  assert.ok(findings.some(f => f.kind === "local_copy_diverged"), "server copy differs from the Sync head");
}

// banc-285, v2 run 6 cmp-1: a mangled merge moved the server's line under a duplicated "## B" heading.
// It is between its neighbours, but no longer in its section: it is reported.
{
  const T = 12_500_000;
  const B = "# N\n\n## A\nalpha\n\n## B\nbeta\n\n## C\ngamma\n";
  const after = B.replace("## A\n", "## A\nPose serveur.\n");
  const head = "# N\n\n## A\nTour k.\nlpha\n\n## B\nTour l.\nPose serveur.\nalpha\n\n## B\nbeta\n\n## C\ngamma\n";
  const h = [version(HUMAN, T, B), version(SERVER, T + 31_000, after), version(HUMAN, T + 90_000, head)];
  const findings = detect(h, [write("mv", B, after, T + 30_000)]).detection.findings;
  assert.ok(findings.some(f => f.kind === "server_content_missing" && f.missingLines.includes("Pose serveur.")));
}

// D5: a note deleted (or renamed) right after a server write and brought back by the server's upload
// is reported in the digest; a rename that leaves a duplicate says so.
{
  const T = 13_000_000;
  const text = insertAfter(base, "Ancre.", "Ajout serveur.");
  const h = [version(HUMAN, T, base), version(SERVER, T + 31_000, text), { ...version(HUMAN, T + 31_500, null), deleted: true },
    version(SERVER, T + 33_000, text)];
  const ledger = [write("d5", base, text, T + 30_000)];
  const undone = detect(h, ledger).detection.findings.filter(f => f.kind === "deleted_note_restored");
  assert.deepEqual(undone.map(f => [f.severity, f.reason]), [["digest", "deletion_undone"]]);
  const renamed = detect(h, ledger, { siblingTexts: [text] }).detection.findings.filter(f => f.kind === "deleted_note_restored");
  assert.deepEqual(renamed.map(f => f.reason), ["rename_left_duplicate"]);
  // The rename's deletion never reached Sync (v3 course 4): the server's upload kept the old path, and the
  // renamed note holds the version the person renamed.
  const second = insertAfter(text, "Titre", "Écriture serveur pendant le renommage.");
  const kept = [version(HUMAN, T, base), version(SERVER, T + 31_000, text), version(SERVER, T + 45_000, second)];
  const both = [write("d5", base, text, T + 30_000), write("d5b", text, second, T + 44_000)];
  assert.deepEqual(detect(kept, both, { siblingTexts: [text] }).detection.findings.filter(f => f.kind === "deleted_note_restored")
    .map(f => f.reason), ["rename_left_duplicate"]);
  assert.deepEqual(detect(kept, both, { siblingTexts: [base] }).detection.findings.filter(f => f.kind === "deleted_note_restored"), []);
}

// A history too large for one check keeps the newest versions and says so (never silent).
{
  const { MAX_DETECTION_BYTES } = await import("../dist/services/syncReconciler/detect.js");
  const big = "x".repeat(Math.ceil(MAX_DETECTION_BYTES / 3));
  const h = [0, 1, 2, 3, 4].map(k => version(HUMAN, 9_000_000 + k * 60_000, `${big}\n${k}\n`));
  const findings = detect(h, []).detection.findings;
  assert.ok(findings.some(f => f.kind === "check_unverified" && /history_too_large/.test(f.reason)));
}

// Detection runs off the MCP event loop: the loop keeps turning during a long check, and the worker's
// result is the inline result.
{
  const { WorkerDetectionRunner, inlineRunner } = await import("../dist/services/syncReconciler/detectRunner.js");
  const lines = Array.from({ length: 2000 }, (_, i) => `Ligne ${i} du journal quotidien.`);
  const versions = [];
  for (let k = 0; k < 40; k++) {
    lines.splice((k * 7919) % lines.length, 0, `Ajout ${k}`);
    versions.push(version(k % 2 ? SERVER : HUMAN, 10_000_000 + k * 60_000, lines.join("\n")));
  }
  const input = { path: "note.md", versions, ledger: [], serverDevices: new Set([SERVER]), deltaMs: 12_000, unpublishedBeforeMs: Number.MAX_SAFE_INTEGER };
  const runner = new WorkerDetectionRunner({ timeoutMs: 60_000 });
  let turns = 0;
  let spinning = true;
  const spin = () => { turns++; if (spinning) setImmediate(spin); };
  setImmediate(spin);
  const fromWorker = await runner.run(input);
  spinning = false;
  runner.close();
  assert.ok(turns > 1, "the event loop turned while the worker checked");
  assert.deepEqual(fromWorker, await inlineRunner.run(input));
}

// I3 by construction: equal bytes never confirm a write. Only the governed journal does (the producer's return, the
// publication acknowledgement, the recovery that checks the published file's identity), through its own inscription.
{
  const src = rel => readFileSync(fileURLToPath(new URL(`../src/${rel}`, import.meta.url)), "utf8");
  const ledgerSrc = src("services/syncReconciler/ledger.ts");
  const reconcilerSrc = src("services/syncReconciler/reconciler.ts");
  // The ledger lowers `unconfirmed` in one place only: the inscription keeps the smaller of the stored and the delivered value.
  const assignments = [...ledgerSrc.matchAll(/\bunconfirmed\s*=(?!=)\s*([^,\n]*)/gu)].map(m => m[1].trim());
  assert.deepEqual(assignments, ["MIN(sync_reconciler_writes.unconfirmed"], `one lowering of unconfirmed, by inscription ${JSON.stringify(assignments)}`);
  assert.doesNotMatch(ledgerSrc + reconcilerSrc, /confirmWrite|bytesAmbiguous|bytes_ambiguous/u, "no confirmation outside the inscription");
  // The reconciler never drops `unconfirmed` from a write, nor sets it false: it only passes on what the journal delivered.
  assert.doesNotMatch(reconcilerSrc, /unconfirmed\s*:\s*(?:false|_)/u, "the reconciler never confirms a write itself");
  // Inscriptions come from the producer's listener (after publish() returned) and the journal's pending publications only.
  const callers = [];
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (file.endsWith(".ts") && /\.recordWrite\(/u.test(readFileSync(file, "utf8"))) callers.push(path.relative(srcRoot, file).replaceAll("\\", "/"));
    }
  };
  const srcRoot = fileURLToPath(new URL("../src/", import.meta.url));
  walk(srcRoot);
  assert.deepEqual(callers.sort(), ["mcp-server/tools/governedNoteReplaceTools/runtime.ts", "services/syncReconciler/reconciler.ts"], `inscription callers ${callers}`);

  // Behaviour: an unconfirmed write (in flight or not) whose exact bytes a server device uploaded after it, and that the
  // note on disk holds, stays unconfirmed; the one in flight is judged at once.
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "optimike-i3-")));
  try {
    const vault = path.join(root, "vault");
    mkdirSync(vault);
    const t = 30_000_000;
    const human = insertAfter(base, "Ancre.", "Ajout humain.");
    const server = insertAfter(base, "Première section.", "Ajout serveur (outil).");
    const other = insertAfter(base, "Dernière section.", "Autre serveur.");
    writeFileSync(path.join(vault, "note.md"), server);
    writeFileSync(path.join(vault, "other.md"), other);
    const versions = { "note.md": [version(HUMAN, t, base), version(HUMAN, t + 10_000, human), version(SERVER, t + 25_000, server)],
      "other.md": [version(HUMAN, t, base), version(SERVER, t + 25_000, other)] };
    const history = { list: async notePath => ({ versions: versions[notePath], complete: true }), state: () => ({ state: "ready" }), close() {} };
    let now = t + 40_000;
    const ledger = new SyncReconcilerLedger(path.join(root, "state", "reconciler.sqlite"));
    const reconciler = new SyncReconciler({ vaultRoot: vault, ledger, history, serverDevices: [SERVER], now: () => now });
    reconciler.recordWrite({ ...write("op-i3", base, server, t + 20_000), unconfirmed: true });
    reconciler.recordWrite({ ...write("op-i3f", base, other, t + 20_000), path: "other.md", unconfirmed: true, inFlight: true });
    for (let pass = 0; pass < 3; pass++) { await reconciler.checkAll(); now += 60_000; }
    assert.deepEqual(ledger.known("op-i3"), { unconfirmed: true, inFlight: false }, "a server upload and the disk never confirm");
    assert.deepEqual(ledger.known("op-i3f").unconfirmed, true, "nor for an intent in flight");
    assert.equal(reconciler.operation("op-i3f").state !== undefined, true, "the intent in flight is judged");
    // The human line the write overwrote is cited, and the alert is recorded (notified), whatever the confirmation.
    const notices = ledger.notifiedProposals();
    const cited = reconciler.proposals().filter(p => p.findings.some(f => f.missingLines.includes("Ajout humain.")));
    assert.ok(cited.some(p => notices.has(p.id)), JSON.stringify(reconciler.proposals().flatMap(p => p.findings)));
    // Only the journal's confirmation confirms it.
    reconciler.recordWrite(write("op-i3", base, server, t + 20_000));
    assert.deepEqual(ledger.known("op-i3"), { unconfirmed: false, inFlight: false }, "the producer's confirmation confirms");
    ledger.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// An unconfirmed write is judged against the upload a person may have received (N1, N2 of the review of be7e197a). A later
// confirmed write's upload carried its line, the person received it and edited elsewhere within the window (A), or that
// upload held a second copy of the line (B); or a later confirmed write removed the line on purpose (N2). Nothing is
// lost: no `reception_not_proven`, as when the first write is confirmed. Witnesses: the person typed the line without
// receiving the carrier (D1 through a carrier), or kept the line after a neighbour change in the window: cited.
{
  const T = 40_000_000;
  const B = "Title: Weekly plan\n\nSection A\nProject inventory.\n";
  const R = "Reserve the training room.";
  const S = "Review the delivery schedule.";
  const w1 = B + R + "\n";
  const retitled = text => text.replace("Weekly plan", "Weekly plan (v2)");
  const plain = "Project inventory.\n";
  const kept = plain + R + "\n";
  const annotated = kept + "Human note.\n";
  const scenarios = {
    A: { history: [[HUMAN, T, B], [SERVER, T + 10_000, w1 + S + "\n"], [HUMAN, T + 15_000, retitled(w1 + S + "\n")]],
      writes: [["op1", B, w1, T], ["op2", w1, w1 + S + "\n", T + 5_000]], cited: 0 },
    B: { history: [[HUMAN, T, B], [SERVER, T + 10_000, w1 + R + "\n"], [HUMAN, T + 15_000, retitled(w1 + R + "\n")]],
      writes: [["op1", B, w1, T], ["op2", w1, w1 + R + "\n", T + 5_000]], cited: 0 },
    N2: { history: [[HUMAN, T, plain], [SERVER, T + 1_000, kept], [HUMAN, T + 4_000, annotated], [SERVER, T + 64_000, plain + "Human note.\n"]],
      writes: [["op1", plain, kept, T], ["op2", annotated, plain + "Human note.\n", T + 63_000]], cited: 0 },
    // The person typed the line without receiving the carrier, within the window: Sync may have merged both copies.
    carrierTyped: { history: [[HUMAN, T, B], [SERVER, T + 10_000, w1 + S + "\n"], [HUMAN, T + 15_000, retitled(w1)]],
      writes: [["op1", B, w1, T], ["op2", w1, w1 + S + "\n", T + 5_000]], cited: 1 },
    // The same note without the governed removal: the person's version in the window changed the line's neighbour.
    neighbour: { history: [[HUMAN, T, plain], [SERVER, T + 1_000, kept], [HUMAN, T + 4_000, annotated]], writes: [["op1", plain, kept, T]], cited: 1 },
  };
  const citedBy = findings => findings.filter(f => f.kind === "server_content_missing" && f.operationId === "op1" &&
    f.reason === "reception_not_proven" && (f.severity ?? "alert") === "alert").flatMap(f => f.missingLines).filter(l => l === R).length;
  for (const [id, sc] of Object.entries(scenarios)) {
    for (const unconfirmed of [true, false]) {
      const ledger = sc.writes.map(([op, before, after, at], i) => ({ ...write(op, before, after, at), ...(i === 0 && unconfirmed ? { unconfirmed } : {}) }));
      const { detection } = detect(sc.history.map(([device, ts, text]) => version(device, ts, text)), ledger);
      assert.equal(citedBy(detection.findings), sc.cited, `${id} (${unconfirmed ? "unconfirmed" : "confirmed"}): ${JSON.stringify(detection.findings)}`);
    }
  }
  // A: an unrelated edit anywhere in the window after the carrier stays quiet.
  for (const skewMs of [0, 1, 5_000, 12_000]) {
    const h = [version(HUMAN, T, B), version(SERVER, T + 10_000, w1 + S + "\n"), version(HUMAN, T + 10_000 + skewMs, retitled(w1 + S + "\n"))];
    const { detection } = detect(h, [{ ...write("op1", B, w1, T), unconfirmed: true }, write("op2", w1, w1 + S + "\n", T + 5_000)]);
    assert.equal(citedBy(detection.findings), 0, `A, ${skewMs} ms`);
  }
  // A confirmed write never uploaded, carried by an unconfirmed one's upload; the person's version, stamped at the very
  // time of that upload, arrived after it: the upload did not merge it (pre-existing on 65f0d624, found by family CW).
  for (const skewMs of [0, 1]) {
    const h = [version(HUMAN, T, B), version(SERVER, T + 10_000, w1 + S + "\n"), version(HUMAN, T + 10_000 + skewMs, "Human heading.\n" + w1 + S + "\n")];
    const { detection } = detect(h, [write("op1", B, w1, T), { ...write("op2", w1, w1 + S + "\n", T + 5_000), unconfirmed: true }]);
    assert.deepEqual(detection.findings.filter(f => f.kind === "server_content_missing" && (f.severity ?? "alert") === "alert"), [],
      `tie, ${skewMs} ms: ${JSON.stringify(detection.findings)}`);
  }

  // F1: confirmed W1 carried by unconfirmed W2 changing a neighbour (below or above R); the person missed W2 and typed R
  // concurrently anywhere in the 0..12 s window (annotated, retitled or repeated run). Must cite op1 across the full window.
  for (const skewMs of [0, 1, 5_000, 12_000]) {
    const w2Below = w1 + S + "\n";
    const f1Ledger = [write("op1", B, w1, T), { ...write("op2", w1, w2Below, T + 5_000), unconfirmed: true }];
    for (const [label, person, headText] of [
      ["annotated", w1 + "Human note.\n", w2Below + "Human note.\n"],
      ["retitled", retitled(w1), null],
      ["repeated", w1 + R + "\n", null],
    ]) {
      const h = [version(HUMAN, T, B), version(SERVER, T + 10_000, w2Below), version(HUMAN, T + 10_000 + skewMs, person),
        ...(headText ? [version(SERVER, T + 20_000, headText)] : [])];
      const { detection } = detect(h, f1Ledger);
      assert.equal(citedBy(detection.findings), 1, `F1 ${label}, ${skewMs} ms: ${JSON.stringify(detection.findings)}`);
    }
    const baseWrap = "Title: Plan\n\nAlpha.\nBeta.\n";
    const w1Wrap = "Title: Plan\n\nAlpha.\n" + R + "\nBeta.\n";
    const w2Above = "Title: Plan\n\nAlpha.\n" + S + "\n" + R + "\nBeta.\n";
    const hAbove = [version(HUMAN, T, baseWrap), version(SERVER, T + 10_000, w2Above),
      version(HUMAN, T + 10_000 + skewMs, "Title: Plan (v2)\n\nAlpha.\n" + R + "\nBeta.\n")];
    const { detection: detAbove } = detect(hAbove, [write("op1", baseWrap, w1Wrap, T), { ...write("op2", w1Wrap, w2Above, T + 5_000), unconfirmed: true }]);
    assert.equal(citedBy(detAbove.findings), 1, `F1 above, ${skewMs} ms: ${JSON.stringify(detAbove.findings)}`);
  }

  // F2: a later confirmed write removing only part of a place (2->1 or 3->2) does not release it; only emptying it (to 0) does.
  {
    const w1Two = plain + R + "\n" + R + "\n";
    const personTwoAnn = w1Two + "Human note.\n";
    const w2OneAnn = plain + R + "\nHuman note.\n";
    const w2ZeroAnn = plain + "Human note.\n";
    const abBase = "Alpha.\nBeta.\n";
    const abTwo = "Alpha.\n" + R + "\n" + R + "\nBeta.\n";
    const abThree = "Alpha.\n" + R + "\n" + R + "\n" + R + "\nBeta.\n";
    for (const unconfirmed of [true, false]) {
      const partialAnn = detect(
        [version(HUMAN, T, plain), version(SERVER, T + 1_000, w1Two), version(HUMAN, T + 4_000, personTwoAnn), version(SERVER, T + 64_000, w2OneAnn)],
        [{ ...write("op1", plain, w1Two, T), ...(unconfirmed ? { unconfirmed } : {}) }, write("op2", personTwoAnn, w2OneAnn, T + 63_000)],
      );
      assert.equal(citedBy(partialAnn.detection.findings), 2, `F2 partial annotated (${unconfirmed}): ${JSON.stringify(partialAnn.detection.findings)}`);

      const partialRun = detect(
        [version(HUMAN, T, abBase), version(SERVER, T + 1_000, abTwo), version(HUMAN, T + 4_000, abThree), version(SERVER, T + 64_000, abTwo)],
        [{ ...write("op1", abBase, abTwo, T), ...(unconfirmed ? { unconfirmed } : {}) }, write("op2", abThree, abTwo, T + 63_000)],
      );
      assert.equal(citedBy(partialRun.detection.findings), 2, `F2 partial repeated (${unconfirmed}): ${JSON.stringify(partialRun.detection.findings)}`);

      const emptiedTwo = detect(
        [version(HUMAN, T, plain), version(SERVER, T + 1_000, w1Two), version(HUMAN, T + 4_000, personTwoAnn), version(SERVER, T + 64_000, w2ZeroAnn)],
        [{ ...write("op1", plain, w1Two, T), ...(unconfirmed ? { unconfirmed } : {}) }, write("op2", personTwoAnn, w2ZeroAnn, T + 63_000)],
      );
      assert.equal(citedBy(emptiedTwo.detection.findings), 0, `F2 emptied (${unconfirmed}): ${JSON.stringify(emptiedTwo.detection.findings)}`);
    }
  }

  // F3: a carrier that wraps R on both sides (S1 above, S2 below) still detects concurrent typing of R on the base,
  // while staying quiet when the person received the carrier and edited elsewhere or never typed a new copy of R.
  {
    const S1 = "Intro line before room.";
    const S2 = "Outro line after room.";
    const abBase = "Title: Plan\n\nAlpha.\nBeta.\n";
    const abW1 = "Title: Plan\n\nAlpha.\n" + R + "\nBeta.\n";
    const abWrap = "Title: Plan\n\nAlpha.\n" + S1 + "\n" + R + "\n" + S2 + "\nBeta.\n";
    const abSeen = "Title: Plan (v2)\n\nAlpha.\n" + S1 + "\n" + R + "\n" + S2 + "\nBeta.\n";
    for (const unconfirmed of [true, false]) {
      const ledger = [{ ...write("op1", abBase, abW1, T), ...(unconfirmed ? { unconfirmed } : {}) }, write("op2", abW1, abWrap, T + 5_000)];
      const ann = detect([version(HUMAN, T, abBase), version(SERVER, T + 10_000, abWrap),
        version(HUMAN, T + 15_000, "Title: Plan\n\nAlpha.\n" + R + "\nHuman note.\nBeta.\n"),
        version(SERVER, T + 25_000, "Title: Plan\n\nAlpha.\n" + S1 + "\n" + R + "\nHuman note.\n" + S2 + "\nBeta.\n")], ledger);
      assert.equal(citedBy(ann.detection.findings), 1, `F3 annotated (${unconfirmed}): ${JSON.stringify(ann.detection.findings)}`);

      const rep = detect([version(HUMAN, T, abBase), version(SERVER, T + 10_000, abWrap),
        version(HUMAN, T + 15_000, "Title: Plan\n\nAlpha.\n" + R + "\n" + R + "\nBeta.\n"),
        version(SERVER, T + 25_000, "Title: Plan\n\nAlpha.\n" + S1 + "\n" + R + "\n" + R + "\n" + S2 + "\nBeta.\n")], ledger);
      assert.equal(citedBy(rep.detection.findings), 1, `F3 repeated (${unconfirmed}): ${JSON.stringify(rep.detection.findings)}`);

      const seen = detect([version(HUMAN, T, abBase), version(SERVER, T + 10_000, abWrap), version(HUMAN, T + 15_000, abSeen)], ledger);
      assert.equal(citedBy(seen.detection.findings), 0, `F3 seen quiet (${unconfirmed}): ${JSON.stringify(seen.detection.findings)}`);

      // Base already held 1 copy of R; W1 added a 2nd copy and W2 wrapped both; person only retitled base (0 copies added).
      const preBase = "Title: Plan\n\nAlpha.\n" + R + "\nBeta.\n";
      const preW1 = "Title: Plan\n\nAlpha.\n" + R + "\n" + R + "\nBeta.\n";
      const preWrap = "Title: Plan\n\nAlpha.\n" + S1 + "\n" + R + "\n" + R + "\n" + S2 + "\nBeta.\n";
      const preRetitled = "Title: Plan (v2)\n\nAlpha.\n" + R + "\nBeta.\n";
      const noAdd = detect([version(HUMAN, T, preBase), version(SERVER, T + 10_000, preWrap), version(HUMAN, T + 15_000, preRetitled)],
        [{ ...write("op1", preBase, preW1, T), ...(unconfirmed ? { unconfirmed } : {}) }, write("op2", preW1, preWrap, T + 5_000)]);
      assert.equal(citedBy(noAdd.detection.findings), 0, `F3 pre-existing R no add (${unconfirmed}): ${JSON.stringify(noAdd.detection.findings)}`);
    }
  }

  // End to end through the reconciler: neither A, B nor N2 opens or notifies an alert; the witnesses (including F1/F2/F3) notify.
  const e2eScenarios = {
    ...scenarios,
    F1_confW1_unconfW2_skew0: {
      history: [[HUMAN, T, B], [SERVER, T + 10_000, w1 + S + "\n"], [HUMAN, T + 10_000, w1 + "Human note.\n"],
        [SERVER, T + 20_000, w1 + S + "\nHuman note.\n"]],
      writes: [["op1", B, w1, T, false], ["op2", w1, w1 + S + "\n", T + 5_000, true]], cited: 1,
    },
    F2_partialRemoval: {
      history: [[HUMAN, T, plain], [SERVER, T + 1_000, plain + R + "\n" + R + "\n"], [HUMAN, T + 4_000, plain + R + "\n" + R + "\nHuman note.\n"],
        [SERVER, T + 64_000, plain + R + "\nHuman note.\n"]],
      writes: [["op1", plain, plain + R + "\n" + R + "\n", T, true], ["op2", plain + R + "\n" + R + "\nHuman note.\n", plain + R + "\nHuman note.\n", T + 63_000, false]],
      cited: 2,
    },
    F3_wrapS1S2: {
      history: [[HUMAN, T, "Title: Plan\n\nAlpha.\nBeta.\n"],
        [SERVER, T + 10_000, "Title: Plan\n\nAlpha.\nIntro.\n" + R + "\nOutro.\nBeta.\n"],
        [HUMAN, T + 15_000, "Title: Plan\n\nAlpha.\n" + R + "\nHuman note.\nBeta.\n"],
        [SERVER, T + 25_000, "Title: Plan\n\nAlpha.\nIntro.\n" + R + "\nHuman note.\nOutro.\nBeta.\n"]],
      writes: [["op1", "Title: Plan\n\nAlpha.\nBeta.\n", "Title: Plan\n\nAlpha.\n" + R + "\nBeta.\n", T, true],
        ["op2", "Title: Plan\n\nAlpha.\n" + R + "\nBeta.\n", "Title: Plan\n\nAlpha.\nIntro.\n" + R + "\nOutro.\nBeta.\n", T + 5_000, false]],
      cited: 1,
    },
  };
  for (const [id, sc] of Object.entries(e2eScenarios)) {
    const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "optimike-carrier-")));
    try {
      const vault = path.join(root, "vault");
      mkdirSync(vault);
      const history = sc.history.map(([device, ts, text]) => version(device, ts, text));
      writeFileSync(path.join(vault, "note.md"), history.at(-1).text);
      let now = history.at(-1).ts + 60_000;
      const ledger = new SyncReconcilerLedger(path.join(root, "state", "reconciler.sqlite"));
      const reconciler = new SyncReconciler({ vaultRoot: vault, ledger, serverDevices: [SERVER], now: () => now,
        history: { list: async () => ({ versions: history, complete: true }), state: () => ({ state: "ready" }), close() {} } });
      sc.writes.forEach(([op, before, after, at, unc], i) => {
        const unconfirmed = unc ?? (i === 0);
        reconciler.recordWrite({ ...write(op, before, after, at), ...(unconfirmed ? { unconfirmed: true } : {}) });
      });
      for (let pass = 0; pass < 3; pass++) { await reconciler.checkAll(); now += 60_000; }
      assert.equal(ledger.known("op1").unconfirmed, sc.writes[0][4] ?? true, id);
      const notices = ledger.notifiedProposals();
      const open = reconciler.proposals().filter(p => p.state === "open");
      const notified = open.filter(p => notices.has(p.id)).map(p => citedBy(p.findings)).reduce((a, b) => a + b, 0);
      assert.equal(notified, sc.cited, `${id} end to end: ${JSON.stringify(open.flatMap(p => p.findings))}`);
      ledger.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
}

// Migration: a ledger written by e30dea2 (its `bytes_ambiguous` column and its young-intent table) opens cleanly; the
// dead table is removed; every write keeps its state (a write that build confirmed on equal bytes stays confirmed: the
// ledger never recorded how a write was confirmed, as OPERATIONS.md says).
{
  const { DatabaseSync } = await import("node:sqlite");
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "optimike-ledger-e30dea2-")));
  try {
    const file = path.join(root, "reconciler.sqlite");
    let ledger = new SyncReconcilerLedger(file);
    ledger.recordWrite({ ...write("op-old-confirmed", base, insertAfter(base, "Ancre.", "a"), 1_000) });
    ledger.recordWrite({ ...write("op-old-ambiguous", base, insertAfter(base, "Ancre.", "b"), 2_000), unconfirmed: true });
    ledger.close();
    const db = new DatabaseSync(file);
    db.exec("ALTER TABLE sync_reconciler_writes ADD COLUMN bytes_ambiguous INTEGER NOT NULL DEFAULT 0");
    db.exec("UPDATE sync_reconciler_writes SET bytes_ambiguous = 1 WHERE operation_id = 'op-old-ambiguous'");
    db.exec("CREATE TABLE IF NOT EXISTS sync_reconciler_ambiguous_intents (operation_id TEXT PRIMARY KEY, seen_at_ms INTEGER NOT NULL) STRICT");
    db.exec("INSERT INTO sync_reconciler_ambiguous_intents VALUES ('op-young', 5000)");
    db.close();
    ledger = new SyncReconcilerLedger(file);
    assert.deepEqual(ledger.writesFor("note.md").map(w => [w.operationId, !!w.unconfirmed]),
      [["op-old-confirmed", false], ["op-old-ambiguous", true]], "states kept across the migration");
    assert.ok(ledger.writesFor("note.md").every(w => !("bytesAmbiguous" in w)), "the old mark is no longer read");
    // An intent marked young under the old build and inscribed now stays unconfirmed, as any intent without the journal's confirmation.
    ledger.recordWrite({ ...write("op-young", base, insertAfter(base, "Ancre.", "c"), 3_000), unconfirmed: true });
    assert.deepEqual(ledger.known("op-young"), { unconfirmed: true, inFlight: false });
    ledger.close();
    const after = new DatabaseSync(file);
    const tables = after.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sync_reconciler_ambiguous_intents'").all();
    after.close();
    assert.deepEqual(tables, [], "the dead young-intent table is removed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

console.log("sync reconciler: ok");
