// Cases N01-N29 of the independent counter-check v6 of the Sync reconciler, kept as non-regression.
// Each case is a Sync history and a ledger (N23-N25 go through the service); the caller checks the results.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseDocument } from "yaml";
await import("./isolated-state.mjs");
const scratch = mkdtempSync(path.join(os.tmpdir(), "optimike-reconciler-cases-"));
process.env.OBSIDIAN_RUNTIME_MODE = "headless-filesystem";
process.env.OBSIDIAN_VAULT = path.join(scratch, "fixture-vault") + "/";
mkdirSync(process.env.OBSIDIAN_VAULT, { recursive: true });
const { detectOverwrites, prepareRepair } = await import("../../dist/services/syncReconciler/detect.js");
const { SyncReconcilerLedger, LEDGER_TEXT_LIMIT } = await import("../../dist/services/syncReconciler/ledger.js");
const { SyncReconciler } = await import("../../dist/services/syncReconciler/reconciler.js");
const T = 1_000_000;
const S = "server", H = "phone";
const b = "# N\n\n## A\nalpha\nomega\n\n## C\ngamma\n";
const sha = (s) => s === null ? null : createHash("sha256").update(s).digest("hex");
const w = (beforeText, afterText, operationId = "op1", committedAtMs = T+30_000, path = "n.md") =>
  ({ operationId, path, beforeText, afterText, beforeSha256: sha(beforeText), afterSha256: sha(afterText), committedAtMs });
const v = (uid, device, text, ts = T+uid*30_000, extra = {}) => ({ uid, device, text, ts, sha256: sha(text), deleted: false, ...extra });
const tomb = (uid, extra = {}) => v(uid, H, null, T+uid*30_000, { deleted: true, ...extra });
const ins = (text, line) => text.replace("alpha\n", "alpha\n" + line + "\n");
const fm = (yaml) => "---\n" + yaml + "---\n" + b;
const seq = (before, after, head) => [v(1,H,before,T), v(2,S,after,T+31_000),v(3,H,head,T+90_000)];
const results = [];
const norm = t => t?.replace(/^\uFEFF/u, "").replace(/\r\n/gu, "\n");
function slim(f) { return [f.kind, f.reason ?? "", f.severity ?? "alert", f.operationId ?? "", f.missingLines, f.revivedLines]; }
function repairInfo(r) {
  if (!r) return null;
  const text = r.text;
  const m = norm(text)?.match(/^---\n([\s\S]*?)^---$/mu);
  const doc = m && parseDocument(m[1], { uniqueKeys: true });
  return { status:r.status, text: text.length > 10000 ? text.slice(0,200)+"… ("+text.length+")" : text, yaml: doc ? (doc.errors.length ? doc.errors.map(e=>e.code) : doc.toJS()) : null };
}
function inspect(id, expected, versions, ledger, extra = {}) {
  const input = { path: "n.md", versions, ledger, localText: versions.at(-1)?.text ?? null,
    serverDevices: new Set([S]), deltaMs: 12_000, unpublishedBeforeMs: T+1_000_000, ...extra };
  const d = detectOverwrites(input);
  const r = prepareRepair(input,d);
  results.push({id,expected,findings:d.findings.map(slim),repair:repairInfo(r)});
  return {d,r};
}
const baseEntry = v(1,H,b,T);
const server = (text) => v(2,S,text,T+31_000);
const human = (text) => v(3,H,text,T+90_000);
const a = ins(b,"Ligne serveur.");
inspect("N01", "Deux répétitions serveur contiguës perdues", seq(b,ins(b,"Répète.\nRépète.\nRépète."),ins(b,"Répète.")), [w(b,ins(b,"Répète.\nRépète.\nRépète."))]);
{
  const c = ins(b,"début bloc\ncontenu serveur\nfin bloc");
  const h = b + "début bloc\ncontenu serveur\nfin bloc\n";
  inspect("N02", "Déplacement du bloc à l’identique, zéro occurrence perdue",seq(b,c,h),[w(b,c)]);
}
inspect("N03", "Renommage tardif puis réécriture sans la ligne serveur ; perte 1",
  [baseEntry,server(a),tomb(3,{relatedpath:"archive/m.md"})],[w(b,a)],{siblingTexts:[]});
{
  const second = b + "Autre ligne serveur.\n";
  const timeline = [baseEntry,server(a),human(second)];
  inspect("N04a","Même seconde, ordre 30 100 puis 30 200 ms ; perte 1",timeline,[w(b,a,"op1",T+30_100),w(b,second,"op2",T+30_200)]);
  inspect("N04b","Même milliseconde, entrées fournies à rebours ; perte 1 réelle",timeline,[w(b,second,"op2",T+30_100),w(b,a,"op1",T+30_100)]);
}
{
  const b1 = fm("workflow:\n  qa:\n    - base-qa\n  prod:\n    - base-prod\n");
  const a1 = b1.replace("    - base-qa\n","    - base-qa\n    - urgent\n");
  const h = b1.replace("    - base-prod\n","    - base-prod\n    - urgent\n");
  inspect("N05","workflow.qa perd urgent ; workflow.prod ajoute urgent",seq(b1,a1,h),[w(b1,a1)]);
}
{
  const b1 = fm("tags:\n- projet\naliases:\n- nom\n");
  const a1 = b1.replace("- projet\n","- projet\n- urgent\n");
  const h = b1.replace("- nom\n","- nom\n- urgent\n");
  inspect("N06","YAML valide, liste sans indentation : tags perd urgent, aliases l’ajoute",seq(b1,a1,h),[w(b1,a1)]);
}
{
  const b1 = fm("tags: [projet]\n");
  const a1 = fm("tags: [projet, urgent]\n");
  const h = fm("tags:\n  - projet\n  - urgent\n");
  inspect("N07","Liste inline devenue bloc, le contenu est intégral",seq(b1,a1,h),[w(b1,a1)]);
}
inspect("N08","Suppression puis recréation au même chemin ; perte 1",
  [baseEntry,server(a),tomb(3),v(4,H,b+"Nouvelle note.\n")],[w(b,a)]);
{
  const b1 = fm("tags:\n  - projet\n");
  const a1 = ins(b1.replace("  - projet\n","  - projet\n  - urgent\n"),"  - urgent");
  const h = ins(b1,"  - urgent");
  inspect("N09","Deux lignes identiques dans des espaces distincts : perte de tags et du corps avant op2",
    [v(1,H,b1,T),v(2,S,a1,T+31_000),v(3,H,b1,T+90_000),v(4,S,h,T+100_000)],
    [w(b1,a1),w(b1,h,"op2",T+99_000)]);
}
{
  const mixed = "\uFEFF"+b.replaceAll("\n","\r\n").replace("alpha\r\n","alpha\n");
  const aa = mixed.replace("alpha\n","alpha\nRelire CRLF.\r\n");
  inspect("N10","BOM et fins mixtes ; une ligne perdue et une fin LF à conserver",seq(mixed,aa,mixed),[w(mixed,aa)]);
}
{
  const b1 = fm("tags: [projet]\n");
  const a1 = fm("tags: [projet, urgent]\n");
  const h = fm("tags: [projet, humain]\n");
  inspect("N11","Perte de urgent ; la réparation doit préserver humain",seq(b1,a1,h),[w(b1,a1)]);
}
{
  const b1 = fm("dossier:\n  statut: actif\n");
  const a1 = b1.replace("statut: actif","statut: clos");
  const h = fm("dossier:\n  statut: actif\ndossier:\n  statut: sommeil\n");
  inspect("N12","Tête YAML à clé répétée ; perte de statut: clos ; aucun texte à appliquer",seq(b1,a1,h),[w(b1,a1)]);
}
inspect("N13","Historique complet vide, disque sans l’unique écriture ; perte 1",[],[w(b,a)],{localText:b});
inspect("N14","Ligne métier updated: dans le corps ; perte 1",seq(b,ins(b,"updated: reprendre le devis"),b),
  [w(b,ins(b,"updated: reprendre le devis"))],{managedKeys:["updated"]});
inspect("N15","NFC à NFD, la même valeur lisible subsiste",seq(b,ins(b,"café"),ins(b,"cafe\u0301")),[w(b,ins(b,"café"))]);
inspect("N16","Même tête Sync, deux lignes du même paragraphe interverties sur disque, divergence attendue",
  seq(b,a,a),[w(b,a)],{localText:a.replace("Ligne serveur.\nomega\n","omega\nLigne serveur.\n")});
inspect("N17","Fichier Sync valide, copie locale absente ; divergence attendue",seq(b,a,a),[w(b,a)],{localText:null});
inspect("N18","Octets non UTF-8 côté Sync, texte U+FFFD serveur perdu à sa place",
  [baseEntry,server(ins(b,"�")),v(3,H,ins(b,Buffer.from([0xff]).toString("utf8")),T+90_000,
    { sha256:createHash("sha256").update(Buffer.concat([Buffer.from("# N\n\n## A\nalpha\n"),Buffer.from([0xff]),Buffer.from("\nomega\n\n## C\ngamma\n")])).digest("hex")})],
  [w(b,ins(b,"�"))]);
inspect("N19","Ligne Markdown --- ajoutée hors YAML, puis perdue",seq(b,ins(b,"---"),b),[w(b,ins(b,"---"))]);
inspect("N20","Perte de op1 avant op2, jamais restaurée ; l’invariant doit la distinguer d’une restauration",
  [v(1,H,b+"Dernière ligne.\n",T+100_000)], [w(b,a),w(b,b+"Dernière ligne.\n","op2",T+50_000)]);
{
  const b1 = fm("tags:\n  - projet\n");
  const a1 = b1.replace("  - projet\n","  - projet\n  - urgent\n");
  const h = ins(b1,"Nouveau voisin");
  inspect("N21","Perte du tag et de la ligne du corps, même texte et deux occurrences à signaler",
    seq(b1,ins(a1,"  - urgent"),h),[w(b1,ins(a1,"  - urgent"))]);
}
{
  const second = a+"Autre ligne serveur.\n";
  inspect("N22","Deux écritures dont la seconde encore en grâce retire volontairement la ligne : pas de perte",
    [baseEntry,server(a),v(3,S,second.replace("Ligne serveur.\n",""),T+110_000)],
    [w(b,a),w(a,second.replace("Ligne serveur.\n",""),"op2",T+109_000)],{unpublishedBeforeMs:T+100_000});
}
for (const [id, size] of [["N23", 2 * 1024 * 1024], ["N23b", LEDGER_TEXT_LIMIT]]) {
  const b1=b+"x".repeat(size)+"\n";
  const aa=ins(b1,"Écriture volumineuse.");
  const fixture=process.env.OBSIDIAN_VAULT;
  writeFileSync(fixture+"n.md",b1);
  const ledger=new SyncReconcilerLedger(":memory:");
  ledger.recordWrite(w(b1,aa));
  ledger.watch("n.md",T+2_000_000,T);
  const history={list:async()=>({versions:[v(1,H,b1,T),v(2,H,b1,T+90_000)],complete:true}),state:()=>({state:"ready"}),close(){}};
  const svc=new SyncReconciler({vaultRoot:fixture,ledger,history,serverDevices:[S],now:()=>T+1_000_000,maxHistoryBytes:64*1024*1024});
  const [out]=await svc.checkAll();
  results.push({id,expected:"Écriture >1 Mio jamais publiée ; ligne perdue, corps du journal réellement tronqués par SQLite",
    bodies:ledger.writesFor("n.md").map(op=>[op.beforeText?.length ?? null,op.afterText?.length ?? null]),findings:out.findings.map(slim),
    repair:repairInfo(svc.proposals()[0]),operation:svc.operation("op1")});
  svc.stop();ledger.close();
}
{
  const path = "notif.md";
  const fixture = process.env.OBSIDIAN_VAULT;
  const b1 = fm("tags:\n  - projet\n");
  const aa = b1.replace("  - projet\n","  - projet\n  - urgent\n");
  const copy = "notif (Conflicted copy phone 202612010100).md";
  writeFileSync(fixture+path,b1);
  writeFileSync(fixture+copy,aa);
  const ledger = new SyncReconcilerLedger(":memory:");
  ledger.recordWrite(w(b1,aa,"notice-op",T+30_000,path));
  ledger.watch(path,T+2_000_000,T);
  let now=T+1_000_000;
  const history={list:async(p)=>({versions:p===path ? seq(b1,aa,b1) : [],complete:true}),state:()=>({state:"ready"}),close(){}};
  const svc = new SyncReconciler({vaultRoot:fixture,ledger,history,serverDevices:[S],now:()=>now});
  const [first]=await svc.checkAll();
  const firstNotice=ledger.notice(path);
  const {unlinkSync}=await import("node:fs");
  unlinkSync(fixture+copy);
  now++;
  const [second]=await svc.checkAll();
  const finalProposal=svc.proposals()[0];
  results.push({id:"N24",expected:"Copie de conflit disparaît : la perte devient prouvée, constat et nouvelle notification attendus",
    first:first.findings.map(slim),findings:second.findings.map(slim),persisted:finalProposal?.findings.map(slim),
    firstNotice, secondNotice:ledger.notice(path), repair:repairInfo(finalProposal)});
  svc.stop();ledger.close();
}
{
  const { FilesystemNoteBackend } = await import("../../dist/services/operations/filesystemNoteBackend.js");
  const { ObsidianNoteReplaceJournal } = await import("../../dist/services/operations/obsidianNoteReplaceJournal.js");
  const { NoteCreateOperationAdapter } = await import("../../dist/services/operations/noteCreateOperationAdapter.js");
  const { readFileSync, rmSync } = await import("node:fs");
  const root = mkdtempSync(path.join(scratch, "publication-"));
  const fixture = root+"/vault";
  mkdirSync(fixture+"/.obsidian/plugins/frontmatter-date-manager", { recursive: true });
  writeFileSync(fixture+"/.obsidian/community-plugins.json",JSON.stringify(["frontmatter-date-manager"]));
  writeFileSync(fixture+"/.obsidian/plugins/frontmatter-date-manager/data.json",JSON.stringify({
    enableAutoUpdate:true,enableCreateTime:true,headerCreated:"created",headerUpdated:"updated",
    dateFormat:"yyyy-MM-dd'T'HH:mm:ss",filterRules:"n.md"
  }));
  process.env.OPTIMIKE_VAULT_TIMEZONE=Intl.DateTimeFormat().resolvedOptions().timeZone;

  const filename=root+"/operations.sqlite";
  const journal=new ObsidianNoteReplaceJournal(filename);
  const ledger=new SyncReconcilerLedger(":memory:");
  const backend=new FilesystemNoteBackend(fixture,filename,journal,()=>T+30_000);
  let listenerCalls=0;
  backend.setPublishedListener(write => {
    listenerCalls++;
    throw new Error("V6 fixture: journal du réconciliateur indisponible");
  });
  const adapter=new NoteCreateOperationAdapter(backend,journal);
  try {
    const plan=await adapter.plan({path:"n.md",idempotencyKey:"v6-fault",content:a});
    const receipt=await adapter.apply(plan.planRef,"v6-fault");
    const onDisk=readFileSync(fixture+"/n.md","utf8");
    writeFileSync(fixture+"/n.md",b);
  
    const history={list:async()=>({versions:[v(1,H,b,T),v(2,H,b,T+90_000)],complete:true}),state:()=>({state:"ready"}),close(){}};
    const svc=new SyncReconciler({vaultRoot:fixture,ledger,history,serverDevices:[S],now:()=>T+1_000_000,
      pending:{list:()=>journal.pendingPublications(),done:id=>journal.clearPendingPublication(id)}});
    const checks=await svc.checkAll();
    const d={id:"N25",expected:"Écriture gouvernée réellement publiée, perte après exception du journal ; surveillance et constat attendus",
      receipt:receipt.outcome,onDisk,onDiskRestored:readFileSync(fixture+"/n.md","utf8"),listenerCalls,watch:svc.watched().length,
      writes:ledger.writesFor("n.md").length,findings:checks.flatMap(c=>c.findings.map(slim)),repair:repairInfo(svc.proposals()[0])};
    results.push(d);
    svc.stop();
  } catch(e) { results.push({id:"N25",error:String(e?.stack ?? e)}); }
  finally { journal.close();ledger.close();rmSync(root,{recursive:true,force:true}); }
}
{
  const repeat = "Occurrence serveur.";
  const w1 = ins(b,repeat+"\n"+repeat);
  const w2 = b+"Écriture suivante.\n";
  const head = ins(w2,repeat+"\n"+repeat);
  inspect("N26","Deux occurrences perdues entre les écritures et restaurées ensuite ; digest attendu",
    [baseEntry,server(w1),human(b),v(4,S,w2,T+121_000),v(5,H,head,T+180_000)],
    [w(b,w1),w(b,w2,"op2",T+120_000)]);
}
{
  const b1 = fm("tags:\n  - projet\n");
  const w1 = b1.replace("  - projet\n","  - projet\n  - urgent\n  - urgent\n");
  const w2 = b1+"Écriture suivante.\n";
  const head = w1+"Écriture suivante.\n";
  inspect("N27","Deux tags perdus entre les écritures puis restaurés ; digest attendu",
    [v(1,H,b1,T),server(w1),human(b1),v(4,S,w2,T+121_000),v(5,H,head,T+180_000)],
    [w(b1,w1),w(b1,w2,"op2",T+120_000)]);
}
{
  const c="# N\n\n## A\nalpha\nomega\n\n## B\nbeta\nzeta\n\n## C\nRépète.\ngamma\n";
  const w1=ins(c,"Répète.").replace("beta\n","beta\nRépète.\n");
  const h=c.replace("alpha\nomega","alpha modifié\nomega modifié").replace("beta\nzeta","beta modifié\nzeta modifié");
  inspect("N28","Deux occurrences serveur ont disparu (3 à 1) ; constater le déficit distinct des places introuvables",
    seq(c,w1,h),[w(c,w1)]);
}
{
  const c=fm("a:\n  old: x\nb:\n  old: y\n");
  const w1=fm("a:\n  old: x\n  new: serve-a\nb:\n  old: y\n  new: serve-b\n");
  inspect("N29","Deux entrées YAML sous deux parents perdues, tête vide ; aucune réparation YAML invalide attendue",
    seq(c,w1,""),[w(c,w1)]);
}
const { rmSync } = await import("node:fs");
rmSync(scratch, { recursive: true, force: true });
export { results };
