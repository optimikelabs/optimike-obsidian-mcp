// Cases W1-W13 and X1-X10 of the independent counter-checks (v4, v5) of the Sync reconciler, kept as non-regression.
// Each case is a Sync history and a ledger; `verdict` says whether the server line it names is reported.
import { createHash } from "node:crypto";
const { detectOverwrites, prepareRepair } = await import("../../dist/services/syncReconciler/detect.js");
const sha = t => createHash("sha256").update(t).digest("hex");
const S = "srv", K = "phone-k", L = "laptop-l";
let uid = 1;
const v = (device, ts, text) => ({ uid: uid++, device, ts, deleted: false, sha256: sha(text), text });
const w = (op, before, after, at) => ({ operationId: op, path: "n.md", beforeSha256: sha(before), afterSha256: sha(after), beforeText: before, afterText: after, committedAtMs: at });
const run = (versions, ledger, extra = {}) => {
  const input = { path: "n.md", versions, ledger, serverDevices: new Set([S]), deltaMs: 12_000, unpublishedBeforeMs: 10_000_000, managedKeys: ["created_at", "updated_at"], localText: versions.at(-1).text, ...extra };
  const d = detectOverwrites(input); const r = prepareRepair(input, d);
  return { findings: d.findings.map(f => ({ kind: f.kind, severity: f.severity, reason: f.reason, missing: f.missingLines, certainty: f.certainty })), repair: r ? { status: r.status, text: r.text ?? r.proposedText ?? null, keys: Object.keys(r) } : null };
};
const T = 1_000_000;
const out = [];
const report = (id, title, line, res, expectLost = true) => {
  const cited = res.findings.filter(f => f.missing?.some(m => m === line || m === line.replace(/\r$/, "")));
  const verdict = !expectLost ? (res.findings.some(f => (f.severity ?? "alert") === "alert") ? "fausse alerte" : "propre")
    : cited.some(f => (f.severity ?? "alert") === "alert") ? "alerte" : cited.length ? "RÉCAPITULATIF SEULEMENT" : "MANQUÉE";
  out.push({ id, title, verdict, findings: res.findings, repair: res.repair });
};

// W1 : V8 refait, octets de la réparation. Note BOM+CRLF, le serveur ajoute une ligne, un appareil normalise en LF et la perd.
{ uid = 1; const b = "﻿# N\r\n\r\n## A\r\nalpha\r\n\r\n## C\r\ngamma\r\n"; const after = b.replace("## C\r\n", "## C\r\nAjout serveur CRLF.\r\n");
  const head = b.replace(/\r\n/g, "\n");
  const res = run([v(K, T, b), v(S, T + 31_000, after), v(L, T + 80_000, head)], [w("op1", b, after, T + 30_000)]);
  report("W1", "V8 : CRLF normalisé en LF par l, ligne serveur perdue", "Ajout serveur CRLF.", res);
  const t = res.repair?.text;
  out.at(-1).repairBytes = t == null ? null : { crlf: (t.match(/\r\n/g) || []).length, lfSeul: (t.match(/(?<!\r)\n/g) || []).length, bom: t.startsWith("﻿"), contientLigne: t.includes("Ajout serveur CRLF.") }; }

// W2 : ligne serveur dans un bloc de code dont les commentaires « # étape » se répètent ; k (en retard) écrit la même ligne sous le premier.
{ uid = 1; const b = "# N\n\n## B\nbeta\n```bash\n# étape\necho un\n# étape\necho deux\n```\n\n## C\ngamma\n";
  const after = b.replace("# étape\necho deux\n", "# étape\necho serveur\necho deux\n");
  const head = b.replace("# étape\necho un\n", "# étape\necho serveur\necho un\n");
  report("W2", "bloc de code, commentaires répétés pris pour des titres", "echo serveur",
    run([v(K, T, b), v(S, T + 31_000, after), v(K, T + 80_000, head)], [w("op1", b, after, T + 30_000)])); }

// W3 : frontmatter : le serveur passe statut à clos ; k (sans l'avoir reçu) trie les clés, garde « statut: actif ».
{ uid = 1; const b = "---\nstatut: actif\npriorite: 2\ntags:\n  - projet\n---\n# N\n\n## B\nbeta\n";
  const after = b.replace("statut: actif", "statut: clos");
  const head = "---\npriorite: 2\nstatut: actif\ntags:\n  - projet\n---\n# N\n\n## B\nbeta\n";
  report("W3", "frontmatter trié par un plugin, valeur serveur écrasée", "statut: clos",
    run([v(K, T, b), v(S, T + 31_000, after), v(K, T + 80_000, head)], [w("op1", b, after, T + 30_000)])); }

// W3b : témoin : tri des clés APRÈS réception de la valeur serveur. Aucune perte.
{ uid = 1; const b = "---\nstatut: actif\npriorite: 2\ntags:\n  - projet\n---\n# N\n\n## B\nbeta\n";
  const after = b.replace("statut: actif", "statut: clos");
  const head = "---\npriorite: 2\nstatut: clos\ntags:\n  - projet\n---\n# N\n\n## B\nbeta\n";
  report("W3b", "frontmatter trié après réception (témoin)", "statut: clos",
    run([v(K, T, b), v(S, T + 31_000, after), v(K, T + 80_000, head)], [w("op1", b, after, T + 30_000)]), false); }

// W4 : note vidée par k puis réécrite de mémoire sans la ligne serveur.
{ uid = 1; const b = "# N\n\n## A\nalpha\n\n## B\nbeta\n\n## C\ngamma\n"; const after = b.replace("## B\n", "## B\nLigne serveur W4.\n");
  const head = b.replace("gamma\n", "gamma\nRéécrit par k.\n");
  report("W4", "note vidée puis réécrite", "Ligne serveur W4.",
    run([v(K, T, b), v(S, T + 31_000, after), v(K, T + 60_000, ""), v(K, T + 80_000, head)], [w("op1", b, after, T + 30_000)])); }

// W5 : « restauration » par une ligne identique tapée par k dans une AUTRE section après la perte.
{ uid = 1; const b = "# N\n\n## A\nalpha\n\n## B\nbeta\n\n## C\ngamma\n"; const after = b.replace("## B\n", "## B\n- À relire\n");
  const lost = b.replace("gamma\n", "gamma\nNote de l.\n");
  const head = lost.replace("## C\n", "## C\n- À relire\n");
  report("W5", "perte, puis même texte retapé ailleurs (C)", "- À relire",
    run([v(K, T, b), v(S, T + 31_000, after), v(L, T + 80_000, lost), v(K, T + 140_000, head)], [w("op1", b, after, T + 30_000)])); }

// W6 : perte puis même texte retapé à la même place par k 60 s plus tard (restauration humaine). Attendu : rien ou récapitulatif.
{ uid = 1; const b = "# N\n\n## A\nalpha\n\n## B\nbeta\n\n## C\ngamma\n"; const after = b.replace("## B\n", "## B\n- À relire\n");
  const lost = b.replace("gamma\n", "gamma\nNote de l.\n");
  const head = lost.replace("## B\n", "## B\n- À relire\n");
  report("W6", "perte puis même texte retapé à la même place", "- À relire",
    run([v(K, T, b), v(S, T + 31_000, after), v(L, T + 80_000, lost), v(K, T + 140_000, head)], [w("op1", b, after, T + 30_000)]), false); }

// W7 : deux écritures serveur ; la 1re est perdue et la 2e est écrite sur la version sans elle (le serveur a reçu la perte).
{ uid = 1; const b = "# N\n\n## A\nalpha\n\n## B\nbeta\n\n## C\ngamma\n"; const a1 = b.replace("## B\n", "## B\nPremière serveur.\n");
  const lost = b.replace("gamma\n", "gamma\nNote de l.\n"); const a2 = lost.replace("## A\n", "## A\nSeconde serveur.\n");
  report("W7", "1re ligne serveur perdue, 2e écrite par-dessus la perte", "Première serveur.",
    run([v(K, T, b), v(S, T + 31_000, a1), v(L, T + 80_000, lost), v(S, T + 101_000, a2)], [w("op1", b, a1, T + 30_000), w("op2", lost, a2, T + 100_000)])); }

// W8 : ligne serveur dans un callout/citation (« > »), k en retard réécrit le callout.
{ uid = 1; const b = "# N\n\n## B\n> [!note]\n> premier\n> second\n\n## C\ngamma\n"; const after = b.replace("> premier\n", "> premier\n> ajout serveur\n");
  const head = b.replace("> second\n", "> second modifié par k\n");
  report("W8", "ligne serveur dans un callout réécrit par k", "> ajout serveur",
    run([v(K, T, b), v(S, T + 31_000, after), v(K, T + 80_000, head)], [w("op1", b, after, T + 30_000)])); }

// W9 : tâche cochée par k (sans réception) sur la ligne que le serveur a complétée.
{ uid = 1; const b = "# N\n\n## B\n- [ ] Envoyer le devis\n\n## C\ngamma\n"; const after = b.replace("- [ ] Envoyer le devis\n", "- [ ] Envoyer le devis 📅 2026-12-02\n");
  const head = b.replace("- [ ] Envoyer le devis\n", "- [x] Envoyer le devis ✅ 2026-11-30\n");
  report("W9", "tâche cochée par k pendant que le serveur la date", "- [ ] Envoyer le devis 📅 2026-12-02",
    run([v(K, T, b), v(S, T + 31_000, after), v(K, T + 80_000, head)], [w("op1", b, after, T + 30_000)])); }

const J = (...xs) => xs.join("\n") + "\n";
// W10 : deux voisines de la ligne serveur réécrites par k (sans réception) ; une seule écriture serveur.
{ uid = 1; const b = J("# N", "", "## A", "alpha", "omega", "", "## C", "gamma"); const a1 = J("# N", "", "## A", "alpha", "Ligne S1.", "omega", "", "## C", "gamma");
  const hk = J("# N", "", "## A", "alpha (k)", "omega (k)", "", "## C", "gamma");
  report("W10", "voisines réécrites, 1 écriture serveur", "Ligne S1.",
    run([v(K, T, b), v(S, T + 31_000, a1), v(K, T + 80_000, hk)], [w("op1", b, a1, T + 30_000)])); }
// W11 : même perte, puis le serveur écrit ailleurs sur la version de k (il l'a reçue). Deux écritures serveur.
{ uid = 1; const b = J("# N", "", "## A", "alpha", "omega", "", "## C", "gamma"); const a1 = J("# N", "", "## A", "alpha", "Ligne S1.", "omega", "", "## C", "gamma");
  const hk = J("# N", "", "## A", "alpha (k)", "omega (k)", "", "## C", "gamma"); const a2 = J("# N", "", "## A", "alpha (k)", "omega (k)", "", "## C", "Seconde serveur.", "gamma");
  report("W11", "voisines réécrites, puis 2e écriture serveur sur la version de k", "Ligne S1.",
    run([v(K, T, b), v(S, T + 31_000, a1), v(K, T + 80_000, hk), v(S, T + 101_000, a2)], [w("op1", b, a1, T + 30_000), w("op2", hk, a2, T + 100_000)])); }
// W12 : témoin, une seule voisine réécrite, puis 2e écriture serveur.
{ uid = 1; const b = J("# N", "", "## A", "alpha", "omega", "", "## C", "gamma"); const a1 = J("# N", "", "## A", "alpha", "Ligne S1.", "omega", "", "## C", "gamma");
  const hk = J("# N", "", "## A", "alpha", "omega (k)", "", "## C", "gamma"); const a2 = J("# N", "", "## A", "alpha", "omega (k)", "", "## C", "Seconde serveur.", "gamma");
  report("W12", "une voisine réécrite, puis 2e écriture serveur", "Ligne S1.",
    run([v(K, T, b), v(S, T + 31_000, a1), v(K, T + 80_000, hk), v(S, T + 101_000, a2)], [w("op1", b, a1, T + 30_000), w("op2", hk, a2, T + 100_000)])); }
// W13 : paragraphe de deux lignes réécrit en une par k autour de la ligne serveur, puis 2e écriture serveur.
{ uid = 1; const b = J("# N", "", "## A", "para un", "para deux", "", "## C", "gamma"); const a1 = J("# N", "", "## A", "para un", "Ligne S1.", "para deux", "", "## C", "gamma");
  const hk = J("# N", "", "## A", "Paragraphe réécrit par k.", "", "## C", "gamma"); const a2 = J("# N", "", "## A", "Paragraphe réécrit par k.", "", "## C", "Seconde serveur.", "gamma");
  report("W13", "paragraphe réécrit autour de la ligne serveur, puis 2e écriture", "Ligne S1.",
    run([v(K, T, b), v(S, T + 31_000, a1), v(K, T + 80_000, hk), v(S, T + 101_000, a2)], [w("op1", b, a1, T + 30_000), w("op2", hk, a2, T + 100_000)])); }
// ---------- v5 : cas nouveaux autour de F1, F3 et du frontmatter ----------
const { parseDocument } = await import("yaml");
const yamlOk = t => { if (!t) return null; const ls = t.replace(/^﻿/, "").split(/\r?\n/); if (ls[0] !== "---") return "sans fm"; const e = ls.indexOf("---", 1); if (e < 0) return "fm non fermé"; const d = parseDocument(ls.slice(1, e).join("\n"), { uniqueKeys: true }); return d.errors.length ? "INVALIDE: " + d.errors[0].message.split("\n")[0] : "valide"; };
const cnt = (t, l) => t.split(/\r?\n/).filter(x => x === l).length;
const X = (id, title, line, versions, ledger, expectLost = true) => { uid = 1; const vs = versions(); const lg = ledger(); report(id, title, line, run(vs, lg), expectLost); const o = out.at(-1); o.yaml = yamlOk(o.repair?.text);
  const head = vs.at(-1).text; o.preuve = { ligne: line, teteSha256: sha(head), occurrencesTete: cnt(head, line), ecritures: lg.map(x => ({ op: x.operationId, avantSha256: x.beforeSha256, apresSha256: x.afterSha256, occAvant: cnt(x.beforeText, line), occApres: cnt(x.afterText, line) })), tete: head, ecrituresTextes: lg.map(x => ({ op: x.operationId, avant: x.beforeText, apres: x.afterText })) }; };
const B0 = J("# N", "", "## A", "alpha", "omega", "", "## C", "gamma");
const A1 = J("# N", "", "## A", "alpha", "Ligne S1.", "omega", "", "## C", "gamma");
const K1 = J("# N", "", "## A", "alpha (k)", "omega (k)", "", "## C", "gamma");
// X1 : voisines réécrites ET ligne serveur déplacée en C par k (contenu présent), 2e écriture serveur. Témoin : pas de perte.
{ const hk = J("# N", "", "## A", "alpha (k)", "omega (k)", "", "## C", "Ligne S1.", "gamma"); const a2 = hk.replace("gamma\n", "gamma\nSeconde serveur.\n");
  X("X1", "voisines réécrites + ligne déplacée en C par k, 2e écriture (témoin)", "Ligne S1.",
    () => [v(K, T, B0), v(S, T + 31_000, A1), v(K, T + 80_000, hk), v(S, T + 101_000, a2)], () => [w("op1", B0, A1, T + 30_000), w("op2", hk, a2, T + 100_000)], false); }
// X1b : même chose, puis l supprime la ligne déplacée après la 2e écriture serveur.
{ const hk = J("# N", "", "## A", "alpha (k)", "omega (k)", "", "## C", "Ligne S1.", "gamma"); const a2 = hk.replace("gamma\n", "gamma\nSeconde serveur.\n"); const hl = a2.replace("Ligne S1.\n", "");
  X("X1b", "ligne déplacée par k, puis supprimée par l après la 2e écriture", "Ligne S1.",
    () => [v(K, T, B0), v(S, T + 31_000, A1), v(K, T + 80_000, hk), v(S, T + 101_000, a2), v(L, T + 140_000, hl)], () => [w("op1", B0, A1, T + 30_000), w("op2", hk, a2, T + 100_000)]); }
// X2 : la même ligne existe déjà ailleurs (en C, écrite par une personne) ; voisines réécrites par k, ligne serveur perdue ; 2e écriture.
const B2 = J("# N", "", "## A", "- [ ] Relancer Paul", "omega", "", "## C", "- À relire", "gamma");
const A2 = B2.replace("- [ ] Relancer Paul\n", "- [ ] Relancer Paul\n- À relire\n");
const K2 = J("# N", "", "## A", "- [x] Relancer Paul ✅ 2026-11-30", "omega (k)", "", "## C", "- À relire", "gamma");
{ const a2 = K2.replace("gamma\n", "gamma\nSeconde serveur.\n");
  X("X2", "ligne déjà présente ailleurs, voisines réécrites, perte, 2e écriture", "- À relire",
    () => [v(K, T, B2), v(S, T + 31_000, A2), v(K, T + 80_000, K2), v(S, T + 101_000, a2)], () => [w("op1", B2, A2, T + 30_000), w("op2", K2, a2, T + 100_000)]); }
// X2b : idem, mais la 2e écriture serveur retire (gouverné) l'occurrence humaine de C. La ligne serveur de A n'existe plus nulle part.
{ const a2 = K2.replace("## C\n- À relire\ngamma\n", "## C\ngamma\nSeconde serveur.\n");
  X("X2b", "idem X2, la 2e écriture serveur retire l'autre occurrence (C)", "- À relire",
    () => [v(K, T, B2), v(S, T + 31_000, A2), v(K, T + 80_000, K2), v(S, T + 101_000, a2)], () => [w("op1", B2, A2, T + 30_000), w("op2", K2, a2, T + 100_000)]); }
// X2c : tout serveur : op1 écrit « - À relire » en A et en C ; k réécrit les voisines de A (perte) ; op2 retire celle de C.
{ const b = J("# N", "", "## A", "alpha", "omega", "", "## C", "gamma"); const a1 = J("# N", "", "## A", "alpha", "- À relire", "omega", "", "## C", "- À relire", "gamma");
  const hk = J("# N", "", "## A", "alpha (k)", "omega (k)", "", "## C", "- À relire", "gamma"); const a2 = J("# N", "", "## A", "alpha (k)", "omega (k)", "", "## C", "gamma", "Fait.");
  X("X2c", "op1 écrit la ligne en A et C ; k perd celle de A ; op2 retire celle de C", "- À relire",
    () => [v(K, T, b), v(S, T + 31_000, a1), v(K, T + 80_000, hk), v(S, T + 101_000, a2)], () => [w("op1", b, a1, T + 30_000), w("op2", hk, a2, T + 100_000)]); }
// X3 : trois écritures serveur ; S1 perdue avant la 2e (voisines réécrites), puis 3e écriture.
{ const a2 = K1.replace("gamma\n", "gamma\nSeconde serveur.\n"); const a3 = a2.replace("## C\n", "## C\nTroisième serveur.\n");
  X("X3", "voisines réécrites, puis 2e et 3e écritures serveur", "Ligne S1.",
    () => [v(K, T, B0), v(S, T + 31_000, A1), v(K, T + 80_000, K1), v(S, T + 101_000, a2), v(S, T + 131_000, a3)],
    () => [w("op1", B0, A1, T + 30_000), w("op2", K1, a2, T + 100_000), w("op3", a2, a3, T + 130_000)]); }
// X3b : trois écritures ; S1 survit à la 2e, perdue entre la 2e et la 3e (voisines réécrites par l).
{ const a2 = A1.replace("gamma\n", "gamma\nSeconde serveur.\n"); const hl = a2.replace("alpha\nLigne S1.\nomega\n", "alpha (l)\nomega (l)\n"); const a3 = hl.replace("## C\n", "## C\nTroisième serveur.\n");
  X("X3b", "S1 perdue entre la 2e et la 3e écriture", "Ligne S1.",
    () => [v(K, T, B0), v(S, T + 31_000, A1), v(S, T + 61_000, a2), v(L, T + 80_000, hl), v(S, T + 131_000, a3)],
    () => [w("op1", B0, A1, T + 30_000), w("op2", A1, a2, T + 60_000), w("op3", hl, a3, T + 130_000)]); }
// X4 : ligne serveur de forme « clé : valeur » (typographie française), perdue ; 2e écriture ; une autre ligne « - Action : … » existe.
{ const b = J("# N", "", "## A", "- Action : envoyer le devis", "", "## B", "beta", "omega", "", "## C", "gamma");
  const a1 = b.replace("beta\n", "beta\n- Action : relancer Paul\n"); const hl = b.replace("gamma\n", "gamma\nNote de l.\n"); const a2 = hl.replace("## C\n", "## C\nSeconde serveur.\n");
  X("X4", "« - Action : … » perdue, 2e écriture, autre « - Action : » dans la note", "- Action : relancer Paul",
    () => [v(K, T, b), v(S, T + 31_000, a1), v(L, T + 80_000, hl), v(S, T + 101_000, a2)], () => [w("op1", b, a1, T + 30_000), w("op2", hl, a2, T + 100_000)]); }
// X4b : témoin sans autre ligne « Action : ».
{ const b = J("# N", "", "## A", "alpha", "", "## B", "beta", "omega", "", "## C", "gamma");
  const a1 = b.replace("beta\n", "beta\n- Action : relancer Paul\n"); const hl = b.replace("gamma\n", "gamma\nNote de l.\n"); const a2 = hl.replace("## C\n", "## C\nSeconde serveur.\n");
  X("X4b", "témoin de X4 sans autre « Action : »", "- Action : relancer Paul",
    () => [v(K, T, b), v(S, T + 31_000, a1), v(L, T + 80_000, hl), v(S, T + 101_000, a2)], () => [w("op1", b, a1, T + 30_000), w("op2", hl, a2, T + 100_000)]); }
// X4c : une seule écriture serveur, ligne « Décision : … » perdue, l ajoute une autre « Décision : … ».
{ const b = J("# N", "", "## B", "beta", "omega", "", "## C", "gamma"); const a1 = b.replace("beta\n", "beta\nDécision : on garde Sync\n");
  const hl = b.replace("gamma\n", "gamma\nDécision : à revoir\n");
  X("X4c", "« Décision : » serveur perdue, une écriture, l ajoute une autre « Décision : »", "Décision : on garde Sync",
    () => [v(K, T, b), v(S, T + 31_000, a1), v(L, T + 80_000, hl)], () => [w("op1", b, a1, T + 30_000)]); }
// X4d : comme X4 mais la ligne « - Action : » concurrente est écrite par la 2e écriture serveur elle-même, dans une autre section.
{ const b = J("# N", "", "## B", "beta", "omega", "", "## C", "gamma");
  const a1 = b.replace("beta\n", "beta\n- Action : relancer Paul\n"); const hl = b.replace("gamma\n", "gamma\nNote de l.\n"); const a2 = hl.replace("## C\n", "## C\n- Action : envoyer le devis\n");
  X("X4d", "« - Action : » perdue ; la 2e écriture serveur ajoute une autre « - Action : » en C", "- Action : relancer Paul",
    () => [v(K, T, b), v(S, T + 31_000, a1), v(L, T + 80_000, hl), v(S, T + 101_000, a2)], () => [w("op1", b, a1, T + 30_000), w("op2", hl, a2, T + 100_000)]); }
// X5 : frontmatter trié par k ET valeur serveur perdue, puis 2e écriture serveur (autre clé) sur la version de k.
const F0 = "---\nstatut: actif\npriorite: 2\ntags:\n  - projet\n---\n# N\n\n## B\nbeta\n";
{ const a1 = F0.replace("statut: actif", "statut: clos"); const hk = "---\npriorite: 2\nstatut: actif\ntags:\n  - projet\n---\n# N\n\n## B\nbeta\n";
  const a2 = hk.replace("priorite: 2", "priorite: 3");
  X("X5", "fm trié + statut serveur perdu, puis 2e écriture (priorite)", "statut: clos",
    () => [v(K, T, F0), v(S, T + 31_000, a1), v(K, T + 80_000, hk), v(S, T + 101_000, a2)], () => [w("op1", F0, a1, T + 30_000), w("op2", hk, a2, T + 100_000)]); }
// X5a : témoin de X5 sans tri (k change seulement une autre clé, garde statut: actif).
{ const a1 = F0.replace("statut: actif", "statut: clos"); const hk = F0.replace("  - projet\n", "  - projet\n  - k\n");
  const a2 = hk.replace("priorite: 2", "priorite: 3");
  X("X5a", "fm statut serveur perdu (sans tri), puis 2e écriture (priorite)", "statut: clos",
    () => [v(K, T, F0), v(S, T + 31_000, a1), v(K, T + 80_000, hk), v(S, T + 101_000, a2)], () => [w("op1", F0, a1, T + 30_000), w("op2", hk, a2, T + 100_000)]); }
// X5b : W3 rejoué (une écriture) : alerte et réparation au YAML valide ?
{ const a1 = F0.replace("statut: actif", "statut: clos"); const hk = "---\npriorite: 2\nstatut: actif\ntags:\n  - projet\n---\n# N\n\n## B\nbeta\n";
  X("X5b", "fm trié + statut perdu, une écriture (W3)", "statut: clos", () => [v(K, T, F0), v(S, T + 31_000, a1), v(K, T + 80_000, hk)], () => [w("op1", F0, a1, T + 30_000)]); }
// X5c : W3b rejoué (témoin trié après réception).
{ const a1 = F0.replace("statut: actif", "statut: clos"); const hk = "---\npriorite: 2\nstatut: clos\ntags:\n  - projet\n---\n# N\n\n## B\nbeta\n";
  X("X5c", "fm trié après réception (W3b, témoin)", "statut: clos", () => [v(K, T, F0), v(S, T + 31_000, a1), v(K, T + 80_000, hk)], () => [w("op1", F0, a1, T + 30_000)], false); }
// X6 : liste : le serveur ajoute « urgent » à tags ; k (sans réception) ajoute « urgent » à aliases ; la version de k gagne.
{ const b = "---\ntags:\n  - projet\naliases:\n  - N\n---\n# N\n\n## B\nbeta\n"; const a1 = b.replace("  - projet\n", "  - projet\n  - urgent\n");
  const hk = b.replace("  - N\n", "  - N\n  - urgent\n");
  X("X6", "fm liste : tag serveur perdu, même valeur ajoutée sous aliases par k", "  - urgent", () => [v(K, T, b), v(S, T + 31_000, a1), v(K, T + 80_000, hk)], () => [w("op1", b, a1, T + 30_000)]); }
// X6b : liste : tag serveur perdu (simple), réparation YAML ?
{ const b = "---\ntags:\n  - projet\naliases:\n  - N\n---\n# N\n\n## B\nbeta\n"; const a1 = b.replace("  - projet\n", "  - projet\n  - urgent\n");
  const hk = b.replace("aliases:\n  - N\n", "aliases:\n  - N\n  - Note N\n");
  X("X6b", "fm liste : tag serveur perdu (k ajoute un alias)", "  - urgent", () => [v(K, T, b), v(S, T + 31_000, a1), v(K, T + 80_000, hk)], () => [w("op1", b, a1, T + 30_000)]); }
// X7 : YAML multi-lignes : le serveur ajoute une ligne au bloc « resume: | » ; k réécrit le bloc sans elle.
{ const b = "---\nresume: |\n  Première ligne.\n  Deuxième ligne.\nstatut: actif\n---\n# N\n\n## B\nbeta\n"; const a1 = b.replace("  Deuxième ligne.\n", "  Deuxième ligne.\n  Ajout serveur.\n");
  const hk = b.replace("  Deuxième ligne.\n", "  Deuxième ligne revue par k.\n");
  X("X7", "fm bloc multi-lignes : ligne serveur perdue", "  Ajout serveur.", () => [v(K, T, b), v(S, T + 31_000, a1), v(K, T + 80_000, hk)], () => [w("op1", b, a1, T + 30_000)]); }
// X7b : nouvelle clé pliée sur 2 lignes perdue entièrement.
{ const b = "---\nstatut: actif\n---\n# N\n\n## B\nbeta\n"; const a1 = b.replace("statut: actif\n", "statut: actif\nresume: >-\n  Synthèse du serveur.\n");
  const hk = b.replace("statut: actif\n", "statut: actif\ntags: [k]\n");
  X("X7b", "fm nouvelle clé pliée (2 lignes) perdue", "resume: >-", () => [v(K, T, b), v(S, T + 31_000, a1), v(K, T + 80_000, hk)], () => [w("op1", b, a1, T + 30_000)]); }
// X7c : nouvelle clé liste perdue, k a ajouté une autre clé liste après : la réparation colle les éléments sous la mauvaise clé ?
{ const b = "---\nstatut: actif\n---\n# N\n\n## B\nbeta\n"; const a1 = b.replace("statut: actif\n", "statut: actif\nliens:\n  - \"[[Projet X]]\"\n");
  const hk = b.replace("statut: actif\n", "statut: actif\naliases:\n  - Nk\n");
  X("X7c", "fm nouvelle clé liste perdue, k ajoute une autre liste", "liens:", () => [v(K, T, b), v(S, T + 31_000, a1), v(K, T + 80_000, hk)], () => [w("op1", b, a1, T + 30_000)]); }
// X8 : clé dupliquée dans la tête (YAML déjà invalide chez k) et valeur serveur perdue.
{ const b = "---\nstatut: actif\npriorite: 2\n---\n# N\n\n## B\nbeta\n"; const a1 = b.replace("statut: actif", "statut: clos");
  const hk = "---\nstatut: actif\npriorite: 2\nstatut: actif\n---\n# N\n\n## B\nbeta\n";
  X("X8", "tête à clé dupliquée, statut serveur perdu", "statut: clos", () => [v(K, T, b), v(S, T + 31_000, a1), v(K, T + 80_000, hk)], () => [w("op1", b, a1, T + 30_000)]); }
// X9 : F3, place disparue, une écriture : statut de la proposition et saut de ligne final.
{ X("X9", "F3 : place disparue (W10), statut de la proposition", "Ligne S1.", () => [v(K, T, B0), v(S, T + 31_000, A1), v(K, T + 80_000, K1)], () => [w("op1", B0, A1, T + 30_000)]); }
// X10 : ligne S présente ailleurs avant ; voisines réécrites (perte) ; la 2e écriture recrée « alpha / omega » en D.
{ const b = J("# N", "", "## A", "alpha", "omega", "", "## C", "Ligne S1.", "gamma"); const a1 = b.replace("alpha\nomega\n", "alpha\nLigne S1.\nomega\n");
  const hk = b.replace("alpha\nomega\n", "alpha (k)\nomega (k)\n"); const a2 = hk.replace("gamma\n", "gamma\n\n## D\nalpha\nomega\n");
  X("X10", "perte + ligne présente ailleurs + 2e écriture qui recrée les voisines en D", "Ligne S1.",
    () => [v(K, T, b), v(S, T + 31_000, a1), v(K, T + 80_000, hk), v(S, T + 101_000, a2)], () => [w("op1", b, a1, T + 30_000), w("op2", hk, a2, T + 100_000)]); }
// X10b : témoin de X10 sans la ligne préexistante en C.
{ const b = J("# N", "", "## A", "alpha", "omega", "", "## C", "gamma"); const a1 = J("# N", "", "## A", "alpha", "Ligne S1.", "omega", "", "## C", "gamma");
  const hk = J("# N", "", "## A", "alpha (k)", "omega (k)", "", "## C", "gamma"); const a2 = J("# N", "", "## A", "alpha (k)", "omega (k)", "", "## C", "gamma", "", "## D", "alpha", "omega");
  X("X10b", "témoin de X10 sans ligne préexistante en C", "Ligne S1.",
    () => [v(K, T, b), v(S, T + 31_000, a1), v(K, T + 80_000, hk), v(S, T + 101_000, a2)], () => [w("op1", b, a1, T + 30_000), w("op2", hk, a2, T + 100_000)]); }
// X5d : témoin de X5a : la 2e écriture serveur remet elle-même statut à une autre valeur (vrai remplacement, pas une perte).
{ const a1 = F0.replace("statut: actif", "statut: clos"); const a2 = a1.replace("statut: clos", "statut: sommeil");
  X("X5d", "témoin : le serveur remplace lui-même statut (pas une perte)", "statut: clos",
    () => [v(K, T, F0), v(S, T + 31_000, a1), v(S, T + 101_000, a2)], () => [w("op1", F0, a1, T + 30_000), w("op2", a1, a2, T + 100_000)], false); }
export const cases = out;
