// Non-regression cases of the Sync reconciler from the independent counter-checks: W1-W13 and X (v4, v5),
// N01-N29 (v6), R01-R21 (v7), V01-V32 and B01-B19 (v8), D, G and J (v9), F and L (v10). Several of them are seen by the ledger invariant only (N13, N26, N27, N28): this file fails
// when the invariant is disabled, emitted before the heuristics, reduced to one occurrence or blind to the frontmatter.
import assert from "node:assert/strict";

const { cases } = await import("./test-support/sync-reconciler-w-x-cases.mjs");
const { results } = await import("./test-support/sync-reconciler-n-cases.mjs");

// W and X: every server line named by a case is reported as an alert; the witnesses stay clean.
const NOISE = new Set(["format_equivalent", "plausible_retouch"]);
const reclassified = [];
// W9 (a person checks the task the server was dating, without having received the date) changes more than a few
// characters: it stays a disappearance, an alert.
const EXPECTED_RECLASSIFIED = [];
const knownUnverified = new Set(["X1"]); // a line moved by a person: reported as not verifiable (place_not_found), never as present
for (const c of cases) {
  if (knownUnverified.has(c.id)) {
    assert.ok(c.findings.every(f => f.kind === "check_unverified" && f.reason === "place_not_found"), `${c.id}: ${JSON.stringify(c.findings)}`);
    continue;
  }
  // A server line a person only reformatted or retouched stays cited, in the daily digest (noise classes), never silent.
  if (c.verdict === "RÉCAPITULATIF SEULEMENT" && c.findings.some(f => NOISE.has(f.reason ?? ""))) reclassified.push(c.id);
  else assert.ok(c.verdict === "alerte" || c.verdict === "propre", `${c.id} (${c.title}): ${c.verdict} ${JSON.stringify(c.findings)}`);
  if (c.yaml && c.yaml !== "sans fm") assert.equal(c.yaml, "valide", `${c.id}: proposal frontmatter ${c.yaml}`);
}
assert.deepEqual(reclassified, EXPECTED_RECLASSIFIED, "W/X cases now in the digest as a format change or a retouch");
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
// The structure is whole, but the raw line the server wrote is gone: no equivalence without exact proof, an alert.
assert.deepEqual(get("N07").findings.map(f => [f[1], f[2], f[4]]), [["raw_floor", "alert", ["tags: [projet, urgent]"]]],
  "N07: inline list rewritten as a block: an alert");
assert.deepEqual(alerts(get("N08")), ["Ligne serveur."], "N08: deleted, then recreated");
assert.deepEqual(alerts(get("N09")), ["  - urgent", "  - urgent"], "N09: body and frontmatter");
assert.deepEqual(get("N09").repair.yaml, { tags: ["projet", "urgent"] });
{
  const n10 = get("N10");
  // A document that mixes endings is compared byte for byte: the lost line carries its CR, cited once.
  assert.deepEqual(alerts(n10), ["Relire CRLF.\r"]);
  assert.equal(n10.repair.text, "﻿# N\r\n\r\n## A\r\nalpha\nRelire CRLF.\r\nomega\r\n\r\n## C\r\ngamma\r\n",
    "N10: BOM and the head's bytes kept, the line restored with its own ending");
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
// Two server occurrences and a person's before, one after: at least one server loss is certain (proven, it
// notifies as such); only the other may be the person's (ambiguous). The conflict presents each line once.
assert.deepEqual(reason(get("N28"), "ledger_invariant").map(f => [f[2], f[4]]), [["alert", ["Répète."]]], "N28: certain minimum");
assert.deepEqual(reason(get("N28"), "ledger_invariant_ambiguous").map(f => [f[2], f[4]]), [["alert", ["Répète."]]], "N28: the rest");
assert.ok(count(get("N28").repair.text, "Répète.") <= 3, `N28: no line copied twice into the conflict ${JSON.stringify(get("N28").repair.text)}`);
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

// R cases (counter-check v7): every server loss has a finding citing it; renames are followed to the final head.
{
  const { results: rResults } = await import("./test-support/sync-reconciler-r-cases.mjs");
  const r = new Map(rResults.map(x => [x.id, x]));
  const rget = id => { const x = r.get(id); assert.ok(x, id); return x; };
  // Findings of a unit case, or of a service case's checks.
  const flat = x => x.findings ?? (x.checks ?? []).flatMap(c => c.findings);
  const cited = (x, reasons) => flat(x).filter(f => !reasons || reasons.includes(f.reason ?? "")).flatMap(f => f.missing);
  const alertsOf = x => flat(x).filter(f => f.severity === "alert" && f.kind !== "check_unverified").flatMap(f => f.missing);
  const line = "Bon de livraison serveur";
  assert.deepEqual(alertsOf(rget("R01")), [line], "R01: A → B → C followed to C's Sync head");
  assert.deepEqual(alertsOf(rget("R02")), [line], "R02: occupied destination");
  assert.equal(rget("R02").targetAfter, "# Registre de destination\nNe pas perdre cette ligne humaine.\n", "R02: the target is never written");
  assert.deepEqual(alertsOf(rget("R03")), [line], "R03: renamed folder");
  assert.deepEqual(cited(rget("R04"), ["ledger_invariant_deleted"]), [line], "R04: deletion without a link, in the digest");
  assert.deepEqual(rget("R05").kept, [true, true], "R05: 8 MiB - 1 byte kept");
  assert.deepEqual(alertsOf(rget("R05")), ["Surplus serveur"]);
  assert.deepEqual(rget("R06").kept, [true, false], "R06: 8 MiB + 1 byte");
  assert.ok(flat(rget("R06")).some(f => f.reason === "ledger_body_missing"), "R06: reported as not verified");
  assert.ok(cited(rget("R07"), ["ledger_invariant"]).includes("reutilise: *lib"), "R07: an alias decodes to its value (structural)");
  assert.ok(flat(rget("R07")).every(f => f.reason !== "yaml_unmodeled"), "R07: aliases are modelled, not reported as unknown");
  assert.deepEqual(alertsOf(rget("R08")), ["  action: consigne serveur"], "R08: value under a quoted key");
  assert.equal(rget("R08").repair.status, "proposed", "R08: the quoted key is found for the repair");
  assert.ok(rget("R08").repair.text.includes("  action: consigne serveur\n"));
  assert.deepEqual(cited(rget("R09"), ["ledger_invariant"]), ["resume: |-"], "R09: a block value compares decoded (structural)");
  assert.deepEqual(cited(rget("R10"), ["raw_floor"]), ["prix: 5 # prix validé pour le devis"], "R10: a YAML comment, by the raw floor");
  assert.deepEqual(alertsOf(rget("R11")), ["| 2 | Cahier |", "---"], "R11: table row and --- in a code block");
  assert.deepEqual(rget("R12").checks.map(c => [c.path, c.findings.flatMap(f => f.missing)]), [["A.md", ["Message commun"]], ["B.md", []]], "R12");
  {
    const r13 = rget("R13");
    // 2 → 1: the human copy may remain (ambiguous); the blank line the server wrote before it is gone too (blank lines count).
    assert.deepEqual(r13.one[0].findings.map(f => [f.reason, f.missing]), [["ledger_invariant_ambiguous", ["Unité à compter"]], ["raw_floor_ambiguous", [""]]],
      "R13: 2 → 1, the human copy may remain");
    assert.deepEqual(r13.two[0].findings.map(f => [f.reason, f.missing]), [["ledger_invariant", ["Unité à compter"]], ["raw_floor_ambiguous", [""]]],
      "R13: 2 → 0, proven");
    assert.notEqual(r13.second.proposalId, r13.first.proposalId, "R13: the proven loss notifies again the same day");
    // Without a head there is no repair text: the proposal stays unverified, never "proposed" with nothing to apply.
    assert.deepEqual(r13.publishedOne.map(p => [p.status, p.text]), [["unverified", ""]], "R13: first proposal");
  }
  assert.deepEqual(flat(rget("R14a")), [], "R14a: same count, text elsewhere, no history (a move)");
  assert.deepEqual(alertsOf(rget("R14b")), ["Lot à rebouter"], "R14b");
  {
    const r15 = rget("R15");
    assert.deepEqual([r15.first.rows, r15.second.rows, r15.second.pending], [1, 1, 0], "R15: one row, queue emptied");
    assert.equal(r15.second.notice.proposalId, r15.first.notice.proposalId, "R15: one notice");
  }
  assert.deepEqual(rget("R16").order.map(o => o[0]), ["real-first", "real-second"], "R16: publication order, not the clock");
  assert.deepEqual(alertsOf(rget("R16")), ["Consigne remise par le serveur"], "R16: clock moved back");
  assert.deepEqual(cited(rget("R17"), ["ledger_invariant"]), ["    commande: serveur"], "R17: list objects by identity (structural)");
  assert.deepEqual(cited(rget("R18"), ["ledger_invariant"]), ["lot: 12"], "R18: a number is not the string of its digits (structural)");
  assert.deepEqual(cited(rget("R19"), ["raw_floor"]), ["  "], "R19: an indentation line, by the raw floor");
  assert.deepEqual(alertsOf(rget("R20")), [line], "R20: the destination's Sync head before its late local copy");
  {
    const r21 = rget("R21");
    assert.deepEqual(r21.two[0].findings, [], "R21: restoration checked");
    assert.notEqual(r21.third.proposalId, r21.first.proposalId, "R21: a new loss after a verified restoration notifies");
  }
}

// Loud failure: a YAML construct the model does not cover, written by the server, is reported with its line.
{
  const { createHash } = await import("node:crypto");
  const { detectOverwrites } = await import("../dist/services/syncReconciler/detect.js");
  const sha = t => createHash("sha256").update(t).digest("hex");
  const base = "---\nstatut: actif\n---\n# N\n";
  const after = "---\nstatut: actif\nforme: !point [1, 2]\n---\n# N\n";
  const d = detectOverwrites({ path: "n.md", versions: [], ledger: [{ operationId: "w", path: "n.md", beforeText: base, afterText: after,
    beforeSha256: sha(base), afterSha256: sha(after), committedAtMs: 1 }], serverDevices: new Set(["srv"]), deltaMs: 12_000,
    unpublishedBeforeMs: 10, localText: base });
  assert.deepEqual(d.findings.filter(f => f.reason === "yaml_unmodeled").map(f => [f.kind, f.missingLines]), [["check_unverified", ["forme: !point [1, 2]"]]]);
  assert.ok(d.findings.some(f => f.kind === "server_content_missing" && f.severity === "alert" && f.missingLines.includes("forme: !point [1, 2]")),
    "its loss is an alert citing the line");
}

// Loud failure: rename links that loop are reported as not verifiable, never followed forever.
{
  const { mkdtempSync, rmSync, realpathSync } = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { createHash } = await import("node:crypto");
  const { SyncReconcilerLedger } = await import("../dist/services/syncReconciler/ledger.js");
  const { SyncReconciler } = await import("../dist/services/syncReconciler/reconciler.js");
  const sha = t => (t === null ? null : createHash("sha256").update(t).digest("hex"));
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "optimike-rename-loop-")));
  try {
    const base = "# N\nalpha\n";
    const added = "# N\nalpha\nLigne serveur.\n";
    const v = (uid, text, extra = {}) => ({ uid, device: "phone", ts: 1_000_000 + uid * 30_000, deleted: false, sha256: sha(text), text, ...extra });
    const histories = {
      "n.md": [v(1, base), { ...v(2, added), device: "srv" }, v(3, null, { deleted: true, relatedpath: "a.md" })],
      "a.md": [v(4, null, { deleted: true, relatedpath: "b.md" })],
      "b.md": [v(5, null, { deleted: true, relatedpath: "a.md" })],
    };
    const ledger = new SyncReconcilerLedger(path.join(root, "state.sqlite"));
    const history = { list: async p => ({ versions: histories[p] ?? [], complete: true }), state: () => ({ state: "ready" }), close() {} };
    const svc = new SyncReconciler({ vaultRoot: root, ledger, history, serverDevices: ["srv"], now: () => 2_000_000 });
    svc.recordWrite({ operationId: "w", path: "n.md", beforeText: base, afterText: added, beforeSha256: sha(base), afterSha256: sha(added),
      committedAtMs: 1_030_000 });
    const [out] = await svc.checkAll();
    assert.ok(out.findings.some(f => f.kind === "check_unverified" && f.reason === "rename_chain_loop"), JSON.stringify(out.findings));
    svc.stop();
    ledger.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// V and B cases (counter-check v8): crashes at each point, order, episodes, and the noise classes.
{
  const { results: vResults } = await import("./test-support/sync-reconciler-v-cases.mjs");
  const v = new Map(vResults.map(x => [x.id, x]));
  const vget = id => { const x = v.get(id); assert.ok(x, id); return x; };
  const reasons = x => (x.findings ?? []).map(f => f.reason ?? "");
  const cites = (x, why, severity = "alert") => (x.findings ?? []).filter(f => (f.reason ?? "") === why && f.severity === severity).flatMap(f => f.lines);
  const line = "Valider le devis avant jeudi.";
  // Blank lines count everywhere now; with other blank lines in the note, this one is an ambiguous alert.
  assert.deepEqual([...cites(vget("V01"), "raw_floor"), ...cites(vget("V01"), "raw_floor_ambiguous")], [""], "V01: a blank line inside a code block is content");
  assert.equal(vget("V01").notice, true, "V01: notified");
  for (const id of ["V02", "V03"]) assert.deepEqual(vget(id).findings, [], `${id}: final newline, a leading BOM are encoding`);
  // Line endings are an equivalence of the whole document only: one line's CRLF turned back to LF is a change.
  assert.deepEqual(cites(vget("V04"), "ledger_invariant"), [`${line}\r`], "V04: a CRLF line of an LF note changed: an alert");
  assert.equal(vget("V04").notice, true, "V04: notified");
  // V05 and V07 have no Sync history: nothing proves a person received the server's line, so a close line is no retouch.
  assert.deepEqual(reasons(vget("V05")), ["ledger_invariant"], "V05: an emoji variant selector removed, no history: an alert");
  // Unicode forms compare byte for byte (a machine literal may depend on them): NFD → NFC is a change, an alert.
  assert.deepEqual(reasons(vget("V06")), ["raw_floor"], "V06: NFD → NFC, an alert");
  assert.equal(vget("V06").notice, true, "V06: notified");
  assert.deepEqual(reasons(vget("V07")), ["ledger_invariant"], "V07: a 1 MiB line with its last character changed, no history: an alert");
  assert.deepEqual(cites(vget("V08"), "ledger_invariant"), [line], "V08: final line without a newline");
  assert.deepEqual(cites(vget("V09"), "raw_floor"), ["modification: 2026-11-30 # Date du lot retenu par le comité"],
    "V09: only the value of a managed date is left out, its comment counts");
  assert.deepEqual(cites(vget("V10"), "ledger_invariant"), ["    contenu: rappel serveur"], "V10: list objects by a unique identity");
  assert.deepEqual(cites(vget("V11"), "ledger_invariant"), ["  - prioritaire"], "V11");
  assert.deepEqual(cites(vget("V12"), "ledger_invariant"), ["Lot validé.", "Lot validé."], "V12: 4 → 2 → 0 proves both server losses");
  assert.ok(reasons(vget("V13")).includes("yaml_unmodeled"), "V13: an unknown tag on a list item is reported");
  assert.ok(reasons(vget("V14")).includes("yaml_unmodeled"), "V14");
  assert.deepEqual(reasons(vget("V15")), ["final_yaml_unparseable"], "V15: unparseable final YAML: not verifiable, no false losses");
  assert.ok(reasons(vget("V16")).includes("ledger_body_missing"), "V16");
  assert.deepEqual(cites(vget("V17"), "ledger_invariant"), [line], "V17: 8 renames followed");
  for (const [id, why] of [["V18", "rename_chain_too_long"], ["V19", "related_history_incomplete"], ["V20", "head_body_missing"]]) {
    assert.deepEqual(reasons(vget(id)), [why], `${id}: not verifiable`);
    assert.equal(vget(id).proposal, "unverified", `${id}: no repair text when the final state cannot be checked`);
  }
  assert.equal(vget("V21").notice, true, "V21");
  for (const id of ["V22", "V23"]) {
    assert.equal(vget(id).published, true, `${id}: the note held the publication`);
    assert.deepEqual(cites(vget(id), "ledger_invariant"), [line], `${id}: crash before inscription, the journal recovers the publication`);
  }
  assert.equal(vget("V23b").published, false, "V23b: crash before the write");
  assert.deepEqual(vget("V23b").findings.map(f => [f.kind, f.reason, f.lines]), [["check_unverified", "publication_unconfirmed", [line]]],
    "V23b: an intent never confirmed is cited as not verifiable, never repaired");
  assert.deepEqual(vget("V24").order, [["early", 1], ["late", 2]], "V24: publication rank given by the journal, kept through the restart");
  assert.deepEqual(cites(vget("V24"), "ledger_invariant"), [line], "V24");
  for (const id of ["V25", "V26", "V31", "V32"]) assert.equal(vget(id).notifiedAgain, true, `${id}: a new loss after a restoration notifies`);
  assert.equal(vget("V27").notice, true, "V27");
  assert.deepEqual(cites(vget("V28"), "raw_floor"), ["# Référence historique", "# Référence historique"], "V28");
  assert.deepEqual(cites(vget("V29"), "raw_floor"), ["statut: actif # Décision du comité"], "V29");
  assert.deepEqual([cites(vget("V30"), "ledger_invariant").length, cites(vget("V30"), "ledger_invariant_ambiguous").length], [2, 1], "V30");
  assert.deepEqual(cites(vget("V32").first, "ledger_invariant"), ["Ajustement A."], "V32: a server line is never a person's retouch");

  // Noise: of the writes without loss (B01-B15, B17, B18), only the ones whose content changed notify (recall first:
  // without the client journal, the server cannot tell a wanted retouch from a loss). Format changes stay in the digest.
  const noLoss = ["B01", "B02", "B03", "B04", "B05", "B06", "B07", "B08", "B09", "B10", "B11", "B12", "B13", "B14", "B15", "B17", "B18"];
  const notified = noLoss.filter(id => vget(id).notice);
  // No downgrade without exact proof: every change of a server line notifies (Linter, formatters, retouches). Only the
  // client save journal can explain them; this list is the measure of how much it is needed.
  assert.deepEqual(notified, ["B02", "B03", "B04", "B05", "B06", "B10", "B11", "B12", "B13", "B14", "B15", "B18"],
    "immediate notifications for writes without loss");
  for (const id of noLoss.filter(x => !notified.includes(x))) assert.deepEqual(vget(id).findings, [], `${id}: no finding`);
  for (const id of ["B16", "B19"]) assert.equal(vget(id).notice, true, `${id}: a true loss notifies`);
  for (const id of ["B12", "B13"]) {
    assert.ok(vget(id).findings.every(f => f.severity === "alert"), `${id}: a changed server line is an alert`);
    assert.equal(vget(id).proposal, "conflict", `${id}: a choice between both versions`);
    assert.ok(vget(id).repair.includes("<<<<<<< current"), `${id}: presented as a choice ${vget(id).repair}`);
  }
  // Never the old open task back beside the checked one.
  assert.ok(!/^- \[ \] Appeler le client\.$/mu.test(vget("B12").repair.replace(/<<<<<<<[\s\S]*?>>>>>>>[^\n]*/gu, "")), "B12: no open task recreated");
  console.log(`v8 noise: ${notified.length}/${noLoss.length} immediate notifications for writes without loss`);
}

// Certain bounds: the interval minimum and the bound over all intervals each decide a case the other does not.
{
  const { createHash } = await import("node:crypto");
  const { detectOverwrites } = await import("../dist/services/syncReconciler/detect.js");
  const sha = t => createHash("sha256").update(t).digest("hex");
  const w = (op, before, after, at) => ({ operationId: op, path: "n.md", beforeText: before, afterText: after, beforeSha256: sha(before),
    afterSha256: sha(after), committedAtMs: at });
  const run = (ledger, final) => detectOverwrites({ path: "n.md", versions: [], ledger, serverDevices: new Set(["srv"]), deltaMs: 12_000,
    unpublishedBeforeMs: 10_000, localText: final }).findings;
  const byReason = fs => Object.fromEntries([...new Set(fs.map(f => f.reason))].map(r => [r, fs.filter(f => f.reason === r).flatMap(f => f.missingLines).length]));
  const B = "# N\n";
  const X = "Ligne répétée.\n";
  // 2 server + 2 human → 2 between writes (one ambiguous group of 2), then 1 at the end: at most 1 server copy can remain.
  const shared = run([w("w1", B + X + X, B + X + X + X + X, 1), w("w2", B + X + X, B + X + X + "Autre.\n", 2)], B + X + "Autre.\n");
  assert.deepEqual(byReason(shared), { ledger_invariant: 1, ledger_invariant_ambiguous: 1 }, `bound over intervals splits a group ${JSON.stringify(shared)}`);
  // 2 server + 1 human → 1 between writes (1 certain, 1 ambiguous), then a person adds one back: the certain loss stays proven.
  const back = run([w("w1", B + X, B + X + X + X, 1), w("w2", B + X, B + X + "Autre.\n", 2)], B + X + X + "Autre.\n");
  assert.deepEqual(byReason(back), { ledger_invariant: 1, ledger_invariant_restored: 1 }, `interval minimum kept after a restoration ${JSON.stringify(back)}`);
}

// D and G cases (counter-check v9): recall first. A changed server line notifies immediately (value, date, negation,
// task box, link, case, code); a format equivalence is only the same structure without loss of information.
{
  const { results: dg } = await import("./test-support/sync-reconciler-d-g-cases.mjs");
  const reasonsOf = id => dg[id].findings.map(f => f.reason ?? "");
  const alertNow = id => {
    assert.equal(dg[id].notice, true, `${id}: notified immediately ${JSON.stringify(dg[id].findings)}`);
    assert.ok(dg[id].findings.some(f => (f.severity ?? "alert") === "alert" && f.missingLines.length), `${id}: an alert cites the line`);
    assert.ok(dg[id].findings.every(f => f.reason !== "format_equivalent" && f.reason !== "plausible_retouch"), `${id}: never downgraded`);
  };
  for (const id of ["D01", "D02", "D03", "D04", "D05", "D06", "D07", "D08", "D09", "D10", "D11", "D12", "D14",
    "G01b", "G02", "G03", "G04", "G05", "G06", "G07", "G08", "G09", "G10", "G11", "G12", "G13", "G14", "G15", "G16", "G17"]) alertNow(id);
  // No format equivalence without exact proof: even the same paragraph rewrapped word for word notifies.
  alertNow("D13");
  for (const id of ["D15", "G01"]) assert.ok(reasonsOf(id).includes("yaml_duplicate_keys"), `${id}: duplicated YAML keys are not verifiable`);
  // A changed line is offered as a choice, never put back beside its new form.
  for (const id of ["D01", "D05", "D06"]) {
    assert.equal(dg[id].proposalStatus, "conflict", `${id}: a choice between both versions`);
    assert.ok(dg[id].repair.includes("<<<<<<< current"), id);
  }
  assert.ok(!/^- \[x\] Accord de paiement vérifié$/mu.test(dg.D05.repair.replace(/<<<<<<<[\s\S]*?>>>>>>>[^\n]*/gu, "")), "D05: no old box beside the new one");
  // A choice is offered when a few characters changed at the same place (at most 2, or a tenth of the line).
  assert.ok(dg.G10.repair.includes("<<<<<<< current"), "G10: 2 characters on a short line: a choice");
  assert.ok(!dg.G11.repair.includes("<<<<<<< current"), "G11: 3 characters of 29: the server's line is put back");
  assert.ok(dg.G12.repair.includes("<<<<<<< current"), "G12: 3 characters of 30: a choice");
}

// J cases (counter-check v9): the publication intent journal, fail closed, in flight, atomic notification, legacy order.
{
  const { results: jr } = await import("./test-support/sync-reconciler-j-cases.mjs");
  const by = Object.fromEntries(jr.map(x => [x.id, x]));
  assert.deepEqual(by.J06.initial.disk, [null, "Dossier de versement signé.\n"], "J06: A's publication refused before the note changed");
  assert.equal(by.J06.notices["b.md"], 1, "J06: B's loss notified");
  assert.deepEqual(Object.keys(by.J07.first), ["a.md"], "J07");
  assert.equal(by.J07.first["a.md"][0][1], "ledger_invariant", "J07: a check during the publication never marks it unconfirmed");
  assert.deepEqual(by.J07.pending, [], "J07: inscribed after its confirmation");
  assert.equal(by.J08.notice, true, "J08: a crash between proposal and notification leaves neither, so the next check notifies");
  assert.deepEqual(by.J09.rows.map(r => r[0]), ["migration-J09", "retire-J09", "rajoute-J09"], "J09: a legacy entry never reorders ranked ones");
  assert.equal(by.J09.notice, true, "J09: the loss is reported");
  assert.equal(by.J10.duplicate, false, "J10: an absent head compares as absent; one notification per loss episode");
  // The rank given with the intent is the one the reconciler inscribes (listener or recovery), never another.
  for (const id of ["J04", "J05"]) {
    const intents = by[id].events.filter(e => e.event === "intent");
    const listened = by[id].events.filter(e => e.event === "published-listener");
    assert.ok(listened.length > 0, `${id}: a publication reached the listener`);
    for (const e of listened) assert.equal(e.rank, intents.find(i => i.p === e.p)?.rank, `${id}: ${e.p} keeps its intent's rank`);
  }
}

// F cases (counter-check v10): no format equivalence without exact proof; every change of a server line notifies.
{
  const { results: fr } = await import("./test-support/sync-reconciler-f-cases.mjs");
  for (const [id, r] of Object.entries(fr)) {
    if (id === "F29") {
      assert.ok(r.findings.some(f => f.reason === "yaml_duplicate_keys"), "F29: duplicated keys are not verifiable");
      continue;
    }
    assert.equal(r.notice, true, `${id}: notified immediately ${JSON.stringify(r.findings)}`);
    assert.ok(r.findings.every(f => (f.severity ?? "alert") === "alert"), `${id}: never in the digest ${JSON.stringify(r.findings)}`);
  }
  assert.ok(fr.F09.findings.some(f => f.missingLines.includes("")), "F09: a removed paragraph boundary is cited");
}

// L cases (counter-check v10): publications never out of surveillance, two instances, stale checks, last check,
// episodes per occurrence, notifications per proposal, no intent deduced from a device.
{
  const { results: lr } = await import("./test-support/sync-reconciler-l-cases.mjs");
  assert.deepEqual([lr.L01.ownVisible, lr.L01.crossVisible, lr.L01.unconfirmed], [0, 0, false], "L01: an intent of a live owner is in flight");
  assert.equal(lr.L01.afterConfirmed["l01.md"][0][1], "ledger_invariant", "L01: the confirmed publication is checked");
  assert.deepEqual([lr.L02.written, lr.L02.watched], [1, 1], "L02: a confirmed publication is never left in flight");
  assert.ok(lr.L02.checks["l02.md"].some(f => f[2].length), "L02: its loss is reported");
  assert.equal(lr.L04.written, 1, "L04: a persistent error on one pending publication never blocks the next");
  assert.ok(lr.L04.checks[0]["l04.md"].length, "L04: the next one is checked");
  assert.deepEqual(lr.L05.after.open, lr.L05.before.open, "L05: a stale check never replaces a newer state");
  assert.equal(lr.L05.operation.state, "content_missing", "L05: the receipt keeps the newer state");
  assert.equal(lr.L06.last.note, lr.L06.first.note, "L06: an incomplete history keeps the episode open (no renotification)");
  assert.equal(lr.L08.one.note, lr.L08.both.note, "L08: restoring one occurrence of two never renotifies the other");
  assert.equal(lr.L12.status, "unverified", "L12: an incomplete history gives no repair text");
  assert.equal(lr.L12.hasRepair, false, "L12");
  assert.equal(lr.L13.watched, 0, "L13: the surveillance closes");
  assert.ok(lr.L13.note, "L13: after a last check that reports the loss");
  assert.equal(lr.L14.notified.length, 2, "L14: every notification stays visible by proposal");
  for (const id of ["L15", "L15-control"]) {
    assert.ok(lr[id].findings.every(f => (f.severity ?? "alert") === "alert"), `${id}: no intent deduced from a device's versions`);
    assert.ok(lr[id].note, `${id}: notified`);
  }
}

// L06b: an incomplete history with a newer head (not a stale check) never closes a loss episode: the same loss seen
// again afterwards does not notify again.
{
  const { createHash } = await import("node:crypto");
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { SyncReconcilerLedger } = await import("../dist/services/syncReconciler/ledger.js");
  const { SyncReconciler } = await import("../dist/services/syncReconciler/reconciler.js");
  const sha = t => createHash("sha256").update(t).digest("hex");
  const T = 1_800_000_000_000;
  const v = (uid, text, device = "desk") => ({ uid, text, device, ts: T + uid * 30_000, sha256: sha(text), deleted: false });
  const base = "Ouverture.\nClôture.\n";
  const full = "Ouverture.\nAutorisation du lot.\nClôture.\n";
  const lost = "Ouverture.\nRefus du lot.\nClôture.\n";
  const dir = mkdtempSync(path.join(os.tmpdir(), "optimike-l06b-"));
  let listed = { complete: true, versions: [v(1, base), v(2, full, "srv"), v(4, lost)] };
  let now = T + 900_000;
  const ledger = new SyncReconcilerLedger(":memory:");
  const svc = new SyncReconciler({ vaultRoot: dir, ledger, serverDevices: ["srv"], now: () => now++,
    history: { list: async () => listed, state: () => ({ state: "ready" }), close() {} } });
  try {
    svc.recordWrite({ operationId: "l06b", path: "n.md", beforeText: base, afterText: full, beforeSha256: sha(base), afterSha256: sha(full),
      committedAtMs: T + 30_000 });
    writeFileSync(path.join(dir, "n.md"), lost);
    await svc.checkAll();
    const first = ledger.notice("n.md")?.proposalId;
    writeFileSync(path.join(dir, "n.md"), full);
    listed = { complete: false, versions: [v(1, base), v(2, full, "srv"), v(5, full)] };
    await svc.checkAll();
    writeFileSync(path.join(dir, "n.md"), lost);
    listed = { complete: true, versions: [v(1, base), v(2, full, "srv"), v(6, lost)] };
    await svc.checkAll();
    assert.equal(ledger.notice("n.md")?.proposalId, first, "L06b: an incomplete check never closes the episode");
  } finally {
    svc.stop();
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

// Two first openings of one database race on the new columns: the second never fails ("duplicate column name").
{
  const { DatabaseSync } = await import("node:sqlite");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { SyncReconcilerLedger } = await import("../dist/services/syncReconciler/ledger.js");
  const { ObsidianNoteReplaceJournal } = await import("../dist/services/operations/obsidianNoteReplaceJournal.js");
  const dir = mkdtempSync(path.join(os.tmpdir(), "optimike-column-race-"));
  const prepare = DatabaseSync.prototype.prepare;
  try {
    for (const [make, table, columns] of [
      [file => new SyncReconcilerLedger(file), "sync_reconciler_writes", ["publication_rank", "unconfirmed"]],
      [file => new ObsidianNoteReplaceJournal(file), "sync_reconciler_publications", ["owner"]],
    ]) {
      const file = path.join(dir, `${table}.sqlite`);
      make(file).close();
      // The second opening read the columns before the first added them (the interleaving of two processes).
      DatabaseSync.prototype.prepare = function (sql) {
        const statement = prepare.call(this, sql);
        if (sql !== `PRAGMA table_info(${table})`) return statement;
        return { all: (...args) => statement.all(...args).filter(row => !columns.includes(String(row.name))) };
      };
      try { make(file).close(); } finally { DatabaseSync.prototype.prepare = prepare; }
    }
  } finally {
    DatabaseSync.prototype.prepare = prepare;
    rmSync(dir, { recursive: true, force: true });
  }
}

// Several processes open one database at once during the column migration, and a publishing process works next to a
// checking one: every opening and every operation succeeds (no "duplicate column name", no "database is locked").
{
  const { race, mixed } = await import("./test-support/sync-reconciler-column-race.mjs");
  for (const kind of ["journal", "ledger"]) {
    for (const n of [4, 8]) {
      const results = await race(kind, n);
      assert.ok(results.every(r => r.ok), `${kind} x${n}: parallel openings during the migration ${JSON.stringify(results)}`);
    }
  }
  const results = await mixed();
  assert.ok(results.every(r => r.ok), `publication and check at the same time ${JSON.stringify(results)}`);
}

// v11 cases (counter-check v11): confirmation, lease and clocks, recovery, older checks, last check, line endings.
{
  const { results: r11 } = await import("./test-support/sync-reconciler-v11-cases.mjs");
  const g = new Map(r11.map(x => [x.id, x]));
  const get11 = id => { const x = g.get(id); assert.ok(x, id); assert.ok(!x.crash, `${id}: ${x.crash}`); return x; };
  const proven = (x, line) => x.findings.some(f => f[0] === "server_content_missing" && f[3].includes(line));
  const A = "Contrôle comptable intégral.";
  // C: the confirmation fails after the note was published; a verified commit by the recovery confirms it.
  for (const id of ["C1-ctl", "C1", "C2"]) {
    const c = get11(id);
    assert.equal(c.planStatus, "committed", `${id}: committed`);
    assert.deepEqual(c.ledger.map(([, unconfirmed]) => unconfirmed), [false], `${id}: inscribed, confirmed`);
    assert.ok(proven(c, A) && c.repair && c.notice, `${id}: the loss is proven, repaired and notified ${JSON.stringify(c)}`);
  }
  assert.deepEqual(get11("C1").pendingAfter.map(([p, , u]) => [p, u]), [["c.md", false]], "C1: the intent is never removed while unsettled");
  // K: an intent imported as unconfirmed by another instance is upgraded by the confirmation; a proven loss notifies.
  for (const id of ["K-ctl", "K-ctl-n", "K1", "K1n", "K2"]) {
    const k = get11(id);
    assert.deepEqual(k.ledger.map(([, unconfirmed]) => unconfirmed), [false], `${id}: confirmed ${JSON.stringify(k)}`);
    assert.ok(proven(k, A) && k.repair, `${id}: proven loss`);
    assert.equal(k.notifiedNow, true, `${id}: notified, even with a notice earlier today`);
  }
  for (const id of ["K1", "K1n", "K2"]) assert.deepEqual(get11(id).seenByB, [["b.md", 1, true]], `${id}: the other instance saw the intent`);
  assert.deepEqual(get11("K-own").seenBySelf, [], "K-own: an instance never imports its own intent as unconfirmed");
  assert.deepEqual(get11("K-own").ledger.map(([, u]) => u), [false], "K-own: confirmed");
  // K3: the lease is judged with the reader's clock: hidden at most one lease period, then watched.
  assert.deepEqual(get11("K3").first, { visible: [], ledger: [] }, "K3: in flight within the lease");
  // Watched after a lease period; the server's upload of the exact bytes in Sync never confirms it (a tool of the
  // server's device uploads the same bytes): it stays unconfirmed, judged at once.
  assert.deepEqual(get11("K3").afterLease, { ledger: [["op-k3", true]], watched: 1 }, "K3: watched after a lease period of the reader's clock");
  // R: the error of a publication that keeps failing to import stays visible; the others are imported.
  const r1 = get11("R1");
  assert.deepEqual(r1.ledger, [["op-r2", false]], "R1: the second publication is inscribed");
  assert.equal(r1.status.pendingImportErrors, 2, "R1: one error per pass");
  assert.match(r1.status.lastPendingImportError ?? "", /^pending_import_failed op-r1: /u, "R1: the last import error is kept");
  assert.equal(get11("R1-ctl").status.lastPendingImportError, null, "R1-ctl: no error");
  // R2: an acknowledgement that keeps failing never extends the surveillance.
  assert.equal(get11("R2").seen.at(-1)[1], 0, `R2: the surveillance ends ${JSON.stringify(get11("R2").seen)}`);
  // T: an older check never replaces a newer state.
  assert.deepEqual(get11("T2").older, ["stale_check"], "T2: the older check is stale");
  assert.ok(get11("T2").notice, "T2: notified");
  // Z: the surveillance ends only after a complete last check; the loss is cited when the history returns.
  for (const id of ["Z-ctl", "Z1", "Z1n"]) {
    const z = get11(id);
    assert.ok(z.lossProven && z.notifiedForThis, `${id}: the loss is cited and notified ${JSON.stringify(z)}`);
    assert.equal(z.watchedAtEnd, 0, `${id}: then the surveillance ends`);
  }
  for (const id of ["Z1", "Z1n"]) {
    assert.equal(get11(id).watchedAfterFinal, 1, `${id}: a failed last check keeps the surveillance`);
    assert.equal(get11(id).failedBeforeDue, 1, `${id}: tried again at its due time, not on every pass`);
  }
  // E: only a whole document in CRLF and a leading BOM are encoding.
  const cited = id => get11(id).findings.filter(f => f[2] === "alert" && f[0] !== "check_unverified").flatMap(f => f[3]);
  assert.deepEqual(cited("E1"), ["```bat\r", "@echo off\r", "set X=1\r"], "E1: CRLF lines of an LF note are content");
  assert.deepEqual(cited("E2"), ["Un\rDeux"], "E2: a lone CR is content");
  assert.deepEqual(cited("E3"), ["Visa requis."], "E3: BOM and CRLF head, the lost line is cited");
  assert.equal(get11("E3").repairText, "﻿Ouverture.\r\nVisa requis.\r\nClôture.\r\n", "E3: the proposal keeps the head's BOM and CRLF");
  assert.deepEqual(cited("E4"), ["Code﻿A12"], "E4: a U+FEFF inside a line is content");
  assert.deepEqual(cited("E5"), ["Fin"], "E5: a final CR is content");
  assert.deepEqual(cited("E6"), ["b: \"x\r"], "E6: a CR inside a frontmatter line is content (raw floor)");
  assert.deepEqual(cited("E7"), ["Total\r\r"], "E7: CR CR LF is content");
  assert.deepEqual(get11("E8").findings, [], "E8: a whole document in CRLF, then LF, is encoding");
  for (const id of ["E1", "E2", "E3", "E4", "E5", "E6", "E7"]) assert.ok(get11(id).notice, `${id}: notified`);
}

// v12 cases (counter-check v12): a real process stops after the exchange or the link, before the confirmation.
{
  const { results: r12 } = await import("./test-support/sync-reconciler-v12-cases.mjs");
  const g = new Map(r12.map(x => [x.id, x]));
  const get12 = id => { const x = g.get(id); assert.ok(x, id); assert.ok(!x.crash, `${id}: ${x.crash}`); return x; };
  const A = "Contrôle comptable intégral.";
  for (const id of ["X-ctl-r", "X4", "X4d", "X4a", "X4r", "X-ctl-c", "X1", "X2", "X3"]) {
    const x = get12(id);
    assert.equal(x.childExit, 91, `${id}: the writing process stopped inside the confirmation`);
    assert.equal(x.onDiskAfterStop, `${A}\n`, `${id}: the note held the server's bytes`);
    assert.deepEqual(x.ledger.map(([own]) => own), [true], `${id}: the publication is inscribed ${JSON.stringify(x)}`);
    // X4d, X1: a note deleted 90 s after the write whose bytes Sync shows uploaded by the server follows the deletion
    // rule: a deliberate deletion, the server's lines go to the digest (ledger_invariant_deleted).
    const level = x.alter === "delete" ? "digest" : "alert";
    assert.ok(x.findings.some(f => f[2] === level && f[3].includes(A)), `${id}: the server line is cited ${JSON.stringify(x.findings)}`);
    assert.equal(x.notice, level === "alert", `${id}: notified when an alert`);
  }
  // A plan the recovery settled `conflict` proves nothing: the intent is watched, then leaves the journal. The server's
  // upload of the exact bytes in Sync never confirms it (a tool of the server's device uploads the same bytes): the
  // write stays unconfirmed, and its loss is cited and notified.
  for (const id of ["X4", "X4d", "X4a", "X4r", "X1", "X2"]) {
    assert.equal(get12(id).planStatus, "conflict", `${id}: settled conflict by the recovery`);
    assert.deepEqual(get12(id).ledger, [[true, true]], `${id}: unconfirmed despite its upload in Sync`);
    assert.deepEqual(get12(id).pendingAfter, [], `${id}: a settled intent leaves the journal once inscribed`);
  }
  assert.deepEqual(get12("X-ctl-r").ledger, [[true, false]], "X-ctl-r: committed by the recovery, confirmed");
  // X5: a settlement after the exchange, inside the same publish(), is no proof either.
  const x5 = get12("X5");
  assert.equal(x5.planStatus, "conflict", "X5: settled conflict after the exchange");
  assert.equal(x5.onDisk, `${A}\n`, "X5: the note held the server's bytes");
  assert.deepEqual(x5.ledger, [[true, true]], `X5: the intent is kept, watched, and unconfirmed despite its upload in Sync ${JSON.stringify(x5)}`);
  assert.ok(x5.findings.some(f => f[2] === "alert" && f[3].includes(A)) && x5.notice, "X5: cited and notified");
  for (const id of ["X-ctl-c", "X3"]) assert.deepEqual(get12(id).pendingAfter, [["x.md", true]], `${id}: unsettled, kept pending`);
  // v13: the note was already notified that day. With the server's upload in Sync (X4n, X3n) or without it (X4ns, X3ns),
  // the write stays unconfirmed, and its loss still notifies, never grouped. X1n: a deletion follows the deletion rule
  // (digest).
  for (const id of ["X4n", "X3n", "X4ns", "X3ns", "X1n"]) {
    const x = get12(id);
    assert.equal(x.childExit, 91, `${id}: stopped inside the confirmation`);
    assert.deepEqual(x.ledger, [[true, true]], `${id}: unconfirmed ${JSON.stringify(x)}`);
    const level = id === "X1n" ? "digest" : "alert";
    assert.ok(x.findings.some(f => f[2] === level && f[3].includes(A)), `${id}: the server line is cited ${JSON.stringify(x.findings)}`);
    assert.equal(x.notifiedForThis, level === "alert", `${id}: notified despite the earlier notification of the day ${JSON.stringify(x)}`);
  }
  for (const id of ["X4ns", "X3ns", "X4n", "X3n"]) assert.ok(get12(id).findings.some(f => f[1] === "publication_unconfirmed"), `${id}: unconfirmed loss`);
  // N1: an intent in flight is watched after two minutes, even when its owner is alive.
  assert.ok(get12("N1").firstLedgerAtS <= 130, `N1: watched after the in-flight bound ${JSON.stringify(get12("N1"))}`);
  assert.equal(get12("N1").firstNoticeAtS, 300, "N1: the loss at +300 s is notified at once");
  // Z2: a failed last check backs off (not one attempt per pass); Z2b: another successful check brings it due.
  // Backoff capped at 30 minutes: at most two attempts per hour over the 3 days, a loss cited at most 30 minutes after.
  assert.ok(get12("Z2").checks <= 3 * 24 * 2 + 10, `Z2: attempts back off ${get12("Z2").checks}`);
  assert.ok(get12("Z2").lossCited, "Z2: the loss is cited");
  assert.ok(get12("Z2").notifiedAtMin - get12("Z2").historyBackAtMin <= 30, `Z2: cited at most 30 minutes after the history returns ${JSON.stringify(get12("Z2"))}`);
  assert.ok(get12("Z2b").notifiedAtMin - get12("Z2b").historyBackAtMin <= 10, `Z2b: cited at the next passes ${JSON.stringify(get12("Z2b"))}`);
  // Z3: a truncated last check never ends the surveillance, even passes later.
  assert.ok(get12("Z3").lossCited, "Z3: the loss is cited");
  assert.equal(get12("Z3").watchedAtEnd, 1, "Z3: a truncated history keeps the surveillance");
}

// v13 cases (counter-check v13): link faults, concurrent settlement, slow writes, clocks, late upload, cost, evidence.
{
  const { results: r13 } = await import("./test-support/sync-reconciler-v13-cases.mjs");
  const g = new Map(r13.map(x => [x.id, x]));
  const get13 = id => { const x = g.get(id); assert.ok(x, id); assert.ok(!x.crash, `${id}: ${x.crash}`); return x; };
  // G1, G2, X5c: the note holds the server's bytes whatever the receipt says; the loss at +60 s is cited and notified.
  for (const id of ["G1", "G2", "X5c"]) {
    const x = get13(id);
    assert.equal(x.onDisk, "Contrôle comptable intégral.\n", `${id}: published`);
    assert.equal(x.ledger.length, 1, `${id}: the publication is inscribed ${JSON.stringify(x)}`);
    assert.ok(x.cited, `${id}: the server line is cited ${JSON.stringify(x)}`);
    assert.equal(x.firstNoticeAfterLossAtS, 60, `${id}: notified at the loss ${JSON.stringify(x)}`);
  }
  assert.equal(get13("G2").planStatus, "conflict", "G2: the receipt says conflict although the note holds the server's bytes");
  // S1: a slow legitimate write whose owner is alive is watched but silent until published; the later loss notifies.
  assert.equal(get13("S1").firstLedgerAtS, 120, "S1: inscribed after the in-flight delay");
  assert.equal(get13("S1").firstNoticeAtS, 600, `S1: no false alert while in flight, the loss notified ${JSON.stringify(get13("S1"))}`);
  assert.deepEqual(get13("S1").ledger, [false], "S1: confirmed");
  // S4: the slow write fails before the exchange, nothing published: watched, silent.
  assert.equal(get13("S4").firstNoticeAtS, null, `S4: no alert for a write never published ${JSON.stringify(get13("S4"))}`);
  // S2: a reader clock that goes back an hour delays neither the in-flight delay nor the first check.
  assert.ok(get13("S2").firstNoticeAtS !== null && get13("S2").firstNoticeAtS <= 330, `S2: notified at the loss ${JSON.stringify(get13("S2"))}`);
  // W1: the window runs from the first upload Sync shows: the overwrite an hour after the late upload is cited.
  assert.ok(get13("W1").cited && get13("W1").notice, `W1: cited and notified ${JSON.stringify(get13("W1"))}`);
  assert.equal(get13("W1").untilAfterUploadH, 168, "W1: watched 168 h from the upload");
  // P2: a path failing alone follows its own capped backoff (one early retry per failure episode).
  assert.ok(get13("P2").callsALastTwoHours <= 5, `P2: at most about two attempts per hour ${JSON.stringify(get13("P2"))}`);
  // P5: a local change during an outage does not bypass the backoff.
  assert.ok(get13("P5").callsInOneHour <= 10, `P5: backoff kept despite the local change ${JSON.stringify(get13("P5"))}`);
  // D1: the note on disk holding the bytes never confirms (a tool can leave them); D2: neither does another device's version.
  assert.deepEqual(get13("D1").afterFirst, [true], "D1: unconfirmed despite the note on disk");
  assert.ok(get13("D1").cited && get13("D1").notice, "D1: the later loss is cited and notified");
  assert.deepEqual(get13("D2").ledger, [true], `D2: unconfirmed ${JSON.stringify(get13("D2"))}`);
  assert.ok(get13("D2").cited && get13("D2").notice, "D2: the unconfirmed loss is cited and notified");
  // S5: watched silently while its owner lives; once the owner stopped, the loss of the unconfirmed write notifies.
  assert.deepEqual(get13("S5").inFlightAt150, [true], `S5: in flight while the owner lives ${JSON.stringify(get13("S5"))}`);
  assert.ok(get13("S5").firstNoticeAtS !== null && get13("S5").firstNoticeAtS >= 200 && get13("S5").firstNoticeAtS <= 240,
    `S5: notified once the owner stopped ${JSON.stringify(get13("S5"))}`);
  assert.deepEqual(get13("S5").ledger, [true], "S5: unconfirmed");
  // D3: an upload of the same bytes by an earlier write is ambiguous evidence.
  assert.deepEqual(get13("D3").ledger, [false, true], `D3: the second write stays unconfirmed ${JSON.stringify(get13("D3"))}`);
  // D4: without any upload in Sync, the governed journal's late confirmation alone confirms the write.
  assert.deepEqual(get13("D4").before, [true], `D4: unconfirmed first ${JSON.stringify(get13("D4"))}`);
  assert.deepEqual(get13("D4").ledger, [false], `D4: confirmed by the late confirmation ${JSON.stringify(get13("D4"))}`);
  assert.ok(get13("D4").cited, "D4: the loss is cited");
}

// v14 cases (counter-check v14): no intent in flight stays silent for good; the surveillance waits for the upload.
{
  const { results: r14 } = await import("./test-support/sync-reconciler-v14-cases.mjs");
  const g = new Map(r14.map(x => [x.id, x]));
  const get14 = id => { const x = g.get(id); assert.ok(x, id); assert.ok(!x.crash, `${id}: ${x.crash}`); return x; };
  // IF2, IF2d: an intent of another live process is judged at the latest 30 minutes after it was first seen.
  for (const id of ["IF2", "IF2d"]) {
    assert.ok(get14(id).firstNoticeAtS !== null && get14(id).firstNoticeAtS <= 1830, `${id}: judged within 30 minutes ${JSON.stringify(get14(id))}`);
    assert.ok(get14(id).cited, `${id}: the server line is cited`);
  }
  // IF5: the same bytes as an earlier write, uploaded after the write in between: the order of versions ends "in flight"
  // (judged at once), but never confirms (v15, OR2): op3 stays unconfirmed and its loss notifies, never grouped.
  assert.deepEqual(get14("IF5").rows, [["op1", false], ["op2", false], ["op3", true]], `IF5: judged by the order, unconfirmed ${JSON.stringify(get14("IF5"))}`);
  assert.equal(get14("IF5").lossNoticeAtS, 600, "IF5: the loss notified at once");
  // IF1b: a journal that refuses every write after the link: the released intent is judged, the loss notified.
  assert.equal(get14("IF1b").lossNoticeAtS, 60, `IF1b: notified at the loss ${JSON.stringify(get14("IF1b"))}`);
  // IF1f, IF1g: a confirmation that meets another process's lock; the plan does not stay `applying`; the loss notifies.
  for (const [id, at] of [["IF1f", 3600], ["IF1g", 60]]) {
    const x = get14(id);
    assert.equal(x.r3.err, "database is locked", `${id}: the confirmation met the lock`);
    assert.notEqual(x.planStatusAfter, "applying", `${id}: the plan is not left applying ${JSON.stringify(x)}`);
    assert.equal(x.lossNoticeAtS, at, `${id}: notified at the loss ${JSON.stringify(x)}`);
  }
  assert.deepEqual(get14("IF1f").rows, [false, false, true], "IF1f: op3 released, judged and unconfirmed (the order never confirms)");
  // WN1, WN4: the surveillance waits for the first upload; the overwrite an hour later is a new, notified finding.
  for (const id of ["WN1", "WN4"]) assert.ok(get14(id).lossNoticeMinAfter !== null && get14(id).lossNoticeMinAfter <= 2, `${id}: notified ${JSON.stringify(get14(id))}`);
  // WN5: an upload seen only by the last check extends the surveillance. WN6: no upload in 30 days is notified.
  assert.ok(get14("WN5").finalBranch && get14("WN5").watchedEnd === 1, `WN5: still watched ${JSON.stringify(get14("WN5"))}`);
  assert.equal(get14("WN5").noticeMinAfterBound, 61, "WN5: the overwrite after the late upload notifies");
  for (const id of ["WN6", "WN6b"]) {
    assert.ok(get14(id).abandoned && get14(id).watchedEnd === 0, `${id}: abandoned with the write's line ${JSON.stringify(get14(id))}`);
    assert.ok(get14(id).noticeMinAfterBound !== null && get14(id).noticeMinAfterBound <= 5, `${id}: the abandonment notifies ${JSON.stringify(get14(id))}`);
  }
  // IF1h: a lock met once by the confirmation is tried again: the plan is committed and the write confirmed.
  assert.deepEqual([get14("IF1h").err, get14("IF1h").busy, get14("IF1h").planStatus, get14("IF1h").ledger], [null, 1, "committed", [false]],
    `IF1h: confirmed after a retry ${JSON.stringify(get14("IF1h"))}`);
  // D5: a later write left the same bytes: the order of versions cannot tell, op-a stays unconfirmed.
  assert.deepEqual(get14("D5").ledger, [["op-0", false], ["op-a", true], ["op-b", false]], `D5: ${JSON.stringify(get14("D5"))}`);
  // BK5: a wall clock that goes back two hours does not delay the citation beyond 30 minutes.
  assert.ok(get14("BK5").notifiedMinAfterReturn !== null && get14("BK5").notifiedMinAfterReturn <= 30, `BK5: ${JSON.stringify(get14("BK5"))}`);
}

// v15 cases (counter-check v15): the order of versions never confirms; clock jumps never end a surveillance sooner;
// the abandonment is never skipped; a reader restart never resets the 30-minute judgement.
{
  const { results: r15 } = await import("./test-support/sync-reconciler-v15-cases.mjs");
  const g = new Map(r15.map(x => [x.id, x]));
  const get15 = id => { const x = g.get(id); assert.ok(x, id); assert.ok(!x.crash, `${id}: ${x.crash}`); return x; };
  for (const id of ["OR2", "OR3"]) {
    assert.ok(get15(id).lineBcited, `${id}: op2's line stays cited ${JSON.stringify(get15(id))}`);
    assert.deepEqual(get15(id).rows, [["op1", false], ["op2", false], ["op3", true]], `${id}: op3 stays unconfirmed`);
  }
  for (const id of ["DF", "DF2"]) {
    const x = get15(id);
    assert.deepEqual([x.watchedDuringJump, x.watchedAfter], [1, 1], `${id}: a clock jump never ends the surveillance ${JSON.stringify(x)}`);
    assert.ok(x.lossNoticeMinAfter !== null && x.lossNoticeMinAfter <= 2, `${id}: the overwrite after the jump notifies ${JSON.stringify(x)}`);
  }
  for (const id of ["AB1", "AB3"]) {
    const x = get15(id);
    assert.ok(x.abandonments === 1 && x.notified && x.watchedEnd === 0, `${id}: the abandonment is caught up, notified ${JSON.stringify(x)}`);
  }
  assert.ok(get15("AB1").abandonDay >= 31 && get15("AB1").abandonDay <= 32, `AB1: the stop is not counted ${JSON.stringify(get15("AB1"))}`);
  assert.ok(get15("AB3").abandonDay < 30.5, `AB3: caught up at the next passes ${JSON.stringify(get15("AB3"))}`);
  assert.ok(get15("K2").watchedBeforeUpload === 1 && get15("K2").lossNoticeMinAfter !== null && get15("K2").lossNoticeMinAfter <= 2,
    `K2: op3 waits for its own upload ${JSON.stringify(get15("K2"))}`);
  assert.ok(get15("IFR").firstNoticeAtS !== null && get15("IFR").firstNoticeAtS <= 1830, `IFR: judged at 30 minutes despite restarts ${JSON.stringify(get15("IFR"))}`);
}

// v16 (generated scenarios): one reduced witness per mechanism of the generator's long budget, and three whole scenarios,
// replayed through the generator's oracle in a child process. Every one must hold every invariant.
{
  const { spawnSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const child = spawnSync(process.execPath, [fileURLToPath(new URL("./test-support/sync-reconciler-v16-cases.mjs", import.meta.url))],
    { encoding: "utf8", timeout: 300_000, maxBuffer: 16 * 1024 * 1024 });
  assert.equal(child.status, 0, `v16 generated cases: ${child.stderr?.slice(-2000)}`);
  const r16 = child.stdout.split(/\r?\n/).filter(line => line.startsWith("{")).map(line => JSON.parse(line));
  assert.equal(r16.length, 12, `v16: every case ran ${child.stdout.slice(-500)}`);
  for (const x of r16) assert.deepEqual(x.violations, [], `${x.id}: ${JSON.stringify(x.violations)}`);
}

// v17 (final review): the 29 hand cases, through the derived fixture, in a child process. Every one holds every invariant.
{
  const { spawnSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const child = spawnSync(process.execPath, [fileURLToPath(new URL("./test-support/sync-reconciler-v17-cases.mjs", import.meta.url))],
    { encoding: "utf8", timeout: 600_000, maxBuffer: 16 * 1024 * 1024 });
  assert.equal(child.status, 0, `v17 final review cases: ${child.stderr?.slice(-2000)}`);
  const r17 = child.stdout.split(/\r?\n/).filter(line => line.startsWith("{")).map(line => JSON.parse(line));
  assert.equal(r17.length, 29, `v17: every case ran ${child.stdout.slice(-500)}`);
  for (const x of r17) assert.deepEqual(x.violations, [], `${x.id}: ${JSON.stringify(x.violations)}`);
}

// v18 (extended generator): its reduced witnesses on 8124605d, in a child process. Every one holds every invariant.
{
  const { spawnSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const child = spawnSync(process.execPath, [fileURLToPath(new URL("./test-support/sync-reconciler-v18-cases.mjs", import.meta.url))],
    { encoding: "utf8", timeout: 300_000, maxBuffer: 16 * 1024 * 1024 });
  assert.equal(child.status, 0, `v18 generated cases: ${child.stderr?.slice(-2000)}`);
  const r18 = child.stdout.split(/\r?\n/).filter(line => line.startsWith("{")).map(line => JSON.parse(line));
  assert.equal(r18.length, 15, `v18: every case ran ${child.stdout.slice(-500)}`);
  for (const x of r18) assert.deepEqual(x.violations, [], `${x.id}: ${JSON.stringify(x.violations)}`);
}

// A second generated range beside the workflow's seed 285: the alert-note oracle (I7) and every other invariant on
// scenarios the alert episodes were not written against. GENERATED_EXTRA_SEED and GENERATED_EXTRA_COUNT override it.
if (process.platform !== "win32") {
  const { spawnSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const seed = process.env.GENERATED_EXTRA_SEED ?? "91001000", count = process.env.GENERATED_EXTRA_COUNT ?? "600";
  const output = mkdtempSync(join(tmpdir(), "sync-extra-range-"));
  const child = spawnSync(process.execPath, [fileURLToPath(new URL("./sync-reconciler-generator/run.mjs", import.meta.url)),
    "--seed", seed, "--count", count, "--output", output], { encoding: "utf8", timeout: 900_000, maxBuffer: 64 * 1024 * 1024 });
  assert.equal(child.status, 0, `generated range ${seed}+${count}: ${child.stdout.slice(-1500)} ${child.stderr?.slice(-1000)}`);
}

// Recovery identity (I3 review of ff64b775): only the very staged file confirms an intent after a crash; the same
// bytes left by a tool during the downtime, in a new file or in place, leave it unconfirmed.
{
  const { spawnSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const child = spawnSync(process.execPath, [fileURLToPath(new URL("./test-support/sync-reconciler-recovery-identity.mjs", import.meta.url))],
    { encoding: "utf8", timeout: 300_000, maxBuffer: 16 * 1024 * 1024 });
  const rows = child.stdout.split(/\r?\n/).filter(line => line.startsWith("{")).map(line => JSON.parse(line));
  assert.equal(child.status, 0, `recovery identity: ${child.stdout.slice(-2000)} ${child.stderr?.slice(-2000)}`);
  if (!rows[0]?.skipped) {
    assert.equal(rows.length, 5, `recovery identity: every case ran ${child.stdout.slice(-500)}`);
    for (const r of rows) assert.ok(r.ok, `recovery identity ${r.name}: ${JSON.stringify(r)}`);
  }
}

// Incident and alert episode regressions, also exercised on platforms without native exchange.
{
  const { spawnSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  // Its readers are separate Node processes; a cold start on a Windows runner takes seconds each.
  const child = spawnSync(process.execPath, ["--test", fileURLToPath(new URL("./test-support/sync-reconciler-alert-episodes.mjs", import.meta.url))],
    { encoding: "utf8", timeout: 300_000, maxBuffer: 16 * 1024 * 1024 });
  assert.equal(child.status, 0, `alert episodes: ${child.stdout} ${child.stderr}`);
}

// Alert notes through the real governed path (headless-guarded): one note per real loss, the same identifier as MCP,
// no second note after a crash between the governed commit and the ledger or after a restart, closing keeps edits.
{
  const { spawnSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const child = spawnSync(process.execPath, [fileURLToPath(new URL("./test-support/sync-reconciler-alert-notes.mjs", import.meta.url))],
    { encoding: "utf8", timeout: 300_000, maxBuffer: 16 * 1024 * 1024 });
  const line = child.stdout.split(/\r?\n/).find(l => l.startsWith("{"));
  assert.equal(child.status, 0, `alert notes: ${child.stdout.slice(-3000)} ${child.stderr?.slice(-2000)}`);
  assert.ok(line && (JSON.parse(line).skipped || JSON.parse(line).ok), `alert notes: ${line}`);
}

// Alert notes in nominal use (real governed writes, simulated Sync): no note without a loss, even with Sync 20 minutes
// late; with 10 real losses, 10 notes, each with its alert's identifier, written at detection. The network goes down 5 minutes every 20
// minutes: each closure is shorter than 30 minutes, so the ten outages are one incident episode, written once.
{
  const { spawnSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const expected = { nominal: 0, slowSync: 0, outage: 1, lossControl: 10 };
  for (const [variant, notes] of Object.entries(expected)) {
    const child = spawnSync(process.execPath, [fileURLToPath(new URL("./test-support/sync-reconciler-alert-noise.mjs", import.meta.url)), variant],
      { encoding: "utf8", timeout: 600_000, maxBuffer: 16 * 1024 * 1024 });
    assert.equal(child.status, 0, `alert noise ${variant}: ${child.stderr?.slice(-2000)}`);
    const r = JSON.parse(child.stdout.split(/\r?\n/).find(l => l.startsWith("{")));
    if (r.skipped) continue;
    assert.equal(r.alertNotes, notes, `alert noise ${variant}: ${JSON.stringify(r)}`);
    assert.ok(r.alertNoteIdsMatch, `alert noise ${variant}: identifiers ${JSON.stringify(r)}`);
    if (variant === "lossControl") {
      assert.equal(r.alertsOpenAtEnd, 10, `alert noise ${variant}: one open alert per loss ${JSON.stringify(r)}`);
      // A real loss is noted on the pass that detects it; Sync 20 minutes late (slowSync) writes none.
      assert.ok(r.realLosses.length === 10 && r.realLosses.every(x => x.individualNote && x.detectionToNoteMin === 0),
        `alert noise ${variant}: each real loss noted at detection ${JSON.stringify(r.realLosses)}`);
    }
  }
}

console.log(`sync reconciler cases: ok (${cases.length} W/X, ${results.length} N, R, V, B, D, G, J, F, L, v11 C/K/R/T/Z/E, v12 X/N/Z, v13 G/X/S/W/P/D, v14 IF/WN/BK, v15 OR/DF/AB/K/IFR, v16 generated, v17 final review, v18 extended generator, generated range, recovery identity, alert notes)`);
