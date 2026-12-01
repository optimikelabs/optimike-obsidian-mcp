// Non-regression cases of the Sync reconciler from the independent counter-checks: W1-W13 and X (v4, v5),
// N01-N29 (v6). Several of them are seen by the ledger invariant only (N13, N26, N27, N28): this file fails
// when the invariant is disabled, emitted before the heuristics, reduced to one occurrence or blind to the frontmatter.
import assert from "node:assert/strict";

const { cases } = await import("./test-support/sync-reconciler-w-x-cases.mjs");
const { results } = await import("./test-support/sync-reconciler-n-cases.mjs");

// W and X: every server line named by a case is reported as an alert; the witnesses stay clean.
const knownUnverified = new Set(["X1"]); // a line moved by a person: reported as not verifiable (place_not_found), never as present
for (const c of cases) {
  if (knownUnverified.has(c.id)) {
    assert.ok(c.findings.every(f => f.kind === "check_unverified" && f.reason === "place_not_found"), `${c.id}: ${JSON.stringify(c.findings)}`);
    continue;
  }
  assert.ok(c.verdict === "alerte" || c.verdict === "propre", `${c.id} (${c.title}): ${c.verdict} ${JSON.stringify(c.findings)}`);
  if (c.yaml && c.yaml !== "sans fm") assert.equal(c.yaml, "valide", `${c.id}: proposal frontmatter ${c.yaml}`);
}
const verdicts = Object.fromEntries(cases.map(c => [c.id, c.verdict]));
for (const id of ["W3b", "W6", "X5c", "X5d"]) assert.equal(verdicts[id], "propre", id);
for (const id of ["W1", "W2", "W3", "W4", "W5", "W7", "W8", "W9", "W10", "W11", "W12", "W13", "X2", "X2b", "X2c", "X4", "X4b", "X4d", "X5", "X5a",
  "X6", "X6b", "X7", "X7c", "X8", "X10", "X10b"]) assert.equal(verdicts[id], "alerte", id);
assert.equal(cases.find(c => c.id === "X8").repair.status, "unverified", "X8: an invalid frontmatter is never proposed");

// N cases.
const by = new Map(results.map(r => [r.id, r]));
const get = id => { const r = by.get(id); assert.ok(r, id); assert.ok(!r.error, `${id}: ${r.error}`); return r; };
// slim finding: [kind, reason, severity, operationId, missingLines, revivedLines]
const lines = (r, filter = () => true) => r.findings.filter(filter).flatMap(f => f[4]);
const alerts = r => lines(r, f => f[2] === "alert" && f[0] !== "check_unverified");
const reason = (r, why) => r.findings.filter(f => f[1] === why);
const count = (text, line) => text.split(/\r?\n/u).filter(l => l === line).length;

assert.deepEqual(alerts(get("N01")), ["Répète.", "Répète."], "N01: two of three repetitions, counted once");
assert.equal(count(get("N01").repair.text, "Répète."), 3, "N01 repair");
assert.deepEqual(reason(get("N02"), "ledger_invariant"), [], "N02: the journal sees no loss in a moved block");
assert.deepEqual(get("N03").findings.map(f => [f[0], f[1]]), [["check_unverified", "renamed_target_unknown"]], "N03: renamed, final state unknown");
assert.equal(get("N03").repair.status, "unverified");
for (const id of ["N04a", "N04b"]) {
  assert.deepEqual(alerts(get(id)), ["Ligne serveur."], id);
  assert.deepEqual(get(id).findings.filter(f => f[2] === "digest"), [], `${id}: same millisecond, no undue digest`);
}
assert.deepEqual(alerts(get("N05")), ["    - urgent"], "N05: value lost under workflow.qa, present under workflow.prod");
assert.deepEqual(get("N05").repair.yaml, { workflow: { qa: ["base-qa", "urgent"], prod: ["base-prod", "urgent"] } });
assert.deepEqual(alerts(get("N06")), ["- urgent"], "N06: list without indentation");
assert.deepEqual(get("N06").repair.yaml, { tags: ["projet", "urgent"], aliases: ["nom", "urgent"] });
assert.deepEqual(get("N07").findings, [], "N07: inline list rewritten as a block loses nothing");
assert.deepEqual(alerts(get("N08")), ["Ligne serveur."], "N08: deleted, then recreated");
assert.deepEqual(alerts(get("N09")), ["  - urgent", "  - urgent"], "N09: body and frontmatter");
assert.deepEqual(get("N09").repair.yaml, { tags: ["projet", "urgent"] });
{
  const n10 = get("N10");
  assert.deepEqual(alerts(n10), ["Relire CRLF."]);
  assert.ok(n10.repair.text.startsWith("﻿"), "N10: BOM kept");
  assert.ok(n10.repair.text.includes("alpha\nRelire CRLF.\r\n") && n10.repair.text.includes("## A\r\n"), `N10: endings kept line by line ${JSON.stringify(n10.repair.text)}`);
}
assert.deepEqual(get("N11").repair.yaml, { tags: ["projet", "humain", "urgent"] }, "N11: the repair never removes a value present");
assert.equal(get("N12").repair.status, "unverified", "N12: duplicated key in the head");
assert.equal(get("N12").repair.text, "");
assert.deepEqual(reason(get("N13"), "ledger_invariant").flatMap(f => f[4]), ["Ligne serveur."], "N13: no Sync history, the server's copy is the final state");
assert.deepEqual(alerts(get("N14")), ["updated: reprendre le devis"], "N14: a body line is not a managed date");
assert.deepEqual(reason(get("N15"), "ledger_invariant"), [], "N15: NFC and NFD are the same text for the journal");
assert.deepEqual(get("N16").findings.map(f => [f[0], f[1]]), [["local_copy_diverged", "local_copy_order_differs"]], "N16");
assert.deepEqual(get("N17").findings.map(f => [f[0], f[1]]), [["local_copy_diverged", "local_copy_missing"]], "N17");
assert.deepEqual(get("N18").findings.map(f => [f[0], f[1]]), [["check_unverified", "head_bytes_unreadable"]], "N18: head bytes are not UTF-8");
assert.equal(get("N18").repair.status, "unverified");
assert.deepEqual(alerts(get("N19")), ["---"], "N19: a body line that looks like a delimiter");
assert.deepEqual(alerts(get("N20")), ["Ligne serveur."], "N20");
assert.deepEqual(reason(get("N20"), "ledger_invariant_restored"), [], "N20: never restored");
assert.deepEqual(alerts(get("N21")), ["  - urgent", "  - urgent"], "N21: one occurrence in each zone, counted once");
assert.deepEqual(get("N22").findings, [], "N22: a removal by a write already visible in Sync is intended");
{
  const n23 = get("N23");
  assert.ok(n23.bodies.every(([before, after]) => before !== null && after !== null), "N23: bodies above 1 MiB are kept");
  assert.ok(alerts(n23).includes("Écriture volumineuse."), `N23: ${JSON.stringify(n23.findings)}`);
  assert.equal(n23.operation.state, "never_published", "N23: Sync never received the write");
  assert.deepEqual(reason(get("N23b"), "ledger_body_missing").length, 1, "N23b: a body the ledger could not keep is reported");
}
{
  const n24 = get("N24");
  assert.ok(n24.first.some(f => f[1] === "kept_in_conflict_copy"));
  assert.deepEqual(n24.persisted.map(f => [f[1], f[4]]), [["", ["  - urgent"]]], "N24: the stored proposal follows the new reason");
  assert.notEqual(n24.secondNotice.proposalId, n24.firstNotice.proposalId, "N24: a loss that became proven notifies again");
  assert.deepEqual(n24.repair.yaml, { tags: ["projet", "urgent"] });
}
{
  const n25 = get("N25");
  assert.equal(n25.listenerCalls, 1);
  assert.equal(n25.writes, 1, "N25: the publication is recovered from the governed journal");
  assert.equal(n25.watch, 1);
  assert.ok(alerts(n25).includes("Ligne serveur."), `N25: ${JSON.stringify(n25.findings)}`);
}
for (const [id, line] of [["N26", "Occurrence serveur."], ["N27", "  - urgent"]]) {
  assert.deepEqual(reason(get(id), "ledger_invariant_restored").map(f => [f[2], f[4]]), [["digest", [line, line]]], `${id}: restored, both occurrences`);
  assert.deepEqual(alerts(get(id)), [], id);
}
// Another identical occurrence existed: the loss is still an alert, marked ambiguous (grouped notifications).
assert.deepEqual(reason(get("N28"), "ledger_invariant_ambiguous").map(f => [f[2], f[4]]), [["alert", ["Répète.", "Répète."]]],
  "N28: a place not found never covers a loss");
assert.equal(get("N29").repair.status, "proposed");
assert.deepEqual(get("N29").repair.yaml, { a: { new: "serve-a" }, b: { new: "serve-b" } }, "N29: empty head, valid YAML under both parents");

// A scalar goes back only over the value the server's write replaced: here a person set another value meanwhile.
{
  const { createHash } = await import("node:crypto");
  const { detectOverwrites, prepareRepair } = await import("../dist/services/syncReconciler/detect.js");
  const sha = t => (t === null ? null : createHash("sha256").update(t).digest("hex"));
  const v = (uid, device, text, ts, extra = {}) => ({ uid, device, ts, deleted: false, sha256: sha(text), text, ...extra });
  const w = (before, after, at, op = "op1") => ({ operationId: op, path: "n.md", beforeText: before, afterText: after, beforeSha256: sha(before),
    afterSha256: sha(after), committedAtMs: at });
  const T = 1_000_000;
  const run = (versions, ledger) => {
    const input = { path: "n.md", versions, ledger, serverDevices: new Set(["srv"]), deltaMs: 12_000, unpublishedBeforeMs: T + 1_000_000 };
    const detection = detectOverwrites(input);
    return { detection, repair: prepareRepair(input, detection) };
  };
  const base = "---\nstatut: actif\n---\n# N\n";
  const server = "---\nstatut: clos\n---\n# N\n";
  const person = "---\nstatut: sommeil\n---\n# N\n";
  const scalar = run([v(1, "phone", base, T), v(2, "srv", server, T + 31_000), v(3, "phone", person, T + 90_000)], [w(base, server, T + 30_000)]);
  assert.ok(scalar.detection.findings.some(f => f.missingLines.includes("statut: clos")), "the server's value is reported");
  assert.equal(scalar.repair.status, "conflict", "another value took its place: a person chooses");
  assert.ok(scalar.repair.text.startsWith("---\nstatut: sommeil\n---\n"), `the person's value stays: ${JSON.stringify(scalar.repair.text)}`);
  // The head still holds the value the write replaced: the server's value goes back over it.
  const reverted = run([v(1, "phone", base, T), v(2, "srv", server, T + 31_000), v(3, "phone", base + "Ajout.\n", T + 90_000)], [w(base, server, T + 30_000)]);
  assert.ok(reverted.repair.text.startsWith("---\nstatut: clos\n---\n"), JSON.stringify(reverted.repair.text));
  // A proposal for a deleted or empty note is validated too: a duplicated key is never proposed.
  const invalid = "---\nstatut: clos\nstatut: actif\n---\n# N\nLigne serveur.\n";
  const deleted = run([v(1, "phone", base, T), v(2, "srv", invalid, T + 31_000), v(3, "phone", null, T + 32_000, { deleted: true, sha256: null })],
    [w(base, invalid, T + 30_000)]);
  assert.ok(deleted.detection.findings.length, "deleted right after the write");
  assert.equal(deleted.repair.status, "unverified", `no invalid YAML proposed for a deleted note: ${JSON.stringify(deleted.repair)}`);
}

console.log(`sync reconciler cases: ok (${cases.length} W/X, ${results.length} N)`);
