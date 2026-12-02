// Cases R01-R21 of the independent counter-check v7 of the Sync reconciler, kept as non-regression.
// Unit cases run detection on a ledger write and a final text; service cases go through SyncReconciler with
// injected Sync histories (renames, notifications, pending publications). The caller checks the results.
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse } from "yaml";
await import("./isolated-state.mjs");
const tmp = mkdtempSync(path.join(os.tmpdir(), "optimike-reconciler-r-cases-"));
process.env.OBSIDIAN_RUNTIME_MODE = "headless-filesystem";
process.env.OBSIDIAN_VAULT = tmp;
const { detectOverwrites, prepareRepair } = await import("../../dist/services/syncReconciler/detect.js");
const { SyncReconcilerLedger, LEDGER_TEXT_LIMIT } = await import("../../dist/services/syncReconciler/ledger.js");
const { SyncReconciler } = await import("../../dist/services/syncReconciler/reconciler.js");
const { ObsidianNoteReplaceJournal } = await import("../../dist/services/operations/obsidianNoteReplaceJournal.js");
const T = 1_000_000;
const S = "robot";
const H = "tablet";
const b = "# Inventaire\n\n## Rayon\nGauche\nDroite\n";
const fm = (yaml) => "---\n" + yaml + "---\n" + b;
const mark = (s, line) => s.replace("Gauche\n", "Gauche\n"+line+"\n");
const sha = (s) => s === null ? null : createHash("sha256").update(s).digest("hex");
const write = (beforeText, afterText, operationId = "write-1", committedAtMs = T+30_000, path = "source.md") =>
  ({beforeText, afterText, operationId, committedAtMs, path, beforeSha256: sha(beforeText), afterSha256: sha(afterText)});
const snap = (uid, text, device = H, extra = {}) => ({uid, text, ts: T+uid*30_000, device, deleted:false, sha256:sha(text), ...extra});
const tomb = (uid, relatedpath) => snap(uid, null, H, {deleted:true, relatedpath});
const findings = (xs) => xs.map(f=>({kind:f.kind, reason:f.reason, severity:f.severity ?? "alert", op:f.operationId, missing:f.missingLines}));
const results = [];
const emit = (id, expect, got) => results.push({id,expect,...got});
const short = (text) => text == null ? null : text.length > 2000 ? "["+Buffer.byteLength(text)+" bytes]" : text;
const summarize = (r) => r ? {status:r.status,text:short(r.text)} : null;
function unit(id, expect, before, after, final, extra = {}) {
  const input = {
    path:"source.md", versions:[], ledger:[write(before,after)], serverDevices:new Set([S]),
    unpublishedBeforeMs:T+900_000, deltaMs:12_000, localText:final, ...extra
  };
  const out=detectOverwrites(input);
  const repair=prepareRepair(input,out);
  emit(id,expect,{findings:findings(out.findings),repair:summarize(repair)});
}
function fixture(id, histories = {}, opts = {}) {
  const directory=mkdtempSync(path.join(tmp,id+"-"));
  const fs = (relative, text) => {
    const target=path.join(directory,relative);
    mkdirSync(path.dirname(target),{recursive:true});
    writeFileSync(target,text);
  };
  const pulls=[];
  const ledger = new SyncReconcilerLedger(["R05","R06"].includes(id) ? ":memory:" : path.join(directory,"reconciler.sqlite"));
  let now=T+1_000_000;
  const history={
    list:async p=>{pulls.push(p);return {versions:histories[p]??[],complete:true}},
    state:()=>({state:"ready"}), close(){}
  };
  const svc = new SyncReconciler({vaultRoot:directory,history,ledger,serverDevices:[S],now:()=>now,...opts});
  const observe=async ()=> (await svc.checkAll()).map(d=>({path:d.path,findings:findings(d.findings),...(d.error?{error:d.error}:{})}));
  const proposed=()=>svc.proposals().map(p=>({id:p.id,path:p.path, ...summarize(p),findings:findings(p.findings)}));
  return {directory, fs, ledger, svc, observe, proposed, advance:(ms=1000)=>now+=ms, pulls, close(){svc.stop();ledger.close()}};
}
const added = mark(b,"Bon de livraison serveur");
{
  const a="source.md", middle="archive/etape.md", end="livres/destination.md";
  const f=fixture("R01",{[a]:[snap(1,b),snap(2,added,S),tomb(3,middle)],[middle]:[snap(4,added),tomb(5,end)],[end]:[snap(6,b)]});
  f.fs(end,b); f.svc.recordWrite(write(b,added));
  emit("R01","A → B → C, C ne contient plus la ligne",{checks:await f.observe(),pulls:f.pulls,proposals:f.proposed()});
  f.close();
}
{
  const a="source.md", target="archive/occupee.md";
  const human="# Registre de destination\nNe pas perdre cette ligne humaine.\n";
  const f=fixture("R02",{[a]:[snap(1,b),snap(2,added,S),tomb(3,target)],[target]:[snap(4,human)]});
  f.fs(target,human); f.svc.recordWrite(write(b,added));
  emit("R02","Renommage déclaré vers cible occupée, pas de réécriture automatique",{checks:await f.observe(),proposals:f.proposed(),targetAfter:readFileSync(path.join(f.directory,target),"utf8")});
  f.close();
}
{
  const a="Rayon A/fiches/note.md", target="Rayon B/fiches/note.md";
  const f=fixture("R03",{[a]:[snap(1,b),snap(2,added,S),tomb(3,target)]});
  f.fs(target,b); f.svc.recordWrite(write(b,added,"folder-write",T+30_000,a));
  emit("R03","Dossier renommé, chemin relatif complet, perte à la cible",{checks:await f.observe(),proposals:f.proposed(),pulls:f.pulls});
  f.close();
}
{
  const f=fixture("R04",{"source.md":[snap(1,b),snap(2,added,S),tomb(3)],"nouveau.md":[snap(4,b)]});
  f.fs("nouveau.md",b); f.svc.recordWrite(write(b,added));
  emit("R04","Suppression sans lien, puis recréation à un autre nom, récapitulatif attendu",{checks:await f.observe(),proposals:f.proposed(),notice:f.ledger.notice("source.md")??null});
  f.close();
}
for (const [id,delta] of [["R05",-1],["R06",1]]) {
  const f=fixture(id);
  const suffix="\nSurplus serveur\n";
  const bytes = LEDGER_TEXT_LIMIT - Buffer.byteLength(suffix) + delta;
  const base = "π".repeat(Math.floor(bytes/2))+"a".repeat(bytes%2);
  if (Buffer.byteLength(base+suffix)!==LEDGER_TEXT_LIMIT+delta) throw Error("Taille de fixture incorrecte");
  const after=base+suffix;
  f.fs("source.md",base); f.svc.recordWrite(write(base,after));
  const stored=f.ledger.writesFor("source.md")[0];
  emit(id,"Seuil SQLite 8 Mio ±1 octet UTF-8",{sizes:[Buffer.byteLength(base),Buffer.byteLength(after)],kept:[stored.beforeText!==null,stored.afterText!==null],checks:await f.observe(),proposals:f.proposed()});
  f.close();
}
{
  const base=fm("catalogue: &lib [document]\n");
  const after=fm("catalogue: &lib [document]\nreutilise: *lib\n");
  unit("R07","Perte de la clé reutilise et de son alias YAML",base,after,base);
}
{
  const base=fm('"plan du rayon":\n  action: ancienne\n');
  const after=fm('"plan du rayon":\n  action: consigne serveur\n');
  unit("R08","Perte sous clé citée",base,after,base,{versions:[snap(1,base),snap(2,after,S),snap(3,base)]});
}
{
  const before=fm("resume: >-\n  Instructions\n  rayon\n");
  const after=fm("resume: |-\n  Instructions\n  rayon\n");
  unit("R09","Le serveur a écrit un saut de ligne dans la valeur YAML, le pliage le retire",before,after,before);
  emit("R09-validation","Le parseur confirme que le contenu YAML diffère",{before:parse(before.split("---\n")[1]).resume,after:parse(after.split("---\n")[1]).resume});
}
{
  const base=fm("prix: 5\n");
  unit("R10","Perte octet-texte d’un commentaire YAML écrit par le serveur",base,fm("prix: 5 # prix validé pour le devis\n"),base);
}
{
  const fence=String.fromCharCode(96).repeat(3);
  const base=b+"\n| Qté | Article |\n| --- | --- |\n\n"+fence+"text\ndebut\nfin\n"+fence+"\n";
  const after=base.replace("| --- | --- |\n","| --- | --- |\n| 2 | Cahier |\n").replace("debut\n","debut\n---\n");
  unit("R11","Une ligne de tableau et un séparateur dans un bloc de code disparaissent",base,after,base);
}
{
  const one="# A\n[[B]]\n"; const two="# B\n[[A]]\n"; const line="Message commun\n";
  const f=fixture("R12");
  f.fs("A.md",one); f.fs("B.md",two+line);
  f.svc.recordWrite(write(one,one+line,"write-A",T+30_000,"A.md"));
  f.svc.recordWrite(write(two,two+line,"write-B",T+31_000,"B.md"));
  emit("R12","Notes liées et texte serveur identique, la perte ne concerne que A.md",{checks:await f.observe(),proposals:f.proposed()});
  f.close();
}
{
  const duplicate="Unité à compter";
  const human=mark(b,duplicate), after=human+"\n"+duplicate+"\n";
  const f=fixture("R13");
  f.svc.recordWrite(write(human,after));
  f.fs("source.md",human);
  const one=await f.observe(); const first=f.ledger.notice("source.md"); const publishedOne=f.proposed();
  f.advance();
  f.fs("source.md",b);
  const two=await f.observe(); const second=f.ledger.notice("source.md");
  const published=f.proposed();
  f.advance(25*3_600_000);
  const three=await f.observe(); const third=f.ledger.notice("source.md");
  emit("R13","2→1 incertain, puis 2→0 : perte serveur certaine et nouvelle notification",{one,two,three,first,second,third,published,publishedOne,notificationIds:[...f.svc.notifiedProposals()]});
  f.close();
}
{
  const line="Lot à rebouter";
  const after=mark(b,line);
  const final=b+"\n## Rayon froid\n"+line+"\n";
  unit("R14a","Remplacement d’occurrence 1→1 au nouvel emplacement, historique vide : résultat identique à un déplacement",b,after,final);
  const lost=b.replace("Droite\n","Droite (édition)\n");
  unit("R14b","Historique avec chute observable à zéro, puis même ligne tapée ailleurs, sans écriture serveur intermédiaire",b,after,final,
    {versions:[snap(1,b),snap(2,after,S),snap(3,lost),snap(4,final)]});
}
{
  const f=fixture("R15");
  const journal = new ObsidianNoteReplaceJournal(path.join(f.directory,"governed.sqlite"));
  const pendingWrite=write(b,added);
  let completions=0;
  f.svc.setPendingSource({list:()=>journal.pendingPublications(),done:id=>{
    if (++completions===1) throw Error("Interruption simulée après l'inscription");
    journal.clearPendingPublication(id);
  }});
  journal.recordPendingPublication(pendingWrite);
  f.fs("source.md",b);
  const one=await f.observe();
  const first={rows:f.ledger.writesFor("source.md").length,pending:journal.pendingPublications().length,notice:f.ledger.notice("source.md")};
  f.advance();
  const two=await f.observe();
  const second={rows:f.ledger.writesFor("source.md").length,pending:journal.pendingPublications().length,notice:f.ledger.notice("source.md")};
  emit("R15","Même publication réellement lue deux fois depuis SQLite, un seul reçu et une seule notice",{one,two,first,second,completions});
  journal.close();f.close();
}
{
  const f=fixture("R16");
  const line="Consigne remise par le serveur";
  const withLine=mark(b,line);
  f.svc.recordWrite(write(withLine,b,"real-first",T+100_000));
  f.svc.recordWrite(write(b,withLine,"real-second",T+30_000));
  f.fs("source.md",b);
  emit("R16","Horloge reculée : retrait volontaire de l’ancienne ligne humaine, ajout serveur suivant, puis disparition",{checks:await f.observe(),order:f.ledger.writesFor("source.md").map(w=>[w.operationId,w.sequence,w.committedAtMs]),proposals:f.proposed()});
  f.close();
}
{
  const before=fm("rayons:\n  - id: froid\n    commande: ancienne\n  - id: sec\n    commande: autre\n");
  const after=before.replace("commande: ancienne","commande: serveur");
  const final=after.replace("commande: serveur","commande: autre").replace("id: sec\n    commande: autre","id: sec\n    commande: serveur");
  unit("R17","Valeur serveur perdue pour rayon froid, même valeur ajoutée à rayon sec dans une liste d’objets YAML",before,after,final);
}
{
  const before=fm('lot: "12"\n');
  const after=fm('lot: 12\n');
  unit("R18","Type numérique de la valeur perdu, texte humain « 12 »",before,after,before);
}
{
  const fence=String.fromCharCode(96).repeat(3);
  const before=b+fence+"text\nabc\ndef\n"+fence+"\n";
  unit("R19","Perte d’une ligne serveur d’indentation seule dans du texte préformaté",before,before.replace("abc\n","abc\n  \n"),before);
}
{
  const a="source.md", target="destination.md";
  const f=fixture("R20",{[a]:[snap(1,b),snap(2,added,S),tomb(3,target)],[target]:[snap(4,added,H),snap(5,b,H)]});
  f.fs(target,added);f.svc.recordWrite(write(b,added));
  emit("R20","Tête Sync de la cible perdue, copie locale de cette cible en retard",{checks:await f.observe(),pulls:f.pulls,proposals:f.proposed()});
  f.close();
}
{
  const f=fixture("R21");
  f.svc.recordWrite(write(b,added));
  f.fs("source.md",b);const one=await f.observe();const first=f.ledger.notice("source.md");
  f.advance();
  f.fs("source.md",added);const two=await f.observe();
  f.advance();
  f.fs("source.md",b);const three=await f.observe();const third=f.ledger.notice("source.md");
  emit("R21","Perte certaine, restauration contrôlée, puis seconde perte certaine le même jour",{one,two,three,first,third,proposals:f.proposed()});
  f.close();
}
rmSync(tmp, { recursive: true, force: true });
export { results };
